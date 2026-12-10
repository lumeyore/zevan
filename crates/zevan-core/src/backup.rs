//! Configuration backup bundle export redaction, import preview, and pre-import snapshot restore.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
};

use chrono::{Local, Utc};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::{
    config::{
        AppConfig, CURRENT_GLOBAL_SCHEMA_VERSION, CURRENT_PROJECT_SCHEMA_VERSION, ConfigSnapshot,
        DataPaths, GlobalManifest, ManagedDockerConfig, ManagedUpstreamConfig, ProjectManifest,
        ProjectScopeMode, SchemaMigrationFn, UpstreamDef, dedup_trimmed_strings,
        migrate_backup_v1_to_v2, normalize_optional_text, normalize_token_color,
        run_value_migrations, sanitize_imported_project_scope, save_versioned_json, sha256_hex,
        validate_project_id, validate_project_manifest,
    },
    error::{ZevanError, ZevanResult},
    i18n::UiLanguage,
    redact::{REDACTED_PLACEHOLDER, UpstreamRedactMode, redact_upstream_def},
};

/// Current backup bundle schema version.
pub(crate) const BACKUP_SCHEMA_VERSION: u32 = 2;
const BACKUP_MIGRATIONS: &[SchemaMigrationFn] = &[migrate_backup_v1_to_v2];

const _: () = assert!(
    BACKUP_SCHEMA_VERSION >= 1 && BACKUP_MIGRATIONS.len() == (BACKUP_SCHEMA_VERSION - 1) as usize
);

/// Redacted placeholder for sensitive fields in backup bundles.
pub(crate) const BACKUP_REDACTED_PLACEHOLDER: &str = REDACTED_PLACEHOLDER;

/// Merge strategy for backup bundle imports.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub(crate) enum BackupMode {
    // Incremental merge strategy
    #[default]
    Merge,
    // Overwrite existing items with the same name
    Overwrite,
}

/// Exported and imported configuration bundle.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupBundle {
    #[serde(default)]
    pub schema_version: Option<u32>,
    #[serde(default)]
    pub exported_at: String,
    #[serde(default)]
    pub redacted: bool,
    /// Preferred UI language (`None` in legacy backups falls back to `"system"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub language: Option<UiLanguage>,
    #[serde(default)]
    pub global: GlobalManifest,
    #[serde(default)]
    pub projects: IndexMap<String, ProjectManifest>,
}

/// Preview and import request payload.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupActionPayload {
    pub backup: BackupBundle,
    #[serde(default)]
    #[cfg_attr(test, ts(as = "Option<BackupMode>", optional))]
    pub mode: BackupMode,
}

/// Diff summary bucket for a single resource category.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "BackupDiffBucket"))]
pub(crate) struct DiffBucket {
    pub added: Vec<String>,
    pub overwritten: Vec<String>,
    pub skipped: Vec<String>,
}

/// Import preview response payload.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "BackupPreviewResult"))]
pub(crate) struct BackupPreviewResponse {
    pub mode: BackupMode,
    pub global: DiffBucket,
    pub projects: DiffBucket,
    pub project_upstreams: DiffBucket,
    pub redacted_field_count: usize,
    pub warnings: Vec<String>,
}

/// Internal result of writing a backup import to disk.
#[derive(Debug, Clone)]
pub(crate) struct BackupImportOutcome {
    pub mode: BackupMode,
    pub backup_dir: String,
    pub global: DiffBucket,
    pub projects: DiffBucket,
    pub project_upstreams: DiffBucket,
    pub changed_upstreams: Vec<(String, String)>,
}

/// Import API response payload.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "BackupImportResult"))]
pub(crate) struct BackupImportResponse {
    pub ok: bool,
    pub mode: BackupMode,
    pub backup_dir: String,
    pub global: DiffBucket,
    pub projects: DiffBucket,
    pub project_upstreams: DiffBucket,
    pub probed_count: usize,
}

/// Converts an upstream map for backup export, optionally redacting secrets.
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

/// Builds a structured configuration export bundle preserving each service's `projectScope`.
pub(crate) fn build_export_bundle(snap: &ConfigSnapshot, redact: bool) -> BackupBundle {
    let global_upstreams = export_upstreams_map(&snap.global.data.upstreams, redact);

    let mut projects = IndexMap::new();
    for (pid, pdoc) in &snap.projects {
        projects.insert(pid.clone(), pdoc.data.clone());
    }

    BackupBundle {
        schema_version: Some(BACKUP_SCHEMA_VERSION),
        exported_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        redacted: redact,
        language: Some(snap.config.data.language),
        global: GlobalManifest {
            upstreams: global_upstreams,
            ..GlobalManifest::default()
        },
        projects,
    }
}

/// Redacts sensitive fields in a single upstream definition for backup export.
pub(crate) fn redact_upstream_for_backup(def: &UpstreamDef) -> UpstreamDef {
    redact_upstream_def(def, UpstreamRedactMode::Backup)
}

/// Parses a backup action request payload from raw request bytes.
pub(crate) fn parse_backup_action_payload(body: &[u8]) -> ZevanResult<BackupActionPayload> {
    if body.iter().all(|b| b.is_ascii_whitespace()) {
        return Err(ZevanError::Validation(
            "request body cannot be empty".into(),
        ));
    }
    let mut raw: serde_json::Value = serde_json::from_slice(body).map_err(|e| {
        ZevanError::Validation(format!("invalid backup bundle request format: {e}"))
    })?;
    if let Some(backup_val) = raw.get_mut("backup")
        && let Some(ver) = backup_val
            .get("schemaVersion")
            .and_then(serde_json::Value::as_u64)
        && let Ok(ver_u32) = u32::try_from(ver)
    {
        ensure_supported_schema_version(ver_u32, BACKUP_SCHEMA_VERSION, "backup bundle")?;
        run_value_migrations(
            backup_val,
            ver_u32,
            BACKUP_SCHEMA_VERSION,
            BACKUP_MIGRATIONS,
        );
    }
    serde_json::from_value::<BackupActionPayload>(raw)
        .map_err(|e| ZevanError::Validation(format!("invalid backup bundle request format: {e}")))
}

/// Validates upstream names for uniqueness after trimming and validates each upstream definition.
fn validate_backup_upstreams(
    upstreams: &IndexMap<String, UpstreamDef>,
    scope_label: &str,
) -> ZevanResult<()> {
    let mut seen = HashSet::new();
    for (raw_name, def) in upstreams {
        let name = raw_name.trim();
        def.validate(name)?;
        if !seen.insert(name) {
            return Err(ZevanError::Validation(format!(
                "{scope_label} contains duplicate upstream name `{name}`"
            )));
        }
    }
    Ok(())
}

/// Ensures the schema version does not exceed the version supported by this binary.
fn ensure_supported_schema_version(actual: u32, supported: u32, label: &str) -> ZevanResult<()> {
    if actual > supported {
        return Err(ZevanError::ConfigNewerVersion(format!(
            "{label} schemaVersion={actual} is newer than supported version {supported}"
        )));
    }
    Ok(())
}

/// Validates the backup bundle schema version and manifest contents.
pub(crate) fn validate_backup_bundle(bundle: &BackupBundle) -> ZevanResult<()> {
    match bundle.schema_version {
        Some(BACKUP_SCHEMA_VERSION) => {}
        Some(other) => {
            ensure_supported_schema_version(other, BACKUP_SCHEMA_VERSION, "backup bundle")?;
            return Err(ZevanError::Validation(format!(
                "unsupported backup bundle schemaVersion={other}; only version {BACKUP_SCHEMA_VERSION} is supported"
            )));
        }
        None => {
            return Err(ZevanError::Validation(
                "backup bundle is missing schemaVersion".into(),
            ));
        }
    }

    ensure_supported_schema_version(
        bundle.global.schema_version,
        CURRENT_GLOBAL_SCHEMA_VERSION,
        "global manifest",
    )?;
    validate_backup_upstreams(&bundle.global.upstreams, "backup services")?;

    let mut seen_lower = HashSet::new();
    for (raw_pid, manifest) in &bundle.projects {
        let pid = raw_pid.trim();
        validate_project_id(pid)?;
        ensure_supported_schema_version(
            manifest.schema_version,
            CURRENT_PROJECT_SCHEMA_VERSION,
            &format!("project `{pid}` manifest"),
        )?;
        let lower_pid = pid.to_ascii_lowercase();
        if !seen_lower.insert(lower_pid) {
            return Err(ZevanError::Validation(format!(
                "backup bundle contains case-conflicting project ID `{pid}`"
            )));
        }
        validate_project_manifest(pid, manifest)?;
    }

    Ok(())
}

/// Counts redacted sensitive fields across the entire backup bundle.
pub(crate) fn count_redacted_fields(bundle: &BackupBundle) -> usize {
    bundle
        .global
        .upstreams
        .values()
        .map(count_upstream_redacted_fields)
        .sum()
}

/// Counts redacted fields in an upstream definition with exhaustive destructuring.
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
        project_scope: _,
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

/// Builds a case-insensitive lookup of all valid project IDs after importing `bundle`.
fn collect_known_project_ids(
    snap: &ConfigSnapshot,
    bundle: &BackupBundle,
) -> HashMap<String, String> {
    let mut known: HashMap<String, String> = snap
        .projects
        .keys()
        .map(|pid| (pid.to_ascii_lowercase(), pid.clone()))
        .collect();
    for raw_pid in bundle.projects.keys() {
        let pid = raw_pid.trim();
        known
            .entry(pid.to_ascii_lowercase())
            .or_insert_with(|| pid.to_string());
    }
    known
}

/// Computes a read-only diff preview for importing a backup bundle.
pub(crate) fn preview_backup(
    snap: &ConfigSnapshot,
    bundle: &BackupBundle,
    mode: BackupMode,
) -> ZevanResult<BackupPreviewResponse> {
    validate_backup_bundle(bundle)?;

    let known_projects = collect_known_project_ids(snap, bundle);
    let mut warnings = Vec::new();

    let mut global_diff = DiffBucket::default();
    for (raw_name, incoming_def) in &bundle.global.upstreams {
        let name = raw_name.trim().to_string();
        let will_import = if snap.global.data.upstreams.contains_key(&name) {
            match mode {
                BackupMode::Merge => {
                    global_diff.skipped.push(name.clone());
                    false
                }
                BackupMode::Overwrite => {
                    global_diff.overwritten.push(name.clone());
                    true
                }
            }
        } else {
            global_diff.added.push(name.clone());
            true
        };
        if will_import {
            let (_, scope_warn) = sanitize_imported_project_scope(
                &name,
                &incoming_def.project_scope,
                &known_projects,
            );
            if let Some(warn) = scope_warn {
                warnings.push(warn);
            }
        }
    }

    let mut proj_diff = DiffBucket::default();
    let proj_up_diff = DiffBucket::default();
    for raw_pid in bundle.projects.keys() {
        let pid = raw_pid.trim();
        if let Some((local_pid, _)) = snap.find_project_case_insensitive(pid) {
            match mode {
                BackupMode::Merge => proj_diff.skipped.push(local_pid.to_string()),
                BackupMode::Overwrite => proj_diff.overwritten.push(local_pid.to_string()),
            }
        } else {
            proj_diff.added.push(pid.to_string());
        }
    }

    let redacted_field_count = count_redacted_fields(bundle);
    if redacted_field_count > 0 {
        warnings.push(format!(
            "Contains {redacted_field_count} redacted placeholder(s) ({BACKUP_REDACTED_PLACEHOLDER}); fill in real secrets on each service after importing"
        ));
    }
    if mode == BackupMode::Overwrite
        && (!global_diff.overwritten.is_empty() || !proj_diff.overwritten.is_empty())
    {
        warnings.push(
            "Overwrite mode replaces local services and projects with matching names; unmentioned items remain unchanged"
                .into(),
        );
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

/// Normalizes an optional project hex color during backup import.
fn normalize_backup_project_color(raw: Option<&str>) -> Option<String> {
    normalize_optional_text(raw).map(|text| normalize_token_color(&text).unwrap_or(text))
}

/// Normalizes optional text and visibility rules on an imported upstream definition.
fn normalize_upstream(mut def: UpstreamDef, cfg: &AppConfig) -> UpstreamDef {
    def.description = normalize_optional_text(def.description.as_deref());
    def.icon = normalize_optional_text(def.icon.as_deref());
    def.normalize_visibility_rules(cfg);
    def
}

/// Creates a directory snapshot of current manifests before importing a backup.
fn create_pre_import_snapshot(paths: &DataPaths) -> ZevanResult<String> {
    // Generate a unique snapshot directory name
    fs::create_dir_all(&paths.backups_dir)?;
    let base_name = format!("pre-import-{}", Local::now().format("%Y%m%d-%H%M%S"));
    let mut folder_name = base_name.clone();
    let mut suffix = 2u32;
    while paths.backups_dir.join(&folder_name).exists() {
        folder_name = format!("{base_name}-{suffix}");
        suffix += 1;
    }

    // Copy global and project manifest files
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

/// Checks whether the projects directory already contains a case-colliding manifest file.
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

/// Prechecks manifest revision conflicts and case-insensitive project creation collisions before writing.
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

/// Emits deduplicated auto-probe `(scope, name)` targets for an imported upstream definition.
pub(crate) fn push_import_probe_targets(
    targets: &mut Vec<(String, String)>,
    name: &str,
    def: &UpstreamDef,
    known_projects: &HashMap<String, String>,
) {
    if def.project_scope.is_unassigned() {
        return;
    }
    let mut push_unique = |scope: String| {
        let pair = (scope, name.to_string());
        if !targets.contains(&pair) {
            targets.push(pair);
        }
    };
    if !def.is_project_expanded() {
        push_unique("global".to_string());
        return;
    }
    match def.project_scope.mode {
        ProjectScopeMode::Selected => {
            for pid in &def.project_scope.projects {
                push_unique(pid.clone());
            }
        }
        ProjectScopeMode::All => {
            let mut pids: Vec<&String> = known_projects.values().collect();
            pids.sort();
            if pids.is_empty() {
                push_unique("global".to_string());
            } else {
                for pid in pids {
                    push_unique(pid.clone());
                }
            }
        }
        ProjectScopeMode::Unassigned => {}
    }
}

/// Executes a backup bundle import and persists updated manifests to disk.
pub(crate) fn execute_backup_import(
    paths: &DataPaths,
    snap: &ConfigSnapshot,
    bundle: &BackupBundle,
    mode: BackupMode,
) -> ZevanResult<BackupImportOutcome> {
    validate_backup_bundle(bundle)?;

    let known_projects = collect_known_project_ids(snap, bundle);
    let mut next_global = snap.global.data.clone();
    let mut global_dirty = false;
    let mut global_diff = DiffBucket::default();
    let mut changed_upstreams: Vec<(String, String)> = Vec::new();
    let mut touched_upstreams: HashSet<String> = HashSet::new();

    for (raw_name, incoming_def) in &bundle.global.upstreams {
        let name = raw_name.trim().to_string();
        let mut clean_def = normalize_upstream(incoming_def.clone(), &snap.config.data);
        let (safe_scope, _) =
            sanitize_imported_project_scope(&name, &clean_def.project_scope, &known_projects);
        clean_def.project_scope = safe_scope;

        if next_global.upstreams.contains_key(&name) {
            match mode {
                BackupMode::Merge => {
                    global_diff.skipped.push(name);
                }
                BackupMode::Overwrite => {
                    push_import_probe_targets(
                        &mut changed_upstreams,
                        &name,
                        &clean_def,
                        &known_projects,
                    );
                    next_global.upstreams.insert(name.clone(), clean_def);
                    global_dirty = true;
                    global_diff.overwritten.push(name.clone());
                    touched_upstreams.insert(name);
                }
            }
        } else {
            push_import_probe_targets(&mut changed_upstreams, &name, &clean_def, &known_projects);
            next_global.upstreams.insert(name.clone(), clean_def);
            global_dirty = true;
            global_diff.added.push(name.clone());
            touched_upstreams.insert(name);
        }
    }

    let mut pending_projects: IndexMap<String, ProjectManifest> = IndexMap::new();
    let mut proj_diff = DiffBucket::default();
    let proj_up_diff = DiffBucket::default();

    for (raw_pid, incoming_proj) in &bundle.projects {
        let pid = raw_pid.trim();
        if let Some((local_pid_ref, local_doc)) = snap.find_project_case_insensitive(pid) {
            let local_pid = local_pid_ref.to_string();
            let mut merged_proj = local_doc.data.clone();
            match mode {
                BackupMode::Merge => {
                    proj_diff.skipped.push(local_pid);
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
                    merged_proj.pinned_tools =
                        crate::tool_search::canonicalize_pinned_tools(&incoming_proj.pinned_tools);
                    proj_diff.overwritten.push(local_pid.clone());
                    if merged_proj.root != old_root {
                        for (uname, def) in &next_global.upstreams {
                            if !touched_upstreams.contains(uname)
                                && def.enabled
                                && def.transport.is_remote()
                                && !def.is_managed()
                                && def.is_project_expanded()
                                && def.project_scope.applies_to_project(&local_pid)
                                && def.catalog_fingerprint(Some(&old_root))
                                    != def.catalog_fingerprint(Some(&merged_proj.root))
                            {
                                changed_upstreams.push((local_pid.clone(), uname.clone()));
                            }
                        }
                    }

                    validate_project_manifest(&local_pid, &merged_proj)?;
                    pending_projects.insert(local_pid, merged_proj);
                }
            }
        } else {
            let new_manifest = ProjectManifest {
                schema_version: CURRENT_PROJECT_SCHEMA_VERSION,
                name: incoming_proj.name.trim().to_string(),
                root: incoming_proj.root.trim().replace('\\', "/"),
                description: normalize_optional_text(incoming_proj.description.as_deref()),
                note: normalize_optional_text(incoming_proj.note.as_deref()),
                color: normalize_backup_project_color(incoming_proj.color.as_deref()),
                disabled_tools: dedup_trimmed_strings(&incoming_proj.disabled_tools),
                pinned_tools: crate::tool_search::canonicalize_pinned_tools(
                    &incoming_proj.pinned_tools,
                ),
            };
            validate_project_manifest(pid, &new_manifest)?;
            proj_diff.added.push(pid.to_string());
            pending_projects.insert(pid.to_string(), new_manifest);
        }
    }

    let next_lang = match (mode, bundle.language) {
        (BackupMode::Overwrite, Some(lang)) if lang != snap.config.data.language => Some(lang),
        (BackupMode::Merge, Some(lang))
            if snap.config.data.language == UiLanguage::System && lang != UiLanguage::System =>
        {
            Some(lang)
        }
        _ => None,
    };

    // Precheck read-only version guard, revisions, and case-insensitive filename conflicts.
    snap.ensure_writable()?;
    if next_lang.is_some()
        && (!paths.config_file.exists()
            || sha256_hex(&fs::read(&paths.config_file)?) != snap.config.revision)
    {
        return Err(ZevanError::RevisionConflict);
    }
    precheck_manifest_revisions(
        paths,
        snap,
        global_dirty,
        pending_projects.keys().map(String::as_str),
    )?;

    // Snapshot existing files, then write with revision checks.
    let backup_dir = create_pre_import_snapshot(paths)?;
    if let Some(lang) = next_lang {
        let mut next_cfg = snap.config.data.clone();
        next_cfg.language = lang;
        save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(snap.config.revision.as_str()),
            &next_cfg,
        )?;
    }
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
        config::{ProjectScope, ShareScope, TransportKind, save_versioned_json},
        redact::{redact_error_text, redact_url_with},
    };

    fn redact_url_credentials(raw_url: &str) -> String {
        redact_url_with(raw_url, BACKUP_REDACTED_PLACEHOLDER, false, true)
    }

    /// Builds a sample remote HTTP upstream for tests.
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

    /// Verifies export redacts secrets by default, preserves plaintext when disabled, and omits tokens.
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

        // Verify redacted export
        let redacted_bundle = build_export_bundle(&snap, true);
        assert_eq!(redacted_bundle.schema_version, Some(BACKUP_SCHEMA_VERSION));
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

        // Verify plaintext export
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

    /// Verifies unsupported schema versions and invalid upstream definitions are rejected.
    #[test]
    fn validate_rejects_unsupported_schema_version_and_invalid_defs() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let snap = ConfigSnapshot::load_or_init(&paths).unwrap();

        let bad_ver = BackupBundle {
            schema_version: Some(BACKUP_SCHEMA_VERSION + 1),
            exported_at: String::new(),
            redacted: false,
            language: None,
            global: GlobalManifest::default(),
            projects: IndexMap::new(),
        };
        assert!(preview_backup(&snap, &bad_ver, BackupMode::Merge).is_err());
        assert!(execute_backup_import(&paths, &snap, &bad_ver, BackupMode::Merge).is_err());

        let missing_ver = BackupBundle {
            schema_version: None,
            exported_at: String::new(),
            redacted: false,
            language: None,
            global: GlobalManifest::default(),
            projects: IndexMap::new(),
        };
        assert!(preview_backup(&snap, &missing_ver, BackupMode::Merge).is_err());

        // Invalid ProjectManifest fields are rejected via validate_project_manifest during preview
        for invalid_manifest in [
            ProjectManifest {
                name: "Bad Color".into(),
                root: "D:/Backup/bad-color".into(),
                color: Some("not-a-hex".into()),
                ..Default::default()
            },
            ProjectManifest {
                name: "Empty Root".into(),
                root: "   ".into(),
                ..Default::default()
            },
        ] {
            let mut projects = IndexMap::new();
            projects.insert("demo".into(), invalid_manifest);
            let bad_manifest_bundle = BackupBundle {
                schema_version: Some(BACKUP_SCHEMA_VERSION),
                exported_at: "2026-01-01T00:00:00Z".into(),
                redacted: true,
                language: None,
                global: GlobalManifest::default(),
                projects,
            };
            assert!(matches!(
                validate_backup_bundle(&bad_manifest_bundle),
                Err(ZevanError::Validation(_))
            ));
            assert!(matches!(
                preview_backup(&snap, &bad_manifest_bundle, BackupMode::Merge),
                Err(ZevanError::Validation(_))
            ));
        }
    }

    /// Verifies merge and overwrite preserve unmentioned local items and create a pre-import snapshot.
    #[test]
    fn merge_and_overwrite_preserve_unmentioned_local_items_and_create_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let _ = ConfigSnapshot::load_or_init(&paths).unwrap();

        // Seed initial local global and project manifests
        let mut local_global = GlobalManifest::default();
        local_global.upstreams.insert(
            "shared-srv".into(),
            sample_http_upstream("http://127.0.0.1:18001/mcp", "local_k1", "Bearer local"),
        );
        local_global.upstreams.insert(
            "keep-local-srv".into(),
            sample_http_upstream("http://127.0.0.1:18002/mcp", "local_k2", "Bearer keep"),
        );
        let mut proj_shared =
            sample_http_upstream("http://127.0.0.1:18011/mcp", "pk1", "Bearer p1");
        proj_shared.project_scope = ProjectScope::selected(["demo"]);
        local_global
            .upstreams
            .insert("proj-shared".into(), proj_shared);
        let mut proj_keep = sample_http_upstream("http://127.0.0.1:18012/mcp", "pk2", "Bearer p2");
        proj_keep.project_scope = ProjectScope::selected(["demo"]);
        local_global.upstreams.insert("proj-keep".into(), proj_keep);
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &local_global,
        )
        .unwrap();

        let local_demo = ProjectManifest {
            name: "Local Demo".into(),
            root: "D:/Local/demo".into(),
            description: Some("Local demo description".into()),
            note: Some("Local demo note".into()),
            color: Some("#2ead94".into()),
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

        // Build incoming single-track v2 backup bundle
        let mut bkp_global = GlobalManifest::default();
        bkp_global.upstreams.insert(
            "shared-srv".into(),
            sample_http_upstream("http://127.0.0.1:19999/mcp", "new_k1", "Bearer new"),
        );
        bkp_global.upstreams.insert(
            "added-srv".into(),
            sample_http_upstream("http://127.0.0.1:19003/mcp", "<REDACTED>", "<REDACTED>"),
        );
        let mut bkp_proj_shared =
            sample_http_upstream("http://127.0.0.1:19911/mcp", "npk1", "Bearer np1");
        bkp_proj_shared.project_scope = ProjectScope::selected(["demo"]);
        bkp_global
            .upstreams
            .insert("proj-shared".into(), bkp_proj_shared);
        let mut bkp_proj_added =
            sample_http_upstream("http://127.0.0.1:19913/mcp", "npk3", "Bearer np3");
        bkp_proj_added.project_scope = ProjectScope::selected(["demo"]);
        bkp_global
            .upstreams
            .insert("proj-added".into(), bkp_proj_added);

        let mut bkp_projects = IndexMap::new();
        bkp_projects.insert(
            "demo".into(),
            ProjectManifest {
                name: "Backup Demo".into(),
                root: "D:/Backup/demo".into(),
                description: Some("Backup demo description".into()),
                note: Some("  Backup demo note  ".into()),
                color: Some("  #C01B6E  ".into()),
                disabled_tools: vec!["proj-shared::danger".into()],
                ..ProjectManifest::default()
            },
        );
        bkp_projects.insert(
            "fresh-proj".into(),
            ProjectManifest {
                name: "Fresh Project".into(),
                root: "D:/Backup/fresh".into(),
                note: Some("Fresh project note".into()),
                color: Some("#d36e09".into()),
                ..Default::default()
            },
        );

        let bundle = BackupBundle {
            schema_version: Some(BACKUP_SCHEMA_VERSION),
            exported_at: "2026-11-29T12:00:00Z".into(),
            redacted: true,
            language: None,
            global: bkp_global,
            projects: bkp_projects,
        };

        // Run incremental merge and verify
        let merge_preview = preview_backup(&snap1, &bundle, BackupMode::Merge).unwrap();
        assert_eq!(merge_preview.global.added, vec!["added-srv", "proj-added"]);
        assert_eq!(
            merge_preview.global.skipped,
            vec!["shared-srv", "proj-shared"]
        );
        assert!(merge_preview.global.overwritten.is_empty());
        assert_eq!(merge_preview.projects.added, vec!["fresh-proj"]);
        assert_eq!(merge_preview.projects.skipped, vec!["demo"]);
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
            Some("Local demo note")
        );
        assert_eq!(
            snap2.projects["demo"].data.color.as_deref(),
            Some("#2ead94")
        );
        assert_eq!(
            snap2.global.data.upstreams["proj-shared"].url.as_deref(),
            Some("http://127.0.0.1:18011/mcp")
        );
        assert!(snap2.global.data.upstreams.contains_key("proj-added"));
        assert_eq!(
            snap2.global.data.upstreams["proj-added"].project_scope,
            ProjectScope::selected(["demo"])
        );
        assert!(snap2.global.data.upstreams.contains_key("proj-keep"));
        assert!(snap2.projects.contains_key("fresh-proj"));
        assert_eq!(
            snap2.projects["fresh-proj"].data.note.as_deref(),
            Some("Fresh project note")
        );
        assert_eq!(
            snap2.projects["fresh-proj"].data.color.as_deref(),
            Some("#d36e09")
        );
        assert!(snap2.projects.contains_key("untouched"));

        // Run overwrite import and verify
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
            Some("Backup demo note")
        );
        assert_eq!(
            snap3.projects["demo"].data.color.as_deref(),
            Some("#c01b6e")
        );
        let exported = build_export_bundle(&snap3, true);
        assert_eq!(
            exported.projects["demo"].note.as_deref(),
            Some("Backup demo note")
        );
        assert_eq!(exported.projects["demo"].color.as_deref(), Some("#c01b6e"));
        assert_eq!(
            snap3.global.data.upstreams["proj-shared"].url.as_deref(),
            Some("http://127.0.0.1:19911/mcp")
        );
        assert!(snap3.global.data.upstreams.contains_key("proj-keep"));
        assert!(snap3.projects.contains_key("untouched"));
    }

    /// Verifies URL userinfo and query values are masked in error text.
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

        // Verify bare-token userinfo and truncation before CJK punctuation
        let mixed = "连接 http://test-secret-tok@127.0.0.1:9999/sse?token=demo_456，随后重试 HTTPS://mcp.example.com/v2?code=demo_789";
        let clean_mixed = redact_error_text(mixed);
        assert_eq!(
            clean_mixed,
            "连接 http://<REDACTED>@127.0.0.1:9999/sse?token=<REDACTED>，随后重试 HTTPS://mcp.example.com/v2?code=<REDACTED>"
        );

        // Verify fragment credential masking while preserving plain fragments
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

        // Verify plain text without URLs is preserved unchanged
        assert_eq!(redact_error_text("连接超时"), "连接超时");
    }

    /// Verifies default export masking for single-token userinfo, template refs, and short CLI flags.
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

    /// Verifies backup import normalizes custom client aliases and rejects duplicate trimmed upstream keys.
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

        // Reject global upstream keys that collide after trimming whitespace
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
            language: None,
            global: GlobalManifest {
                upstreams: dup_global,
                ..GlobalManifest::default()
            },
            projects: IndexMap::new(),
        };
        assert!(validate_backup_bundle(&dup_bundle).is_err());

        // Normalize custom aliases in visibility allowlists to canonical agent IDs on import
        let mut def = UpstreamDef::test_http("http://127.0.0.1:19901/mcp");
        def.agents.only = vec!["My Custom IDE".into()];
        let mut global_upstreams = IndexMap::new();
        global_upstreams.insert("alias-svc".into(), def);
        let bundle = BackupBundle {
            schema_version: Some(BACKUP_SCHEMA_VERSION),
            exported_at: "2026-01-01T00:00:00Z".into(),
            redacted: true,
            language: None,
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

    /// Verifies backup import prechecks revisions and re-probes untouched remote upstreams on root change.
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
        root_dep_up.project_scope = ProjectScope::selected(["alpha"]);

        let mut disabled_remote = UpstreamDef::test_http("http://127.0.0.1:18812/mcp");
        disabled_remote.share = Some(ShareScope::Project);
        disabled_remote.enabled = false;
        disabled_remote.project_scope = ProjectScope::selected(["alpha"]);
        let local_stdio = UpstreamDef {
            command: Some("npx".into()),
            args: vec!["-y".into(), "demo-mcp".into()],
            share: Some(ShareScope::Session),
            project_scope: ProjectScope::selected(["alpha"]),
            ..Default::default()
        };
        let mut global_manifest = GlobalManifest::default();
        global_manifest
            .upstreams
            .insert("root-remote".into(), root_dep_up);
        global_manifest
            .upstreams
            .insert("disabled-remote".into(), disabled_remote);
        global_manifest
            .upstreams
            .insert("local-stdio".into(), local_stdio);
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            None,
            &global_manifest,
        )
        .unwrap();

        let local_proj = ProjectManifest {
            name: "Alpha".into(),
            root: "D:/OldRoot/alpha".into(),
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

        // Concurrent external edit to project file must trigger RevisionConflict on stale snapshot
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
                ..Default::default()
            },
        );
        let overwrite_bundle = BackupBundle {
            schema_version: Some(BACKUP_SCHEMA_VERSION),
            exported_at: "2026-01-01T00:00:00Z".into(),
            redacted: false,
            language: None,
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

        // Overwrite changing root adds untouched enabled remote upstreams to changed_upstreams, excluding disabled/STDIO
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
            language: None,
            global: GlobalManifest::default(),
            projects: IndexMap::new(),
        };
        bundle.global.schema_version = CURRENT_GLOBAL_SCHEMA_VERSION + 1;
        let err = validate_backup_bundle(&bundle).expect_err("newer global schema must fail");
        assert!(matches!(err, ZevanError::ConfigNewerVersion(_)));
    }

    #[test]
    fn backup_export_and_import_preserve_language_and_support_legacy_bundles() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let mut snap = ConfigSnapshot::load_or_init(&paths).unwrap();
        snap.config.data.language = UiLanguage::De;
        save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&snap.config.revision),
            &snap.config.data,
        )
        .unwrap();
        let snap_de = ConfigSnapshot::load_strict(&paths).unwrap();

        let exported = build_export_bundle(&snap_de, true);
        assert_eq!(exported.language, Some(UiLanguage::De));

        // Legacy backup JSON without `language` deserializes cleanly and keeps local language.
        let legacy_payload = serde_json::json!({
            "mode": "merge",
            "backup": {
                "schemaVersion": 1,
                "exportedAt": "2026-12-01T00:00:00Z",
                "redacted": true,
                "global": { "schemaVersion": 1, "upstreams": {} },
                "projects": {}
            }
        });
        let parsed =
            parse_backup_action_payload(&serde_json::to_vec(&legacy_payload).unwrap()).unwrap();
        assert_eq!(
            parsed.backup.language.unwrap_or_default(),
            UiLanguage::System
        );
        execute_backup_import(&paths, &snap_de, &parsed.backup, BackupMode::Merge).unwrap();
        let after_legacy = ConfigSnapshot::load_strict(&paths).unwrap();
        assert_eq!(after_legacy.config.data.language, UiLanguage::De);

        // Merge keeps an explicit local language even when the backup carries a different one.
        let mut ko_bundle = exported.clone();
        ko_bundle.language = Some(UiLanguage::Ko);
        execute_backup_import(&paths, &after_legacy, &ko_bundle, BackupMode::Merge).unwrap();
        let after_merge_keep = ConfigSnapshot::load_strict(&paths).unwrap();
        assert_eq!(after_merge_keep.config.data.language, UiLanguage::De);

        // Overwrite import with explicit `language` updates config.json.
        let mut fr_bundle = exported.clone();
        fr_bundle.language = Some(UiLanguage::Fr);
        execute_backup_import(&paths, &after_merge_keep, &fr_bundle, BackupMode::Overwrite)
            .unwrap();
        let after_overwrite = ConfigSnapshot::load_strict(&paths).unwrap();
        assert_eq!(after_overwrite.config.data.language, UiLanguage::Fr);

        // Merge adopts an explicit backup language when the local setting is `system`.
        let mut reset_cfg = after_overwrite.config.data.clone();
        reset_cfg.language = UiLanguage::System;
        save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&after_overwrite.config.revision),
            &reset_cfg,
        )
        .unwrap();
        let snap_system = ConfigSnapshot::load_strict(&paths).unwrap();
        let mut ja_bundle = exported;
        ja_bundle.language = Some(UiLanguage::Ja);
        execute_backup_import(&paths, &snap_system, &ja_bundle, BackupMode::Merge).unwrap();
        let after_merge_adopt = ConfigSnapshot::load_strict(&paths).unwrap();
        assert_eq!(after_merge_adopt.config.data.language, UiLanguage::Ja);

        // Invalid `language` values in backup bundles are rejected with validation errors.
        for bad_lang in ["pt-BR", "zh_CN", ""] {
            let invalid_payload = serde_json::json!({
                "mode": "overwrite",
                "backup": {
                    "schemaVersion": 1,
                    "exportedAt": "2026-12-01T00:00:00Z",
                    "redacted": true,
                    "language": bad_lang,
                    "global": { "schemaVersion": 1, "upstreams": {} },
                    "projects": {}
                }
            });
            let err = parse_backup_action_payload(&serde_json::to_vec(&invalid_payload).unwrap())
                .expect_err("invalid backup language must fail validation");
            assert!(
                matches!(err, ZevanError::Validation(_)),
                "expected Validation error for `{bad_lang}`, got: {err:?}"
            );
        }
    }

    #[test]
    fn backup_import_emits_bound_project_probe_targets_and_rejects_newer_nested_schema() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        let snap = ConfigSnapshot::load_or_init(&paths).unwrap();

        let mut exp_sel = sample_http_upstream("http://127.0.0.1:19501/mcp", "k1", "Bearer t1");
        exp_sel
            .headers
            .insert("X-Root".into(), "${projectRoot}".into());
        exp_sel.share = Some(ShareScope::Project);
        exp_sel.project_scope = ProjectScope::selected(["alpha"]);

        let mut exp_all = sample_http_upstream("http://127.0.0.1:19502/mcp", "k2", "Bearer t2");
        exp_all
            .headers
            .insert("X-Root".into(), "${projectRoot}".into());
        exp_all.share = Some(ShareScope::Project);
        exp_all.project_scope = ProjectScope::all();

        let mut plain_all = sample_http_upstream("http://127.0.0.1:19503/mcp", "k3", "Bearer t3");
        plain_all.project_scope = ProjectScope::all();

        let mut un_svc = sample_http_upstream("http://127.0.0.1:19504/mcp", "k4", "Bearer t4");
        un_svc.project_scope = ProjectScope::unassigned();

        let mut upstreams = IndexMap::new();
        upstreams.insert("exp-sel".into(), exp_sel);
        upstreams.insert("exp-all".into(), exp_all);
        upstreams.insert("plain-all".into(), plain_all);
        upstreams.insert("un-svc".into(), un_svc);

        let mut projects = IndexMap::new();
        projects.insert(
            "alpha".into(),
            ProjectManifest {
                name: "Alpha".into(),
                root: "D:/Work/alpha".into(),
                ..Default::default()
            },
        );
        projects.insert(
            "beta".into(),
            ProjectManifest {
                name: "Beta".into(),
                root: "D:/Work/beta".into(),
                ..Default::default()
            },
        );

        let bundle = BackupBundle {
            schema_version: Some(BACKUP_SCHEMA_VERSION),
            exported_at: "2026-12-01T00:00:00Z".into(),
            redacted: false,
            language: None,
            global: GlobalManifest {
                schema_version: CURRENT_GLOBAL_SCHEMA_VERSION,
                upstreams,
            },
            projects,
        };
        let outcome = execute_backup_import(&paths, &snap, &bundle, BackupMode::Overwrite).unwrap();
        assert!(
            outcome
                .changed_upstreams
                .contains(&("alpha".into(), "exp-sel".into()))
        );
        assert!(
            !outcome
                .changed_upstreams
                .contains(&("global".into(), "exp-sel".into()))
        );
        assert!(
            outcome
                .changed_upstreams
                .contains(&("alpha".into(), "exp-all".into()))
        );
        assert!(
            outcome
                .changed_upstreams
                .contains(&("beta".into(), "exp-all".into()))
        );
        assert!(
            outcome
                .changed_upstreams
                .contains(&("global".into(), "plain-all".into()))
        );
        assert!(!outcome.changed_upstreams.iter().any(|(_, n)| n == "un-svc"));

        // Nested global/project schemaVersion > 2 in a v1 backup must still be rejected.
        let future_nested = serde_json::json!({
            "mode": "merge",
            "backup": {
                "schemaVersion": 1,
                "exportedAt": "2026-12-01T00:00:00Z",
                "redacted": true,
                "global": { "schemaVersion": 99, "upstreams": {} },
                "projects": {}
            }
        });
        let parsed =
            parse_backup_action_payload(&serde_json::to_vec(&future_nested).unwrap()).unwrap();
        let err = validate_backup_bundle(&parsed.backup).unwrap_err();
        assert!(matches!(err, ZevanError::ConfigNewerVersion(_)));
    }
}
