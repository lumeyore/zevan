//! Safe two-phase client-to-shared skill migration handler.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{Json, extract::State, response::IntoResponse};

use crate::{
    error::{ZevanError, ZevanResult},
    skills::{
        adopt::{
            check_shared_migration_slots, collect_shadowing_clients_for_shared,
            find_owning_scan_root, invalidate_slot_stat_caches, migrated_source_ids,
            reject_parent_traversal,
        },
        fs_links::{link_points_to, paths_overlap, resolve_slot_path, same_target_slot},
        fs_util::{
            compute_dir_content_hash, copy_skill_dir_sanitized_tree, find_skill_md_path,
            format_posix_path, resolve_skill_payload_dir, strip_verbatim_prefix,
            validate_safe_managed_dir, validate_skill_dir_name,
        },
        installer::{InstallChanges, InstallSkillTargetInput, install_with_cleanup},
        presets::SHARED_TARGET_ID,
        registry::{SkillTargetKind, canonical_target_id, resolve_skill_targets},
        scanner::SkillScanRoot,
    },
    state::GatewayState,
    store::SkillRecord,
};

use super::super::dto;
use super::{SkillRuntimeCtx, build_skill_ctx, emit_skills_changed, run_blocking};

/// Safely migrates an installed or unmanaged client skill folder into the shared universal directory.
pub(in crate::api) async fn migrate_skill_to_shared(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::MigrateSkillToSharedPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let data_root = state.paths.root.clone();
        let store = Arc::clone(&state.store);
        let resp =
            run_blocking(move || execute_migrate_to_shared(&store, &ctx, &data_root, payload))
                .await?;
        if resp.outcome == dto::MigrateToSharedOutcome::Migrated {
            emit_skills_changed(&state);
        }
        Ok(Json(resp))
    })
    .await
}

fn slot_inside_or_same(path: &Path, root: &Path) -> bool {
    if same_target_slot(path, root) {
        return true;
    }
    let slot_path = strip_verbatim_prefix(&resolve_slot_path(path));
    let root_path = strip_verbatim_prefix(&resolve_slot_path(root));
    slot_path.starts_with(&root_path)
}

fn validate_migration_source<'a>(
    targets: &'a [crate::skills::registry::ResolvedSkillTarget],
    ctx: &SkillRuntimeCtx,
    data_root: &Path,
    raw_source_target_id: &str,
    raw_dir_path: &str,
) -> ZevanResult<(
    &'a crate::skills::registry::ResolvedSkillTarget,
    &'a crate::skills::registry::ResolvedSkillTarget,
    String,
    PathBuf,
    String,
)> {
    let trimmed_source = raw_source_target_id.trim();
    if trimmed_source.is_empty() {
        return Err(ZevanError::Validation(
            "sourceTargetId cannot be empty".into(),
        ));
    }
    let norm_source_id = canonical_target_id(trimmed_source);
    if norm_source_id == SHARED_TARGET_ID {
        return Err(ZevanError::Validation(
            "cannot migrate the shared universal directory to itself".into(),
        ));
    }

    let shared_target = targets
        .iter()
        .find(|t| t.target_kind == SkillTargetKind::Shared && t.id == SHARED_TARGET_ID)
        .ok_or_else(|| ZevanError::NotFound("shared universal target not configured".into()))?;
    let source_target = targets
        .iter()
        .find(|t| {
            t.target_kind == SkillTargetKind::Client && canonical_target_id(&t.id) == norm_source_id
        })
        .ok_or_else(|| {
            ZevanError::Validation(format!(
                "sourceTargetId `{trimmed_source}` is not a registered client target"
            ))
        })?;

    validate_safe_managed_dir(
        &source_target.global_dir,
        Some(&ctx.home_dir),
        Some(data_root),
    )?;
    validate_safe_managed_dir(
        &shared_target.global_dir,
        Some(&ctx.home_dir),
        Some(data_root),
    )?;
    if paths_overlap(&source_target.global_dir, &shared_target.global_dir)
        || same_target_slot(&source_target.global_dir, &shared_target.global_dir)
    {
        return Err(ZevanError::Validation(format!(
            "client `{}` already uses the shared universal directory",
            source_target.id
        )));
    }

    let trimmed_dir = raw_dir_path.trim();
    if trimmed_dir.is_empty() {
        return Err(ZevanError::Validation("dirPath cannot be empty".into()));
    }
    let src_path = PathBuf::from(trimmed_dir);
    reject_parent_traversal(&src_path)?;
    validate_safe_managed_dir(&src_path, Some(&ctx.home_dir), Some(data_root))?;
    if slot_inside_or_same(&src_path, &ctx.store_dir) {
        return Err(ZevanError::Validation(
            "cannot migrate directly from the central skill library store".into(),
        ));
    }

    let client_roots = [SkillScanRoot {
        target_kind: source_target.target_kind,
        target_id: source_target.id.clone(),
        target_client_id: String::new(),
        target_name: source_target.display_name.clone(),
        icon_id: source_target.icon_id.clone(),
        root_dir: source_target.global_dir.clone(),
        project_rel_dir: None,
    }];
    let (_, raw_dir_name) = find_owning_scan_root(&client_roots, &src_path)?;
    let dir_name = validate_skill_dir_name(&raw_dir_name)?;

    if let Err(err) = fs::symlink_metadata(&src_path) {
        if err.kind() != std::io::ErrorKind::NotFound {
            return Err(err.into());
        }
        return Err(ZevanError::NotFound(format!(
            "source skill directory `{}` not found",
            format_posix_path(&src_path)
        )));
    }
    if !src_path.is_dir() || find_skill_md_path(&src_path).is_none() {
        return Err(ZevanError::Validation(format!(
            "source directory `{}` does not contain SKILL.md",
            format_posix_path(&src_path)
        )));
    }

    Ok((
        shared_target,
        source_target,
        norm_source_id.to_string(),
        src_path,
        dir_name,
    ))
}

fn ensure_migration_source_matches_library(
    store_dir: &Path,
    src_path: &Path,
    lib_rec: &SkillRecord,
) -> ZevanResult<()> {
    let lib_dir = resolve_skill_payload_dir(store_dir, &lib_rec.id, &lib_rec.dir_name);
    let matches_library = link_points_to(src_path, &lib_dir)
        || compute_dir_content_hash(src_path)
            .ok()
            .is_some_and(|hash| !hash.is_empty() && hash == lib_rec.content_hash);
    if !matches_library {
        return Err(ZevanError::Conflict(format!(
            "source skill directory `{}` differs from library skill `{}`; resolve drift before migrating",
            format_posix_path(src_path),
            lib_rec.id
        )));
    }
    Ok(())
}

fn execute_migrate_to_shared(
    store: &Arc<crate::store::ZevanStore>,
    ctx: &SkillRuntimeCtx,
    data_root: &Path,
    payload: dto::MigrateSkillToSharedPayload,
) -> ZevanResult<dto::MigrateSkillToSharedResponse> {
    store.ensure_writable()?;
    let targets = resolve_skill_targets(store, &ctx.home_dir)?;
    let (shared_target, source_target, norm_source_id, src_path, dir_name) =
        validate_migration_source(
            &targets,
            ctx,
            data_root,
            &payload.source_target_id,
            &payload.dir_path,
        )?;

    let skill_id = payload
        .skill_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let skill_record = match skill_id.as_deref() {
        Some(sid) => Some(
            store
                .get_skill(sid)?
                .ok_or_else(|| ZevanError::NotFound(format!("skill `{sid}` not found")))?,
        ),
        None => None,
    };

    let shared_dest = shared_target.global_dir.join(&dir_name);
    validate_safe_managed_dir(&shared_dest, Some(&ctx.home_dir), Some(data_root))?;

    let cleanup_only = payload.cleanup_only.unwrap_or(false);
    if cleanup_only
        && (!payload.remove_source
            || payload.force_overwrite
            || !source_target.reads_global_universal)
    {
        return Err(ZevanError::Validation(
            "cleanup requires a shared reader and cannot overwrite".into(),
        ));
    }
    let slot_check = check_shared_migration_slots(
        &src_path,
        &shared_dest,
        skill_record.as_ref().map(|r| r.dir_name.as_str()),
        &dir_name,
        payload.remove_source,
        payload.force_overwrite,
    )?;
    if let Some(ref lib_rec) = skill_record {
        ensure_migration_source_matches_library(&ctx.store_dir, &src_path, lib_rec)?;
    }
    if !cleanup_only && let Some(existing_shared) = slot_check.conflict_existing_path {
        return Ok(dto::MigrateSkillToSharedResponse {
            outcome: dto::MigrateToSharedOutcome::Conflict,
            shared_path: existing_shared,
            removed_source: false,
            conflict_same_content: slot_check.conflict_same_content,
            shadowing_clients: Vec::new(),
        });
    }

    let src_pre_canon = fs::canonicalize(&src_path).ok();
    let dst_pre_canon = fs::canonicalize(&shared_dest).ok();

    let source_hash = if payload.remove_source {
        Some(compute_dir_content_hash(&src_path)?)
    } else {
        None
    };
    let mut shadowing_clients = Vec::new();
    let mut prepare =
        |changes: &mut InstallChanges, dest: &Path, stale: &mut Vec<String>| -> ZevanResult<()> {
            if let Some(hash) = &source_hash {
                stale.extend(migrated_source_ids(store, &norm_source_id, &src_path)?);
                if hash.is_empty() || compute_dir_content_hash(&src_path)? != *hash {
                    return Err(ZevanError::Conflict("migration source changed".into()));
                }
                changes.move_aside(&src_path)?;
                if compute_dir_content_hash(dest)? != *hash {
                    return Err(ZevanError::Conflict(
                        "shared skill differs from source".into(),
                    ));
                }
            }
            if !dest.is_dir() || find_skill_md_path(dest).is_none() {
                return Err(ZevanError::Conflict("shared skill is unavailable".into()));
            }
            shadowing_clients = collect_shadowing_clients_for_shared(
                &targets,
                shared_target,
                &norm_source_id,
                &dir_name,
                dest,
            )?;
            Ok(())
        };
    let final_shared_path = match skill_id.as_deref().filter(|_| !cleanup_only) {
        Some(sid) => {
            let out = install_with_cleanup(
                store,
                &ctx.snapshot,
                &ctx.store_dir,
                &ctx.skills_cfg,
                &ctx.home_dir,
                InstallSkillTargetInput {
                    skill_id: sid.to_string(),
                    target_kind: SkillTargetKind::Shared,
                    target_id: SHARED_TARGET_ID.to_string(),
                    target_client_id: None,
                    mode: Some(ctx.skills_cfg.default_install_mode),
                    force_overwrite: payload.force_overwrite,
                },
                prepare,
            )?;
            if !out.ok {
                let conflict_path = out
                    .conflict
                    .map(|c| c.target_path)
                    .unwrap_or_else(|| format_posix_path(&shared_dest));
                return Ok(dto::MigrateSkillToSharedResponse {
                    outcome: dto::MigrateToSharedOutcome::Conflict,
                    shared_path: conflict_path,
                    removed_source: false,
                    conflict_same_content: None,
                    shadowing_clients: Vec::new(),
                });
            }
            out.install
                .map(|inst| PathBuf::from(&inst.record.target_path))
                .unwrap_or_else(|| shared_dest.clone())
        }
        None => {
            let mut changes = InstallChanges::default();
            let result = (|| {
                let mut stale = Vec::new();
                if cleanup_only {
                    let hash = compute_dir_content_hash(&shared_dest)?;
                    if hash.is_empty()
                        || Some(&hash) != source_hash.as_ref()
                        || find_skill_md_path(&shared_dest).is_none()
                    {
                        return Err(ZevanError::Conflict(
                            "shared skill changed; source preserved".into(),
                        ));
                    }
                } else {
                    if payload.force_overwrite {
                        for inst in store.list_all_skill_installs()? {
                            if same_target_slot(Path::new(&inst.target_path), &shared_dest) {
                                stale.push(inst.id);
                            }
                        }
                    }
                    changes.replace_path(&shared_dest)?;
                    copy_skill_dir_sanitized_tree(&src_path, &shared_dest)?;
                }
                prepare(&mut changes, &shared_dest, &mut stale)?;
                store.delete_install_rows(&stale)
            })();
            changes.finish(result)?;
            shared_dest.clone()
        }
    };
    let removed_source = payload.remove_source;
    invalidate_slot_stat_caches(src_pre_canon.as_deref(), &src_path, None);
    invalidate_slot_stat_caches(
        dst_pre_canon.as_deref(),
        &final_shared_path,
        Some(&shared_dest),
    );
    Ok(dto::MigrateSkillToSharedResponse {
        outcome: dto::MigrateToSharedOutcome::Migrated,
        shared_path: format_posix_path(&final_shared_path),
        removed_source,
        conflict_same_content: None,
        shadowing_clients,
    })
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use axum::{
        body::{Body, to_bytes},
        http::{Request, StatusCode},
    };
    use serde_json::Value;
    use tower::ServiceExt;

    use super::*;
    use crate::{
        api::admin_api_routes,
        config::{DataPaths, SkillInstallMode},
        skills::fs_links::{install_skill_target, is_link_entry},
    };

    fn write_skill(dir: &Path, name: &str, body: &str) {
        fs::create_dir_all(dir).expect("mkdir skill");
        fs::write(
            dir.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: {name}\n---\n{body}\n"),
        )
        .expect("write skill");
    }

    async fn post_json(app: &axum::Router, uri: &str, payload: String) -> (StatusCode, Value) {
        let resp = app
            .clone()
            .oneshot(
                Request::post(uri)
                    .header("content-type", "application/json")
                    .body(Body::from(payload))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        let json: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, json)
    }

    async fn get_json(app: &axum::Router, uri: &str) -> (StatusCode, Value) {
        let resp = app
            .clone()
            .oneshot(Request::get(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        let json: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, json)
    }

    #[tokio::test]
    async fn cancelled_request_keeps_writer_and_emits_before_unlock() {
        let temp = tempfile::tempdir().unwrap();
        let state = GatewayState::initialize_with_executable(
            DataPaths::from_root(temp.path().join("data")),
            None,
        )
        .unwrap();
        let mut events = state.subscribe_events();
        let worker = state.clone();
        let (started, ready) = tokio::sync::oneshot::channel();
        let (resume, paused) = std::sync::mpsc::channel();
        let request = tokio::spawn(super::super::complete_write(async move {
            let _guard = worker.write_skill_storage().await;
            run_blocking(move || {
                started.send(()).unwrap();
                paused.recv_timeout(Duration::from_secs(5)).unwrap();
                Ok(())
            })
            .await?;
            emit_skills_changed(&worker);
            Ok(())
        }));
        ready.await.unwrap();
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        assert!(
            tokio::time::timeout(Duration::from_millis(30), state.write_skill_storage())
                .await
                .is_err()
        );
        resume.send(()).unwrap();
        let _guard = tokio::time::timeout(Duration::from_secs(5), state.write_skill_storage())
            .await
            .unwrap();
        assert!(matches!(
            events.try_recv().unwrap(),
            dto::GatewayEvent::SkillsChanged { .. }
        ));
    }

    #[tokio::test]
    async fn cleanup_rechecks_live_shared_and_rolls_back_failed_overwrite() {
        let temp = tempfile::tempdir().unwrap();
        let state = GatewayState::initialize_with_executable(
            DataPaths::from_root(temp.path().join("data")),
            None,
        )
        .unwrap();
        let home = temp.path().join("home");
        state.set_skills_home_dir(home.clone());
        let app = admin_api_routes().with_state(state.clone());
        let src = home.join(".cursor/skills/demo");
        let dst = home.join(".agents/skills/demo");
        write_skill(&src, "demo", "original");
        let request = |only: bool| {
            serde_json::json!({"dirPath":format_posix_path(&src),"sourceTargetId":"cursor","removeSource":true,"forceOverwrite":!only,"cleanupOnly":only}).to_string()
        };
        let uri = "/skills/migrate-to-shared";
        assert!(!post_json(&app, uri, request(true)).await.0.is_success());
        let external = temp.path().join("external");
        write_skill(&external, "demo", "original");
        let (mode, _) =
            install_skill_target(&external, &dst, SkillInstallMode::Link, true).unwrap();
        if mode == SkillInstallMode::Link {
            fs::rename(&external, temp.path().join("moved")).unwrap();
            assert!(!post_json(&app, uri, request(true)).await.0.is_success());
            assert!(src.join("SKILL.md").is_file());
        }
        crate::skills::fs_links::remove_managed_target(&dst).unwrap();
        write_skill(&dst, "demo", "changed");
        assert_eq!(
            post_json(&app, uri, request(true)).await.0,
            StatusCode::CONFLICT
        );
        assert!(src.join("SKILL.md").is_file());
        let ctx = build_skill_ctx(&state);
        let skill = crate::skills::workbench::create_blank_library_skill(
            &state.store,
            &ctx.store_dir,
            "demo",
            None,
            None,
            "",
            &[],
        )
        .unwrap();
        for (id, path, kind) in [("cursor", &src, "client"), ("shared", &dst, "shared")] {
            state
                .store
                .upsert_skill_install(&crate::store::SkillInstallRecord {
                    id: id.into(),
                    skill_id: skill.id.clone(),
                    target_kind: kind.into(),
                    target_id: id.into(),
                    target_client_id: String::new(),
                    target_path: format_posix_path(path),
                    mode: "copy".into(),
                    fallback_reason: None,
                    content_hash: "old".into(),
                    installed_at: 1,
                })
                .unwrap();
        }
        let db = rusqlite::Connection::open(&state.paths.db_file).unwrap();
        db.execute_batch("CREATE TRIGGER reject_source BEFORE DELETE ON skill_installs WHEN OLD.target_kind='client' BEGIN SELECT RAISE(ABORT,'source failed'); END;").unwrap();
        assert!(!post_json(&app, uri, request(false)).await.0.is_success());
        assert_eq!(state.store.list_all_skill_installs().unwrap().len(), 2);
        assert!(
            fs::read_to_string(src.join("SKILL.md"))
                .unwrap()
                .contains("original")
        );
        assert!(
            fs::read_to_string(dst.join("SKILL.md"))
                .unwrap()
                .contains("changed")
        );
        db.execute_batch("DROP TRIGGER reject_source").unwrap();
        write_skill(&dst, "demo", "original");
        assert_eq!(post_json(&app, uri, request(true)).await.0, StatusCode::OK);
        assert!(!src.exists());
        assert!(dst.join("SKILL.md").is_file());
        assert_eq!(state.store.list_all_skill_installs().unwrap().len(), 1);
        let mut events = state.subscribe_events();
        assert_eq!(get_json(&app, "/skills/count").await.1, 1);
        let partial=post_json(&app,"/skills/batch-install-shared",
            serde_json::json!({"skillIds":["missing",skill.id],"forceOverwrite":true,"mode":"copy"}).to_string()).await;
        assert_eq!(partial.0, StatusCode::CONFLICT);
        assert!(partial.1.to_string().contains("1 succeeded"));
        assert!(matches!(
            events.try_recv().unwrap(),
            dto::GatewayEvent::SkillsChanged { .. }
        ));
        assert!(events.try_recv().is_err());
        let bad = post_json(
            &app,
            "/skills/batch-delete",
            serde_json::json!({"skillIds":["missing",skill.id,"also-missing"]}).to_string(),
        )
        .await;
        assert_eq!(bad.0, StatusCode::CONFLICT);
        assert!(bad.1.to_string().contains("also-missing"));
        assert!(matches!(
            events.try_recv().unwrap(),
            dto::GatewayEvent::SkillsChanged { .. }
        ));
        assert!(events.try_recv().is_err());
        assert_eq!(get_json(&app, "/skills/count").await.1, 0);
    }

    #[tokio::test]
    async fn migrate_to_shared_validates_handles_conflicts_and_preserves_external_symlinks() {
        let temp = tempfile::tempdir().unwrap();
        let state = GatewayState::initialize_with_executable(
            DataPaths::from_root(temp.path().join("data")),
            None,
        )
        .unwrap();
        let home = temp.path().join("home");
        state.set_skills_home_dir(home.clone());
        let app = admin_api_routes().with_state(state.clone());
        let mut events = state.subscribe_events();

        let cursor_alpha = home.join(".cursor/skills/alpha");
        let codex_beta = home.join(".codex/skills/beta");
        let zed_gamma = home.join(".agents/skills/gamma");
        write_skill(&cursor_alpha, "alpha", "cursor alpha");
        write_skill(&codex_beta, "beta", "codex beta");
        write_skill(&zed_gamma, "gamma", "shared zed gamma");

        // Reject shared/zed/traversal/cross-client mismatches without side effects
        for (src_id, dir_path) in [
            ("shared", format_posix_path(&zed_gamma)),
            ("zed", format_posix_path(&zed_gamma)),
            ("cursor", format_posix_path(&codex_beta)),
            ("cursor", format!("{}/../escape", format_posix_path(&home))),
            ("unknown-client", format_posix_path(&cursor_alpha)),
        ] {
            let body = format!(
                r#"{{"sourceTargetId":{},"dirPath":{},"removeSource":true}}"#,
                serde_json::to_string(src_id).unwrap(),
                serde_json::to_string(&dir_path).unwrap(),
            );
            let (status, _) = post_json(&app, "/skills/migrate-to-shared", body).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "failed check for {src_id}");
        }
        assert!(events.try_recv().is_err());

        // Migrate unmanaged cursor skill with removeSource=true
        let (st1, res1) = post_json(
            &app,
            "/skills/migrate-to-shared",
            format!(
                r#"{{"sourceTargetId":"cursor","dirPath":{},"removeSource":true}}"#,
                serde_json::to_string(&format_posix_path(&cursor_alpha)).unwrap()
            ),
        )
        .await;
        assert_eq!(st1, StatusCode::OK);
        assert_eq!(res1["outcome"], "migrated");
        assert_eq!(res1["removedSource"], true);
        assert!(home.join(".agents/skills/alpha/SKILL.md").is_file());
        assert!(fs::symlink_metadata(&cursor_alpha).is_err());
        assert!(matches!(
            events.try_recv().unwrap(),
            dto::GatewayEvent::SkillsChanged { .. }
        ));

        // Conflict returned when destination already exists and forceOverwrite is false
        let existing_beta = home.join(".agents/skills/beta");
        write_skill(&existing_beta, "beta", "different shared beta");
        let (st2, res2) = post_json(
            &app,
            "/skills/migrate-to-shared",
            format!(
                r#"{{"sourceTargetId":"codex","dirPath":{},"removeSource":true}}"#,
                serde_json::to_string(&format_posix_path(&codex_beta)).unwrap()
            ),
        )
        .await;
        assert_eq!(st2, StatusCode::OK);
        assert_eq!(res2["outcome"], "conflict");
        assert_eq!(res2["removedSource"], false);
        assert_eq!(res2["conflictSameContent"], false);
        assert!(codex_beta.join("SKILL.md").is_file());
        assert!(events.try_recv().is_err());

        // Overwrite conflict while keeping source (removeSource=false)
        let (st3, res3) = post_json(
            &app,
            "/skills/migrate-to-shared",
            format!(
                r#"{{"sourceTargetId":"codex","dirPath":{},"removeSource":false,"forceOverwrite":true}}"#,
                serde_json::to_string(&format_posix_path(&codex_beta)).unwrap()
            ),
        )
        .await;
        assert_eq!(st3, StatusCode::OK);
        assert_eq!(res3["outcome"], "migrated");
        assert_eq!(res3["removedSource"], false);
        assert!(
            fs::read_to_string(existing_beta.join("SKILL.md"))
                .unwrap()
                .contains("codex beta")
        );
        assert!(codex_beta.join("SKILL.md").is_file());
        assert!(matches!(
            events.try_recv().unwrap(),
            dto::GatewayEvent::SkillsChanged { .. }
        ));

        // External symlink migration removes only client link and keeps external directory untouched
        let external_real = temp.path().join("ext/real-ext");
        write_skill(&external_real, "real-ext", "external payload");
        fs::write(external_real.join("sentinel.txt"), "keep").unwrap();
        let claude_ext = home.join(".claude/skills/real-ext");
        let (link_mode, _) =
            install_skill_target(&external_real, &claude_ext, SkillInstallMode::Link, true)
                .unwrap();
        let (st4, res4) = post_json(
            &app,
            "/skills/migrate-to-shared",
            format!(
                r#"{{"sourceTargetId":"claude-code","dirPath":{},"removeSource":true}}"#,
                serde_json::to_string(&format_posix_path(&claude_ext)).unwrap()
            ),
        )
        .await;
        assert_eq!(st4, StatusCode::OK);
        assert_eq!(res4["outcome"], "migrated");
        assert_eq!(res4["removedSource"], true);
        assert!(home.join(".agents/skills/real-ext/SKILL.md").is_file());
        assert!(fs::symlink_metadata(&claude_ext).is_err());
        assert_eq!(
            fs::read_to_string(external_real.join("sentinel.txt")).unwrap(),
            "keep"
        );
        if link_mode == SkillInstallMode::Link {
            assert!(!is_link_entry(&home.join(".agents/skills/real-ext")));
        }

        // Write endpoint blocks while write_skill_storage lock is held
        let lock_guard = state.write_skill_storage().await;
        let app_clone = app.clone();
        let lock_body = format!(
            r#"{{"sourceTargetId":"codex","dirPath":{},"removeSource":true,"forceOverwrite":true}}"#,
            serde_json::to_string(&format_posix_path(&codex_beta)).unwrap()
        );
        let mut handle = tokio::spawn(async move {
            post_json(&app_clone, "/skills/migrate-to-shared", lock_body).await
        });
        tokio::task::yield_now().await;
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut handle)
                .await
                .is_err()
        );
        drop(lock_guard);
        let (st5, res5) = tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(st5, StatusCode::OK);
        assert_eq!(res5["outcome"], "migrated");
        assert_eq!(res5["removedSource"], true);
        assert!(fs::symlink_metadata(&codex_beta).is_err());
    }

    #[tokio::test]
    async fn http_adopt_takeover_and_detail_unmanaged_one_click_install_flow() {
        let temp = tempfile::tempdir().unwrap();
        let state = GatewayState::initialize_with_executable(
            DataPaths::from_root(temp.path().join("data")),
            None,
        )
        .unwrap();
        let home = temp.path().join("home");
        state.set_skills_home_dir(home.clone());
        let app = admin_api_routes().with_state(state.clone());
        let mut events = state.subscribe_events();

        // 1. Single-point adopt with replaceOriginalWithLink=true registers install immediately
        let claude_ac = home.join(".claude/skills/article-cowriter");
        write_skill(&claude_ac, "article-cowriter", "adopt me");
        let adopt_one_step = format!(
            r#"{{"actions":[{{"strategy":"pick_source","dirName":"article-cowriter","chosenPath":{},"syncOthers":false,"replaceOriginalWithLink":true}}]}}"#,
            serde_json::to_string(&format_posix_path(&claude_ac)).unwrap()
        );
        let (st_adopt, res_adopt) = post_json(&app, "/skills/adopt", adopt_one_step).await;
        assert_eq!(st_adopt, StatusCode::OK);
        assert_eq!(res_adopt["adopted"].as_array().unwrap().len(), 1);
        assert_eq!(
            res_adopt["adopted"][0]["installs"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            res_adopt["adopted"][0]["installs"][0]["targetId"],
            "claude-code"
        );
        assert!(matches!(
            events.try_recv().unwrap(),
            dto::GatewayEvent::SkillsChanged { .. }
        ));

        let (st_detail1, detail1) = get_json(&app, "/skills/article-cowriter").await;
        assert_eq!(st_detail1, StatusCode::OK);
        assert_eq!(detail1["unmanagedLocations"].as_array().unwrap().len(), 0);

        // 2. Unmanaged copy discovered on detail endpoint, then taken over cleanly via symlink alias
        let shared_plain = home.join(".agents/skills/plain-copy");
        write_skill(&shared_plain, "plain-copy", "shared plain");
        let adopt_plain = format!(
            r#"{{"actions":[{{"strategy":"pick_source","dirName":"plain-copy","chosenPath":{},"syncOthers":false,"replaceOriginalWithLink":false}}]}}"#,
            serde_json::to_string(&format_posix_path(&shared_plain)).unwrap()
        );
        let (st_plain, _) = post_json(&app, "/skills/adopt", adopt_plain).await;
        assert_eq!(st_plain, StatusCode::OK);
        let _ = events.try_recv();

        let (st_detail2, detail2) = get_json(&app, "/skills/plain-copy").await;
        assert_eq!(st_detail2, StatusCode::OK);
        let locs = detail2["unmanagedLocations"].as_array().unwrap();
        assert_eq!(locs.len(), 1);
        assert_eq!(locs[0]["targetId"], "shared");
        assert_eq!(locs[0]["sameContent"], true);

        let install_body =
            r#"{"targetKind":"shared","targetId":"shared","mode":"symlink","forceOverwrite":true}"#
                .to_string();
        let (st_inst, res_inst) = post_json(&app, "/skills/plain-copy/install", install_body).await;
        assert_eq!(st_inst, StatusCode::OK);
        assert_eq!(res_inst["ok"], true);
        assert!(matches!(
            events.try_recv().unwrap(),
            dto::GatewayEvent::SkillsChanged { .. }
        ));

        let (st_detail3, detail3) = get_json(&app, "/skills/plain-copy").await;
        assert_eq!(st_detail3, StatusCode::OK);
        assert_eq!(detail3["unmanagedLocations"].as_array().unwrap().len(), 0);
        assert_eq!(detail3["skill"]["installs"].as_array().unwrap().len(), 1);

        // 3. Migrating an already library-admitted skill installs shared and removes source
        let cursor_admitted = home.join(".cursor/skills/plain-copy");
        let install_cursor =
            r#"{"targetKind":"client","targetId":"cursor","mode":"link","forceOverwrite":true}"#
                .to_string();
        let (st_cur, _) = post_json(&app, "/skills/plain-copy/install", install_cursor).await;
        assert_eq!(st_cur, StatusCode::OK);
        assert!(cursor_admitted.join("SKILL.md").exists());
        let (st_mig, res_mig) = post_json(
            &app,
            "/skills/migrate-to-shared",
            format!(
                r#"{{"sourceTargetId":"cursor","dirPath":{},"skillId":"plain-copy","removeSource":true,"forceOverwrite":true}}"#,
                serde_json::to_string(&format_posix_path(&cursor_admitted)).unwrap()
            ),
        )
        .await;
        assert_eq!(st_mig, StatusCode::OK, "migrate failed: {res_mig}");
        assert_eq!(res_mig["outcome"], "migrated");
        assert_eq!(res_mig["removedSource"], true);
        assert_eq!(res_mig["shadowingClients"], serde_json::json!([]));
        assert!(fs::symlink_metadata(&cursor_admitted).is_err());

        // 4. Shadowing awareness + cache freshness across rapid sequential migrations
        let claude_shadow = home.join(".claude/skills/shadow-skill");
        let codex_diff = home.join(".codex/skills/shadow-skill");
        let cursor_same = home.join(".cursor/skills/shadow-skill");
        let antigravity_diff = home.join(".antigravity/skills/shadow-skill");
        write_skill(&claude_shadow, "shadow-skill", "migrated body");
        write_skill(&codex_diff, "shadow-skill", "different codex body");
        write_skill(&cursor_same, "shadow-skill", "migrated body");
        write_skill(
            &antigravity_diff,
            "shadow-skill",
            "different antigravity body",
        );

        let (st_shadow, res_shadow) = post_json(
            &app,
            "/skills/migrate-to-shared",
            format!(
                r#"{{"sourceTargetId":"claude-code","dirPath":{},"removeSource":true,"forceOverwrite":false}}"#,
                serde_json::to_string(&format_posix_path(&claude_shadow)).unwrap()
            ),
        )
        .await;
        assert_eq!(
            st_shadow,
            StatusCode::OK,
            "shadow migrate failed: {res_shadow}"
        );
        assert_eq!(res_shadow["outcome"], "migrated");
        // Only differing reads_global_universal client (`codex`) is reported and never deleted
        assert_eq!(res_shadow["shadowingClients"], serde_json::json!(["codex"]));
        assert!(codex_diff.join("SKILL.md").exists());
        assert!(cursor_same.join("SKILL.md").exists());
        assert!(antigravity_diff.join("SKILL.md").exists());

        // Rapid sequential batch migrations complete cleanly without stale stat cache entries
        for slug in ["batch-one", "batch-two", "batch-three"] {
            let src_dir = home.join(format!(".claude/skills/{slug}"));
            write_skill(&src_dir, slug, &format!("body for {slug}"));
            let (st_b, res_b) = post_json(
                &app,
                "/skills/migrate-to-shared",
                format!(
                    r#"{{"sourceTargetId":"claude-code","dirPath":{},"removeSource":true,"forceOverwrite":true}}"#,
                    serde_json::to_string(&format_posix_path(&src_dir)).unwrap()
                ),
            )
            .await;
            assert_eq!(st_b, StatusCode::OK, "batch migrate {slug} failed: {res_b}");
            assert_eq!(res_b["outcome"], "migrated");
            assert_eq!(res_b["shadowingClients"], serde_json::json!([]));
        }

        let (st_installed, res_installed) = get_json(&app, "/skills/installed").await;
        assert_eq!(st_installed, StatusCode::OK);
        let shared_entries = res_installed["clients"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["targetId"] == "shared")
            .expect("shared client")["entries"]
            .as_array()
            .unwrap();
        for slug in ["shadow-skill", "batch-one", "batch-two", "batch-three"] {
            assert!(
                shared_entries.iter().any(|e| e["dirName"] == slug),
                "expected `{slug}` in shared installed scan after rapid migration"
            );
        }

        // 5. Overwrite auto-snapshot fields on POST /skills/{id}/install
        let snap_target = home.join(".claude/skills/plain-copy");
        write_skill(&snap_target, "plain-copy", "pre-overwrite custom edits");
        let (st_no_force, res_no_force) = post_json(
            &app,
            "/skills/plain-copy/install",
            r#"{"targetKind":"client","targetId":"claude-code","mode":"copy","forceOverwrite":false}"#.into(),
        )
        .await;
        assert_eq!(st_no_force, StatusCode::OK);
        assert_eq!(res_no_force["ok"], false);
        assert_eq!(res_no_force["snapshotCreated"], false);
        assert!(res_no_force.get("backupSnapshotId").is_none());

        let (st_force, res_force) = post_json(
            &app,
            "/skills/plain-copy/install",
            r#"{"targetKind":"client","targetId":"claude-code","mode":"copy","forceOverwrite":true}"#.into(),
        )
        .await;
        assert_eq!(st_force, StatusCode::OK);
        assert_eq!(res_force["ok"], true);
        assert_eq!(res_force["snapshotCreated"], true);
        let backup_id = res_force["backupSnapshotId"]
            .as_str()
            .expect("backupSnapshotId returned")
            .to_string();
        let (st_detail_after, res_detail_after) = get_json(&app, "/skills/plain-copy").await;
        assert_eq!(st_detail_after, StatusCode::OK);
        let versions = res_detail_after["versions"].as_array().unwrap();
        assert!(versions.iter().any(|v| v["id"] == backup_id));
    }

    #[tokio::test]
    async fn migrate_to_shared_rejects_diverged_source_with_library_skill_id_without_data_loss() {
        let temp = tempfile::tempdir().unwrap();
        let state = GatewayState::initialize_with_executable(
            DataPaths::from_root(temp.path().join("data")),
            None,
        )
        .unwrap();
        let home = temp.path().join("home");
        state.set_skills_home_dir(home.clone());
        let app = admin_api_routes().with_state(state.clone());

        // Admit a clean skill into the library from claude-code
        let claude_orig = home.join(".claude/skills/diverged-skill");
        write_skill(&claude_orig, "diverged-skill", "library baseline body");
        let adopt_payload = format!(
            r#"{{"actions":[{{"strategy":"pick_source","dirName":"diverged-skill","chosenPath":{},"syncOthers":false,"replaceOriginalWithLink":false}}]}}"#,
            serde_json::to_string(&format_posix_path(&claude_orig)).unwrap()
        );
        let (st_adopt, res_adopt) = post_json(&app, "/skills/adopt", adopt_payload).await;
        assert_eq!(st_adopt, StatusCode::OK);
        let sid = res_adopt["adopted"][0]["id"]
            .as_str()
            .expect("adopted skill id")
            .to_string();

        // Install a managed copy to cursor and locally edit it so it diverges (status: stale)
        let (st_inst, _) = post_json(
            &app,
            &format!("/skills/{sid}/install"),
            r#"{"targetKind":"client","targetId":"cursor","mode":"copy","forceOverwrite":true}"#
                .into(),
        )
        .await;
        assert_eq!(st_inst, StatusCode::OK);
        let cursor_copy = home.join(".cursor/skills/diverged-skill");
        write_skill(&cursor_copy, "diverged-skill", "unsynced local cursor edit");
        fs::write(cursor_copy.join("local-notes.txt"), "keep local edits").unwrap();

        let ctx = build_skill_ctx(&state);
        let shared_dest = home.join(".agents/skills/diverged-skill");
        let err = execute_migrate_to_shared(
            &state.store,
            &ctx,
            &state.paths.root,
            dto::MigrateSkillToSharedPayload {
                cleanup_only: None,
                source_target_id: "cursor".into(),
                dir_path: format_posix_path(&cursor_copy),
                skill_id: Some(sid.clone()),
                remove_source: true,
                force_overwrite: true,
            },
        )
        .expect_err("diverged source with skill_id must reject with conflict");
        assert!(matches!(err, ZevanError::Conflict(_)), "got {err:?}");

        // Source edits and extra files remain untouched and shared destination was not created
        assert!(
            fs::read_to_string(cursor_copy.join("SKILL.md"))
                .unwrap()
                .contains("unsynced local cursor edit")
        );
        assert_eq!(
            fs::read_to_string(cursor_copy.join("local-notes.txt")).unwrap(),
            "keep local edits"
        );
        assert!(fs::symlink_metadata(&shared_dest).is_err());

        // Same guard holds over HTTP when an unmanaged conflict copy already exists beside shared
        write_skill(&shared_dest, "diverged-skill", "existing shared content");
        let codex_conflict = home.join(".codex/skills/diverged-skill");
        write_skill(
            &codex_conflict,
            "diverged-skill",
            "unsynced codex conflict edit",
        );
        let (st_http, res_http) = post_json(
            &app,
            "/skills/migrate-to-shared",
            format!(
                r#"{{"sourceTargetId":"codex","dirPath":{},"skillId":{},"removeSource":true,"forceOverwrite":false}}"#,
                serde_json::to_string(&format_posix_path(&codex_conflict)).unwrap(),
                serde_json::to_string(&sid).unwrap()
            ),
        )
        .await;
        assert_eq!(st_http, StatusCode::CONFLICT);
        assert_eq!(res_http["code"], "CONFLICT");
        assert!(
            fs::read_to_string(codex_conflict.join("SKILL.md"))
                .unwrap()
                .contains("unsynced codex conflict edit")
        );
        assert!(
            fs::read_to_string(shared_dest.join("SKILL.md"))
                .unwrap()
                .contains("existing shared content")
        );
    }
}
