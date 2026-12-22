//! Cross-client and registered project skill installation, repair/sync, and directory view endpoints.

use std::{fs, path::PathBuf, sync::Arc};

use axum::{
    Json,
    extract::{Path, State},
    response::IntoResponse,
};

use crate::{
    error::ZevanResult,
    skills::{
        adopt::invalidate_slot_stat_caches,
        diagnostics::{
            ProjectOriginSignals, classify_project_skill_origin, link_resolves_outside_project,
            summarize_universal_directory,
        },
        git_exclude::TrackedReadCache,
        installer::{
            InstallSkillTargetInput, ToggleAllClientsInput, install_skill_to_target,
            repair_or_sync_install, resolve_install_destination, toggle_all_clients_install,
            uninstall_skill_from_target,
        },
        presets::SHARED_TARGET_ID,
        registry::{
            SkillTargetKind, UpsertClientOverrideInput, delete_custom_client,
            resolve_skill_targets, upsert_client_override,
        },
        scanner::{scan_client_installed_views, scan_registered_project_skills},
        semantic_diff::has_magpie_source,
        workbench::sync_all_stale_installs,
    },
    state::GatewayState,
};

use super::super::dto;
use super::{
    build_skill_ctx, emit_skills_changed, map_client_target, map_conflict, map_install,
    map_scanned_entry, run_blocking,
    v030_mappers::{map_universal_summary, probe_install_git_exclude_report},
};

/// Installs a library skill into shared, client, or registered project target with conflict protection.
pub(in crate::api) async fn install_skill(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(payload): Json<dto::InstallSkillPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let target_kind = SkillTargetKind::parse(&payload.target_kind)?;
        let resp = run_blocking(move || {
            let pre_dest = store
                .get_skill(&id)?
                .and_then(|skill| {
                    resolve_install_destination(
                        &store,
                        &ctx.snapshot,
                        &ctx.home_dir,
                        target_kind,
                        &payload.target_id,
                        payload.target_client_id.as_deref(),
                        &skill.dir_name,
                    )
                    .ok()
                })
                .map(|dest| {
                    let pre_canon = fs::canonicalize(&dest.target_path).ok();
                    (dest.target_path, pre_canon)
                });
            let out = install_skill_to_target(
                &store,
                &ctx.snapshot,
                &ctx.store_dir,
                &ctx.skills_cfg,
                &ctx.home_dir,
                InstallSkillTargetInput {
                    skill_id: id,
                    target_kind,
                    target_id: payload.target_id,
                    target_client_id: payload.target_client_id,
                    mode: payload.mode,
                    force_overwrite: payload.force_overwrite,
                },
            )?;
            if out.ok {
                let installed_path = out
                    .install
                    .as_ref()
                    .map(|inst| PathBuf::from(&inst.record.target_path));
                if let Some((slot_path, pre_canon)) = pre_dest.as_ref() {
                    invalidate_slot_stat_caches(
                        pre_canon.as_deref(),
                        slot_path,
                        installed_path.as_deref(),
                    );
                } else if let Some(installed) = installed_path.as_deref() {
                    invalidate_slot_stat_caches(None, installed, None);
                }
            }
            let install_dto = out.install.map(|inst| {
                let mut mapped = map_install(inst);
                mapped.git_exclude_report = probe_install_git_exclude_report(
                    &ctx.snapshot,
                    ctx.skills_cfg.git_exclude,
                    &mapped.target_kind,
                    &mapped.target_id,
                    &mapped.target_path,
                );
                mapped
            });
            let snapshot_created = out.backup_snapshot_id.is_some();
            Ok(dto::InstallSkillResponse {
                ok: out.ok,
                install: install_dto,
                fallback_reason: out.fallback_reason,
                conflict: out.conflict.map(map_conflict),
                snapshot_created,
                backup_snapshot_id: out.backup_snapshot_id,
            })
        })
        .await?;
        if resp.ok {
            emit_skills_changed(&state);
        }
        Ok(Json(resp))
    })
    .await
}

/// Removes a tracked installation link/copy (and project `.git/info/exclude`) without deleting library files.
pub(in crate::api) async fn uninstall_skill(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(payload): Json<dto::UninstallSkillPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let target_kind = SkillTargetKind::parse(&payload.target_kind)?;
        let removed = run_blocking(move || {
            uninstall_skill_from_target(
                &store,
                &ctx.snapshot,
                &id,
                target_kind,
                &payload.target_id,
                payload.target_client_id.as_deref(),
            )
        })
        .await?;
        if removed {
            emit_skills_changed(&state);
        }
        Ok(Json(dto::OkResponse { ok: true }))
    })
    .await
}

/// Smart toggle for `shared` + detected clients where `reads_shared == false`.
pub(in crate::api) async fn toggle_all_clients(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Json(payload): Json<dto::ToggleAllClientsPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let resp = run_blocking(move || {
            let out = toggle_all_clients_install(
                &store,
                &ctx.snapshot,
                &ctx.store_dir,
                &ctx.skills_cfg,
                &ctx.home_dir,
                ToggleAllClientsInput {
                    skill_id: id,
                    enable: payload.enable,
                    client_ids: payload.client_ids,
                    mode: payload.mode,
                },
            )?;
            Ok(dto::ToggleAllClientsResponse {
                enabled: out.enabled,
                installed_targets: out.installed_targets,
                removed_targets: out.removed_targets,
                skipped_shared_readers: out.skipped_shared_readers,
                conflicts: out.conflicts.into_iter().map(map_conflict).collect(),
                fallback_reasons: out.fallback_reasons,
            })
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(resp))
    })
    .await
}

/// Batch installs multiple selected library skills into the shared `~/.agents/skills` target.
pub(in crate::api) async fn batch_install_shared(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::BatchInstallSharedPayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let (resp, mut failures) = run_blocking(move || {
            let mut installed_skill_ids = Vec::new();
            let mut failures = Vec::new();
            let mut conflicts = Vec::new();
            let mut fallback_reasons = Vec::new();

            let mut batch = crate::skills::installer::InstallBatch::default();
            for skill_id in payload.skill_ids {
                let sid = skill_id.trim().to_string();
                let out = match batch.install(
                    crate::skills::direct_install::SkillOpsContext {
                        store: &store,
                        snapshot: &ctx.snapshot,
                        store_dir: &ctx.store_dir,
                        skills_cfg: &ctx.skills_cfg,
                        home_dir: &ctx.home_dir,
                    },
                    InstallSkillTargetInput {
                        skill_id: sid.clone(),
                        target_kind: SkillTargetKind::Shared,
                        target_id: SHARED_TARGET_ID.to_string(),
                        target_client_id: None,
                        mode: payload.mode,
                        force_overwrite: payload.force_overwrite,
                    },
                ) {
                    Ok(out) => out,
                    Err(e) => {
                        failures.push((sid, e));
                        continue;
                    }
                };
                if let Some(reason) = out.fallback_reason {
                    fallback_reasons.push(format!("{sid}: {reason}"));
                }
                if let Some(c) = out.conflict {
                    conflicts.push(map_conflict(c));
                } else if out.ok {
                    installed_skill_ids.push(sid);
                }
            }
            Ok((
                dto::BatchInstallSharedResponse {
                    installed_skill_ids,
                    conflicts,
                    fallback_reasons,
                },
                failures,
            ))
        })
        .await?;
        if !failures.is_empty() {
            for conflict in &resp.conflicts {
                failures.push((
                    conflict.skill_id.clone(),
                    crate::error::ZevanError::Conflict("install conflict".into()),
                ));
            }
        }
        super::finish_skill_batch(&state, resp.installed_skill_ids.len(), failures)?;
        Ok(Json(resp))
    })
    .await
}

/// Repairs a broken managed link installation.
pub(in crate::api) async fn repair_install(
    State(state): State<Arc<GatewayState>>,
    Path(install_id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let resp = run_blocking(move || {
            let (install, fallback_reason) = repair_or_sync_install(
                &store,
                &ctx.snapshot,
                &ctx.store_dir,
                &ctx.home_dir,
                &install_id,
                false,
            )?;
            Ok(dto::InstallSkillResponse {
                ok: true,
                install: Some(map_install(install)),
                fallback_reason,
                conflict: None,
                snapshot_created: false,
                backup_snapshot_id: None,
            })
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(resp))
    })
    .await
}

/// Syncs a stale independent copy installation from the central library files.
pub(in crate::api) async fn sync_install(
    State(state): State<Arc<GatewayState>>,
    Path(install_id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let resp = run_blocking(move || {
            let (install, fallback_reason) = repair_or_sync_install(
                &store,
                &ctx.snapshot,
                &ctx.store_dir,
                &ctx.home_dir,
                &install_id,
                true,
            )?;
            Ok(dto::InstallSkillResponse {
                ok: true,
                install: Some(map_install(install)),
                fallback_reason,
                conflict: None,
                snapshot_created: false,
                backup_snapshot_id: None,
            })
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(resp))
    })
    .await
}

/// Syncs all stale copy installations across a skill or the entire central library.
pub(in crate::api) async fn sync_all_stale(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::SyncAllStalePayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        let resp = run_blocking(move || {
            let out = sync_all_stale_installs(
                &store,
                &ctx.snapshot,
                &ctx.store_dir,
                &ctx.home_dir,
                payload.skill_id.as_deref(),
            )?;
            Ok(dto::SyncStaleSkillsResponse {
                synced_count: out.synced_count,
                synced_install_ids: out.synced_install_ids,
                errors: out.errors,
            })
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(resp))
    })
    .await
}

/// Lists all shared and built-in/custom skill client targets with directory override status.
pub(in crate::api) async fn list_skill_clients(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let (targets, universal_summary) = run_blocking(move || {
        let list = resolve_skill_targets(&store, &ctx.home_dir)?;
        let summary = map_universal_summary(summarize_universal_directory(&list));
        Ok((list.into_iter().map(map_client_target).collect(), summary))
    })
    .await?;
    Ok(Json(dto::SkillClientsResponse {
        targets,
        universal_summary: Some(universal_summary),
    }))
}

/// Updates shared/built-in directory overrides or creates a new custom skill client.
pub(in crate::api) async fn upsert_skill_client_override(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<dto::UpsertSkillClientOverridePayload>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let data_root = state.paths.root.clone();
        let store = Arc::clone(&state.store);
        let target = run_blocking(move || {
            let updated = upsert_client_override(
                &store,
                &ctx.home_dir,
                &data_root,
                &ctx.store_dir,
                UpsertClientOverrideInput {
                    id: payload.id,
                    display_name: payload.display_name,
                    global_dir: payload.global_dir,
                    project_rel_dir: payload.project_rel_dir,
                    reads_shared: payload.reads_shared,
                    reset_to_default: payload.reset_to_default,
                },
            )?;
            Ok(map_client_target(updated))
        })
        .await?;
        emit_skills_changed(&state);
        Ok(Json(target))
    })
    .await
}

/// Deletes a user-defined custom client target (built-in targets are rejected).
pub(in crate::api) async fn delete_custom_skill_client(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    super::complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        let store = Arc::clone(&state.store);
        run_blocking(move || delete_custom_client(&store, &ctx.snapshot, &id)).await?;
        emit_skills_changed(&state);
        Ok(Json(dto::OkResponse { ok: true }))
    })
    .await
}

/// Returns per-client installed skill inventories for the cross-client installed explorer view.
pub(in crate::api) async fn list_installed_clients(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let clients = run_blocking(move || {
        let views =
            scan_client_installed_views(&store, &ctx.snapshot, &ctx.store_dir, &ctx.home_dir)?;
        Ok(views
            .into_iter()
            .map(|v| dto::ClientInstalledViewDto {
                target_id: v.target_id,
                target_kind: v.target_kind.as_str().to_string(),
                display_name: v.display_name,
                icon_id: v.icon_id,
                root_dir: v.root_dir,
                entries: v.entries.into_iter().map(map_scanned_entry).collect(),
                description_char_total: v.description_char_total,
                description_budget_soft_limit: v.description_budget_soft_limit,
                description_budget_exceeded: v.description_budget_exceeded,
                is_dir_link: v.is_dir_link,
                aliased_to_target_id: v.aliased_to_target_id,
                dir_link_status: Some(v.dir_link_status),
            })
            .collect())
    })
    .await?;
    Ok(Json(dto::InstalledClientsOverviewResponse { clients }))
}

/// Count each logical project without loading file contents or Git metadata.
pub(in crate::api) async fn get_project_skill_counts(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let _guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    run_blocking(move || {
        crate::skills::scanner::project_skill_counts(
            &store,
            &ctx.snapshot,
            &ctx.home_dir,
            &ctx.store_dir,
        )
    })
    .await
    .map(Json)
}

/// Scan one project including origin and Git diagnostics.
pub(in crate::api) async fn get_project_skills(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let resp = run_blocking(move || {
        let mut git = TrackedReadCache::default();
        let view = scan_registered_project_skills(
            &store,
            &ctx.snapshot,
            &ctx.store_dir,
            &ctx.home_dir,
            &id,
        )?;
        let proj_root_path = std::path::PathBuf::from(&view.project_root);
        let entries = view
            .entries
            .into_iter()
            .map(|mut e| {
                let entry_path = std::path::Path::new(&e.path);
                let report = crate::skills::diagnostics::probe_git_exclude_inner(
                    &proj_root_path,
                    entry_path,
                    ctx.skills_cfg.git_exclude,
                    false,
                    Some(&mut git),
                );
                use crate::skills::diagnostics::GitExcludeState;
                if report.state == GitExcludeState::TrackedByGit {
                    e.git_tracked = true;
                    e.git_excluded = false;
                }
                let git_report = Some(super::v030_mappers::map_git_exclude_report(report));
                let links_to_library = e.links_to_library;
                let links_outside_project = e.is_link
                    && !links_to_library
                    && link_resolves_outside_project(&proj_root_path, entry_path);
                let origin = classify_project_skill_origin(ProjectOriginSignals {
                    git_tracked: e.git_tracked,
                    has_managed_install_record: e.is_managed,
                    links_to_library,
                    git_excluded: e.git_excluded,
                    has_recognized_source_metadata: !e.git_tracked
                        && !e.is_managed
                        && !links_to_library
                        && !e.git_excluded
                        && !links_outside_project
                        && !e.is_dangling_link
                        && has_magpie_source(entry_path),
                    links_outside_project,
                });
                let mut mapped = map_scanned_entry(e);
                mapped.project_origin = Some(origin.as_str().to_string());
                mapped.git_exclude_report = git_report;
                mapped
            })
            .collect();
        Ok(dto::ProjectSkillsResponse {
            project_id: view.project_id,
            project_name: view.project_name,
            project_root: view.project_root,
            primary_skills_dir: view.primary_skills_dir,
            junction_redirection: view
                .junction_redirection
                .map(|(src, dst)| format!("{src} -> {dst}")),
            entries,
        })
    })
    .await?;
    Ok(Json(resp))
}
