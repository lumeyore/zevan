//! Safe skill library storage migration and link rebuilding when `skills.storeDir` changes.

use std::{
    collections::HashMap,
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use crate::{
    config::SkillInstallMode,
    config_io::atomic_write,
    error::{ZevanError, ZevanResult},
    secret::generate_uuid_v4,
    skills::{
        fs_links::{
            install_skill_target, is_link_entry, link_points_to, remove_managed_target,
            resolve_slot_path,
        },
        fs_util::{
            collect_skill_tree, copy_skill_dir_clean, format_posix_path, resolve_skill_payload_dir,
            store_blobs_dir, validate_safe_managed_dir,
        },
        install_health::{mode_as_str, parse_install_mode},
        registry::{canonical_target_id, resolve_skill_targets},
    },
    store::{SkillInstallRecord, ZevanStore, now_unix_secs},
};

/// Persistent plan for reconciling folders and client links to the saved store directory.
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct StoreDirMigrationCommit {
    old_dir: PathBuf,
    new_dir: PathBuf,
    staging_dir: PathBuf,
    created_new_dir: bool,
    folders: Vec<String>,
    merged_blobs: Option<Vec<String>>,
    rebuilt_links: Vec<RebuiltLinkInstall>,
}

#[derive(Debug, Serialize, Deserialize)]
struct RebuiltLinkInstall {
    target_path: PathBuf,
    backup_path: PathBuf,
    new_lib_dir: PathBuf,
    junction_compatible: bool,
    original_rows: Vec<OriginalLinkRow>,
}

#[derive(Debug, Serialize, Deserialize)]
struct OriginalLinkRow {
    id: String,
    mode: String,
    fallback_reason: Option<String>,
    content_hash: String,
    installed_at: i64,
}

impl StoreDirMigrationCommit {
    /// Removes old copies and saved link entries after the new config is durable.
    pub(crate) fn commit(self, data_root: &Path) -> ZevanResult<()> {
        for name in &self.folders {
            let dst = self.new_dir.join(name);
            if !dst.is_dir() {
                return Err(ZevanError::Internal(format!(
                    "migrated directory is missing: {}",
                    dst.display()
                )));
            }
            remove_managed_target(&self.old_dir.join(name))?;
        }
        if self.merged_blobs.is_some() {
            remove_managed_target(&store_blobs_dir(&self.old_dir))?;
        }
        for link in &self.rebuilt_links {
            remove_managed_target(&link.backup_path)?;
        }
        remove_managed_target(&self.staging_dir)?;
        fs::remove_file(journal_path(data_root))?;
        Ok(())
    }

    /// Restores the original payloads and client links before removing the journal.
    pub(crate) fn rollback(self, store: &ZevanStore, data_root: &Path) -> ZevanResult<()> {
        for name in self.folders.iter().rev() {
            let src = self.old_dir.join(name);
            let dst = self.new_dir.join(name);
            if dst.is_dir() {
                if src.is_dir() {
                    remove_managed_target(&dst)?;
                } else {
                    fs::rename(&dst, &src)?;
                }
            } else if !src.is_dir() {
                return Err(ZevanError::Internal(format!(
                    "original migration directory is missing: {}",
                    src.display()
                )));
            }
        }
        if let Some(names) = &self.merged_blobs {
            let dst = store_blobs_dir(&self.new_dir);
            for name in names {
                remove_file_if_present(&dst.join(name))?;
            }
        }

        let mut installs = install_rows_by_id(store)?;
        for link in self.rebuilt_links.iter().rev() {
            if !is_link_entry(&link.backup_path) {
                continue;
            }
            for original in &link.original_rows {
                let record = installs.get_mut(&original.id).ok_or_else(|| {
                    ZevanError::Internal("migration install record is missing".into())
                })?;
                record.mode.clone_from(&original.mode);
                record.fallback_reason.clone_from(&original.fallback_reason);
                record.content_hash.clone_from(&original.content_hash);
                record.installed_at = original.installed_at;
                store.upsert_skill_install(record)?;
            }
            remove_managed_target(&link.target_path)?;
            fs::rename(&link.backup_path, &link.target_path)?;
        }
        remove_managed_target(&self.staging_dir)?;
        if self.created_new_dir {
            match fs::remove_dir(&self.new_dir) {
                Ok(()) => {}
                Err(err)
                    if matches!(
                        err.kind(),
                        ErrorKind::NotFound | ErrorKind::DirectoryNotEmpty
                    ) => {}
                Err(err) => return Err(err.into()),
            }
        }
        fs::remove_file(journal_path(data_root))?;
        Ok(())
    }
}

/// Returns the location of the single pending migration plan.
fn journal_path(data_root: &Path) -> PathBuf {
    data_root.join("skill-store-migration.json")
}

/// Removes a migrated file if it is still present.
fn remove_file_if_present(path: &Path) -> ZevanResult<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.into()),
    }
}

/// Indexes install rows so aliases can be updated together.
fn install_rows_by_id(store: &ZevanStore) -> ZevanResult<HashMap<String, SkillInstallRecord>> {
    Ok(store
        .list_all_skill_installs()?
        .into_iter()
        .map(|row| (row.id.clone(), row))
        .collect())
}

/// Recovers an interrupted migration using the persisted configuration as the commit decision.
pub(crate) fn recover_store_dir_migration(
    store: &ZevanStore,
    data_root: &Path,
    configured_dir: &Path,
) -> ZevanResult<()> {
    let path = journal_path(data_root);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.into()),
    };
    store.ensure_writable()?;
    let pending: StoreDirMigrationCommit = serde_json::from_slice(&bytes)?;
    let configured = comparable_components(&normalize_for_containment(configured_dir)?);
    if configured == comparable_components(&normalize_for_containment(&pending.old_dir)?) {
        pending.rollback(store, data_root)
    } else if configured == comparable_components(&normalize_for_containment(&pending.new_dir)?) {
        pending.commit(data_root)
    } else {
        Err(ZevanError::Conflict(
            "configured skills directory does not match the pending migration".into(),
        ))
    }
}

/// Normalizes a path by canonicalizing its deepest existing ancestor and cleaning tail segments.
fn normalize_for_containment(path: &Path) -> ZevanResult<PathBuf> {
    let mut missing_tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = path;
    loop {
        if cursor.exists() {
            let mut base = fs::canonicalize(cursor)?;
            for seg in missing_tail.iter().rev() {
                base.push(seg);
            }
            return Ok(base);
        }
        let Some(name) = cursor.file_name() else {
            return Ok(path.to_path_buf());
        };
        if name != std::ffi::OsStr::new(".") {
            missing_tail.push(name.to_os_string());
        }
        let Some(parent) = cursor.parent() else {
            return Ok(path.to_path_buf());
        };
        cursor = parent;
    }
}

fn comparable_components(path: &Path) -> Vec<String> {
    let raw = path.to_string_lossy();
    let trimmed = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.into_owned()
    };
    Path::new(&trimmed)
        .components()
        .filter_map(|comp| match comp {
            Component::CurDir => None,
            other => {
                let seg = other.as_os_str().to_string_lossy().to_string();
                if cfg!(windows) {
                    Some(seg.to_ascii_lowercase())
                } else {
                    Some(seg)
                }
            }
        })
        .collect()
}

/// Validates target directory relationships and ensures `new_dir` is safe and writable.
fn validate_and_prepare_target_dir(
    data_root: &Path,
    old_dir: &Path,
    new_dir: &Path,
    home_dir: &Path,
) -> ZevanResult<Option<bool>> {
    if new_dir.exists() && !new_dir.is_dir() {
        return Err(ZevanError::Validation(
            "skills.storeDir must point to a directory, not a file".into(),
        ));
    }

    let old_norm = normalize_for_containment(old_dir)?;
    let new_norm = normalize_for_containment(new_dir)?;
    let root_norm = normalize_for_containment(data_root)?;

    let old_comps = comparable_components(&old_norm);
    let new_comps = comparable_components(&new_norm);
    let root_comps = comparable_components(&root_norm);

    if old_comps == new_comps {
        return Ok(None);
    }
    validate_safe_managed_dir(new_dir, Some(home_dir), Some(data_root))?;
    if new_comps == root_comps {
        return Err(ZevanError::Validation(
            "skills.storeDir cannot be the Zevan root data directory".into(),
        ));
    }
    if new_comps.starts_with(&old_comps) {
        return Err(ZevanError::Validation(
            "skills.storeDir cannot be nested inside the current skills library directory".into(),
        ));
    }
    if old_comps.starts_with(&new_comps) {
        return Err(ZevanError::Validation(
            "skills.storeDir cannot contain the current skills library directory".into(),
        ));
    }

    let existed = new_dir.exists();
    fs::create_dir_all(new_dir).map_err(|err| {
        ZevanError::Validation(format!(
            "skills.storeDir `{}` is not writable: {err}",
            format_posix_path(new_dir)
        ))
    })?;

    let probe = new_dir.join(format!(".zevan-write-probe-{}", generate_uuid_v4()));
    if let Err(err) = fs::write(&probe, b"probe") {
        if !existed {
            let _ = fs::remove_dir(new_dir);
        }
        return Err(ZevanError::Validation(format!(
            "skills.storeDir `{}` is not writable: {err}",
            format_posix_path(new_dir)
        )));
    }
    let _ = fs::remove_file(&probe);

    Ok(Some(!existed))
}

/// Moves a directory, staging and verifying a copy first when rename is unavailable.
fn move_folder(
    src: &Path,
    dst: &Path,
    stage: &Path,
    force_copy_fallback: bool,
    is_blob_dir: bool,
) -> ZevanResult<()> {
    if !force_copy_fallback && fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    if is_blob_dir {
        fs::create_dir(stage)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            if entry.file_type()?.is_file()
                && !entry.file_name().to_string_lossy().starts_with(".tmp-")
            {
                copy_blob(&entry.path(), &stage.join(entry.file_name()))?;
            }
        }
    } else {
        let src_tree = collect_skill_tree(src)?;
        let copied_tree = copy_skill_dir_clean(src, stage)?;
        if copied_tree.content_hash != src_tree.content_hash
            || copied_tree.file_count != src_tree.file_count
            || copied_tree.total_bytes != src_tree.total_bytes
        {
            return Err(ZevanError::Internal(format!(
                "migrated skill verification mismatch for {}",
                src.display()
            )));
        }
    }
    fs::rename(stage, dst)?;
    Ok(())
}

/// Copies and verifies one blob before exposing the destination.
fn copy_blob(src: &Path, staged: &Path) -> ZevanResult<()> {
    fs::copy(src, staged)?;
    if fs::read(src)? != fs::read(staged)? {
        return Err(ZevanError::Internal(format!(
            "migrated blob verification mismatch for {}",
            src.display()
        )));
    }
    Ok(())
}

/// Lists new blob files for a merge and rejects collisions with different bytes.
fn plan_blob_merge(old_blobs: &Path, new_blobs: &Path) -> ZevanResult<Vec<String>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(old_blobs)? {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.starts_with(".tmp-") || !entry.file_type()?.is_file() {
            continue;
        }
        let dst = new_blobs.join(&name);
        match fs::symlink_metadata(&dst) {
            Err(err) if err.kind() == ErrorKind::NotFound => names.push(name),
            Err(err) => return Err(err.into()),
            Ok(meta) if meta.is_file() && fs::read(&dst)? == fs::read(entry.path())? => {}
            Ok(_) => return Err(ZevanError::Conflict(format!("target blob differs: {name}"))),
        }
    }
    Ok(names)
}

/// Validates and stages a store directory migration before config save.
pub(crate) fn prepare_store_dir_migration(
    store: &ZevanStore,
    data_root: &Path,
    old_dir: &Path,
    new_dir: &Path,
    home_dir: &Path,
) -> ZevanResult<Option<StoreDirMigrationCommit>> {
    prepare_store_dir_migration_with_mode(store, data_root, old_dir, new_dir, home_dir, false)
}

/// Persists the complete migration plan before changing any managed folder or link.
fn prepare_store_dir_migration_with_mode(
    store: &ZevanStore,
    data_root: &Path,
    old_dir: &Path,
    new_dir: &Path,
    home_dir: &Path,
    force_copy_fallback: bool,
) -> ZevanResult<Option<StoreDirMigrationCommit>> {
    recover_store_dir_migration(store, data_root, old_dir)?;
    store.ensure_writable()?;
    let Some(created_new_dir) =
        validate_and_prepare_target_dir(data_root, old_dir, new_dir, home_dir)?
    else {
        return Ok(None);
    };
    let pending = plan_migration(store, old_dir, new_dir, home_dir, created_new_dir)?;
    atomic_write(&journal_path(data_root), &serde_json::to_vec(&pending)?)?;

    if let Err(err) = pending.apply(store, force_copy_fallback) {
        pending.rollback(store, data_root)?;
        return Err(err);
    }
    Ok(Some(pending))
}

/// Identifies existing payloads and healthy managed links without changing them.
fn plan_migration(
    store: &ZevanStore,
    old_dir: &Path,
    new_dir: &Path,
    home_dir: &Path,
    created_new_dir: bool,
) -> ZevanResult<StoreDirMigrationCommit> {
    let mut folders = Vec::new();
    let mut payloads = HashMap::new();
    for skill in store.list_skills()? {
        if !old_dir.join(&skill.id).is_dir() {
            continue;
        }
        let dst = new_dir.join(&skill.id);
        if dst.exists() || is_link_entry(&dst) {
            return Err(ZevanError::Conflict(format!(
                "target storeDir already contains directory for skill {}",
                skill.id
            )));
        }
        let old_payload = resolve_skill_payload_dir(old_dir, &skill.id, &skill.dir_name);
        let relative_payload = old_payload.strip_prefix(old_dir).map_err(|err| {
            ZevanError::Internal(format!("cannot find migrated payload path: {err}"))
        })?;
        payloads.insert(
            skill.id.clone(),
            (new_dir.join(relative_payload), old_payload),
        );
        folders.push(skill.id);
    }

    let old_blobs = store_blobs_dir(old_dir);
    let new_blobs = store_blobs_dir(new_dir);
    let merged_blobs = if old_blobs.is_dir() {
        if is_link_entry(&new_blobs) || (new_blobs.exists() && !new_blobs.is_dir()) {
            return Err(ZevanError::Conflict(
                "target storeDir has a redirected or non-directory .blobs entry".into(),
            ));
        }
        if new_blobs.is_dir() {
            Some(plan_blob_merge(&old_blobs, &new_blobs)?)
        } else {
            folders.push(".blobs".into());
            None
        }
    } else {
        None
    };

    let targets = resolve_skill_targets(store, home_dir)?;
    let mut rebuilt_links: Vec<RebuiltLinkInstall> = Vec::new();
    let mut slots = HashMap::<Vec<String>, usize>::new();
    for inst in store.list_all_skill_installs()? {
        let Some((new_lib_dir, old_lib_dir)) = payloads.get(&inst.skill_id) else {
            continue;
        };
        let target_path = resolve_slot_path(Path::new(&inst.target_path));
        if parse_install_mode(&inst.mode) != SkillInstallMode::Link
            || !link_points_to(&target_path, old_lib_dir)
        {
            continue;
        }
        let lookup_id = if inst.target_client_id.trim().is_empty() {
            &inst.target_id
        } else {
            &inst.target_client_id
        };
        let junction_compatible = targets
            .iter()
            .find(|t| t.id == canonical_target_id(lookup_id))
            .is_none_or(|t| t.junction_compatible);

        let original = OriginalLinkRow {
            id: inst.id,
            mode: inst.mode,
            fallback_reason: inst.fallback_reason,
            content_hash: inst.content_hash,
            installed_at: inst.installed_at,
        };
        let slot = comparable_components(&target_path);
        if let Some(&index) = slots.get(&slot) {
            let link = &mut rebuilt_links[index];
            link.junction_compatible &= junction_compatible;
            link.original_rows.push(original);
        } else {
            let backup_path =
                target_path.with_file_name(format!(".zevan-migrate-{}", generate_uuid_v4()));
            slots.insert(slot, rebuilt_links.len());
            rebuilt_links.push(RebuiltLinkInstall {
                target_path,
                backup_path,
                new_lib_dir: new_lib_dir.clone(),
                junction_compatible,
                original_rows: vec![original],
            });
        }
    }

    Ok(StoreDirMigrationCommit {
        old_dir: old_dir.to_path_buf(),
        new_dir: new_dir.to_path_buf(),
        staging_dir: new_dir.join(format!(".zevan-migrate-{}", generate_uuid_v4())),
        created_new_dir,
        folders,
        merged_blobs,
        rebuilt_links,
    })
}

impl StoreDirMigrationCommit {
    /// Applies the journaled moves and updates managed link records.
    fn apply(&self, store: &ZevanStore, force_copy_fallback: bool) -> ZevanResult<()> {
        fs::create_dir(&self.staging_dir)?;
        for name in &self.folders {
            move_folder(
                &self.old_dir.join(name),
                &self.new_dir.join(name),
                &self.staging_dir.join(name),
                force_copy_fallback,
                name == ".blobs",
            )?;
        }
        if let Some(names) = &self.merged_blobs {
            let src = store_blobs_dir(&self.old_dir);
            let dst = store_blobs_dir(&self.new_dir);
            for name in names {
                let stage = self.staging_dir.join(name);
                copy_blob(&src.join(name), &stage)?;
                fs::rename(stage, dst.join(name))?;
            }
        }

        let now = now_unix_secs();
        let mut installs = install_rows_by_id(store)?;
        for link in &self.rebuilt_links {
            if !is_link_entry(&link.target_path) {
                return Err(ZevanError::Conflict(
                    "managed link changed during migration".into(),
                ));
            }
            fs::rename(&link.target_path, &link.backup_path)?;
            let (actual_mode, fallback) = install_skill_target(
                &link.new_lib_dir,
                &link.target_path,
                SkillInstallMode::Link,
                link.junction_compatible,
            )?;

            let hash = collect_skill_tree(&link.new_lib_dir)?.content_hash;
            for original in &link.original_rows {
                let record = installs.get_mut(&original.id).ok_or_else(|| {
                    ZevanError::Internal("migration install record is missing".into())
                })?;
                record.mode = mode_as_str(actual_mode).to_string();
                record.fallback_reason = fallback.map(|r| r.as_str().to_string());
                record.content_hash.clone_from(&hash);
                record.installed_at = now;
                store.upsert_skill_install(record)?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
