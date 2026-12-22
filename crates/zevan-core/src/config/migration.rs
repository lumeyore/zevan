//! Lossless `v1 -> v2` single-track configuration migration across `config.json`, `global.json`, and `projects/*.json`.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
};

use serde_json::{Map, Value, json};

use super::{
    AppConfig, CONFIG_MIGRATIONS, CURRENT_CONFIG_SCHEMA_VERSION, CURRENT_GLOBAL_SCHEMA_VERSION,
    CURRENT_PROJECT_SCHEMA_VERSION, DataPaths, GLOBAL_MIGRATIONS, GlobalManifest,
    PROJECT_MIGRATIONS, ProjectManifest, UpstreamDef,
    catalog_backfill::migrate_v1_catalogs_on_disk,
    run_value_migrations, save_versioned_json,
    snapshot::{validate_project_id, validate_project_manifest, validate_slug},
};
use crate::{
    config_io::extract_schema_version,
    error::{ZevanError, ZevanResult},
    secret::sha256_hex,
};

const UPSTREAM_SLUG_MAX_LEN: usize = 16;

/// Migrates a v1 `config.json` document to v2 in place.
pub(super) fn migrate_config_v1_to_v2(raw: &mut Value) {
    let Some(obj) = raw.as_object_mut() else {
        return;
    };
    obj.entry("onDemandToolDiscovery")
        .or_insert(Value::Bool(true));
    obj.entry("onDemandToolThreshold")
        .or_insert_with(|| json!(10usize));

    if let Some(overrides) = obj.get_mut("toolOverrides").and_then(Value::as_array_mut) {
        for item in overrides {
            let Some(service_id) = item
                .get("serviceId")
                .and_then(Value::as_str)
                .map(str::trim)
                .map(str::to_string)
            else {
                continue;
            };
            if let Some(stripped) = service_id.strip_prefix("global/")
                && !stripped.is_empty()
                && let Some(rec) = item.as_object_mut()
            {
                rec.insert("serviceId".to_string(), Value::String(stripped.to_string()));
            }
        }
    }
}

/// Migrates a v2 `config.json` document to v3 in place by resetting `onDemandToolThreshold` to 8
/// while preserving explicit v2 `onDemandToolDiscovery` values and defaulting v1 configs to `false`.
pub(super) fn migrate_config_v2_to_v3(raw: &mut Value) {
    let Some(obj) = raw.as_object_mut() else {
        return;
    };
    let came_from_v1 = match obj.get("schemaVersion") {
        None | Some(Value::Null) => true,
        Some(v) => v.as_u64() == Some(1),
    };
    if came_from_v1 {
        obj.insert("onDemandToolDiscovery".to_string(), Value::Bool(false));
    } else {
        obj.entry("onDemandToolDiscovery")
            .or_insert(Value::Bool(false));
    }
    obj.insert("onDemandToolThreshold".to_string(), json!(8usize));
}

/// Migrates a v3 `config.json` document to v4 in place by adding default `skills` preferences
/// while preserving all existing gateway settings.
pub(super) fn migrate_config_v3_to_v4(raw: &mut Value) {
    let Some(obj) = raw.as_object_mut() else {
        return;
    };
    let skills_entry = obj.entry("skills").or_insert_with(|| {
        json!({
            "defaultInstallMode": "link",
            "gitExclude": true
        })
    });
    if let Some(skills_obj) = skills_entry.as_object_mut() {
        skills_obj
            .entry("defaultInstallMode")
            .or_insert_with(|| Value::String("link".to_string()));
        skills_obj.entry("gitExclude").or_insert(Value::Bool(true));
    }
}

/// Migrates a v4 `config.json` document to v5 in place by adding default `remoteBackup` settings.
pub(super) fn migrate_config_v4_to_v5(raw: &mut Value) {
    let Some(obj) = raw.as_object_mut() else {
        return;
    };
    if !obj.contains_key("remoteBackup")
        && let Ok(default_val) =
            serde_json::to_value(crate::remote_backup::RemoteBackupConfig::default())
    {
        obj.insert("remoteBackup".to_string(), default_val);
    }
}

/// Migrates a v1 `global.json` document to v2 in place by defaulting missing `projectScope` to `all`.
pub(super) fn migrate_global_v1_to_v2(raw: &mut Value) {
    let Some(upstreams) = raw
        .as_object_mut()
        .and_then(|obj| obj.get_mut("upstreams"))
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    for def in upstreams.values_mut() {
        let Some(def_obj) = def.as_object_mut() else {
            continue;
        };
        let needs_default = match def_obj.get("projectScope") {
            None | Some(Value::Null) => true,
            Some(_) => false,
        };
        if needs_default {
            def_obj.insert(
                "projectScope".to_string(),
                json!({ "mode": "all", "projects": [] }),
            );
        }
    }
}

/// Migrates a v1 `projects/<id>.json` document to v2 in place by removing legacy `upstreams`.
pub(super) fn migrate_project_v1_to_v2(raw: &mut Value) {
    if let Some(obj) = raw.as_object_mut() {
        obj.remove("upstreams");
    }
}

/// Sanitizes an arbitrary identifier into a lowercase `[a-z0-9-]` slug fragment.
pub(super) fn sanitize_slug_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_dash = false;
    for ch in raw.chars() {
        let lowered = ch.to_ascii_lowercase();
        if lowered.is_ascii_lowercase() || lowered.is_ascii_digit() {
            out.push(lowered);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "p".to_string()
    } else {
        trimmed
    }
}

fn trim_slug_prefix(raw: &str, max_len: usize) -> String {
    if max_len == 0 {
        return String::new();
    }
    let slice: String = raw.chars().take(max_len).collect();
    slice.trim_matches('-').to_string()
}

fn migrated_upstream_candidate(base_clean: &str, pid_slug: &str, attempt: u32) -> String {
    let num_suffix = if attempt == 1 {
        String::new()
    } else {
        format!("-{attempt}")
    };
    let available = UPSTREAM_SLUG_MAX_LEN.saturating_sub(num_suffix.len());
    if base_clean.len() + 1 + pid_slug.len() <= available {
        format!("{base_clean}-{pid_slug}{num_suffix}")
    } else if available >= 3 {
        let pid_budget = pid_slug.len().min((available - 2).clamp(1, 6));
        let base_budget = available.saturating_sub(1 + pid_budget);
        let b_part = trim_slug_prefix(base_clean, base_budget);
        let p_part = trim_slug_prefix(pid_slug, pid_budget);
        match (b_part.is_empty(), p_part.is_empty()) {
            (false, false) => format!("{b_part}-{p_part}{num_suffix}"),
            (false, true) => format!("{b_part}{num_suffix}"),
            (true, false) => format!("{p_part}{num_suffix}"),
            (true, true) => format!("svc{num_suffix}"),
        }
    } else {
        format!("s{attempt}")
    }
}

fn is_valid_migrated_slug(candidate: &str) -> bool {
    !candidate.is_empty()
        && !candidate.eq_ignore_ascii_case("zevan")
        && validate_slug(candidate, UPSTREAM_SLUG_MAX_LEN, "upstream name").is_ok()
}

fn normalize_upstream_json(val: &Value) -> Value {
    serde_json::from_value::<UpstreamDef>(val.clone())
        .and_then(|def| serde_json::to_value(&def))
        .unwrap_or_else(|_| val.clone())
}

/// Reuses an identical already-migrated global upstream for crash idempotency, or allocates a new name.
fn resolve_or_allocate_migrated_upstream_name(
    base: &str,
    project_id: &str,
    migrated_def: &Value,
    global_upstreams: &Map<String, Value>,
    used: &HashSet<String>,
    claimed_reused: &HashSet<String>,
) -> (String, bool) {
    let target_norm = normalize_upstream_json(migrated_def);
    let matches_existing = |candidate: &str| -> bool {
        !claimed_reused.contains(candidate)
            && global_upstreams
                .get(candidate)
                .is_some_and(|existing| normalize_upstream_json(existing) == target_norm)
    };

    let base_clean = sanitize_slug_segment(base);
    let base_direct = trim_slug_prefix(&base_clean, UPSTREAM_SLUG_MAX_LEN);
    if is_valid_migrated_slug(&base_direct) {
        if matches_existing(&base_direct) {
            return (base_direct, true);
        }
        if !used.contains(&base_direct) {
            return (base_direct, false);
        }
    }

    let pid_slug = sanitize_slug_segment(project_id);
    for attempt in 1u32..10_000 {
        let candidate = migrated_upstream_candidate(&base_clean, &pid_slug, attempt);
        if !is_valid_migrated_slug(&candidate) {
            continue;
        }
        if matches_existing(&candidate) {
            return (candidate, true);
        }
        if !used.contains(&candidate) {
            return (candidate, false);
        }
    }

    (format!("svc-{}", used.len()), false)
}

/// Rewrites `disabledTools` entries in a project manifest JSON when a migrated upstream was renamed.
fn rewrite_project_disabled_tools(
    proj_obj: &mut Map<String, Value>,
    renames: &[(String, String)],
) -> bool {
    if renames.is_empty() {
        return false;
    }
    let Some(arr) = proj_obj
        .get_mut("disabledTools")
        .and_then(Value::as_array_mut)
    else {
        return false;
    };
    let mut changed = false;
    for entry in arr.iter_mut() {
        let Some(raw) = entry.as_str() else {
            continue;
        };
        for (old_name, new_name) in renames {
            let canonical_prefix = format!("{old_name}::");
            if let Some(rest) = raw.strip_prefix(&canonical_prefix) {
                *entry = Value::String(format!("{new_name}::{rest}"));
                changed = true;
                break;
            }
            let exposed_prefix = format!("{old_name}__");
            if let Some(rest) = raw.strip_prefix(&exposed_prefix) {
                *entry = Value::String(format!("{new_name}__{rest}"));
                changed = true;
                break;
            }
        }
    }
    changed
}

/// Rewrites `config.json` `toolOverrides` `serviceId` keys to match migrated single-track names.
fn rewrite_config_tool_overrides(
    cfg_val: &mut Value,
    migrated_keys: &HashMap<(String, String), String>,
) -> bool {
    let Some(overrides) = cfg_val
        .as_object_mut()
        .and_then(|obj| obj.get_mut("toolOverrides"))
        .and_then(Value::as_array_mut)
    else {
        return false;
    };

    let mut changed = false;
    let mut seen_keys: HashSet<(String, String, String, String)> = HashSet::new();
    let mut deduped = Vec::with_capacity(overrides.len());

    for mut item in overrides.drain(..) {
        if let Some(rec) = item.as_object_mut()
            && let Some(raw_sid) = rec
                .get("serviceId")
                .and_then(Value::as_str)
                .map(str::trim)
                .map(str::to_string)
        {
            let next_sid = if let Some(rest) = raw_sid.strip_prefix("global/") {
                if !rest.is_empty() {
                    Some(rest.to_string())
                } else {
                    None
                }
            } else if let Some((pid, old_name)) = raw_sid.split_once('/') {
                migrated_keys
                    .get(&(pid.to_string(), old_name.to_string()))
                    .cloned()
            } else {
                None
            };
            if let Some(new_sid) = next_sid
                && new_sid != raw_sid
            {
                rec.insert("serviceId".to_string(), Value::String(new_sid));
                changed = true;
            }
        }

        let key = (
            item.get("serviceId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            item.get("originalToolName")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            item.get("scopeType")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            item.get("scopeId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        );
        if seen_keys.insert(key) {
            deduped.push(item);
        } else {
            changed = true;
        }
    }
    *overrides = deduped;
    changed
}

/// Summary returned by cross-file legacy project upstream merging.
#[derive(Debug, Default)]
pub(crate) struct LegacyMergeSummary {
    pub migrated_count: usize,
    pub migrated_entries: Vec<(String, String, String)>,
    pub renamed: Vec<(String, String, String)>,
    pub touched_projects: HashSet<String>,
    pub global_dirty: bool,
    pub config_dirty: bool,
}

/// Losslessly merges legacy `projects/<id>.json` `upstreams` into `global.json` with collision suffixing.
pub(crate) fn merge_legacy_project_upstreams_in_json(
    config_raw: Option<&mut Value>,
    global_raw: &mut Value,
    projects_raw: &mut [(String, Value)],
) -> LegacyMergeSummary {
    let mut summary = LegacyMergeSummary::default();

    let Some(global_obj) = global_raw.as_object_mut() else {
        return summary;
    };
    if !global_obj.get("upstreams").is_some_and(Value::is_object) {
        global_obj.insert("upstreams".to_string(), Value::Object(Map::new()));
    }
    let Some(global_upstreams) = global_obj
        .get_mut("upstreams")
        .and_then(Value::as_object_mut)
    else {
        return summary;
    };

    // Ensure every pre-existing global upstream carries explicit `projectScope: all`.
    for def in global_upstreams.values_mut() {
        if let Some(def_obj) = def.as_object_mut()
            && matches!(def_obj.get("projectScope"), None | Some(Value::Null))
        {
            def_obj.insert(
                "projectScope".to_string(),
                json!({ "mode": "all", "projects": [] }),
            );
            summary.global_dirty = true;
        }
    }

    let mut used_names: HashSet<String> = global_upstreams.keys().cloned().collect();
    let mut claimed_reused: HashSet<String> = HashSet::new();
    let mut migrated_keys: HashMap<(String, String), String> = HashMap::new();

    for (pid, proj_val) in projects_raw.iter_mut() {
        let Some(proj_obj) = proj_val.as_object_mut() else {
            continue;
        };
        let Some(removed_upstreams) = proj_obj.remove("upstreams") else {
            continue;
        };
        summary.touched_projects.insert(pid.clone());
        let Some(legacy_map) = removed_upstreams.as_object() else {
            continue;
        };
        let mut local_renames: Vec<(String, String)> = Vec::new();
        for (raw_name, up_val) in legacy_map {
            let old_name = raw_name.trim().to_string();
            let mut migrated_def = up_val.clone();
            if let Some(def_obj) = migrated_def.as_object_mut() {
                def_obj.insert(
                    "projectScope".to_string(),
                    json!({ "mode": "selected", "projects": [pid] }),
                );
            }
            let (new_name, reused) = resolve_or_allocate_migrated_upstream_name(
                &old_name,
                pid,
                &migrated_def,
                global_upstreams,
                &used_names,
                &claimed_reused,
            );
            if reused {
                claimed_reused.insert(new_name.clone());
            } else {
                used_names.insert(new_name.clone());
                global_upstreams.insert(new_name.clone(), migrated_def);
                summary.global_dirty = true;
            }
            migrated_keys.insert((pid.clone(), old_name.clone()), new_name.clone());
            summary
                .migrated_entries
                .push((pid.clone(), old_name.clone(), new_name.clone()));
            summary.migrated_count += 1;

            if new_name != old_name {
                local_renames.push((old_name.clone(), new_name.clone()));
                summary.renamed.push((pid.clone(), old_name, new_name));
            }
        }
        rewrite_project_disabled_tools(proj_obj, &local_renames);
    }

    if let Some(cfg_val) = config_raw
        && rewrite_config_tool_overrides(cfg_val, &migrated_keys)
    {
        summary.config_dirty = true;
    }

    summary
}

fn read_raw_json_with_rev(path: &Path) -> ZevanResult<(Value, String, u32)> {
    let bytes = fs::read(path)?;
    let rev = sha256_hex(&bytes);
    let text = std::str::from_utf8(&bytes).map_err(|e| {
        ZevanError::Validation(format!("file is not valid UTF-8 ({}): {e}", path.display()))
    })?;
    let without_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
    let raw: Value = serde_json::from_str(without_bom).map_err(|e| {
        ZevanError::Validation(format!(
            "failed to parse config file ({}): {e}",
            path.display()
        ))
    })?;
    let ver = extract_schema_version(&raw, path)?;
    Ok((raw, rev, ver))
}

/// Runs lossless `v1 -> v2` migration on disk during startup (`load_or_init`).
///
/// Strictly refuses all disk writes if any config file has a newer schema version than supported.
pub(crate) fn migrate_data_dir_v1_to_v2_on_disk(paths: &DataPaths) -> ZevanResult<bool> {
    if !paths.config_file.exists() || !paths.global_file.exists() {
        return Ok(false);
    }

    let (mut cfg_raw, cfg_rev, cfg_ver) = read_raw_json_with_rev(&paths.config_file)?;
    let (mut global_raw, global_rev, global_ver) = read_raw_json_with_rev(&paths.global_file)?;

    let mut project_files: Vec<(String, std::path::PathBuf, Value, String, u32)> = Vec::new();
    if paths.projects_dir.exists() {
        let mut entries: Vec<_> = fs::read_dir(&paths.projects_dir)?
            .filter_map(Result::ok)
            .collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            validate_project_id(stem)?;
            let (raw, rev, ver) = read_raw_json_with_rev(&path)?;
            project_files.push((stem.to_string(), path, raw, rev, ver));
        }
    }

    // Strict newer-schema read-only guard: never touch disk if any file is newer than v2.
    if cfg_ver > CURRENT_CONFIG_SCHEMA_VERSION
        || global_ver > CURRENT_GLOBAL_SCHEMA_VERSION
        || project_files
            .iter()
            .any(|(_, _, _, _, ver)| *ver > CURRENT_PROJECT_SCHEMA_VERSION)
    {
        return Ok(false);
    }

    let any_legacy_project = project_files.iter().any(|(_, _, raw, _, ver)| {
        *ver < CURRENT_PROJECT_SCHEMA_VERSION
            || raw
                .as_object()
                .is_some_and(|obj| obj.contains_key("upstreams"))
    });
    let needs_upgrade = cfg_ver < CURRENT_CONFIG_SCHEMA_VERSION
        || global_ver < CURRENT_GLOBAL_SCHEMA_VERSION
        || any_legacy_project;
    if !needs_upgrade {
        return Ok(false);
    }

    let mut proj_pairs: Vec<(String, Value)> = project_files
        .iter()
        .map(|(pid, _, raw, _, _)| (pid.clone(), raw.clone()))
        .collect();
    let merge = merge_legacy_project_upstreams_in_json(
        Some(&mut cfg_raw),
        &mut global_raw,
        &mut proj_pairs,
    );

    if cfg_ver < CURRENT_CONFIG_SCHEMA_VERSION {
        run_value_migrations(
            &mut cfg_raw,
            cfg_ver,
            CURRENT_CONFIG_SCHEMA_VERSION,
            CONFIG_MIGRATIONS,
        );
    }
    if global_ver < CURRENT_GLOBAL_SCHEMA_VERSION {
        run_value_migrations(
            &mut global_raw,
            global_ver,
            CURRENT_GLOBAL_SCHEMA_VERSION,
            GLOBAL_MIGRATIONS,
        );
    }
    for ((_, proj_val), (_, _, _, _, ver)) in proj_pairs.iter_mut().zip(project_files.iter()) {
        if *ver < CURRENT_PROJECT_SCHEMA_VERSION {
            run_value_migrations(
                proj_val,
                *ver,
                CURRENT_PROJECT_SCHEMA_VERSION,
                PROJECT_MIGRATIONS,
            );
        }
    }

    // Validate all migrated documents before persisting any file.
    let cfg: AppConfig = serde_json::from_value(cfg_raw).map_err(|e| {
        ZevanError::Validation(format!("migrated config.json failed validation: {e}"))
    })?;
    cfg.validate()?;

    let global: GlobalManifest = serde_json::from_value(global_raw).map_err(|e| {
        ZevanError::Validation(format!("migrated global.json failed validation: {e}"))
    })?;
    for (name, def) in &global.upstreams {
        def.validate(name)?;
    }

    let mut validated_projects: Vec<(String, std::path::PathBuf, String, ProjectManifest, bool)> =
        Vec::with_capacity(project_files.len());
    for ((pid, proj_val), (_, path, _, rev, ver)) in proj_pairs.into_iter().zip(project_files) {
        let manifest: ProjectManifest = serde_json::from_value(proj_val).map_err(|e| {
            ZevanError::Validation(format!("migrated projects/{pid}.json failed: {e}"))
        })?;
        validate_project_manifest(&pid, &manifest)?;
        let dirty = ver < CURRENT_PROJECT_SCHEMA_VERSION || merge.touched_projects.contains(&pid);
        validated_projects.push((pid, path, rev, manifest, dirty));
    }

    // Persist global.json and config.json before stripping legacy upstreams from projects/*.json.
    if global_ver < CURRENT_GLOBAL_SCHEMA_VERSION || merge.global_dirty {
        save_versioned_json(
            &paths.global_file,
            &paths.backups_dir,
            "global",
            Some(&global_rev),
            &global,
        )?;
    }
    if cfg_ver < CURRENT_CONFIG_SCHEMA_VERSION || merge.config_dirty {
        save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&cfg_rev),
            &cfg,
        )?;
    }
    for (pid, path, rev, manifest, dirty) in &validated_projects {
        if *dirty {
            save_versioned_json(
                path,
                &paths.backups_dir,
                &format!("projects_{pid}"),
                Some(rev),
                manifest,
            )?;
        }
    }

    let migrated_catalog_rows =
        migrate_v1_catalogs_on_disk(paths, &global, &validated_projects, &merge.migrated_entries);

    tracing::info!(
        migrated_project_upstreams = merge.migrated_count,
        renamed_collisions = merge.renamed.len(),
        migrated_catalog_rows,
        "completed lossless v1 -> v2 single-track configuration migration"
    );
    Ok(true)
}

fn should_upgrade_nested_schema_version(obj: &Map<String, Value>, target: u32) -> bool {
    match obj.get("schemaVersion") {
        None | Some(Value::Null) => true,
        Some(v) => v.as_u64().is_some_and(|ver| ver <= u64::from(target)),
    }
}

/// Migrates a v1 backup bundle JSON into the single-track v2 format.
pub(crate) fn migrate_backup_v1_to_v2(raw: &mut Value) {
    let Some(root) = raw.as_object_mut() else {
        return;
    };
    let mut global_val = root
        .remove("global")
        .unwrap_or_else(|| json!({ "schemaVersion": 2, "upstreams": {} }));
    let mut proj_pairs: Vec<(String, Value)> = root
        .get("projects")
        .and_then(Value::as_object)
        .map(|map| map.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();
    proj_pairs.sort_by(|(a, _), (b, _)| a.cmp(b));

    merge_legacy_project_upstreams_in_json(None, &mut global_val, &mut proj_pairs);

    if let Some(g_obj) = global_val.as_object_mut()
        && should_upgrade_nested_schema_version(g_obj, CURRENT_GLOBAL_SCHEMA_VERSION)
    {
        g_obj.insert(
            "schemaVersion".to_string(),
            json!(CURRENT_GLOBAL_SCHEMA_VERSION),
        );
    }
    let mut next_projects = Map::new();
    for (pid, mut pval) in proj_pairs {
        if let Some(p_obj) = pval.as_object_mut()
            && should_upgrade_nested_schema_version(p_obj, CURRENT_PROJECT_SCHEMA_VERSION)
        {
            p_obj.insert(
                "schemaVersion".to_string(),
                json!(CURRENT_PROJECT_SCHEMA_VERSION),
            );
        }
        next_projects.insert(pid, pval);
    }
    root.insert("global".to_string(), global_val);
    root.insert("projects".to_string(), Value::Object(next_projects));
}

/// Filters unknown project IDs from an imported `ProjectScope`, transitioning empty `Selected` to `Unassigned`.
pub(crate) fn sanitize_imported_project_scope(
    name: &str,
    scope: &super::manifest::ProjectScope,
    known_projects: &HashMap<String, String>,
) -> (super::manifest::ProjectScope, Option<String>) {
    use super::manifest::{ProjectScope, ProjectScopeMode};
    match scope.mode {
        ProjectScopeMode::All => (ProjectScope::all(), None),
        ProjectScopeMode::Unassigned => (ProjectScope::unassigned(), None),
        ProjectScopeMode::Selected => {
            let mut kept = Vec::new();
            let mut dropped = Vec::new();
            for raw_pid in &scope.projects {
                let trimmed = raw_pid.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Some(canonical) = known_projects.get(&trimmed.to_ascii_lowercase()) {
                    if !kept.iter().any(|existing| existing == canonical) {
                        kept.push(canonical.clone());
                    }
                } else {
                    dropped.push(trimmed.to_string());
                }
            }
            if kept.is_empty() {
                let warn = format!(
                    "Service `{name}` referenced unknown project(s) [{}]; transitioned to unassigned scope",
                    dropped.join(", ")
                );
                (ProjectScope::unassigned(), Some(warn))
            } else if !dropped.is_empty() {
                let warn = format!(
                    "Service `{name}` dropped unknown project reference(s) [{}]",
                    dropped.join(", ")
                );
                (
                    ProjectScope {
                        mode: ProjectScopeMode::Selected,
                        projects: kept,
                    },
                    Some(warn),
                )
            } else {
                (
                    ProjectScope {
                        mode: ProjectScopeMode::Selected,
                        projects: kept,
                    },
                    None,
                )
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{ConfigSnapshot, DataPaths, ProjectScope, ProjectScopeMode, validate_slug};
    use std::fs;

    #[test]
    fn v1_to_v2_lossless_migration_merges_project_upstreams_resolves_collisions_and_rewrites_refs()
    {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();

        let mut v1_config =
            serde_json::to_value(crate::config::AppConfig::generate_default()).unwrap();
        let cfg_obj = v1_config.as_object_mut().unwrap();
        cfg_obj.insert("schemaVersion".into(), json!(1));
        cfg_obj.remove("onDemandToolDiscovery");
        cfg_obj.remove("onDemandToolThreshold");
        cfg_obj.insert(
            "toolOverrides".into(),
            json!([
                {
                    "serviceId": "alpha/shared-db",
                    "originalToolName": "query",
                    "scopeType": "default",
                    "description": "alpha db override"
                },
                {
                    "serviceId": "alpha/alpha-only",
                    "originalToolName": "ping",
                    "scopeType": "default",
                    "description": "alpha only override"
                },
                {
                    "serviceId": "global/shared-db",
                    "originalToolName": "query",
                    "scopeType": "default",
                    "description": "global db override"
                }
            ]),
        );
        let v1_global = json!({
            "schemaVersion": 1,
            "upstreams": {
                "shared-db": {
                    "transport": "http",
                    "url": "http://127.0.0.1:19001/mcp",
                    "enabled": true
                }
            }
        });
        let v1_alpha = json!({
            "schemaVersion": 1,
            "name": "Alpha",
            "root": "D:/Work/alpha",
            "disabledTools": ["shared-db::drop_all", "shared-db__drop_all", "alpha-only::noop"],
            "upstreams": {
                "shared-db": {
                    "transport": "http",
                    "url": "http://127.0.0.1:19002/mcp",
                    "enabled": true
                },
                "alpha-only": {
                    "transport": "http",
                    "url": "http://127.0.0.1:19003/mcp",
                    "enabled": true
                }
            }
        });
        let v1_long_proj = json!({
            "schemaVersion": 1,
            "name": "Enterprise",
            "root": "D:/Work/enterprise",
            "disabledTools": ["shared-db::wipe"],
            "upstreams": {
                "shared-db": {
                    "transport": "http",
                    "url": "http://127.0.0.1:19004/mcp",
                    "enabled": true
                }
            }
        });

        fs::write(
            &paths.config_file,
            serde_json::to_vec_pretty(&v1_config).unwrap(),
        )
        .unwrap();
        fs::write(
            &paths.global_file,
            serde_json::to_vec_pretty(&v1_global).unwrap(),
        )
        .unwrap();
        fs::write(
            paths.project_file("alpha"),
            serde_json::to_vec_pretty(&v1_alpha).unwrap(),
        )
        .unwrap();
        fs::write(
            paths.project_file("enterprise_platform_2026"),
            serde_json::to_vec_pretty(&v1_long_proj).unwrap(),
        )
        .unwrap();

        let snap = ConfigSnapshot::load_or_init(&paths).unwrap();
        assert_eq!(
            snap.config.data.schema_version,
            crate::config::CURRENT_CONFIG_SCHEMA_VERSION
        );
        assert!(!snap.config.data.on_demand_tool_discovery);
        assert_eq!(snap.config.data.on_demand_tool_threshold, 8);
        assert_eq!(snap.global.data.schema_version, 2);
        assert_eq!(snap.global.data.upstreams.len(), 4);

        // Pre-existing global upstream keeps `All` scope.
        assert_eq!(
            snap.global.data.upstreams["shared-db"].project_scope,
            ProjectScope::all()
        );
        // Colliding alpha upstream gets `-alpha` suffix and `Selected(["alpha"])`.
        assert_eq!(
            snap.global.data.upstreams["shared-db-alpha"].project_scope,
            ProjectScope::selected(["alpha"])
        );
        // Non-colliding alpha upstream keeps its name under `Selected(["alpha"])`.
        assert_eq!(
            snap.global.data.upstreams["alpha-only"].project_scope,
            ProjectScope::selected(["alpha"])
        );

        // Long project ID collision still fits the 16-char slug constraint.
        let long_migrated_name = snap
            .global
            .data
            .upstreams
            .iter()
            .find(|(_, d)| d.project_scope.contains_project("enterprise_platform_2026"))
            .map(|(k, _)| k.clone())
            .expect("migrated long-project upstream present");
        assert!(validate_slug(&long_migrated_name, 16, "upstream name").is_ok());

        // Project manifests on disk are v2, omit legacy `upstreams`, and rewrite `disabledTools`.
        let alpha_disk: Value =
            serde_json::from_str(&fs::read_to_string(paths.project_file("alpha")).unwrap())
                .unwrap();
        assert_eq!(alpha_disk["schemaVersion"], 2);
        assert!(alpha_disk.get("upstreams").is_none());
        assert_eq!(
            snap.projects["alpha"].data.disabled_tools,
            vec![
                "shared-db-alpha::drop_all",
                "shared-db-alpha__drop_all",
                "alpha-only::noop"
            ]
        );
        assert_eq!(
            snap.projects["enterprise_platform_2026"]
                .data
                .disabled_tools,
            vec![format!("{long_migrated_name}::wipe")]
        );

        // Config toolOverrides keys were atomically rewritten to the migrated service keys.
        let override_ids: Vec<&str> = snap
            .config
            .data
            .tool_overrides
            .iter()
            .map(|r| r.service_id.as_str())
            .collect();
        assert!(override_ids.contains(&"shared-db-alpha"));
        assert!(override_ids.contains(&"alpha-only"));
        assert!(override_ids.contains(&"shared-db"));
    }

    #[test]
    fn v1_to_v2_read_only_gate_refuses_writes_when_any_file_has_newer_schema() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();

        let mut v1_cfg =
            serde_json::to_value(crate::config::AppConfig::generate_default()).unwrap();
        let cfg_obj = v1_cfg.as_object_mut().unwrap();
        cfg_obj.insert("schemaVersion".into(), json!(1));
        cfg_obj.remove("onDemandToolDiscovery");
        cfg_obj.remove("onDemandToolThreshold");
        let v1_global = json!({ "schemaVersion": 1, "upstreams": {} });
        let v1_alpha = json!({
            "schemaVersion": 1,
            "name": "Alpha",
            "root": "D:/Work/alpha",
            "upstreams": {
                "legacy-svc": { "transport": "http", "url": "http://127.0.0.1:19010/mcp" }
            }
        });
        let v99_future = json!({
            "schemaVersion": 99,
            "name": "Future",
            "root": "D:/Work/future"
        });

        fs::write(
            &paths.config_file,
            serde_json::to_vec_pretty(&v1_cfg).unwrap(),
        )
        .unwrap();
        fs::write(
            &paths.global_file,
            serde_json::to_vec_pretty(&v1_global).unwrap(),
        )
        .unwrap();
        fs::write(
            paths.project_file("alpha"),
            serde_json::to_vec_pretty(&v1_alpha).unwrap(),
        )
        .unwrap();
        fs::write(
            paths.project_file("future"),
            serde_json::to_vec_pretty(&v99_future).unwrap(),
        )
        .unwrap();

        let snap = ConfigSnapshot::load_or_init(&paths).unwrap();
        assert!(!snap.newer_schema_notices().is_empty());
        assert!(snap.ensure_writable().is_err());

        // No files on disk may be mutated when a newer schema version is detected.
        let disk_global: Value =
            serde_json::from_str(&fs::read_to_string(&paths.global_file).unwrap()).unwrap();
        assert_eq!(disk_global["schemaVersion"], 1);
        let disk_alpha: Value =
            serde_json::from_str(&fs::read_to_string(paths.project_file("alpha")).unwrap())
                .unwrap();
        assert_eq!(disk_alpha["schemaVersion"], 1);
        assert!(disk_alpha["upstreams"].get("legacy-svc").is_some());
    }

    #[test]
    fn sanitize_imported_project_scope_transitions_empty_selected_to_unassigned_never_all() {
        let known = HashMap::from([("alpha".to_string(), "Alpha".to_string())]);

        let (partial, warn1) = sanitize_imported_project_scope(
            "svc",
            &ProjectScope::selected(["alpha", "missing"]),
            &known,
        );
        assert_eq!(partial.mode, ProjectScopeMode::Selected);
        assert_eq!(partial.projects, vec!["Alpha"]);
        assert!(warn1.is_some());

        let (orphaned, warn2) = sanitize_imported_project_scope(
            "svc",
            &ProjectScope::selected(["ghost-a", "ghost-b"]),
            &known,
        );
        assert_eq!(orphaned, ProjectScope::unassigned());
        assert!(warn2.is_some());

        let (all_scope, warn3) =
            sanitize_imported_project_scope("svc", &ProjectScope::all(), &known);
        assert_eq!(all_scope, ProjectScope::all());
        assert!(warn3.is_none());
    }

    fn write_sample_v1_data_dir(paths: &DataPaths) {
        fs::create_dir_all(&paths.projects_dir).unwrap();
        let mut v1_cfg = serde_json::to_value(AppConfig::generate_default()).unwrap();
        let cfg_obj = v1_cfg.as_object_mut().unwrap();
        cfg_obj.insert("schemaVersion".into(), json!(1));
        cfg_obj.remove("onDemandToolDiscovery");
        cfg_obj.remove("onDemandToolThreshold");
        cfg_obj.insert(
            "toolOverrides".into(),
            json!([
                {
                    "serviceId": "alpha/shared",
                    "originalToolName": "ping",
                    "scopeType": "default",
                    "scopeId": "",
                    "alias": "alpha_ping"
                },
                {
                    "serviceId": "global/null-scope",
                    "originalToolName": "info",
                    "scopeType": "default",
                    "scopeId": "",
                    "alias": "info_alias"
                }
            ]),
        );
        let v1_global = json!({
            "schemaVersion": 1,
            "upstreams": {
                "shared": { "transport": "http", "url": "http://127.0.0.1:19401/mcp" },
                "null-scope": {
                    "transport": "http",
                    "url": "http://127.0.0.1:19402/mcp",
                    "projectScope": null
                }
            }
        });
        let v1_alpha = json!({
            "schemaVersion": 1,
            "name": "Alpha",
            "root": "D:/Work/alpha",
            "disabledTools": ["shared::ping"],
            "upstreams": {
                "shared": { "transport": "http", "url": "http://127.0.0.1:19403/mcp" },
                "local-only": { "transport": "http", "url": "http://127.0.0.1:19404/mcp" }
            }
        });
        let v1_beta = json!({
            "schemaVersion": 1,
            "name": "Beta",
            "root": "D:/Work/beta",
            "upstreams": {
                "shared": { "transport": "http", "url": "http://127.0.0.1:19405/mcp" }
            }
        });
        fs::write(
            &paths.config_file,
            serde_json::to_vec_pretty(&v1_cfg).unwrap(),
        )
        .unwrap();
        fs::write(
            &paths.global_file,
            serde_json::to_vec_pretty(&v1_global).unwrap(),
        )
        .unwrap();
        fs::write(
            paths.project_file("alpha"),
            serde_json::to_vec_pretty(&v1_alpha).unwrap(),
        )
        .unwrap();
        fs::write(
            paths.project_file("beta"),
            serde_json::to_vec_pretty(&v1_beta).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn v1_to_v2_disk_migration_is_idempotent_across_both_crash_windows() {
        // Baseline clean migration in dir_clean.
        let dir_clean = tempfile::tempdir().unwrap();
        let paths_clean = DataPaths::from_root(dir_clean.path().to_path_buf());
        write_sample_v1_data_dir(&paths_clean);
        let snap_clean = ConfigSnapshot::load_or_init(&paths_clean).unwrap();
        assert_eq!(snap_clean.global.data.upstreams.len(), 5);
        assert_eq!(
            snap_clean.global.data.upstreams["null-scope"].project_scope,
            ProjectScope::all()
        );

        // Crash window 1: global.json persisted, config.json and projects/*.json still v1.
        let dir_w1 = tempfile::tempdir().unwrap();
        let paths_w1 = DataPaths::from_root(dir_w1.path().to_path_buf());
        write_sample_v1_data_dir(&paths_w1);
        fs::copy(&paths_clean.global_file, &paths_w1.global_file).unwrap();
        let snap_w1 = ConfigSnapshot::load_or_init(&paths_w1).unwrap();

        let keys_clean: Vec<&String> = snap_clean.global.data.upstreams.keys().collect();
        let keys_w1: Vec<&String> = snap_w1.global.data.upstreams.keys().collect();
        assert_eq!(
            keys_w1, keys_clean,
            "crash window 1 must not allocate duplicates"
        );
        assert_eq!(
            snap_w1.projects["alpha"].data.disabled_tools,
            vec!["shared-alpha::ping"]
        );
        assert!(
            snap_w1
                .config
                .data
                .tool_overrides
                .iter()
                .any(|r| r.service_id == "shared-alpha" && r.original_tool_name == "ping")
        );
        assert!(
            snap_w1
                .config
                .data
                .tool_overrides
                .iter()
                .any(|r| r.service_id == "null-scope" && r.original_tool_name == "info")
        );

        // Crash window 2: global.json + config.json persisted (and alpha migrated), beta still v1.
        let dir_w2 = tempfile::tempdir().unwrap();
        let paths_w2 = DataPaths::from_root(dir_w2.path().to_path_buf());
        write_sample_v1_data_dir(&paths_w2);
        fs::copy(&paths_clean.global_file, &paths_w2.global_file).unwrap();
        fs::copy(&paths_clean.config_file, &paths_w2.config_file).unwrap();
        fs::copy(
            paths_clean.project_file("alpha"),
            paths_w2.project_file("alpha"),
        )
        .unwrap();
        let snap_w2 = ConfigSnapshot::load_or_init(&paths_w2).unwrap();

        let keys_w2: Vec<&String> = snap_w2.global.data.upstreams.keys().collect();
        assert_eq!(
            keys_w2, keys_clean,
            "crash window 2 must not allocate duplicates"
        );
        assert_eq!(
            snap_w2.config.data.tool_overrides,
            snap_clean.config.data.tool_overrides
        );
        let beta_disk: Value =
            serde_json::from_str(&fs::read_to_string(paths_w2.project_file("beta")).unwrap())
                .unwrap();
        assert_eq!(beta_disk["schemaVersion"], 2);
        assert!(beta_disk.get("upstreams").is_none());
    }

    #[test]
    fn migrate_backup_v1_to_v2_preserves_newer_nested_schema_versions_and_handles_null_scope() {
        let mut raw = json!({
            "schemaVersion": 1,
            "global": {
                "schemaVersion": 99,
                "upstreams": {
                    "svc-a": {
                        "transport": "http",
                        "url": "http://127.0.0.1:19410/mcp",
                        "projectScope": null
                    }
                }
            },
            "projects": {
                "alpha": {
                    "schemaVersion": 99,
                    "name": "Alpha",
                    "root": "D:/Work/alpha"
                }
            }
        });
        migrate_backup_v1_to_v2(&mut raw);
        assert_eq!(raw["global"]["schemaVersion"], 99);
        assert_eq!(raw["projects"]["alpha"]["schemaVersion"], 99);
        assert_eq!(
            raw["global"]["upstreams"]["svc-a"]["projectScope"]["mode"],
            "all"
        );
    }

    #[test]
    fn migrate_config_v2_to_v3_table_covers_fresh_v2_v1_and_newer_schema_guard() {
        // Case 1: Fresh default config starts at v4 with discovery OFF, threshold 8, and default skills config.
        let fresh = AppConfig::generate_default();
        assert_eq!(fresh.schema_version, CURRENT_CONFIG_SCHEMA_VERSION);
        assert!(!fresh.on_demand_tool_discovery);
        assert_eq!(fresh.on_demand_tool_threshold, 8);
        assert_eq!(
            fresh.skills.default_install_mode,
            crate::config::SkillInstallMode::Link
        );
        assert!(fresh.skills.git_exclude);
        assert_eq!(fresh.skills.store_dir, None);

        struct Case {
            label: &'static str,
            schema_version: u32,
            raw_on_demand: Option<bool>,
            raw_threshold: Option<usize>,
            expect_on_demand: bool,
        }
        let cases = [
            Case {
                label: "v2 with onDemand=true preserves true and resets threshold to 8",
                schema_version: 2,
                raw_on_demand: Some(true),
                raw_threshold: Some(25),
                expect_on_demand: true,
            },
            Case {
                label: "v2 with onDemand=false stays false and resets threshold to 8",
                schema_version: 2,
                raw_on_demand: Some(false),
                raw_threshold: Some(25),
                expect_on_demand: false,
            },
            Case {
                label: "v1 without onDemand field migrates v1->v2->v3->v4 and defaults to false",
                schema_version: 1,
                raw_on_demand: None,
                raw_threshold: None,
                expect_on_demand: false,
            },
        ];

        for c in cases {
            let dir = tempfile::tempdir().unwrap();
            let paths = DataPaths::from_root(dir.path().to_path_buf());
            paths.ensure_dirs().unwrap();

            let mut raw_cfg = serde_json::to_value(AppConfig::generate_default()).unwrap();
            let obj = raw_cfg.as_object_mut().unwrap();
            obj.insert("schemaVersion".into(), json!(c.schema_version));
            obj.remove("skills");
            match c.raw_on_demand {
                Some(flag) => {
                    obj.insert("onDemandToolDiscovery".into(), json!(flag));
                }
                None => {
                    obj.remove("onDemandToolDiscovery");
                }
            }
            match c.raw_threshold {
                Some(thr) => {
                    obj.insert("onDemandToolThreshold".into(), json!(thr));
                }
                None => {
                    obj.remove("onDemandToolThreshold");
                }
            }
            fs::write(
                &paths.config_file,
                serde_json::to_vec_pretty(&raw_cfg).unwrap(),
            )
            .unwrap();
            fs::write(
                &paths.global_file,
                serde_json::to_vec_pretty(&json!({
                    "schemaVersion": c.schema_version.min(2),
                    "upstreams": {}
                }))
                .unwrap(),
            )
            .unwrap();

            let snap = ConfigSnapshot::load_or_init(&paths).unwrap();
            assert_eq!(
                snap.config.data.schema_version, CURRENT_CONFIG_SCHEMA_VERSION,
                "case `{}`",
                c.label
            );
            assert_eq!(
                snap.config.data.on_demand_tool_discovery, c.expect_on_demand,
                "case `{}`",
                c.label
            );
            assert_eq!(
                snap.config.data.on_demand_tool_threshold, 8,
                "case `{}`",
                c.label
            );
            assert!(snap.config.data.skills.git_exclude);

            let disk_cfg: Value =
                serde_json::from_str(&fs::read_to_string(&paths.config_file).unwrap()).unwrap();
            assert_eq!(
                disk_cfg["schemaVersion"], CURRENT_CONFIG_SCHEMA_VERSION,
                "case `{}`",
                c.label
            );
            assert_eq!(
                disk_cfg["onDemandToolDiscovery"], c.expect_on_demand,
                "case `{}`",
                c.label
            );
            assert_eq!(disk_cfg["onDemandToolThreshold"], 8, "case `{}`", c.label);
        }

        // Newer schemaVersion must remain untouched on disk and trigger read-only guard.
        let newer_ver = CURRENT_CONFIG_SCHEMA_VERSION + 1;
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();
        let mut newer_cfg = serde_json::to_value(AppConfig::generate_default()).unwrap();
        newer_cfg["schemaVersion"] = json!(newer_ver);
        newer_cfg["onDemandToolThreshold"] = json!(15);
        let newer_bytes = serde_json::to_vec_pretty(&newer_cfg).unwrap();
        fs::write(&paths.config_file, &newer_bytes).unwrap();
        fs::write(
            &paths.global_file,
            br#"{"schemaVersion":2,"upstreams":{"github":{"transport":"http","url":"http://127.0.0.1:9999/mcp"}}}"#,
        )
        .unwrap();

        let newer_snap = ConfigSnapshot::load_or_init(&paths).unwrap();
        assert_eq!(newer_snap.config.data.schema_version, newer_ver);
        assert_eq!(newer_snap.config.data.on_demand_tool_threshold, 15);
        assert!(matches!(
            newer_snap.ensure_writable(),
            Err(ZevanError::ConfigNewerVersion(_))
        ));
        assert_eq!(fs::read(&paths.config_file).unwrap(), newer_bytes);
    }

    #[test]
    fn migrate_config_v3_to_v4_adds_skills_defaults_and_preserves_gateway_fields() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();

        let v3_cfg = json!({
            "schemaVersion": 3,
            "listen": "127.0.0.1:18999",
            "adminToken": "zv_adm_v3_preserve_token_001",
            "entryTokens": [{
                "name": "codex",
                "token": "zv_ent_v3_preserve_token_002",
                "clientKind": "codex"
            }],
            "recordCallPayloads": false,
            "closeToTray": false,
            "autoCheckUpdates": false,
            "freezeSessionTools": true,
            "onDemandToolDiscovery": true,
            "onDemandToolThreshold": 12,
            "language": "zh-CN",
            "pinnedTools": ["github__search_code"]
        });
        fs::write(
            &paths.config_file,
            serde_json::to_vec_pretty(&v3_cfg).unwrap(),
        )
        .unwrap();
        fs::write(
            &paths.global_file,
            br#"{"schemaVersion":2,"upstreams":{"github":{"transport":"http","url":"http://127.0.0.1:9999/mcp"}}}"#,
        )
        .unwrap();

        let snap = ConfigSnapshot::load_or_init(&paths).unwrap();
        assert_eq!(
            snap.config.data.schema_version,
            CURRENT_CONFIG_SCHEMA_VERSION
        );
        assert_eq!(snap.config.data.listen, "127.0.0.1:18999");
        assert_eq!(snap.config.data.entry_tokens.len(), 1);
        assert!(!snap.config.data.record_call_payloads);
        assert!(!snap.config.data.close_to_tray);
        assert!(snap.config.data.freeze_session_tools);
        assert!(snap.config.data.on_demand_tool_discovery);
        assert_eq!(snap.config.data.on_demand_tool_threshold, 12);
        assert_eq!(snap.config.data.pinned_tools, vec!["github__search_code"]);
        assert_eq!(
            snap.config.data.skills.default_install_mode,
            crate::config::SkillInstallMode::Link
        );
        assert!(snap.config.data.skills.git_exclude);
        assert_eq!(snap.config.data.skills.store_dir, None);
    }
}
