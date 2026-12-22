//! Filesystem identity and collision detection for skill installation slots.

use std::{
    fs,
    path::{Path, PathBuf},
};

use crate::{
    error::{ZevanError, ZevanResult},
    skills::fs_links::{resolve_slot_path, same_target_slot},
};

/// Compares directory entries without dereferencing the final link.
pub(in crate::skills) fn same_install_slot(a: &Path, b: &Path) -> bool {
    if cfg!(not(any(windows, target_os = "macos"))) {
        return same_target_slot(a, b);
    }
    let a = resolve_slot_path(a);
    let b = resolve_slot_path(b);
    if a == b {
        return true;
    }
    let (Some(parent), Some(a_name), Some(b_name)) = (a.parent(), a.file_name(), b.file_name())
    else {
        return false;
    };
    if b.parent() != Some(parent) || !same_entry_identity(&a, &b) {
        return false;
    }
    let Ok(entries) = fs::read_dir(parent) else {
        return false;
    };
    let mut exact = 0;
    for entry in entries {
        let Ok(entry) = entry else {
            return false;
        };
        let name = entry.file_name();
        if name == a_name || name == b_name {
            exact += 1;
        }
    }
    exact < 2
}

/// Resolves existing directories and compares links by their unchanged stored target.
#[cfg(windows)]
fn same_entry_identity(a: &Path, b: &Path) -> bool {
    use crate::skills::fs_links::is_link_entry;

    if !is_link_entry(a) && !is_link_entry(b) {
        return fs::canonicalize(a)
            .is_ok_and(|canonical| fs::canonicalize(b).as_ref().ok() == Some(&canonical));
    }
    let case_key = |path: &Path| {
        path.file_name()
            .map(|name| name.to_string_lossy().to_uppercase())
    };
    let key = case_key(a);
    if key != case_key(b)
        || !fs::read_link(a).is_ok_and(|target| fs::read_link(b).as_ref().ok() == Some(&target))
    {
        return false;
    }
    a.parent()
        .and_then(|parent| fs::read_dir(parent).ok())
        .is_some_and(|entries| {
            entries
                .filter_map(Result::ok)
                .filter(|entry| case_key(&entry.path()) == key)
                .count()
                == 1
        })
}

/// Compares Unix device and inode identifiers without following a leaf symlink.
#[cfg(not(windows))]
fn same_entry_identity(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;

    match (fs::symlink_metadata(a), fs::symlink_metadata(b)) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => false,
    }
}

/// Finds the actual directory entry, preferring physical matches to case-only candidates.
pub(in crate::skills) fn find_install_collision(target: &Path) -> ZevanResult<Option<PathBuf>> {
    let (Some(parent), Some(name)) = (target.parent(), target.file_name()) else {
        return Ok(None);
    };
    let entries = match fs::read_dir(parent) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    let occupied = fs::symlink_metadata(target).is_ok();
    let mut alternatives = Vec::new();
    for entry in entries {
        let entry = entry?;
        let spelling = entry.file_name();
        if spelling == name || (occupied && same_install_slot(&entry.path(), target)) {
            return Ok(Some(entry.path()));
        }
        if spelling.eq_ignore_ascii_case(name) {
            alternatives.push(entry.path());
        }
    }
    if occupied {
        return Ok(Some(target.to_path_buf()));
    }
    match alternatives.len() {
        0 => Ok(None),
        1 => Ok(alternatives.pop()),
        _ => Err(ZevanError::Conflict(format!(
            "multiple case variants block skill target `{}`",
            target.display()
        ))),
    }
}
