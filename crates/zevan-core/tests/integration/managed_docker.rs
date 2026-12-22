//! Integration tests for mock Docker Engine container rebuild, attach protection, fast-crash logs, and Compose memory aggregation.

use std::{collections::BTreeMap, sync::Arc, time::Duration};

use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;
use zevan_core::{
    DataPaths, DockerClient, DockerCreateSpec, DockerManagedMode, ManagedDockerConfig,
    ManagedRuntimeKind, ManagedRuntimeManager, ManagedUpstreamConfig, ServiceLogStore,
    TransportKind, UpstreamDef,
};

use crate::{
    harness::{bind_ephemeral_listener, reserve_free_port},
    mock_docker::{
        MockDockerContainer, MockDockerState, make_docker_log_frame, start_mock_docker_engine,
    },
};

#[tokio::test]
async fn wave4a_p0_03_p1_02_p1_03_mock_docker_recreate_attach_protect_and_early_exit() {
    let mock_state = Arc::new(Mutex::new(MockDockerState::default()));
    let docker_addr = start_mock_docker_engine(mock_state.clone()).await;
    let ready_port = reserve_free_port().await;

    let dir = tempfile::tempdir().unwrap();
    let paths = DataPaths::from_root(dir.path().join("data"));
    paths.ensure_dirs().unwrap();
    let logs = Arc::new(ServiceLogStore::new(200));
    let mgr = Arc::new(ManagedRuntimeManager::new_with_docker_client(
        paths,
        logs.clone(),
        CancellationToken::new(),
        DockerClient::with_endpoint(format!("http://{docker_addr}")),
    ));

    let make_docker_def =
        |port: u16, start_timeout: u64, stop_grace: u64, docker: ManagedDockerConfig| UpstreamDef {
            transport: TransportKind::Http,
            url: Some(format!("http://127.0.0.1:{port}/mcp")),
            managed: Some(ManagedUpstreamConfig {
                enabled: true,
                runtime: ManagedRuntimeKind::Docker,
                env: BTreeMap::from([("APP_MODE".into(), "demo".into())]),
                ready_url: Some(format!("http://127.0.0.1:{port}/health")),
                start_timeout_sec: start_timeout,
                stop_grace_sec: stop_grace,
                docker: Some(docker),
                ..Default::default()
            }),
            ..Default::default()
        };
    let make_managed_docker_def = |image: &str, extra_arg: &str| {
        make_docker_def(
            ready_port,
            10,
            30,
            ManagedDockerConfig {
                mode: DockerManagedMode::Managed,
                container_name: Some("zevan-global-dk".into()),
                image: Some(image.into()),
                ports: vec![format!("{ready_port}:8080")],
                volumes: vec![],
                network_mode: Some("bridge".into()),
                extra_args: vec!["--flag".into(), extra_arg.into()],
                ..Default::default()
            },
        )
    };

    // First managed start: writes zevan.managed, zevan.spec_hash, NetworkMode, and Cmd
    let def_v1 = make_managed_docker_def("ghcr.io/demo/mcp:v1", "one");
    mgr.ensure_running("global", "dk", &def_v1, None, None, || {})
        .await
        .unwrap();
    {
        let st = mock_state.lock();
        assert_eq!((st.create_calls, st.start_calls), (1, 1));
        assert!(st.remove_calls.is_empty());
        let c = st.containers.get("zevan-global-dk").unwrap();
        assert_eq!(
            c.labels.get("zevan.managed").map(String::as_str),
            Some("true")
        );
        assert!(c.labels.contains_key("zevan.spec_hash"));
        assert_eq!(c.network_mode.as_deref(), Some("bridge"));
        assert_eq!(c.cmd, vec!["--flag", "one"]);
    }
    if let Some(c) = mock_state.lock().containers.get_mut("zevan-global-dk") {
        c.memory_usage = Some(96 * 1024 * 1024);
        c.memory_reclaimable = Some(32 * 1024 * 1024);
    }
    mgr.refresh_docker_memory().await;
    assert_eq!(
        mgr.snapshot_for("global", "dk", &def_v1, true).memory_bytes,
        Some(64 * 1024 * 1024)
    );

    // Sleep forwards stopGraceSec=30; re-waking with unchanged config reuses the container without recreating
    assert!(mgr.sleep_service("global", "dk", false).await);
    assert_eq!(
        mock_state.lock().stop_calls.last(),
        Some(&("zevan-global-dk".into(), Some(30)))
    );
    mgr.ensure_running("global", "dk", &def_v1, None, None, || {})
        .await
        .unwrap();
    {
        let st = mock_state.lock();
        assert_eq!((st.create_calls, st.start_calls), (1, 2));
        assert!(st.remove_calls.is_empty());
    }

    // Changing image and Cmd triggers stop -> remove -> create -> start
    let def_v2 = make_managed_docker_def("ghcr.io/demo/mcp:v2", "two");
    mgr.ensure_running("global", "dk", &def_v2, None, None, || {})
        .await
        .unwrap();
    {
        let st = mock_state.lock();
        assert_eq!(st.remove_calls, vec!["zevan-global-dk"]);
        assert_eq!((st.create_calls, st.start_calls), (2, 3));
        let c = st.containers.get("zevan-global-dk").unwrap();
        assert_eq!(c.cmd, vec!["--flag", "two"]);
        let expected_hash = DockerCreateSpec::compute_spec_hash(
            "ghcr.io/demo/mcp:v2",
            &BTreeMap::from([("APP_MODE".into(), "demo".into())]),
            &[format!("{ready_port}:8080")],
            &[],
            Some("bridge"),
            &["--flag".into(), "two".into()],
        );
        assert_eq!(
            c.labels.get("zevan.spec_hash").map(String::as_str),
            Some(expected_hash.as_str())
        );
    }

    // Refuse to remove or recreate a same-name container not managed by Zevan
    mock_state.lock().containers.insert(
        "external-named".into(),
        MockDockerContainer {
            id: "ext-1".into(),
            name: "external-named".into(),
            status: "exited".into(),
            ..Default::default()
        },
    );
    let mut def_conflict = def_v2.clone();
    def_conflict
        .managed
        .as_mut()
        .unwrap()
        .docker
        .as_mut()
        .unwrap()
        .container_name = Some("external-named".into());
    let err = mgr
        .ensure_running("global", "dk-ext", &def_conflict, None, None, || {})
        .await
        .unwrap_err();
    assert!(err.contains("not managed by Zevan"));
    assert!(
        !mock_state
            .lock()
            .remove_calls
            .contains(&"external-named".into())
    );

    // Attach mode probe failure never stops or removes the external container and captures diagnostic logs
    let (unready_listener, unready_addr) = bind_ephemeral_listener().await;
    let unready_ct = CancellationToken::new();
    let unready_ct_srv = unready_ct.clone();
    let unready_task = tokio::spawn(async move {
        let app = axum::Router::new().route(
            "/health",
            axum::routing::get(|| async { axum::http::StatusCode::SERVICE_UNAVAILABLE }),
        );
        let _ = axum::serve(unready_listener, app)
            .with_graceful_shutdown(async move { unready_ct_srv.cancelled().await })
            .await;
    });
    mock_state.lock().containers.insert(
        "user-running-box".into(),
        MockDockerContainer {
            id: "user-cid".into(),
            name: "user-running-box".into(),
            running: true,
            status: "running".into(),
            log_frames: make_docker_log_frame(
                2,
                "2026-12-04T12:00:02.000000500Z ATTACH_CONTAINER_DIAG_LINE",
            ),
            ..Default::default()
        },
    );
    let (stop_before, remove_before) = {
        let st = mock_state.lock();
        (st.stop_calls.len(), st.remove_calls.len())
    };
    let attach_def = make_docker_def(
        unready_addr.port(),
        1,
        5,
        ManagedDockerConfig {
            mode: DockerManagedMode::Attach,
            container_name: Some("user-running-box".into()),
            ..Default::default()
        },
    );
    assert!(
        !mgr.ensure_running("global", "dk-attach", &attach_def, None, None, || {})
            .await
            .unwrap_err()
            .is_empty()
    );
    unready_ct.cancel();
    let _ = unready_task.await;
    {
        let st = mock_state.lock();
        assert_eq!(
            (st.stop_calls.len(), st.remove_calls.len()),
            (stop_before, remove_before)
        );
        assert!(st.containers.get("user-running-box").unwrap().running);
    }
    let (attach_logs, _) = logs.query("global", "dk-attach", None, None, 20);
    assert!(
        attach_logs
            .iter()
            .any(|e| e.line.contains("ATTACH_CONTAINER_DIAG_LINE"))
    );

    // Fast container crash aborts readiness polling immediately and records crash logs
    let crash_port = reserve_free_port().await;
    let crash_dk_def = make_docker_def(
        crash_port,
        30,
        2,
        ManagedDockerConfig {
            mode: DockerManagedMode::Managed,
            container_name: Some("zevan-crash-boot".into()),
            image: Some("ghcr.io/demo/crash-boot:latest".into()),
            ..Default::default()
        },
    );
    let t_crash = tokio::time::Instant::now();
    assert!(
        !mgr.ensure_running("global", "dk-crash", &crash_dk_def, None, None, || {})
            .await
            .unwrap_err()
            .is_empty()
    );
    assert!(t_crash.elapsed() < Duration::from_secs(5));
    let (crash_logs, _) = logs.query("global", "dk-crash", None, None, 20);
    assert!(
        crash_logs
            .iter()
            .any(|e| e.line.contains("FATAL_BOOT_CRASH_LINE"))
    );

    mgr.stop_all_async().await;
}

#[tokio::test]
async fn mock_docker_compose_container_listing_and_stats_memory_aggregation() {
    let mock_state = Arc::new(Mutex::new(MockDockerState::default()));
    {
        let mut st = mock_state.lock();
        let insert_box = |st: &mut MockDockerState,
                          id: &str,
                          name: &str,
                          project: &str,
                          service: &str,
                          running: bool,
                          usage_mib: u64,
                          reclaim_mib: u64,
                          v1: bool| {
            st.containers.insert(
                name.into(),
                MockDockerContainer {
                    id: id.into(),
                    name: name.into(),
                    running,
                    status: if running { "Up 2m" } else { "Exited (0)" }.into(),
                    labels: BTreeMap::from([
                        ("com.docker.compose.project".into(), project.into()),
                        ("com.docker.compose.service".into(), service.into()),
                    ]),
                    memory_usage: (usage_mib > 0).then_some(usage_mib * 1024 * 1024),
                    memory_reclaimable: (reclaim_mib > 0).then_some(reclaim_mib * 1024 * 1024),
                    memory_use_v1_cache: v1,
                    ..Default::default()
                },
            );
        };
        insert_box(
            &mut st,
            "cid-web",
            "demo-web-1",
            "demo-stack",
            "web",
            true,
            150,
            50,
            false,
        );
        insert_box(
            &mut st,
            "cid-wrk",
            "demo-wrk-1",
            "demo-stack",
            "worker",
            true,
            80,
            20,
            true,
        );
        insert_box(
            &mut st,
            "cid-init",
            "demo-init-1",
            "demo-stack",
            "init",
            false,
            0,
            0,
            false,
        );
        insert_box(
            &mut st,
            "cid-oth",
            "other-api-1",
            "other-stack",
            "api",
            true,
            200,
            10,
            false,
        );
    }

    let docker_addr = start_mock_docker_engine(mock_state).await;
    let client = DockerClient::with_endpoint(format!("http://{docker_addr}"));
    let listed = client.list_compose_containers("demo-stack").await.unwrap();
    assert_eq!(listed.len(), 3);
    assert!(listed.iter().all(|c| c.name != "other-api-1"));

    let mut total_running_bytes = 0u64;
    for c in listed.iter().filter(|c| c.running) {
        total_running_bytes += client.container_memory_bytes(&c.id).await.unwrap().unwrap();
    }
    assert_eq!(total_running_bytes, 160 * 1024 * 1024);
    assert_eq!(
        client.container_memory_bytes("missing-cid").await.unwrap(),
        None
    );
}
