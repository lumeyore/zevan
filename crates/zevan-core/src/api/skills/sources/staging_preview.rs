//! Read-only file tree and content preview endpoints strictly scoped to active `stg-*` staging IDs.

use std::{fs, path::PathBuf, sync::Arc};

use axum::{
    Json,
    extract::{Path, Query, State},
    response::IntoResponse,
};
use serde::{Deserialize, Serialize};

use crate::{
    api::dto,
    error::{ZevanError, ZevanResult},
    skills::{
        fs_util::{collect_skill_tree_sanitized, resolve_contained_path},
        git_source::{StagedImportEntry, is_valid_staging_id},
        versions::read_workbench_file_bounded,
    },
    state::GatewayState,
};

use super::super::{map_file_content, map_file_node, run_blocking};

#[derive(Deserialize)]
pub(in crate::api) struct StagedFilesQuery {
    subpath: Option<String>,
}

#[derive(Deserialize)]
pub(in crate::api) struct StagedFileReadQuery {
    subpath: Option<String>,
    path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StagedSkillFilesResponse {
    staging_id: String,
    subpath: String,
    files: Vec<dto::SkillFileNodeDto>,
    total_size_bytes: u64,
}

/// Resolves an active candidate directory strictly inside the staged import root.
fn resolve_staged_candidate_dir(
    entry: &StagedImportEntry,
    requested_subpath: Option<&str>,
) -> ZevanResult<(String, PathBuf)> {
    let trimmed = requested_subpath.map(str::trim).filter(|s| !s.is_empty());
    let candidate = match trimmed {
        Some(target) => entry.candidates.iter().find(|c| c.subpath == target),
        None => entry.candidates.first(),
    }
    .ok_or_else(|| ZevanError::NotFound("staged skill candidate not found".into()))?;

    let canon_root = fs::canonicalize(&entry.staging_root)
        .map_err(|_| ZevanError::NotFound("staged import directory not found".into()))?;
    let canon_dir = fs::canonicalize(&candidate.source_dir)
        .map_err(|_| ZevanError::NotFound("staged candidate directory not found".into()))?;
    if !canon_dir.starts_with(&canon_root) || !canon_dir.is_dir() {
        return Err(ZevanError::Validation(
            "staged candidate escapes staging root".into(),
        ));
    }
    Ok((candidate.subpath.clone(), canon_dir))
}

/// Lists sanitized files inside a staged skill candidate identified only by `staging_id`.
pub(in crate::api) async fn list_staged_skill_files(
    State(state): State<Arc<GatewayState>>,
    Path(staging_id): Path<String>,
    Query(q): Query<StagedFilesQuery>,
) -> ZevanResult<impl IntoResponse> {
    if !is_valid_staging_id(&staging_id) {
        return Err(ZevanError::Validation("invalid staging ID".into()));
    }
    let _skill_guard = state.read_skill_storage().await;
    let staging = Arc::clone(&state.skill_staging);
    let sid = staging_id.clone();
    let (subpath, files, total_size_bytes) = run_blocking(move || {
        staging.with_entry_read(&sid, |entry| {
            let (resolved_subpath, candidate_dir) =
                resolve_staged_candidate_dir(entry, q.subpath.as_deref())?;
            let tree = collect_skill_tree_sanitized(&candidate_dir)?;
            let files = tree.files.into_iter().map(map_file_node).collect();
            Ok((resolved_subpath, files, tree.total_bytes))
        })
    })
    .await?;
    Ok(Json(StagedSkillFilesResponse {
        staging_id,
        subpath,
        files,
        total_size_bytes,
    }))
}

/// Reads a single file for read-only preview from an active staged skill directory.
pub(in crate::api) async fn read_staged_skill_file(
    State(state): State<Arc<GatewayState>>,
    Path(staging_id): Path<String>,
    Query(q): Query<StagedFileReadQuery>,
) -> ZevanResult<impl IntoResponse> {
    if !is_valid_staging_id(&staging_id) {
        return Err(ZevanError::Validation("invalid staging ID".into()));
    }
    let _skill_guard = state.read_skill_storage().await;
    let staging = Arc::clone(&state.skill_staging);
    let content = run_blocking(move || {
        staging.with_entry_read(&staging_id, |entry| {
            let (_, candidate_dir) = resolve_staged_candidate_dir(entry, q.subpath.as_deref())?;
            let (norm_rel, full) = resolve_contained_path(&candidate_dir, &q.path)?;
            if !full.is_file() {
                return Err(ZevanError::NotFound(format!("file `{norm_rel}` not found")));
            }
            read_workbench_file_bounded(norm_rel, &full)
        })
    })
    .await?;
    Ok(Json(map_file_content(content)))
}
