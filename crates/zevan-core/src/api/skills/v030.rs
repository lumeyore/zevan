//! v0.3.0 skill catalog, streaming discovery, conflict plans, planned adoption, and direct install handlers.

use std::{
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path as AxumPath, State},
    response::IntoResponse,
    routing::{delete, get, post, put},
};

use crate::{
    error::{ZevanError, ZevanResult},
    skills::{
        adopt::find_owning_scan_root,
        adopt_plan::{adopt_scanned_skills_planned, preview_adopt_plan},
        catalog::build_unified_skill_catalog,
        diagnostics::preview_project_git_exclude_state,
        direct_install::{
            AdoptAndInstallRequest, CommitAndInstallRequest, SkillOpsContext,
            adopt_and_install_to_targets, commit_import_and_install, install_skill_to_targets,
        },
        fs_util::{find_skill_md_path, format_posix_path, validate_skill_dir_name},
        incremental_scan::{
            RetryDiscoveryRequest, SourceScanOutcome, inspect_selection_conflicts,
            retry_discovery_source,
        },
        installer::resolve_install_destination,
        registry::{SkillTargetKind, resolve_skill_targets},
        scanner::{SkillScanRoot, build_scan_roots},
        semantic_diff::compare_skill_directories,
        workbench::{CommitImportSelection, get_library_skill_detail_with_targets},
    },
    state::GatewayState,
};

use super::super::dto;
use super::v030_mappers::{
    map_attribution, map_catalog_row, map_git_exclude_report, map_multi_install_outcome,
    map_source_descriptor, map_source_failure, map_universal_summary, parse_adopt_actions,
    parse_direct_targets,
};
use super::{
    build_skill_ctx, emit_skills_changed, map_diff, map_scan_group, map_scanned_entry,
    map_skill_summary, run_blocking,
};

mod stream;
use stream::stream_skill_scan;

/// Builds the v0.3.0 skill catalog, streaming discovery, planned adopt, and direct install routes.
pub(in crate::api) fn skill_v030_routes() -> Router<Arc<GatewayState>> {
    Router::new()
        .route("/skills/catalog", get(get_skill_catalog))
        .route("/skills/group-notes", put(super::set_skill_group_note))
        .route("/skills/unmanaged/file", put(super::write_unmanaged_file))
        .route("/skills/scan/stream", get(stream_skill_scan))
        .route("/skills/scan/cancel", post(cancel_skill_scan))
        .route("/skills/scan/retry-source", post(retry_scan_source))
        .route("/skills/scan/selection-plan", post(get_selection_plan))
        .route("/skills/compare-dirs", post(compare_skill_dirs))
        .route("/skills/adopt/preview", post(preview_adopt_skills))
        .route("/skills/adopt/planned", post(apply_planned_adopt))
        .route(
            "/skills/inspect/git/recognize",
            post(super::sources::recognize_git_skill_source),
        )
        .route(
            "/skills/{id}/install-targets",
            post(install_skill_multi_targets),
        )
        .route(
            "/skills/import/commit-and-install",
            post(commit_import_and_install_skills),
        )
        .route(
            "/skills/import/staging/{staging_id}",
            delete(super::cancel_staged_skill_import),
        )
        .route(
            "/skills/import/staging/{staging_id}/files",
            get(super::list_staged_skill_files),
        )
        .route(
            "/skills/import/staging/{staging_id}/read",
            get(super::read_staged_skill_file),
        )
        .route(
            "/skills/adopt-and-install",
            post(adopt_and_install_skill_targets),
        )
        .route(
            "/skills/git-exclude/preview",
            post(preview_project_git_exclude),
        )
        .route(
            "/skills/migrate-to-shared",
            post(super::migrate_skill_to_shared),
        )
        .route(
            "/skills/versions/stats",
            get(super::versions::get_skill_version_stats),
        )
        .route(
            "/skills/versions",
            delete(super::versions::clear_all_skill_versions),
        )
}

fn assert_allowed_compare_dir(
    roots: &[SkillScanRoot],
    store_dir: &Path,
    raw_path: &str,
) -> ZevanResult<PathBuf> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err(ZevanError::Validation(
            "compare path cannot be empty".into(),
        ));
    }
    let path = PathBuf::from(trimmed);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(ZevanError::Validation(format!(
            "path `{}` cannot contain parent traversal segments",
            format_posix_path(&path)
        )));
    }
    if find_owning_scan_root(roots, &path).is_ok() && find_skill_md_path(&path).is_some() {
        return Ok(path);
    }
    if let (Ok(canon_store), Ok(canon_dir)) = (
        std::fs::canonicalize(store_dir),
        std::fs::canonicalize(&path),
    ) && canon_dir.starts_with(&canon_store)
        && canon_dir != canon_store
        && find_skill_md_path(&canon_dir).is_some()
    {
        return Ok(path);
    }
    Err(ZevanError::Validation(format!(
        "path `{}` is outside registered skill roots and central library",
        format_posix_path(&path)
    )))
}

/// Returns the unified read-only skill catalog across the central library, shared directory, clients, and projects.
async fn get_skill_catalog(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let resp = run_blocking(move || {
        let catalog =
            build_unified_skill_catalog(&store, &ctx.snapshot, &ctx.store_dir, &ctx.home_dir)?;
        Ok(dto::UnifiedSkillCatalogResponse {
            rows: catalog.rows.into_iter().map(map_catalog_row).collect(),
            universal_summary: map_universal_summary(catalog.universal_summary),
            failed_sources: catalog
                .failed_sources
                .into_iter()
                .map(map_source_failure)
                .collect(),
        })
    })
    .await?;
    Ok(Json(resp))
}

/// Cancels a matching or currently active incremental skill discovery scan.
async fn cancel_skill_scan(
    State(state): State<Arc<GatewayState>>,
    body: Bytes,
) -> ZevanResult<impl IntoResponse> {
    let payload = if body.iter().all(u8::is_ascii_whitespace) {
        dto::ScanCancelPayload::default()
    } else {
        serde_json::from_slice::<dto::ScanCancelPayload>(&body)
            .map_err(|err| ZevanError::Validation(format!("invalid scan cancel payload: {err}")))?
    };
    let cancelled = state
        .skill_scan_coord
        .cancel_matching(payload.scan_id.as_deref(), payload.generation);
    Ok(Json(dto::ScanCancelResponse {
        ok: true,
        cancelled,
    }))
}

/// Retries discovery for a single failed or requested source root by `sourceKey`.
async fn retry_scan_source(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::RetryDiscoverySourcePayload>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let cancel = state.shutdown_ct.child_token();
    let resp = run_blocking(move || {
        let outcome = retry_discovery_source(
            &store,
            &ctx.snapshot,
            RetryDiscoveryRequest {
                store_dir: &ctx.store_dir,
                home_dir: &ctx.home_dir,
                source_key: payload.source_key.trim(),
                cancel: &cancel,
            },
        )?;
        Ok(match outcome {
            SourceScanOutcome::Succeeded { source, entries } => dto::RetryDiscoverySourceResponse {
                status: "succeeded".to_string(),
                source: map_source_descriptor(source),
                entries: entries.into_iter().map(map_scanned_entry).collect(),
                failure: None,
            },
            SourceScanOutcome::Failed(failure) => dto::RetryDiscoverySourceResponse {
                status: "failed".to_string(),
                source: map_source_descriptor(failure.source.clone()),
                entries: Vec::new(),
                failure: Some(map_source_failure(failure)),
            },
            SourceScanOutcome::Cancelled { source } => dto::RetryDiscoverySourceResponse {
                status: "cancelled".to_string(),
                source: map_source_descriptor(source),
                entries: Vec::new(),
                failure: None,
            },
        })
    })
    .await?;
    Ok(Json(resp))
}

/// Evaluates conflicts strictly for the selected skill directory names.
async fn get_selection_plan(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::SelectionConflictPlanPayload>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let resp = run_blocking(move || {
        let plan = inspect_selection_conflicts(
            &store,
            &ctx.snapshot,
            &ctx.store_dir,
            &ctx.home_dir,
            &payload.selected_dir_names,
        )?;
        Ok(dto::SelectionConflictPlanResponse {
            ready_without_conflict: plan
                .ready_without_conflict
                .into_iter()
                .map(|r| dto::ReadyAdoptItemDto {
                    dir_name: r.dir_name,
                    sample_path: r.sample_path,
                    content_hash: r.content_hash,
                    semantic_hash: r.semantic_hash,
                    occurrences: r.occurrences.into_iter().map(map_scanned_entry).collect(),
                    metadata_only_diffs: r.metadata_only_diffs.into_iter().map(map_diff).collect(),
                })
                .collect(),
            unresolved_conflicts: plan
                .unresolved_conflicts
                .into_iter()
                .map(map_scan_group)
                .collect(),
            incomplete_comparisons: plan
                .incomplete_comparisons
                .into_iter()
                .map(|i| dto::IncompleteComparisonItemDto {
                    dir_name: i.dir_name,
                    reason: i.reason,
                    paths: i.paths,
                })
                .collect(),
            can_confirm_directly: plan.can_confirm_directly,
        })
    })
    .await?;
    Ok(Json(resp))
}

/// Compares two bounded skill directories semantically, folding recognized `.magpie-library` diffs.
async fn compare_skill_dirs(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::CompareSkillDirsPayload>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let resp = run_blocking(move || {
        let roots = build_scan_roots(&store, &ctx.snapshot, &ctx.home_dir)?;
        let left_dir = assert_allowed_compare_dir(&roots, &ctx.store_dir, &payload.left_path)?;
        let right_dir = assert_allowed_compare_dir(&roots, &ctx.store_dir, &payload.right_path)?;
        let cmp = compare_skill_directories(&left_dir, &right_dir)?;
        Ok(dto::SkillSemanticCompareResponse {
            left_path: format_posix_path(&left_dir),
            right_path: format_posix_path(&right_dir),
            left_raw_hash: cmp.left_raw_hash,
            right_raw_hash: cmp.right_raw_hash,
            left_semantic_hash: cmp.left_semantic_hash,
            right_semantic_hash: cmp.right_semantic_hash,
            content_diffs: cmp.content_diffs.into_iter().map(map_diff).collect(),
            metadata_only_diffs: cmp.metadata_only_diffs.into_iter().map(map_diff).collect(),
            is_semantically_equivalent: cmp.is_semantically_equivalent,
            has_folded_metadata_diffs: cmp.has_folded_metadata_diffs,
        })
    })
    .await?;
    Ok(Json(resp))
}

/// Previews library copies, concrete overwrite paths, and affected clients before planned adoption.
async fn preview_adopt_skills(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::AdoptPlanPayload>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let actions = parse_adopt_actions(payload.actions)?;
    let resp = run_blocking(move || {
        let ops_ctx = SkillOpsContext {
            store: &store,
            snapshot: &ctx.snapshot,
            store_dir: &ctx.store_dir,
            skills_cfg: &ctx.skills_cfg,
            home_dir: &ctx.home_dir,
        };
        let preview = preview_adopt_plan(ops_ctx, &actions)?;
        Ok(dto::AdoptPlanPreviewResponse {
            library_copy_count: preview.library_copy_count,
            original_dirs_untouched: preview.original_dirs_untouched,
            overwrite_targets: preview
                .overwrite_targets
                .into_iter()
                .map(|o| dto::AdoptOverwritePreviewItemDto {
                    dir_name: o.dir_name,
                    target_kind: o.target_kind.as_str().to_string(),
                    target_id: o.target_id,
                    target_name: o.target_name,
                    target_path: o.target_path,
                    affected_clients: o
                        .affected_clients
                        .into_iter()
                        .map(map_attribution)
                        .collect(),
                    will_overwrite_existing: o.will_overwrite_existing,
                    current_content_hash: o.current_content_hash,
                    content_diffs: o.content_diffs.into_iter().map(map_diff).collect(),
                })
                .collect(),
            skipped_targets: preview
                .skipped_targets
                .into_iter()
                .map(|s| dto::AdoptSkippedTargetPreviewDto {
                    target_id: s.target_id,
                    target_path: s.target_path,
                    reason: s.reason,
                })
                .collect(),
        })
    })
    .await?;
    Ok(Json(resp))
}

/// Applies explicit opt-in planned adoption actions without modifying unselected targets.
async fn apply_planned_adopt(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::AdoptPlanPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let actions = parse_adopt_actions(payload.actions)?;
        let adopted = run_blocking(move || {
            let targets = resolve_skill_targets(&store, &ctx.home_dir)?;
            let ops_ctx = SkillOpsContext {
                store: &store,
                snapshot: &ctx.snapshot,
                store_dir: &ctx.store_dir,
                skills_cfg: &ctx.skills_cfg,
                home_dir: &ctx.home_dir,
            };
            let created = adopt_scanned_skills_planned(ops_ctx, actions)?;
            let mut summaries = Vec::with_capacity(created.len());
            for rec in created {
                let detail = get_library_skill_detail_with_targets(
                    &store,
                    &ctx.snapshot,
                    &ctx.store_dir,
                    &targets,
                    &rec.id,
                )?;
                summaries.push(map_skill_summary(detail.summary, &targets));
            }
            Ok(summaries)
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(dto::AdoptSkillsResponse { adopted }))
    })
    .await
}

/// Installs an existing library skill across multiple selected targets and returns per-target statuses for retry.
async fn install_skill_multi_targets(
    State(state): State<Arc<GatewayState>>,
    AxumPath(id): AxumPath<String>,
    Json(payload): Json<dto::InstallSkillTargetsPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let targets = parse_direct_targets(payload.targets)?;
        let resp = run_blocking(move || {
            let ops_ctx = SkillOpsContext {
                store: &store,
                snapshot: &ctx.snapshot,
                store_dir: &ctx.store_dir,
                skills_cfg: &ctx.skills_cfg,
                home_dir: &ctx.home_dir,
            };
            let outcome = install_skill_to_targets(ops_ctx, &id, &targets)?;
            Ok(map_multi_install_outcome(outcome))
        })
        .await?;
        if resp.succeeded_count > 0 {
            emit_skills_changed(&state);
        }
        Ok(Json(resp))
    })
    .await
}

/// Commits staged candidates into the library and installs them to any selected clients or projects.
async fn commit_import_and_install_skills(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::CommitAndInstallPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let staging = Arc::clone(&state.skill_staging);
        let targets = parse_direct_targets(payload.targets)?;
        let selections: Vec<CommitImportSelection> = payload
            .selections
            .into_iter()
            .map(|s| CommitImportSelection {
                subpath: s.subpath,
                dir_name_override: s.dir_name_override,
                variant_note: s.variant_note,
                extra_tags: s.extra_tags,
            })
            .collect();
        let resp = run_blocking(move || {
            let resolved_targets = resolve_skill_targets(&store, &ctx.home_dir)?;
            let ops_ctx = SkillOpsContext {
                store: &store,
                snapshot: &ctx.snapshot,
                store_dir: &ctx.store_dir,
                skills_cfg: &ctx.skills_cfg,
                home_dir: &ctx.home_dir,
            };
            let outcome = commit_import_and_install(
                ops_ctx,
                CommitAndInstallRequest {
                    staging_cache: &staging,
                    staging_id: &payload.staging_id,
                    selections: &selections,
                    targets: &targets,
                },
            )?;
            let mut summaries = Vec::with_capacity(outcome.skills.len());
            for rec in outcome.skills {
                let detail = get_library_skill_detail_with_targets(
                    &store,
                    &ctx.snapshot,
                    &ctx.store_dir,
                    &resolved_targets,
                    &rec.id,
                )?;
                summaries.push(map_skill_summary(detail.summary, &resolved_targets));
            }
            Ok(dto::CommitAndInstallResponse {
                skills: summaries,
                install_outcomes: outcome
                    .install_outcomes
                    .into_iter()
                    .map(map_multi_install_outcome)
                    .collect(),
            })
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(resp))
    })
    .await
}

/// Adopts or reuses an identical library copy of a local client skill and installs it directly to selected targets.
async fn adopt_and_install_skill_targets(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::AdoptAndInstallPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let targets = parse_direct_targets(payload.targets)?;
        let resp = run_blocking(move || {
            let ops_ctx = SkillOpsContext {
                store: &store,
                snapshot: &ctx.snapshot,
                store_dir: &ctx.store_dir,
                skills_cfg: &ctx.skills_cfg,
                home_dir: &ctx.home_dir,
            };
            let outcome = adopt_and_install_to_targets(
                ops_ctx,
                AdoptAndInstallRequest {
                    source_path: &payload.source_path,
                    variant_note: payload.variant_note,
                    targets: &targets,
                },
            )?;
            Ok(map_multi_install_outcome(outcome))
        })
        .await?;
        if resp.created_library_copy || resp.succeeded_count > 0 {
            emit_skills_changed(&state);
        }
        Ok(Json(resp))
    })
    .await
}

/// Previews the expected local `.git/info/exclude` state before installing a skill into a project.
async fn preview_project_git_exclude(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::PreviewProjectGitExcludePayload>,
) -> ZevanResult<impl IntoResponse> {
    let dir_name = validate_skill_dir_name(&payload.dir_name)?;
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let resp = run_blocking(move || {
        let dest = resolve_install_destination(
            &store,
            &ctx.snapshot,
            &ctx.home_dir,
            SkillTargetKind::Project,
            &payload.project_id,
            payload.target_client_id.as_deref(),
            &dir_name,
        )?;
        let Some(project_root) = dest.project_root.as_deref() else {
            return Err(ZevanError::Validation("project root missing".into()));
        };
        let report = preview_project_git_exclude_state(
            project_root,
            &dest.target_path,
            ctx.skills_cfg.git_exclude,
        );
        Ok(map_git_exclude_report(report))
    })
    .await?;
    Ok(Json(resp))
}
