//! Built-in `zevan-cli` skill status and one-click installation endpoints (`/api/v1/cli/*`).

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{Json, extract::State, response::IntoResponse};
use serde::{Deserialize, Serialize};

use crate::{
    error::{ZevanError, ZevanResult},
    skills::{
        fs_links::paths_overlap,
        fs_util::{
            ScopedTempDir, find_skill_md_path, format_posix_path, resolve_skill_payload_dir,
        },
        installer::{InstallSkillTargetInput, install_skill_to_target},
        presets::SHARED_TARGET_ID,
        registry::{
            ResolvedSkillTarget, SkillTargetKind, resolve_skill_targets, resolve_user_home_dir,
        },
        versions::save_library_skill_file,
        workbench::{AdmitLibrarySkillSpec, admit_dir_into_library},
    },
    state::GatewayState,
    store::now_unix_secs,
};

use super::dto;

pub(crate) const BUILTIN_CLI_SKILL_ID: &str = "zevan-cli";
pub(crate) const BUILTIN_CLI_SKILL_VERSION: &str = "0.3.0";

const BUILTIN_CLI_SKILL_MD: &str = r#"---
name: zevan-cli
description: Manage local Zevan MCP servers, skills, projects, and AI clients safely via the `zevan` CLI.
version: 0.3.0
---

# Zevan CLI (`zevan`)

Use `zevan` to inspect and manage the local Zevan MCP gateway over its authenticated localhost API.

## Safety Rules

1. Always pass `--json` when parsing output programmatically (emits pure JSON without ANSI codes).
2. Never attempt to read `~/.zevan/zevan.db` directly; `zevan` communicates through the running local gateway.
3. Sensitive env vars and headers are always masked as `***` in `zevan mcp get`. Never ask for or print plaintext secrets.
4. Destructive removals (`zevan mcp remove`, `zevan skill remove`, `zevan project remove`) require explicit `--yes` after reviewing the impact summary (without `--yes`, the CLI prints the impact summary and exits with code `3`).

## Common Commands

- `zevan status --json`
- `zevan mcp list --json`
- `zevan mcp get <id> --json`
- `zevan mcp add <id> --cmd <cmd> [--arg <a>] [--env K=V] [--scope global|project:<id>|unassigned] [--test]`
- `zevan mcp add <id> --url <url> [--transport http|sse] [--header K=V] [--scope global|project:<id>|unassigned] [--test]`
- `zevan mcp enable|disable|sleep|wake|reconnect <id>`
- `zevan mcp scope <id> <global|project:<id>|unassigned>`
- `zevan mcp tools <id> --json`
- `zevan mcp discover --json`
- `zevan skill list|get|add|install|uninstall|note|tag|update|local scan|local adopt`
- `zevan project list|get|add|remove`
- `zevan client list|connect|disconnect`
- `zevan guide`

## Exit Codes

- `0`: Success
- `2`: Usage or validation error
- `3`: Conflict or missing `--yes` confirmation
- `4`: Local Zevan gateway is not running or unreachable
"#;

/// Target installation summary for `GET /api/v1/cli/status` and `POST /api/v1/cli/install-skill`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CliSkillTargetInfo {
    pub target_id: String,
    pub display_name: String,
    pub path: String,
}

/// Response payload for `GET /api/v1/cli/status` and `POST /api/v1/cli/install-skill`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CliSkillStatusResponse {
    pub skill_id: String,
    pub installed_in_library: bool,
    pub installed_in_universal: bool,
    pub library_path: String,
    pub universal_path: String,
    pub installed_version: Option<String>,
    pub builtin_version: String,
    pub up_to_date: bool,
    #[serde(default)]
    pub installed_targets: Vec<CliSkillTargetInfo>,
    #[serde(default)]
    pub missing_dedicated_targets: Vec<CliSkillTargetInfo>,
}

/// Extracts `version:` from YAML frontmatter of a `SKILL.md` file if present.
fn read_skill_md_version(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let trimmed = raw.trim_start_matches('\u{feff}');
    let rest = trimmed
        .strip_prefix("---\n")
        .or_else(|| trimmed.strip_prefix("---\r\n"))?;
    for line in rest.lines() {
        let l = line.trim();
        if l == "---" {
            break;
        }
        if let Some(val) = l.strip_prefix("version:") {
            let clean = val.trim().trim_matches(|c| c == '"' || c == '\'');
            if !clean.is_empty() {
                return Some(clean.to_string());
            }
        }
    }
    None
}

/// Resolves the active shared/universal skills directory from resolved targets.
fn resolve_universal_dir(targets: &[ResolvedSkillTarget], home_dir: &Path) -> PathBuf {
    targets
        .iter()
        .find(|t| t.id == SHARED_TARGET_ID)
        .map(|t| t.global_dir.clone())
        .unwrap_or_else(|| home_dir.join(".agents").join("skills"))
}

/// Returns whether a target is a dedicated-directory client that does not read or alias shared.
fn is_dedicated_client_target(target: &ResolvedSkillTarget, universal_dir: &Path) -> bool {
    target.target_kind == SkillTargetKind::Client
        && !target.reads_global_universal
        && !paths_overlap(&target.global_dir, universal_dir)
}

/// Returns whether a dedicated-directory client is detected, custom, or user-overridden.
fn is_eligible_dedicated_target(target: &ResolvedSkillTarget, universal_dir: &Path) -> bool {
    is_dedicated_client_target(target, universal_dir)
        && (target.detected || target.is_custom || target.has_path_override)
}

/// Builds a wire-stable target descriptor for the `zevan-cli` install directory under `target`.
fn build_target_info(target: &ResolvedSkillTarget, dir_name: &str) -> CliSkillTargetInfo {
    CliSkillTargetInfo {
        target_id: target.id.clone(),
        display_name: target.display_name.clone(),
        path: format_posix_path(&target.global_dir.join(dir_name)),
    }
}

fn build_cli_status_sync(state: &GatewayState) -> ZevanResult<CliSkillStatusResponse> {
    let snap = state.current_snapshot();
    let store_dir = state.paths.effective_skills_dir(&snap.config.data.skills);
    let home_dir = state
        .skill_staging
        .home_override()
        .unwrap_or_else(|| resolve_user_home_dir(&state.paths.root));
    let targets = resolve_skill_targets(&state.store, &home_dir)?;
    let shared_target = targets.iter().find(|t| t.id == SHARED_TARGET_ID);
    let universal_dir = resolve_universal_dir(&targets, &home_dir);

    let existing_record = state.store.list_skills()?.into_iter().find(|r| {
        r.dir_name.eq_ignore_ascii_case(BUILTIN_CLI_SKILL_ID) || r.id == BUILTIN_CLI_SKILL_ID
    });
    let dir_name = existing_record
        .as_ref()
        .map(|rec| rec.dir_name.as_str())
        .unwrap_or(BUILTIN_CLI_SKILL_ID);

    let library_skill_md = existing_record
        .as_ref()
        .map(|rec| resolve_skill_payload_dir(&store_dir, &rec.id, &rec.dir_name).join("SKILL.md"))
        .unwrap_or_else(|| store_dir.join(BUILTIN_CLI_SKILL_ID).join("SKILL.md"));
    let universal_skill_dir = universal_dir.join(dir_name);
    let universal_skill_md_default = universal_skill_dir.join("SKILL.md");
    let universal_skill_md_found = find_skill_md_path(&universal_skill_dir);

    let installed_in_library = existing_record.is_some() && library_skill_md.is_file();
    let installed_in_universal = universal_skill_md_found.is_some();

    let mut installed_targets = Vec::new();
    let mut missing_dedicated_targets = Vec::new();
    let mut all_dedicated_up_to_date = true;
    let mut fallback_dedicated_version = None;

    if installed_in_universal {
        let display_name = shared_target
            .map(|t| t.display_name.clone())
            .unwrap_or_else(|| "Shared Directory".to_string());
        installed_targets.push(CliSkillTargetInfo {
            target_id: SHARED_TARGET_ID.to_string(),
            display_name,
            path: format_posix_path(&universal_skill_dir),
        });
    }

    for target in &targets {
        if !is_dedicated_client_target(target, &universal_dir) {
            continue;
        }
        let target_skill_dir = target.global_dir.join(dir_name);
        let info = build_target_info(target, dir_name);
        if let Some(skill_md) = find_skill_md_path(&target_skill_dir) {
            let ver = read_skill_md_version(&skill_md);
            if ver.as_deref() != Some(BUILTIN_CLI_SKILL_VERSION) {
                all_dedicated_up_to_date = false;
            }
            if fallback_dedicated_version.is_none() {
                fallback_dedicated_version = ver;
            }
            installed_targets.push(info);
        } else if target.detected || target.is_custom || target.has_path_override {
            missing_dedicated_targets.push(info);
        }
    }

    let library_version = read_skill_md_version(&library_skill_md);
    let universal_version = universal_skill_md_found
        .as_deref()
        .and_then(read_skill_md_version);
    let installed_version = universal_version
        .clone()
        .or_else(|| library_version.clone())
        .or(fallback_dedicated_version);
    let up_to_date = installed_in_library
        && installed_in_universal
        && library_version.as_deref() == Some(BUILTIN_CLI_SKILL_VERSION)
        && universal_version.as_deref() == Some(BUILTIN_CLI_SKILL_VERSION)
        && missing_dedicated_targets.is_empty()
        && all_dedicated_up_to_date;

    Ok(CliSkillStatusResponse {
        skill_id: existing_record
            .map(|r| r.id)
            .unwrap_or_else(|| BUILTIN_CLI_SKILL_ID.to_string()),
        installed_in_library,
        installed_in_universal,
        library_path: format_posix_path(&library_skill_md),
        universal_path: format_posix_path(
            universal_skill_md_found
                .as_deref()
                .unwrap_or(&universal_skill_md_default),
        ),
        installed_version,
        builtin_version: BUILTIN_CLI_SKILL_VERSION.to_string(),
        up_to_date,
        installed_targets,
        missing_dedicated_targets,
    })
}

/// Handles `GET /api/v1/cli/status`.
pub(super) async fn get_cli_status(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || build_cli_status_sync(&st))
        .await
        .map_err(|e| ZevanError::Internal(format!("cli status task failed: {e}")))??;
    Ok(Json(resp))
}

/// Handles `POST /api/v1/cli/install-skill`, installing/updating `zevan-cli` in library, shared, and detected dedicated clients.
pub(super) async fn install_cli_skill(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.write_skill_storage().await;
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || -> ZevanResult<CliSkillStatusResponse> {
        let snap = st.current_snapshot();
        snap.ensure_writable()?;
        let skills_cfg = snap.config.data.skills.clone();
        let store_dir = st.paths.effective_skills_dir(&skills_cfg);
        let home_dir = st
            .skill_staging
            .home_override()
            .unwrap_or_else(|| resolve_user_home_dir(&st.paths.root));

        let existing = st.store.list_skills()?.into_iter().find(|r| {
            r.dir_name.eq_ignore_ascii_case(BUILTIN_CLI_SKILL_ID) || r.id == BUILTIN_CLI_SKILL_ID
        });

        let skill_id = match existing {
            Some(rec) => {
                save_library_skill_file(
                    &st.store,
                    &store_dir,
                    &rec.id,
                    "SKILL.md",
                    BUILTIN_CLI_SKILL_MD,
                    false,
                    None,
                )?;
                rec.id
            }
            None => {
                let temp = ScopedTempDir::new("zevan-cli-skill")?;
                let draft = temp.path().join(BUILTIN_CLI_SKILL_ID);
                fs::create_dir_all(&draft)?;
                fs::write(draft.join("SKILL.md"), BUILTIN_CLI_SKILL_MD)?;
                let admitted = admit_dir_into_library(
                    &st.store,
                    &store_dir,
                    &draft,
                    AdmitLibrarySkillSpec {
                        dir_name: BUILTIN_CLI_SKILL_ID.to_string(),
                        display_name: Some("Zevan CLI".to_string()),
                        variant_note: Some("Built-in Zevan CLI skill".to_string()),
                        source_type: "builtin".to_string(),
                        source_ref: Some(format!("builtin:zevan-cli@{BUILTIN_CLI_SKILL_VERSION}")),
                        source_subpath: None,
                        source_commit: None,
                        extra_tags: vec!["zevan".to_string(), "cli".to_string()],
                        version_note: Some("Install built-in zevan-cli skill".to_string()),
                    },
                )?;
                admitted.id
            }
        };

        let targets = resolve_skill_targets(&st.store, &home_dir)?;
        let universal_dir = resolve_universal_dir(&targets, &home_dir);

        install_skill_to_target(
            &st.store,
            &snap,
            &store_dir,
            &skills_cfg,
            &home_dir,
            InstallSkillTargetInput {
                skill_id: skill_id.clone(),
                target_kind: SkillTargetKind::Shared,
                target_id: SHARED_TARGET_ID.to_string(),
                target_client_id: None,
                mode: Some(skills_cfg.default_install_mode),
                force_overwrite: true,
            },
        )?;

        for target in targets
            .iter()
            .filter(|t| is_eligible_dedicated_target(t, &universal_dir))
        {
            install_skill_to_target(
                &st.store,
                &snap,
                &store_dir,
                &skills_cfg,
                &home_dir,
                InstallSkillTargetInput {
                    skill_id: skill_id.clone(),
                    target_kind: SkillTargetKind::Client,
                    target_id: target.id.clone(),
                    target_client_id: None,
                    mode: Some(skills_cfg.default_install_mode),
                    force_overwrite: true,
                },
            )?;
        }

        build_cli_status_sync(&st)
    })
    .await
    .map_err(|e| ZevanError::Internal(format!("cli skill install task failed: {e}")))??;

    let _ = state.event_tx.send(dto::GatewayEvent::SkillsChanged {
        ts: now_unix_secs(),
    });
    state.notify_remote_backup_change();
    Ok(Json(resp))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use axum::{
        body::{Body, to_bytes},
        http::{Method, Request, StatusCode},
    };
    use serde_json::Value;
    use tower::ServiceExt;

    use super::{BUILTIN_CLI_SKILL_VERSION, read_skill_md_version};
    use crate::{
        api::admin_api_routes,
        config::DataPaths,
        skills::{
            fs_links::remove_managed_target,
            registry::{UpsertClientOverrideInput, upsert_client_override},
        },
        state::GatewayState,
    };

    async fn send_json(app: &axum::Router, method: Method, uri: &str) -> (StatusCode, Value) {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let st = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (st, serde_json::from_slice(&bytes).unwrap())
    }

    fn target_ids(val: &Value, key: &str) -> Vec<String> {
        val[key]
            .as_array()
            .expect("target array")
            .iter()
            .map(|item| item["targetId"].as_str().expect("targetId").to_string())
            .collect()
    }

    #[tokio::test]
    async fn cli_skill_status_and_install_round_trip_to_library_and_universal_dir() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let paths = DataPaths::from_root(dir.path().join("data"));
        let state = GatewayState::initialize_with_executable(paths, None).unwrap();
        state.skill_staging.set_home_override(home.clone());
        let app = admin_api_routes().with_state(state.clone());

        let (st0, before) = send_json(&app, Method::GET, "/cli/status").await;
        assert_eq!(st0, StatusCode::OK);
        assert_eq!(before["installedInLibrary"], false);
        assert_eq!(before["installedInUniversal"], false);
        assert_eq!(before["upToDate"], false);
        assert!(target_ids(&before, "installedTargets").is_empty());
        assert!(target_ids(&before, "missingDedicatedTargets").is_empty());

        let (st1, installed) = send_json(&app, Method::POST, "/cli/install-skill").await;
        assert_eq!(st1, StatusCode::OK);
        assert_eq!(installed["installedInLibrary"], true);
        assert_eq!(installed["installedInUniversal"], true);
        assert_eq!(installed["installedVersion"], BUILTIN_CLI_SKILL_VERSION);
        assert_eq!(installed["upToDate"], true);
        assert_eq!(target_ids(&installed, "installedTargets"), vec!["shared"]);
        assert!(target_ids(&installed, "missingDedicatedTargets").is_empty());
        assert!(home.join(".agents/skills/zevan-cli/SKILL.md").is_file());

        // Re-installing is idempotent
        let (st2, reinstalled) = send_json(&app, Method::POST, "/cli/install-skill").await;
        assert_eq!(st2, StatusCode::OK);
        assert_eq!(reinstalled["upToDate"], true);
        assert_eq!(target_ids(&reinstalled, "installedTargets"), vec!["shared"]);

        state.shutdown_ct.cancel();
    }

    #[tokio::test]
    async fn cli_skill_installs_to_detected_dedicated_clients_and_detects_stale_copies() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        // Simulate detected claude-code, antigravity, and universal codex; leave windsurf undetected
        fs::create_dir_all(home.join(".claude")).unwrap();
        fs::create_dir_all(home.join(".gemini/config")).unwrap();
        fs::create_dir_all(home.join(".codex")).unwrap();

        let paths = DataPaths::from_root(dir.path().join("data"));
        let state = GatewayState::initialize_with_executable(paths, None).unwrap();
        state.skill_staging.set_home_override(home.clone());
        let app = admin_api_routes().with_state(state.clone());

        let (st0, before) = send_json(&app, Method::GET, "/cli/status").await;
        assert_eq!(st0, StatusCode::OK);
        assert_eq!(before["installedInUniversal"], false);
        assert_eq!(before["upToDate"], false);
        assert!(target_ids(&before, "installedTargets").is_empty());
        assert_eq!(
            target_ids(&before, "missingDedicatedTargets"),
            vec!["claude-code", "antigravity"]
        );

        let (st1, installed) = send_json(&app, Method::POST, "/cli/install-skill").await;
        assert_eq!(st1, StatusCode::OK);
        assert_eq!(installed["installedInLibrary"], true);
        assert_eq!(installed["installedInUniversal"], true);
        assert_eq!(installed["upToDate"], true);
        assert_eq!(
            target_ids(&installed, "installedTargets"),
            vec!["shared", "claude-code", "antigravity"]
        );
        assert!(target_ids(&installed, "missingDedicatedTargets").is_empty());
        assert!(home.join(".agents/skills/zevan-cli/SKILL.md").is_file());
        assert!(home.join(".claude/skills/zevan-cli/SKILL.md").is_file());
        assert!(
            home.join(".gemini/config/skills/zevan-cli/SKILL.md")
                .is_file()
        );
        assert!(!home.join(".codeium/windsurf").exists());
        assert!(!home.join(".codex/skills").exists());

        // Simulate a stale copy-mode install in Antigravity (e.g. from an earlier version)
        let ag_skill_dir = home.join(".gemini/config/skills/zevan-cli");
        remove_managed_target(&ag_skill_dir).unwrap();
        fs::create_dir_all(&ag_skill_dir).unwrap();
        fs::write(
            ag_skill_dir.join("SKILL.md"),
            "---\nname: zevan-cli\nversion: 0.2.0\n---\nStale copy\n",
        )
        .unwrap();

        let (st2, stale) = send_json(&app, Method::GET, "/cli/status").await;
        assert_eq!(st2, StatusCode::OK);
        assert_eq!(
            target_ids(&stale, "installedTargets"),
            vec!["shared", "claude-code", "antigravity"]
        );
        assert!(target_ids(&stale, "missingDedicatedTargets").is_empty());
        assert_eq!(stale["upToDate"], false);

        // Re-running install refreshes the stale Antigravity copy cleanly
        let (st3, refreshed) = send_json(&app, Method::POST, "/cli/install-skill").await;
        assert_eq!(st3, StatusCode::OK);
        assert_eq!(refreshed["upToDate"], true);
        assert_eq!(
            read_skill_md_version(&ag_skill_dir.join("SKILL.md")).as_deref(),
            Some(BUILTIN_CLI_SKILL_VERSION)
        );

        state.shutdown_ct.cancel();
    }

    #[tokio::test]
    async fn cli_skill_partial_install_migration_detects_newly_added_claude_code() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let paths = DataPaths::from_root(dir.path().join("data"));
        let state = GatewayState::initialize_with_executable(paths, None).unwrap();
        state.skill_staging.set_home_override(home.clone());
        let app = admin_api_routes().with_state(state.clone());

        let (st0, first) = send_json(&app, Method::POST, "/cli/install-skill").await;
        assert_eq!(st0, StatusCode::OK);
        assert_eq!(first["upToDate"], true);
        assert_eq!(target_ids(&first, "installedTargets"), vec!["shared"]);

        // Claude Code is later installed on the host without zevan-cli yet
        fs::create_dir_all(home.join(".claude")).unwrap();

        let (st1, partial) = send_json(&app, Method::GET, "/cli/status").await;
        assert_eq!(st1, StatusCode::OK);
        assert_eq!(partial["installedInLibrary"], true);
        assert_eq!(partial["installedInUniversal"], true);
        assert_eq!(partial["installedVersion"], BUILTIN_CLI_SKILL_VERSION);
        assert_eq!(target_ids(&partial, "installedTargets"), vec!["shared"]);
        assert_eq!(
            target_ids(&partial, "missingDedicatedTargets"),
            vec!["claude-code"]
        );
        assert_eq!(partial["upToDate"], false);

        let (st2, migrated) = send_json(&app, Method::POST, "/cli/install-skill").await;
        assert_eq!(st2, StatusCode::OK);
        assert_eq!(
            target_ids(&migrated, "installedTargets"),
            vec!["shared", "claude-code"]
        );
        assert!(target_ids(&migrated, "missingDedicatedTargets").is_empty());
        assert_eq!(migrated["upToDate"], true);
        assert!(home.join(".claude/skills/zevan-cli/SKILL.md").is_file());

        state.shutdown_ct.cancel();
    }

    #[tokio::test]
    async fn cli_skill_respects_shared_alias_override_and_custom_dedicated_clients() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(home.join(".claude")).unwrap();
        let paths = DataPaths::from_root(dir.path().join("data"));
        let state = GatewayState::initialize_with_executable(paths, None).unwrap();
        state.skill_staging.set_home_override(home.clone());
        let snap = state.current_snapshot();
        let store_dir = state.paths.effective_skills_dir(&snap.config.data.skills);

        // Point claude-code to the shared directory so it aliases shared
        upsert_client_override(
            &state.store,
            &home,
            &state.paths.root,
            &store_dir,
            UpsertClientOverrideInput {
                id: Some("claude-code".to_string()),
                display_name: None,
                global_dir: Some("~/.agents/skills".to_string()),
                project_rel_dir: None,
                reads_shared: None,
                reset_to_default: false,
            },
        )
        .unwrap();

        // Register a custom dedicated client
        let custom = upsert_client_override(
            &state.store,
            &home,
            &state.paths.root,
            &store_dir,
            UpsertClientOverrideInput {
                id: None,
                display_name: Some("My Agent".to_string()),
                global_dir: Some("~/my-agent/skills".to_string()),
                project_rel_dir: None,
                reads_shared: Some(false),
                reset_to_default: false,
            },
        )
        .unwrap();

        let app = admin_api_routes().with_state(state.clone());

        let (st0, before) = send_json(&app, Method::GET, "/cli/status").await;
        assert_eq!(st0, StatusCode::OK);
        assert_eq!(
            target_ids(&before, "missingDedicatedTargets"),
            vec![custom.id.clone()]
        );

        let (st1, installed) = send_json(&app, Method::POST, "/cli/install-skill").await;
        assert_eq!(st1, StatusCode::OK);
        assert_eq!(
            target_ids(&installed, "installedTargets"),
            vec!["shared".to_string(), custom.id.clone()]
        );
        assert!(target_ids(&installed, "missingDedicatedTargets").is_empty());
        assert_eq!(installed["upToDate"], true);
        assert!(home.join("my-agent/skills/zevan-cli/SKILL.md").is_file());

        state.shutdown_ct.cancel();
    }
}
