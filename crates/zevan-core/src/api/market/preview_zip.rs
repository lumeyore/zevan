//! Zero-disk in-memory ZIP archive scanning and on-demand single-entry reading for market previews

use std::{
    collections::{HashMap, HashSet},
    io::{Cursor, Read},
};

use zip::ZipArchive;

use crate::{
    error::{ZevanError, ZevanResult},
    skills::fs_util::{MAX_TEXT_SNAPSHOT_BYTES, should_ignore_rel_path, validate_skill_rel_path},
};

use super::preview_cache::{
    MAX_PREVIEW_FILES, MarketPreviewFileContent, MarketPreviewFileEntry, decode_preview_file_bytes,
    pick_default_preview_file,
};

const MAX_SCAN_ARCHIVE_ENTRIES: usize = 5000;

/// Result of scanning an in-memory ZIP archive for market skill preview
pub(crate) struct ScannedMemoryZip {
    pub files: Vec<MarketPreviewFileEntry>,
    pub entry_names: HashMap<String, String>,
    pub default_file: Option<String>,
    pub default_content: Option<MarketPreviewFileContent>,
}

struct RawZipEntry {
    raw_name: String,
    norm_path: String,
    size: u64,
}

fn is_zip_symlink(unix_mode: Option<u32>) -> bool {
    unix_mode.is_some_and(|mode| (mode & 0o170000) == 0o120000)
}

fn normalize_zip_entry_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim().replace('\\', "/");
    let stripped = trimmed.trim_start_matches("./");
    if stripped.is_empty() || stripped.ends_with('/') {
        return None;
    }
    let clean = validate_skill_rel_path(stripped).ok()?;
    if clean.split('/').any(|seg| seg == "__MACOSX") || should_ignore_rel_path(&clean) {
        return None;
    }
    Some(clean)
}

/// Detects whether all archive entries sit inside a single top-level wrapper folder
fn detect_single_wrapper_prefix(
    entries: &[RawZipEntry],
    requested_subpath: Option<&str>,
) -> Option<String> {
    if entries.is_empty() {
        return None;
    }
    let mut top_dir: Option<&str> = None;
    for item in entries {
        let Some((first, _rest)) = item.norm_path.split_once('/') else {
            // Root-level file exists; archive has no wrapper folder
            return None;
        };
        match top_dir {
            None => top_dir = Some(first),
            Some(prev) if prev == first => {}
            Some(_) => return None,
        }
    }
    let wrapper = top_dir?;
    if let Some(sub) = requested_subpath {
        let sub_first = sub.split('/').next().unwrap_or("");
        if wrapper.eq_ignore_ascii_case(sub_first) {
            return None;
        }
    }
    Some(wrapper.to_string())
}

/// Caps preview file list deterministically while always retaining `SKILL.md` candidates
pub(crate) fn cap_preview_file_list(files: &mut Vec<MarketPreviewFileEntry>, max_files: usize) {
    files.sort_by(|a, b| a.path.cmp(&b.path));
    if files.len() <= max_files {
        return;
    }
    let mut prioritized = Vec::with_capacity(max_files);
    let mut rest = Vec::with_capacity(files.len());
    for item in files.drain(..) {
        let is_skill_md = !item.is_dir
            && item
                .path
                .rsplit('/')
                .next()
                .is_some_and(|n| n.eq_ignore_ascii_case("SKILL.md"));
        if is_skill_md && prioritized.len() < max_files {
            prioritized.push(item);
        } else {
            rest.push(item);
        }
    }
    let remaining = max_files.saturating_sub(prioritized.len());
    prioritized.extend(rest.into_iter().take(remaining));
    prioritized.sort_by(|a, b| a.path.cmp(&b.path));
    *files = prioritized;
}

/// Scans a ZIP archive strictly in memory, filtering illegal paths and reading the default file
pub(crate) fn scan_zip_bytes_in_memory(
    zip_bytes: &[u8],
    requested_subpath: Option<&str>,
) -> ZevanResult<ScannedMemoryZip> {
    let mut archive = ZipArchive::new(Cursor::new(zip_bytes))
        .map_err(|e| ZevanError::Validation(format!("invalid ZIP archive: {e}")))?;
    if archive.len() > MAX_SCAN_ARCHIVE_ENTRIES {
        return Err(ZevanError::Validation(format!(
            "archive contains too many entries ({} > {MAX_SCAN_ARCHIVE_ENTRIES})",
            archive.len()
        )));
    }

    let mut raw_entries = Vec::new();
    for idx in 0..archive.len() {
        let Ok(entry) = archive.by_index(idx) else {
            continue;
        };
        if entry.is_dir() || is_zip_symlink(entry.unix_mode()) {
            continue;
        }
        let Ok(raw_name) = entry.name() else {
            continue;
        };
        let raw_name = raw_name.into_owned();
        let Some(norm_path) = normalize_zip_entry_path(&raw_name) else {
            continue;
        };
        raw_entries.push(RawZipEntry {
            raw_name,
            norm_path,
            size: entry.size(),
        });
    }

    let wrapper = detect_single_wrapper_prefix(&raw_entries, requested_subpath);
    let mut stripped_entries = Vec::with_capacity(raw_entries.len());
    for item in raw_entries {
        let after_wrapper = match wrapper.as_deref() {
            Some(prefix) => item
                .norm_path
                .strip_prefix(prefix)
                .and_then(|s| s.strip_prefix('/'))
                .unwrap_or(&item.norm_path),
            None => item.norm_path.as_str(),
        };
        let rel = match requested_subpath {
            Some(sub) => {
                let Some(rest) = after_wrapper
                    .strip_prefix(sub)
                    .and_then(|s| s.strip_prefix('/'))
                else {
                    continue;
                };
                rest
            }
            None => after_wrapper,
        };
        if rel.is_empty() {
            continue;
        }
        stripped_entries.push((rel.to_string(), item.raw_name, item.size));
    }

    let mut seen_lower = HashSet::new();
    let mut files = Vec::new();
    let mut all_entry_names = HashMap::new();
    for (rel_path, raw_name, size) in stripped_entries {
        let lower = rel_path.to_ascii_lowercase();
        if !seen_lower.insert(lower) {
            continue;
        }
        all_entry_names.insert(rel_path.clone(), raw_name);
        files.push(MarketPreviewFileEntry {
            path: rel_path,
            size,
            is_dir: false,
        });
    }

    cap_preview_file_list(&mut files, MAX_PREVIEW_FILES);
    let allowed: HashSet<&str> = files.iter().map(|f| f.path.as_str()).collect();
    let entry_names: HashMap<String, String> = all_entry_names
        .into_iter()
        .filter(|(k, _)| allowed.contains(k.as_str()))
        .collect();

    let default_file = pick_default_preview_file(&files);
    let default_content = match default_file.as_deref() {
        Some(path) => match entry_names.get(path) {
            Some(raw_name) => read_zip_entry_from_archive(&mut archive, raw_name, path).ok(),
            None => None,
        },
        None => None,
    };

    Ok(ScannedMemoryZip {
        files,
        entry_names,
        default_file,
        default_content,
    })
}

fn read_zip_entry_from_archive(
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    raw_name: &str,
    rel_path: &str,
) -> ZevanResult<MarketPreviewFileContent> {
    let entry = archive
        .by_name(raw_name)
        .map_err(|_| ZevanError::NotFound(format!("preview file `{rel_path}` not found")))?;
    if entry.is_dir() || is_zip_symlink(entry.unix_mode()) {
        return Err(ZevanError::NotFound(format!(
            "preview file `{rel_path}` not found"
        )));
    }
    let declared_size = entry.size();
    let mut buf = Vec::with_capacity((declared_size as usize).min(MAX_TEXT_SNAPSHOT_BYTES + 1));
    entry
        .take((MAX_TEXT_SNAPSHOT_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| ZevanError::Validation(format!("failed to read preview entry: {e}")))?;
    let truncated =
        buf.len() > MAX_TEXT_SNAPSHOT_BYTES || declared_size > MAX_TEXT_SNAPSHOT_BYTES as u64;
    Ok(decode_preview_file_bytes(
        rel_path.to_string(),
        &buf,
        Some(declared_size),
        truncated,
    ))
}

/// Reads and decodes a single entry directly from in-memory ZIP bytes without touching disk
pub(crate) fn read_zip_entry_in_memory(
    zip_bytes: &[u8],
    raw_name: &str,
    rel_path: &str,
) -> ZevanResult<MarketPreviewFileContent> {
    let mut archive = ZipArchive::new(Cursor::new(zip_bytes))
        .map_err(|e| ZevanError::Validation(format!("invalid ZIP archive: {e}")))?;
    read_zip_entry_from_archive(&mut archive, raw_name, rel_path)
}
