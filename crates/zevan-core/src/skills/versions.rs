//! Safe library file workbench and automatic version history diff/rollback.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
    sync::LazyLock,
    time::{Duration, SystemTime},
};

use parking_lot::Mutex;
use walkdir::WalkDir;

use crate::{
    error::{ZevanError, ZevanResult},
    skills::{
        diff::{SkillFileDiff, compare_collected_file_sets},
        frontmatter::extract_frontmatter_from_files,
        fs_links::{assert_not_category_dir, is_link_entry, link_points_to},
        fs_util::{
            CollectedSkillFile, MAX_TEXT_SNAPSHOT_BYTES, build_version_snapshot_records,
            collect_skill_tree, collect_skill_tree_sanitized, format_posix_path,
            is_ignored_dir_name, is_ignored_junk_file_name, resolve_skill_payload_dir,
            restore_version_files_with, should_ignore_rel_path, store_blobs_dir,
        },
        git_exclude::same_install_slot,
        registry::SkillTargetKind,
    },
    store::{
        SkillContentUpdate, SkillVersionFileRecord, SkillVersionRecord, ZevanStore, now_unix_secs,
    },
};

mod files;

pub(crate) use files::{
    ExternalSkillWriteCtx, WorkbenchFileContent, delete_library_skill_file,
    read_library_skill_file, read_workbench_file_bounded, save_library_skill_file,
    write_external_skill_file,
};

pub(crate) const BLOB_GC_DEFAULT_GRACE_SECS: u64 = 600;

/// Measures total deduplicated bytes of regular non-temporary files under `<store_dir>/.blobs`.
pub(crate) fn measure_skill_blobs_bytes(store_dir: &Path) -> u64 {
    let blobs_dir = store_blobs_dir(store_dir);
    let Ok(dir_meta) = fs::symlink_metadata(&blobs_dir) else {
        return 0;
    };
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() || is_link_entry(&blobs_dir) {
        return 0;
    }
    let Ok(entries) = fs::read_dir(&blobs_dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if name.starts_with(".tmp-") {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() || is_link_entry(&path) {
            continue;
        }
        total = total.saturating_add(meta.len());
    }
    total
}

/// Removes orphaned `.blobs` entries no longer referenced by any version snapshot, respecting a grace period.
pub(crate) fn gc_orphan_skill_blobs(store: &ZevanStore, skills_root: &Path) -> ZevanResult<usize> {
    gc_orphan_skill_blobs_with_grace(
        store,
        skills_root,
        Duration::from_secs(BLOB_GC_DEFAULT_GRACE_SECS),
    )
}

/// Removes orphaned `.blobs` entries older than `min_age` that are unreferenced by SQLite snapshots.
/// The caller holds exclusive skill storage access across the reference scan and deletions.
pub(crate) fn gc_orphan_skill_blobs_with_grace(
    store: &ZevanStore,
    skills_root: &Path,
    min_age: Duration,
) -> ZevanResult<usize> {
    let (removed, _) = gc_orphan_skill_blobs_with_grace_stats(store, skills_root, min_age)?;
    Ok(removed as usize)
}

/// Removes orphaned `.blobs` entries older than `min_age` that are unreferenced by SQLite snapshots,
/// returning `(removed_count, freed_blob_bytes)`.
/// The caller holds exclusive skill storage access across the reference scan and deletions.
pub(crate) fn gc_orphan_skill_blobs_with_grace_stats(
    store: &ZevanStore,
    skills_root: &Path,
    min_age: Duration,
) -> ZevanResult<(u64, u64)> {
    store.ensure_writable()?;
    let blobs_dir = store_blobs_dir(skills_root);
    let Ok(dir_meta) = fs::symlink_metadata(&blobs_dir) else {
        return Ok((0, 0));
    };
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() || is_link_entry(&blobs_dir) {
        return Ok((0, 0));
    }
    let referenced: HashSet<String> = store.list_referenced_skill_blob_hashes()?;
    let now = SystemTime::now();
    let mut removed = 0u64;
    let mut freed_bytes = 0u64;
    for entry in fs::read_dir(&blobs_dir)?.flatten() {
        let path = entry.path();
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if name.starts_with(".tmp-") || referenced.contains(&name) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() || is_link_entry(&path) {
            continue;
        }
        if !min_age.is_zero()
            && let Ok(modified) = meta.modified()
            && now.duration_since(modified).is_ok_and(|age| age < min_age)
        {
            continue;
        }
        let file_len = meta.len();
        if fs::remove_file(&path).is_ok() {
            removed += 1;
            freed_bytes = freed_bytes.saturating_add(file_len);
        }
    }
    Ok((removed, freed_bytes))
}

const MAX_STAT_CACHE_ENTRIES: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
struct SkillDirStatFingerprint {
    file_count: usize,
    dir_count: usize,
    total_bytes: u64,
    max_mtime_ns: u128,
    path_xor: u64,
}

#[derive(Debug, Clone)]
struct CachedSkillDiskStat {
    content_hash: String,
    stat: SkillDirStatFingerprint,
}

static SKILL_DISK_STAT_CACHE: LazyLock<Mutex<HashMap<String, CachedSkillDiskStat>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn fnv1a_entry_hash(rel_posix: &str, is_dir: bool, size: u64, mtime_ns: u128) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    let mut mix = |bytes: &[u8]| {
        for &b in bytes {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x100000001b3);
        }
    };
    mix(rel_posix.as_bytes());
    mix(&[u8::from(is_dir)]);
    mix(&size.to_le_bytes());
    mix(&mtime_ns.to_le_bytes());
    h
}

fn collect_skill_stat_fingerprint(root: &Path) -> Option<SkillDirStatFingerprint> {
    let canon_root = fs::canonicalize(root).ok()?;
    let mut file_count = 0usize;
    let mut dir_count = 0usize;
    let mut total_bytes = 0u64;
    let mut max_mtime_ns = 0u128;
    let mut path_xor = 0u64;

    let walker = WalkDir::new(&canon_root).follow_links(false).into_iter();
    for entry_res in walker.filter_entry(|entry| {
        if entry.depth() == 0 || entry.path_is_symlink() {
            return true;
        }
        let Some(name) = entry.file_name().to_str() else {
            return true;
        };
        if entry.file_type().is_dir() {
            !is_ignored_dir_name(name)
        } else {
            !is_ignored_junk_file_name(name)
        }
    }) {
        let entry = entry_res.ok()?;
        let path = entry.path();
        if entry.path_is_symlink() || is_link_entry(path) {
            return None;
        }
        let rel = path.strip_prefix(&canon_root).ok()?;
        let rel_posix = format_posix_path(rel);
        if !rel_posix.is_empty() && should_ignore_rel_path(&rel_posix) {
            continue;
        }
        let meta = entry.metadata().ok()?;
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        max_mtime_ns = max_mtime_ns.max(mtime_ns);
        let is_dir = meta.is_dir();
        let size = if is_dir { 0 } else { meta.len() };
        if is_dir {
            dir_count += 1;
        } else {
            file_count += 1;
            total_bytes = total_bytes.saturating_add(size);
        }
        path_xor ^= fnv1a_entry_hash(&rel_posix, is_dir, size, mtime_ns);
    }

    Some(SkillDirStatFingerprint {
        file_count,
        dir_count,
        total_bytes,
        max_mtime_ns,
        path_xor,
    })
}

fn stat_cache_key(payload_dir: &Path, skill_id: &str) -> String {
    format!("{}::{skill_id}", format_posix_path(payload_dir))
}

/// Returns whether the live disk stat fingerprint matches the last verified `content_hash`.
pub(crate) fn is_skill_disk_stat_cached(
    payload_dir: &Path,
    skill_id: &str,
    db_content_hash: &str,
) -> bool {
    let Some(stat) = collect_skill_stat_fingerprint(payload_dir) else {
        return false;
    };
    let key = stat_cache_key(payload_dir, skill_id);
    let guard = SKILL_DISK_STAT_CACHE.lock();
    guard
        .get(&key)
        .is_some_and(|cached| cached.content_hash == db_content_hash && cached.stat == stat)
}

/// Records the current disk stat fingerprint and verified `content_hash` in memory.
pub(crate) fn record_skill_disk_stat_cache(payload_dir: &Path, skill_id: &str, content_hash: &str) {
    let Some(stat) = collect_skill_stat_fingerprint(payload_dir) else {
        return;
    };
    let key = stat_cache_key(payload_dir, skill_id);
    let mut guard = SKILL_DISK_STAT_CACHE.lock();
    if guard.len() >= MAX_STAT_CACHE_ENTRIES && !guard.contains_key(&key) {
        guard.clear();
    }
    guard.insert(
        key,
        CachedSkillDiskStat {
            content_hash: content_hash.to_string(),
            stat,
        },
    );
}

fn version_files_to_collected(records: Vec<SkillVersionFileRecord>) -> Vec<CollectedSkillFile> {
    records
        .into_iter()
        .map(|f| CollectedSkillFile {
            rel_path: f.rel_path,
            content_hash: f.content_hash,
            is_binary: f.is_binary,
            is_too_large: (f.size_bytes.max(0) as usize) > MAX_TEXT_SNAPSHOT_BYTES,
            is_executable: f.is_executable,
            size_bytes: f.size_bytes.max(0) as u64,
            bytes: f.content_blob,
        })
        .collect()
}

/// Computes unified line-level diffs comparing a saved snapshot against either another snapshot or live disk files.
pub(crate) fn diff_skill_version(
    store: &ZevanStore,
    store_dir: &Path,
    skill_id: &str,
    target_version_id: &str,
    against_version_id: Option<&str>,
) -> ZevanResult<(SkillVersionRecord, Vec<SkillFileDiff>)> {
    let target = store
        .get_skill_version(skill_id, target_version_id)?
        .ok_or_else(|| ZevanError::NotFound(format!("version `{target_version_id}` not found")))?;

    let target_files = version_files_to_collected(store.get_skill_version_files(&target.id)?);
    let base_files = if let Some(base_id) = against_version_id {
        let base_ver = store
            .get_skill_version(skill_id, base_id)?
            .ok_or_else(|| ZevanError::NotFound(format!("version `{base_id}` not found")))?;
        version_files_to_collected(store.get_skill_version_files(&base_ver.id)?)
    } else {
        let skill = store
            .get_skill(skill_id)?
            .ok_or_else(|| ZevanError::NotFound(format!("skill `{skill_id}` not found")))?;
        collect_skill_tree(&resolve_skill_payload_dir(
            store_dir,
            &skill.id,
            &skill.dir_name,
        ))?
        .files
    };

    let diffs = compare_collected_file_sets(&base_files, &target_files);
    Ok((target, diffs))
}

/// Restores a recorded snapshot onto disk after verifying omitted assets and saving a `pre_restore` backup when live files differ from the latest snapshot.
pub(crate) fn restore_skill_version(
    store: &ZevanStore,
    store_dir: &Path,
    skill_id: &str,
    target_version_id: &str,
) -> ZevanResult<(SkillVersionRecord, SkillVersionRecord)> {
    store.ensure_writable()?;
    let skill = store
        .get_skill(skill_id)?
        .ok_or_else(|| ZevanError::NotFound(format!("skill `{skill_id}` not found")))?;
    let target = store
        .get_skill_version(skill_id, target_version_id)?
        .ok_or_else(|| ZevanError::NotFound(format!("version `{target_version_id}` not found")))?;
    let target_files = store.get_skill_version_files(&target.id)?;
    let library_dir = resolve_skill_payload_dir(store_dir, &skill.id, &skill.dir_name);
    let latest_version = store.list_skill_versions(skill_id)?.into_iter().next();

    let now = now_unix_secs();
    let mut pre_restore = if library_dir.is_dir() {
        let tree = collect_skill_tree_sanitized(&library_dir)?;
        let matches_latest = latest_version
            .as_ref()
            .is_some_and(|latest| latest.content_hash == tree.content_hash);
        if matches_latest {
            None
        } else {
            let note = format!("Backup before restoring v{}", target.version_num);
            Some(build_version_snapshot_records(
                store_dir,
                skill_id,
                0,
                "pre_restore",
                Some(&note),
                now,
                &tree,
            )?)
        }
    } else {
        None
    };

    let restored_ver = restore_version_files_with(store_dir, &library_dir, &target_files, || {
        let restored_tree = collect_skill_tree(&library_dir)?;
        let fm = extract_frontmatter_from_files(&restored_tree.files);
        let display_name = match fm.name.filter(|s| !s.trim().is_empty()) {
            Some(name) if name == skill.dir_name && !skill.display_name.is_empty() => {
                skill.display_name.clone()
            }
            Some(name) => name,
            None => skill.dir_name.clone(),
        };
        let restore_note = format!("Restored v{}", target.version_num);
        let (mut version, files) = build_version_snapshot_records(
            store_dir,
            skill_id,
            0,
            "restore",
            Some(&restore_note),
            now,
            &restored_tree,
        )?;
        store.update_skill_content_and_add_versions(
            &SkillContentUpdate {
                id: skill_id,
                display_name: &display_name,
                description: fm.description.as_deref().unwrap_or_default(),
                content_hash: &restored_tree.content_hash,
                updated_at: now,
            },
            pre_restore
                .as_mut()
                .map(|(version, files)| (version, files.as_slice())),
            &mut version,
            &files,
        )?;
        Ok(version)
    })?;
    record_skill_disk_stat_cache(&library_dir, skill_id, &restored_ver.content_hash);

    let pre_restore_backup = pre_restore
        .map(|(version, _)| version)
        .or(latest_version)
        .unwrap_or(target);
    Ok((pre_restore_backup, restored_ver))
}

fn is_valid_snapshot_blob_key(key: &str) -> bool {
    let hex = key.strip_prefix("raw-").unwrap_or(key);
    hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn remove_unreferenced_snapshot_blobs(store_dir: &Path, blob_keys: &[String]) {
    if blob_keys.is_empty() {
        return;
    }
    let blobs_dir = store_blobs_dir(store_dir);
    if !blobs_dir.is_dir() {
        return;
    }
    let Ok(canon_blobs) = fs::canonicalize(&blobs_dir) else {
        return;
    };
    for key in blob_keys {
        if !is_valid_snapshot_blob_key(key) {
            continue;
        }
        let candidate = canon_blobs.join(key);
        let Ok(meta) = fs::symlink_metadata(&candidate) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() || is_link_entry(&candidate) {
            continue;
        }
        let Ok(canon_file) = fs::canonicalize(&candidate) else {
            continue;
        };
        if canon_file.parent() != Some(canon_blobs.as_path()) {
            continue;
        }
        if let Err(err) = fs::remove_file(&canon_file)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!(
                path = %canon_file.display(),
                %err,
                "could not remove unreferenced skill version blob"
            );
        }
    }
}

/// Deletes a single historical snapshot record and cleans up any unreferenced snapshot blobs without touching live files.
pub(crate) fn delete_skill_version(
    store: &ZevanStore,
    store_dir: &Path,
    skill_id: &str,
    version_selector: &str,
) -> ZevanResult<SkillVersionRecord> {
    store.ensure_writable()?;
    let (deleted, unreferenced_blobs) = store.delete_skill_version(skill_id, version_selector)?;
    remove_unreferenced_snapshot_blobs(store_dir, &unreferenced_blobs);
    Ok(deleted)
}

/// Records an arbitrary snapshot of current library files prior to destructive operations such as upstream pull.
pub(crate) fn record_pre_update_snapshot(
    store: &ZevanStore,
    store_dir: &Path,
    skill_id: &str,
    trigger: &str,
    note: &str,
) -> ZevanResult<SkillVersionRecord> {
    store.ensure_writable()?;
    let skill = store
        .get_skill(skill_id)?
        .ok_or_else(|| ZevanError::NotFound(format!("skill `{skill_id}` not found")))?;
    let tree = collect_skill_tree(&resolve_skill_payload_dir(
        store_dir,
        &skill.id,
        &skill.dir_name,
    ))?;
    let now = now_unix_secs();
    let (mut ver, ver_files) =
        build_version_snapshot_records(store_dir, skill_id, 0, trigger, Some(note), now, &tree)?;
    store.record_skill_version_next_num(&mut ver, &ver_files)?;
    Ok(ver)
}

/// Target coordinates for capturing a pre-overwrite backup snapshot
pub(in crate::skills) struct OverwriteSnapshotTarget<'a> {
    pub skill_id: &'a str,
    pub library_dir: &'a Path,
    pub lib_hash: &'a str,
    pub collision_path: &'a Path,
    pub target_kind: SkillTargetKind,
    pub norm_target_id: &'a str,
    pub norm_client_id: &'a str,
}

/// Captures a pre-overwrite snapshot when an existing target directory differs from the library
pub(in crate::skills) fn capture_overwrite_snapshot_if_needed(
    store: &ZevanStore,
    store_dir: &Path,
    target: &OverwriteSnapshotTarget<'_>,
) -> ZevanResult<Option<String>> {
    if same_install_slot(target.library_dir, target.collision_path)
        || link_points_to(target.collision_path, target.library_dir)
        || !target.collision_path.is_dir()
    {
        return Ok(None);
    }
    assert_not_category_dir(target.collision_path)?;
    let existing_tree = collect_skill_tree_sanitized(target.collision_path)?;
    if existing_tree.content_hash == target.lib_hash || existing_tree.files.is_empty() {
        return Ok(None);
    }
    let note = format_overwrite_backup_note(
        target.target_kind,
        target.norm_target_id,
        target.norm_client_id,
    );
    let now = now_unix_secs();
    let (mut ver, ver_files) = build_version_snapshot_records(
        store_dir,
        target.skill_id,
        0,
        "pre_restore",
        Some(&note),
        now,
        &existing_tree,
    )?;
    store.record_skill_version_next_num(&mut ver, &ver_files)?;
    Ok(Some(ver.id))
}

fn format_overwrite_backup_note(
    target_kind: SkillTargetKind,
    norm_target_id: &str,
    norm_client_id: &str,
) -> String {
    match target_kind {
        SkillTargetKind::Project => {
            format!("overwrite_backup:project:{norm_target_id}:{norm_client_id}")
        }
        SkillTargetKind::Shared | SkillTargetKind::Client => {
            format!("overwrite_backup:{norm_target_id}")
        }
    }
}

#[cfg(test)]
mod tests;
