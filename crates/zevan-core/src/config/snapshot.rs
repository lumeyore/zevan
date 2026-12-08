//! Configuration snapshot loading, derived index caching, and identifier validation.

use std::{borrow::Cow, collections::HashMap, fs, sync::OnceLock};

use indexmap::IndexMap;

use super::{
    AppConfig, CONFIG_MIGRATIONS, CURRENT_CONFIG_SCHEMA_VERSION, CURRENT_GLOBAL_SCHEMA_VERSION,
    CURRENT_PROJECT_SCHEMA_VERSION, DataPaths, GLOBAL_MIGRATIONS, GlobalManifest,
    PROJECT_MIGRATIONS, ProjectManifest, UpstreamDef, atomic_write, clients::normalize_token_color,
    read_schema_versioned_json,
};
use crate::error::{ZevanError, ZevanResult};

/// In-memory configuration document paired with its revision hash.
#[derive(Debug, Clone)]
pub struct VersionedDoc<T> {
    pub data: T,
    pub revision: String,
}

type FingerprintTable = HashMap<String, HashMap<String, (String, String)>>;
type ToolOverrideTable = HashMap<String, HashMap<String, HashMap<String, Vec<usize>>>>;

/// Read-only derived index computed from a configuration snapshot.
#[derive(Debug)]
struct ConfigDerivedIndex {
    fingerprints: FingerprintTable,
    tool_overrides: ToolOverrideTable,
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

        Self::load_strict(paths)
    }

    pub fn load_strict(paths: &DataPaths) -> ZevanResult<Self> {
        let (cfg, cfg_rev) = read_schema_versioned_json::<AppConfig>(
            &paths.config_file,
            CURRENT_CONFIG_SCHEMA_VERSION,
            CONFIG_MIGRATIONS,
        )?;
        cfg.validate()?;

        let (global, global_rev) = read_schema_versioned_json::<GlobalManifest>(
            &paths.global_file,
            CURRENT_GLOBAL_SCHEMA_VERSION,
            GLOBAL_MIGRATIONS,
        )?;
        for (name, def) in &global.upstreams {
            def.validate(name, true)?;
        }

        let mut projects = IndexMap::new();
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
            let (manifest, rev) = read_schema_versioned_json::<ProjectManifest>(
                &path,
                CURRENT_PROJECT_SCHEMA_VERSION,
                PROJECT_MIGRATIONS,
            )?;
            validate_project_manifest(stem, &manifest)?;
            projects.insert(
                stem.to_string(),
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
            let collect = |ups: &IndexMap<String, UpstreamDef>, root: Option<&str>| {
                ups.iter()
                    .map(|(n, d)| {
                        (
                            n.clone(),
                            (d.catalog_fingerprint(root), d.runtime_fingerprint(root)),
                        )
                    })
                    .collect()
            };
            let mut fingerprints = HashMap::with_capacity(self.projects.len() + 1);
            fingerprints.insert(
                "global".to_string(),
                collect(&self.global.data.upstreams, None),
            );
            for (pid, pdoc) in &self.projects {
                fingerprints.insert(
                    pid.clone(),
                    collect(&pdoc.data.upstreams, Some(&pdoc.data.root)),
                );
            }
            let mut tool_overrides: ToolOverrideTable = HashMap::new();
            for (idx, rec) in self.config.data.tool_overrides.iter().enumerate() {
                let trimmed = rec.service_id.trim();
                let (scope, upstream) = trimmed.split_once('/').unwrap_or(("global", trimmed));
                tool_overrides
                    .entry(scope.to_string())
                    .or_default()
                    .entry(upstream.to_string())
                    .or_default()
                    .entry(rec.original_tool_name.clone())
                    .or_default()
                    .push(idx);
            }
            ConfigDerivedIndex {
                fingerprints,
                tool_overrides,
            }
        })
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

    /// Looks up override record indices for a service and original tool name.
    pub(crate) fn tool_override_indices(
        &self,
        scope: &str,
        upstream_name: &str,
        original_tool_name: &str,
    ) -> &[usize] {
        let index = &self.derived_index().tool_overrides;
        if index.is_empty() {
            return &[];
        }
        index
            .get(scope)
            .and_then(|m| m.get(upstream_name))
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
        if scope == "global" {
            self.global.data.upstreams.get(name).map(|def| (def, None))
        } else {
            self.projects.get(scope).and_then(|pdoc| {
                pdoc.data
                    .upstreams
                    .get(name)
                    .map(|def| (def, Some(pdoc.data.root.as_str())))
            })
        }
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
    for (name, def) in &manifest.upstreams {
        def.validate(name, false)?;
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

/// Builds the canonical service ID (`<name>` for global, `<scope>/<name>` for project).
pub(crate) fn canonical_service_id(scope: &str, name: &str) -> String {
    if scope == "global" {
        name.to_string()
    } else {
        format!("{scope}/{name}")
    }
}

/// Returns whether an override record's `serviceId` matches `(scope, name)`.
pub(crate) fn matches_service_id(record_service_id: &str, scope: &str, name: &str) -> bool {
    let trimmed = record_service_id.trim();
    if scope == "global" {
        trimmed == name
            || trimmed
                .strip_prefix("global/")
                .is_some_and(|rest| rest == name)
    } else {
        trimmed
            .split_once('/')
            .is_some_and(|(s, n)| s == scope && n == name)
    }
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
        assert_eq!(snap.config.data.schema_version, 1);
        assert_eq!(snap.global.data.schema_version, 1);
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
        assert_eq!(saved_val["schemaVersion"], serde_json::json!(1));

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
}
