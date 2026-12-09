//! Upstream subprocess and remote transport spawning and MCP handshake.

use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    path::PathBuf,
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use http::{HeaderName, HeaderValue};
use parking_lot::Mutex;
#[cfg(windows)]
use process_wrap::tokio::JobObject;
use process_wrap::tokio::{CommandWrap, KillOnDrop};
use rmcp::{
    Peer, RoleClient,
    model::{ListToolsResult, PaginatedRequestParams, Tool},
    service::{ClientLifecycleMode, ClientServiceExt, RunningService, ServiceError},
    transport::{
        StreamableHttpClientTransport, TokioChildProcess,
        streamable_http_client::StreamableHttpClientTransportConfig,
    },
};

use crate::{
    config::{ExpandedUpstream, TransportKind},
    managed::{ServiceLogStore, build_platform_tokio_command},
    process_memory::ProcessTreeHandle,
    redact::redact_error_text,
    sse_client::{LegacySseClientTransport, shared_http_client},
    upstream::UpstreamClientHandler,
    upstream_log::spawn_stderr_collector_with_ring,
};

/// Spawns an upstream transport and completes the MCP initialization handshake.
pub(crate) async fn spawn_and_handshake(
    expanded: &ExpandedUpstream,
    handler: UpstreamClientHandler,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    log_path: PathBuf,
    ring_log_target: Option<(Arc<ServiceLogStore>, String, String)>,
    connect_timeout: Duration,
) -> Result<
    (
        RunningService<RoleClient, UpstreamClientHandler>,
        Option<u32>,
        Option<Arc<ProcessTreeHandle>>,
    ),
    String,
> {
    match expanded.transport {
        TransportKind::Stdio => {
            let resolved_bin = which::which(&expanded.command)
                .map_err(|e| format!("executable command `{}` not found: {e}", expanded.command))?;

            let mut cmd = build_platform_tokio_command(&resolved_bin, &expanded.args)?;

            if expanded.cwd.is_dir() {
                cmd.current_dir(&expanded.cwd);
            }
            for (k, v) in &expanded.env {
                cmd.env(k, v);
            }

            let mut wrap = CommandWrap::from(cmd);
            #[cfg(windows)]
            let job_slot = {
                use process_wrap::tokio::CreationFlags;
                use windows::Win32::System::Threading::CREATE_NO_WINDOW;
                let (observer, slot) = crate::process_memory::JobMemoryObserver::new_pair();
                wrap.wrap(CreationFlags(CREATE_NO_WINDOW));
                wrap.wrap(observer);
                wrap.wrap(JobObject);
                slot
            };
            #[cfg(unix)]
            {
                use process_wrap::tokio::ProcessGroup;
                wrap.wrap(ProcessGroup::leader());
            }
            wrap.wrap(KillOnDrop);

            let (proc_transport, stderr_opt) = TokioChildProcess::builder(wrap)
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("failed to spawn process `{}`: {e}", expanded.command))?;

            let pid = proc_transport.id();
            #[cfg(windows)]
            let process_tree = job_slot.lock().take();
            #[cfg(not(windows))]
            let process_tree: Option<Arc<ProcessTreeHandle>> = None;
            if let Some(stderr) = stderr_opt {
                spawn_stderr_collector_with_ring(stderr, stderr_tail, log_path, ring_log_target);
            }

            let service = handler
                .serve_with_lifecycle(proc_transport, ClientLifecycleMode::Initialize)
                .await
                .map_err(|e| redact_error_text(&format!("stdio MCP handshake failed: {e}")))?;
            Ok((service, pid, process_tree))
        }
        TransportKind::Http => {
            let mut custom_headers = HashMap::new();
            for (k, v) in &expanded.headers {
                let key = k.trim();
                if key.is_empty() {
                    continue;
                }
                let val = v.trim();
                let hname = HeaderName::from_bytes(key.as_bytes())
                    .map_err(|e| format!("invalid header name `{key}`: {e}"))?;
                let hval = HeaderValue::from_str(val)
                    .map_err(|e| format!("invalid header value `{key}`: {e}"))?;
                custom_headers.insert(hname, hval);
            }

            let client = shared_http_client()
                .map_err(|e| format!("failed to build HTTP client: {e}"))?
                .clone();

            let cfg = StreamableHttpClientTransportConfig::with_uri(expanded.url.clone())
                .custom_headers(custom_headers)
                .reinit_on_expired_session(true);
            let transport = StreamableHttpClientTransport::with_client(client, cfg);

            let service = handler
                .serve_with_lifecycle(transport, ClientLifecycleMode::Initialize)
                .await
                .map_err(|e| {
                    redact_error_text(&format!("Streamable HTTP MCP handshake failed: {e}"))
                })?;
            Ok((service, None, None))
        }
        TransportKind::Sse => {
            let transport = LegacySseClientTransport::connect_with_timeout(
                &expanded.url,
                &expanded.headers,
                connect_timeout,
            )
            .map_err(|e| redact_error_text(&e.to_string()))?;
            let service = handler
                .serve_with_lifecycle(transport, ClientLifecycleMode::Initialize)
                .await
                .map_err(|e| redact_error_text(&format!("SSE MCP handshake failed: {e}")))?;
            Ok((service, None, None))
        }
    }
}

/// Hard page cap when paginating an upstream server's `tools/list` endpoint.
pub(crate) const MAX_UPSTREAM_TOOL_PAGES: usize = 10;

/// Fetches upstream `tools/list` pages with bounded pagination, duplicate-cursor guard, and partial retention on page >= 1 errors.
pub(crate) async fn list_upstream_tools_bounded(
    peer: &Peer<RoleClient>,
    upstream_name: &str,
) -> Result<Vec<Tool>, ServiceError> {
    collect_paginated_tools_bounded(upstream_name, |cursor| {
        let params = cursor.map(|c| PaginatedRequestParams::default().with_cursor(Some(c)));
        async move { peer.list_tools(params).await }
    })
    .await
}

/// Generic bounded `tools/list` paginator reusable by tests without spawning live transports.
pub(crate) async fn collect_paginated_tools_bounded<F, Fut, E>(
    upstream_name: &str,
    mut fetch_page: F,
) -> Result<Vec<Tool>, E>
where
    F: FnMut(Option<String>) -> Fut,
    Fut: Future<Output = Result<ListToolsResult, E>>,
    E: std::fmt::Display,
{
    let mut collected = Vec::new();
    let mut current_cursor: Option<String> = None;
    let mut seen_cursors = std::collections::HashSet::new();

    for page_idx in 0..MAX_UPSTREAM_TOOL_PAGES {
        match fetch_page(current_cursor.clone()).await {
            Ok(res) => {
                collected.extend(res.tools);
                let next_cursor = res.next_cursor.filter(|c| !c.trim().is_empty());
                match next_cursor {
                    None => return Ok(collected),
                    Some(next) if !seen_cursors.insert(next.clone()) => {
                        tracing::warn!(
                            upstream = upstream_name,
                            page = page_idx,
                            cursor = %next,
                            collected_tools = collected.len(),
                            "upstream tools/list returned duplicate cursor; stopping pagination"
                        );
                        return Ok(collected);
                    }
                    Some(next) => {
                        if page_idx + 1 == MAX_UPSTREAM_TOOL_PAGES {
                            tracing::warn!(
                                upstream = upstream_name,
                                max_pages = MAX_UPSTREAM_TOOL_PAGES,
                                collected_tools = collected.len(),
                                "upstream tools/list reached maximum page cap; returning collected tools"
                            );
                            return Ok(collected);
                        }
                        current_cursor = Some(next);
                    }
                }
            }
            Err(err) => {
                if page_idx == 0 {
                    return Err(err);
                }
                tracing::warn!(
                    upstream = upstream_name,
                    page = page_idx,
                    collected_tools = collected.len(),
                    error = %redact_error_text(&err.to_string()),
                    "upstream tools/list failed on subsequent page; retaining already collected tools"
                );
                return Ok(collected);
            }
        }
    }

    Ok(collected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn mk_tool(name: &str) -> Tool {
        Tool::new(
            name.to_string(),
            format!("Tool {name}"),
            std::sync::Arc::new(serde_json::Map::new()),
        )
    }

    fn mk_page(tools: Vec<Tool>, next_cursor: Option<&str>) -> ListToolsResult {
        let mut res = ListToolsResult::with_all_items(tools);
        res.next_cursor = next_cursor.map(String::from);
        res
    }

    #[tokio::test]
    async fn collect_paginated_tools_bounded_covers_caps_cycle_and_partial_errors() {
        // 1. Multi-page pagination merges cleanly and stops on None cursor.
        let calls = AtomicUsize::new(0);
        let tools = collect_paginated_tools_bounded("svc", |cursor| {
            let page = calls.fetch_add(1, Ordering::SeqCst);
            async move {
                match (page, cursor.as_deref()) {
                    (0, None) => Ok::<_, String>(mk_page(vec![mk_tool("t1")], Some("c1"))),
                    (1, Some("c1")) => Ok(mk_page(vec![mk_tool("t2")], Some("c2"))),
                    (2, Some("c2")) => Ok(mk_page(vec![mk_tool("t3")], None)),
                    other => panic!("unexpected page call: {other:?}"),
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(tools.len(), 3);
        assert_eq!(calls.load(Ordering::SeqCst), 3);

        // 2. Stops strictly at MAX_UPSTREAM_TOOL_PAGES (10) retaining collected tools.
        let cap_calls = AtomicUsize::new(0);
        let capped = collect_paginated_tools_bounded("huge-svc", |_c| {
            let idx = cap_calls.fetch_add(1, Ordering::SeqCst);
            async move {
                let cur = format!("cur-{idx}");
                Ok::<_, String>(mk_page(vec![mk_tool(&format!("p{idx}"))], Some(&cur)))
            }
        })
        .await
        .unwrap();
        assert_eq!(cap_calls.load(Ordering::SeqCst), MAX_UPSTREAM_TOOL_PAGES);
        assert_eq!(capped.len(), MAX_UPSTREAM_TOOL_PAGES);

        // 3. Duplicate cursor cycle guard halts immediately retaining collected tools.
        let cyc_calls = AtomicUsize::new(0);
        let cycled = collect_paginated_tools_bounded("cyc-svc", |_c| {
            let idx = cyc_calls.fetch_add(1, Ordering::SeqCst);
            async move {
                let next = if idx.is_multiple_of(2) {
                    "loop-a"
                } else {
                    "loop-b"
                };
                Ok::<_, String>(mk_page(vec![mk_tool(&format!("c{idx}"))], Some(next)))
            }
        })
        .await
        .unwrap();
        assert_eq!(cyc_calls.load(Ordering::SeqCst), 3);
        assert_eq!(cycled.len(), 3);

        // 4. Empty string cursor terminates pagination cleanly.
        let empty_cur = collect_paginated_tools_bounded("empty-cur", |_| async {
            Ok::<_, String>(mk_page(vec![mk_tool("only")], Some("   ")))
        })
        .await
        .unwrap();
        assert_eq!(empty_cur.len(), 1);

        // 5. Page 0 error propagates Err.
        let err0 = collect_paginated_tools_bounded("fail0", |_| async {
            Err::<ListToolsResult, String>("page 0 down".to_string())
        })
        .await;
        assert!(err0.is_err());

        // 6. Page >= 1 error returns Ok with partial tools retained.
        let partial_calls = AtomicUsize::new(0);
        let partial = collect_paginated_tools_bounded("fail1", |_| {
            let idx = partial_calls.fetch_add(1, Ordering::SeqCst);
            async move {
                if idx == 0 {
                    Ok(mk_page(
                        vec![mk_tool("kept_a"), mk_tool("kept_b")],
                        Some("next"),
                    ))
                } else {
                    Err("transient page 1 timeout".to_string())
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(partial.len(), 2);
        assert_eq!(partial[0].name.as_ref(), "kept_a");
    }
}
