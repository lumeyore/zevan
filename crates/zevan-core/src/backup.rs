//! 配置包导出脱敏、导入预检与快照恢复

use std::{collections::HashSet, fs, path::Path};

use chrono::{Local, Utc};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::{
    config::{
        AppConfig, CURRENT_GLOBAL_SCHEMA_VERSION, CURRENT_PROJECT_SCHEMA_VERSION, ConfigSnapshot,
        DataPaths, GlobalManifest, ManagedDockerConfig, ManagedUpstreamConfig, ProjectManifest,
        SchemaMigrationFn, UpstreamDef, dedup_trimmed_strings, normalize_optional_text,
        normalize_token_color, run_value_migrations, save_versioned_json, sha256_hex,
        validate_project_id, validate_project_manifest,
    },
    error::{ZevanError, ZevanResult},
    redact::{REDACTED_PLACEHOLDER, UpstreamRedactMode, redact_upstream_def},
};

/// 当前备份包版本号
pub(crate) const BACKUP_SCHEMA_VERSION: u32 = 1;
const BACKUP_MIGRATIONS: &[SchemaMigrationFn] = &[];

const _: () = assert!(
    BACKUP_SCHEMA_VERSION >= 1 && BACKUP_MIGRATIONS.len() == (BACKUP_SCHEMA_VERSION - 1) as usize
);

/// 敏感字段脱敏占位符
pub(crate) const BACKUP_REDACTED_PLACEHOLDER: &str = REDACTED_PLACEHOLDER;

/// 导入合并策略枚举
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub(crate) enum BackupMode {
    // 增量合并策略
    #[default]
    Merge,
    // 同名覆盖策略
    Overwrite,
}

/// 导出与导入配置包
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupBundle {
    // 配置包版本号
    #[serde(default)]
    pub schema_version: Option<u32>,
    // 导出时间字符串
    #[serde(default)]
    pub exported_at: String,
    // 脱敏导出标记
    #[serde(default)]
    pub redacted: bool,
    // 全局上游配置清单
    #[serde(default)]
    pub global: GlobalManifest,
    // 项目上游配置表
    #[serde(default)]
    pub projects: IndexMap<String, ProjectManifest>,
}

/// 预检与导入请求体
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupActionPayload {
    // 待导入配置包
    pub backup: BackupBundle,
    // 导入合并模式
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<BackupMode>", optional))]
    pub mode: BackupMode,
}

/// 单类资源差异分组
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "BackupDiffBucket"))]
pub(crate) struct DiffBucket {
    // 新增项名称列表
    pub added: Vec<String>,
    // 覆盖项名称列表
    pub overwritten: Vec<String>,
    // 跳过项名称列表
    pub skipped: Vec<String>,
}

/// 导入预检响应结构
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "BackupPreviewResult"))]
pub(crate) struct BackupPreviewResponse {
    // 导入合并模式
    pub mode: BackupMode,
    // 全局服务差异
    pub global: DiffBucket,
    // 项目配置差异
    pub projects: DiffBucket,
    // 项目专属服务差异
    pub project_upstreams: DiffBucket,
    // 脱敏占位符总数
    pub redacted_field_count: usize,
    // 风险提示列表
    pub warnings: Vec<String>,
}

/// 导入落盘内部结果
#[derive(Debug, Clone)]
pub(crate) struct BackupImportOutcome {
    // 导入合并模式
    pub mode: BackupMode,
    // 快照备份相对目录
    pub backup_dir: String,
    // 全局服务变更
    pub global: DiffBucket,
    // 项目配置变更
    pub projects: DiffBucket,
    // 项目专属服务变更
    pub project_upstreams: DiffBucket,
    // 需重算探测的上游
    pub changed_upstreams: Vec<(String, String)>,
}

/// 导入接口响应结构
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "BackupImportResult"))]
pub(crate) struct BackupImportResponse {
    // 执行成功标记
    pub ok: bool,
    // 导入合并模式
    pub mode: BackupMode,
    // 快照备份相对目录
    pub backup_dir: String,
    // 全局服务变更
    pub global: DiffBucket,
    // 项目配置变更
    pub projects: DiffBucket,
    // 项目专属服务变更
    pub project_upstreams: DiffBucket,
    // 触发异步探测数量
    pub probed_count: usize,
}

/// 转换单个上游映射表
fn export_upstreams_map(
    upstreams: &IndexMap<String, UpstreamDef>,
    redact: bool,
) -> IndexMap<String, UpstreamDef> {
    upstreams
        .iter()
        .map(|(name, def)| {
            let exported = if redact {
                redact_upstream_for_backup(def)
            } else {
                def.clone()
            };
            (name.clone(), exported)
        })
        .collect()
}

/// 构建配置导出包
pub(crate) fn build_export_bundle(snap: &ConfigSnapshot, redact: bool) -> BackupBundle {
    // 转换全局上游集合
    let global_upstreams = export_upstreams_map(&snap.global.data.upstreams, redact);

    // 转换项目配置集合
    let mut projects = IndexMap::new();
    for (pid, pdoc) in &snap.projects {
        let mut manifest = pdoc.data.clone();
        manifest.upstreams = export_upstreams_map(&pdoc.data.upstreams, redact);
        projects.insert(pid.clone(), manifest);
    }

    BackupBundle {
        schema_version: Some(BACKUP_SCHEMA_VERSION),
        exported_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        redacted: redact,
        global: GlobalManifest {
            upstreams: global_upstreams,
            ..GlobalManifest::default()
        },
        projects,
    }
}

/// 脱敏单个上游定义
pub(crate) fn redact_upstream_for_backup(def: &UpstreamDef) -> UpstreamDef {
    redact_upstream_def(def, UpstreamRedactMode::Backup)
}

/// 解析备份操作请求体
pub(crate) fn parse_backup_action_payload(body: &[u8]) -> ZevanResult<BackupActionPayload> {
    if body.iter().all(|b| b.is_ascii_whitespace()) {
        return Err(ZevanError::Validation("请求体不能为空".into()));
    }
    let mut raw: serde_json::Value = serde_json::from_slice(body)
        .map_err(|e| ZevanError::Validation(format!("配置包请求格式非法: {e}")))?;
    if let Some(backup_val) = raw.get_mut("backup")
        && let Some(ver) = backup_val
            .get("schemaVersion")
            .and_then(serde_json::Value::as_u64)
        && let Ok(ver_u32) = u32::try_from(ver)
    {
        ensure_supported_schema_version(ver_u32, BACKUP_SCHEMA_VERSION, "配置包")?;
        run_value_migrations(
            backup_val,
            ver_u32,
            BACKUP_SCHEMA_VERSION,
            BACKUP_MIGRATIONS,
        );
    }
    serde_json::from_value::<BackupActionPayload>(raw)
        .map_err(|e| ZevanError::Validation(format!("配置包请求格式非法: {e}")))
}

/// 校验单个作用域下的上游键去空白唯一性与定义合法性
fn validate_backup_upstreams(
    upstreams: &IndexMap<String, UpstreamDef>,
    is_global: bool,
    scope_label: &str,
) -> ZevanResult<()> {
    let mut seen = HashSet::new();
    for (raw_name, def) in upstreams {
        let name = raw_name.trim();
        def.validate(name, is_global)?;
        if !seen.insert(name) {
            return Err(ZevanError::Validation(format!(
                "{scope_label}存在重复的上游名称 `{name}`"
            )));
        }
    }
    Ok(())
}

/// 校验清单版本不超过程序支持上限
fn ensure_supported_schema_version(actual: u32, supported: u32, label: &str) -> ZevanResult<()> {
    if actual > supported {
        return Err(ZevanError::ConfigNewerVersion(format!(
            "{label}版本 schemaVersion={actual} 高于当前程序支持版本 {supported}"
        )));
    }
    Ok(())
}

/// 校验备份包结构版本
pub(crate) fn validate_backup_bundle(bundle: &BackupBundle) -> ZevanResult<()> {
    match bundle.schema_version {
        Some(BACKUP_SCHEMA_VERSION) => {}
        Some(other) => {
            ensure_supported_schema_version(other, BACKUP_SCHEMA_VERSION, "配置包")?;
            return Err(ZevanError::Validation(format!(
                "不支持的配置包版本 schemaVersion={other}，当前仅支持版本 {BACKUP_SCHEMA_VERSION}"
            )));
        }
        None => {
            return Err(ZevanError::Validation(
                "配置包缺少 schemaVersion 字段".into(),
            ));
        }
    }

    ensure_supported_schema_version(
        bundle.global.schema_version,
        CURRENT_GLOBAL_SCHEMA_VERSION,
        "全局清单",
    )?;
    validate_backup_upstreams(&bundle.global.upstreams, true, "配置包全局服务")?;

    let mut seen_lower = HashSet::new();
    for (raw_pid, manifest) in &bundle.projects {
        let pid = raw_pid.trim();
        validate_project_id(pid)?;
        ensure_supported_schema_version(
            manifest.schema_version,
            CURRENT_PROJECT_SCHEMA_VERSION,
            &format!("项目 `{pid}` 清单"),
        )?;
        let lower_pid = pid.to_ascii_lowercase();
        if !seen_lower.insert(lower_pid) {
            return Err(ZevanError::Validation(format!(
                "配置包内存在大小写冲突的项目 ID `{pid}`"
            )));
        }
        if manifest.root.trim().is_empty() {
            return Err(ZevanError::Validation(format!(
                "项目 `{pid}` 的根目录 root 不能为空"
            )));
        }
        if let Some(ref raw_color) = manifest.color
            && normalize_token_color(raw_color).is_none()
        {
            return Err(ZevanError::Validation(format!(
                "项目 `{pid}` 的色标 `{raw_color}` 非法，仅支持 #RRGGBB"
            )));
        }
        validate_backup_upstreams(&manifest.upstreams, false, &format!("项目 `{pid}` "))?;
    }

    Ok(())
}

/// 统计备份脱敏字段数
pub(crate) fn count_redacted_fields(bundle: &BackupBundle) -> usize {
    // 累加全局与项目计数
    let global_count: usize = bundle
        .global
        .upstreams
        .values()
        .map(count_upstream_redacted_fields)
        .sum();
    let proj_count: usize = bundle
        .projects
        .values()
        .flat_map(|p| p.upstreams.values())
        .map(count_upstream_redacted_fields)
        .sum();
    global_count + proj_count
}

/// 统计单上游脱敏字段，禁用通配省略确保新增字段同步评估
fn count_upstream_redacted_fields(def: &UpstreamDef) -> usize {
    let UpstreamDef {
        title: _,
        description: _,
        icon: _,
        transport: _,
        command: _,
        args,
        env,
        cwd: _,
        url,
        headers,
        share: _,
        tools: _,
        agents: _,
        startup_timeout_sec: _,
        enabled: _,
        sleep_policy: _,
        idle_sleep_sec: _,
        managed,
    } = def;
    let env_hits = env
        .values()
        .filter(|v| v.contains(BACKUP_REDACTED_PLACEHOLDER))
        .count();
    let header_hits = headers
        .values()
        .filter(|v| v.contains(BACKUP_REDACTED_PLACEHOLDER))
        .count();
    let arg_hits = args
        .iter()
        .filter(|a| a.contains(BACKUP_REDACTED_PLACEHOLDER))
        .count();
    let url_hits = url
        .as_deref()
        .map(|u| u.matches(BACKUP_REDACTED_PLACEHOLDER).count())
        .unwrap_or(0);
    let managed_hits = managed.as_ref().map_or(0, |m| {
        let ManagedUpstreamConfig {
            enabled: _,
            runtime: _,
            command: _,
            args: m_args_list,
            cwd: _,
            env: m_env_map,
            docker,
            ready_url,
            start_timeout_sec: _,
            stop_grace_sec: _,
            auto_restart: _,
            max_restarts: _,
        } = m;
        let m_env = m_env_map
            .values()
            .filter(|v| v.contains(BACKUP_REDACTED_PLACEHOLDER))
            .count();
        let m_args = m_args_list
            .iter()
            .filter(|a| a.contains(BACKUP_REDACTED_PLACEHOLDER))
            .count();
        let m_ready = ready_url
            .as_deref()
            .map(|u| u.matches(BACKUP_REDACTED_PLACEHOLDER).count())
            .unwrap_or(0);
        let m_docker = docker.as_ref().map_or(0, |d| {
            let ManagedDockerConfig {
                mode: _,
                container_name: _,
                image: _,
                ports: _,
                volumes: _,
                network_mode: _,
                extra_args,
                compose_files: _,
                compose_project: _,
                compose_env_file: _,
                compose_services: _,
            } = d;
            extra_args
                .iter()
                .filter(|a| a.contains(BACKUP_REDACTED_PLACEHOLDER))
                .count()
        });
        m_env + m_args + m_ready + m_docker
    });
    env_hits + header_hits + arg_hits + url_hits + managed_hits
}

/// 计算导入预检摘要
pub(crate) fn preview_backup(
    snap: &ConfigSnapshot,
    bundle: &BackupBundle,
    mode: BackupMode,
) -> ZevanResult<BackupPreviewResponse> {
    // 校验输入配置包
    validate_backup_bundle(bundle)?;

    // 对比全局服务差异
    let mut global_diff = DiffBucket::default();
    for raw_name in bundle.global.upstreams.keys() {
        let name = raw_name.trim().to_string();
        if snap.global.data.upstreams.contains_key(&name) {
            match mode {
                BackupMode::Merge => global_diff.skipped.push(name),
                BackupMode::Overwrite => global_diff.overwritten.push(name),
            }
        } else {
            global_diff.added.push(name);
        }
    }

    // 对比项目与专属服务
    let mut proj_diff = DiffBucket::default();
    let mut proj_up_diff = DiffBucket::default();
    for (raw_pid, incoming_proj) in &bundle.projects {
        let pid = raw_pid.trim();
        if let Some((local_pid, local_doc)) = snap.find_project_case_insensitive(pid) {
            let local_proj = &local_doc.data;
            match mode {
                BackupMode::Merge => {
                    proj_diff.skipped.push(local_pid.to_string());
                    for raw_uname in incoming_proj.upstreams.keys() {
                        let uname = raw_uname.trim();
                        let scoped = format!("{local_pid}/{uname}");
                        if local_proj.upstreams.contains_key(uname) {
                            proj_up_diff.skipped.push(scoped);
                        } else {
                            proj_up_diff.added.push(scoped);
                        }
                    }
                }
                BackupMode::Overwrite => {
                    proj_diff.overwritten.push(local_pid.to_string());
                    for raw_uname in incoming_proj.upstreams.keys() {
                        let uname = raw_uname.trim();
                        let scoped = format!("{local_pid}/{uname}");
                        if local_proj.upstreams.contains_key(uname) {
                            proj_up_diff.overwritten.push(scoped);
                        } else {
                            proj_up_diff.added.push(scoped);
                        }
                    }
                }
            }
        } else {
            proj_diff.added.push(pid.to_string());
            for raw_uname in incoming_proj.upstreams.keys() {
                let uname = raw_uname.trim();
                proj_up_diff.added.push(format!("{pid}/{uname}"));
            }
        }
    }

    // 汇总脱敏数与提示
    let redacted_field_count = count_redacted_fields(bundle);
    let mut warnings = Vec::new();
    if redacted_field_count > 0 {
        warnings.push(format!(
            "包含 {redacted_field_count} 处脱敏占位符（{BACKUP_REDACTED_PLACEHOLDER}），导入后请到对应服务补填密钥"
        ));
    }
    if mode == BackupMode::Overwrite
        && (!global_diff.overwritten.is_empty()
            || !proj_diff.overwritten.is_empty()
            || !proj_up_diff.overwritten.is_empty())
    {
        warnings.push("覆盖同名项将替换本机同名服务与项目配置，未提及的现有配置保持不变".into());
    }

    Ok(BackupPreviewResponse {
        mode,
        global: global_diff,
        projects: proj_diff,
        project_upstreams: proj_up_diff,
        redacted_field_count,
        warnings,
    })
}

/// 规范化备份导入中的可选项目色标
fn normalize_backup_project_color(raw: Option<&str>) -> Option<String> {
    normalize_optional_text(raw).map(|text| normalize_token_color(&text).unwrap_or(text))
}

/// 规范化单个上游定义
fn normalize_upstream(mut def: UpstreamDef, cfg: &AppConfig) -> UpstreamDef {
    def.description = normalize_optional_text(def.description.as_deref());
    def.icon = normalize_optional_text(def.icon.as_deref());
    def.normalize_visibility_rules(cfg);
    def
}

/// 创建导入前目录快照
fn create_pre_import_snapshot(paths: &DataPaths) -> ZevanResult<String> {
    // 生成唯一快照目录名
    fs::create_dir_all(&paths.backups_dir)?;
    let base_name = format!("pre-import-{}", Local::now().format("%Y%m%d-%H%M%S"));
    let mut folder_name = base_name.clone();
    let mut suffix = 2u32;
    while paths.backups_dir.join(&folder_name).exists() {
        folder_name = format!("{base_name}-{suffix}");
        suffix += 1;
    }

    // 复制全局与项目文件
    let snapshot_dir = paths.backups_dir.join(&folder_name);
    let snapshot_projects_dir = snapshot_dir.join("projects");
    fs::create_dir_all(&snapshot_projects_dir)?;

    if paths.global_file.exists() {
        fs::copy(&paths.global_file, snapshot_dir.join("global.json"))?;
    }
    if paths.projects_dir.exists() {
        for entry in fs::read_dir(&paths.projects_dir)?.flatten() {
            let src = entry.path();
            if src.extension().and_then(|s| s.to_str()) == Some("json")
                && let Some(fname) = src.file_name()
            {
                fs::copy(&src, snapshot_projects_dir.join(fname))?;
            }
        }
    }

    Ok(format!("backups/{folder_name}"))
}

/// 检查项目目录是否已存在大小写冲突的配置文件
pub(crate) fn has_case_insensitive_project_file(projects_dir: &Path, project_id: &str) -> bool {
    let target = format!("{}.json", project_id.to_ascii_lowercase());
    let Ok(entries) = fs::read_dir(projects_dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.eq_ignore_ascii_case(&target))
    })
}

/// 落盘前预检全局与项目文件修订号及新建项目大小写冲突
pub(crate) fn precheck_manifest_revisions<'a>(
    paths: &DataPaths,
    snap: &ConfigSnapshot,
    global_dirty: bool,
    dirty_projects: impl IntoIterator<Item = &'a str>,
) -> ZevanResult<()> {
    if global_dirty {
        if !paths.global_file.exists() {
            return Err(ZevanError::RevisionConflict);
        }
        let current_bytes = fs::read(&paths.global_file)?;
        if sha256_hex(&current_bytes) != snap.global.revision {
            return Err(ZevanError::RevisionConflict);
        }
    }
    for pid in dirty_projects {
        let path = paths.project_file(pid);
        if let Some(existing_doc) = snap.projects.get(pid) {
            if !path.exists() {
                return Err(ZevanError::RevisionConflict);
            }
            let current_bytes = fs::read(&path)?;
            if sha256_hex(&current_bytes) != existing_doc.revision {
                return Err(ZevanError::RevisionConflict);
            }
        } else if path.exists() || has_case_insensitive_project_file(&paths.projects_dir, pid) {
            return Err(ZevanError::RevisionConflict);
        }
    }
    Ok(())
}

/// 执行配置包导入落盘
pub(crate) fn execute_backup_import(
    paths: &DataPaths,
    snap: &ConfigSnapshot,
    bundle: &BackupBundle,
    mode: BackupMode,
) -> ZevanResult<BackupImportOutcome> {
    // 校验备份包合法性
    validate_backup_bundle(bundle)?;

    // 合并全局上游配置
    let mut next_global = snap.global.data.clone();
    let mut global_dirty = false;
    let mut global_diff = DiffBucket::default();
    let mut changed_upstreams: Vec<(String, String)> = Vec::new();

    for (raw_name, incoming_def) in &bundle.global.upstreams {
        let name = raw_name.trim().to_string();
        let clean_def = normalize_upstream(incoming_def.clone(), &snap.config.data);
        if next_global.upstreams.contains_key(&name) {
            match mode {
                BackupMode::Merge => {
                    global_diff.skipped.push(name);
                }
                BackupMode::Overwrite => {
                    next_global.upstreams.insert(name.clone(), clean_def);
                    global_dirty = true;
                    global_diff.overwritten.push(name.clone());
                    changed_upstreams.push(("global".to_string(), name));
                }
            }
        } else {
            next_global.upstreams.insert(name.clone(), clean_def);
            global_dirty = true;
            global_diff.added.push(name.clone());
            changed_upstreams.push(("global".to_string(), name));
        }
    }

    // 合并项目与专属服务
    let mut pending_projects: IndexMap<String, ProjectManifest> = IndexMap::new();
    let mut proj_diff = DiffBucket::default();
    let mut proj_up_diff = DiffBucket::default();

    for (raw_pid, incoming_proj) in &bundle.projects {
        let pid = raw_pid.trim();
        if let Some((local_pid_ref, local_doc)) = snap.find_project_case_insensitive(pid) {
            let local_pid = local_pid_ref.to_string();
            let mut merged_proj = local_doc.data.clone();
            match mode {
                BackupMode::Merge => {
                    proj_diff.skipped.push(local_pid.clone());
                    let mut proj_touched = false;
                    for (raw_uname, incoming_def) in &incoming_proj.upstreams {
                        let uname = raw_uname.trim().to_string();
                        let scoped = format!("{local_pid}/{uname}");
                        if merged_proj.upstreams.contains_key(&uname) {
                            proj_up_diff.skipped.push(scoped);
                        } else {
                            merged_proj.upstreams.insert(
                                uname.clone(),
                                normalize_upstream(incoming_def.clone(), &snap.config.data),
                            );
                            proj_up_diff.added.push(scoped);
                            changed_upstreams.push((local_pid.clone(), uname));
                            proj_touched = true;
                        }
                    }
                    if proj_touched {
                        validate_project_manifest(&local_pid, &merged_proj)?;
                        pending_projects.insert(local_pid, merged_proj);
                    }
                }
                BackupMode::Overwrite => {
                    let old_root = local_doc.data.root.clone();
                    merged_proj.name = incoming_proj.name.trim().to_string();
                    merged_proj.root = incoming_proj.root.trim().replace('\\', "/");
                    merged_proj.description =
                        normalize_optional_text(incoming_proj.description.as_deref());
                    merged_proj.note = normalize_optional_text(incoming_proj.note.as_deref());
                    merged_proj.color =
                        normalize_backup_project_color(incoming_proj.color.as_deref());
                    merged_proj.disabled_tools =
                        dedup_trimmed_strings(&incoming_proj.disabled_tools);
                    proj_diff.overwritten.push(local_pid.clone());

                    let mut touched_upstreams: HashSet<String> = HashSet::new();
                    for (raw_uname, incoming_def) in &incoming_proj.upstreams {
                        let uname = raw_uname.trim().to_string();
                        let scoped = format!("{local_pid}/{uname}");
                        if merged_proj.upstreams.contains_key(&uname) {
                            proj_up_diff.overwritten.push(scoped);
                        } else {
                            proj_up_diff.added.push(scoped);
                        }
                        merged_proj.upstreams.insert(
                            uname.clone(),
                            normalize_upstream(incoming_def.clone(), &snap.config.data),
                        );
                        touched_upstreams.insert(uname.clone());
                        changed_upstreams.push((local_pid.clone(), uname));
                    }

                    // 覆盖变更项目根路径时，将指纹受影响的未提及已启用远程上游一并纳入重探测
                    if merged_proj.root != old_root {
                        for (uname, def) in &merged_proj.upstreams {
                            if touched_upstreams.contains(uname)
                                || !def.enabled
                                || !def.transport.is_remote()
                            {
                                continue;
                            }
                            let old_fp = def.catalog_fingerprint(Some(&old_root));
                            let new_fp = def.catalog_fingerprint(Some(&merged_proj.root));
                            if old_fp != new_fp {
                                changed_upstreams.push((local_pid.clone(), uname.clone()));
                            }
                        }
                    }

                    validate_project_manifest(&local_pid, &merged_proj)?;
                    pending_projects.insert(local_pid, merged_proj);
                }
            }
        } else {
            let mut new_ups = IndexMap::new();
            for (raw_uname, incoming_def) in &incoming_proj.upstreams {
                let uname = raw_uname.trim().to_string();
                new_ups.insert(
                    uname.clone(),
                    normalize_upstream(incoming_def.clone(), &snap.config.data),
                );
                proj_up_diff.added.push(format!("{pid}/{uname}"));
                changed_upstreams.push((pid.to_string(), uname));
            }
            let new_manifest = ProjectManifest {
                schema_version: CURRENT_PROJECT_SCHEMA_VERSION,
                name: incoming_proj.name.trim().to_string(),
                root: incoming_proj.root.trim().replace('\\', "/"),
                description: normalize_optional_text(incoming_proj.description.as_deref()),
                note: normalize_optional_text(incoming_proj.note.as_deref()),
                color: normalize_backup_project_color(incoming_proj.color.as_deref()),
                disabled_tools: dedup_trimmed_strings(&incoming_proj.disabled_tools),
                upstreams: new_ups,
            };
            validate_project_manifest(pid, &new_manifest)?;
            proj_diff.added.push(pid.to_string());
            pending_projects.insert(pid.to_string(), new_manifest);
        }
    }

    // 落盘前校验只读版本保护、修订号与大小写文件冲突
    snap.ensure_writable()?;
    precheck_manifest_revisions(
        paths,
        snap,
        global_dirty,
        pending_projects.keys().map(String::as_str),
    )?;

    // 先生成快照再带修订号校验写盘
    let backup_dir = create_pre_import_snapshot(paths)?;
    if global_dirty {
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            Some(snap.global.revision.as_str()),
            &next_global,
        )?;
    }
    for (pid, manifest) in &pending_projects {
        let expected_rev = snap.projects.get(pid).map(|doc| doc.revision.as_str());
        save_versioned_json(
            &paths.project_file(pid),
            &paths.backups_dir,
            &format!("projects_{pid}"),
            expected_rev,
            manifest,
        )?;
    }

    Ok(BackupImportOutcome {
        mode,
        backup_dir,
        global: global_diff,
        projects: proj_diff,
        project_upstreams: proj_up_diff,
        changed_upstreams,
    })
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::{
        config::{ShareScope, TransportKind, save_versioned_json},
        redact::{redact_error_text, redact_url_with},
    };

    fn redact_url_credentials(raw_url: &str) -> String {
        redact_url_with(raw_url, BACKUP_REDACTED_PLACEHOLDER, false, true)
    }

    /// 构造测试用远程上游
    fn sample_http_upstream(url: &str, api_key: &str, auth_header: &str) -> UpstreamDef {
        let mut env = BTreeMap::new();
        env.insert("CUSTOM_ENV_KEY".into(), api_key.into());
        let mut headers = BTreeMap::new();
        headers.insert("Authorization".into(), auth_header.into());
        headers.insert("X-Tenant".into(), "tenant-secret-id".into());
        UpstreamDef {
            title: Some("Sample HTTP".into()),
            description: Some("示例远程服务".into()),
            transport: TransportKind::Http,
            env,
            url: Some(url.into()),
            headers,
            share: Some(ShareScope::Global),
            ..Default::default()
        }
    }

    /// 校验导出脱敏与原值保留且不含令牌
    #[test]
    fn export_redacts_secrets_by_default_and_excludes_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let mut snap = ConfigSnapshot::load_or_init(&paths).unwrap();

        let secret_admin = snap.config.data.admin_token.expose().to_string();
        let secret_entry = "zv_ent_backup_secret_0001".to_string();
        snap.config
            .data
            .entry_tokens
            .push(crate::config::EntryToken {
                name: "backup-client".into(),
                token: secret_entry.clone().into(),
                agent: None,
                client_kind: Some("claude-code".into()),
                color: Some("#2ead94".into()),
            });

        snap.global.data.upstreams.insert(
            "remote-mcp".into(),
            sample_http_upstream(
                "https://mcp.example.com/sse?api_key=test_secret_123&mode=fast&signature=sig_999",
                "env_secret_abc",
                "Bearer tok_xyz",
            ),
        );
        snap.global.data.upstreams.insert(
            "cli-mcp".into(),
            UpstreamDef {
                title: Some("Sample CLI".into()),
                command: Some("npx".into()),
                args: vec![
                    "-y".into(),
                    "demo-mcp".into(),
                    "--api-key=cli_secret_inline".into(),
                    "--token".into(),
                    "cli_secret_next".into(),
                    "--auth=${ENV_TEMPLATE_KEEP}".into(),
                ],
                share: Some(ShareScope::Session),
                ..Default::default()
            },
        );

        // 验证脱敏导出
        let redacted_bundle = build_export_bundle(&snap, true);
        assert_eq!(redacted_bundle.schema_version, Some(1));
        assert!(redacted_bundle.redacted);
        let raw_json = serde_json::to_string(&redacted_bundle).unwrap();
        assert!(!raw_json.contains(&secret_admin));
        assert!(!raw_json.contains(&secret_entry));
        assert!(!raw_json.contains("adminToken"));
        assert!(!raw_json.contains("entryTokens"));
        assert!(!raw_json.contains("test_secret_123"));
        assert!(!raw_json.contains("sig_999"));
        assert!(!raw_json.contains("env_secret_abc"));
        assert!(!raw_json.contains("tok_xyz"));
        assert!(!raw_json.contains("tenant-secret-id"));
        assert!(!raw_json.contains("cli_secret_inline"));
        assert!(!raw_json.contains("cli_secret_next"));

        let up = &redacted_bundle.global.upstreams["remote-mcp"];
        assert_eq!(up.env["CUSTOM_ENV_KEY"], "<REDACTED>");
        assert_eq!(up.headers["Authorization"], "<REDACTED>");
        assert_eq!(up.headers["X-Tenant"], "<REDACTED>");
        assert_eq!(
            up.url.as_deref(),
            Some("https://mcp.example.com/sse?api_key=<REDACTED>&mode=fast&signature=<REDACTED>")
        );
        let cli_up = &redacted_bundle.global.upstreams["cli-mcp"];
        assert_eq!(
            cli_up.args,
            vec![
                "-y",
                "demo-mcp",
                "--api-key=<REDACTED>",
                "--token",
                "<REDACTED>",
                "--auth=${ENV_TEMPLATE_KEEP}",
            ]
        );
        assert_eq!(count_redacted_fields(&redacted_bundle), 7);

        // 验证明文导出
        let plain_bundle = build_export_bundle(&snap, false);
        assert!(!plain_bundle.redacted);
        let plain_json = serde_json::to_string(&plain_bundle).unwrap();
        assert!(!plain_json.contains(&secret_admin));
        assert!(!plain_json.contains(&secret_entry));
        let plain_up = &plain_bundle.global.upstreams["remote-mcp"];
        assert_eq!(plain_up.env["CUSTOM_ENV_KEY"], "env_secret_abc");
        assert_eq!(plain_up.headers["Authorization"], "Bearer tok_xyz");
        assert_eq!(
            plain_up.url.as_deref(),
            Some("https://mcp.example.com/sse?api_key=test_secret_123&mode=fast&signature=sig_999")
        );
        let plain_cli_up = &plain_bundle.global.upstreams["cli-mcp"];
        assert_eq!(plain_cli_up.args[2], "--api-key=cli_secret_inline");
        assert_eq!(plain_cli_up.args[4], "cli_secret_next");
        assert_eq!(count_redacted_fields(&plain_bundle), 0);
    }

    /// 校验非法版本号与非法结构拦截
    #[test]
    fn validate_rejects_unsupported_schema_version_and_invalid_defs() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let snap = ConfigSnapshot::load_or_init(&paths).unwrap();

        let bad_ver = BackupBundle {
            schema_version: Some(2),
            exported_at: String::new(),
            redacted: false,
            global: GlobalManifest::default(),
            projects: IndexMap::new(),
        };
        assert!(preview_backup(&snap, &bad_ver, BackupMode::Merge).is_err());
        assert!(execute_backup_import(&paths, &snap, &bad_ver, BackupMode::Merge).is_err());

        let missing_ver = BackupBundle {
            schema_version: None,
            exported_at: String::new(),
            redacted: false,
            global: GlobalManifest::default(),
            projects: IndexMap::new(),
        };
        assert!(preview_backup(&snap, &missing_ver, BackupMode::Merge).is_err());
    }

    /// 校验增量合并与覆盖同名且保留其余配置
    #[test]
    fn merge_and_overwrite_preserve_unmentioned_local_items_and_create_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let _ = ConfigSnapshot::load_or_init(&paths).unwrap();

        // 写入本机初始全局与项目
        let mut local_global = GlobalManifest::default();
        local_global.upstreams.insert(
            "shared-srv".into(),
            sample_http_upstream("http://127.0.0.1:18001/mcp", "local_k1", "Bearer local"),
        );
        local_global.upstreams.insert(
            "keep-local-srv".into(),
            sample_http_upstream("http://127.0.0.1:18002/mcp", "local_k2", "Bearer keep"),
        );
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &local_global,
        )
        .unwrap();

        let mut demo_ups = IndexMap::new();
        demo_ups.insert(
            "proj-shared".into(),
            sample_http_upstream("http://127.0.0.1:18011/mcp", "pk1", "Bearer p1"),
        );
        demo_ups.insert(
            "proj-keep".into(),
            sample_http_upstream("http://127.0.0.1:18012/mcp", "pk2", "Bearer p2"),
        );
        let local_demo = ProjectManifest {
            name: "Local Demo".into(),
            root: "D:/Local/demo".into(),
            description: Some("本机原说明".into()),
            note: Some("本机原备注".into()),
            color: Some("#2ead94".into()),
            upstreams: demo_ups,
            ..Default::default()
        };
        save_versioned_json(
            &paths.project_file("demo"),
            &paths.backups_dir,
            "projects_demo",
            None,
            &local_demo,
        )
        .unwrap();
        let local_other = ProjectManifest {
            name: "Untouched Project".into(),
            root: "D:/Local/untouched".into(),
            ..Default::default()
        };
        save_versioned_json(
            &paths.project_file("untouched"),
            &paths.backups_dir,
            "projects_untouched",
            None,
            &local_other,
        )
        .unwrap();

        let snap1 = ConfigSnapshot::load_strict(&paths).unwrap();

        // 构造待导入备份包
        let mut bkp_global = GlobalManifest::default();
        bkp_global.upstreams.insert(
            "shared-srv".into(),
            sample_http_upstream("http://127.0.0.1:19999/mcp", "new_k1", "Bearer new"),
        );
        bkp_global.upstreams.insert(
            "added-srv".into(),
            sample_http_upstream("http://127.0.0.1:19003/mcp", "<REDACTED>", "<REDACTED>"),
        );

        let mut bkp_demo_ups = IndexMap::new();
        bkp_demo_ups.insert(
            "proj-shared".into(),
            sample_http_upstream("http://127.0.0.1:19911/mcp", "npk1", "Bearer np1"),
        );
        bkp_demo_ups.insert(
            "proj-added".into(),
            sample_http_upstream("http://127.0.0.1:19913/mcp", "npk3", "Bearer np3"),
        );
        let mut bkp_projects = IndexMap::new();
        bkp_projects.insert(
            "demo".into(),
            ProjectManifest {
                name: "Backup Demo".into(),
                root: "D:/Backup/demo".into(),
                description: Some("备份新说明".into()),
                note: Some("  备份新备注  ".into()),
                color: Some("  #C01B6E  ".into()),
                disabled_tools: vec!["proj-shared::danger".into()],
                upstreams: bkp_demo_ups,
                ..ProjectManifest::default()
            },
        );
        bkp_projects.insert(
            "fresh-proj".into(),
            ProjectManifest {
                name: "Fresh Project".into(),
                root: "D:/Backup/fresh".into(),
                note: Some("新建项目备注".into()),
                color: Some("#d36e09".into()),
                ..Default::default()
            },
        );

        let bundle = BackupBundle {
            schema_version: Some(1),
            exported_at: "2026-11-29T12:00:00Z".into(),
            redacted: true,
            global: bkp_global,
            projects: bkp_projects,
        };

        // 执行增量合并并核验
        let merge_preview = preview_backup(&snap1, &bundle, BackupMode::Merge).unwrap();
        assert_eq!(merge_preview.global.added, vec!["added-srv"]);
        assert_eq!(merge_preview.global.skipped, vec!["shared-srv"]);
        assert!(merge_preview.global.overwritten.is_empty());
        assert_eq!(merge_preview.projects.added, vec!["fresh-proj"]);
        assert_eq!(merge_preview.projects.skipped, vec!["demo"]);
        assert_eq!(
            merge_preview.project_upstreams.added,
            vec!["demo/proj-added"]
        );
        assert_eq!(
            merge_preview.project_upstreams.skipped,
            vec!["demo/proj-shared"]
        );
        assert!(merge_preview.redacted_field_count >= 2);

        let merge_out = execute_backup_import(&paths, &snap1, &bundle, BackupMode::Merge).unwrap();
        let snap_dir_1 = paths.root.join(&merge_out.backup_dir);
        assert!(snap_dir_1.join("global.json").exists());
        assert!(snap_dir_1.join("projects").join("demo.json").exists());

        let snap2 = ConfigSnapshot::load_strict(&paths).unwrap();
        assert_eq!(
            snap2.global.data.upstreams["shared-srv"].url.as_deref(),
            Some("http://127.0.0.1:18001/mcp")
        );
        assert!(snap2.global.data.upstreams.contains_key("added-srv"));
        assert!(snap2.global.data.upstreams.contains_key("keep-local-srv"));
        assert_eq!(snap2.projects["demo"].data.name, "Local Demo");
        assert_eq!(
            snap2.projects["demo"].data.note.as_deref(),
            Some("本机原备注")
        );
        assert_eq!(
            snap2.projects["demo"].data.color.as_deref(),
            Some("#2ead94")
        );
        assert_eq!(
            snap2.projects["demo"].data.upstreams["proj-shared"]
                .url
                .as_deref(),
            Some("http://127.0.0.1:18011/mcp")
        );
        assert!(
            snap2.projects["demo"]
                .data
                .upstreams
                .contains_key("proj-added")
        );
        assert!(
            snap2.projects["demo"]
                .data
                .upstreams
                .contains_key("proj-keep")
        );
        assert!(snap2.projects.contains_key("fresh-proj"));
        assert_eq!(
            snap2.projects["fresh-proj"].data.note.as_deref(),
            Some("新建项目备注")
        );
        assert_eq!(
            snap2.projects["fresh-proj"].data.color.as_deref(),
            Some("#d36e09")
        );
        assert!(snap2.projects.contains_key("untouched"));

        // 执行同名覆盖并核验
        let over_out =
            execute_backup_import(&paths, &snap2, &bundle, BackupMode::Overwrite).unwrap();
        assert!(
            paths
                .root
                .join(&over_out.backup_dir)
                .join("global.json")
                .exists()
        );

        let snap3 = ConfigSnapshot::load_strict(&paths).unwrap();
        assert_eq!(
            snap3.global.data.upstreams["shared-srv"].url.as_deref(),
            Some("http://127.0.0.1:19999/mcp")
        );
        assert!(snap3.global.data.upstreams.contains_key("keep-local-srv"));
        assert_eq!(snap3.projects["demo"].data.name, "Backup Demo");
        assert_eq!(
            snap3.projects["demo"].data.note.as_deref(),
            Some("备份新备注")
        );
        assert_eq!(
            snap3.projects["demo"].data.color.as_deref(),
            Some("#c01b6e")
        );
        let exported = build_export_bundle(&snap3, true);
        assert_eq!(
            exported.projects["demo"].note.as_deref(),
            Some("备份新备注")
        );
        assert_eq!(exported.projects["demo"].color.as_deref(), Some("#c01b6e"));
        assert_eq!(
            snap3.projects["demo"].data.upstreams["proj-shared"]
                .url
                .as_deref(),
            Some("http://127.0.0.1:19911/mcp")
        );
        assert!(
            snap3.projects["demo"]
                .data
                .upstreams
                .contains_key("proj-keep")
        );
        assert!(snap3.projects.contains_key("untouched"));
    }

    /// 校验错误文本中的网址凭据与查询值脱敏
    #[test]
    fn redact_error_text_masks_url_userinfo_and_all_query_values() {
        let reqwest_err = "Streamable HTTP MCP 握手失败: Client error: error sending request for url (https://alice:test-secret-pw@mcp.example.com/mcp?api_key=test-secret-123&k=demo_q&raw_tok): connection refused";
        let clean = redact_error_text(reqwest_err);
        assert_eq!(
            clean,
            "Streamable HTTP MCP 握手失败: Client error: error sending request for url (https://<REDACTED>@mcp.example.com/mcp?api_key=<REDACTED>&k=<REDACTED>&<REDACTED>): connection refused"
        );
        for leaked in [
            "alice",
            "test-secret-pw",
            "test-secret-123",
            "demo_q",
            "raw_tok",
        ] {
            assert!(!clean.contains(leaked), "leaked `{leaked}` in {clean}");
        }

        // 校验纯令牌用户信息与中文标点截断
        let mixed = "连接 http://test-secret-tok@127.0.0.1:9999/sse?token=demo_456，随后重试 HTTPS://mcp.example.com/v2?code=demo_789";
        let clean_mixed = redact_error_text(mixed);
        assert_eq!(
            clean_mixed,
            "连接 http://<REDACTED>@127.0.0.1:9999/sse?token=<REDACTED>，随后重试 HTTPS://mcp.example.com/v2?code=<REDACTED>"
        );

        // 校验锚点凭据脱敏与普通锚点保留
        assert_eq!(
            redact_url_credentials("http://127.0.0.1:18765/ui/#token=zv_adm_test_secret&tab=calls"),
            "http://127.0.0.1:18765/ui/#token=<REDACTED>&tab=calls"
        );
        assert_eq!(
            redact_url_credentials("https://mcp.example.com/docs#section-1"),
            "https://mcp.example.com/docs#section-1"
        );
        assert_eq!(
            redact_error_text("跳转失败 http://127.0.0.1:18765/ui/#token=zv_adm_test_secret"),
            "跳转失败 http://127.0.0.1:18765/ui/#token=<REDACTED>"
        );

        // 校验无网址纯文本原样保留
        assert_eq!(redact_error_text("连接超时"), "连接超时");
    }

    /// 校验默认导出对单段令牌 userinfo、模板引用与命令行短标志的脱敏策略
    #[test]
    fn redact_url_credentials_and_backup_args_cover_userinfo_and_templates() {
        assert_eq!(
            redact_url_credentials(
                "https://single_secret_tok@mcp.example.com/mcp?jwt=raw_jwt&token=${env:KEEP_TOK}#pat=raw_pat&sig=${env:KEEP_SIG}"
            ),
            "https://<REDACTED>@mcp.example.com/mcp?jwt=<REDACTED>&token=${env:KEEP_TOK}#pat=<REDACTED>&sig=${env:KEEP_SIG}"
        );
        assert_eq!(
            redact_url_credentials("https://alice:raw_pw@mcp.example.com/mcp"),
            "https://alice:<REDACTED>@mcp.example.com/mcp"
        );
        assert_eq!(
            redact_url_credentials("https://alice:${env:KEEP_PW}@mcp.example.com/mcp"),
            "https://alice:${env:KEEP_PW}@mcp.example.com/mcp"
        );
        assert_eq!(
            redact_url_credentials("https://${env:KEEP_TOK}@mcp.example.com/mcp"),
            "https://${env:KEEP_TOK}@mcp.example.com/mcp"
        );
        assert_eq!(
            redact_url_credentials("https://${env:KEEP_USER}:raw_pw@mcp.example.com/mcp"),
            "https://${env:KEEP_USER}:<REDACTED>@mcp.example.com/mcp"
        );

        let def = UpstreamDef {
            command: Some("cli".into()),
            args: vec![
                "--pat".into(),
                "pat_val".into(),
                "-p".into(),
                "pw_val".into(),
                "--jwt=jwt_val".into(),
                "--sig".into(),
                "sig_val".into(),
                "--pwd=${env:KEEP_PWD}".into(),
            ],
            url: Some(
                "https://single_tok@mcp.example.com/sse?token=raw_t&key=${env:KEEP_K}".into(),
            ),
            ..Default::default()
        };
        let redacted = redact_upstream_for_backup(&def);
        assert_eq!(
            redacted.args,
            vec![
                "--pat",
                "<REDACTED>",
                "-p",
                "<REDACTED>",
                "--jwt=<REDACTED>",
                "--sig",
                "<REDACTED>",
                "--pwd=${env:KEEP_PWD}",
            ]
        );
        assert_eq!(
            redacted.url.as_deref(),
            Some("https://<REDACTED>@mcp.example.com/sse?token=<REDACTED>&key=${env:KEEP_K}")
        );
    }

    /// 校验配置包导入按自定义客户端别名规范化并拒绝去空白重名上游
    #[test]
    fn backup_import_normalizes_custom_agent_aliases_and_rejects_trimmed_duplicate_keys() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let mut snap = ConfigSnapshot::load_or_init(&paths).unwrap();
        snap.config.data.agents.insert(
            "custom-ide".into(),
            crate::config::AgentMapping {
                client_names: vec!["My Custom IDE".into()],
            },
        );

        // 去空白后重名的全局上游键应被校验拒绝
        let mut dup_global = IndexMap::new();
        dup_global.insert(
            "demo".into(),
            UpstreamDef::test_http("http://127.0.0.1:1/mcp"),
        );
        dup_global.insert(
            " demo ".into(),
            UpstreamDef::test_http("http://127.0.0.1:2/mcp"),
        );
        let dup_bundle = BackupBundle {
            schema_version: Some(BACKUP_SCHEMA_VERSION),
            exported_at: "2026-01-01T00:00:00Z".into(),
            redacted: true,
            global: GlobalManifest {
                upstreams: dup_global,
                ..GlobalManifest::default()
            },
            projects: IndexMap::new(),
        };
        assert!(validate_backup_bundle(&dup_bundle).is_err());

        // 含自定义别名的可见性白名单应在导入时归一化为规范 agent ID
        let mut def = UpstreamDef::test_http("http://127.0.0.1:19901/mcp");
        def.agents.only = vec!["My Custom IDE".into()];
        let mut global_upstreams = IndexMap::new();
        global_upstreams.insert("alias-svc".into(), def);
        let bundle = BackupBundle {
            schema_version: Some(BACKUP_SCHEMA_VERSION),
            exported_at: "2026-01-01T00:00:00Z".into(),
            redacted: true,
            global: GlobalManifest {
                upstreams: global_upstreams,
                ..GlobalManifest::default()
            },
            projects: IndexMap::new(),
        };
        execute_backup_import(&paths, &snap, &bundle, BackupMode::Merge).unwrap();
        let reloaded = ConfigSnapshot::load_strict(&paths).unwrap();
        assert_eq!(
            reloaded.global.data.upstreams["alias-svc"].agents.only,
            vec!["custom-ide".to_string()]
        );
    }

    /// 校验配置包导入执行修订号冲突预检且 Overwrite 变更 root 时重探测受影响远程上游
    #[test]
    fn backup_import_checks_revisions_and_reprobes_untouched_remote_on_root_change() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let _ = ConfigSnapshot::load_or_init(&paths).unwrap();

        let mut root_dep_headers = BTreeMap::new();
        root_dep_headers.insert("X-Workspace".into(), "${projectRoot}".into());
        let mut root_dep_up = UpstreamDef::test_http("http://127.0.0.1:18811/mcp");
        root_dep_up.share = Some(ShareScope::Project);
        root_dep_up.headers = root_dep_headers;

        let mut disabled_remote = UpstreamDef::test_http("http://127.0.0.1:18812/mcp");
        disabled_remote.share = Some(ShareScope::Project);
        disabled_remote.enabled = false;
        let local_stdio = UpstreamDef {
            command: Some("npx".into()),
            args: vec!["-y".into(), "demo-mcp".into()],
            share: Some(ShareScope::Session),
            ..Default::default()
        };
        let mut proj_ups = IndexMap::new();
        proj_ups.insert("root-remote".into(), root_dep_up);
        proj_ups.insert("disabled-remote".into(), disabled_remote);
        proj_ups.insert("local-stdio".into(), local_stdio);

        let local_proj = ProjectManifest {
            name: "Alpha".into(),
            root: "D:/OldRoot/alpha".into(),
            upstreams: proj_ups,
            ..Default::default()
        };
        save_versioned_json(
            &paths.project_file("alpha"),
            &paths.backups_dir,
            "projects_alpha",
            None,
            &local_proj,
        )
        .unwrap();

        let stale_snap = ConfigSnapshot::load_strict(&paths).unwrap();

        // 外部并发修改项目文件后，持陈旧快照导入应返回 RevisionConflict
        let mut concurrent = local_proj.clone();
        concurrent.name = "Alpha Concurrent".into();
        save_versioned_json(
            &paths.project_file("alpha"),
            &paths.backups_dir,
            "projects_alpha",
            Some(&stale_snap.projects["alpha"].revision),
            &concurrent,
        )
        .unwrap();

        let mut overwrite_projects = IndexMap::new();
        overwrite_projects.insert(
            "alpha".into(),
            ProjectManifest {
                name: "Alpha Overwritten".into(),
                root: "D:/NewRoot/alpha".into(),
                upstreams: IndexMap::new(),
                ..Default::default()
            },
        );
        let overwrite_bundle = BackupBundle {
            schema_version: Some(BACKUP_SCHEMA_VERSION),
            exported_at: "2026-01-01T00:00:00Z".into(),
            redacted: false,
            global: GlobalManifest::default(),
            projects: overwrite_projects,
        };

        let conflict = execute_backup_import(
            &paths,
            &stale_snap,
            &overwrite_bundle,
            BackupMode::Overwrite,
        );
        assert!(matches!(conflict, Err(ZevanError::RevisionConflict)));

        // 基于最新快照执行 Overwrite，变更 root 后未提及的已启用远程上游进入 changed_upstreams，停用/STDIO 不进入
        let fresh_snap = ConfigSnapshot::load_strict(&paths).unwrap();
        let outcome = execute_backup_import(
            &paths,
            &fresh_snap,
            &overwrite_bundle,
            BackupMode::Overwrite,
        )
        .unwrap();
        assert!(
            outcome
                .changed_upstreams
                .contains(&("alpha".to_string(), "root-remote".to_string())),
            "enabled untouched remote upstream with changed fingerprint must be re-probed"
        );
        assert!(
            !outcome
                .changed_upstreams
                .contains(&("alpha".to_string(), "disabled-remote".to_string())),
            "disabled remote upstream must not be re-probed"
        );
        assert!(
            !outcome
                .changed_upstreams
                .contains(&("alpha".to_string(), "local-stdio".to_string())),
            "stdio upstream must not be re-probed"
        );
    }

    #[test]
    fn validate_backup_bundle_rejects_newer_global_schema_version() {
        let mut bundle = BackupBundle {
            schema_version: Some(BACKUP_SCHEMA_VERSION),
            exported_at: "2026-01-01T00:00:00Z".into(),
            redacted: true,
            global: GlobalManifest::default(),
            projects: IndexMap::new(),
        };
        bundle.global.schema_version = CURRENT_GLOBAL_SCHEMA_VERSION + 1;
        let err = validate_backup_bundle(&bundle).expect_err("newer global schema must fail");
        assert!(matches!(err, ZevanError::ConfigNewerVersion(_)));
    }
}
