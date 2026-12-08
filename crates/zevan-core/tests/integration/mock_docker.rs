//! Local mock Docker Engine fixture for integration tests.

use std::{
    collections::{BTreeMap, HashMap},
    net::SocketAddr,
    sync::Arc,
};

use axum::{
    Json, Router,
    extract::{Path as AxumPath, Query, State},
    http::{StatusCode as AxumStatus, header},
    response::IntoResponse,
    routing::{delete, get, post},
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

use crate::harness::bind_ephemeral_listener;

#[derive(Default)]
pub(crate) struct MockDockerContainer {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) running: bool,
    pub(crate) status: String,
    pub(crate) labels: BTreeMap<String, String>,
    pub(crate) network_mode: Option<String>,
    pub(crate) cmd: Vec<String>,
    pub(crate) host_port: Option<u16>,
    pub(crate) ready_ct: Option<CancellationToken>,
    pub(crate) ready_task: Option<tokio::task::JoinHandle<()>>,
    pub(crate) crash_immediately_on_start: bool,
    pub(crate) log_frames: Vec<u8>,
    pub(crate) memory_usage: Option<u64>,
    pub(crate) memory_reclaimable: Option<u64>,
    pub(crate) memory_use_v1_cache: bool,
}

#[derive(Default)]
pub(crate) struct MockDockerState {
    pub(crate) containers: HashMap<String, MockDockerContainer>,
    pub(crate) create_calls: usize,
    pub(crate) start_calls: usize,
    pub(crate) stop_calls: Vec<(String, Option<u64>)>,
    pub(crate) remove_calls: Vec<String>,
}

pub(crate) fn make_docker_log_frame(stream_id: u8, line: &str) -> Vec<u8> {
    let payload = format!("{line}\n");
    let len = u32::try_from(payload.len()).unwrap().to_be_bytes();
    let mut out = Vec::with_capacity(8 + payload.len());
    out.push(stream_id);
    out.extend_from_slice(&[0, 0, 0]);
    out.extend_from_slice(&len);
    out.extend_from_slice(payload.as_bytes());
    out
}

pub(crate) async fn start_mock_docker_engine(state: Arc<Mutex<MockDockerState>>) -> SocketAddr {
    async fn inspect(
        State(st): State<Arc<Mutex<MockDockerState>>>,
        AxumPath(name): AxumPath<String>,
    ) -> impl IntoResponse {
        match st.lock().containers.get(&name) {
            Some(c) => (
                AxumStatus::OK,
                Json(json!({
                    "Id": c.id,
                    "Name": format!("/{}", c.name),
                    "State": { "Running": c.running, "Status": c.status, "Pid": if c.running { 4242 } else { 0 } },
                    "Config": { "Labels": c.labels }
                })),
            ),
            None => (
                AxumStatus::NOT_FOUND,
                Json(json!({ "message": "No such container" })),
            ),
        }
    }

    async fn create(
        State(st): State<Arc<Mutex<MockDockerState>>>,
        Query(q): Query<HashMap<String, String>>,
        Json(body): Json<Value>,
    ) -> impl IntoResponse {
        let name = q.get("name").cloned().unwrap_or_else(|| "unnamed".into());
        let mut guard = st.lock();
        guard.create_calls += 1;
        let labels = body
            .get("Labels")
            .and_then(Value::as_object)
            .map(|m| {
                m.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                    .collect()
            })
            .unwrap_or_default();
        let network_mode = body
            .pointer("/HostConfig/NetworkMode")
            .and_then(Value::as_str)
            .map(String::from);
        let cmd = body
            .get("Cmd")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        let host_port = body
            .pointer("/HostConfig/PortBindings")
            .and_then(Value::as_object)
            .and_then(|b| b.values().next())
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(|e| e.get("HostPort"))
            .and_then(Value::as_str)
            .and_then(|p| p.parse::<u16>().ok());
        let crash_immediately = body
            .get("Image")
            .and_then(Value::as_str)
            .is_some_and(|img| img.contains("crash-boot"));
        let log_frames = if crash_immediately {
            make_docker_log_frame(2, "2026-12-04T12:00:01.000000100Z FATAL_BOOT_CRASH_LINE")
        } else {
            Vec::new()
        };
        let id = format!("mock-cid-{}", guard.create_calls);
        guard.containers.insert(
            name.clone(),
            MockDockerContainer {
                id: id.clone(),
                name,
                status: "created".into(),
                labels,
                network_mode,
                cmd,
                host_port,
                crash_immediately_on_start: crash_immediately,
                log_frames,
                ..Default::default()
            },
        );
        (AxumStatus::CREATED, Json(json!({ "Id": id })))
    }

    async fn start_c(
        State(st): State<Arc<Mutex<MockDockerState>>>,
        AxumPath(name): AxumPath<String>,
    ) -> impl IntoResponse {
        let port_to_bind = {
            let mut guard = st.lock();
            guard.start_calls += 1;
            let Some(c) = guard.containers.get_mut(&name) else {
                return AxumStatus::NOT_FOUND;
            };
            if c.crash_immediately_on_start {
                c.running = false;
                c.status = "exited (1)".into();
                return AxumStatus::NO_CONTENT;
            }
            c.running = true;
            c.status = "running".into();
            if c.ready_ct.is_none() {
                let ct = CancellationToken::new();
                c.ready_ct = Some(ct.clone());
                c.host_port.map(|p| (p, ct))
            } else {
                None
            }
        };
        if let Some((port, ct)) = port_to_bind
            && let Ok(listener) = TcpListener::bind(("127.0.0.1", port)).await
        {
            let handle = tokio::spawn(async move {
                let _ = axum::serve(
                    listener,
                    Router::new().route("/health", get(|| async { "ok" })),
                )
                .with_graceful_shutdown(async move { ct.cancelled().await })
                .await;
            });
            if let Some(c) = st.lock().containers.get_mut(&name) {
                c.ready_task = Some(handle);
            }
        }
        AxumStatus::NO_CONTENT
    }

    async fn stop_c(
        State(st): State<Arc<Mutex<MockDockerState>>>,
        AxumPath(name): AxumPath<String>,
        Query(q): Query<HashMap<String, String>>,
    ) -> impl IntoResponse {
        let t_val = q.get("t").and_then(|v| v.parse::<u64>().ok());
        let (stopped_ct, stopped_task) = {
            let mut guard = st.lock();
            guard.stop_calls.push((name.clone(), t_val));
            let Some(c) = guard.containers.get_mut(&name) else {
                return AxumStatus::NOT_FOUND;
            };
            c.running = false;
            c.status = "exited".into();
            (c.ready_ct.take(), c.ready_task.take())
        };
        if let Some(ct) = stopped_ct {
            ct.cancel();
        }
        if let Some(handle) = stopped_task {
            handle.abort();
            let _ = handle.await;
        }
        AxumStatus::NO_CONTENT
    }

    async fn remove_c(
        State(st): State<Arc<Mutex<MockDockerState>>>,
        AxumPath(name): AxumPath<String>,
    ) -> impl IntoResponse {
        let mut guard = st.lock();
        guard.remove_calls.push(name.clone());
        guard.containers.remove(&name);
        AxumStatus::NO_CONTENT
    }

    async fn logs_c(
        State(st): State<Arc<Mutex<MockDockerState>>>,
        AxumPath(name): AxumPath<String>,
    ) -> impl IntoResponse {
        let bytes = st
            .lock()
            .containers
            .get(&name)
            .map(|c| c.log_frames.clone())
            .unwrap_or_default();
        (
            AxumStatus::OK,
            [(header::CONTENT_TYPE, "application/octet-stream")],
            bytes,
        )
    }

    async fn list_c(
        State(st): State<Arc<Mutex<MockDockerState>>>,
        Query(q): Query<HashMap<String, String>>,
    ) -> impl IntoResponse {
        let label_filters: Vec<String> = q
            .get("filters")
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|v| v.get("label")?.as_array().cloned())
            .map(|arr| {
                arr.into_iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let items: Vec<Value> = st
            .lock()
            .containers
            .values()
            .filter(|c| {
                label_filters.iter().all(|f| {
                    f.split_once('=')
                        .is_some_and(|(k, v)| c.labels.get(k).map(String::as_str) == Some(v))
                })
            })
            .map(|c| {
                json!({
                    "Id": c.id,
                    "Names": [format!("/{}", c.name)],
                    "State": if c.running { "running" } else { "exited" },
                    "Status": c.status,
                    "Ports": c.host_port.map(|p| vec![json!({ "PublicPort": p })]).unwrap_or_default(),
                    "Labels": c.labels,
                })
            })
            .collect();
        Json(Value::Array(items))
    }

    async fn stats_c(
        State(st): State<Arc<Mutex<MockDockerState>>>,
        AxumPath(id_or_name): AxumPath<String>,
    ) -> impl IntoResponse {
        let guard = st.lock();
        let found = guard
            .containers
            .get(&id_or_name)
            .or_else(|| guard.containers.values().find(|c| c.id == id_or_name));
        match found {
            Some(c) => {
                let usage = c.memory_usage.unwrap_or(0);
                let reclaim = c.memory_reclaimable.unwrap_or(0);
                let inner = if c.memory_use_v1_cache {
                    json!({ "cache": reclaim })
                } else {
                    json!({ "inactive_file": reclaim })
                };
                let limit = if usage > 0 { usage * 4 } else { 0 };
                (
                    AxumStatus::OK,
                    Json(
                        json!({ "memory_stats": { "usage": usage, "limit": limit, "stats": inner } }),
                    ),
                )
            }
            None => (
                AxumStatus::NOT_FOUND,
                Json(json!({ "message": "No such container" })),
            ),
        }
    }

    let app = Router::new()
        .route("/_ping", get(|| async { "OK" }))
        .route(
            "/version",
            get(|| async { Json(json!({ "Version": "27.0.0-mock", "ApiVersion": "1.45" })) }),
        )
        .route("/containers/json", get(list_c))
        .route("/containers/create", post(create))
        .route("/containers/{name}/json", get(inspect))
        .route("/containers/{name}/start", post(start_c))
        .route("/containers/{name}/stop", post(stop_c))
        .route("/containers/{name}/logs", get(logs_c))
        .route("/containers/{name}/stats", get(stats_c))
        .route("/containers/{name}", delete(remove_c))
        .with_state(state);

    let (listener, addr) = bind_ephemeral_listener().await;
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}
