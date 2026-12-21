//! Filesystem path validation, safe directory guards, and atomic swap helpers for skill storage.

use std::{
    fs,
    path::{Component, Path, PathBuf},
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use super::{
    CollectedSkillTree, WINDOWS_RESERVED_NAMES, collect_skill_tree, collect_skill_tree_sanitized,
    is_omitted_snapshot_record, resolve_omitted_version_payload, set_path_executable,
};
use crate::{
    error::{ZevanError, ZevanResult},
    skills::fs_links::{is_link_entry, paths_overlap},
    store::SkillVersionFileRecord,
};

/// Removes a file, link, or directory tree, clearing read-only attributes on `PermissionDenied`.
pub(crate) fn remove_dir_all_force(path: &Path) -> std::io::Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    if is_link_entry(path) {
        return unlink_reparse_entry(path);
    }
    if !meta.is_dir() {
        return remove_file_clearing_readonly(path);
    }
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            remove_dir_all_clearing_readonly(path)
        }
        Err(err) => Err(err),
    }
}

fn unlink_reparse_entry(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        match fs::remove_dir(path) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                let _ = clear_readonly_if_needed(path);
                if fs::remove_dir(path).is_ok() {
                    return Ok(());
                }
            }
            Err(_) => {}
        }
        remove_file_clearing_readonly(path)
    }
    #[cfg(not(windows))]
    {
        remove_file_clearing_readonly(path)
    }
}

fn clear_readonly_if_needed(path: &Path) -> std::io::Result<()> {
    let mut perms = fs::symlink_metadata(path)?.permissions();
    #[cfg(unix)]
    {
        let mode = perms.mode();
        let owner_write = if fs::symlink_metadata(path)?.is_dir() {
            0o700
        } else {
            0o200
        };
        if (mode & owner_write) != owner_write {
            perms.set_mode(mode | owner_write);
            fs::set_permissions(path, perms)?;
        }
    }
    #[cfg(windows)]
    #[expect(
        clippy::permissions_set_readonly_false,
        reason = "Windows read-only file attribute is cleared via set_readonly(false)"
    )]
    if perms.readonly() {
        perms.set_readonly(false);
        fs::set_permissions(path, perms)?;
    }
    Ok(())
}

fn remove_file_clearing_readonly(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            clear_readonly_if_needed(path)?;
            fs::remove_file(path)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn remove_dir_all_clearing_readonly(dir: &Path) -> std::io::Result<()> {
    if is_link_entry(dir) {
        return unlink_reparse_entry(dir);
    }
    let _ = clear_readonly_if_needed(dir);
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    for entry_res in entries {
        let entry = entry_res?;
        let child = entry.path();
        if is_link_entry(&child) {
            unlink_reparse_entry(&child)?;
        } else if entry.file_type()?.is_dir() {
            remove_dir_all_clearing_readonly(&child)?;
        } else {
            remove_file_clearing_readonly(&child)?;
        }
    }
    match fs::remove_dir(dir) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            clear_readonly_if_needed(dir)?;
            fs::remove_dir(dir)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn normalize_managed_dir_lexical(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let unc = raw.starts_with(r"\\?\UNC\") || raw.starts_with(r"\\?\unc\");
    let stripped = if unc {
        format!("//{}", &raw[8..])
    } else {
        raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string()
    };
    let forward = stripped.replace('\\', "/");
    let is_unc = forward.starts_with("//");
    let trimmed = if is_unc {
        forward.trim_end_matches('/')
    } else if forward.len() == 3
        && forward.as_bytes()[0].is_ascii_alphabetic()
        && &forward[1..] == ":/"
    {
        forward.as_str()
    } else if forward == "/" {
        "/"
    } else {
        forward.trim_end_matches('/')
    };
    if trimmed.len() == 2
        && trimmed.as_bytes()[0].is_ascii_alphabetic()
        && trimmed.as_bytes()[1] == b':'
    {
        format!("{trimmed}/")
    } else {
        trimmed.to_string()
    }
}

fn is_dangerous_normalized_dir(norm: &str) -> bool {
    if norm.is_empty() || norm == "/" {
        return true;
    }
    let lower = norm.to_ascii_lowercase();
    if lower.len() == 3 && lower.as_bytes()[0].is_ascii_alphabetic() && &lower[1..] == ":/" {
        return true;
    }
    if lower.starts_with("//") {
        let parts = lower
            .trim_start_matches('/')
            .split('/')
            .filter(|s| !s.is_empty())
            .count();
        if parts <= 2 {
            return true;
        }
    }
    if let Some(after_drive) = lower
        .strip_prefix(|c: char| c.is_ascii_alphabetic())
        .and_then(|s| s.strip_prefix(":/"))
        && matches!(
            after_drive,
            "windows" | "program files" | "program files (x86)" | "programdata"
        )
    {
        return true;
    }
    matches!(
        lower.as_str(),
        "/etc"
            | "/usr"
            | "/bin"
            | "/sbin"
            | "/var"
            | "/system"
            | "/library"
            | "/private/etc"
            | "/private/var"
    )
}

fn same_managed_dir(a: &Path, b: &Path) -> bool {
    let na = normalize_managed_dir_lexical(a);
    let nb = normalize_managed_dir_lexical(b);
    let lexical_eq = if cfg!(any(windows, target_os = "macos")) {
        na.eq_ignore_ascii_case(&nb)
    } else {
        na == nb
    };
    lexical_eq || paths_overlap(a, b)
}

/// Validates that a managed skills storage directory does not point to a root, home, system, or app-data directory.
pub(crate) fn validate_safe_managed_dir(
    path: &Path,
    home_dir: Option<&Path>,
    data_root: Option<&Path>,
) -> ZevanResult<()> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err(ZevanError::Validation(
            "managed directory path cannot be empty".into(),
        ));
    }
    let norm = normalize_managed_dir_lexical(path);
    if is_dangerous_normalized_dir(&norm) {
        return Err(ZevanError::Validation(format!(
            "cannot use root or system directory `{raw}` as skills directory"
        )));
    }
    if path.components().all(|c| {
        matches!(
            c,
            Component::Prefix(_) | Component::RootDir | Component::CurDir
        )
    }) {
        return Err(ZevanError::Validation(format!(
            "cannot use filesystem root `{raw}` as skills directory"
        )));
    }
    if let Some(home) = home_dir
        && same_managed_dir(path, home)
    {
        return Err(ZevanError::Validation(
            "cannot use the user home directory directly as skills directory".into(),
        ));
    }
    if let Some(root) = data_root
        && same_managed_dir(path, root)
    {
        return Err(ZevanError::Validation(
            "cannot use the application data root directly as skills directory".into(),
        ));
    }
    if let Ok(canon) = fs::canonicalize(path) {
        let canon_norm = normalize_managed_dir_lexical(&canon);
        if is_dangerous_normalized_dir(&canon_norm)
            || home_dir.is_some_and(|h| same_managed_dir(&canon, h))
            || data_root.is_some_and(|r| same_managed_dir(&canon, r))
        {
            return Err(ZevanError::Validation(format!(
                "resolved directory `{raw}` points to a protected directory"
            )));
        }
    }
    Ok(())
}

/// Validates a directory name used inside a skill store or client target root.
pub(crate) fn validate_skill_dir_name(raw: &str) -> ZevanResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(ZevanError::Validation(
            "skill directory name must be between 1 and 128 characters".into(),
        ));
    }
    if trimmed == "." || trimmed == ".." {
        return Err(ZevanError::Validation(
            "skill directory name cannot be `.` or `..`".into(),
        ));
    }
    if trimmed.ends_with('.') || trimmed.ends_with(' ') {
        return Err(ZevanError::Validation(
            "skill directory name cannot end with `.` or space".into(),
        ));
    }
    if trimmed.chars().any(|c| {
        c.is_control()
            || matches!(
                c,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
            )
    }) {
        return Err(ZevanError::Validation(format!(
            "skill directory name `{trimmed}` contains illegal characters"
        )));
    }
    let stem = trimmed
        .split('.')
        .next()
        .unwrap_or(trimmed)
        .trim_end_matches(' ');
    if WINDOWS_RESERVED_NAMES
        .iter()
        .any(|reserved| reserved.eq_ignore_ascii_case(stem))
    {
        return Err(ZevanError::Validation(format!(
            "skill directory name `{trimmed}` uses a reserved OS name"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates and normalizes a relative POSIX file path inside a skill directory.
pub(crate) fn validate_skill_rel_path(raw: &str) -> ZevanResult<String> {
    if raw.contains('\0') {
        return Err(ZevanError::Validation(
            "path contains invalid null byte".into(),
        ));
    }
    let replaced = raw.replace('\\', "/");
    if replaced.is_empty() || replaced.starts_with('/') || replaced.ends_with('/') {
        return Err(ZevanError::Validation(format!(
            "invalid relative skill file path `{raw}`"
        )));
    }
    let mut clean_segments = Vec::new();
    for seg in replaced.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.ends_with('.') || seg != seg.trim() {
            return Err(ZevanError::Validation(format!(
                "invalid or forbidden path segment in `{raw}`"
            )));
        }
        if seg
            .chars()
            .any(|c| c.is_control() || matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'))
        {
            return Err(ZevanError::Validation(format!(
                "illegal character in skill file path `{raw}`"
            )));
        }
        let stem = seg.split('.').next().unwrap_or(seg).trim_end_matches(' ');
        if WINDOWS_RESERVED_NAMES
            .iter()
            .any(|reserved| reserved.eq_ignore_ascii_case(stem))
        {
            return Err(ZevanError::Validation(format!(
                "reserved OS name in skill file path `{raw}`"
            )));
        }
        clean_segments.push(seg);
    }
    let candidate = Path::new(&replaced);
    if candidate.is_absolute()
        || candidate.components().any(|c| {
            matches!(
                c,
                Component::ParentDir
                    | Component::RootDir
                    | Component::Prefix(_)
                    | Component::CurDir
            )
        })
    {
        return Err(ZevanError::Validation(format!(
            "path escapes skill directory `{raw}`"
        )));
    }
    Ok(clean_segments.join("/"))
}

fn validate_contained_ancestors(
    canon_root: &Path,
    segments: &[&str],
    rel: &str,
) -> ZevanResult<PathBuf> {
    let mut cur = canon_root.to_path_buf();
    for seg in segments {
        cur.push(seg);
        if fs::symlink_metadata(&cur).is_ok() {
            let canon_seg = fs::canonicalize(&cur).map_err(|_| {
                ZevanError::Validation(format!("dangling or escaping symlink blocked at `{rel}`"))
            })?;
            if !canon_seg.starts_with(canon_root)
                || target_rel_enters_dot_git(canon_root, &canon_seg)
            {
                return Err(ZevanError::Validation(format!(
                    "symlink escape blocked at `{rel}`"
                )));
            }
        }
    }
    Ok(cur)
}

/// Resolves a relative path inside `root` while blocking symlinks and canonical escapes.
pub(crate) fn resolve_contained_path(root: &Path, raw_rel: &str) -> ZevanResult<(String, PathBuf)> {
    let rel = validate_skill_rel_path(raw_rel)?;
    let canon_root = fs::canonicalize(root)?;
    let segments: Vec<&str> = rel.split('/').collect();
    let cur = validate_contained_ancestors(&canon_root, &segments, &rel)?;
    if fs::symlink_metadata(&cur).is_ok() {
        let canon_final = fs::canonicalize(&cur)?;
        if !canon_final.starts_with(&canon_root) {
            return Err(ZevanError::Validation(format!(
                "resolved path escapes skill directory `{rel}`"
            )));
        }
    }
    Ok((rel, cur))
}

/// Resolves a relative leaf path for deletion, verifying all parent ancestors without canonicalizing the leaf itself.
pub(crate) fn resolve_contained_leaf_for_delete(
    root: &Path,
    raw_rel: &str,
) -> ZevanResult<(String, PathBuf)> {
    let rel = validate_skill_rel_path(raw_rel)?;
    let canon_root = fs::canonicalize(root)?;
    let segments: Vec<&str> = rel.split('/').collect();
    let (ancestors, leaf) = segments.split_at(segments.len().saturating_sub(1));
    let mut cur = validate_contained_ancestors(&canon_root, ancestors, &rel)?;
    if let Some(leaf_seg) = leaf.first() {
        cur.push(leaf_seg);
    }
    if target_rel_enters_dot_git(&canon_root, &cur) {
        return Err(ZevanError::Validation(format!(
            "cannot delete protected internal path `{rel}`"
        )));
    }
    Ok((rel, cur))
}

pub(super) fn target_rel_enters_dot_git(canon_root: &Path, canon_target: &Path) -> bool {
    let Ok(rel) = canon_target.strip_prefix(canon_root) else {
        return true;
    };
    rel.components().any(|c| c.as_os_str() == ".git")
}

/// Tracks a staged replacement until the filesystem and database operations resolve.
pub(crate) struct DirectorySwap {
    live: PathBuf,
    staged: PathBuf,
    backup: PathBuf,
    old_moved: bool,
    new_live: bool,
}

impl DirectorySwap {
    /// Constructs an exchange whose staging and recovery paths are on the destination volume.
    pub(crate) fn new(live: PathBuf, staged: PathBuf, backup: PathBuf) -> Self {
        Self {
            live,
            staged,
            backup,
            old_moved: false,
            new_live: false,
        }
    }

    /// Moves the old entry aside and publishes the staged entry.
    pub(crate) fn apply(
        &mut self,
        rename: &mut impl FnMut(&Path, &Path) -> std::io::Result<()>,
        verify_original: impl FnOnce(Option<&Path>) -> ZevanResult<()>,
    ) -> ZevanResult<()> {
        match fs::symlink_metadata(&self.live) {
            Ok(_) => {
                rename(&self.live, &self.backup)?;
                self.old_moved = true;
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err.into()),
        }
        verify_original(self.old_moved.then_some(&self.backup))?;
        self.require_empty_slot()?;
        rename(&self.staged, &self.live)?;
        self.new_live = true;
        Ok(())
    }

    /// Restores the original entry and identifies any retained recovery path on failure.
    pub(crate) fn rollback(
        &mut self,
        rename: &mut impl FnMut(&Path, &Path) -> std::io::Result<()>,
    ) -> Result<(), String> {
        let result = (|| -> std::io::Result<()> {
            if self.new_live {
                rename(&self.live, &self.staged)?;
                self.new_live = false;
            }
            if self.old_moved {
                self.require_empty_slot()?;
                rename(&self.backup, &self.live)?;
                self.old_moved = false;
            }
            Ok(())
        })();
        result.map_err(|err| {
            let mut message = format!("could not restore `{}`: {err}", self.live.display());
            if self.old_moved {
                message.push_str(&format!(
                    "; original entry retained at `{}`",
                    self.backup.display()
                ));
            }
            message
        })
    }

    /// Discards the previous entry after the caller commits the corresponding metadata.
    pub(crate) fn finish(self) {
        if self.old_moved {
            let _ = remove_dir_all_force(&self.backup);
        }
    }

    /// Ensures the destination still has space for the entry being moved into it.
    fn require_empty_slot(&self) -> std::io::Result<()> {
        match fs::symlink_metadata(&self.live) {
            Ok(_) => Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "the destination slot is occupied",
            )),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err),
        }
    }
}

impl Drop for DirectorySwap {
    fn drop(&mut self) {
        let _ = remove_dir_all_force(&self.staged);
    }
}

/// Retains the original error and formats any incomplete filesystem compensation.
pub(crate) fn report_swap_failure(error: ZevanError, failures: Vec<String>) -> ZevanError {
    if failures.is_empty() {
        return error;
    }
    ZevanError::Internal(format!(
        "{error}; rollback incomplete: {}",
        failures.join("; ")
    ))
}

fn swap_staged_dir<T>(
    staging: &Path,
    dst: &Path,
    commit: impl FnOnce() -> ZevanResult<T>,
) -> ZevanResult<T> {
    let bak = dst.with_file_name(format!(".bak_{}", uuid::Uuid::new_v4().simple()));
    let mut swap = DirectorySwap::new(dst.to_path_buf(), staging.to_path_buf(), bak);
    let mut rename = |from: &Path, to: &Path| fs::rename(from, to);
    match swap.apply(&mut rename, |_| Ok(())).and_then(|()| commit()) {
        Ok(value) => {
            swap.finish();
            Ok(value)
        }
        Err(err) => {
            let failures = swap.rollback(&mut rename).err().into_iter().collect();
            Err(report_swap_failure(err, failures))
        }
    }
}

/// Stages original file bytes and commits metadata while the previous directory is recoverable.
pub(crate) fn stage_collected_tree_into_with<T>(
    tree: &CollectedSkillTree,
    dst: &Path,
    commit: impl FnOnce() -> ZevanResult<T>,
) -> ZevanResult<T> {
    let parent = dst
        .parent()
        .ok_or_else(|| ZevanError::Validation("invalid skill destination path".into()))?;
    fs::create_dir_all(parent)?;
    let staging = parent.join(format!(".staging_{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&staging)?;

    let write_res: ZevanResult<()> = (|| {
        for f in &tree.files {
            let (_, target) = resolve_contained_path(&staging, &f.rel_path)?;
            if let Some(p) = target.parent() {
                fs::create_dir_all(p)?;
            }
            fs::write(&target, &f.bytes)?;
            set_path_executable(&target, f.is_executable)?;
        }
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = remove_dir_all_force(&staging);
        return Err(err);
    }
    swap_staged_dir(&staging, dst, commit)
}

/// Copies a skill directory cleanly via atomic swap without preserving external symlinks or runtime junk.
pub(crate) fn copy_skill_dir_clean(src: &Path, dst: &Path) -> ZevanResult<CollectedSkillTree> {
    let tree = collect_skill_tree(src)?;
    stage_collected_tree_into_with(&tree, dst, || Ok(()))?;
    Ok(tree)
}

/// Copies a skill directory via atomic swap while stripping dangling or escaping symlinks, returning their paths.
#[cfg_attr(
    not(test),
    expect(
        dead_code,
        reason = "Storage primitive preserved alongside copy_skill_dir_sanitized_tree"
    )
)]
pub(crate) fn copy_skill_dir_sanitized(src: &Path, dst: &Path) -> ZevanResult<Vec<String>> {
    let tree = collect_skill_tree_sanitized(src)?;
    stage_collected_tree_into_with(&tree, dst, || Ok(()))?;
    Ok(tree.skipped_symlinks)
}

/// Copies a skill directory via atomic swap while stripping bad symlinks, returning the collected tree.
pub(crate) fn copy_skill_dir_sanitized_tree(
    src: &Path,
    dst: &Path,
) -> ZevanResult<CollectedSkillTree> {
    let tree = collect_skill_tree_sanitized(src)?;
    stage_collected_tree_into_with(&tree, dst, || Ok(()))?;
    Ok(tree)
}

/// Writes snapshot version files back into `dst` via two-phase atomic swap after resolving omitted assets.
#[cfg(test)]
pub(crate) fn write_version_files_to_dir(
    store_dir: &Path,
    dst: &Path,
    files: &[SkillVersionFileRecord],
) -> ZevanResult<()> {
    restore_version_files_with(store_dir, dst, files, || Ok(()))
}

/// Stages snapshot files and preserves the previous directory until the metadata commit succeeds.
pub(crate) fn restore_version_files_with<T>(
    store_dir: &Path,
    dst: &Path,
    files: &[SkillVersionFileRecord],
    commit: impl FnOnce() -> ZevanResult<T>,
) -> ZevanResult<T> {
    let parent = dst
        .parent()
        .ok_or_else(|| ZevanError::Validation("invalid skill library directory path".into()))?;
    fs::create_dir_all(parent)?;
    let staging = parent.join(format!(".staging_{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&staging)?;

    let write_res: ZevanResult<()> = (|| {
        for f in files {
            let (_, target) = resolve_contained_path(&staging, &f.rel_path)?;
            if let Some(p) = target.parent() {
                fs::create_dir_all(p)?;
            }
            if is_omitted_snapshot_record(f) {
                let bytes = resolve_omitted_version_payload(store_dir, dst, f)?;
                fs::write(&target, &bytes)?;
            } else {
                fs::write(&target, &f.content_blob)?;
            }
            set_path_executable(&target, f.is_executable)?;
        }
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = remove_dir_all_force(&staging);
        return Err(err);
    }
    swap_staged_dir(&staging, dst, commit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_directory_failed_compensation_keeps_the_original() {
        let tmp = tempfile::tempdir().unwrap();
        let live = tmp.path().join("live");
        let staged = tmp.path().join("staged");
        fs::create_dir(&live).unwrap();
        fs::write(live.join("old"), b"original").unwrap();
        fs::create_dir(&staged).unwrap();
        fs::write(staged.join("new"), b"replacement").unwrap();

        let error = swap_staged_dir(&staged, &live, || -> ZevanResult<()> {
            fs::create_dir(&staged)?;
            fs::write(staged.join("occupied"), b"occupied")?;
            Err(ZevanError::Storage("injected commit failure".into()))
        })
        .unwrap_err()
        .to_string();
        let recovery = fs::read_dir(tmp.path())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with(".bak_")
            })
            .unwrap();
        assert!(error.contains("injected commit failure"));
        assert!(error.contains("could not restore"));
        assert!(error.contains(&recovery.display().to_string()));
        assert_eq!(fs::read(recovery.join("old")).unwrap(), b"original");
        assert_eq!(fs::read(live.join("new")).unwrap(), b"replacement");
    }
}
