//! Per-request physical-slot caches and process-wide bounded stat cache for skill scanning.

use std::{
    collections::HashMap,
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    sync::{
        LazyLock,
        atomic::{AtomicU64, Ordering},
    },
    time::UNIX_EPOCH,
};

use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::{
    config::ConfigSnapshot,
    error::{ZevanError, ZevanResult},
    skills::{
        frontmatter::{
            SkillFrontmatter, SkillSecurityWarning, extract_frontmatter_from_files,
            parse_skill_frontmatter, scan_skill_security,
        },
        fs_links::is_link_entry,
        fs_util::{
            CollectedSkillFile, CollectedSkillTree, MAX_SINGLE_FILE_BYTES, MAX_TEXT_SNAPSHOT_BYTES,
            find_skill_md_path, format_posix_path, hash_skill_file_bytes, is_binary_bytes,
            is_ignored_dir_name, is_ignored_junk_file_name, is_path_executable,
            should_ignore_rel_path, strip_verbatim_prefix,
        },
        install_health::SkillScopeIndex,
        registry::ResolvedSkillTarget,
        semantic_diff::{compute_semantic_content_hash, is_recognized_magpie_metadata_file},
        versions::is_skill_disk_stat_cached,
    },
    store::{SkillInstallRecord, SkillRecord},
};

const MAX_EXTERNAL_STAT_CACHE_ENTRIES: usize = 1024;
const EVICT_EXTERNAL_STAT_BATCH: usize = 256;

static EXTERNAL_STAT_CLOCK: AtomicU64 = AtomicU64::new(1);
static EXTERNAL_SKILL_STAT_CACHE: LazyLock<Mutex<HashMap<String, CachedExternalSkillEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
static TEST_EXTERNAL_FILE_OPENS: LazyLock<Mutex<HashMap<String, usize>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
#[cfg(test)]
static TEST_EXTERNAL_STAT_HITS: LazyLock<Mutex<HashMap<String, usize>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Controls how deeply an external skill directory is inspected during scanning.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::skills) enum SummaryScanTier {
    Light,
    ContentHash,
    FullSummary,
}

/// Borrowed per-scan lookup tables shared across roots within one scan request.
pub(in crate::skills) struct ScanRootContext<'a> {
    pub library_skills: &'a [SkillRecord],
    pub store_dir: &'a Path,
    pub installs: &'a [SkillInstallRecord],
    pub targets: &'a [ResolvedSkillTarget],
    pub scope_index: &'a SkillScopeIndex,
    pub snapshot: &'a ConfigSnapshot,
}

/// Lightweight metadata extracted from one sanitized skill tree without retaining file contents.
#[derive(Debug, Clone)]
pub(in crate::skills) struct ScannedSkillSummary {
    pub content_hash: String,
    pub semantic_hash: String,
    pub canonical_path: Option<String>,
    pub max_mtime_secs: Option<i64>,
    pub has_skipped_symlinks: bool,
    pub file_count: usize,
    pub total_bytes: u64,
    pub display_name: Option<String>,
    pub description: String,
    pub warnings: Vec<SkillSecurityWarning>,
}

impl ScannedSkillSummary {
    /// Extracts hashes, frontmatter fields, and security warnings from `tree` at `root_path`
    pub(in crate::skills) fn from_tree_at_path(
        tree: &CollectedSkillTree,
        root_path: &Path,
    ) -> Self {
        let fm = extract_frontmatter_from_files(&tree.files);
        let mut warnings = scan_skill_security(&tree.files);
        warnings.extend(skipped_symlink_warnings(&tree.skipped_symlinks));
        let canonical_path = fs::canonicalize(root_path)
            .ok()
            .map(|p| format_posix_path(&strip_verbatim_prefix(&p)));
        Self {
            content_hash: tree.content_hash.clone(),
            semantic_hash: compute_semantic_content_hash(&tree.files),
            canonical_path,
            max_mtime_secs: None,
            has_skipped_symlinks: !tree.skipped_symlinks.is_empty(),
            file_count: tree.file_count,
            total_bytes: tree.total_bytes,
            display_name: fm.name.filter(|s| !s.trim().is_empty()),
            description: fm.description.unwrap_or_default(),
            warnings,
        }
    }
}

fn mtime_ns_to_opt_secs(mtime_ns: u128) -> Option<i64> {
    let secs = mtime_ns / 1_000_000_000;
    (secs > 0).then(|| i64::try_from(secs).unwrap_or(i64::MAX))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ExternalSkillStatFingerprint {
    file_count: usize,
    dir_count: usize,
    total_bytes: u64,
    max_mtime_ns: u128,
    path_xor: u64,
}

#[derive(Debug, Clone)]
struct CachedExternalSkillEntry {
    fingerprint: ExternalSkillStatFingerprint,
    canonical_path: String,
    file_count: usize,
    total_bytes: u64,
    has_skipped_symlinks: bool,
    display_name: Option<String>,
    description: String,
    content_hash: Option<String>,
    semantic_hash: Option<String>,
    warnings: Option<Vec<SkillSecurityWarning>>,
    last_used: u64,
}

impl CachedExternalSkillEntry {
    fn satisfies(&self, tier: SummaryScanTier) -> bool {
        match tier {
            SummaryScanTier::Light => true,
            SummaryScanTier::ContentHash => {
                self.content_hash.is_some() && self.semantic_hash.is_some()
            }
            SummaryScanTier::FullSummary => {
                self.content_hash.is_some()
                    && self.semantic_hash.is_some()
                    && self.warnings.is_some()
            }
        }
    }

    fn to_summary(&self, tier: SummaryScanTier) -> ScannedSkillSummary {
        ScannedSkillSummary {
            content_hash: self.content_hash.clone().unwrap_or_default(),
            semantic_hash: if tier == SummaryScanTier::Light {
                String::new()
            } else {
                self.semantic_hash.clone().unwrap_or_default()
            },
            canonical_path: Some(self.canonical_path.clone()),
            max_mtime_secs: mtime_ns_to_opt_secs(self.fingerprint.max_mtime_ns),
            has_skipped_symlinks: self.has_skipped_symlinks,
            file_count: self.file_count,
            total_bytes: self.total_bytes,
            display_name: self.display_name.clone(),
            description: self.description.clone(),
            warnings: if tier == SummaryScanTier::FullSummary {
                self.warnings.clone().unwrap_or_default()
            } else {
                Vec::new()
            },
        }
    }
}

struct StatWalkItem {
    rel_posix: String,
    path: PathBuf,
    is_executable: bool,
    size_bytes: u64,
}

struct StatWalkPlan {
    cache_key: String,
    canonical_path: String,
    fingerprint: ExternalSkillStatFingerprint,
    files: Vec<StatWalkItem>,
    skipped_symlinks: Vec<String>,
    total_bytes: u64,
    skill_md_idx: Option<usize>,
}

fn cache_key_from_canon_root(canon_root: &Path) -> String {
    let stripped = strip_verbatim_prefix(canon_root);
    let mut posix = format_posix_path(&stripped);
    while posix.ends_with('/') && posix.len() > 1 {
        posix.pop();
    }
    if cfg!(any(windows, target_os = "macos")) {
        posix.to_ascii_lowercase()
    } else {
        posix
    }
}

fn target_rel_enters_dot_git(canon_root: &Path, canon_target: &Path) -> bool {
    let Ok(rel) = canon_target.strip_prefix(canon_root) else {
        return true;
    };
    rel.components().any(|c| c.as_os_str() == ".git")
}

fn fnv1a_stat_hash(rel_posix: &str, kind_tag: u8, size: u64, mtime_ns: u128, is_exec: bool) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    let mut mix = |bytes: &[u8]| {
        for &b in bytes {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x100000001b3);
        }
    };
    mix(rel_posix.as_bytes());
    mix(&[kind_tag, u8::from(is_exec)]);
    mix(&size.to_le_bytes());
    mix(&mtime_ns.to_le_bytes());
    h
}

fn meta_mtime_ns(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn record_symlink_stat(
    path: &Path,
    rel_posix: &str,
    kind_tag: u8,
    max_mtime_ns: &mut u128,
    path_xor: &mut u64,
) {
    let mtime = fs::symlink_metadata(path)
        .map(|m| meta_mtime_ns(&m))
        .unwrap_or(0);
    *max_mtime_ns = (*max_mtime_ns).max(mtime);
    *path_xor ^= fnv1a_stat_hash(rel_posix, kind_tag, 0, mtime, false);
}

fn walk_skill_stat_plan(root: &Path) -> ZevanResult<StatWalkPlan> {
    let canon_root = fs::canonicalize(root).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            ZevanError::NotFound(format!(
                "skill directory not found: {}",
                format_posix_path(root)
            ))
        } else {
            ZevanError::Io(err)
        }
    })?;
    let cache_key = cache_key_from_canon_root(&canon_root);
    let canonical_path = format_posix_path(&strip_verbatim_prefix(&canon_root));
    let mut files = Vec::new();
    let mut skipped_symlinks = Vec::new();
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
        let is_dir_ft = entry.file_type().is_dir();
        let is_link = entry.path_is_symlink() || (is_dir_ft && is_link_entry(path));
        if is_link {
            let Ok(canon_link) = fs::canonicalize(path) else {
                record_symlink_stat(path, &rel_posix, 2, &mut max_mtime_ns, &mut path_xor);
                skipped_symlinks.push(rel_posix);
                continue;
            };
            if !canon_link.starts_with(&canon_root)
                || target_rel_enters_dot_git(&canon_root, &canon_link)
            {
                record_symlink_stat(path, &rel_posix, 2, &mut max_mtime_ns, &mut path_xor);
                skipped_symlinks.push(rel_posix);
                continue;
            }
            if canon_link.is_dir() || entry.file_type().is_dir() {
                dir_count += 1;
                record_symlink_stat(path, &rel_posix, 1, &mut max_mtime_ns, &mut path_xor);
                continue;
            }
        } else if entry.file_type().is_dir() {
            dir_count += 1;
            let mtime = entry.metadata().map(|m| meta_mtime_ns(&m)).unwrap_or(0);
            max_mtime_ns = max_mtime_ns.max(mtime);
            path_xor ^= fnv1a_stat_hash(&rel_posix, 1, 0, mtime, false);
            continue;
        }

        let meta = if is_link {
            fs::metadata(path)?
        } else {
            entry
                .metadata()
                .map_err(|e| ZevanError::Validation(format!("failed to stat skill file: {e}")))?
        };
        let size_bytes = meta.len();
        let is_executable = is_path_executable(&meta);
        let mtime = meta_mtime_ns(&meta);
        max_mtime_ns = max_mtime_ns.max(mtime);
        total_bytes = total_bytes.saturating_add(size_bytes);
        path_xor ^= fnv1a_stat_hash(&rel_posix, 0, size_bytes, mtime, is_executable);
        files.push(StatWalkItem {
            rel_posix,
            path: path.to_path_buf(),
            is_executable,
            size_bytes,
        });
    }

    files.sort_by(|a, b| a.rel_posix.cmp(&b.rel_posix));
    skipped_symlinks.sort();
    let skill_md_idx = files
        .iter()
        .position(|f| f.rel_posix == "SKILL.md")
        .or_else(|| {
            files
                .iter()
                .position(|f| f.rel_posix.eq_ignore_ascii_case("SKILL.md"))
        });

    let fingerprint = ExternalSkillStatFingerprint {
        file_count: files.len(),
        dir_count,
        total_bytes,
        max_mtime_ns,
        path_xor,
    };

    Ok(StatWalkPlan {
        cache_key,
        canonical_path,
        fingerprint,
        files,
        skipped_symlinks,
        total_bytes,
        skill_md_idx,
    })
}

fn skipped_symlink_warnings(skipped: &[String]) -> Vec<SkillSecurityWarning> {
    skipped
        .iter()
        .map(|s| SkillSecurityWarning {
            severity: "warning".into(),
            category: "symlink_escape".into(),
            code: "symlink_escape".into(),
            file_path: s.clone(),
            line: 0,
            message: format!("Skipped escaping or dangling symlink `{s}`"),
            excerpt: s.clone(),
        })
        .collect()
}

fn read_external_stat_cache(
    key: &str,
    fingerprint: &ExternalSkillStatFingerprint,
) -> Option<CachedExternalSkillEntry> {
    let mut guard = EXTERNAL_SKILL_STAT_CACHE.lock();
    let entry = guard.get_mut(key)?;
    if &entry.fingerprint != fingerprint {
        return None;
    }
    entry.last_used = EXTERNAL_STAT_CLOCK.fetch_add(1, Ordering::Relaxed);
    Some(entry.clone())
}

fn upsert_external_stat_cache(key: String, mut entry: CachedExternalSkillEntry) {
    entry.last_used = EXTERNAL_STAT_CLOCK.fetch_add(1, Ordering::Relaxed);
    let mut guard = EXTERNAL_SKILL_STAT_CACHE.lock();
    if let Some(prev) = guard.get(&key)
        && prev.fingerprint == entry.fingerprint
    {
        if entry.content_hash.is_none() {
            entry.content_hash = prev.content_hash.clone();
        }
        if entry.semantic_hash.is_none() {
            entry.semantic_hash = prev.semantic_hash.clone();
        }
        if entry.warnings.is_none() {
            entry.warnings = prev.warnings.clone();
        }
    }
    if !guard.contains_key(&key) && guard.len() >= MAX_EXTERNAL_STAT_CACHE_ENTRIES {
        let mut ages: Vec<(u64, String)> = guard
            .iter()
            .map(|(k, v)| (v.last_used, k.clone()))
            .collect();
        let evict_n = EVICT_EXTERNAL_STAT_BATCH.min(ages.len());
        if evict_n > 0 {
            let idx = evict_n - 1;
            ages.select_nth_unstable_by_key(idx, |(ts, _)| *ts);
            for (_, old_key) in ages.into_iter().take(evict_n) {
                guard.remove(&old_key);
            }
        }
    }
    guard.insert(key, entry);
}

fn read_limited_file_bytes(skill_key: &str, item: &StatWalkItem) -> ZevanResult<Vec<u8>> {
    if item.size_bytes > MAX_SINGLE_FILE_BYTES {
        return Err(ZevanError::Validation(format!(
            "skill file `{}` exceeds {} MB limit",
            item.rel_posix,
            MAX_SINGLE_FILE_BYTES / (1024 * 1024)
        )));
    }
    #[cfg(test)]
    {
        let mut opens = TEST_EXTERNAL_FILE_OPENS.lock();
        *opens.entry(skill_key.to_string()).or_insert(0) += 1;
    }
    #[cfg(not(test))]
    let _ = skill_key;
    let file = File::open(&item.path)?;
    let meta = file.metadata()?;
    if meta.len() > MAX_SINGLE_FILE_BYTES {
        return Err(ZevanError::Validation(format!(
            "skill file `{}` exceeds {} MB limit",
            item.rel_posix,
            MAX_SINGLE_FILE_BYTES / (1024 * 1024)
        )));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_SINGLE_FILE_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SINGLE_FILE_BYTES {
        return Err(ZevanError::Validation(format!(
            "skill file `{}` exceeds {} MB limit",
            item.rel_posix,
            MAX_SINGLE_FILE_BYTES / (1024 * 1024)
        )));
    }
    Ok(bytes)
}

fn hex_digest(digest: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Invalidates the cached external stat entry for `dir` after direct disk writes.
pub(crate) fn invalidate_external_skill_stat_cache(dir: &Path) {
    let key = fs::canonicalize(dir)
        .map(|canon| cache_key_from_canon_root(&canon))
        .unwrap_or_else(|_| cache_key_from_canon_root(dir));
    EXTERNAL_SKILL_STAT_CACHE.lock().remove(&key);
}

/// Collects a skill directory summary using the process-wide stat cache and tiered streaming reads.
pub(in crate::skills) fn collect_external_skill_summary_tiered(
    path: &Path,
    tier: SummaryScanTier,
) -> Option<ScannedSkillSummary> {
    let plan = walk_skill_stat_plan(path).ok()?;
    let cache_key = plan.cache_key.clone();
    if let Some(cached) = read_external_stat_cache(&cache_key, &plan.fingerprint)
        && cached.satisfies(tier)
    {
        #[cfg(test)]
        {
            let mut hits = TEST_EXTERNAL_STAT_HITS.lock();
            *hits.entry(cache_key.clone()).or_insert(0) += 1;
        }
        return Some(cached.to_summary(tier));
    }

    if tier == SummaryScanTier::Light {
        let fm = plan
            .skill_md_idx
            .and_then(|idx| read_limited_file_bytes(&cache_key, &plan.files[idx]).ok())
            .and_then(|bytes| {
                std::str::from_utf8(&bytes)
                    .ok()
                    .map(parse_skill_frontmatter)
            })
            .unwrap_or_default();
        let entry = CachedExternalSkillEntry {
            fingerprint: plan.fingerprint,
            canonical_path: plan.canonical_path,
            file_count: plan.files.len(),
            total_bytes: plan.total_bytes,
            has_skipped_symlinks: !plan.skipped_symlinks.is_empty(),
            display_name: fm.name.filter(|s| !s.trim().is_empty()),
            description: fm.description.unwrap_or_default(),
            content_hash: None,
            semantic_hash: None,
            warnings: None,
            last_used: 0,
        };
        let out = entry.to_summary(tier);
        upsert_external_stat_cache(cache_key, entry);
        return Some(out);
    }

    let mut tree_hasher = Sha256::new();
    let mut sem_hasher = Sha256::new();
    let mut fm: Option<SkillFrontmatter> = None;
    let mut warnings = Vec::new();
    let collect_warnings = tier == SummaryScanTier::FullSummary;

    for (idx, item) in plan.files.iter().enumerate() {
        let bytes = read_limited_file_bytes(&cache_key, item).ok()?;
        let is_binary = is_binary_bytes(&bytes);
        let is_too_large = bytes.len() > MAX_TEXT_SNAPSHOT_BYTES;
        let file_hash = hash_skill_file_bytes(&bytes, is_binary);
        tree_hasher.update(b"F\0");
        tree_hasher.update(item.rel_posix.as_bytes());
        tree_hasher.update(b"\0");
        tree_hasher.update(file_hash.as_bytes());
        tree_hasher.update(b"\0");

        if Some(idx) == plan.skill_md_idx {
            fm = std::str::from_utf8(&bytes)
                .ok()
                .map(parse_skill_frontmatter);
        }

        let single_file = CollectedSkillFile {
            rel_path: item.rel_posix.clone(),
            content_hash: file_hash.clone(),
            is_binary,
            is_too_large,
            is_executable: item.is_executable,
            size_bytes: bytes.len() as u64,
            bytes,
        };
        if !is_recognized_magpie_metadata_file(&single_file) {
            sem_hasher.update(b"F\0");
            sem_hasher.update(item.rel_posix.as_bytes());
            sem_hasher.update(b"\0");
            sem_hasher.update(file_hash.as_bytes());
            sem_hasher.update(b"\0");
            sem_hasher.update(if item.is_executable { b"X\0" } else { b"N\0" });
        }
        if collect_warnings {
            warnings.extend(scan_skill_security(std::slice::from_ref(&single_file)));
        }
    }

    if collect_warnings {
        warnings.extend(skipped_symlink_warnings(&plan.skipped_symlinks));
    }

    let fm = fm.unwrap_or_default();
    let entry = CachedExternalSkillEntry {
        fingerprint: plan.fingerprint,
        canonical_path: plan.canonical_path,
        file_count: plan.files.len(),
        total_bytes: plan.total_bytes,
        has_skipped_symlinks: !plan.skipped_symlinks.is_empty(),
        display_name: fm.name.filter(|s| !s.trim().is_empty()),
        description: fm.description.unwrap_or_default(),
        content_hash: Some(hex_digest(&tree_hasher.finalize())),
        semantic_hash: Some(hex_digest(&sem_hasher.finalize())),
        warnings: collect_warnings.then_some(warnings),
        last_used: 0,
    };
    let out = entry.to_summary(tier);
    upsert_external_stat_cache(cache_key, entry);
    Some(out)
}

/// Reuses central-library `SKILL_DISK_STAT_CACHE` and cached counts for healthy library links.
pub(in crate::skills) fn resolve_library_summary_for_link(
    lib_dir: &Path,
    lib: &SkillRecord,
) -> ScannedSkillSummary {
    if is_skill_disk_stat_cached(lib_dir, &lib.id, &lib.content_hash)
        && let Ok(plan) = walk_skill_stat_plan(lib_dir)
    {
        let key = plan.cache_key;
        if let Some(cached) = read_external_stat_cache(&key, &plan.fingerprint) {
            #[cfg(test)]
            {
                let mut hits = TEST_EXTERNAL_STAT_HITS.lock();
                *hits.entry(key.clone()).or_insert(0) += 1;
            }
            return ScannedSkillSummary {
                content_hash: lib.content_hash.clone(),
                semantic_hash: cached.semantic_hash.unwrap_or_default(),
                canonical_path: Some(cached.canonical_path),
                max_mtime_secs: mtime_ns_to_opt_secs(cached.fingerprint.max_mtime_ns),
                has_skipped_symlinks: cached.has_skipped_symlinks,
                file_count: cached.file_count,
                total_bytes: cached.total_bytes,
                display_name: Some(lib.display_name.clone()),
                description: lib.description.clone(),
                warnings: Vec::new(),
            };
        }
        let canonical_path = plan.canonical_path;
        let max_mtime_secs = mtime_ns_to_opt_secs(plan.fingerprint.max_mtime_ns);
        let file_count = plan.files.len();
        let total_bytes = plan.total_bytes;
        let has_skipped_symlinks = !plan.skipped_symlinks.is_empty();
        upsert_external_stat_cache(
            key,
            CachedExternalSkillEntry {
                fingerprint: plan.fingerprint,
                canonical_path: canonical_path.clone(),
                file_count,
                total_bytes,
                has_skipped_symlinks,
                display_name: Some(lib.display_name.clone()),
                description: lib.description.clone(),
                content_hash: Some(lib.content_hash.clone()),
                semantic_hash: None,
                warnings: None,
                last_used: 0,
            },
        );
        return ScannedSkillSummary {
            content_hash: lib.content_hash.clone(),
            semantic_hash: String::new(),
            canonical_path: Some(canonical_path),
            max_mtime_secs,
            has_skipped_symlinks,
            file_count,
            total_bytes,
            display_name: Some(lib.display_name.clone()),
            description: lib.description.clone(),
            warnings: Vec::new(),
        };
    }

    let mut summary = collect_external_skill_summary_tiered(lib_dir, SummaryScanTier::Light)
        .unwrap_or_else(|| ScannedSkillSummary {
            content_hash: lib.content_hash.clone(),
            semantic_hash: String::new(),
            canonical_path: fs::canonicalize(lib_dir)
                .ok()
                .map(|p| format_posix_path(&strip_verbatim_prefix(&p))),
            max_mtime_secs: (lib.updated_at > 0).then_some(lib.updated_at),
            has_skipped_symlinks: false,
            file_count: 0,
            total_bytes: 0,
            display_name: Some(lib.display_name.clone()),
            description: lib.description.clone(),
            warnings: Vec::new(),
        });
    if summary.content_hash.is_empty() {
        summary.content_hash = lib.content_hash.clone();
    }
    summary
}

/// Computes `(raw_hash, semantic_hash)` for a directory via cached streaming without security regexes.
pub(in crate::skills) fn collect_cached_hashes(path: &Path) -> Option<(String, String)> {
    let summary = collect_external_skill_summary_tiered(path, SummaryScanTier::ContentHash)?;
    Some((summary.content_hash, summary.semantic_hash))
}

/// Checks whether a directory contains a `SKILL.md` manifest without enumerating subdirs on common casing.
pub(in crate::skills) fn has_skill_md_fast(dir: &Path) -> bool {
    dir.join("SKILL.md").is_file()
        || dir.join("skill.md").is_file()
        || find_skill_md_path(dir).is_some()
}

#[cfg(test)]
pub(in crate::skills) fn test_external_cache_counters_for_dir(path: &Path) -> (usize, usize) {
    let key = crate::skills::incremental_scan::physical_slot_key(path);
    let opens = TEST_EXTERNAL_FILE_OPENS
        .lock()
        .get(&key)
        .copied()
        .unwrap_or(0);
    let hits = TEST_EXTERNAL_STAT_HITS
        .lock()
        .get(&key)
        .copied()
        .unwrap_or(0);
    (opens, hits)
}
