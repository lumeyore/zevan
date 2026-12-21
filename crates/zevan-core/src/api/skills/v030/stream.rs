//! Incremental skill discovery with bounded backpressure and reserved terminal delivery.
use super::super::v030_mappers::map_discovery_event;
use super::{build_skill_ctx, dto};
use crate::{
    error::ZevanError,
    skills::incremental_scan::{
        IncrementalScanRequest, SkillDiscoveryEvent, scan_skill_sources_incremental,
    },
    state::GatewayState,
};
use axum::{
    extract::{Query, State},
    response::sse::{Event, KeepAlive, Sse},
};
use futures::Stream;
use serde::Deserialize;
use std::{convert::Infallible, sync::Arc, time::Duration};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

/// Optional query filter for `GET /api/v1/skills/scan/stream`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ScanStreamQuery {
    source_key: Option<String>,
}

/// Cancels an active scan token automatically when the SSE response stream drops.
struct StreamCancelGuard {
    token: CancellationToken,
}

impl Drop for StreamCancelGuard {
    fn drop(&mut self) {
        self.token.cancel();
    }
}

/// Maps a discovery failure into a stable snake_case SSE error code.
fn scan_error_code(err: &ZevanError) -> &'static str {
    match err {
        ZevanError::Validation(_) => "validation",
        ZevanError::NotFound(_) => "not_found",
        ZevanError::Conflict(_) | ZevanError::RevisionConflict => "conflict",
        ZevanError::ConfigNewerVersion(_) => "read_only",
        ZevanError::Storage(_) => "storage",
        ZevanError::Io(_) => "io_error",
        _ => "internal",
    }
}

/// Streams incremental per-source skill discovery batches over SSE with monotonic generation cancellation.
pub(super) async fn stream_skill_scan(
    State(state): State<Arc<GatewayState>>,
    Query(query): Query<ScanStreamQuery>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let (ctx, store) = {
        let _skill_guard = state.read_skill_storage().await;
        (build_skill_ctx(&state), Arc::clone(&state.store))
    };
    let handle = state.skill_scan_coord.begin_scan();
    let generation = handle.generation;
    let scan_id = handle.scan_id.clone();
    let cancel_token = handle.cancel_token.clone();
    let guard = StreamCancelGuard {
        token: cancel_token.clone(),
    };
    let shutdown_ct = state.shutdown_ct.clone();
    let cancel_on_shutdown = cancel_token.clone();
    tokio::spawn(async move {
        tokio::select! {
            _ = shutdown_ct.cancelled() => cancel_on_shutdown.cancel(),
            _ = cancel_on_shutdown.cancelled() => {}
        }
    });

    let coord = Arc::clone(&state.skill_scan_coord);
    let source_filter = query
        .source_key
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let (tx, rx) = mpsc::channel::<dto::SkillDiscoveryEventDto>(2);
    // Reserve one terminal slot so cancellation never waits for a stalled receiver.
    let terminal = tx.clone().reserve_owned().await.ok();
    let terminal = std::cell::Cell::new(terminal);

    tokio::task::spawn_blocking(move || {
        let send = |event: dto::SkillDiscoveryEventDto| {
            if matches!(
                event,
                dto::SkillDiscoveryEventDto::ScanCancelled { .. }
                    | dto::SkillDiscoveryEventDto::ScanCompleted { .. }
                    | dto::SkillDiscoveryEventDto::ScanFailed { .. }
            ) {
                if let Some(slot) = terminal.take() {
                    slot.send(event);
                    return Ok(());
                }
                return Err(());
            }
            tokio::runtime::Handle::current().block_on(async {
                tokio::select! {
                    biased;
                    sent=tx.send(event)=>sent.map_err(|_|()),
                    _=cancel_token.cancelled()=>Err(()),
                }
            })
        };
        let mut total_sources = 0usize;
        let mut completed_sources = 0usize;
        let mut terminal_sent = false;
        let result = scan_skill_sources_incremental(
            &store,
            &ctx.snapshot,
            IncrementalScanRequest {
                store_dir: &ctx.store_dir,
                home_dir: &ctx.home_dir,
                scan_id: &scan_id,
                cancel: &cancel_token,
                source_key_filter: source_filter.as_deref(),
            },
            false,
            |ev| {
                if terminal_sent {
                    return;
                }
                match &ev {
                    SkillDiscoveryEvent::ScanStarted {
                        total_sources: total,
                        ..
                    } => {
                        total_sources = *total;
                        if send(map_discovery_event(ev, generation)).is_err() {
                            cancel_token.cancel();
                            terminal_sent = true;
                            return;
                        }
                        if !coord.is_current(generation) {
                            cancel_token.cancel();
                            let _ = send(dto::SkillDiscoveryEventDto::ScanCancelled {
                                scan_id: scan_id.clone(),
                                generation,
                                completed_sources,
                                total_sources,
                            });
                            terminal_sent = true;
                        }
                        return;
                    }
                    SkillDiscoveryEvent::SourceStarted {
                        total_sources: total,
                        ..
                    } => {
                        total_sources = *total;
                    }
                    SkillDiscoveryEvent::ScanCancelled {
                        completed_sources: done,
                        total_sources: total,
                        ..
                    } => {
                        completed_sources = *done;
                        total_sources = *total;
                        terminal_sent = true;
                        let _ = send(map_discovery_event(ev, generation));
                        return;
                    }
                    SkillDiscoveryEvent::ScanCompleted {
                        completed_sources: done,
                        ..
                    } => {
                        completed_sources = *done;
                    }
                    SkillDiscoveryEvent::SourceBatch { .. }
                    | SkillDiscoveryEvent::SourceFailed { .. } => {}
                }
                if !coord.is_current(generation) {
                    cancel_token.cancel();
                    let _ = send(dto::SkillDiscoveryEventDto::ScanCancelled {
                        scan_id: scan_id.clone(),
                        generation,
                        completed_sources,
                        total_sources,
                    });
                    terminal_sent = true;
                    return;
                }
                if matches!(
                    ev,
                    SkillDiscoveryEvent::SourceBatch { .. }
                        | SkillDiscoveryEvent::SourceFailed { .. }
                ) {
                    completed_sources += 1;
                }
                if matches!(ev, SkillDiscoveryEvent::ScanCompleted { .. }) {
                    terminal_sent = true;
                }
                if send(map_discovery_event(ev, generation)).is_err() {
                    cancel_token.cancel();
                    terminal_sent = tx.is_closed();
                }
            },
        );
        if let Err(err) = result {
            tracing::warn!(%err, scan_id = %scan_id, "incremental skill scan failed");
            if !terminal_sent {
                let terminal = if cancel_token.is_cancelled() || !coord.is_current(generation) {
                    dto::SkillDiscoveryEventDto::ScanCancelled {
                        scan_id: scan_id.clone(),
                        generation,
                        completed_sources,
                        total_sources,
                    }
                } else {
                    dto::SkillDiscoveryEventDto::ScanFailed {
                        scan_id: scan_id.clone(),
                        generation,
                        error_code: scan_error_code(&err).to_string(),
                        error_message: err.to_string(),
                    }
                };
                let _ = send(terminal);
            }
        } else if !terminal_sent && (cancel_token.is_cancelled() || !coord.is_current(generation)) {
            let _ = send(dto::SkillDiscoveryEventDto::ScanCancelled {
                scan_id: scan_id.clone(),
                generation,
                completed_sources,
                total_sources,
            });
        }
        let _ = coord.finish_if_current(generation);
    });

    let stream = futures::stream::unfold((rx, guard), |(mut rx, guard)| async move {
        let ev = rx.recv().await?;
        let name = ev.event_name();
        let data = serde_json::to_string(&ev).unwrap_or_default();
        Some((
            Ok::<Event, Infallible>(Event::default().event(name).data(data)),
            (rx, guard),
        ))
    });

    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keepalive"),
    )
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use axum::{
        body::to_bytes,
        extract::{Query, State},
        response::IntoResponse,
    };

    use super::*;
    use crate::config::DataPaths;

    #[tokio::test]
    async fn stream_skill_scan_waits_for_write_lock_and_releases_before_streaming() {
        let temp = tempfile::tempdir().expect("tmp");
        let paths = DataPaths::from_root(temp.path().join("data"));
        let state = GatewayState::initialize_with_executable(paths, None).expect("init");
        state.set_skills_home_dir(temp.path().join("home"));

        let write_guard = state.write_skill_storage().await;
        let state_scan = Arc::clone(&state);
        let mut scan_task = tokio::spawn(async move {
            stream_skill_scan(
                State(state_scan),
                Query(ScanStreamQuery { source_key: None }),
            )
            .await
        });
        tokio::task::yield_now().await;
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut scan_task)
                .await
                .is_err(),
            "stream_skill_scan must block snapshot setup while write_skill_storage is held"
        );

        drop(write_guard);
        let sse = tokio::time::timeout(Duration::from_secs(5), scan_task)
            .await
            .expect("stream ready")
            .expect("join");

        // Write lock must not stay blocked for the lifetime of the SSE stream response.
        let relock = tokio::time::timeout(Duration::from_millis(100), state.write_skill_storage())
            .await
            .expect("write lock must be acquirable while SSE stream stays open");
        drop(relock);

        let _ = to_bytes(sse.into_response().into_body(), 1024 * 1024).await;
    }
}
