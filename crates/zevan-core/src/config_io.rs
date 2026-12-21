//! Versioned config file I/O, newer-schema read-only guards, backup rotation, and atomic writes.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock, Weak,
        atomic::{AtomicU64, Ordering},
    },
};

use chrono::Utc;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::{
    config::{
        CURRENT_CONFIG_SCHEMA_VERSION, CURRENT_GLOBAL_SCHEMA_VERSION,
        CURRENT_PROJECT_SCHEMA_VERSION, SchemaMigrationFn,
    },
    error::{ZevanError, ZevanResult},
    secret::sha256_hex,
};

const MAX_BACKUPS_PER_FILE: usize = 20;

static PATH_LOCKS: LazyLock<Mutex<HashMap<String, Weak<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static BACKUP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Normalizes a filesystem path into a canonical per-path mutex key.
fn normalize_path_lock_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| {
        if let (Some(parent), Some(name)) = (path.parent(), path.file_name())
            && let Ok(canon_parent) = fs::canonicalize(parent)
        {
            canon_parent.join(name)
        } else {
            path.to_path_buf()
        }
    });
    let raw = resolved.to_string_lossy();
    let unc = raw.starts_with(r"\\?\UNC\") || raw.starts_with(r"\\?\unc\");
    let stripped = if unc {
        format!(r"\\{}", &raw[8..])
    } else {
        raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string()
    };
    let normalized = stripped.replace('\\', "/");
    if cfg!(windows) {
        normalized.to_ascii_lowercase()
    } else {
        normalized
    }
}

fn acquire_path_lock_by_key(key: String) -> Arc<Mutex<()>> {
    let mut map = PATH_LOCKS.lock();
    map.retain(|_, weak| weak.strong_count() > 0);
    if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
        return existing;
    }
    let lock = Arc::new(Mutex::new(()));
    map.insert(key, Arc::downgrade(&lock));
    lock
}

/// Acquires the in-process mutex for a normalized filesystem path without retaining dead entries.
pub(crate) fn acquire_path_lock(path: &Path) -> Arc<Mutex<()>> {
    acquire_path_lock_by_key(normalize_path_lock_key(path))
}

/// Verifies revision, rotates up to 20 backups, and atomically writes config JSON.
pub fn save_versioned_json<T: Serialize>(
    target: &Path,
    backups_dir: &Path,
    backup_prefix: &str,
    expected_revision: Option<&str>,
    value: &T,
) -> ZevanResult<String> {
    let target_lock = acquire_path_lock(target);
    let _guard = target_lock.lock();

    save_locked(target, backups_dir, backup_prefix, expected_revision, value)
}

pub(crate) fn save_locked<T: Serialize>(
    target: &Path,
    backups_dir: &Path,
    backup_prefix: &str,
    expected_revision: Option<&str>,
    value: &T,
) -> ZevanResult<String> {
    if target.try_exists()? {
        let current_bytes = fs::read(target)?;
        check_disk_schema_writable(target, &current_bytes)?;
        let current_rev = sha256_hex(&current_bytes);
        if let Some(expected) = expected_revision
            && expected != current_rev
        {
            return Err(ZevanError::RevisionConflict);
        }
        create_backup(backups_dir, backup_prefix, &current_bytes)?;
    } else if expected_revision.is_some() {
        return Err(ZevanError::RevisionConflict);
    }

    let mut serialized = serde_json::to_vec_pretty(value)?;
    serialized.push(b'\n');
    atomic_write(target, &serialized)?;
    Ok(sha256_hex(&serialized))
}

/// Renames and atomically saves a project configuration file.
pub(crate) fn rename_and_save_project_json<T: Serialize>(
    old_target: &Path,
    new_target: &Path,
    backups_dir: &Path,
    old_project_id: &str,
    new_project_id: &str,
    expected_revision: Option<&str>,
    value: &T,
) -> ZevanResult<String> {
    let old_key = normalize_path_lock_key(old_target);
    let new_key = normalize_path_lock_key(new_target);
    let (first_lock, second_lock) = if old_key == new_key {
        (acquire_path_lock_by_key(old_key), None)
    } else if old_key < new_key {
        (
            acquire_path_lock_by_key(old_key),
            Some(acquire_path_lock_by_key(new_key)),
        )
    } else {
        (
            acquire_path_lock_by_key(new_key),
            Some(acquire_path_lock_by_key(old_key)),
        )
    };
    let _first_guard = first_lock.lock();
    let _second_guard = second_lock.as_ref().map(|lock| lock.lock());

    if !old_target.exists() {
        return Err(ZevanError::NotFound(format!(
            "project `{old_project_id}` not found"
        )));
    }
    let current_bytes = fs::read(old_target)?;
    check_disk_schema_writable(old_target, &current_bytes)?;
    let current_rev = sha256_hex(&current_bytes);
    if let Some(expected) = expected_revision
        && expected != current_rev
    {
        return Err(ZevanError::RevisionConflict);
    }

    let case_only_rename =
        old_project_id != new_project_id && old_project_id.eq_ignore_ascii_case(new_project_id);
    if !case_only_rename && new_target.exists() {
        return Err(ZevanError::Conflict(format!(
            "project ID `{new_project_id}` already exists"
        )));
    }

    create_backup(
        backups_dir,
        &format!("projects_{old_project_id}"),
        &current_bytes,
    )?;

    let mut serialized = serde_json::to_vec_pretty(value)?;
    serialized.push(b'\n');
    let new_rev = sha256_hex(&serialized);

    if let Some(parent) = new_target.parent() {
        fs::create_dir_all(parent)?;
    }

    // Temp filename contains `.tmp.` so the config watcher ignores it
    let new_tmp = new_target.with_file_name(format!(
        ".{new_project_id}.rename.tmp.{}",
        uuid::Uuid::new_v4()
    ));
    write_private_new_file(&new_tmp, &serialized, None)?;

    if case_only_rename {
        let old_staging = old_target.with_file_name(format!(
            ".{old_project_id}.old.tmp.{}",
            uuid::Uuid::new_v4()
        ));
        if let Err(err) = fs::rename(old_target, &old_staging) {
            let _ = fs::remove_file(&new_tmp);
            return Err(err.into());
        }
        if let Err(err) = fs::rename(&new_tmp, new_target) {
            let _ = fs::rename(&old_staging, old_target);
            let _ = fs::remove_file(&new_tmp);
            return Err(err.into());
        }
        let _ = fs::remove_file(&old_staging);
    } else {
        if let Err(err) = fs::rename(&new_tmp, new_target) {
            let _ = fs::remove_file(&new_tmp);
            return Err(err.into());
        }
        if let Err(err) = fs::remove_file(old_target) {
            let _ = fs::remove_file(new_target);
            return Err(err.into());
        }
    }

    Ok(new_rev)
}

/// Verifies revision and schema guard, backs up, and deletes a project manifest file.
pub(crate) fn delete_project_file(
    target: &Path,
    backups_dir: &Path,
    project_id: &str,
    expected_revision: Option<&str>,
) -> ZevanResult<()> {
    let target_lock = acquire_path_lock(target);
    let _guard = target_lock.lock();

    if !target.exists() {
        return Err(ZevanError::NotFound(format!(
            "project `{project_id}` not found"
        )));
    }
    let current_bytes = fs::read(target)?;
    check_disk_schema_writable(target, &current_bytes)?;
    let current_rev = sha256_hex(&current_bytes);
    if let Some(expected) = expected_revision
        && expected != current_rev
    {
        return Err(ZevanError::RevisionConflict);
    }
    create_backup(
        backups_dir,
        &format!("projects_{project_id}"),
        &current_bytes,
    )?;
    fs::remove_file(target)?;
    Ok(())
}

/// Reads top-level `schemaVersion` from a JSON object, defaulting to 1 when omitted.
pub(crate) fn extract_schema_version(raw: &serde_json::Value, path: &Path) -> ZevanResult<u32> {
    let Some(obj) = raw.as_object() else {
        return Err(ZevanError::Validation(format!(
            "config root must be a JSON object ({})",
            path.display()
        )));
    };
    match obj.get("schemaVersion") {
        None | Some(serde_json::Value::Null) => Ok(1),
        Some(val) => {
            let Some(n) = val.as_u64() else {
                return Err(ZevanError::Validation(format!(
                    "config schemaVersion must be a positive integer ({})",
                    path.display()
                )));
            };
            let ver = u32::try_from(n).map_err(|_| {
                ZevanError::Validation(format!(
                    "config schemaVersion out of range ({})",
                    path.display()
                ))
            })?;
            if ver == 0 {
                return Err(ZevanError::Validation(format!(
                    "config schemaVersion must be greater than 0 ({})",
                    path.display()
                )));
            }
            Ok(ver)
        }
    }
}

/// Blocks writes to config files whose on-disk schema version exceeds what this binary supports.
fn check_disk_schema_writable(target: &Path, bytes: &[u8]) -> ZevanResult<()> {
    let file_name = target.file_name().and_then(|s| s.to_str());
    let is_project_file = target
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|s| s.to_str())
        == Some("projects")
        && target.extension().and_then(|s| s.to_str()) == Some("json");
    let (max_ver, display_label) = match file_name {
        Some("config.json") => (CURRENT_CONFIG_SCHEMA_VERSION, "config.json".to_string()),
        Some("global.json") => (CURRENT_GLOBAL_SCHEMA_VERSION, "global.json".to_string()),
        Some(name) if is_project_file => {
            (CURRENT_PROJECT_SCHEMA_VERSION, format!("projects/{name}"))
        }
        _ => return Ok(()),
    };
    let Ok(text) = std::str::from_utf8(bytes) else {
        return Ok(());
    };
    let without_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
    let Ok(raw) = serde_json::from_str::<serde_json::Value>(without_bom) else {
        return Ok(());
    };
    if let Ok(disk_ver) = extract_schema_version(&raw, target)
        && disk_ver > max_ver
    {
        return Err(ZevanError::ConfigNewerVersion(format!(
            "{display_label} version v{disk_ver} is newer than supported v{max_ver}"
        )));
    }
    Ok(())
}

/// Runs sequential JSON value migrations and writes the target `schemaVersion`.
pub(crate) fn run_value_migrations(
    raw: &mut serde_json::Value,
    version: u32,
    current_version: u32,
    migrations: &[SchemaMigrationFn],
) {
    if version >= 1 && version < current_version {
        for ver in version..current_version {
            if let Some(step) = migrations.get((ver - 1) as usize) {
                step(raw);
            }
        }
        if let Some(obj) = raw.as_object_mut() {
            obj.insert(
                "schemaVersion".to_string(),
                serde_json::Value::Number(serde_json::Number::from(current_version)),
            );
        }
    }
}

/// Applies schema migrations in order and deserializes the configuration object.
pub(crate) fn apply_schema_migrations(
    raw: &mut serde_json::Value,
    path: &Path,
    current_version: u32,
    migrations: &[SchemaMigrationFn],
) -> ZevanResult<u32> {
    let version = extract_schema_version(raw, path)?;
    if version < current_version {
        run_value_migrations(raw, version, current_version, migrations);
    } else if version > current_version {
        tracing::warn!(
            path = %path.display(),
            file_version = version,
            supported_version = current_version,
            "config schema version is newer than supported; running in read-only mode and refusing writes"
        );
    }
    Ok(version)
}

/// Reads and migrates a schema-versioned JSON configuration file.
pub(crate) fn read_schema_versioned_json<T: for<'de> Deserialize<'de>>(
    path: &Path,
    current_version: u32,
    migrations: &[SchemaMigrationFn],
) -> ZevanResult<(T, String)> {
    let bytes = fs::read(path)?;
    let rev = sha256_hex(&bytes);
    let text = std::str::from_utf8(&bytes).map_err(|e| {
        ZevanError::Validation(format!("file is not valid UTF-8 ({}): {e}", path.display()))
    })?;
    let without_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut raw: serde_json::Value = serde_json::from_str(without_bom).map_err(|e| {
        ZevanError::Validation(format!(
            "failed to parse config file ({}): {e}",
            path.display()
        ))
    })?;
    apply_schema_migrations(&mut raw, path, current_version, migrations)?;
    let parsed: T = serde_json::from_value(raw).map_err(|e| {
        ZevanError::Validation(format!(
            "failed to parse config file ({}): {e}",
            path.display()
        ))
    })?;
    Ok((parsed, rev))
}

/// Resolves the final target path for atomic writes, following symlinks.
fn resolve_atomic_write_target(target: &Path) -> ZevanResult<PathBuf> {
    let mut current = target.to_path_buf();
    for _ in 0..16 {
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                if let Ok(canonical) = fs::canonicalize(&current) {
                    return Ok(canonical);
                }
                let link_target = fs::read_link(&current)?;
                current = if link_target.is_absolute() {
                    link_target
                } else if let Some(parent) = current.parent() {
                    parent.join(link_target)
                } else {
                    link_target
                };
            }
            Ok(_) => return Ok(current),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(current),
            Err(err) => return Err(err.into()),
        }
    }
    Err(ZevanError::Validation(format!(
        "target path has overly deep or cyclic symlinks: {}",
        target.display()
    )))
}

/// Creates a new file with private permissions and fsyncs its contents.
fn write_private_new_file(path: &Path, bytes: &[u8], final_mode: Option<u32>) -> ZevanResult<()> {
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;

    let write_res: std::io::Result<()> = (|| {
        use std::io::Write;
        file.write_all(bytes)?;
        file.sync_all()?;
        #[cfg(unix)]
        if let Some(mode) = final_mode {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(mode))?;
        }
        #[cfg(not(unix))]
        let _ = final_mode;
        Ok(())
    })();
    drop(file);

    if let Err(err) = write_res {
        let _ = fs::remove_file(path);
        return Err(err.into());
    }
    Ok(())
}

/// Atomically writes file bytes and fsyncs to disk, preserving existing Unix file mode.
pub(crate) fn atomic_write(target: &Path, bytes: &[u8]) -> ZevanResult<()> {
    atomic_write_with_mode(target, bytes, None)
}

/// Atomically writes file bytes enforcing private `0600` mode on Unix before rename.
pub(crate) fn atomic_write_private(target: &Path, bytes: &[u8]) -> ZevanResult<()> {
    atomic_write_with_mode(target, bytes, Some(0o600))
}

fn atomic_write_with_mode(
    target: &Path,
    bytes: &[u8],
    forced_mode: Option<u32>,
) -> ZevanResult<()> {
    let effective_target = resolve_atomic_write_target(target)?;
    if let Some(parent) = effective_target.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }

    #[cfg(unix)]
    let target_mode: Option<u32> = forced_mode.or_else(|| {
        use std::os::unix::fs::PermissionsExt;
        Some(match fs::metadata(&effective_target) {
            Ok(meta) => meta.permissions().mode() & 0o7777,
            Err(_) => 0o600,
        })
    });
    #[cfg(not(unix))]
    let target_mode: Option<u32> = {
        let _ = forced_mode;
        None
    };

    let tmp_name = format!(
        ".{}.tmp.{}",
        effective_target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("config"),
        uuid::Uuid::new_v4()
    );
    let tmp_path = effective_target.with_file_name(tmp_name);

    write_private_new_file(&tmp_path, bytes, target_mode)?;

    if let Err(err) = fs::rename(&tmp_path, &effective_target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err.into());
    }
    Ok(())
}

fn create_backup(backups_dir: &Path, prefix: &str, content: &[u8]) -> ZevanResult<()> {
    fs::create_dir_all(backups_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(backups_dir, fs::Permissions::from_mode(0o700));
    }
    let ts = Utc::now().format("%Y%m%dT%H%M%S%.3fZ");
    let seq = BACKUP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = format!("{prefix}.{ts}-{seq:08}.json");
    atomic_write(&backups_dir.join(file_name), content)?;

    // Retain only the 20 most recent backups per logical file
    let match_prefix = format!("{prefix}.");
    let mut matched: Vec<PathBuf> = fs::read_dir(backups_dir)?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|n| n.starts_with(&match_prefix) && n.ends_with(".json"))
        })
        .collect();
    matched.sort();
    if matched.len() > MAX_BACKUPS_PER_FILE {
        let remove_count = matched.len() - MAX_BACKUPS_PER_FILE;
        for old in matched.into_iter().take(remove_count) {
            let _ = fs::remove_file(old);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Barrier;

    use super::*;

    #[test]
    fn concurrent_save_versioned_json_same_revision_allows_only_one_winner() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("config.json");
        let backups = dir.path().join("backups");

        let rev0 = save_versioned_json(
            &target,
            &backups,
            "config",
            None,
            &serde_json::json!({"schemaVersion": 1, "step": 0}),
        )
        .unwrap();

        let barrier = Arc::new(Barrier::new(2));
        let mut handles = Vec::new();
        for step in [1u32, 2u32] {
            let b = Arc::clone(&barrier);
            let t = target.clone();
            let bk = backups.clone();
            let r = rev0.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                save_versioned_json(
                    &t,
                    &bk,
                    "config",
                    Some(&r),
                    &serde_json::json!({"schemaVersion": 1, "step": step}),
                )
            }));
        }

        let results: Vec<ZevanResult<String>> = handles
            .into_iter()
            .map(|h| h.join().expect("writer thread panicked"))
            .collect();
        let ok_revs: Vec<&str> = results
            .iter()
            .filter_map(|r| r.as_ref().ok().map(String::as_str))
            .collect();
        let conflicts = results
            .iter()
            .filter(|r| matches!(r, Err(ZevanError::RevisionConflict)))
            .count();

        assert_eq!(ok_revs.len(), 1, "exactly one concurrent writer must win");
        assert_eq!(conflicts, 1, "second concurrent writer must hit conflict");
        assert_eq!(sha256_hex(&fs::read(&target).unwrap()), ok_revs[0]);
    }

    #[test]
    fn rapid_backups_never_collide_and_rotate_to_retention_limit() {
        let dir = tempfile::tempdir().unwrap();
        let backups = dir.path().join("backups");

        create_backup(&backups, "config", b"{\"v\":1}\n").unwrap();
        create_backup(&backups, "config", b"{\"v\":2}\n").unwrap();

        let names_after_two: Vec<String> = fs::read_dir(&backups)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            names_after_two.len(),
            2,
            "back-to-back backups in the same millisecond must keep distinct files"
        );

        for i in 3..=25u32 {
            create_backup(&backups, "config", format!("{{\"v\":{i}}}\n").as_bytes()).unwrap();
        }
        let mut remaining: Vec<PathBuf> = fs::read_dir(&backups)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.path())
            .collect();
        remaining.sort();
        assert_eq!(remaining.len(), MAX_BACKUPS_PER_FILE);
        assert_eq!(
            fs::read_to_string(remaining.last().unwrap()).unwrap(),
            "{\"v\":25}\n"
        );
    }

    #[test]
    fn path_lock_table_reclaims_released_entries() {
        let dir = tempfile::tempdir().unwrap();
        let ephemeral = dir.path().join("ephemeral-project.json");
        let key = normalize_path_lock_key(&ephemeral);
        {
            let lock = acquire_path_lock(&ephemeral);
            let _guard = lock.lock();
            assert!(PATH_LOCKS.lock().contains_key(&key));
        }
        // Acquiring any lock sweeps dropped weak entries
        let _other = acquire_path_lock(&dir.path().join("other.json"));
        assert!(!PATH_LOCKS.lock().contains_key(&key));
    }

    #[test]
    fn path_lock_key_preserves_unc_shares_from_verbatim_prefix() {
        let key = normalize_path_lock_key(Path::new(r"\\?\UNC\fileserver\share\zevan.json"));
        assert_eq!(key, "//fileserver/share/zevan.json");
    }
}
