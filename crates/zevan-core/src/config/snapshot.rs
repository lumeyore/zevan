//! Configuration snapshot loading, derived index caching, and identifier validation.

use std::{borrow::Cow, collections::HashMap, fmt::Write, fs, sync::OnceLock};

use indexmap::IndexMap;

use super::{
    AppConfig, CONFIG_MIGRATIONS, CURRENT_CONFIG_SCHEMA_VERSION, CURRENT_GLOBAL_SCHEMA_VERSION,
    CURRENT_PROJECT_SCHEMA_VERSION, DataPaths, GLOBAL_MIGRATIONS, GlobalManifest,
    PROJECT_MIGRATIONS, ProjectManifest, ProjectScopeMode, UpstreamDef, atomic_write,
    catalog_scope_key, clients::normalize_token_color, merge_legacy_project_upstreams_in_json,
    migrate_data_dir_v1_to_v2_on_disk, sha256_hex,
};
use crate::{
    config_io::apply_schema_migrations,
    error::{ZevanError, ZevanResult},
};

/// In-memory configuration document paired with its revision hash.
#[derive(Debug, Clone)]
pub struct VersionedDoc<T> {
    pub data: T,
    pub revision: String,
}

type FingerprintTable = HashMap<String, HashMap<String, (String, String)>>;
type ToolOverrideTable = HashMap<String, HashMap<String, Vec<usize>>>;

/// Read-only derived index computed from a configuration snapshot.
#[derive(Debug)]
struct ConfigDerivedIndex {
    fingerprints: FingerprintTable,
    tool_overrides: ToolOverrideTable,
    view_state_fp: String,
}

/// Cloneable lazy cache slot for derived snapshot indexes.
#[derive(Default)]
pub(crate) struct ConfigSnapshotCache(OnceLock<ConfigDerivedIndex>);

impl std::fmt::Debug for ConfigSnapshotCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ConfigSnapshotCache")
    }
}

impl Clone for ConfigSnapshotCache {
    fn clone(&self) -> Self {
        Self::default()
    }
}

#[derive(Debug, Clone)]
pub struct ConfigSnapshot {
    pub config: VersionedDoc<AppConfig>,
    pub global: VersionedDoc<GlobalManifest>,
    pub projects: IndexMap<String, VersionedDoc<ProjectManifest>>,
    /// Syntax or validation errors collected during the most recent hot reload.
    pub reload_errors: Vec<String>,
    pub(crate) derived_cache: ConfigSnapshotCache,
}

impl ConfigSnapshot {
    pub fn load_or_init(paths: &DataPaths) -> ZevanResult<Self> {
        paths.ensure_dirs()?;

        if !paths.config_file.exists() {
            let default_cfg = AppConfig::generate_default();
            let text = serde_json::to_string_pretty(&default_cfg)?;
            atomic_write(&paths.config_file, text.as_bytes())?;
        }

        if !paths.global_file.exists() {
            let default_global = GlobalManifest::default();
            let text = serde_json::to_string_pretty(&default_global)?;
            atomic_write(&paths.global_file, text.as_bytes())?;
        }

        migrate_data_dir_v1_to_v2_on_disk(paths)?;
        Self::load_strict(paths)
    }

    pub fn load_strict(paths: &DataPaths) -> ZevanResult<Self> {
        let (mut cfg_raw, cfg_rev) = read_json_value_with_rev(&paths.config_file)?;
        let (mut global_raw, global_rev) = read_json_value_with_rev(&paths.global_file)?;

        let mut raw_projects: Vec<(String, std::path::PathBuf, serde_json::Value, String)> =
            Vec::new();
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
            let (raw, rev) = read_json_value_with_rev(&path)?;
            raw_projects.push((stem.to_string(), path, raw, rev));
        }

        // Losslessly fold any legacy v1 project upstreams in memory without writing to disk.
        let any_legacy_project_upstreams = raw_projects.iter().any(|(_, _, raw, _)| {
            raw.as_object()
                .is_some_and(|obj| obj.contains_key("upstreams"))
        });
        if any_legacy_project_upstreams {
            let mut pairs: Vec<(String, serde_json::Value)> = raw_projects
                .iter()
                .map(|(pid, _, raw, _)| (pid.clone(), raw.clone()))
                .collect();
            merge_legacy_project_upstreams_in_json(Some(&mut cfg_raw), &mut global_raw, &mut pairs);
            for ((_, updated_val), (_, _, slot, _)) in
                pairs.into_iter().zip(raw_projects.iter_mut())
            {
                *slot = updated_val;
            }
        }

        apply_schema_migrations(
            &mut cfg_raw,
            &paths.config_file,
            CURRENT_CONFIG_SCHEMA_VERSION,
            CONFIG_MIGRATIONS,
        )?;
        let cfg: AppConfig = serde_json::from_value(cfg_raw).map_err(|e| {
            ZevanError::Validation(format!(
                "failed to parse config file ({}): {e}",
                paths.config_file.display()
            ))
        })?;
        cfg.validate()?;

        apply_schema_migrations(
            &mut global_raw,
            &paths.global_file,
            CURRENT_GLOBAL_SCHEMA_VERSION,
            GLOBAL_MIGRATIONS,
        )?;
        let global: GlobalManifest = serde_json::from_value(global_raw).map_err(|e| {
            ZevanError::Validation(format!(
                "failed to parse config file ({}): {e}",
                paths.global_file.display()
            ))
        })?;
        for (name, def) in &global.upstreams {
            def.validate(name)?;
        }

        let mut projects = IndexMap::new();
        for (pid, path, mut raw, rev) in raw_projects {
            apply_schema_migrations(
                &mut raw,
                &path,
                CURRENT_PROJECT_SCHEMA_VERSION,
                PROJECT_MIGRATIONS,
            )?;
            let manifest: ProjectManifest = serde_json::from_value(raw).map_err(|e| {
                ZevanError::Validation(format!(
                    "failed to parse config file ({}): {e}",
                    path.display()
                ))
            })?;
            validate_project_manifest(&pid, &manifest)?;
            projects.insert(
                pid,
                VersionedDoc {
                    data: manifest,
                    revision: rev,
                },
            );
        }

        Ok(Self {
            config: VersionedDoc {
                data: cfg,
                revision: cfg_rev,
            },
            global: VersionedDoc {
                data: global,
                revision: global_rev,
            },
            projects,
            reload_errors: Vec::new(),
            derived_cache: ConfigSnapshotCache::default(),
        })
    }

    /// Lazily builds derived upstream fingerprints and tool override indexes.
    fn derived_index(&self) -> &ConfigDerivedIndex {
        self.derived_cache.0.get_or_init(|| {
            let mut fingerprints = HashMap::with_capacity(self.projects.len() + 1);
            let global_fps: HashMap<String, (String, String)> = self
                .global
                .data
                .upstreams
                .iter()
                .map(|(n, d)| {
                    (
                        n.clone(),
                        (d.catalog_fingerprint(None), d.runtime_fingerprint(None)),
                    )
                })
                .collect();
            fingerprints.insert("global".to_string(), global_fps);

            for (pid, pdoc) in &self.projects {
                let root = Some(pdoc.data.root.as_str());
                let proj_fps: HashMap<String, (String, String)> = self
                    .global
                    .data
                    .upstreams
                    .iter()
                    .filter(|(_, d)| d.project_scope.contains_project(pid) || d.uses_project_vars())
                    .map(|(n, d)| {
                        (
                            n.clone(),
                            (d.catalog_fingerprint(root), d.runtime_fingerprint(root)),
                        )
                    })
                    .collect();
                fingerprints.insert(pid.clone(), proj_fps);
            }

            let mut tool_overrides: ToolOverrideTable = HashMap::new();
            for (idx, rec) in self.config.data.tool_overrides.iter().enumerate() {
                let trimmed = rec.service_id.trim();
                let upstream = trimmed.strip_prefix("global/").unwrap_or(trimmed);
                tool_overrides
                    .entry(upstream.to_string())
                    .or_default()
                    .entry(rec.original_tool_name.clone())
                    .or_default()
                    .push(idx);
            }
            let view_state_fp = self.compute_view_state_fp(&fingerprints);
            ConfigDerivedIndex {
                fingerprints,
                tool_overrides,
                view_state_fp,
            }
        })
    }

    /// Computes a deterministic fingerprint over all config, upstream, and project fields affecting `SessionView`.
    fn compute_view_state_fp(&self, fingerprints: &FingerprintTable) -> String {
        let mut buf = String::with_capacity(512);
        let cfg = &self.config.data;
        let _ = writeln!(
            buf,
            "cfg:{}:{}:{}:{}",
            cfg.freeze_session_tools,
            cfg.on_demand_tool_discovery,
            cfg.on_demand_tool_threshold,
            cfg.tool_name_budget
        );
        for pin in &cfg.pinned_tools {
            let _ = writeln!(buf, "pin:{pin:?}");
        }
        for ov in &cfg.tool_overrides {
            let _ = writeln!(
                buf,
                "ov:{:?}:{:?}:{:?}:{:?}:{:?}:{:?}",
                ov.service_id,
                ov.original_tool_name,
                ov.scope_type,
                ov.scope_id,
                ov.alias_suffix,
                ov.description
            );
        }
        for (agent_id, mapping) in &cfg.agents {
            let _ = writeln!(buf, "ag:{agent_id:?}:{:?}", mapping.client_names);
        }
        for tok in &cfg.entry_tokens {
            let _ = writeln!(
                buf,
                "tok:{:?}:{:?}:{:?}",
                tok.name, tok.agent, tok.client_kind
            );
        }
        for (name, def) in &self.global.data.upstreams {
            let cat_fp = fingerprints
                .get("global")
                .and_then(|m| m.get(name))
                .map_or("", |(c, _)| c.as_str());
            let _ = writeln!(
                buf,
                "up:{name:?}:{}:{:?}:{:?}:{:?}:{:?}:{:?}:{:?}:{cat_fp:?}",
                def.enabled,
                def.title,
                def.description,
                def.project_scope.mode,
                def.project_scope.projects,
                def.agents.only,
                (&def.tools.allow, &def.tools.deny)
            );
        }
        for (pid, pdoc) in &self.projects {
            let _ = writeln!(
                buf,
                "proj:{pid:?}:{:?}:{:?}:{:?}:{:?}:{:?}",
                pdoc.data.name,
                pdoc.data.root,
                pdoc.data.description,
                pdoc.data.disabled_tools,
                pdoc.data.pinned_tools
            );
        }
        sha256_hex(buf.as_bytes())
    }

    /// Returns the cached view-state fingerprint for staleness checks across snapshots.
    pub(crate) fn view_state_fp(&self) -> &str {
        &self.derived_index().view_state_fp
    }

    fn cached_fingerprints(&self, scope: &str, name: &str) -> Option<&(String, String)> {
        self.derived_index()
            .fingerprints
            .get(scope)
            .and_then(|m| m.get(name))
    }

    /// Looks up the precomputed catalog fingerprint for an upstream.
    pub(crate) fn catalog_fingerprint_for<'a>(
        &'a self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        project_root: Option<&str>,
    ) -> Cow<'a, str> {
        self.cached_fingerprints(scope, name).map_or_else(
            || Cow::Owned(def.catalog_fingerprint(project_root)),
            |(c, _)| Cow::Borrowed(c.as_str()),
        )
    }

    /// Looks up the precomputed runtime fingerprint for an upstream.
    pub(crate) fn runtime_fingerprint_for<'a>(
        &'a self,
        scope: &str,
        name: &str,
        def: &UpstreamDef,
        project_root: Option<&str>,
    ) -> Cow<'a, str> {
        self.cached_fingerprints(scope, name).map_or_else(
            || Cow::Owned(def.runtime_fingerprint(project_root)),
            |(_, r)| Cow::Borrowed(r.as_str()),
        )
    }

    /// Looks up override record indices for a unified service and original tool name.
    pub(crate) fn tool_override_indices(
        &self,
        _scope: &str,
        upstream_name: &str,
        original_tool_name: &str,
    ) -> &[usize] {
        let index = &self.derived_index().tool_overrides;
        if index.is_empty() {
            return &[];
        }
        index
            .get(upstream_name)
            .and_then(|m| m.get(original_tool_name))
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    /// Looks up an upstream definition and optional project root by scope and name.
    pub(crate) fn find_upstream(
        &self,
        scope: &str,
        name: &str,
    ) -> Option<(&UpstreamDef, Option<&str>)> {
        let def = self.global.data.upstreams.get(name)?;
        if scope == "global" {
            Some((def, None))
        } else {
            self.projects
                .get(scope)
                .map(|pdoc| (def, Some(pdoc.data.root.as_str())))
        }
    }

    /// Returns candidate `(runtime_scope, project_root)` pairs for reading catalog/runtime state.
    pub(crate) fn effective_catalog_scopes<'a>(
        &'a self,
        runtime_scope: &'a str,
        def: &'a UpstreamDef,
        project_root: Option<&'a str>,
    ) -> Vec<(&'a str, Option<&'a str>)> {
        let mut scopes = vec![(runtime_scope, project_root)];
        if runtime_scope == "global" && def.is_project_expanded() {
            match def.project_scope.mode {
                ProjectScopeMode::Selected => {
                    for pid in &def.project_scope.projects {
                        if let Some(pdoc) = self.projects.get(pid) {
                            scopes.push((pid.as_str(), Some(pdoc.data.root.as_str())));
                        }
                    }
                }
                ProjectScopeMode::All => {
                    for (pid, pdoc) in &self.projects {
                        scopes.push((pid.as_str(), Some(pdoc.data.root.as_str())));
                    }
                }
                ProjectScopeMode::Unassigned => {}
            }
        }
        scopes
    }

    /// Computes `(catalog_scope_key, fingerprint)` lookup candidates for an upstream service.
    pub(crate) fn effective_catalog_lookup_keys(
        &self,
        runtime_scope: &str,
        name: &str,
        def: &UpstreamDef,
        project_root: Option<&str>,
    ) -> Vec<(String, String)> {
        self.effective_catalog_scopes(runtime_scope, def, project_root)
            .into_iter()
            .map(|(scope, root)| {
                (
                    catalog_scope_key(scope).to_string(),
                    self.catalog_fingerprint_for(scope, name, def, root)
                        .into_owned(),
                )
            })
            .collect()
    }

    /// Returns whether a cached catalog entry still matches the current snapshot fingerprint.
    pub(crate) fn is_catalog_entry_valid(&self, upstream: &str, cat_scope: &str, fp: &str) -> bool {
        let scope = if cat_scope.is_empty() {
            "global"
        } else {
            cat_scope
        };
        self.find_upstream(scope, upstream)
            .is_some_and(|(def, root)| {
                if scope != "global"
                    && !(def.is_project_expanded() && def.project_scope.applies_to_project(scope))
                {
                    return false;
                }
                self.catalog_fingerprint_for(scope, upstream, def, root) == fp
            })
    }

    /// Looks up a project manifest case-insensitively by ID.
    pub(crate) fn find_project_case_insensitive(
        &self,
        raw_id: &str,
    ) -> Option<(&str, &VersionedDoc<ProjectManifest>)> {
        let trimmed = raw_id.trim();
        if trimmed.is_empty() {
            return None;
        }
        if let Some((k, doc)) = self.projects.get_key_value(trimmed) {
            return Some((k.as_str(), doc));
        }
        self.projects
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(trimmed))
            .map(|(k, doc)| (k.as_str(), doc))
    }

    /// Collects read-only guard notices for config files newer than this binary supports.
    pub fn newer_schema_notices(&self) -> Vec<String> {
        let mut notices = Vec::new();
        if self.config.data.schema_version > CURRENT_CONFIG_SCHEMA_VERSION {
            notices.push(format!(
                "config.json version v{} is newer than supported v{}; running in read-only mode",
                self.config.data.schema_version, CURRENT_CONFIG_SCHEMA_VERSION
            ));
        }
        if self.global.data.schema_version > CURRENT_GLOBAL_SCHEMA_VERSION {
            notices.push(format!(
                "global.json version v{} is newer than supported v{}; running in read-only mode",
                self.global.data.schema_version, CURRENT_GLOBAL_SCHEMA_VERSION
            ));
        }
        for (pid, pdoc) in &self.projects {
            if pdoc.data.schema_version > CURRENT_PROJECT_SCHEMA_VERSION {
                notices.push(format!(
                    "projects/{pid}.json version v{} is newer than supported v{}; running in read-only mode",
                    pdoc.data.schema_version, CURRENT_PROJECT_SCHEMA_VERSION
                ));
            }
        }
        notices
    }

    /// Ensures the snapshot is writable, returning `CONFIG_NEWER_VERSION` if any file has a newer schema.
    pub fn ensure_writable(&self) -> ZevanResult<()> {
        if let Some(notice) = self.newer_schema_notices().into_iter().next() {
            return Err(ZevanError::ConfigNewerVersion(notice));
        }
        Ok(())
    }
}

fn read_json_value_with_rev(path: &std::path::Path) -> ZevanResult<(serde_json::Value, String)> {
    let bytes = fs::read(path)?;
    let rev = sha256_hex(&bytes);
    let text = std::str::from_utf8(&bytes).map_err(|e| {
        ZevanError::Validation(format!("file is not valid UTF-8 ({}): {e}", path.display()))
    })?;
    let without_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
    let raw: serde_json::Value = serde_json::from_str(without_bom).map_err(|e| {
        ZevanError::Validation(format!(
            "failed to parse config file ({}): {e}",
            path.display()
        ))
    })?;
    Ok((raw, rev))
}

pub(crate) fn validate_project_manifest(
    project_id: &str,
    manifest: &ProjectManifest,
) -> ZevanResult<()> {
    validate_project_id(project_id)?;
    if manifest.root.trim().is_empty() {
        return Err(ZevanError::Validation(format!(
            "project `{project_id}` root directory cannot be empty"
        )));
    }
    if let Some(ref raw_color) = manifest.color
        && normalize_token_color(raw_color).is_none()
    {
        return Err(ZevanError::Validation(format!(
            "project `{project_id}` color `{raw_color}` is invalid; expected #RRGGBB"
        )));
    }
    Ok(())
}

/// Validates a project or preset scope ID (`1..=64` ASCII alphanumerics, `-`, `_`, excluding reserved names).
fn validate_scoped_identifier(value: &str, label: &str) -> ZevanResult<()> {
    if value.is_empty() || value.len() > 64 {
        return Err(ZevanError::Validation(format!(
            "{label} length must be between 1 and 64 characters"
        )));
    }
    if !value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(ZevanError::Validation(format!(
            "{label} only allows ASCII letters, digits, `-`, and `_`"
        )));
    }
    if value.eq_ignore_ascii_case("global") || value.eq_ignore_ascii_case("__global__") {
        return Err(ZevanError::Validation(format!(
            "{label} cannot use reserved name `{value}`"
        )));
    }
    Ok(())
}

/// Validates a project ID (1..=64 ASCII alphanumeric/`-`/`_`, excluding reserved names).
pub(crate) fn validate_project_id(value: &str) -> ZevanResult<()> {
    validate_scoped_identifier(value, "project ID")
}

/// Validates a tool alias suffix (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`).
pub(crate) fn validate_tool_alias_suffix(value: &str) -> ZevanResult<()> {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return Err(ZevanError::Validation(
            "tool alias suffix length must be between 1 and 64 characters".into(),
        ));
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return Err(ZevanError::Validation(format!(
            "tool alias suffix `{value}` must start with an ASCII letter or digit"
        )));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(ZevanError::Validation(format!(
            "tool alias suffix `{value}` only allows ASCII letters, digits, `.`, `_`, and `-`"
        )));
    }
    Ok(())
}

/// Builds the canonical single-track service ID (`<name>`).
pub(crate) fn canonical_service_id(_scope: &str, name: &str) -> String {
    name.to_string()
}

/// Returns whether an override record's `serviceId` matches a unified service name.
pub(crate) fn matches_service_id(record_service_id: &str, _scope: &str, name: &str) -> bool {
    let trimmed = record_service_id.trim();
    trimmed == name
        || trimmed
            .strip_prefix("global/")
            .is_some_and(|rest| rest == name)
}

/// Validates a `[a-z0-9-]` slug identifier and length limit.
pub(crate) fn validate_slug(value: &str, max_len: usize, label: &str) -> ZevanResult<()> {
    if value.is_empty() || value.len() > max_len {
        return Err(ZevanError::Validation(format!(
            "{label} `{value}` length must be between 1 and {max_len}"
        )));
    }
    if value.starts_with('-') || value.ends_with('-') {
        return Err(ZevanError::Validation(format!(
            "{label} `{value}` cannot start or end with `-`"
        )));
    }
    if !value
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return Err(ZevanError::Validation(format!(
            "{label} `{value}` only allows lowercase ASCII letters, digits, and `-`"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::{
            SchemaMigrationFn, delete_project_file, rename_and_save_project_json,
            save_versioned_json,
        },
        config_io::apply_schema_migrations,
    };

    /// Verifies project ID ASCII charset rules and rejection of CJK, spaces, and reserved names.
    #[test]
    fn project_id_validation_enforces_ascii_charset() {
        for valid in [
            "nova",
            "NOVA",
            "My_App-01",
            "A",
            "_lead",
            "-dash",
            &"a".repeat(64),
        ] {
            assert!(validate_project_id(valid).is_ok(), "should accept {valid}");
        }
        for invalid in [
            "",
            &"a".repeat(65),
            "中文项目",
            "my app",
            "a/b",
            "a\\b",
            "a.b",
            "proj@1",
            "global",
            "Global",
            "__global__",
            "__GLOBAL__",
        ] {
            assert!(
                validate_project_id(invalid).is_err(),
                "should reject {invalid}"
            );
        }
    }

    /// Verifies normal project file rename, case-only rename, and conflict rejection.
    #[test]
    fn rename_project_file_handles_case_only_and_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();

        let initial = ProjectManifest {
            name: "NOVA".into(),
            root: "D:/Projects/nova".into(),
            ..Default::default()
        };
        let rev1 = save_versioned_json(
            &paths.project_file("nova"),
            &paths.backups_dir,
            "projects_nova",
            None,
            &initial,
        )
        .unwrap();

        // Verify case-only rename
        let rev2 = rename_and_save_project_json(
            &paths.project_file("nova"),
            &paths.project_file("NOVA"),
            &paths.backups_dir,
            "nova",
            "NOVA",
            Some(&rev1),
            &initial,
        )
        .unwrap();
        let file_names: Vec<String> = fs::read_dir(&paths.projects_dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(file_names, vec!["NOVA.json".to_string()]);

        // Verify rename to a different project ID
        let _rev3 = rename_and_save_project_json(
            &paths.project_file("NOVA"),
            &paths.project_file("Core_App"),
            &paths.backups_dir,
            "NOVA",
            "Core_App",
            Some(&rev2),
            &initial,
        )
        .unwrap();
        let file_names_after: Vec<String> = fs::read_dir(&paths.projects_dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(file_names_after, vec!["Core_App.json".to_string()]);

        // Colliding with another existing project returns Conflict
        let _ = save_versioned_json(
            &paths.project_file("other"),
            &paths.backups_dir,
            "projects_other",
            None,
            &initial,
        )
        .unwrap();
        let conflict_err = rename_and_save_project_json(
            &paths.project_file("other"),
            &paths.project_file("Core_App"),
            &paths.backups_dir,
            "other",
            "Core_App",
            None,
            &initial,
        );
        assert!(matches!(conflict_err, Err(ZevanError::Conflict(_))));
    }

    /// Verifies atomic write temp cleanup, symlink preservation, and Unix permission inheritance.
    #[test]
    fn atomic_write_handles_rename_failure_cleanup_symlinks_and_unix_permissions() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();

        // Verify temporary file cleanup on rename failure
        let dir_target = dir.join("occupied-dir");
        fs::create_dir_all(&dir_target).unwrap();
        assert!(atomic_write(&dir_target, b"secret-token-body").is_err());
        let leftovers: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(
            leftovers.is_empty(),
            "temp files must be cleaned on rename failure: {leftovers:?}"
        );

        // Verify writing through a symlink updates the target while preserving the symlink
        let real_file = dir.join("dotfiles-real.json");
        fs::write(&real_file, b"before").unwrap();
        let link_file = dir.join("client-link.json");
        #[cfg(unix)]
        let symlink_created = std::os::unix::fs::symlink(&real_file, &link_file).is_ok();
        #[cfg(windows)]
        let symlink_created = std::os::windows::fs::symlink_file(&real_file, &link_file).is_ok();
        if symlink_created {
            atomic_write(&link_file, b"after-symlink-write").unwrap();
            assert!(
                fs::symlink_metadata(&link_file)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "symlink must be preserved"
            );
            assert_eq!(fs::read(&real_file).unwrap(), b"after-symlink-write");
        }

        // Verify newly created permissions and existing permission inheritance
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let fresh = dir.join("fresh.json");
            atomic_write(&fresh, b"v1").unwrap();
            let fresh_mode = fs::metadata(&fresh).unwrap().permissions().mode() & 0o777;
            assert_eq!(fresh_mode, 0o600);

            let custom = dir.join("custom.json");
            fs::write(&custom, b"v1").unwrap();
            fs::set_permissions(&custom, fs::Permissions::from_mode(0o640)).unwrap();
            atomic_write(&custom, b"v2").unwrap();
            let kept_mode = fs::metadata(&custom).unwrap().permissions().mode() & 0o777;
            assert_eq!(kept_mode, 0o640);
        }
    }

    /// Verifies T-06: missing schemaVersion defaults to v1, older versions migrate, newer versions stay read-only.
    #[test]
    fn t06_config_schema_version_defaults_migrates_and_guards_newer_version() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        paths.ensure_dirs().unwrap();

        // Build a legacy config fixture omitting schemaVersion
        let mut legacy_cfg_val = serde_json::to_value(AppConfig::generate_default()).unwrap();
        legacy_cfg_val
            .as_object_mut()
            .unwrap()
            .remove("schemaVersion");
        fs::write(
            &paths.config_file,
            serde_json::to_vec_pretty(&legacy_cfg_val).unwrap(),
        )
        .unwrap();
        fs::write(&paths.global_file, br#"{"upstreams":{}}"#).unwrap();

        let snap = ConfigSnapshot::load_strict(&paths).unwrap();
        assert_eq!(
            snap.config.data.schema_version,
            CURRENT_CONFIG_SCHEMA_VERSION
        );
        assert_eq!(
            snap.global.data.schema_version,
            CURRENT_GLOBAL_SCHEMA_VERSION
        );
        assert!(snap.ensure_writable().is_ok());

        // Verify older config upgrades sequentially through migrations and updates schemaVersion
        let mut raw_mig = serde_json::json!({ "schemaVersion": 1, "listen": "127.0.0.1:18765" });
        let steps: &[SchemaMigrationFn] = &[|v| {
            if let Some(obj) = v.as_object_mut() {
                obj.insert("migratedToV2".into(), serde_json::json!(true));
            }
        }];
        apply_schema_migrations(&mut raw_mig, &paths.config_file, 2, steps).unwrap();
        assert_eq!(raw_mig["schemaVersion"], serde_json::json!(2));
        assert_eq!(raw_mig["migratedToV2"], serde_json::json!(true));

        // Build a config.json fixture newer than supported version (with unknown fields)
        let mut newer_cfg_val = serde_json::to_value(&snap.config.data).unwrap();
        let obj = newer_cfg_val.as_object_mut().unwrap();
        obj.insert("schemaVersion".into(), serde_json::json!(99));
        obj.insert("futureExperimentalFlag".into(), serde_json::json!(true));
        let newer_bytes = serde_json::to_vec_pretty(&newer_cfg_val).unwrap();
        fs::write(&paths.config_file, &newer_bytes).unwrap();

        let newer_snap = ConfigSnapshot::load_strict(&paths).unwrap();
        assert_eq!(newer_snap.config.data.schema_version, 99);
        assert!(matches!(
            newer_snap.ensure_writable(),
            Err(ZevanError::ConfigNewerVersion(_))
        ));

        // Attempting to save newer config.json returns ConfigNewerVersion without altering disk bytes
        let mut modified = newer_snap.config.data.clone();
        modified.close_to_tray = !modified.close_to_tray;
        let save_err = save_versioned_json(
            &paths.config_file,
            &paths.backups_dir,
            "config",
            Some(&newer_snap.config.revision),
            &modified,
        )
        .unwrap_err();
        assert!(matches!(save_err, ZevanError::ConfigNewerVersion(_)));
        assert_eq!(fs::read(&paths.config_file).unwrap(), newer_bytes);
    }

    #[test]
    fn project_manifest_schema_version_defaults_to_v1_and_blocks_newer_writes() {
        let dir = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(dir.path().to_path_buf());
        ConfigSnapshot::load_or_init(&paths).unwrap();

        // Legacy project manifest omitting schemaVersion loads as v1 and writes schemaVersion=1
        let proj_path = paths.project_file("demo");
        let legacy_proj = serde_json::json!({
            "name": "Demo Project",
            "root": "/tmp/demo",
            "upstreams": {}
        });
        fs::write(&proj_path, serde_json::to_vec_pretty(&legacy_proj).unwrap()).unwrap();

        let snap = ConfigSnapshot::load_strict(&paths).unwrap();
        let pdoc = snap.projects.get("demo").unwrap();
        assert_eq!(pdoc.data.schema_version, CURRENT_PROJECT_SCHEMA_VERSION);
        assert!(snap.ensure_writable().is_ok());

        save_versioned_json(
            &proj_path,
            &paths.backups_dir,
            "projects_demo",
            Some(&pdoc.revision),
            &pdoc.data,
        )
        .unwrap();
        let saved_val: serde_json::Value =
            serde_json::from_slice(&fs::read(&proj_path).unwrap()).unwrap();
        assert_eq!(
            saved_val["schemaVersion"],
            serde_json::json!(CURRENT_PROJECT_SCHEMA_VERSION)
        );

        // Newer project manifest opens read-only and rejects overwrite, rename, and delete without altering disk bytes
        let newer_proj = serde_json::json!({
            "schemaVersion": 99,
            "name": "Future Project",
            "root": "/tmp/future",
            "futureFlag": true,
            "upstreams": {}
        });
        let newer_bytes = serde_json::to_vec_pretty(&newer_proj).unwrap();
        fs::write(&proj_path, &newer_bytes).unwrap();

        let newer_snap = ConfigSnapshot::load_strict(&paths).unwrap();
        let newer_doc = newer_snap.projects.get("demo").unwrap();
        assert_eq!(newer_doc.data.schema_version, 99);
        assert!(
            newer_snap
                .newer_schema_notices()
                .iter()
                .any(|n| n.contains("projects/demo.json"))
        );
        assert!(matches!(
            newer_snap.ensure_writable(),
            Err(ZevanError::ConfigNewerVersion(_))
        ));

        let save_err = save_versioned_json(
            &proj_path,
            &paths.backups_dir,
            "projects_demo",
            Some(&newer_doc.revision),
            &newer_doc.data,
        )
        .unwrap_err();
        assert!(matches!(save_err, ZevanError::ConfigNewerVersion(_)));

        let rename_err = rename_and_save_project_json(
            &proj_path,
            &paths.project_file("demo-renamed"),
            &paths.backups_dir,
            "demo",
            "demo-renamed",
            Some(&newer_doc.revision),
            &newer_doc.data,
        )
        .unwrap_err();
        assert!(matches!(rename_err, ZevanError::ConfigNewerVersion(_)));

        let delete_err = delete_project_file(
            &proj_path,
            &paths.backups_dir,
            "demo",
            Some(&newer_doc.revision),
        )
        .unwrap_err();
        assert!(matches!(delete_err, ZevanError::ConfigNewerVersion(_)));

        assert_eq!(fs::read(&proj_path).unwrap(), newer_bytes);
        assert!(!paths.project_file("demo-renamed").exists());
    }

    #[test]
    fn view_state_fp_ignores_display_and_sleep_edits_and_prevents_delimiter_collision() {
        use super::super::{EntryToken, ProjectScope, SleepPolicy, TransportKind};

        let make_snap = |rev_tag: &str,
                         icon: Option<&str>,
                         sleep_policy: SleepPolicy,
                         idle_sleep_sec: u64,
                         note: Option<&str>,
                         color: Option<&str>| {
            let mut up = UpstreamDef {
                transport: TransportKind::Http,
                url: Some("http://127.0.0.1:19430/mcp".into()),
                icon: icon.map(String::from),
                sleep_policy,
                idle_sleep_sec,
                project_scope: ProjectScope::selected(["alpha"]),
                ..Default::default()
            };
            up.tools.deny = vec!["secret".into()];
            let mut ups = IndexMap::new();
            ups.insert("svc".into(), up);

            let mut projects = IndexMap::new();
            projects.insert(
                "alpha".into(),
                VersionedDoc {
                    data: ProjectManifest {
                        name: "Alpha".into(),
                        root: "D:/Work/alpha".into(),
                        note: note.map(String::from),
                        color: color.map(String::from),
                        ..Default::default()
                    },
                    revision: format!("rp-{rev_tag}"),
                },
            );
            ConfigSnapshot {
                config: VersionedDoc {
                    data: AppConfig::generate_default(),
                    revision: format!("rc-{rev_tag}"),
                },
                global: VersionedDoc {
                    data: GlobalManifest {
                        upstreams: ups,
                        ..Default::default()
                    },
                    revision: format!("rg-{rev_tag}"),
                },
                projects,
                reload_errors: Vec::new(),
                derived_cache: Default::default(),
            }
        };

        let base = make_snap("v1", None, SleepPolicy::OnDemand, 600, None, None);
        let display_and_sleep_edited = make_snap(
            "v2",
            Some("terminal"),
            SleepPolicy::Manual,
            120,
            Some("UI-only note"),
            Some("#2563eb"),
        );
        assert_eq!(
            base.view_state_fp(),
            display_and_sleep_edited.view_state_fp(),
            "display-only, sleep-policy, and revision edits must not change view_state_fp"
        );

        let mut view_edited = display_and_sleep_edited.clone();
        view_edited
            .projects
            .get_mut("alpha")
            .unwrap()
            .data
            .description = Some("Search service".into());
        assert_ne!(base.view_state_fp(), view_edited.view_state_fp());

        // Verify colon characters inside strings cannot collide across adjacent fields.
        let mut col_a = base.clone();
        col_a.config.data.entry_tokens.push(EntryToken {
            name: "a:b".into(),
            token: "zv_ent_col_0001".into(),
            agent: None,
            client_kind: None,
            color: None,
        });
        let mut col_b = base.clone();
        col_b.config.data.entry_tokens.push(EntryToken {
            name: "a".into(),
            token: "zv_ent_col_0001".into(),
            agent: Some("b".into()),
            client_kind: None,
            color: None,
        });
        assert_ne!(col_a.view_state_fp(), col_b.view_state_fp());

        let mut root_a = base.clone();
        let pa = root_a.projects.get_mut("alpha").unwrap();
        pa.data.name = "A:B".into();
        pa.data.root = "C".into();
        let mut root_b = base;
        let pb = root_b.projects.get_mut("alpha").unwrap();
        pb.data.name = "A".into();
        pb.data.root = "B:C".into();
        assert_ne!(root_a.view_state_fp(), root_b.view_state_fp());
    }

    #[test]
    fn is_catalog_entry_valid_rejects_stale_non_expanded_or_unbound_project_scopes() {
        use super::super::{ProjectScope, TransportKind};
        let mut global = GlobalManifest::default();
        let mut plain_sel = UpstreamDef {
            transport: TransportKind::Http,
            url: Some("http://127.0.0.1:19420/mcp".into()),
            ..Default::default()
        };
        plain_sel.project_scope = ProjectScope::selected(["alpha"]);
        global.upstreams.insert("plain-sel".into(), plain_sel);

        let mut exp_sel = UpstreamDef {
            transport: TransportKind::Stdio,
            command: Some("node".into()),
            cwd: Some("${projectRoot}".into()),
            ..Default::default()
        };
        exp_sel.project_scope = ProjectScope::selected(["alpha"]);
        global.upstreams.insert("exp-sel".into(), exp_sel);

        let mut exp_unassigned = UpstreamDef {
            transport: TransportKind::Stdio,
            command: Some("node".into()),
            cwd: Some("${projectRoot}".into()),
            ..Default::default()
        };
        exp_unassigned.project_scope = ProjectScope::unassigned();
        global
            .upstreams
            .insert("exp-unassigned".into(), exp_unassigned);

        let mut projects = IndexMap::new();
        projects.insert(
            "alpha".into(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Alpha".into(),
                    root: "D:/Work/alpha".into(),
                    ..Default::default()
                },
                revision: "ra".into(),
            },
        );
        projects.insert(
            "beta".into(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Beta".into(),
                    root: "D:/Work/beta".into(),
                    ..Default::default()
                },
                revision: "rb".into(),
            },
        );
        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "rc".into(),
            },
            global: VersionedDoc {
                data: global,
                revision: "rg".into(),
            },
            projects,
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        };

        let plain_def = &snap.global.data.upstreams["plain-sel"];
        let plain_global_fp = snap.catalog_fingerprint_for("global", "plain-sel", plain_def, None);
        let plain_alpha_fp =
            snap.catalog_fingerprint_for("alpha", "plain-sel", plain_def, Some("D:/Work/alpha"));
        assert!(snap.is_catalog_entry_valid("plain-sel", "", &plain_global_fp));
        assert!(
            !snap.is_catalog_entry_valid("plain-sel", "alpha", &plain_alpha_fp),
            "non-expanded service must not retain per-project catalog entries"
        );

        let exp_def = &snap.global.data.upstreams["exp-sel"];
        let exp_alpha_fp =
            snap.catalog_fingerprint_for("alpha", "exp-sel", exp_def, Some("D:/Work/alpha"));
        let exp_beta_fp =
            snap.catalog_fingerprint_for("beta", "exp-sel", exp_def, Some("D:/Work/beta"));
        assert!(snap.is_catalog_entry_valid("exp-sel", "alpha", &exp_alpha_fp));
        assert!(
            !snap.is_catalog_entry_valid("exp-sel", "beta", &exp_beta_fp),
            "unbound project must not retain per-project catalog entries"
        );

        let un_def = &snap.global.data.upstreams["exp-unassigned"];
        let un_alpha_fp =
            snap.catalog_fingerprint_for("alpha", "exp-unassigned", un_def, Some("D:/Work/alpha"));
        assert!(!snap.is_catalog_entry_valid("exp-unassigned", "alpha", &un_alpha_fp));
    }
}
