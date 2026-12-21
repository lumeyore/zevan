//! Independent hourly call statistics overview endpoint (`GET /api/v1/stats/overview`).

use std::{collections::HashMap, sync::Arc};

use axum::{
    Json,
    extract::{Query, State},
    response::IntoResponse,
};
use chrono::{Duration, Utc};
use serde::{Deserialize, Serialize};

use crate::{
    error::{ZevanError, ZevanResult},
    state::GatewayState,
    store::utc_hour_cutoff,
};

/// Query parameters for `GET /api/v1/stats/overview`.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StatsOverviewQuery {
    range: Option<String>,
}

/// Supported aggregation range windows for stats overview.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub(crate) enum StatsRange {
    #[serde(rename = "24h")]
    Hours24,
    #[serde(rename = "7d")]
    Days7,
    #[serde(rename = "30d")]
    Days30,
}

impl StatsRange {
    fn parse(raw: Option<&str>) -> ZevanResult<Self> {
        let value = raw
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("24h");
        match value.to_ascii_lowercase().as_str() {
            "24h" => Ok(Self::Hours24),
            "7d" => Ok(Self::Days7),
            "30d" => Ok(Self::Days30),
            other => Err(ZevanError::Validation(format!(
                "invalid stats range `{other}`; expected 24h, 7d, or 30d"
            ))),
        }
    }
}

/// Single contiguous time bucket in the stats overview series.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatsBucketItem {
    pub key: String,
    pub label: String,
    pub ok: u64,
    pub error: u64,
}

/// Aggregate call counts for the selected window and today.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatsTotals {
    pub calls: u64,
    pub ok: u64,
    pub error: u64,
    pub success_rate: f64,
    pub today_calls: u64,
}

/// Top-ranked MCP server item in the selected window.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatsTopServerItem {
    pub id: String,
    pub calls: u64,
    pub error: u64,
    pub share_pct: f64,
    pub estimated_tokens: usize,
}

/// Top-ranked MCP tool item in the selected window.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatsTopToolItem {
    pub server_id: String,
    pub tool_name: String,
    pub calls: u64,
    pub error: u64,
    pub share_pct: f64,
}

/// Top-ranked client item in the selected window.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatsTopClientItem {
    pub client_id: String,
    pub calls: u64,
    pub error: u64,
    pub share_pct: f64,
}

/// Per-server MCP tool definition token breakdown item.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatsContextServerItem {
    pub id: String,
    pub tools_count: usize,
    pub tokens: usize,
    pub share_pct: f64,
}

/// MCP tool-definition context token breakdown across enabled servers.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatsContextBreakdown {
    pub total_tokens: usize,
    pub servers: Vec<StatsContextServerItem>,
}

/// Enabled MCP server with zero calls in the last 30 days and non-zero token footprint.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatsIdleServerItem {
    pub id: String,
    pub estimated_tokens: usize,
}

/// Response payload for `GET /api/v1/stats/overview`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatsOverviewResponse {
    pub range: StatsRange,
    pub buckets: Vec<StatsBucketItem>,
    pub totals: StatsTotals,
    pub top_servers: Vec<StatsTopServerItem>,
    pub top_tools: Vec<StatsTopToolItem>,
    pub top_clients: Vec<StatsTopClientItem>,
    pub context_breakdown: StatsContextBreakdown,
    pub idle_servers: Vec<StatsIdleServerItem>,
}

fn round_pct(numerator: u64, denominator: u64) -> f64 {
    if denominator == 0 {
        return 0.0;
    }
    ((numerator as f64 / denominator as f64) * 1000.0).round() / 10.0
}

/// Builds the contiguous zero-filled bucket skeleton and inclusive SQL lower bound for a range.
fn build_bucket_slots(range: StatsRange) -> (String, bool, Vec<(String, String)>) {
    let now = Utc::now();
    match range {
        StatsRange::Hours24 => {
            let mut slots = Vec::with_capacity(24);
            for offset in (0..24).rev() {
                let dt = now - Duration::hours(offset);
                slots.push((
                    dt.format("%Y-%m-%dT%H").to_string(),
                    dt.format("%H:00").to_string(),
                ));
            }
            let since = slots
                .first()
                .map(|(k, _)| k.clone())
                .unwrap_or_else(|| now.format("%Y-%m-%dT%H").to_string());
            (since, false, slots)
        }
        StatsRange::Days7 | StatsRange::Days30 => {
            let days = if range == StatsRange::Days7 { 7 } else { 30 };
            let mut slots = Vec::with_capacity(days as usize);
            for offset in (0..days).rev() {
                let dt = now - Duration::days(offset);
                slots.push((
                    dt.format("%Y-%m-%d").to_string(),
                    dt.format("%m-%d").to_string(),
                ));
            }
            let since = slots
                .first()
                .map(|(k, _)| format!("{k}T00"))
                .unwrap_or_else(|| now.format("%Y-%m-%dT00").to_string());
            (since, true, slots)
        }
    }
}

/// Handles `GET /api/v1/stats/overview?range=24h|7d|30d`.
pub(super) async fn get_stats_overview(
    State(state): State<Arc<GatewayState>>,
    Query(q): Query<StatsOverviewQuery>,
) -> ZevanResult<impl IntoResponse> {
    let range = StatsRange::parse(q.range.as_deref())?;
    let (since_hour, group_by_day, slots) = build_bucket_slots(range);
    let today_utc = Utc::now().format("%Y-%m-%d").to_string();
    let cutoff_30d = utc_hour_cutoff(30);

    let snap = state.current_snapshot();
    let static_agg = state.admin_static_agg(&snap)?;

    let since_clone = since_hour.clone();
    let today_clone = today_utc.clone();
    let cutoff_clone = cutoff_30d.clone();
    let raw = super::run_store_read(&state.store, move |store| {
        store.query_hourly_stats_overview(&since_clone, group_by_day, &today_clone, &cutoff_clone)
    })
    .await?;

    let buckets: Vec<StatsBucketItem> = slots
        .into_iter()
        .map(|(key, label)| {
            let (ok, error) = raw.buckets_map.get(&key).copied().unwrap_or((0, 0));
            StatsBucketItem {
                key,
                label,
                ok,
                error,
            }
        })
        .collect();

    let total_calls = raw.total_ok.saturating_add(raw.total_error);
    let totals = StatsTotals {
        calls: total_calls,
        ok: raw.total_ok,
        error: raw.total_error,
        success_rate: round_pct(raw.total_ok, total_calls),
        today_calls: raw.today_calls,
    };

    // Estimate MCP tool definition tokens per server only (excluding skills)
    let mut tokens_by_server: HashMap<String, usize> = HashMap::new();
    let mut enabled_context_servers: Vec<(String, usize, usize)> = Vec::new();
    let mut total_context_tokens = 0usize;
    for (name, def) in &snap.global.data.upstreams {
        let svc_agg = static_agg
            .services
            .get(&("global".to_string(), name.clone()));
        let tokens = svc_agg.map_or(0, |s| s.token_totals.estimated_tokens);
        let tools_count = svc_agg.map_or(0, |s| s.token_totals.enabled_tool_count);
        tokens_by_server.insert(name.clone(), tokens);
        if def.enabled {
            total_context_tokens = total_context_tokens.saturating_add(tokens);
            enabled_context_servers.push((name.clone(), tools_count, tokens));
        }
    }
    enabled_context_servers.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));

    let context_servers = enabled_context_servers
        .iter()
        .map(|(id, tools_count, tokens)| StatsContextServerItem {
            id: id.clone(),
            tools_count: *tools_count,
            tokens: *tokens,
            share_pct: round_pct(*tokens as u64, total_context_tokens as u64),
        })
        .collect();

    let mut idle_servers: Vec<StatsIdleServerItem> = enabled_context_servers
        .into_iter()
        .filter(|(id, _, tokens)| *tokens > 0 && !raw.active_servers_30d.contains(id))
        .map(|(id, _, estimated_tokens)| StatsIdleServerItem {
            id,
            estimated_tokens,
        })
        .collect();
    idle_servers.sort_by(|a, b| {
        b.estimated_tokens
            .cmp(&a.estimated_tokens)
            .then_with(|| a.id.cmp(&b.id))
    });

    let top_servers = raw
        .top_servers
        .into_iter()
        .map(|item| {
            let estimated_tokens = tokens_by_server.get(&item.server_id).copied().unwrap_or(0);
            StatsTopServerItem {
                share_pct: round_pct(item.calls, total_calls),
                id: item.server_id,
                calls: item.calls,
                error: item.error,
                estimated_tokens,
            }
        })
        .collect();

    let top_tools = raw
        .top_tools
        .into_iter()
        .map(|item| StatsTopToolItem {
            share_pct: round_pct(item.calls, total_calls),
            server_id: item.server_id,
            tool_name: item.tool_name,
            calls: item.calls,
            error: item.error,
        })
        .collect();

    let top_clients = raw
        .top_clients
        .into_iter()
        .map(|item| StatsTopClientItem {
            share_pct: round_pct(item.calls, total_calls),
            client_id: item.client_id,
            calls: item.calls,
            error: item.error,
        })
        .collect();

    Ok(Json(StatsOverviewResponse {
        range,
        buckets,
        totals,
        top_servers,
        top_tools,
        top_clients,
        context_breakdown: StatsContextBreakdown {
            total_tokens: total_context_tokens,
            servers: context_servers,
        },
        idle_servers,
    }))
}

#[cfg(test)]
mod tests {
    use axum::{
        body::{Body, to_bytes},
        http::{Method, Request, StatusCode},
    };
    use rmcp::model::Tool;
    use serde_json::{Value, json};
    use std::borrow::Cow;
    use std::sync::Arc;
    use tower::ServiceExt;

    use crate::{
        api::admin_api_routes,
        config::{DataPaths, TransportKind, UpstreamDef, save_versioned_json},
        state::GatewayState,
        store::{CallStatus, CatalogEntry, NewCallRecord},
    };

    async fn send_json(app: &axum::Router, method: Method, uri: &str) -> (StatusCode, Value) {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let val = serde_json::from_slice(&bytes).unwrap();
        (status, val)
    }

    fn make_tool(name: &str, desc: &str) -> Tool {
        let mut schema = serde_json::Map::new();
        schema.insert("type".into(), json!("object"));
        Tool::new(
            Cow::Owned(name.to_string()),
            Cow::Owned(desc.to_string()),
            Arc::new(schema),
        )
    }

    #[tokio::test]
    async fn stats_overview_returns_exact_buckets_rankings_context_and_idle_servers() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();

        let snap = state.current_snapshot();
        let mut global = snap.global.data.clone();
        global.upstreams.insert(
            "github".into(),
            UpstreamDef {
                transport: TransportKind::Http,
                url: Some("http://127.0.0.1:19811/mcp".into()),
                enabled: true,
                ..Default::default()
            },
        );
        global.upstreams.insert(
            "idle-docs".into(),
            UpstreamDef {
                transport: TransportKind::Http,
                url: Some("http://127.0.0.1:19812/mcp".into()),
                enabled: true,
                ..Default::default()
            },
        );
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            Some(&snap.global.revision),
            &global,
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        let fresh = state.current_snapshot();
        for (name, tools) in [
            ("github", vec![make_tool("list_prs", "List pull requests")]),
            (
                "idle-docs",
                vec![make_tool(
                    "search_docs",
                    "Search documentation pages across repositories",
                )],
            ),
        ] {
            let def = fresh.global.data.upstreams.get(name).unwrap();
            let fp = def.catalog_fingerprint(None);
            state
                .store
                .upsert_catalog(&CatalogEntry {
                    fingerprint: fp,
                    upstream: name.into(),
                    project: String::new(),
                    fetched_at: chrono::Utc::now().timestamp(),
                    server_info: None,
                    instructions: None,
                    tools,
                })
                .unwrap();
        }

        for status in [CallStatus::Ok, CallStatus::Ok, CallStatus::Failed] {
            state
                .store
                .record_call(&NewCallRecord {
                    session_id: "s1",
                    project: "",
                    agent: "Claude Code",
                    upstream: "github",
                    tool: "list_prs",
                    duration_ms: 10,
                    ..NewCallRecord::for_test(status)
                })
                .unwrap();
        }

        let app = admin_api_routes().with_state(state.clone());

        let (st24, body24) = send_json(&app, Method::GET, "/stats/overview?range=24h").await;
        assert_eq!(st24, StatusCode::OK);
        assert_eq!(body24["range"], "24h");
        assert_eq!(body24["buckets"].as_array().unwrap().len(), 24);
        assert_eq!(body24["totals"]["calls"], 3);
        assert_eq!(body24["totals"]["ok"], 2);
        assert_eq!(body24["totals"]["error"], 1);
        assert_eq!(body24["totals"]["todayCalls"], 3);
        assert_eq!(body24["topServers"][0]["id"], "github");
        assert_eq!(body24["topTools"][0]["toolName"], "list_prs");
        assert_eq!(body24["topClients"][0]["clientId"], "Claude Code");
        assert!(body24["contextBreakdown"]["totalTokens"].as_u64().unwrap() > 0);
        let idle = body24["idleServers"].as_array().unwrap();
        assert_eq!(idle.len(), 1);
        assert_eq!(idle[0]["id"], "idle-docs");

        let (st7, body7) = send_json(&app, Method::GET, "/stats/overview?range=7d").await;
        assert_eq!(st7, StatusCode::OK);
        assert_eq!(body7["buckets"].as_array().unwrap().len(), 7);

        let (st30, body30) = send_json(&app, Method::GET, "/stats/overview?range=30d").await;
        assert_eq!(st30, StatusCode::OK);
        assert_eq!(body30["buckets"].as_array().unwrap().len(), 30);

        let (st_bad, _) = send_json(&app, Method::GET, "/stats/overview?range=99d").await;
        assert_eq!(st_bad, StatusCode::BAD_REQUEST);

        // Clearing calls without resetStats preserves stats overview
        let (st_del, _) = send_json(&app, Method::DELETE, "/calls").await;
        assert_eq!(st_del, StatusCode::OK);
        let (_, after_clear) = send_json(&app, Method::GET, "/stats/overview?range=24h").await;
        assert_eq!(after_clear["totals"]["calls"], 3);

        // Clearing calls with resetStats=true clears stats overview
        let (st_reset, _) = send_json(&app, Method::DELETE, "/calls?resetStats=true").await;
        assert_eq!(st_reset, StatusCode::OK);
        let (_, after_reset) = send_json(&app, Method::GET, "/stats/overview?range=24h").await;
        assert_eq!(after_reset["totals"]["calls"], 0);

        state.shutdown_ct.cancel();
    }
}
