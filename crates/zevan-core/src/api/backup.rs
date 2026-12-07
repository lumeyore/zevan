//! 配置备份导入导出与本地配置扫描接口

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
};

use axum::{
    Json,
    extract::{Query, State},
    response::IntoResponse,
};
use serde::Deserialize;
use zevan_import::{ScanRequest, scan_configs};

use crate::{
    backup::precheck_manifest_revisions,
    config::{
        ProjectManifest, UpstreamDef, normalize_optional_text, save_versioned_json,
        validate_project_id, validate_project_manifest,
    },
    error::{ZevanError, ZevanResult},
    state::GatewayState,
};

use super::dto;

#[derive(Deserialize)]
pub(super) struct BackupExportQuery {
    // 敏感字段脱敏开关
    redact: Option<bool>,
}

/// 导出结构化配置包
pub(super) async fn backup_export(
    State(state): State<Arc<GatewayState>>,
    Query(q): Query<BackupExportQuery>,
) -> impl IntoResponse {
    let snap = state.current_snapshot();
    let redact = q.redact.unwrap_or(true);
    let bundle = crate::backup::build_export_bundle(&snap, redact);
    Json(bundle)
}

/// 预检配置包导入差异
pub(super) async fn backup_preview(
    State(state): State<Arc<GatewayState>>,
    body: axum::body::Bytes,
) -> ZevanResult<impl IntoResponse> {
    let payload = crate::backup::parse_backup_action_payload(&body)?;
    let snap = state.current_snapshot();
    let preview = crate::backup::preview_backup(&snap, &payload.backup, payload.mode)?;
    Ok(Json(preview))
}

/// 执行配置包快照导入
pub(super) async fn backup_import(
    State(state): State<Arc<GatewayState>>,
    body: axum::body::Bytes,
) -> ZevanResult<impl IntoResponse> {
    let payload = crate::backup::parse_backup_action_payload(&body)?;
    let snap = state.current_snapshot();
    let outcome =
        crate::backup::execute_backup_import(&state.paths, &snap, &payload.backup, payload.mode)?;

    // 清理新项目拦截残留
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

    // 重载快照、拉起常驻托管服务并单次重算在线会话视图
    state.reload_from_disk().await?;
    state.spawn_always_on_managed_services();

    // 派发启用远程服务探测
    let mut probed_count = 0usize;
    for (scope, name) in &outcome.changed_upstreams {
        state.reset_offline_recheck_backoff(scope, name);
        if state.spawn_upstream_auto_probe(scope.clone(), name.clone()) {
            probed_count += 1;
        }
    }

    Ok(Json(crate::backup::BackupImportResponse {
        ok: true,
        mode: outcome.mode,
        backup_dir: outcome.backup_dir,
        global: outcome.global,
        projects: outcome.projects,
        project_upstreams: outcome.project_upstreams,
        probed_count,
    }))
}

/// 本机配置扫描请求参数
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(super) struct ImportScanPayload {
    // 扫描用户级全局配置开关
    #[serde(default = "default_include_user_files")]
    #[cfg_attr(test, ts(as = "Option<bool>", optional))]
    include_user_files: bool,
    // 待扫描项目根目录列表
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<Vec<String>>", optional))]
    project_roots: Vec<PathBuf>,
}

fn default_include_user_files() -> bool {
    true
}

/// 扫描本机已有客户端配置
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
        .map_err(|err| ZevanError::Internal(format!("配置扫描任务异常中止: {err}")))?;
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

/// 应用导入候选到配置清单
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
    let mut added_projects = HashSet::new();
    let mut batch_new_project_cases: HashMap<String, String> = HashMap::new();
    let mut seen_targets: HashSet<(String, String)> = HashSet::new();
    let mut duplicate_targets: Vec<String> = Vec::new();
    let mut created = 0usize;
    let mut updated = 0usize;

    let mut probe_targets: Vec<(String, String)> = Vec::new();
    for item in &payload.items {
        let scope = item.scope.trim();
        let name = item.name.trim();
        let mut def = item.definition.clone();
        def.description = normalize_optional_text(def.description.as_deref());
        def.icon = normalize_optional_text(def.icon.as_deref());
        def.normalize_visibility_rules(&snap.config.data);
        let is_global = scope.eq_ignore_ascii_case("global");
        let resolved_scope = if is_global {
            def.validate(name, true)?;
            let dup_key = ("global".to_string(), name.to_ascii_lowercase());
            if !seen_targets.insert(dup_key) {
                let label = format!("global/{name}");
                if !duplicate_targets.contains(&label) {
                    duplicate_targets.push(label);
                }
                continue;
            }
            if global_manifest.upstreams.contains_key(name) {
                updated += 1;
            } else {
                created += 1;
            }
            global_manifest.upstreams.insert(name.to_string(), def);
            global_dirty = true;
            "global".to_string()
        } else {
            validate_project_id(scope)?;
            def.validate(name, false)?;
            let target_pid =
                if let Some((existing_pid, _)) = snap.find_project_case_insensitive(scope) {
                    existing_pid.to_string()
                } else {
                    let lower = scope.to_ascii_lowercase();
                    if let Some(prev) = batch_new_project_cases.get(&lower)
                        && prev != scope
                    {
                        return Err(ZevanError::Validation(format!(
                            "导入批次内存在大小写冲突的项目 ID `{scope}` 与 `{prev}`"
                        )));
                    }
                    batch_new_project_cases
                        .entry(lower)
                        .or_insert_with(|| scope.to_string());
                    added_projects.insert(scope.to_string());
                    scope.to_string()
                };
            let dup_key = (target_pid.to_ascii_lowercase(), name.to_ascii_lowercase());
            if !seen_targets.insert(dup_key) {
                let label = format!("{target_pid}/{name}");
                if !duplicate_targets.contains(&label) {
                    duplicate_targets.push(label);
                }
                continue;
            }
            let proj = project_manifests
                .entry(target_pid.clone())
                .or_insert_with(|| {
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
                    ProjectManifest {
                        name: display,
                        root,
                        ..ProjectManifest::default()
                    }
                });
            if proj.upstreams.contains_key(name) {
                updated += 1;
            } else {
                created += 1;
            }
            proj.upstreams.insert(name.to_string(), def);
            dirty_projects.insert(target_pid.clone());
            target_pid
        };
        let target_pair = (resolved_scope, name.to_string());
        if !probe_targets.contains(&target_pair) {
            probe_targets.push(target_pair);
        }
    }

    if !duplicate_targets.is_empty() {
        return Err(ZevanError::Validation(format!(
            "导入批次内存在重复的目标服务: {}",
            duplicate_targets.join(", ")
        )));
    }

    // 落盘前先全量校验所有待写入项目清单
    for pid in &dirty_projects {
        if let Some(manifest) = project_manifests.get(pid) {
            validate_project_manifest(pid, manifest)?;
        }
    }

    // 落盘前校验只读版本保护与已有文件修订号冲突
    snap.ensure_writable()?;
    precheck_manifest_revisions(
        &state.paths,
        &snap,
        global_dirty,
        dirty_projects.iter().map(String::as_str),
    )?;

    if global_dirty {
        save_versioned_json(
            &state.paths.global_file,
            &state.paths.backups_dir,
            "global",
            Some(snap.global.revision.as_str()),
            &global_manifest,
        )?;
    }

    for pid in &dirty_projects {
        if let Some(manifest) = project_manifests.get(pid) {
            let expected_rev = snap.projects.get(pid).map(|doc| doc.revision.as_str());
            save_versioned_json(
                &state.paths.project_file(pid),
                &state.paths.backups_dir,
                &format!("projects_{pid}"),
                expected_rev,
                manifest,
            )?;
        }
    }

    for pid in &added_projects {
        let _ = state
            .store
            .clear_rejected("unregistered_project", Some(pid));
    }

    state.reload_from_disk().await?;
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

    /// 校验导入原子前检、批次大小写冲突拒绝、已有项目大小写归并与未登记拦截清理
    #[tokio::test]
    async fn import_apply_validates_atomically_matches_case_and_clears_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        let app = admin_api_routes().with_state(state.clone());

        // 预先登记一个大写项目 `Alpha` 与一个未登记拦截记录 `fresh`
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

        // 同一批次含合法 global 项和无效 root 项目时，必须整体拒绝且不写入 global.json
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

        // 同一批次内新建项目存在大小写冲突时拒绝且不半写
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

        // 小写 `alpha` 归并到已有 `Alpha`，新建 `fresh` 并清理其未登记拦截记录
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
        assert!(snap.projects["Alpha"].data.upstreams.contains_key("a-srv"));
        assert!(snap.projects.contains_key("fresh"));
        assert!(snap.projects["fresh"].data.upstreams.contains_key("f-srv"));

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

    /// 校验 16 客户端扫描对齐、`sourceModifiedAt` 透出及 `import_apply` 重复拒绝与计数备份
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

        // 构造全部 16 个受支持客户端的用户级配置样例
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
        // 同步放置一份项目级 OpenCode 配置以触发同名冲突组 mtime 透出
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

        // 内部直调 scan_configs 校验 16 个受支持客户端与冲突 mtime 透出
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

        // 管理接口必须忽略 userHome 与 appDataDir 覆写，仅按 projectRoots 扫描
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

        // 校验同一请求内重复 `(scope, name)` 直接返回 400 Bad Request 且不落盘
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

        // 首次导入 2 项：created=2, updated=0, imported=2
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

        // 覆盖 1 项并新增 1 项：created=1, updated=1, imported=2，且生成写前备份文件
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

    /// 校验 import_apply 去除项目根目录与名称空白，且落盘前预检修订号和新建冲突
    #[tokio::test]
    async fn import_apply_trims_project_fields_and_prechecks_revision_conflicts() {
        use axum::body::to_bytes;
        use serde_json::Value;

        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        let app = admin_api_routes().with_state(state.clone());

        // 首尾带空白的 projectRoot 与 projectName 落盘前自动裁剪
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

        // 模拟外部并发在磁盘修改项目文件而内存快照未刷新，批次含 global + 该项目时须整批 409 且不写 global.json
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
}
