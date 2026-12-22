//! Skill library CRUD, tags, safe file editing, and version history endpoints.

use std::sync::Arc;

use axum::{
    Json,
    extract::{Path, Query, State},
    response::IntoResponse,
};
use serde::Deserialize;

use crate::{
    error::{ZevanError, ZevanResult},
    secret::sha256_hex,
    skills::{
        frontmatter::update_skill_md_description,
        fs_util::{find_skill_md_path, format_posix_path, resolve_skill_payload_dir},
        install_health::SkillInstallHealth,
        presets::SHARED_TARGET_ID,
        registry::resolve_skill_targets,
        scanner::probe_unmanaged_locations_for_skill,
        versions::{
            delete_library_skill_file, delete_skill_version as core_delete_version,
            diff_skill_version as core_diff_version, read_library_skill_file,
            restore_skill_version as core_restore_version, save_library_skill_file,
        },
        workbench::{
            create_blank_library_skill, delete_library_skill_with_cleanup,
            get_library_skill_detail_with_targets, list_library_skills_with_targets,
            resolve_skill_tag_ids,
        },
    },
    state::GatewayState,
    store::now_unix_secs,
};

use super::super::dto;
use super::{
    build_skill_ctx, emit_skills_changed, load_single_skill_summary, map_client_target, map_diff,
    map_file_content, map_file_node, map_skill_summary, map_tag, map_unmanaged_location,
    map_version, run_blocking,
};

#[derive(Deserialize)]
pub(in crate::api) struct FilePathQuery {
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct VersionDiffQuery {
    against_version_id: Option<String>,
}

/// Returns the sidebar count without inspecting skill directories.
pub(in crate::api) async fn count_skills(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<Json<i64>> {
    let store = Arc::clone(&state.store);
    run_blocking(move || store.count_skills()).await.map(Json)
}

/// Lists all library skills, tags, and configured client/shared directory targets.
pub(in crate::api) async fn list_skills(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let resp = run_blocking(move || {
        let targets = resolve_skill_targets(&store, &ctx.home_dir)?;
        let shared_dir = targets
            .iter()
            .find(|t| t.id == SHARED_TARGET_ID)
            .map(|t| format_posix_path(&t.global_dir))
            .unwrap_or_default();
        let skills =
            list_library_skills_with_targets(&store, &ctx.snapshot, &ctx.store_dir, &targets)?;
        let tags = store
            .list_skill_tags()?
            .into_iter()
            .map(|(t, skill_count)| dto::SkillTagWithCountDto {
                id: t.id,
                name: t.name,
                created_at: t.created_at,
                skill_count,
            })
            .collect();
        let group_notes = store.list_skill_group_notes()?;
        Ok(dto::SkillsListResponse {
            store_dir: format_posix_path(&ctx.store_dir),
            default_install_mode: ctx.skills_cfg.default_install_mode,
            git_exclude: ctx.skills_cfg.git_exclude,
            shared_dir,
            skills: skills
                .into_iter()
                .map(|s| map_skill_summary(s, &targets))
                .collect(),
            tags,
            targets: targets.into_iter().map(map_client_target).collect(),
            group_notes,
        })
    })
    .await?;
    Ok(Json(resp))
}

/// Returns complete metadata, file tree, and version timeline for a single library skill.
pub(in crate::api) async fn get_skill_detail(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let detail = run_blocking(move || {
        let targets = resolve_skill_targets(&store, &ctx.home_dir)?;
        let detail = get_library_skill_detail_with_targets(
            &store,
            &ctx.snapshot,
            &ctx.store_dir,
            &targets,
            &id,
        )?;
        let unmanaged_locations = probe_unmanaged_locations_for_skill(
            &store,
            &ctx.store_dir,
            &targets,
            &detail.summary.record,
            &detail.summary.installs,
        )?
        .into_iter()
        .map(map_unmanaged_location)
        .collect();
        Ok(dto::SkillDetailResponse {
            skill: map_skill_summary(detail.summary, &targets),
            files: detail.files.into_iter().map(map_file_node).collect(),
            total_size_bytes: detail.total_size_bytes,
            versions: detail.versions.into_iter().map(map_version).collect(),
            unmanaged_locations,
        })
    })
    .await?;
    Ok(Json(detail))
}

/// Creates a brand-new blank skill inside the central library.
pub(in crate::api) async fn create_blank_skill(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::CreateBlankSkillPayload>,
) -> ZevanResult<impl IntoResponse> {
    tokio::spawn(create_blank_skill_locked(state, payload))
        .await
        .map_err(|err| ZevanError::Internal(format!("create blank skill task failed: {err}")))?
}

/// Holds exclusive access across skill creation and its first snapshot.
async fn create_blank_skill_locked(
    state: Arc<GatewayState>,
    payload: dto::CreateBlankSkillPayload,
) -> ZevanResult<Json<dto::SkillSummaryDto>> {
    let _skill_guard = state.write_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let summary = run_blocking(move || {
        let created = create_blank_library_skill(
            &store,
            &ctx.store_dir,
            &payload.dir_name,
            payload.display_name.as_deref(),
            payload.variant_note.as_deref(),
            &payload.description,
            &payload.tags,
        )?;
        load_single_skill_summary(&store, &ctx, &created.id)
    })
    .await?;
    emit_skills_changed(&state);
    Ok(Json(summary))
}

/// Updates display metadata and syncs description changes into `SKILL.md` frontmatter and snapshot history.
pub(in crate::api) async fn update_skill_meta(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(payload): Json<dto::UpdateSkillMetaPayload>,
) -> ZevanResult<impl IntoResponse> {
    tokio::spawn(update_skill_meta_locked(state, id, payload))
        .await
        .map_err(|err| ZevanError::Internal(format!("skill metadata task failed: {err}")))?
}

/// Serializes frontmatter and metadata updates with other library mutations.
async fn update_skill_meta_locked(
    state: Arc<GatewayState>,
    id: String,
    payload: dto::UpdateSkillMetaPayload,
) -> ZevanResult<Json<dto::SkillSummaryDto>> {
    let _skill_guard = state.write_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let summary = run_blocking(move || {
        store.ensure_writable()?;
        let existing = store
            .get_skill(&id)?
            .ok_or_else(|| ZevanError::NotFound(format!("skill `{id}` not found")))?;
        let display_name = payload
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&existing.display_name)
            .to_string();
        let variant_note = match payload.variant_note {
            Some(v) => {
                let t = v.trim();
                (!t.is_empty()).then(|| t.to_string())
            }
            None => existing.variant_note,
        };
        let description_changed = payload
            .description
            .as_deref()
            .is_some_and(|next| next != existing.description);
        let description = payload.description.unwrap_or(existing.description);
        if description_changed {
            let library_dir =
                resolve_skill_payload_dir(&ctx.store_dir, &existing.id, &existing.dir_name);
            if library_dir.is_dir() {
                let skill_md_path = find_skill_md_path(&library_dir)
                    .unwrap_or_else(|| library_dir.join("SKILL.md"));
                let rel_name = skill_md_path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("SKILL.md")
                    .to_string();
                let raw_md = if skill_md_path.is_file() {
                    std::fs::read_to_string(&skill_md_path).unwrap_or_default()
                } else {
                    String::new()
                };
                let updated_md =
                    update_skill_md_description(&raw_md, &existing.dir_name, description.trim());
                save_library_skill_file(
                    &store,
                    &ctx.store_dir,
                    &id,
                    &rel_name,
                    &updated_md,
                    false,
                    None,
                )?;
            }
        }
        store.update_skill_metadata(
            &id,
            &display_name,
            variant_note.as_deref(),
            &description,
            now_unix_secs(),
        )?;
        load_single_skill_summary(&store, &ctx, &id)
    })
    .await?;
    emit_skills_changed(&state);
    Ok(Json(summary))
}

/// Deletes a library skill along with all managed links, copies, and `.git/info/exclude` entries.
pub(in crate::api) async fn delete_skill(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        run_blocking(move || {
            delete_library_skill_with_cleanup(&store, &ctx.snapshot, &ctx.store_dir, &id)
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(dto::OkResponse { ok: true }))
    })
    .await
}

/// Deletes multiple library skills and their managed target links/copies cleanly.
pub(in crate::api) async fn batch_delete_skills(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::BatchDeleteSkillsPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let (changed, failures) = run_blocking(move || {
            let mut changed = 0;
            let mut failures = Vec::new();
            for sid in payload.skill_ids {
                match delete_library_skill_with_cleanup(
                    &store,
                    &ctx.snapshot,
                    &ctx.store_dir,
                    sid.trim(),
                ) {
                    Ok(()) => changed += 1,
                    Err(err) => failures.push((sid, err)),
                }
            }
            Ok((changed, failures))
        })
        .await?;
        super::finish_skill_batch(&state, changed, failures)?;
        Ok(Json(dto::OkResponse { ok: true }))
    })
    .await
}

/// Sets or clears a persisted UI display note for a skill group.
pub(in crate::api) async fn set_skill_group_note(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::SetSkillGroupNotePayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let store = Arc::clone(&state.store);
        let resp = run_blocking(move || {
            store.ensure_writable()?;
            let group_key = crate::store::validate_skill_group_key(&payload.group_key)?;
            let note = store.set_skill_group_note(&group_key, payload.note.as_deref())?;
            let group_notes = store.list_skill_group_notes()?;
            Ok(dto::SetSkillGroupNoteResponse {
                group_key,
                note,
                group_notes,
            })
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(resp))
    })
    .await
}

/// Lists all global skill tags with attached skill counts.
pub(in crate::api) async fn list_skill_tags(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let store = Arc::clone(&state.store);
    let tags = run_blocking(move || {
        Ok(store
            .list_skill_tags()?
            .into_iter()
            .map(|(t, skill_count)| dto::SkillTagWithCountDto {
                id: t.id,
                name: t.name,
                created_at: t.created_at,
                skill_count,
            })
            .collect())
    })
    .await?;
    Ok(Json(dto::SkillTagsListResponse { tags }))
}

/// Replaces all tags attached to a single library skill without editing `SKILL.md`.
pub(in crate::api) async fn set_skill_tags(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(payload): Json<dto::SetSkillTagsPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let summary = run_blocking(move || {
            let tag_ids = resolve_skill_tag_ids(&store, &payload.tags, true)?;
            store.set_skill_tags(&id, &tag_ids)?;
            load_single_skill_summary(&store, &ctx, &id)
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(summary))
    })
    .await
}

/// Batch adds/removes tags across multiple skills in SQLite.
pub(in crate::api) async fn batch_update_tags(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::BatchUpdateSkillTagsPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let store = Arc::clone(&state.store);
        run_blocking(move || {
            let add_ids = resolve_skill_tag_ids(&store, &payload.add_tags, true)?;
            let remove_ids = resolve_skill_tag_ids(&store, &payload.remove_tags, false)?;
            store.batch_update_skill_tags(&payload.skill_ids, &add_ids, &remove_ids)
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(dto::OkResponse { ok: true }))
    })
    .await
}

/// Renames a tag globally across all associated skills.
pub(in crate::api) async fn rename_skill_tag(
    State(state): State<Arc<GatewayState>>,
    Path(tag_id): Path<String>,
    Json(payload): Json<dto::RenameSkillTagPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let store = Arc::clone(&state.store);
        let tag = run_blocking(move || store.rename_skill_tag(&tag_id, &payload.name)).await?;
        emit_skills_changed(&state);
        Ok(Json(map_tag(tag)))
    })
    .await
}

/// Deletes a tag globally from the tag catalog and all skill associations.
pub(in crate::api) async fn delete_skill_tag(
    State(state): State<Arc<GatewayState>>,
    Path(tag_id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let store = Arc::clone(&state.store);
        run_blocking(move || {
            let deleted = store.delete_skill_tag(&tag_id)?;
            if !deleted {
                return Err(ZevanError::NotFound(format!(
                    "skill tag `{tag_id}` not found"
                )));
            }
            Ok(())
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(dto::OkResponse { ok: true }))
    })
    .await
}

/// Reads a single file inside a library skill directory with strict containment validation.
pub(in crate::api) async fn read_skill_file(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Query(q): Query<FilePathQuery>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let file =
        run_blocking(move || read_library_skill_file(&store, &ctx.store_dir, &id, &q.path)).await?;
    Ok(Json(with_edit_hash(map_file_content(file))))
}

/// Adds an edit precondition for the exact bytes shown in the editor.
fn with_edit_hash(file: dto::SkillFileContentDto) -> dto::LibrarySkillFileContentDto {
    let edit_hash = file.text.as_ref().map(|text| sha256_hex(text.as_bytes()));
    dto::LibrarySkillFileContentDto { file, edit_hash }
}

/// Writes or creates a skill file and saves an automatic local `edit` snapshot.
pub(in crate::api) async fn save_skill_file(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(payload): Json<dto::SaveSkillFilePayload>,
) -> ZevanResult<impl IntoResponse> {
    tokio::spawn(save_skill_file_locked(state, id, payload))
        .await
        .map_err(|err| ZevanError::Internal(format!("skill file save task failed: {err}")))?
}

/// Holds exclusive skill storage access through the filesystem write and snapshot.
async fn save_skill_file_locked(
    state: Arc<GatewayState>,
    id: String,
    payload: dto::SaveSkillFilePayload,
) -> ZevanResult<Json<dto::SaveSkillFileResponse>> {
    let _skill_guard = state.write_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let resp = run_blocking(move || {
        let (file, ver) = save_library_skill_file(
            &store,
            &ctx.store_dir,
            &id,
            &payload.path,
            &payload.content,
            payload.create_only,
            payload.expected_edit_hash.as_deref(),
        )?;
        let targets = resolve_skill_targets(&store, &ctx.home_dir)?;
        let summary = get_library_skill_detail_with_targets(
            &store,
            &ctx.snapshot,
            &ctx.store_dir,
            &targets,
            &id,
        )?
        .summary;
        let stale_install_count = summary
            .installs
            .iter()
            .filter(|i| i.health == SkillInstallHealth::Stale)
            .count();
        Ok(dto::SaveSkillFileResponse {
            file: with_edit_hash(map_file_content(file)),
            version: map_version(ver),
            stale_install_count,
        })
    })
    .await?;
    emit_skills_changed(&state);
    Ok(Json(resp))
}

/// Deletes a non-root file inside a library skill directory and saves an `edit` snapshot.
pub(in crate::api) async fn delete_skill_file(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Query(q): Query<FilePathQuery>,
) -> ZevanResult<impl IntoResponse> {
    tokio::spawn(delete_skill_file_locked(state, id, q))
        .await
        .map_err(|err| ZevanError::Internal(format!("delete skill file task failed: {err}")))?
}

/// Keeps exclusive access until the filesystem and snapshot update finish.
async fn delete_skill_file_locked(
    state: Arc<GatewayState>,
    id: String,
    q: FilePathQuery,
) -> ZevanResult<Json<dto::DeleteSkillFileResponse>> {
    let _skill_guard = state.write_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let ver = run_blocking(move || delete_library_skill_file(&store, &ctx.store_dir, &id, &q.path))
        .await?;
    emit_skills_changed(&state);
    Ok(Json(dto::DeleteSkillFileResponse {
        version: map_version(ver),
    }))
}

/// Computes unified line diffs between two saved versions or between a version and live files.
pub(in crate::api) async fn diff_skill_version(
    State(state): State<Arc<GatewayState>>,
    Path((id, version_id)): Path<(String, String)>,
    Query(q): Query<VersionDiffQuery>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let resp = run_blocking(move || {
        let (version, diffs) = core_diff_version(
            &store,
            &ctx.store_dir,
            &id,
            &version_id,
            q.against_version_id.as_deref(),
        )?;
        Ok(dto::SkillVersionDiffResponse {
            version: map_version(version),
            against_version_id: q.against_version_id,
            diffs: diffs.into_iter().map(map_diff).collect(),
        })
    })
    .await?;
    Ok(Json(resp))
}

/// Rolls a skill back to a selected snapshot while preserving a `pre_restore` backup first.
pub(in crate::api) async fn restore_skill_version(
    State(state): State<Arc<GatewayState>>,
    Path((id, version_id)): Path<(String, String)>,
) -> ZevanResult<impl IntoResponse> {
    tokio::spawn(restore_skill_version_locked(state, id, version_id))
        .await
        .map_err(|err| ZevanError::Internal(format!("restore skill version task failed: {err}")))?
}

/// Keeps exclusive access until the filesystem and snapshot update finish.
async fn restore_skill_version_locked(
    state: Arc<GatewayState>,
    id: String,
    version_id: String,
) -> ZevanResult<Json<dto::RestoreSkillVersionResponse>> {
    let _skill_guard = state.write_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let resp = run_blocking(move || {
        let (backup_ver, restored_ver) =
            core_restore_version(&store, &ctx.store_dir, &id, &version_id)?;
        let skill = load_single_skill_summary(&store, &ctx, &id)?;
        Ok(dto::RestoreSkillVersionResponse {
            backup_version: map_version(backup_ver),
            restored_version: map_version(restored_ver),
            skill,
        })
    })
    .await?;
    emit_skills_changed(&state);
    Ok(Json(resp))
}

/// Deletes a single historical version snapshot without modifying live skill files.
pub(in crate::api) async fn delete_skill_version(
    State(state): State<Arc<GatewayState>>,
    Path((id, version_id)): Path<(String, String)>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        run_blocking(move || {
            core_delete_version(&store, &ctx.store_dir, &id, &version_id)?;
            Ok(())
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(dto::OkResponse { ok: true }))
    })
    .await
}

#[cfg(test)]
mod tests {
    use axum::{
        body::{Body, to_bytes},
        http::{Request, StatusCode},
    };
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use super::*;
    use crate::{api::admin_api_routes, config::DataPaths};

    #[tokio::test]
    async fn conditional_file_save_rejects_stale_and_deleted_files_without_side_effects() {
        let temp = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(temp.path().join("data"));
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        state.set_skills_home_dir(temp.path().join("home"));
        let skill = create_blank_library_skill(
            &state.store,
            &paths.skills_dir,
            "demo",
            None,
            None,
            "Test skill",
            &[],
        )
        .unwrap();
        let app = admin_api_routes().with_state(state.clone());
        let files_route = format!("/skills/{}/files", skill.id);
        let request = |body: Value| {
            let req = Request::put(&files_route)
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap();
            app.clone().oneshot(req)
        };
        let read = || {
            let req = Request::get(format!("{files_route}/read?path=note.md"))
                .body(Body::empty())
                .unwrap();
            let app = app.clone();
            async move {
                let response = app.oneshot(req).await.unwrap();
                assert_eq!(response.status(), StatusCode::OK);
                serde_json::from_slice::<Value>(
                    &to_bytes(response.into_body(), 8192).await.unwrap(),
                )
                .unwrap()
            }
        };
        let save = |content: &str, hash: &Value| {
            request(json!({"path": "note.md", "content": content, "expectedEditHash": hash}))
        };
        assert_eq!(
            request(json!({"path": "note.md", "content": "same\n", "createOnly": true}))
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        let original = read().await;
        let updated = save("same\r\n", &original["editHash"]).await.unwrap();
        assert_eq!(updated.status(), StatusCode::OK);
        let response: Value =
            serde_json::from_slice(&to_bytes(updated.into_body(), 8192).await.unwrap()).unwrap();
        let seen = read().await;
        assert_eq!(seen["contentHash"], original["contentHash"]);
        assert_ne!(seen["editHash"], original["editHash"]);
        assert_eq!(seen["editHash"], response["file"]["editHash"]);

        let mut events = state.subscribe_events();
        assert_eq!(
            save("stale", &original["editHash"]).await.unwrap().status(),
            StatusCode::CONFLICT
        );
        assert_eq!(read().await["text"], "same\r\n");
        assert_eq!(
            save("another window", &seen["editHash"])
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            save("old confirmation", &seen["editHash"])
                .await
                .unwrap()
                .status(),
            StatusCode::CONFLICT
        );
        let latest = read().await;
        assert_eq!(latest["text"], "another window");
        let deleted = Request::delete(format!("{files_route}?path=note.md"))
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            app.clone().oneshot(deleted).await.unwrap().status(),
            StatusCode::OK
        );
        assert_eq!(
            save("do not recreate", &latest["editHash"])
                .await
                .unwrap()
                .status(),
            StatusCode::CONFLICT
        );
        assert!(matches!(
            read_library_skill_file(&state.store, &paths.skills_dir, &skill.id, "note.md"),
            Err(ZevanError::NotFound(_))
        ));
        assert_eq!(state.store.list_skill_versions(&skill.id).unwrap().len(), 5);
        for _ in 0..2 {
            assert!(matches!(
                events.try_recv(),
                Ok(dto::GatewayEvent::SkillsChanged { .. })
            ));
        }
        assert!(events.try_recv().is_err());
    }

    #[tokio::test]
    async fn concurrent_file_writes_keep_one_winner_per_precondition_and_one_snapshot() {
        let temp = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(temp.path().join("data"));
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        state.set_skills_home_dir(temp.path().join("home"));
        let skill = create_blank_library_skill(
            &state.store,
            &paths.skills_dir,
            "demo",
            None,
            None,
            "Test skill",
            &[],
        )
        .unwrap();
        let app = admin_api_routes().with_state(state.clone());
        let request = |content, expected_edit_hash: Option<&str>| {
            Request::put(format!("/skills/{}/files", skill.id))
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "path": "same.md",
                        "content": content,
                        "createOnly": expected_edit_hash.is_none(),
                        "expectedEditHash": expected_edit_hash,
                    })
                    .to_string(),
                ))
                .unwrap()
        };
        let mut events = state.subscribe_events();
        let (a, b) = tokio::join!(
            app.clone().oneshot(request("first", None)),
            app.clone().oneshot(request("second", None))
        );
        let winner = match (a.unwrap().status(), b.unwrap().status()) {
            (StatusCode::OK, StatusCode::CONFLICT) => "first",
            (StatusCode::CONFLICT, StatusCode::OK) => "second",
            statuses => unreachable!("expected one successful create, got {statuses:?}"),
        };
        let file =
            read_library_skill_file(&state.store, &paths.skills_dir, &skill.id, "same.md").unwrap();
        assert_eq!(file.text.as_deref(), Some(winner));
        assert_eq!(state.store.list_skill_versions(&skill.id).unwrap().len(), 2);

        let hash = sha256_hex(winner.as_bytes());
        let (a, b) = tokio::join!(
            app.clone().oneshot(request("first edit", Some(&hash))),
            app.oneshot(request("second edit", Some(&hash)))
        );
        let winner = match (a.unwrap().status(), b.unwrap().status()) {
            (StatusCode::OK, StatusCode::CONFLICT) => "first edit",
            (StatusCode::CONFLICT, StatusCode::OK) => "second edit",
            statuses => unreachable!("expected one successful edit, got {statuses:?}"),
        };
        let file =
            read_library_skill_file(&state.store, &paths.skills_dir, &skill.id, "same.md").unwrap();
        assert_eq!(file.text.as_deref(), Some(winner));
        assert_eq!(state.store.list_skill_versions(&skill.id).unwrap().len(), 3);
        for _ in 0..2 {
            assert!(matches!(
                events.try_recv(),
                Ok(dto::GatewayEvent::SkillsChanged { .. })
            ));
        }
        assert!(events.try_recv().is_err());
    }

    #[tokio::test]
    async fn delete_skill_version_endpoint_deletes_snapshots_emits_events_and_returns_404s() {
        let temp = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(temp.path().join("data"));
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        state.set_skills_home_dir(temp.path().join("home"));
        let skill = create_blank_library_skill(
            &state.store,
            &paths.skills_dir,
            "demo",
            None,
            None,
            "V1",
            &[],
        )
        .unwrap();
        let (_, v2) = save_library_skill_file(
            &state.store,
            &paths.skills_dir,
            &skill.id,
            "SKILL.md",
            "---\nname: demo\ndescription: V2\n---\nBody V2\n",
            false,
            None,
        )
        .unwrap();
        let v1 = state
            .store
            .list_skill_versions(&skill.id)
            .unwrap()
            .into_iter()
            .find(|v| v.version_num == 1)
            .unwrap();

        let app = admin_api_routes().with_state(state.clone());
        let mut events = state.subscribe_events();

        // Missing skill or version returns 404
        for url in [
            "/skills/nonexistent/versions/ver_missing".to_string(),
            format!("/skills/{}/versions/ver_missing", skill.id),
            format!("/skills/{}/versions/999", skill.id),
        ] {
            let res = app
                .clone()
                .oneshot(Request::delete(&url).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "url={url}");
        }
        assert!(events.try_recv().is_err());

        // Delete latest version (v2) by version ID
        let res = app
            .clone()
            .oneshot(
                Request::delete(format!("/skills/{}/versions/{}", skill.id, v2.id))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(matches!(
            events.try_recv(),
            Ok(dto::GatewayEvent::SkillsChanged { .. })
        ));

        // Verify GET detail reflects remaining v1 and live SKILL.md is untouched
        let detail_res = app
            .clone()
            .oneshot(
                Request::get(format!("/skills/{}", skill.id))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(detail_res.status(), StatusCode::OK);
        let detail_json: Value =
            serde_json::from_slice(&to_bytes(detail_res.into_body(), 65536).await.unwrap())
                .unwrap();
        let versions = detail_json["versions"].as_array().unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0]["id"], v1.id);
        let live_md =
            read_library_skill_file(&state.store, &paths.skills_dir, &skill.id, "SKILL.md")
                .unwrap();
        assert!(live_md.text.unwrap().contains("Body V2"));

        // Delete last remaining version (v1) by numeric version number
        let res = app
            .clone()
            .oneshot(
                Request::delete(format!("/skills/{}/versions/1", skill.id))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(matches!(
            events.try_recv(),
            Ok(dto::GatewayEvent::SkillsChanged { .. })
        ));
        assert!(
            state
                .store
                .list_skill_versions(&skill.id)
                .unwrap()
                .is_empty()
        );

        // Subsequent edit records a clean new v1 snapshot
        let edit_res = app
            .oneshot(
                Request::put(format!("/skills/{}/files", skill.id))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({
                            "path": "SKILL.md",
                            "content": "---\nname: demo\ndescription: V3\n---\nBody V3\n",
                            "createOnly": false,
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(edit_res.status(), StatusCode::OK);
        let after = state.store.list_skill_versions(&skill.id).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].version_num, 1);
    }
}
