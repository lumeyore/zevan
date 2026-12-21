//! Safe filesystem operations for skill storage, links, archives, trash, and Git exclude files.

mod safety;

use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use self::safety::target_rel_enters_dot_git;
pub(crate) use self::safety::*;

use crate::{
    error::{ZevanError, ZevanResult},
    secret::sha256_hex,
    skills::fs_links::is_link_entry,
    store::{SkillVersionFileRecord, SkillVersionRecord},
};

pub(crate) const MAX_SINGLE_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_SNAPSHOT_BLOB_BYTES: u64 = 64 * 1024 * 1024;
pub(crate) const MAX_TEXT_SNAPSHOT_BYTES: usize = 1024 * 1024;
pub(crate) const BLOBS_DIR_NAME: &str = ".blobs";

const IGNORED_DIR_NAMES: &[&str] = &[
    ".blobs",
    ".git",
    "__pycache__",
    "__pypackages__",
    "node_modules",
    ".venv",
    ".pytest_cache",
    ".mypy_cache",
];

const IGNORED_FILE_NAMES: &[&str] = &[".DS_Store", "Thumbs.db", "desktop.ini"];

pub(super) const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Clone)]
pub(crate) struct CollectedSkillFile {
    pub rel_path: String,
    pub content_hash: String,
    pub is_binary: bool,
    pub is_too_large: bool,
    pub is_executable: bool,
    pub size_bytes: u64,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub(crate) struct CollectedSkillTree {
    pub files: Vec<CollectedSkillFile>,
    pub content_hash: String,
    pub total_bytes: u64,
    pub file_count: usize,
    pub skipped_symlinks: Vec<String>,
}

/// Returns whether a directory segment is runtime junk excluded from hashing, copying, and snapshots.
pub(crate) fn is_ignored_dir_name(name: &str) -> bool {
    IGNORED_DIR_NAMES.contains(&name)
}

/// Returns whether a filename is OS junk excluded from skill trees.
pub(crate) fn is_ignored_junk_file_name(name: &str) -> bool {
    IGNORED_FILE_NAMES
        .iter()
        .any(|f| f.eq_ignore_ascii_case(name))
}

/// Returns whether a normalized relative POSIX path falls inside an ignored directory or OS junk file.
pub(crate) fn should_ignore_rel_path(rel_posix: &str) -> bool {
    let mut parts = rel_posix.split('/').filter(|s| !s.is_empty()).peekable();
    while let Some(seg) = parts.next() {
        if is_ignored_dir_name(seg) {
            return true;
        }
        if parts.peek().is_none() && is_ignored_junk_file_name(seg) {
            return true;
        }
    }
    false
}

/// Returns whether bytes represent binary data (NUL byte or invalid UTF-8).
pub(crate) fn is_binary_bytes(bytes: &[u8]) -> bool {
    bytes.contains(&0) || std::str::from_utf8(bytes).is_err()
}

/// Returns whether a truncated file prefix represents binary data while ignoring an incomplete trailing UTF-8 sequence.
pub(crate) fn is_binary_prefix_bytes(prefix: &[u8]) -> bool {
    if prefix.contains(&0) {
        return true;
    }
    match std::str::from_utf8(prefix) {
        Ok(_) => false,
        Err(err) => err.error_len().is_some(),
    }
}

/// Hashes skill file contents with CRLF normalized to LF for text files.
pub(crate) fn hash_skill_file_bytes(bytes: &[u8], is_binary: bool) -> String {
    if is_binary || !bytes.contains(&b'\r') {
        return sha256_hex(bytes);
    }
    let mut normalized = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
            normalized.push(b'\n');
            i += 2;
        } else {
            normalized.push(bytes[i]);
            i += 1;
        }
    }
    sha256_hex(&normalized)
}

/// Returns whether a regular file metadata carries any Unix executable bit.
pub(crate) fn is_path_executable(meta: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        false
    }
}

/// Applies or clears Unix executable permission bits on `path`.
pub(crate) fn set_path_executable(path: &Path, executable: bool) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        if !executable {
            return Ok(());
        }
        let mut perms = fs::metadata(path)?.permissions();
        let mode = perms.mode();
        perms.set_mode(mode | ((mode & 0o444) >> 2));
        fs::set_permissions(path, perms)
    }
    #[cfg(not(unix))]
    {
        let _ = (path, executable);
        Ok(())
    }
}

/// Locates `SKILL.md` in a directory case-insensitively, preferring exact uppercase `SKILL.md`.
pub(crate) fn find_skill_md_path(skill_dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(skill_dir).ok()?;
    let mut fallback: Option<PathBuf> = None;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(s) = name.to_str() else {
            continue;
        };
        if s == "SKILL.md" && entry.path().is_file() {
            return Some(entry.path());
        }
        if fallback.is_none() && s.eq_ignore_ascii_case("SKILL.md") && entry.path().is_file() {
            fallback = Some(entry.path());
        }
    }
    fallback
}

/// Returns the canonical `<store_dir>/<skill_id>/<dir_name>` payload path for multi-variant or non-ID skills.
pub(crate) fn canonical_skill_payload_dir(
    store_dir: &Path,
    skill_id: &str,
    dir_name: &str,
) -> PathBuf {
    store_dir.join(skill_id).join(dir_name)
}

/// Returns the preferred payload layout: flat `<store_dir>/<skill_id>` when `skill_id == dir_name`, otherwise `<store_dir>/<skill_id>/<dir_name>`.
pub(crate) fn preferred_skill_payload_dir(
    store_dir: &Path,
    skill_id: &str,
    dir_name: &str,
) -> PathBuf {
    if skill_id == dir_name {
        store_dir.join(skill_id)
    } else {
        canonical_skill_payload_dir(store_dir, skill_id, dir_name)
    }
}

/// Resolves an existing skill payload folder, supporting flat `<id>/`, nested `<id>/<slug>/`, and legacy fallback children.
pub(crate) fn resolve_skill_payload_dir(
    store_dir: &Path,
    skill_id: &str,
    dir_name: &str,
) -> PathBuf {
    let container = store_dir.join(skill_id);
    let canonical = canonical_skill_payload_dir(store_dir, skill_id, dir_name);
    if skill_id == dir_name {
        if find_skill_md_path(&container).is_some() {
            return container;
        }
        if find_skill_md_path(&canonical).is_some() {
            return canonical;
        }
    } else if find_skill_md_path(&canonical).is_some() || canonical.is_dir() {
        return canonical;
    } else if find_skill_md_path(&container).is_some() {
        return container;
    }
    if let Ok(entries) = fs::read_dir(&container) {
        let mut first_skill_child: Option<PathBuf> = None;
        for entry in entries.flatten() {
            if entry
                .file_name()
                .to_str()
                .is_some_and(|n| n.starts_with('.'))
            {
                continue;
            }
            let p = entry.path();
            if !p.is_dir() || find_skill_md_path(&p).is_none() {
                continue;
            }
            if entry
                .file_name()
                .to_str()
                .is_some_and(|n| n.eq_ignore_ascii_case(dir_name))
            {
                return p;
            }
            if first_skill_child.is_none() {
                first_skill_child = Some(p);
            }
        }
        if let Some(child) = first_skill_child {
            return child;
        }
    }
    preferred_skill_payload_dir(store_dir, skill_id, dir_name)
}

/// Formats a path with forward slashes and strips Windows verbatim `\\?\` prefixes.
pub(crate) fn format_posix_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let stripped = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!("//{unc}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.into_owned()
    };
    stripped.replace('\\', "/")
}

/// Normalizes slashes and verbatim prefixes into a native Windows path string.
#[cfg(any(windows, test))]
pub(crate) fn format_windows_native_path(raw: &str) -> String {
    let trimmed = raw.trim();
    let replaced = trimmed.replace('/', r"\");
    let unprefixed = if let Some(unc) = replaced
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| replaced.strip_prefix(r"\\?\unc\"))
    {
        format!(r"\\{unc}")
    } else if let Some(rest) = replaced.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        replaced
    };
    let bytes = unprefixed.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\' {
        let trimmed_tail = unprefixed.trim_end_matches('\\');
        if trimmed_tail.len() == 2 {
            format!("{trimmed_tail}\\")
        } else {
            trimmed_tail.to_string()
        }
    } else if let Some(rest) = unprefixed.strip_prefix(r"\\") {
        let trimmed_rest = rest.trim_end_matches('\\');
        format!(r"\\{trimmed_rest}")
    } else {
        unprefixed
    }
}

/// Strips Windows verbatim prefixes into a clean OS path for native tools.
pub(crate) fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    {
        PathBuf::from(format_windows_native_path(&raw))
    }
    #[cfg(not(windows))]
    {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            PathBuf::from(format!(r"\\{unc}"))
        } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
            PathBuf::from(rest)
        } else {
            path.to_path_buf()
        }
    }
}

/// Validates an internal skill identifier (`[A-Za-z0-9_-]`, 1..=96 chars).
pub(crate) fn validate_skill_id(id: &str) -> ZevanResult<()> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 96 {
        return Err(ZevanError::Validation(
            "skill ID must be between 1 and 96 characters".into(),
        ));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(ZevanError::Validation(format!(
            "invalid skill ID `{trimmed}`"
        )));
    }
    Ok(())
}

/// Reads and hashes all non-ignored files inside a skill directory deterministically, blocking bad symlinks.
pub(crate) fn collect_skill_tree(root: &Path) -> ZevanResult<CollectedSkillTree> {
    collect_skill_tree_inner(root, false, usize::MAX, u64::MAX, MAX_SINGLE_FILE_BYTES)
}

/// Reads and hashes all non-ignored files inside a skill directory while recording and skipping bad symlinks.
pub(crate) fn collect_skill_tree_sanitized(root: &Path) -> ZevanResult<CollectedSkillTree> {
    collect_skill_tree_inner(root, true, usize::MAX, u64::MAX, MAX_SINGLE_FILE_BYTES)
}

/// Collects skill files within explicit file count, total byte, and single-file byte budgets.
pub(crate) fn collect_skill_tree_with_limits(
    root: &Path,
    max_files: usize,
    max_bytes: u64,
    max_single_file_bytes: u64,
) -> ZevanResult<CollectedSkillTree> {
    collect_skill_tree_inner(root, false, max_files, max_bytes, max_single_file_bytes)
}

/// Copies a skill directory cleanly via atomic swap using an explicit per-file byte limit.
pub(crate) fn copy_skill_dir_clean_with_limit(
    src: &Path,
    dst: &Path,
    max_single_file_bytes: u64,
) -> ZevanResult<CollectedSkillTree> {
    let tree = collect_skill_tree_with_limits(src, usize::MAX, u64::MAX, max_single_file_bytes)?;
    stage_collected_tree_into_with(&tree, dst, || Ok(()))?;
    Ok(tree)
}

/// Measures the total uncompressed size of non-ignored files in a skill directory via metadata only.
pub(crate) fn measure_skill_uncompressed_bytes(dir: &Path) -> ZevanResult<u64> {
    if !dir.exists() {
        return Err(ZevanError::NotFound(format!(
            "skill directory not found: {}",
            format_posix_path(dir)
        )));
    }
    let canon_root = fs::canonicalize(dir)?;
    let mut total_bytes = 0u64;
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
        let entry = entry_res
            .map_err(|e| ZevanError::Validation(format!("failed to scan skill directory: {e}")))?;
        let path = entry.path();
        if path == canon_root {
            continue;
        }
        let Ok(rel) = path.strip_prefix(&canon_root) else {
            return Err(ZevanError::Validation(
                "skill entry escaped root directory".into(),
            ));
        };
        let rel_posix = format_posix_path(rel);
        if should_ignore_rel_path(&rel_posix) {
            continue;
        }
        if entry.path_is_symlink() || is_link_entry(path) {
            let Ok(canon_link) = fs::canonicalize(path) else {
                continue;
            };
            if !canon_link.starts_with(&canon_root)
                || target_rel_enters_dot_git(&canon_root, &canon_link)
                || canon_link.is_dir()
                || entry.file_type().is_dir()
            {
                continue;
            }
            let meta = fs::metadata(&canon_link)?;
            total_bytes = total_bytes.saturating_add(meta.len());
            continue;
        }
        if entry.file_type().is_dir() {
            continue;
        }
        let meta = entry
            .metadata()
            .map_err(|e| ZevanError::Validation(format!("failed to stat skill file: {e}")))?;
        total_bytes = total_bytes.saturating_add(meta.len());
    }
    Ok(total_bytes)
}

fn collect_skill_tree_inner(
    root: &Path,
    skip_bad_symlinks: bool,
    max_files: usize,
    mut remaining_bytes: u64,
    max_single_file_bytes: u64,
) -> ZevanResult<CollectedSkillTree> {
    if !root.exists() {
        return Err(ZevanError::NotFound(format!(
            "skill directory not found: {}",
            format_posix_path(root)
        )));
    }
    let canon_root = fs::canonicalize(root)?;
    let mut files = Vec::new();
    let mut skipped_symlinks = Vec::new();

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
        let entry = entry_res
            .map_err(|e| ZevanError::Validation(format!("failed to scan skill directory: {e}")))?;
        let path = entry.path();
        if path == canon_root {
            continue;
        }
        let Ok(rel) = path.strip_prefix(&canon_root) else {
            return Err(ZevanError::Validation(
                "skill entry escaped root directory".into(),
            ));
        };
        let rel_posix = format_posix_path(rel);
        if should_ignore_rel_path(&rel_posix) {
            continue;
        }
        if entry.path_is_symlink() || is_link_entry(path) {
            let Ok(canon_link) = fs::canonicalize(path) else {
                if skip_bad_symlinks {
                    skipped_symlinks.push(rel_posix);
                    continue;
                }
                return Err(ZevanError::Validation(format!(
                    "dangling symlink blocked: `{rel_posix}`"
                )));
            };
            if !canon_link.starts_with(&canon_root)
                || target_rel_enters_dot_git(&canon_root, &canon_link)
            {
                if skip_bad_symlinks {
                    skipped_symlinks.push(rel_posix);
                    continue;
                }
                return Err(ZevanError::Validation(format!(
                    "symlink escape blocked: `{rel_posix}`"
                )));
            }
            if canon_link.is_dir() || entry.file_type().is_dir() {
                continue;
            }
        }
        if entry.file_type().is_dir() {
            continue;
        }

        if files.len() >= max_files {
            return Err(ZevanError::Validation(
                "archive contains too many entries".into(),
            ));
        }
        let file = fs::File::open(path)?;
        let meta = file.metadata()?;
        let is_executable = is_path_executable(&meta);
        let limit = remaining_bytes.min(max_single_file_bytes);
        validate_skill_read_size(&rel_posix, meta.len(), limit, max_single_file_bytes)?;
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        file.take(limit + 1).read_to_end(&mut bytes)?;
        validate_skill_read_size(&rel_posix, bytes.len() as u64, limit, max_single_file_bytes)?;
        remaining_bytes -= bytes.len() as u64;
        let is_binary = is_binary_bytes(&bytes);
        let is_too_large = bytes.len() > MAX_TEXT_SNAPSHOT_BYTES;
        let file_hash = hash_skill_file_bytes(&bytes, is_binary);
        files.push(CollectedSkillFile {
            rel_path: rel_posix,
            content_hash: file_hash,
            is_binary,
            is_too_large,
            is_executable,
            size_bytes: bytes.len() as u64,
            bytes,
        });
    }

    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    skipped_symlinks.sort();
    let mut tree_hasher = Sha256::new();
    let mut total_bytes = 0u64;
    for f in &files {
        total_bytes = total_bytes.saturating_add(f.size_bytes);
        tree_hasher.update(b"F\0");
        tree_hasher.update(f.rel_path.as_bytes());
        tree_hasher.update(b"\0");
        tree_hasher.update(f.content_hash.as_bytes());
        tree_hasher.update(b"\0");
    }
    let digest = tree_hasher.finalize();
    let mut content_hash = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut content_hash, "{b:02x}");
    }
    let file_count = files.len();

    Ok(CollectedSkillTree {
        files,
        content_hash,
        total_bytes,
        file_count,
        skipped_symlinks,
    })
}

fn validate_skill_read_size(
    rel_path: &str,
    size: u64,
    limit: u64,
    max_single_file_bytes: u64,
) -> ZevanResult<()> {
    if size > limit {
        let message = if limit < max_single_file_bytes {
            "archive uncompressed size exceeds safety limit".into()
        } else {
            format!(
                "skill file `{rel_path}` exceeds {} MB limit",
                max_single_file_bytes / (1024 * 1024)
            )
        };
        return Err(ZevanError::Validation(message));
    }
    Ok(())
}

/// Computes only the deterministic SHA-256 hash of a skill directory.
pub(crate) fn compute_dir_content_hash(root: &Path) -> ZevanResult<String> {
    Ok(collect_skill_tree(root)?.content_hash)
}

/// Returns the content-addressed blob cache directory under `store_dir`.
pub(crate) fn store_blobs_dir(store_dir: &Path) -> PathBuf {
    store_dir.join(BLOBS_DIR_NAME)
}

fn is_valid_blob_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

const RAW_BLOB_PREFIX: &str = "raw-";

/// Reads an external payload only if it has the recorded size.
fn read_snapshot_bytes(path: &Path, size: u64) -> Option<Vec<u8>> {
    let file = fs::File::open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() != size || size > MAX_SNAPSHOT_BLOB_BYTES {
        return None;
    }
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(size + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 == size).then_some(bytes)
}

/// Publishes exact snapshot bytes atomically and refreshes the GC grace period on reuse.
fn write_snapshot_blob(blob_path: &Path, bytes: &[u8]) -> ZevanResult<()> {
    if read_snapshot_bytes(blob_path, bytes.len() as u64).as_deref() == Some(bytes) {
        if let Ok(file) = fs::File::options().write(true).open(blob_path) {
            let _ = file.set_modified(std::time::SystemTime::now());
        }
        return Ok(());
    }
    let blobs_dir = blob_path
        .parent()
        .ok_or_else(|| ZevanError::Validation("missing snapshot cache directory".into()))?;
    fs::create_dir_all(blobs_dir)?;
    let tmp = blobs_dir.join(format!(".tmp-{}", crate::secret::generate_uuid_v4()));
    if let Err(err) = fs::write(&tmp, bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(err.into());
    }
    if let Err(err) = fs::rename(&tmp, blob_path) {
        let _ = fs::remove_file(&tmp);
        return Err(err.into());
    }
    Ok(())
}

/// Returns whether a snapshot file record omits its inline payload from SQLite.
pub(crate) fn is_omitted_snapshot_record(rec: &SkillVersionFileRecord) -> bool {
    rec.blob_key.is_some()
        || ((rec.is_binary || rec.size_bytes > MAX_TEXT_SNAPSHOT_BYTES as i64)
            && rec.content_blob.is_empty())
}

/// Resolves an omitted binary or oversized payload from live disk or `.blobs`, failing clearly if absent.
pub(crate) fn resolve_omitted_version_payload(
    store_dir: &Path,
    dst: &Path,
    rec: &SkillVersionFileRecord,
) -> ZevanResult<Vec<u8>> {
    let size = rec.size_bytes.max(0) as u64;
    let key = rec.blob_key.as_deref().unwrap_or(&rec.content_hash);
    let raw_hash = key.strip_prefix(RAW_BLOB_PREFIX);
    let valid_key = match rec.blob_key {
        Some(_) => raw_hash.is_some_and(is_valid_blob_hash),
        None => is_valid_blob_hash(key),
    };
    if valid_key && rec.size_bytes > 0 {
        let verify = |bytes: &[u8]| match raw_hash {
            Some(hash) => sha256_hex(bytes) == hash,
            None => {
                is_binary_bytes(bytes) == rec.is_binary
                    && hash_skill_file_bytes(bytes, rec.is_binary) == rec.content_hash
            }
        };
        let blob_path = store_blobs_dir(store_dir).join(key);
        if let Some(bytes) = read_snapshot_bytes(&blob_path, size).filter(|bytes| verify(bytes)) {
            return Ok(bytes);
        }
        if dst.is_dir()
            && let Ok((_, live_src)) = resolve_contained_path(dst, &rec.rel_path)
            && let Some(bytes) = read_snapshot_bytes(&live_src, size).filter(|bytes| verify(bytes))
        {
            // A shared legacy address may contain the correct bytes for another snapshot
            if raw_hash.is_some() || !blob_path.exists() {
                let _ = write_snapshot_blob(&blob_path, &bytes);
            }
            return Ok(bytes);
        }
    }
    let short_hash: String = key.chars().take(12).collect();
    Err(ZevanError::Validation(format!(
        "cannot restore `{}`: binary or oversized asset payload ({short_hash}) is missing or invalid on disk and in cache",
        rec.rel_path
    )))
}

/// Converts a collected skill tree into SQLite version records and caches omitted assets under `.blobs`.
pub(crate) fn build_version_snapshot_records(
    store_dir: &Path,
    skill_id: &str,
    version_num: i64,
    trigger: &str,
    note: Option<&str>,
    now: i64,
    tree: &CollectedSkillTree,
) -> ZevanResult<(SkillVersionRecord, Vec<SkillVersionFileRecord>)> {
    let blobs_dir = store_blobs_dir(store_dir);
    let version_id = format!("ver_{}", uuid::Uuid::new_v4().simple());
    let mut files = Vec::with_capacity(tree.files.len());
    for f in &tree.files {
        let external = f.is_binary || f.is_too_large;
        let blob_key = (f.is_too_large && !f.is_binary)
            .then(|| format!("{RAW_BLOB_PREFIX}{}", sha256_hex(&f.bytes)));
        if external {
            let key = blob_key.as_deref().unwrap_or(&f.content_hash);
            if !is_valid_blob_hash(key.strip_prefix(RAW_BLOB_PREFIX).unwrap_or(key)) {
                return Err(ZevanError::Validation("invalid snapshot blob key".into()));
            }
            write_snapshot_blob(&blobs_dir.join(key), &f.bytes)?;
        }
        files.push(SkillVersionFileRecord {
            rel_path: f.rel_path.clone(),
            content_hash: f.content_hash.clone(),
            is_binary: f.is_binary,
            is_executable: f.is_executable,
            size_bytes: f.size_bytes as i64,
            // Omit binary and oversized blobs from SQLite so `zevan.db` stays compact
            content_blob: if external {
                Vec::new()
            } else {
                f.bytes.clone()
            },
            blob_key,
        });
    }
    let header = SkillVersionRecord {
        id: version_id,
        skill_id: skill_id.to_string(),
        version_num,
        trigger: trigger.to_string(),
        note: note.map(String::from),
        content_hash: tree.content_hash.clone(),
        file_count: tree.file_count as i64,
        total_bytes: tree.total_bytes as i64,
        created_at: now,
    };
    Ok((header, files))
}

/// RAII temporary directory automatically deleted on drop for non-test skill operations.
pub(crate) struct ScopedTempDir(PathBuf);

impl ScopedTempDir {
    /// Creates a unique directory under the OS temp root using the given prefix.
    pub(crate) fn new(prefix: &str) -> ZevanResult<Self> {
        let dir =
            std::env::temp_dir().join(format!("{prefix}-{}", crate::secret::generate_uuid_v4()));
        fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }

    /// Returns the underlying temporary directory path.
    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for ScopedTempDir {
    fn drop(&mut self) {
        let _ = remove_dir_all_force(&self.0);
    }
}

#[cfg(test)]
mod tests;
