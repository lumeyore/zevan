//! Thread-safe in-memory LRU+TTL cache and shared DTOs for zero-disk market skill previews

use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::{
    secret::generate_uuid_v4,
    skills::fs_util::{MAX_TEXT_SNAPSHOT_BYTES, is_binary_bytes, is_binary_prefix_bytes},
};

pub(crate) const MAX_PREVIEW_ENTRIES: usize = 5;
pub(crate) const MAX_PREVIEW_TOTAL_BYTES: usize = 32 * 1024 * 1024;
pub(crate) const MAX_PREVIEW_ARCHIVE_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const PREVIEW_TTL: Duration = Duration::from_secs(600);
pub(crate) const MAX_PREVIEW_FILES: usize = 500;
const BINARY_SNIFF_PREFIX_BYTES: usize = 8192;
const MAX_GITHUB_ENTRY_CACHED_BYTES: usize = 4 * 1024 * 1024;

/// Request payload for `POST /api/v1/market/skills/preview`
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct MarketPreviewRequest {
    pub url: String,
    #[serde(default)]
    pub subpath: Option<String>,
    #[serde(default, alias = "forceGitClone")]
    pub force_git_clone: bool,
    #[serde(default)]
    pub format: Option<String>,
}

/// Preview backend mode returned by `POST /api/v1/market/skills/preview`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MarketPreviewMode {
    MemoryZip,
    GithubApi,
    ManualGitRequired,
    Fallback,
}

/// Single file entry inside a market skill preview listing
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct MarketPreviewFileEntry {
    pub path: String,
    pub size: u64,
    pub is_dir: bool,
}

/// File content payload returned by preview default content and `/read`
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct MarketPreviewFileContent {
    pub path: String,
    pub content: String,
    pub size: u64,
    pub binary: bool,
    pub truncated: bool,
}

/// Response payload for `POST /api/v1/market/skills/preview`
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct MarketPreviewResponse {
    pub mode: MarketPreviewMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub files: Vec<MarketPreviewFileEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_content: Option<MarketPreviewFileContent>,
}

impl MarketPreviewResponse {
    /// Builds an empty fallback or manual-trigger response with a machine-readable reason
    pub(crate) fn empty_with_reason(mode: MarketPreviewMode, reason: impl Into<String>) -> Self {
        Self {
            mode,
            preview_id: None,
            reason: Some(reason.into()),
            files: Vec::new(),
            default_file: None,
            default_content: None,
        }
    }
}

/// Internal backing storage for an active market preview cache entry
#[derive(Debug)]
pub(crate) enum PreviewEntryKind {
    MemoryZip {
        zip_bytes: Arc<Vec<u8>>,
        raw_sha256: String,
        entry_names: HashMap<String, String>,
    },
    GithubApi {
        owner: String,
        repo: String,
        git_ref: String,
        repo_paths: HashMap<String, String>,
        cached_files: HashMap<String, MarketPreviewFileContent>,
        cached_file_bytes: usize,
    },
    StagedGit {
        staging_id: String,
        subpath: String,
    },
}

/// Lightweight snapshot cloned out of the cache lock before reading a single preview file
#[derive(Debug, Clone)]
pub(crate) enum PreviewReadTarget {
    MemoryZip {
        zip_bytes: Arc<Vec<u8>>,
        entry_name: Option<String>,
    },
    GithubApiCached(MarketPreviewFileContent),
    GithubApiFetch {
        owner: String,
        repo: String,
        git_ref: String,
        repo_path: Option<String>,
    },
    StagedGit {
        staging_id: String,
        subpath: String,
    },
}

#[derive(Debug)]
struct CachedPreviewEntry {
    url: String,
    key: (String, Option<String>),
    created_at: Instant,
    last_used_seq: u64,
    bytes_used: usize,
    response: MarketPreviewResponse,
    kind: PreviewEntryKind,
}

#[derive(Debug)]
struct PreviewCacheInner {
    max_entries: usize,
    max_total_bytes: usize,
    ttl: Duration,
    seq: u64,
    total_bytes: usize,
    entries: HashMap<String, CachedPreviewEntry>,
    key_index: HashMap<(String, Option<String>), String>,
}

/// Process-wide thread-safe LRU+TTL cache for zero-disk market skill previews
#[derive(Debug)]
pub(crate) struct MarketMemoryPreviewCache {
    inner: Mutex<PreviewCacheInner>,
}

impl Default for MarketMemoryPreviewCache {
    fn default() -> Self {
        Self::new_with_limits(MAX_PREVIEW_ENTRIES, MAX_PREVIEW_TOTAL_BYTES, PREVIEW_TTL)
    }
}

impl MarketMemoryPreviewCache {
    /// Constructs a preview cache with explicit entry count, total byte budget, and TTL limits
    pub(crate) fn new_with_limits(
        max_entries: usize,
        max_total_bytes: usize,
        ttl: Duration,
    ) -> Self {
        Self {
            inner: Mutex::new(PreviewCacheInner {
                max_entries: max_entries.max(1),
                max_total_bytes: max_total_bytes.max(1),
                ttl,
                seq: 0,
                total_bytes: 0,
                entries: HashMap::new(),
                key_index: HashMap::new(),
            }),
        }
    }

    /// Forces a cached preview entry past its TTL for deterministic expiration tests.
    #[cfg(test)]
    pub(crate) fn expire_entry_for_test(&self, preview_id: &str) {
        let mut guard = self.inner.lock();
        let ttl = guard.ttl;
        if let Some(entry) = guard.entries.get_mut(preview_id)
            && let Some(expired_at) = Instant::now().checked_sub(ttl + Duration::from_secs(1))
        {
            entry.created_at = expired_at;
        }
    }

    /// Returns a cached preview response for `(url, subpath)` if present and unexpired
    pub(crate) fn get_by_key(
        &self,
        url: &str,
        subpath: Option<&str>,
    ) -> Option<MarketPreviewResponse> {
        let now = Instant::now();
        let mut guard = self.inner.lock();
        guard.purge_expired(now);
        let key = (url.to_string(), subpath.map(str::to_string));
        let id = guard.key_index.get(&key)?.clone();
        let next_seq = guard.next_seq();
        let entry = guard.entries.get_mut(&id)?;
        entry.last_used_seq = next_seq;
        Some(entry.response.clone())
    }

    /// Inserts a preview entry into the LRU cache and returns its assigned `mprev_*` ID
    pub(crate) fn insert(
        &self,
        url: String,
        subpath: Option<String>,
        mut response: MarketPreviewResponse,
        kind: PreviewEntryKind,
        payload_bytes: usize,
    ) -> MarketPreviewResponse {
        let now = Instant::now();
        let preview_id = generate_preview_id();
        response.preview_id = Some(preview_id.clone());

        let mut guard = self.inner.lock();
        guard.purge_expired(now);

        let key = (url.clone(), subpath);
        if let Some(existing_id) = guard.key_index.remove(&key) {
            guard.remove_by_id(&existing_id);
        }

        if payload_bytes > guard.max_total_bytes {
            return response;
        }

        while guard.entries.len() >= guard.max_entries
            || guard.total_bytes.saturating_add(payload_bytes) > guard.max_total_bytes
        {
            if !guard.evict_lru(None) {
                break;
            }
        }

        let seq = guard.next_seq();
        guard.total_bytes = guard.total_bytes.saturating_add(payload_bytes);
        guard.key_index.insert(key.clone(), preview_id.clone());
        guard.entries.insert(
            preview_id,
            CachedPreviewEntry {
                url,
                key,
                created_at: now,
                last_used_seq: seq,
                bytes_used: payload_bytes,
                response: response.clone(),
                kind,
            },
        );
        response
    }

    /// Resolves the read target for a single normalized path inside a cached preview entry
    pub(crate) fn lookup_read_target(
        &self,
        preview_id: &str,
        rel_path: &str,
    ) -> Option<PreviewReadTarget> {
        let now = Instant::now();
        let mut guard = self.inner.lock();
        guard.purge_expired(now);
        let next_seq = guard.next_seq();
        let entry = guard.entries.get_mut(preview_id)?;
        entry.last_used_seq = next_seq;

        match &entry.kind {
            PreviewEntryKind::MemoryZip {
                zip_bytes,
                entry_names,
                ..
            } => Some(PreviewReadTarget::MemoryZip {
                zip_bytes: Arc::clone(zip_bytes),
                entry_name: entry_names.get(rel_path).cloned(),
            }),
            PreviewEntryKind::GithubApi {
                owner,
                repo,
                git_ref,
                repo_paths,
                cached_files,
                ..
            } => {
                if let Some(cached) = cached_files.get(rel_path) {
                    return Some(PreviewReadTarget::GithubApiCached(cached.clone()));
                }
                Some(PreviewReadTarget::GithubApiFetch {
                    owner: owner.clone(),
                    repo: repo.clone(),
                    git_ref: git_ref.clone(),
                    repo_path: repo_paths.get(rel_path).cloned(),
                })
            }
            PreviewEntryKind::StagedGit {
                staging_id,
                subpath,
            } => Some(PreviewReadTarget::StagedGit {
                staging_id: staging_id.clone(),
                subpath: subpath.clone(),
            }),
        }
    }

    /// Caches a fetched GitHub file payload inside an active preview entry within byte budgets
    pub(crate) fn cache_github_file(&self, preview_id: &str, file: MarketPreviewFileContent) {
        let now = Instant::now();
        let mut guard = self.inner.lock();
        guard.purge_expired(now);
        let added_bytes = file.content.len();
        let Some(entry) = guard.entries.get(preview_id) else {
            return;
        };
        if let PreviewEntryKind::GithubApi {
            cached_files,
            cached_file_bytes,
            ..
        } = &entry.kind
        {
            if cached_files.contains_key(&file.path)
                || cached_file_bytes.saturating_add(added_bytes) > MAX_GITHUB_ENTRY_CACHED_BYTES
            {
                return;
            }
        } else {
            return;
        }

        while guard.total_bytes.saturating_add(added_bytes) > guard.max_total_bytes {
            if !guard.evict_lru(Some(preview_id)) {
                return;
            }
        }

        let seq = guard.next_seq();
        if let Some(entry) = guard.entries.get_mut(preview_id)
            && let PreviewEntryKind::GithubApi {
                cached_files,
                cached_file_bytes,
                ..
            } = &mut entry.kind
        {
            cached_files.insert(file.path.clone(), file);
            *cached_file_bytes = cached_file_bytes.saturating_add(added_bytes);
            entry.bytes_used = entry.bytes_used.saturating_add(added_bytes);
            entry.last_used_seq = seq;
            guard.total_bytes = guard.total_bytes.saturating_add(added_bytes);
        }
    }

    /// Returns cached memory ZIP bytes and raw SHA-256 digest for zero-redownload installation
    pub(crate) fn get_memory_zip(
        &self,
        preview_id: &str,
        expected_url: Option<&str>,
    ) -> Option<(Arc<Vec<u8>>, String)> {
        let now = Instant::now();
        let mut guard = self.inner.lock();
        guard.purge_expired(now);
        let next_seq = guard.next_seq();
        let entry = guard.entries.get_mut(preview_id)?;
        if let Some(expected) = expected_url.map(str::trim).filter(|s| !s.is_empty())
            && entry.url != expected
        {
            return None;
        }
        entry.last_used_seq = next_seq;
        match &entry.kind {
            PreviewEntryKind::MemoryZip {
                zip_bytes,
                raw_sha256,
                ..
            } => Some((Arc::clone(zip_bytes), raw_sha256.clone())),
            PreviewEntryKind::GithubApi { .. } | PreviewEntryKind::StagedGit { .. } => None,
        }
    }

    /// Returns current entry count and tracked byte usage for diagnostics and tests
    #[cfg(test)]
    pub(crate) fn stats(&self) -> (usize, usize) {
        let now = Instant::now();
        let mut guard = self.inner.lock();
        guard.purge_expired(now);
        (guard.entries.len(), guard.total_bytes)
    }
}

impl PreviewCacheInner {
    fn next_seq(&mut self) -> u64 {
        self.seq = self.seq.saturating_add(1);
        self.seq
    }

    fn purge_expired(&mut self, now: Instant) {
        let expired: Vec<String> = self
            .entries
            .iter()
            .filter(|(_, entry)| now.saturating_duration_since(entry.created_at) >= self.ttl)
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            self.remove_by_id(&id);
        }
    }

    fn remove_by_id(&mut self, id: &str) {
        if let Some(removed) = self.entries.remove(id) {
            self.total_bytes = self.total_bytes.saturating_sub(removed.bytes_used);
            if self.key_index.get(&removed.key).is_some_and(|v| v == id) {
                self.key_index.remove(&removed.key);
            }
        }
    }

    fn evict_lru(&mut self, protected_id: Option<&str>) -> bool {
        let victim = self
            .entries
            .iter()
            .filter(|(id, _)| protected_id != Some(id.as_str()))
            .min_by_key(|(_, entry)| entry.last_used_seq)
            .map(|(id, _)| id.clone());
        if let Some(id) = victim {
            self.remove_by_id(&id);
            true
        } else {
            false
        }
    }
}

/// Generates a unique preview identifier prefixed with `mprev_`
pub(crate) fn generate_preview_id() -> String {
    let raw = generate_uuid_v4().replace('-', "");
    format!("mprev_{}", &raw[..24.min(raw.len())])
}

/// Validates a market preview identifier prefixed with `mprev_`
pub(crate) fn is_valid_preview_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("mprev_") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 64
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Selects the preferred default preview file, prioritizing root and shallow `SKILL.md`
pub(crate) fn pick_default_preview_file(files: &[MarketPreviewFileEntry]) -> Option<String> {
    if let Some(exact) = files
        .iter()
        .find(|f| !f.is_dir && f.path.eq_ignore_ascii_case("SKILL.md"))
    {
        return Some(exact.path.clone());
    }
    if let Some(nested) = files
        .iter()
        .filter(|f| {
            !f.is_dir
                && f.path
                    .rsplit('/')
                    .next()
                    .is_some_and(|name| name.eq_ignore_ascii_case("SKILL.md"))
        })
        .min_by_key(|f| (f.path.matches('/').count(), f.path.as_str()))
    {
        return Some(nested.path.clone());
    }
    if let Some(readme) = files
        .iter()
        .find(|f| !f.is_dir && f.path.eq_ignore_ascii_case("README.md"))
    {
        return Some(readme.path.clone());
    }
    files.iter().find(|f| !f.is_dir).map(|f| f.path.clone())
}

/// Decodes raw preview bytes with 1 MiB text truncation and UTF-8 boundary-safe binary detection
pub(crate) fn decode_preview_file_bytes(
    path: String,
    raw: &[u8],
    declared_size: Option<u64>,
    stream_truncated: bool,
) -> MarketPreviewFileContent {
    let over_limit = stream_truncated || raw.len() > MAX_TEXT_SNAPSHOT_BYTES;
    let size = declared_size
        .unwrap_or(raw.len() as u64)
        .max(raw.len() as u64);

    if over_limit {
        let cap = raw.len().min(MAX_TEXT_SNAPSHOT_BYTES);
        let bounded = &raw[..cap];
        let sniff_len = bounded.len().min(BINARY_SNIFF_PREFIX_BYTES);
        if is_binary_prefix_bytes(&bounded[..sniff_len]) || is_binary_prefix_bytes(bounded) {
            return MarketPreviewFileContent {
                path,
                content: String::new(),
                size,
                binary: true,
                truncated: true,
            };
        }
        let valid_text = match std::str::from_utf8(bounded) {
            Ok(s) => s.to_string(),
            Err(err) => {
                if err.error_len().is_some() {
                    return MarketPreviewFileContent {
                        path,
                        content: String::new(),
                        size,
                        binary: true,
                        truncated: true,
                    };
                }
                String::from_utf8_lossy(&bounded[..err.valid_up_to()]).into_owned()
            }
        };
        return MarketPreviewFileContent {
            path,
            content: valid_text,
            size,
            binary: false,
            truncated: true,
        };
    }

    if is_binary_bytes(raw) {
        return MarketPreviewFileContent {
            path,
            content: String::new(),
            size,
            binary: true,
            truncated: false,
        };
    }

    let content = std::str::from_utf8(raw).unwrap_or_default().to_string();
    MarketPreviewFileContent {
        path,
        content,
        size,
        binary: false,
        truncated: false,
    }
}
