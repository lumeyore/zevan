//! Upstream subprocess and remote transport spawning and MCP handshake.

use std::{
    collections::{HashMap, VecDeque},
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
    RoleClient,
    service::{ClientLifecycleMode, ClientServiceExt, RunningService},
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
