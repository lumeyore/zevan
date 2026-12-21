//! Configuration backup import/export and local client config scanning endpoints.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{
    Json,
    body::{Body, Bytes, to_bytes},
    extract::{Query, State},
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use zevan_import::{ScanRequest, scan_configs};

use crate::{
    backup::{
        BackupActionPayload, BackupImportResponse, precheck_manifest_revisions,
        push_import_probe_targets,
    },
    config::{
        ProjectManifest, ProjectScope, UpstreamDef, normalize_optional_text, save_versioned_json,
        validate_project_id, validate_project_manifest,
    },
    error::{ApiErrorBody, ErrorCode, ZevanError, ZevanResult, current_request_id},
    skills::backup::SkillsBackupLimits,
    state::GatewayState,
};

use super::{dto, upstreams_lifecycle::normalize_and_validate_project_scope_with};

// The compact request wrapper budgets for the longest supported mode
const BACKUP_REQUEST_WRAPPER_BYTES: usize = br#"{"mode":"overwrite","backup":}"#.len();
const MIN_BACKUP_BODY_LIMIT_BYTES: usize = 64 * 1024 * 1024;

fn effective_backup_body_limit(snap: &crate::config::ConfigSnapshot) -> usize {
    snap.config
        .data
        .remote_backup
        .max_upload_bytes()
        .max(MIN_BACKUP_BODY_LIMIT_BYTES)
}

pub(super) enum BackupApiError {
    PayloadTooLarge(String),
    Core(ZevanError),
}

impl From<ZevanError> for BackupApiError {
    fn from(err: ZevanError) -> Self {
        Self::Core(err)
    }
}

impl IntoResponse for BackupApiError {
    fn into_response(self) -> Response {
        match self {
            Self::PayloadTooLarge(message) => (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(ApiErrorBody {
                    code: ErrorCode::ValidationError,
                    error: message,
                    request_id: current_request_id()
                        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                }),
            )
                .into_response(),
            Self::Core(err) => err.into_response(),
        }
    }
}

async fn read_backup_body(body: Body, limit: usize) -> Result<Bytes, BackupApiError> {
    to_bytes(body, limit).await.map_err(|err| {
        let is_limit = err
            .to_string()
            .to_ascii_lowercase()
            .contains("length limit");
        if is_limit {
            let limit_mib = limit / (1024 * 1024);
            BackupApiError::PayloadTooLarge(format!(
                "backup request body exceeds the configured {limit_mib} MiB HTTP import request size limit"
            ))
        } else {
            BackupApiError::Core(ZevanError::Validation(format!(
                "failed to read backup request body: {err}"
            )))
        }
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BackupExportQuery {
    // Toggle redaction of sensitive fields
    redact: Option<bool>,
    // Optional opt-in bundling of central library skills
    #[serde(alias = "include_skills")]
    include_skills: Option<bool>,
}

/// Exports a structured configuration backup bundle.
pub(super) async fn backup_export(
    State(state): State<Arc<GatewayState>>,
    Query(q): Query<BackupExportQuery>,
) -> ZevanResult<impl IntoResponse> {
    let snap = state.current_snapshot();
    let redact = q.redact.unwrap_or(true);
    let include_skills = q.include_skills.unwrap_or(false);
    let _skill_guard = if include_skills {
        Some(state.read_skill_storage().await)
    } else {
        None
    };
    let store = Arc::clone(&state.store);
    let skills_dir = state.paths.effective_skills_dir(&snap.config.data.skills);
    let body_limit = effective_backup_body_limit(&snap);
    let limits = snap.config.data.remote_backup.skills_backup_limits();
    let (bytes, skipped_count) = tokio::task::spawn_blocking(move || -> ZevanResult<_> {
        let mut bundle = crate::backup::build_export_bundle(&snap, redact);
        let mut skipped_count = 0usize;
        if include_skills {
            let outcome = crate::skills::backup::export_skills_bundle_with_limits(
                &store,
                &skills_dir,
                limits,
            )?;
            bundle.skills = Some(outcome.bundle);
            skipped_count = outcome.skipped_skills.len();
        }
        let json = serde_json::to_vec(&bundle)
            .map_err(|err| ZevanError::Internal(format!("backup serialization failed: {err}")))?;
        if json.len() > body_limit.saturating_sub(BACKUP_REQUEST_WRAPPER_BYTES) {
            let limit_mib = body_limit / (1024 * 1024);
            return Err(ZevanError::Validation(format!(
                "backup exceeds the configured {limit_mib} MiB HTTP import request size limit"
            )));
        }
        Ok((json, skipped_count))
    })
    .await
    .map_err(|e| ZevanError::Internal(format!("backup export worker failed: {e}")))??;
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    if skipped_count > 0
        && let Ok(val) = HeaderValue::from_str(&skipped_count.to_string())
    {
        headers.insert(HeaderName::from_static("x-zevan-skipped-skills-count"), val);
    }
    Ok((headers, bytes))
}

/// Previews diffs for importing a backup bundle.
pub(super) async fn backup_preview(
    State(state): State<Arc<GatewayState>>,
    body: Body,
) -> Result<impl IntoResponse, BackupApiError> {
    let snap = state.current_snapshot();
    let body_limit = effective_backup_body_limit(&snap);
    let body_bytes = read_backup_body(body, body_limit).await?;
    let payload = crate::backup::parse_backup_action_payload(&body_bytes)?;
    let _skill_guard = if payload.backup.skills.is_some() {
        Some(state.read_skill_storage().await)
    } else {
        None
    };
    let snap = state.current_snapshot();
    let limits = snap.config.data.remote_backup.skills_backup_limits();
    let store = Arc::clone(&state.store);
    let skills_dir = state.paths.effective_skills_dir(&snap.config.data.skills);
    let preview = tokio::task::spawn_blocking(move || -> ZevanResult<_> {
        let mut resp = crate::backup::preview_backup(&snap, &payload.backup, payload.mode)?;
        let (skills_diff, skills_warn) = crate::skills::backup::preview_skills_backup_with_limits(
            &store,
            &skills_dir,
            payload.backup.skills.as_ref(),
            payload.mode,
            limits,
        )?;
        resp.skills = skills_diff;
        resp.warnings.extend(skills_warn);
        Ok(resp)
    })
    .await
    .map_err(|e| ZevanError::Internal(format!("backup preview worker failed: {e}")))??;
    Ok(Json(preview))
}

/// Applies a configuration backup bundle import.
pub(super) async fn backup_import(
    State(state): State<Arc<GatewayState>>,
    body: Body,
) -> Result<impl IntoResponse, BackupApiError> {
    let snap = state.current_snapshot();
    let body_limit = effective_backup_body_limit(&snap);
    let body_bytes = read_backup_body(body, body_limit).await?;
    let payload = crate::backup::parse_backup_action_payload(&body_bytes)?;
    let limits = snap.config.data.remote_backup.skills_backup_limits();
    let response = tokio::spawn(apply_backup_import_with_limits(
        Arc::clone(&state),
        payload,
        limits,
    ))
    .await
    .map_err(|e| ZevanError::Internal(format!("backup import task failed: {e}")))??;
    state.notify_remote_backup_change();
    Ok(Json(response))
}

/// Holds the skill mutation lock through commit and event publication independently of the request.
pub(crate) async fn apply_backup_import_with_limits(
    state: Arc<GatewayState>,
    payload: BackupActionPayload,
    limits: SkillsBackupLimits,
) -> ZevanResult<BackupImportResponse> {
    let _skill_guard = state.write_skill_storage().await;
    apply_locked_import(Arc::clone(&state), payload, limits).await
}

pub(crate) async fn apply_locked_import(
    state: Arc<GatewayState>,
    payload: BackupActionPayload,
    limits: SkillsBackupLimits,
) -> ZevanResult<BackupImportResponse> {
    let import_mode = payload.mode;
    let has_skill_group_notes = payload
        .backup
        .skills
        .as_ref()
        .is_some_and(|skills| !skills.group_notes.is_empty());
    let snap = state.current_snapshot();
    let old_project_roots: HashMap<String, String> = snap
        .projects
        .iter()
        .map(|(id, p)| (id.clone(), p.data.root.clone()))
        .collect();
    let paths = state.paths.clone();
    let store = Arc::clone(&state.store);
    let outcome = tokio::task::spawn_blocking(move || -> ZevanResult<_> {
        let prepared_skills = crate::skills::backup::prepare_skills_import_with_limits(
            payload.backup.skills.as_ref(),
            payload.mode,
            limits,
        )?;
        let skills_dir = paths.effective_skills_dir(&snap.config.data.skills);
        let staged_skills = prepared_skills
            .map(|prepared| prepared.prepare_commit(&store, &skills_dir))
            .transpose()?;
        let res =
            crate::backup::commit_import(&paths, &snap, &payload.backup, payload.mode, || {
                staged_skills
                    .map(|s| s.commit(&store))
                    .transpose()
                    .map(Option::unwrap_or_default)
            })?;
        Ok(res)
    })
    .await
    .map_err(|e| ZevanError::Internal(format!("backup import worker failed: {e}")))??;
    state.reload_from_disk().await?;

    if import_mode == crate::backup::BackupMode::Overwrite {
        let fresh_snap = state.current_snapshot();
        for (pid, old_root) in old_project_roots {
            let Some(new_proj) = fresh_snap.projects.get(&pid) else {
                continue;
            };
            if !crate::skills::fs_links::paths_overlap(
                Path::new(&old_root),
                Path::new(&new_proj.data.root),
            ) {
                let store_clean = Arc::clone(&state.store);
                let snap_clean = Arc::clone(&fresh_snap);
                let old_path = PathBuf::from(&old_root);
                let _ = tokio::task::spawn_blocking(move || {
                    crate::skills::installer::cleanup_project_skill_installs(
                        &store_clean,
                        &snap_clean,
                        &pid,
                        Some(&old_path),
                    )
                })
                .await;
            }
        }
    }

    // Clear stale unregistered-rejection records for newly added projects
    if !outcome.projects.added.is_empty() {
        let added = outcome.projects.added.clone();
        let _ = super::run_store_read(&state.store, move |store| {
            for pid in &added {
                let _ = store.clear_rejected("unregistered_project", Some(pid));
            }
            Ok(())
        })
        .await;
    }

    // Reload snapshot already completed when disk config committed; spawn managed services and reconcile probes.
    state.spawn_always_on_managed_services();

    // Dispatch probes for enabled remote upstreams
    let mut probed_count = 0usize;
    for (scope, name) in &outcome.changed_upstreams {
        state.reset_offline_recheck_backoff(scope, name);
        if state.spawn_upstream_auto_probe(scope.clone(), name.clone()) {
            probed_count += 1;
        }
    }

    if !outcome.skills.added.is_empty()
        || !outcome.skills.overwritten.is_empty()
        || has_skill_group_notes
    {
        let _ = state.event_tx.send(dto::GatewayEvent::SkillsChanged {
            ts: crate::store::now_unix_secs(),
        });
    }

    Ok(BackupImportResponse {
        ok: true,
        mode: outcome.mode,
        backup_dir: outcome.backup_dir,
        global: outcome.global,
        projects: outcome.projects,
        project_upstreams: outcome.project_upstreams,
        skills: outcome.skills,
        probed_count,
    })
}

/// Request payload for scanning local client configurations.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct ImportScanPayload {
    // Include user-level global client config files
    #[serde(default = "default_include_user_files")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    include_user_files: bool,
    // Project root directories to scan
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<Vec<String>>", optional))]
    project_roots: Vec<PathBuf>,
}

fn default_include_user_files() -> bool {
    true
}

/// Scans existing local MCP client configuration files.
pub(super) async fn import_scan(
    Json(payload): Json<ImportScanPayload>,
) -> ZevanResult<impl IntoResponse> {
    let req = ScanRequest {
        include_user_files: payload.include_user_files,
        user_home: None,
        app_data_dir: None,
        project_roots: payload.project_roots,
    };
    let result = tokio::task::spawn_blocking(move || scan_configs(&req))
        .await
        .map_err(|err| ZevanError::Internal(format!("config scan task aborted: {err}")))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct ImportApplyItem {
    scope: String,
    #[cfg_attr(test, ts(optional = nullable))]
    project_root: Option<String>,
    #[cfg_attr(test, ts(optional = nullable))]
    project_name: Option<String>,
    name: String,
    definition: UpstreamDef,
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct ImportApplyPayload {
    items: Vec<ImportApplyItem>,
}

/// Applies selected import candidates into Zevan manifests.
pub(super) async fn import_apply(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<ImportApplyPayload>,
) -> ZevanResult<impl IntoResponse> {
    if payload.items.is_empty() {
        return Ok(Json(dto::ImportApplyResponse {
            ok: true,
            imported: 0,
            created: 0,
            updated: 0,
        }));
    }

    let snap = state.current_snapshot();
    let mut global_manifest = snap.global.data.clone();
    let mut global_dirty = false;

    let mut project_manifests: HashMap<String, ProjectManifest> = snap
        .projects
        .iter()
        .map(|(k, v)| (k.clone(), v.data.clone()))
        .collect();
    let mut dirty_projects = HashSet::new();
    let mut referenced_projects = HashSet::new();
    let mut added_projects = HashSet::new();
    let mut batch_new_project_cases: HashMap<String, String> = HashMap::new();
    let mut seen_targets: HashSet<String> = HashSet::new();
    let mut duplicate_targets: Vec<String> = Vec::new();
    let mut created = 0usize;
    let mut updated = 0usize;

    let mut known_projects: HashMap<String, String> = snap
        .projects
        .keys()
        .map(|k| (k.to_ascii_lowercase(), k.clone()))
        .collect();
    let mut item_project_targets: Vec<Option<String>> = Vec::with_capacity(payload.items.len());
    for item in &payload.items {
        let scope = item.scope.trim();
        if scope.eq_ignore_ascii_case("global") {
            item_project_targets.push(None);
            continue;
        }
        validate_project_id(scope)?;
        let target_pid = if let Some((existing_pid, _)) = snap.find_project_case_insensitive(scope)
        {
            existing_pid.to_string()
        } else {
            let lower = scope.to_ascii_lowercase();
            if let Some(prev) = batch_new_project_cases.get(&lower)
                && prev != scope
            {
                return Err(ZevanError::Validation(format!(
                    "import batch contains case-conflicting project IDs `{scope}` and `{prev}`"
                )));
            }
            batch_new_project_cases
                .entry(lower.clone())
                .or_insert_with(|| scope.to_string());
            known_projects
                .entry(lower)
                .or_insert_with(|| scope.to_string());
            added_projects.insert(scope.to_string());
            scope.to_string()
        };
        referenced_projects.insert(target_pid.clone());
        if !project_manifests.contains_key(&target_pid) {
            let root = item
                .project_root
                .as_deref()
                .map(|s| s.trim().replace('\\', "/"))
                .unwrap_or_else(|| ".".to_string());
            let display = item
                .project_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| target_pid.clone());
            project_manifests.insert(
                target_pid.clone(),
                ProjectManifest {
                    name: display,
                    root,
                    ..ProjectManifest::default()
                },
            );
            dirty_projects.insert(target_pid.clone());
        }
        item_project_targets.push(Some(target_pid));
    }

    let mut probe_targets: Vec<(String, String)> = Vec::new();
    for (item, target_pid) in payload.items.iter().zip(item_project_targets) {
        let name = item.name.trim();
        let mut def = item.definition.clone();
        def.description = normalize_optional_text(def.description.as_deref());
        def.icon = normalize_optional_text(def.icon.as_deref());
        def.note = normalize_optional_text(def.note.as_deref());
        def.normalize_visibility_rules(&snap.config.data);
        let dup_scope = if let Some(pid) = target_pid {
            def.project_scope = ProjectScope::selected(vec![pid.clone()]);
            def.validate(name)?;
            pid
        } else {
            normalize_and_validate_project_scope_with(name, &mut def, |pid| {
                known_projects
                    .get(&pid.to_ascii_lowercase())
                    .map(String::as_str)
            })?;
            def.validate(name)?;
            "global".to_string()
        };

        let dup_key = name.to_ascii_lowercase();
        if !seen_targets.insert(dup_key) {
            let dup_label = format!("{dup_scope}/{name}");
            if !duplicate_targets.contains(&dup_label) {
                duplicate_targets.push(dup_label);
            }
            continue;
        }
        if global_manifest.upstreams.contains_key(name) {
            updated += 1;
        } else {
            created += 1;
        }
        push_import_probe_targets(&mut probe_targets, name, &def, &known_projects);
        global_manifest.upstreams.insert(name.to_string(), def);
        global_dirty = true;
    }

    if !duplicate_targets.is_empty() {
        return Err(ZevanError::Validation(format!(
            "import batch contains duplicate target services: {}",
            duplicate_targets.join(", ")
        )));
    }

    // Validate all dirty project manifests before writing to disk
    for pid in &dirty_projects {
        if let Some(manifest) = project_manifests.get(pid) {
            validate_project_manifest(pid, manifest)?;
        }
    }

    // Verify write protection and check manifest revision conflicts before persisting
    snap.ensure_writable()?;
    let paths = state.paths.clone();
    let store = Arc::clone(&state.store);
    let persist_snap = Arc::clone(&snap);
    let referenced_for_persist = referenced_projects.clone();
    let dirty_for_persist = dirty_projects.clone();
    let added_for_persist = added_projects.clone();
    tokio::task::spawn_blocking(move || -> ZevanResult<()> {
        precheck_manifest_revisions(
            &paths,
            &persist_snap,
            global_dirty,
            referenced_for_persist.iter().map(String::as_str),
        )?;

        if global_dirty {
            save_versioned_json(
                &paths.global_file,
                &paths.backups_dir,
                "global",
                Some(persist_snap.global.revision.as_str()),
                &global_manifest,
            )?;
        }

        for pid in &dirty_for_persist {
            if let Some(manifest) = project_manifests.get(pid) {
                let expected_rev = persist_snap
                    .projects
                    .get(pid)
                    .map(|doc| doc.revision.as_str());
                save_versioned_json(
                    &paths.project_file(pid),
                    &paths.backups_dir,
                    &format!("projects_{pid}"),
                    expected_rev,
                    manifest,
                )?;
            }
        }

        for pid in &added_for_persist {
            let _ = store.clear_rejected("unregistered_project", Some(pid));
        }
        Ok(())
    })
    .await
    .map_err(|err| ZevanError::Internal(format!("import persist worker failed: {err}")))??;

    state.reload_from_disk().await?;
    if created > 0 || updated > 0 {
        state.notify_remote_backup_change();
    }
    for (scope, name) in probe_targets {
        state.reset_offline_recheck_backoff(&scope, &name);
        state.spawn_upstream_auto_probe(scope, name);
    }
    let imported = created + updated;
    Ok(Json(dto::ImportApplyResponse {
        ok: true,
        imported,
        created,
        updated,
    }))
}

#[cfg(test)]
mod tests {
    use axum::{
        body::Body,
        http::{Method, Request, StatusCode},
    };
    use serde_json::json;
    use tower::ServiceExt;

    use crate::{
        api::admin_api_routes,
        config::{DataPaths, ProjectManifest, save_versioned_json},
        state::GatewayState,
    };

    /// Verifies atomic import prechecks, case-conflict rejection, case-insensitive project merging, and rejection cleanup.
    #[tokio::test]
    async fn import_apply_validates_atomically_matches_case_and_clears_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        let app = admin_api_routes().with_state(state.clone());

        // Pre-register an uppercase project `Alpha` and an unregistered rejection entry `fresh`
        let existing_manifest = ProjectManifest {
            name: "Alpha".into(),
            root: "D:/Work/alpha".into(),
            ..Default::default()
        };
        save_versioned_json(
            &paths.project_file("Alpha"),
            &paths.backups_dir,
            "projects_Alpha",
            None,
            &existing_manifest,
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();
        state
            .store
            .record_rejected("unregistered_project", "fresh")
            .unwrap();

        // Reject the whole batch without writing global.json when any project root is invalid
        let invalid_batch = json!({
            "items": [
                {
                    "scope": "global",
                    "name": "g-srv",
                    "definition": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19801/mcp"
                    }
                },
                {
                    "scope": "badproj",
                    "projectRoot": "   ",
                    "name": "p-srv",
                    "definition": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19802/mcp"
                    }
                }
            ]
        });
        let req1 = Request::builder()
            .method(Method::POST)
            .uri("/import/apply")
            .header("content-type", "application/json")
            .body(Body::from(serde_json::to_vec(&invalid_batch).unwrap()))
            .unwrap();
        let resp1 = app.clone().oneshot(req1).await.unwrap();
        assert_eq!(resp1.status(), StatusCode::BAD_REQUEST);
        assert!(
            !state
                .current_snapshot()
                .global
                .data
                .upstreams
                .contains_key("g-srv"),
            "invalid project must prevent partial write to global.json"
        );
        let disk_global: crate::config::GlobalManifest =
            serde_json::from_slice(&std::fs::read(&paths.global_file).unwrap()).unwrap();
        assert!(!disk_global.upstreams.contains_key("g-srv"));

        // Reject the batch without partial writes when new projects collide case-insensitively
        let case_conflict_batch = json!({
            "items": [
                {
                    "scope": "Beta",
                    "projectRoot": "D:/Work/beta",
                    "name": "s1",
                    "definition": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19803/mcp"
                    }
                },
                {
                    "scope": "beta",
                    "projectRoot": "D:/Work/beta",
                    "name": "s2",
                    "definition": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19804/mcp"
                    }
                }
            ]
        });
        let req2 = Request::builder()
            .method(Method::POST)
            .uri("/import/apply")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::to_vec(&case_conflict_batch).unwrap(),
            ))
            .unwrap();
        let resp2 = app.clone().oneshot(req2).await.unwrap();
        assert_eq!(resp2.status(), StatusCode::BAD_REQUEST);

        // Merge lowercase `alpha` into existing `Alpha`, create `fresh`, and clear its rejection record
        let valid_batch = json!({
            "items": [
                {
                    "scope": "alpha",
                    "projectRoot": "D:/Work/ignored",
                    "name": "a-srv",
                    "definition": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19805/mcp"
                    }
                },
                {
                    "scope": "fresh",
                    "projectRoot": "D:/Work/fresh",
                    "name": "f-srv",
                    "definition": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19806/mcp"
                    }
                }
            ]
        });
        let req3 = Request::builder()
            .method(Method::POST)
            .uri("/import/apply")
            .header("content-type", "application/json")
            .body(Body::from(serde_json::to_vec(&valid_batch).unwrap()))
            .unwrap();
        let resp3 = app.clone().oneshot(req3).await.unwrap();
        assert_eq!(resp3.status(), StatusCode::OK);

        let snap = state.current_snapshot();
        assert!(snap.projects.contains_key("Alpha"));
        assert!(!snap.projects.contains_key("alpha"));
        assert!(
            snap.global
                .data
                .upstreams
                .get("a-srv")
                .is_some_and(|def| def.project_scope.contains_project("Alpha"))
        );
        assert!(snap.projects.contains_key("fresh"));
        assert!(
            snap.global
                .data
                .upstreams
                .get("f-srv")
                .is_some_and(|def| def.project_scope.contains_project("fresh"))
        );

        let rejected = state
            .store
            .list_rejected_summary(Some("unregistered_project"))
            .unwrap();
        assert!(
            !rejected.iter().any(|r| r.detail == "fresh"),
            "unregistered_project rejection for newly created project must be cleared"
        );
        state.shutdown_ct.cancel();
    }

    /// Verifies 16-client scan coverage, `sourceModifiedAt` exposure, duplicate rejection, and pre-write backup counts.
    #[tokio::test]
    async fn import_scan_covers_16_clients_with_mtime_and_apply_rejects_duplicates_with_counts() {
        use axum::body::to_bytes;
        use serde_json::Value;

        let dir = tempfile::tempdir().unwrap();
        let fake_home = dir.path().join("home");
        let fake_appdata = dir.path().join("appdata");
        let fake_proj = dir.path().join("workspace").join("demo-proj");
        std::fs::create_dir_all(&fake_proj).unwrap();

        let write_file = |path: std::path::PathBuf, content: &str| {
            if let Some(p) = path.parent() {
                std::fs::create_dir_all(p).unwrap();
            }
            std::fs::write(path, content).unwrap();
        };

        // Create user-level sample configs for all 16 supported clients
        write_file(
            fake_home.join(".claude.json"),
            r#"{"mcpServers":{"s-claude":{"type":"http","url":"https://mcp.example.com/c1"}}}"#,
        );
        write_file(
            fake_home.join(".codex").join("config.toml"),
            "[mcp_servers.s-codex]\nurl = \"https://mcp.example.com/c2\"\n",
        );
        write_file(
            fake_home.join(".cursor").join("mcp.json"),
            r#"{"mcpServers":{"s-cursor":{"url":"https://mcp.example.com/c3"}}}"#,
        );
        write_file(
            fake_home
                .join(".gemini")
                .join("config")
                .join("mcp_config.json"),
            r#"{"mcpServers":{"s-agy":{"serverUrl":"https://mcp.example.com/c4"}}}"#,
        );
        write_file(
            fake_home.join(".zcode").join("cli").join("config.json"),
            r#"{"mcp":{"servers":{"s-zcode":{"type":"http","url":"https://mcp.example.com/c5"}}}}"#,
        );
        write_file(
            fake_home.join(".qoder").join("settings.json"),
            r#"{"mcpServers":{"s-qoder":{"type":"http","url":"https://mcp.example.com/c6"}}}"#,
        );
        write_file(
            fake_home.join(".gemini").join("settings.json"),
            r#"{"mcpServers":{"s-gemini":{"httpUrl":"https://mcp.example.com/c7"}}}"#,
        );
        write_file(
            fake_home
                .join(".codeium")
                .join("windsurf")
                .join("mcp_config.json"),
            r#"{"mcpServers":{"s-windsurf":{"serverUrl":"https://mcp.example.com/c8"}}}"#,
        );
        write_file(
            fake_home
                .join(".config")
                .join("opencode")
                .join("opencode.json"),
            r#"{"mcp":{"s-opencode":{"type":"local","command":["npx","-y","oc-pkg"],"environment":{"OC_ENV":"1"}}}}"#,
        );
        write_file(
            fake_home.join(".workbuddy").join("mcp.json"),
            r#"{"mcpServers":{"s-workbuddy":{"type":"http","url":"https://mcp.example.com/c10"}}}"#,
        );
        write_file(
            fake_home.join(".kimi-code").join("mcp.json"),
            r#"{"mcpServers":{"s-kimi":{"url":"https://mcp.example.com/c11","transport":"http"}}}"#,
        );
        write_file(
            fake_home.join(".pi").join("agent").join("mcp.json"),
            r#"{"mcpServers":{"s-pi":{"url":"https://mcp.example.com/c12"}}}"#,
        );
        write_file(
            fake_home.join(".codebuddy").join("mcp.json"),
            r#"{"mcpServers":{"s-codebuddy":{"type":"http","url":"https://mcp.example.com/c13"}}}"#,
        );
        write_file(
            fake_home.join(".kiro").join("settings").join("mcp.json"),
            r#"{"mcpServers":{"s-kiro":{"type":"http","url":"https://mcp.example.com/c14"}}}"#,
        );
        write_file(
            fake_appdata.join("Trae").join("User").join("mcp.json"),
            r#"{"mcpServers":{"s-trae":{"url":"https://mcp.example.com/c15"}}}"#,
        );
        write_file(
            fake_appdata.join("Code").join("User").join("mcp.json"),
            r#"{"servers":{"s-vscode":{"type":"http","url":"https://mcp.example.com/c16"}}}"#,
        );
        // Add a project-level OpenCode config to trigger conflict-group mtime reporting
        write_file(
            fake_proj.join("opencode.json"),
            r#"{"mcp":{"dup-svc":{"type":"remote","url":"https://mcp.example.com/p1"}}}"#,
        );
        write_file(
            fake_proj.join(".trae").join("mcp.json"),
            r#"{"mcpServers":{"dup-svc":{"url":"https://mcp.example.com/p2"}}}"#,
        );

        let zevan_root = dir.path().join("zevan-data");
        let paths = DataPaths::from_root(zevan_root);
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        let app = admin_api_routes().with_state(state.clone());

        // Call scan_configs directly to verify all 16 supported clients and conflict mtime output
        let direct_scan = zevan_import::scan_configs(&zevan_import::ScanRequest {
            include_user_files: true,
            user_home: Some(fake_home.clone()),
            app_data_dir: Some(fake_appdata.clone()),
            project_roots: vec![fake_proj.clone()],
        });
        assert_eq!(direct_scan.candidates.len(), 18);
        assert!(
            direct_scan
                .candidates
                .iter()
                .all(|c| c.source_modified_at.unwrap_or(0) > 0),
            "every scanned candidate must expose positive sourceModifiedAt"
        );
        assert_eq!(direct_scan.conflicts.len(), 1);
        assert!(
            direct_scan.conflicts[0]
                .sources
                .iter()
                .all(|s| s.source_modified_at.unwrap_or(0) > 0)
        );

        // Admin API must ignore userHome/appDataDir overrides and scan only projectRoots
        let scan_req = Request::builder()
            .method(Method::POST)
            .uri("/import/scan")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::to_vec(&json!({
                    "includeUserFiles": false,
                    "userHome": fake_home,
                    "appDataDir": fake_appdata,
                    "projectRoots": [fake_proj]
                }))
                .unwrap(),
            ))
            .unwrap();
        let scan_resp = app.clone().oneshot(scan_req).await.unwrap();
        assert_eq!(scan_resp.status(), StatusCode::OK);
        let scan_json: Value =
            serde_json::from_slice(&to_bytes(scan_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();

        let candidates = scan_json["candidates"].as_array().unwrap();
        assert_eq!(candidates.len(), 2);
        assert!(
            candidates
                .iter()
                .all(|c| c["sourceModifiedAt"].as_u64().unwrap_or(0) > 0),
            "every scanned candidate must expose positive sourceModifiedAt"
        );
        let conflicts = scan_json["conflicts"].as_array().unwrap();
        assert_eq!(conflicts.len(), 1);
        assert!(
            conflicts[0]["sources"]
                .as_array()
                .unwrap()
                .iter()
                .all(|s| s["sourceModifiedAt"].as_u64().unwrap_or(0) > 0)
        );

        // Reject duplicate `(scope, name)` within a single request with 400 Bad Request and no writes
        let dup_apply = json!({
            "items": [
                {
                    "scope": "global",
                    "name": "same-svc",
                    "definition": {
                        "transport": "http",
                        "url": "https://mcp.example.com/one"
                    }
                },
                {
                    "scope": "GLOBAL",
                    "name": "same-svc",
                    "definition": {
                        "transport": "http",
                        "url": "https://mcp.example.com/two"
                    }
                }
            ]
        });
        let dup_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/import/apply")
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::to_vec(&dup_apply).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(dup_resp.status(), StatusCode::BAD_REQUEST);
        let dup_err: Value =
            serde_json::from_slice(&to_bytes(dup_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert!(
            dup_err["error"]
                .as_str()
                .unwrap_or("")
                .contains("global/same-svc")
                || dup_err["message"]
                    .as_str()
                    .unwrap_or("")
                    .contains("global/same-svc")
                || dup_err.to_string().contains("global/same-svc")
        );
        assert!(
            !state
                .current_snapshot()
                .global
                .data
                .upstreams
                .contains_key("same-svc")
        );

        // First import of 2 items: created=2, updated=0, imported=2
        let first_apply = json!({
            "items": [
                {
                    "scope": "global",
                    "name": "svc-one",
                    "definition": {
                        "icon": "globe",
                        "transport": "http",
                        "url": "http://127.0.0.1:19811/mcp",
                        "enabled": false
                    }
                },
                {
                    "scope": "demo-proj",
                    "projectRoot": fake_proj.to_string_lossy(),
                    "name": "svc-proj",
                    "definition": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19812/mcp",
                        "enabled": false
                    }
                }
            ]
        });
        let first_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/import/apply")
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::to_vec(&first_apply).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(first_resp.status(), StatusCode::OK);
        let first_json: Value =
            serde_json::from_slice(&to_bytes(first_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(first_json["imported"], 2);
        assert_eq!(first_json["created"], 2);
        assert_eq!(first_json["updated"], 0);

        // Overwrite 1 item and add 1 item: created=1, updated=1, imported=2 with pre-write backup files
        let second_apply = json!({
            "items": [
                {
                    "scope": "global",
                    "name": "svc-one",
                    "definition": {
                        "icon": "database",
                        "transport": "http",
                        "url": "http://127.0.0.1:19813/mcp",
                        "enabled": false
                    }
                },
                {
                    "scope": "global",
                    "name": "svc-two",
                    "definition": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19814/mcp",
                        "enabled": false
                    }
                }
            ]
        });
        let second_resp = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/import/apply")
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::to_vec(&second_apply).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(second_resp.status(), StatusCode::OK);
        let second_json: Value =
            serde_json::from_slice(&to_bytes(second_resp.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(second_json["imported"], 2);
        assert_eq!(second_json["created"], 1);
        assert_eq!(second_json["updated"], 1);

        let has_global_backup = std::fs::read_dir(&paths.backups_dir)
            .unwrap()
            .filter_map(Result::ok)
            .any(|e| e.file_name().to_string_lossy().starts_with("global."));
        assert!(
            has_global_backup,
            "overwriting global.json must create pre-write backup"
        );

        state.shutdown_ct.cancel();
    }

    /// Verifies import_apply trims project roots/names and prechecks revision and creation conflicts.
    #[tokio::test]
    async fn import_apply_trims_project_fields_and_prechecks_revision_conflicts() {
        use axum::body::to_bytes;
        use serde_json::Value;

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        let app = admin_api_routes().with_state(state.clone());

        // Trim leading and trailing whitespace on projectRoot and projectName before persisting
        let trim_payload = json!({
            "items": [{
                "scope": "trimmed",
                "projectRoot": "  D:\\Work\\trimmed  ",
                "projectName": "  Trimmed App  ",
                "name": "t-svc",
                "definition": {
                    "transport": "http",
                    "url": "http://127.0.0.1:19831/mcp",
                    "enabled": false
                }
            }]
        });
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/import/apply")
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::to_vec(&trim_payload).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let snap = state.current_snapshot();
        assert_eq!(snap.projects["trimmed"].data.root, "D:/Work/trimmed");
        assert_eq!(snap.projects["trimmed"].data.name, "Trimmed App");

        // Simulate concurrent disk modification with stale snapshot: batch with global + project returns 409 without writing global.json
        let mut stale_proj = snap.projects["trimmed"].data.clone();
        stale_proj.note = Some("external edit".into());
        save_versioned_json(
            &paths.project_file("trimmed"),
            &paths.backups_dir,
            "projects_trimmed",
            None,
            &stale_proj,
        )
        .unwrap();

        let conflict_batch = json!({
            "items": [
                {
                    "scope": "global",
                    "name": "never-written",
                    "definition": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19832/mcp",
                        "enabled": false
                    }
                },
                {
                    "scope": "trimmed",
                    "name": "second-svc",
                    "definition": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19833/mcp",
                        "enabled": false
                    }
                }
            ]
        });
        let conflict_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/import/apply")
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::to_vec(&conflict_batch).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(conflict_resp.status(), StatusCode::CONFLICT);
        let _body: Value = serde_json::from_slice(
            &to_bytes(conflict_resp.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        let disk_global: crate::config::GlobalManifest =
            serde_json::from_slice(&std::fs::read(&paths.global_file).unwrap()).unwrap();
        assert!(
            !disk_global.upstreams.contains_key("never-written"),
            "revision conflict must abort before writing global.json"
        );

        state.shutdown_ct.cancel();
    }

    #[tokio::test]
    async fn import_apply_validates_global_project_scope_against_known_and_batch_projects() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        let app = admin_api_routes().with_state(state.clone());

        let existing = ProjectManifest {
            name: "Alpha".into(),
            root: "D:/Work/alpha".into(),
            ..Default::default()
        };
        save_versioned_json(
            &paths.project_file("alpha"),
            &paths.backups_dir,
            "projects_alpha",
            None,
            &existing,
        )
        .unwrap();
        state.reload_from_disk().await.unwrap();

        // Unknown project in global item's projectScope must be rejected atomically.
        let bad_scope = json!({
            "items": [{
                "scope": "global",
                "name": "bad-scope-svc",
                "definition": {
                    "transport": "http",
                    "url": "http://127.0.0.1:19840/mcp",
                    "enabled": false,
                    "projectScope": { "mode": "selected", "projects": ["ghost"] }
                }
            }]
        });
        let resp_bad = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/import/apply")
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::to_vec(&bad_scope).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp_bad.status(), StatusCode::BAD_REQUEST);
        assert!(
            !state
                .current_snapshot()
                .global
                .data
                .upstreams
                .contains_key("bad-scope-svc")
        );

        // Global item referencing existing project case-insensitively + batch-created project succeeds.
        let ok_batch = json!({
            "items": [
                {
                    "scope": "global",
                    "name": "multi-scope-svc",
                    "definition": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19841/mcp",
                        "enabled": false,
                        "projectScope": { "mode": "selected", "projects": ["ALPHA", "beta"] }
                    }
                },
                {
                    "scope": "Beta",
                    "projectRoot": "D:/Work/beta",
                    "name": "beta-svc",
                    "definition": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19842/mcp",
                        "enabled": false
                    }
                }
            ]
        });
        let resp_ok = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/import/apply")
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::to_vec(&ok_batch).unwrap()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp_ok.status(), StatusCode::OK);
        let snap_after = state.current_snapshot();
        assert_eq!(
            snap_after.global.data.upstreams["multi-scope-svc"]
                .project_scope
                .projects,
            vec!["alpha".to_string(), "Beta".to_string()]
        );

        state.shutdown_ct.cancel();
    }

    #[test]
    fn config_import_rollback_restores_modified_and_deletes_newly_added_files() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();
        std::fs::write(&paths.config_file, b"{\"language\":\"en\"}\n").unwrap();
        std::fs::write(&paths.global_file, b"{\"upstreams\":{}}\n").unwrap();
        std::fs::write(paths.project_file("keep"), b"{\"name\":\"Keep\"}\n").unwrap();
        std::fs::write(paths.backups_dir.join("old.json"), b"{}\n").unwrap();

        let mut journal = crate::backup::journal::Journal::default();
        let failed: crate::error::ZevanResult<()> = journal.run(|j| {
            let owned = paths.backups_dir.join("pre-import-test");
            std::fs::create_dir(&owned)?;
            j.own_backup(owned.clone());
            for path in [
                paths.config_file.clone(),
                paths.global_file.clone(),
                paths.project_file("keep"),
                paths.project_file("newproj"),
            ] {
                let rev = std::fs::read(&path)
                    .ok()
                    .map(|b| crate::config::sha256_hex(&b));
                j.save(&path, &owned, "test", rev.as_deref(), &"mutated")?;
            }
            let rotation = paths.backups_dir.join("new-rot.json");
            std::fs::write(&rotation, b"{}")?;
            j.own_backup(rotation);
            std::fs::write(paths.project_file("concurrent"), b"other")?;
            Err(crate::error::ZevanError::RevisionConflict)
        });
        assert!(failed.is_err());
        assert_eq!(
            std::fs::read(paths.project_file("concurrent")).unwrap(),
            b"other"
        );
        assert_eq!(
            std::fs::read(&paths.config_file).unwrap(),
            b"{\"language\":\"en\"}\n"
        );
        assert_eq!(
            std::fs::read(&paths.global_file).unwrap(),
            b"{\"upstreams\":{}}\n"
        );
        assert_eq!(
            std::fs::read(paths.project_file("keep")).unwrap(),
            b"{\"name\":\"Keep\"}\n"
        );
        assert!(!paths.project_file("newproj").exists());
        assert!(!paths.backups_dir.join("pre-import-test").exists());
        assert!(!paths.backups_dir.join("new-rot.json").exists());
        assert!(paths.backups_dir.join("old.json").is_file());
    }
}

#[cfg(test)]
mod skill_backup_tests;
