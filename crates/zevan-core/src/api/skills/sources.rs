//! Multi-source inspection/import, upstream Git sync, full-machine scan, and drift resolution endpoints.

use std::sync::Arc;

use axum::{
    Json,
    extract::{Path, Query, State},
    response::IntoResponse,
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STD};
use serde::{Deserialize, Serialize};

use crate::{
    error::{ZevanError, ZevanResult},
    skills::{
        adopt::{
            AdoptGroupAction, DriftResolutionMode, ResolveDriftInput, adopt_scanned_skills,
            compare_external_skill_drift, list_unmanaged_skill_files, read_unmanaged_skill_file,
            resolve_external_skill_drift, trash_unmanaged_skill_dir,
        },
        discovery::recognize_git_source_input,
        fs_util::{format_posix_path, resolve_skill_payload_dir},
        git_source::{inspect_git_skills as core_inspect_git, is_valid_staging_id},
        git_sync::{GitPullBaseline, commit_git_skill_check_results, probe_git_skill_updates},
        registry::resolve_skill_targets,
        scanner::scan_all_for_adopt,
        versions::{ExternalSkillWriteCtx, write_external_skill_file},
        workbench::{
            CommitImportSelection, LibrarySkillSummary, commit_staged_skill_imports,
            inspect_local_skills_dir, inspect_skill_archive_bytes,
        },
    },
    state::GatewayState,
    store::{SkillRecord, ZevanStore},
};

use super::super::dto;
use super::{
    build_skill_ctx, emit_skills_changed, load_single_skill_summary, map_diff, map_file_content,
    map_file_node, map_scan_group, map_skill_summary, map_staged_entry, map_warning, run_blocking,
};

#[derive(Deserialize)]
pub(in crate::api) struct UnmanagedDirQuery {
    dir: String,
}

#[derive(Deserialize)]
pub(in crate::api) struct UnmanagedFileQuery {
    dir: String,
    path: String,
}

/// Request payload for `PUT /api/v1/skills/unmanaged/file`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct WriteUnmanagedFilePayload {
    dir: String,
    path: String,
    content: String,
}

/// Inspects a remote Git URL or `owner/repo` shorthand into staged candidates.
pub(in crate::api) async fn inspect_git_skills(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::InspectGitSkillPayload>,
) -> ZevanResult<impl IntoResponse> {
    let skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    drop(skill_guard);
    let entry = core_inspect_git(&state.skill_staging, &ctx.staging_dir, &payload.source).await?;
    Ok(Json(map_staged_entry(entry)))
}

/// Inspects a local filesystem skill folder into isolated staged candidates.
pub(in crate::api) async fn inspect_local_skills(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::InspectLocalSkillPayload>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let staging = Arc::clone(&state.skill_staging);
    let entry =
        run_blocking(move || inspect_local_skills_dir(&staging, &ctx.staging_dir, &payload.path))
            .await?;
    Ok(Json(map_staged_entry(entry)))
}

/// Decodes or reads from disk and safely extracts a `.zip` or `.skill` archive into staged candidates.
pub(in crate::api) async fn inspect_archive_skills(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::InspectArchiveSkillPayload>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let staging = Arc::clone(&state.skill_staging);
    let entry = run_blocking(move || {
        if let Some(raw_path) = payload
            .path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let file_path = std::path::PathBuf::from(raw_path);
            if !file_path.is_file() {
                return Err(ZevanError::NotFound(format!(
                    "skill archive `{raw_path}` not found"
                )));
            }
            let meta = std::fs::metadata(&file_path)?;
            if meta.len() > 64 * 1024 * 1024 {
                return Err(ZevanError::Validation(
                    "skill archive exceeds 64 MiB upload limit".into(),
                ));
            }
            let bytes = std::fs::read(&file_path)?;
            let name = payload
                .file_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    file_path
                        .file_name()
                        .and_then(|s| s.to_str())
                        .map(str::to_string)
                })
                .unwrap_or_else(|| "archive.skill".to_string());
            return inspect_skill_archive_bytes(&staging, &ctx.staging_dir, &name, &bytes, None);
        }

        let b64 = payload
            .content_base64
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ZevanError::Validation(
                    "provide either `contentBase64` or `path` for archive inspection".into(),
                )
            })?;
        let bytes = BASE64_STD
            .decode(b64)
            .map_err(|e| ZevanError::Validation(format!("invalid base64 archive: {e}")))?;
        let name = payload
            .file_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("archive.skill");
        inspect_skill_archive_bytes(&staging, &ctx.staging_dir, name, &bytes, None)
    })
    .await?;
    Ok(Json(map_staged_entry(entry)))
}

/// Response payload for DELETE /api/v1/skills/import/staging/{staging_id}
#[derive(Serialize)]
struct CancelStagedImportResponse {
    removed: bool,
}

/// Cancels a staged skill import and deletes its staging directory immediately
pub(in crate::api) async fn cancel_staged_skill_import(
    State(state): State<Arc<GatewayState>>,
    Path(staging_id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    if !is_valid_staging_id(&staging_id) {
        return Err(ZevanError::Validation("invalid staging ID".into()));
    }
    let _skill_guard = state.read_skill_storage().await;
    let staging = Arc::clone(&state.skill_staging);
    let removed = run_blocking(move || Ok(staging.remove(&staging_id))).await?;
    Ok(Json(CancelStagedImportResponse { removed }))
}

/// Admits user-selected staged candidates into the central skill library.
pub(in crate::api) async fn commit_skill_import(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::CommitSkillImportPayload>,
) -> ZevanResult<impl IntoResponse> {
    tokio::spawn(commit_skill_import_locked(state, payload))
        .await
        .map_err(|err| ZevanError::Internal(format!("skill import task failed: {err}")))?
}

/// Keeps the storage guard through the import commit and publishes its result.
async fn commit_skill_import_locked(
    state: Arc<GatewayState>,
    payload: dto::CommitSkillImportPayload,
) -> ZevanResult<Json<dto::CommitSkillImportResponse>> {
    let _skill_guard = state.write_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let staging = Arc::clone(&state.skill_staging);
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

    let skills = run_blocking(move || {
        let created = commit_staged_skill_imports(
            &store,
            &ctx.store_dir,
            &staging,
            &payload.staging_id,
            &selections,
        )?;
        Ok(created
            .into_iter()
            .map(|rec| committed_skill_summary(&store, &ctx.store_dir, rec))
            .collect())
    })
    .await?;
    emit_skills_changed(&state);
    Ok(Json(dto::CommitSkillImportResponse { skills }))
}

/// Builds a summary from a committed row without re-reading its on-disk checkout.
fn committed_skill_summary(
    store: &ZevanStore,
    store_dir: &std::path::Path,
    record: SkillRecord,
) -> dto::SkillSummaryDto {
    let library_dir = format_posix_path(&resolve_skill_payload_dir(
        store_dir,
        &record.id,
        &record.dir_name,
    ));
    let tags = store.list_tags_for_skill(&record.id).unwrap_or_else(|err| {
        tracing::warn!(skill_id = %record.id, %err, "could not load committed skill tags");
        Vec::new()
    });
    map_skill_summary(
        LibrarySkillSummary {
            logo_id: store.skill_logo_id(&record),
            record,
            library_dir,
            tags,
            installs: Vec::new(),
            has_stale_copy: false,
            has_broken_link: false,
        },
        &[],
    )
}

/// Checks all Git-sourced skills in the library for upstream commit updates.
pub(in crate::api) async fn check_git_updates(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let git_skills = {
            let _skill_guard = state.read_skill_storage().await;
            let store = Arc::clone(&state.store);
            run_blocking(move || {
                Ok(store
                    .list_skills()?
                    .into_iter()
                    .filter(|s| s.source_type == "git" && s.source_ref.is_some())
                    .collect::<Vec<_>>())
            })
            .await?
        };
        if git_skills.is_empty() {
            return Ok(Json(dto::CheckSkillUpdatesResponse {
                checked_count: 0,
                updates: Vec::new(),
            }));
        }

        let probed = probe_git_skill_updates(git_skills).await;
        if probed.is_empty() {
            return Ok(Json(dto::CheckSkillUpdatesResponse {
                checked_count: 0,
                updates: Vec::new(),
            }));
        }

        let updates = {
            let _skill_guard = state.write_skill_storage().await;
            let ctx = build_skill_ctx(&state);
            let store = Arc::clone(&state.store);
            run_blocking(move || commit_git_skill_check_results(&store, &ctx.store_dir, &probed))
                .await?
        };
        let dto_updates: Vec<dto::SkillUpdateStatusDto> = updates
            .into_iter()
            .map(|u| dto::SkillUpdateStatusDto {
                skill_id: u.skill_id,
                has_upstream_update: u.has_upstream_update,
                has_local_edits: u.has_local_edits,
                content_hash: u.content_hash,
            })
            .collect();
        let checked_count = dto_updates.len();
        if checked_count > 0 {
            emit_skills_changed(&state);
        }
        Ok(Json(dto::CheckSkillUpdatesResponse {
            checked_count,
            updates: dto_updates,
        }))
    })
    .await
}

/// Carries an optional confirmation tied to a checked Git checkout.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct GitPullQuery {
    checked_content_hash: Option<String>,
}

/// Pulls upstream files after checking the checkout and preserving the previous version.
pub(in crate::api) async fn pull_git_update(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Query(query): Query<GitPullQuery>,
) -> ZevanResult<impl IntoResponse> {
    tokio::spawn(run_git_pull(state, id, query))
        .await
        .map_err(|err| ZevanError::Internal(format!("git pull task failed: {err}")))?
}

/// Fetches outside the storage lock and acquires exclusive access to commit.
async fn run_git_pull(
    state: Arc<GatewayState>,
    id: String,
    query: GitPullQuery,
) -> ZevanResult<Json<dto::PullSkillUpdateResponse>> {
    let (baseline, staging_dir) = {
        let _skill_guard = state.read_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let baseline = run_blocking(move || {
            GitPullBaseline::read(
                &store,
                &ctx.store_dir,
                &id,
                query.checked_content_hash.as_deref(),
            )
        })
        .await?;
        (baseline, ctx.staging_dir)
    };
    let (staged, candidate) = baseline.fetch(&state.skill_staging, &staging_dir).await?;

    let _skill_guard = state.write_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let staging = Arc::clone(&state.skill_staging);
    let (outcome, skill) = run_blocking(move || {
        let staging_id = staged.staging_id.clone();
        let outcome = staging.with_entry_read(&staging_id, |_| {
            baseline.commit(&store, &ctx.store_dir, staged, candidate)
        });
        staging.remove(&staging_id);
        let outcome = outcome?;
        let skill = load_single_skill_summary(&store, &ctx, &outcome.skill.id)
            .unwrap_or_else(|err| {
                tracing::warn!(skill_id = %outcome.skill.id, %err, "could not load Git pull summary");
                committed_skill_summary(&store, &ctx.store_dir, outcome.skill.clone())
            });
        Ok((outcome, skill))
    })
    .await?;
    emit_skills_changed(&state);
    Ok(Json(dto::PullSkillUpdateResponse {
        skill,
        fallback_reason: outcome.fallback_reason,
        has_local_edits: outcome.has_local_edits,
        warnings: outcome.warnings.into_iter().map(map_warning).collect(),
    }))
}

/// Scans shared, client global, and registered project directories for adoptable external skills.
pub(in crate::api) async fn scan_installed_skills(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let groups = run_blocking(move || {
        let found = scan_all_for_adopt(&store, &ctx.snapshot, &ctx.store_dir, &ctx.home_dir)?;
        Ok(found.into_iter().map(map_scan_group).collect())
    })
    .await?;
    Ok(Json(dto::ScanSkillsResponse { groups }))
}

/// Adopts scanned external skills into the central library with optional conflict resolutions.
pub(in crate::api) async fn adopt_skills(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::AdoptSkillsPayload>,
) -> ZevanResult<impl IntoResponse> {
    tokio::spawn(adopt_skills_locked(state, payload))
        .await
        .map_err(|err| ZevanError::Internal(format!("adopt skills task failed: {err}")))?
}

/// Holds exclusive access across the library update and any new snapshot references.
async fn adopt_skills_locked(
    state: Arc<GatewayState>,
    payload: dto::AdoptSkillsPayload,
) -> ZevanResult<Json<dto::AdoptSkillsResponse>> {
    let _skill_guard = state.write_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let actions: Vec<AdoptGroupAction> = payload
        .actions
        .into_iter()
        .map(|a| match a {
            dto::AdoptGroupActionDto::Skip => AdoptGroupAction::Skip,
            dto::AdoptGroupActionDto::PickSource {
                dir_name,
                chosen_path,
                variant_note,
                sync_others,
                replace_original_with_link,
            } => AdoptGroupAction::PickSource {
                dir_name,
                chosen_path,
                variant_note,
                sync_others,
                replace_original_with_link,
            },
            dto::AdoptGroupActionDto::KeepSeparate { dir_name, items } => {
                AdoptGroupAction::KeepSeparate {
                    dir_name,
                    items: items
                        .into_iter()
                        .map(|i| (i.path, i.variant_note, i.replace_original_with_link))
                        .collect(),
                }
            }
        })
        .collect();

    let adopted = run_blocking(move || {
        let targets = resolve_skill_targets(&store, &ctx.home_dir)?;
        let created = adopt_scanned_skills(
            &store,
            &ctx.snapshot,
            &ctx.store_dir,
            &ctx.skills_cfg,
            &ctx.home_dir,
            actions,
        )?;
        let mut summaries = Vec::with_capacity(created.len());
        for rec in created {
            let detail = crate::skills::workbench::get_library_skill_detail_with_targets(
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
}

/// Compares line diffs between an unmanaged external directory and a library skill sharing its name.
pub(in crate::api) async fn compare_skill_drift(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::CompareSkillDriftPayload>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let resp = run_blocking(move || {
        let (library_hash, target_hash, diffs) = compare_external_skill_drift(
            &store,
            &ctx.snapshot,
            &ctx.store_dir,
            &ctx.home_dir,
            &payload.target_path,
            &payload.library_skill_id,
        )?;
        Ok(dto::SkillDriftDiffResponse {
            library_skill_id: payload.library_skill_id,
            target_path: payload.target_path,
            library_hash,
            target_hash,
            diffs: diffs.into_iter().map(map_diff).collect(),
        })
    })
    .await?;
    Ok(Json(resp))
}

/// Resolves version drift by pushing the library version, writing target changes back, or keeping both.
pub(in crate::api) async fn resolve_skill_drift(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::ResolveSkillDriftPayload>,
) -> ZevanResult<impl IntoResponse> {
    tokio::spawn(resolve_skill_drift_locked(state, payload))
        .await
        .map_err(|err| ZevanError::Internal(format!("resolve skill drift task failed: {err}")))?
}

/// Holds exclusive access across the library update and any new snapshot references.
async fn resolve_skill_drift_locked(
    state: Arc<GatewayState>,
    payload: dto::ResolveSkillDriftPayload,
) -> ZevanResult<Json<dto::ResolveSkillDriftResponse>> {
    let _skill_guard = state.write_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let mode = match payload.resolution {
        dto::DriftResolutionDto::LibraryWins => DriftResolutionMode::LibraryWins,
        dto::DriftResolutionDto::TargetWinsWriteback => DriftResolutionMode::TargetWinsWriteback,
        dto::DriftResolutionDto::KeepSeparate => DriftResolutionMode::KeepSeparate,
    };
    let resp = run_blocking(move || {
        let maybe_rec = resolve_external_skill_drift(
            &store,
            &ctx.snapshot,
            &ctx.store_dir,
            &ctx.skills_cfg,
            &ctx.home_dir,
            ResolveDriftInput {
                target_path: payload.target_path,
                library_skill_id: payload.library_skill_id,
                resolution: mode,
                variant_note: payload.variant_note,
            },
        )?;
        let skill = match maybe_rec {
            Some(rec) => Some(load_single_skill_summary(&store, &ctx, &rec.id)?),
            None => None,
        };
        Ok(dto::ResolveSkillDriftResponse { skill })
    })
    .await?;
    emit_skills_changed(&state);
    Ok(Json(resp))
}

/// Lists all files inside a read-only external/unmanaged skill folder bounded by known roots.
pub(in crate::api) async fn list_unmanaged_files(
    State(state): State<Arc<GatewayState>>,
    Query(q): Query<UnmanagedDirQuery>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let dir = q.dir.clone();
    let (files, total_size_bytes) = run_blocking(move || {
        let tree = list_unmanaged_skill_files(&store, &ctx.snapshot, &ctx.home_dir, &q.dir)?;
        let files = tree.files.into_iter().map(map_file_node).collect();
        Ok((files, tree.total_bytes))
    })
    .await?;
    Ok(Json(dto::UnmanagedFilesResponse {
        dir,
        files,
        total_size_bytes,
    }))
}

/// Reads a single file for read-only inspection from an unmanaged skill folder.
pub(in crate::api) async fn read_unmanaged_file(
    State(state): State<Arc<GatewayState>>,
    Query(q): Query<UnmanagedFileQuery>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let content = run_blocking(move || {
        read_unmanaged_skill_file(&store, &ctx.snapshot, &ctx.home_dir, &q.dir, &q.path)
    })
    .await?;
    Ok(Json(map_file_content(content)))
}

/// Atomically writes or creates a UTF-8 text file inside a valid external skill directory.
pub(in crate::api) async fn write_unmanaged_file(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<WriteUnmanagedFilePayload>,
) -> ZevanResult<impl IntoResponse> {
    tokio::spawn(write_unmanaged_file_locked(state, payload))
        .await
        .map_err(|err| {
            ZevanError::Internal(format!("external skill file write task failed: {err}"))
        })?
}

/// Holds exclusive skill storage access through the external write and cache invalidation.
async fn write_unmanaged_file_locked(
    state: Arc<GatewayState>,
    payload: WriteUnmanagedFilePayload,
) -> ZevanResult<Json<dto::SkillFileContentDto>> {
    let _skill_guard = state.write_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let data_root = state.paths.root.clone();
    let content = run_blocking(move || {
        write_external_skill_file(
            ExternalSkillWriteCtx {
                store: &store,
                snapshot: &ctx.snapshot,
                store_dir: &ctx.store_dir,
                home_dir: &ctx.home_dir,
                data_root: &data_root,
            },
            &payload.dir,
            &payload.path,
            &payload.content,
        )
    })
    .await?;
    emit_skills_changed(&state);
    Ok(Json(map_file_content(content)))
}

/// Moves an unmanaged global/client skill folder to the OS Recycle Bin; rejects native project repo skills.
pub(in crate::api) async fn remove_unmanaged_skill(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::RemoveUnmanagedSkillPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        run_blocking(move || {
            trash_unmanaged_skill_dir(&store, &ctx.snapshot, &ctx.home_dir, &payload.dir)
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(dto::OkResponse { ok: true }))
    })
    .await
}

/// Synchronously recognizes a GitHub repository, shorthand, subdirectory, or `SKILL.md` link without network I/O.
pub(super) async fn recognize_git_skill_source(
    Json(payload): Json<dto::RecognizeGitSourcePayload>,
) -> impl IntoResponse {
    match recognize_git_source_input(&payload.source) {
        Ok(rec) => {
            let (owner, repo) = rec
                .parsed
                .github_repo
                .map(|(o, r)| (Some(o), Some(r)))
                .unwrap_or((None, None));
            Json(dto::RecognizeGitSourceResponse {
                valid: true,
                kind: Some(rec.kind.as_str().to_string()),
                repo_url: Some(rec.parsed.repo_url),
                canonical_ref: Some(rec.parsed.canonical_ref),
                owner,
                repo,
                branch_hint: rec.parsed.branch_hint,
                subpath_hint: rec.parsed.subpath_hint,
                error_code: None,
                error_message: None,
                examples: Vec::new(),
            })
        }
        Err(err) => Json(dto::RecognizeGitSourceResponse {
            valid: false,
            kind: None,
            repo_url: None,
            canonical_ref: None,
            owner: None,
            repo: None,
            branch_hint: None,
            subpath_hint: None,
            error_code: Some(err.code.to_string()),
            error_message: Some(err.message),
            examples: err.examples.into_iter().map(str::to_string).collect(),
        }),
    }
}

mod staging_preview;
pub(in crate::api) use staging_preview::{list_staged_skill_files, read_staged_skill_file};

#[cfg(test)]
mod staging_tests;
#[cfg(test)]
mod tests;
