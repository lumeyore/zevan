//! Git repository inspection, HTTPS archive fallback, and upstream update checks for skills.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use parking_lot::{Mutex, RwLock};

use crate::{
    error::{ZevanError, ZevanResult},
    secret::generate_uuid_v4,
    skills::{
        discovery::{
            ParsedGitSource, build_canonical_git_ref, discover_skills_in_dir,
            is_valid_git_branch_ref, parse_git_source,
        },
        frontmatter::SkillSecurityWarning,
        fs_archive_git::extract_zip_bytes_safely,
        fs_links::is_link_entry,
        fs_util::remove_dir_all_force,
        git_archive::{download_zip_bytes_for_github, fetch_github_head_commit},
        git_exec::{GIT_CMD_TIMEOUT, GIT_READONLY_TIMEOUT, GitExecError, run_git_bounded_async},
    },
    store::now_unix_secs,
};

const STAGING_TTL_SECS: i64 = 1800;
const MAX_STAGED_ENTRIES: usize = 8;

/// Single discoverable skill candidate inside a staged import source.
#[derive(Debug, Clone)]
pub(crate) struct StagedSkillCandidate {
    pub subpath: String,
    pub dir_name: String,
    pub display_name: String,
    pub description: String,
    pub tags: Vec<String>,
    pub content_hash: String,
    pub file_count: usize,
    pub total_bytes: u64,
    pub warnings: Vec<SkillSecurityWarning>,
    pub source_dir: PathBuf,
}

/// Complete inspection result cached for two-stage skill import.
#[derive(Debug, Clone)]
pub(crate) struct StagedImportEntry {
    pub logo_png: Option<Vec<u8>>,
    pub staging_id: String,
    pub source_type: String,
    pub source_ref: String,
    pub source_commit: Option<String>,
    pub fallback_reason: Option<String>,
    pub staging_root: PathBuf,
    pub candidates: Vec<StagedSkillCandidate>,
    pub created_at: i64,
}

#[derive(Debug)]
struct CachedStagedEntry {
    created_at: i64,
    state: Arc<RwLock<Option<StagedImportEntry>>>,
}

/// Thread-safe bounded cache keeping inspected import trees ready for confirmation.
#[derive(Debug, Default)]
pub(crate) struct SkillImportStagingCache {
    entries: Mutex<HashMap<String, CachedStagedEntry>>,
    home_override: Mutex<Option<PathBuf>>,
}

fn cleanup_staging_dir(path: &Path) {
    if let Err(err) = remove_dir_all_force(path) {
        tracing::warn!(
            path = %path.display(),
            %err,
            "failed to remove skill staging directory"
        );
    }
}

fn cleanup_staged_state(state: &RwLock<Option<StagedImportEntry>>) -> bool {
    let mut slot = state.write();
    let Some(entry) = slot.take() else {
        return false;
    };
    cleanup_staging_dir(&entry.staging_root);
    true
}

impl SkillImportStagingCache {
    fn not_found(staging_id: &str) -> ZevanError {
        ZevanError::NotFound(format!("staged import `{staging_id}` expired or not found"))
    }

    fn lookup_entry_state(
        &self,
        staging_id: &str,
    ) -> ZevanResult<Arc<RwLock<Option<StagedImportEntry>>>> {
        let now = now_unix_secs();
        let expired_state = {
            let mut guard = self.entries.lock();
            let Some(cached) = guard.get(staging_id) else {
                return Err(Self::not_found(staging_id));
            };
            if now - cached.created_at > STAGING_TTL_SECS {
                guard.remove(staging_id).map(|removed| removed.state)
            } else {
                return Ok(Arc::clone(&cached.state));
            }
        };
        if let Some(state) = expired_state {
            cleanup_staged_state(&state);
        }
        Err(Self::not_found(staging_id))
    }

    /// Overrides the home directory used when resolving global/client skill paths in isolated runs.
    pub(crate) fn set_home_override(&self, home: PathBuf) {
        *self.home_override.lock() = Some(home);
    }

    /// Returns the active client home override if configured.
    pub(crate) fn home_override(&self) -> Option<PathBuf> {
        self.home_override.lock().clone()
    }

    /// Stores a newly inspected staging tree and evicts expired or excess entries.
    pub(crate) fn insert(&self, entry: StagedImportEntry) -> StagedImportEntry {
        let now = now_unix_secs();
        let mut evicted = Vec::new();
        {
            let mut guard = self.entries.lock();
            let expired: Vec<String> = guard
                .iter()
                .filter(|(_, v)| now - v.created_at > STAGING_TTL_SECS)
                .map(|(k, _)| k.clone())
                .collect();
            for key in expired {
                if let Some(removed) = guard.remove(&key) {
                    evicted.push(removed.state);
                }
            }
            while guard.len() >= MAX_STAGED_ENTRIES {
                if let Some(oldest_key) = guard
                    .iter()
                    .min_by_key(|(_, v)| v.created_at)
                    .map(|(k, _)| k.clone())
                {
                    if let Some(removed) = guard.remove(&oldest_key) {
                        evicted.push(removed.state);
                    }
                } else {
                    break;
                }
            }
            if let Some(replaced) = guard.insert(
                entry.staging_id.clone(),
                CachedStagedEntry {
                    created_at: entry.created_at,
                    state: Arc::new(RwLock::new(Some(entry.clone()))),
                },
            ) {
                evicted.push(replaced.state);
            }
        }
        for state in evicted {
            cleanup_staged_state(&state);
        }
        entry
    }

    /// Executes a read-only operation while holding a shared lock on the staging entry.
    pub(crate) fn with_entry_read<T>(
        &self,
        staging_id: &str,
        f: impl FnOnce(&StagedImportEntry) -> ZevanResult<T>,
    ) -> ZevanResult<T> {
        let state = self.lookup_entry_state(staging_id)?;
        let slot = state.read();
        let Some(entry) = slot.as_ref() else {
            return Err(Self::not_found(staging_id));
        };
        f(entry)
    }

    /// Executes an exclusive commit against a staged entry and cleans up its directory on success.
    pub(crate) fn commit_entry<T>(
        &self,
        staging_id: &str,
        f: impl FnOnce(&StagedImportEntry) -> ZevanResult<T>,
    ) -> ZevanResult<T> {
        let state = self.lookup_entry_state(staging_id)?;
        let mut slot = state.write();
        let Some(entry) = slot.as_ref() else {
            return Err(Self::not_found(staging_id));
        };
        let output = f(entry)?;
        if let Some(removed) = slot.take() {
            self.entries.lock().remove(staging_id);
            cleanup_staging_dir(&removed.staging_root);
        }
        Ok(output)
    }

    /// Reads an active staged import entry without deleting it.
    #[cfg(test)]
    pub(crate) fn get(&self, staging_id: &str) -> ZevanResult<StagedImportEntry> {
        self.with_entry_read(staging_id, |entry| Ok(entry.clone()))
    }

    /// Removes and cleans up a staged import tree from disk.
    pub(crate) fn remove(&self, staging_id: &str) -> bool {
        let removed = self.entries.lock().remove(staging_id);
        let Some(cached) = removed else {
            return false;
        };
        cleanup_staged_state(&cached.state)
    }
}

/// Validates a staged import identifier prefixed with stg- and using only safe characters
pub(crate) fn is_valid_staging_id(staging_id: &str) -> bool {
    let Some(rest) = staging_id.strip_prefix("stg-") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 64
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Removes leftover stg-* staging directories under data_root/tmp/skill-staging on startup
pub(crate) fn cleanup_orphaned_skill_staging_dirs(data_root: &Path) {
    let staging_dir = data_root.join("tmp").join("skill-staging");
    let Ok(root_meta) = fs::symlink_metadata(&staging_dir) else {
        return;
    };
    if root_meta.file_type().is_symlink() || is_link_entry(&staging_dir) || !root_meta.is_dir() {
        return;
    }
    let entries = match fs::read_dir(&staging_dir) {
        Ok(entries) => entries,
        Err(err) => {
            tracing::warn!(
                path = %staging_dir.display(),
                %err,
                "failed to scan skill staging directory on startup"
            );
            return;
        }
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(err) => {
                tracing::warn!(%err, "failed to read skill staging entry on startup");
                continue;
            }
        };
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if !name.starts_with("stg-") {
            continue;
        }
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(err) => {
                tracing::warn!(
                    path = %path.display(),
                    %err,
                    "failed to inspect orphaned skill staging entry"
                );
                continue;
            }
        };
        if meta.file_type().is_symlink() || is_link_entry(&path) || !meta.is_dir() {
            continue;
        }
        if let Err(err) = remove_dir_all_force(&path) {
            tracing::warn!(
                path = %path.display(),
                %err,
                "failed to remove orphaned skill staging directory"
            );
        }
    }
}

impl Drop for SkillImportStagingCache {
    fn drop(&mut self) {
        let entries: Vec<_> = {
            let mut guard = self.entries.lock();
            guard.drain().map(|(_, cached)| cached.state).collect()
        };
        for state in entries {
            cleanup_staged_state(&state);
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct UpstreamCheckResult {
    pub has_update: bool,
}

struct StagingCleanupGuard(Option<PathBuf>);

impl StagingCleanupGuard {
    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for StagingCleanupGuard {
    fn drop(&mut self) {
        if let Some(dir) = self.0.take() {
            let _ = remove_dir_all_force(&dir);
        }
    }
}

fn is_hex_commit_ref(raw: &str) -> bool {
    (7..=40).contains(&raw.len()) && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse_ls_remote_refs(stdout: &[u8]) -> (HashMap<String, String>, HashMap<String, String>) {
    let mut heads = HashMap::new();
    let mut tags = HashMap::new();
    let mut peeled_tags = HashMap::new();
    let text = String::from_utf8_lossy(stdout);
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let Some(sha) = parts.next() else {
            continue;
        };
        let Some(ref_name) = parts.next() else {
            continue;
        };
        if let Some(branch) = ref_name.strip_prefix("refs/heads/") {
            heads.insert(branch.to_string(), sha.to_string());
        } else if let Some(tag_peeled) = ref_name
            .strip_prefix("refs/tags/")
            .and_then(|s| s.strip_suffix("^{}"))
        {
            peeled_tags.insert(tag_peeled.to_string(), sha.to_string());
        } else if let Some(tag) = ref_name.strip_prefix("refs/tags/") {
            tags.insert(tag.to_string(), sha.to_string());
        }
    }
    for (tag, sha) in peeled_tags {
        tags.insert(tag, sha);
    }
    (heads, tags)
}

fn match_longest_ref_prefix(
    segs: &[String],
    heads: &HashMap<String, String>,
    tags: &HashMap<String, String>,
) -> Option<(String, Option<String>, String)> {
    for k in (1..=segs.len()).rev() {
        let candidate = segs[..k].join("/");
        if !is_valid_git_branch_ref(&candidate) {
            continue;
        }
        if let Some(sha) = heads.get(&candidate).or_else(|| tags.get(&candidate)) {
            let sub = (k < segs.len()).then(|| segs[k..].join("/"));
            return Some((candidate, sub, sha.clone()));
        }
    }
    None
}

async fn resolve_slash_branch_from_remote(
    parsed: &ParsedGitSource,
) -> Option<(String, Option<String>)> {
    if parsed.ref_and_subpath_segs.len() <= 1 {
        return None;
    }
    let prefix = format!("{}*", parsed.ref_and_subpath_segs[0]);
    let head_pat = format!("refs/heads/{prefix}");
    let tag_pat = format!("refs/tags/{prefix}");
    let exact_head = format!("refs/heads/{}", parsed.ref_and_subpath_segs[0]);
    let exact_tag = format!("refs/tags/{}", parsed.ref_and_subpath_segs[0]);
    let stdout = run_git_bounded_async(
        &[
            "ls-remote",
            "--",
            &parsed.repo_url,
            &exact_head,
            &exact_tag,
            &head_pat,
            &tag_pat,
        ],
        GIT_READONLY_TIMEOUT,
    )
    .await
    .ok()?;
    let (heads, tags) = parse_ls_remote_refs(&stdout);
    let (branch, subpath, _) =
        match_longest_ref_prefix(&parsed.ref_and_subpath_segs, &heads, &tags)?;
    Some((branch, subpath))
}

async fn git_clone_shallow_async(
    repo_url: &str,
    branch_hint: Option<&str>,
    dest_dir: &Path,
) -> Result<Option<String>, GitExecError> {
    if let Some(branch) = branch_hint
        && !is_valid_git_branch_ref(branch)
    {
        return Err(GitExecError::CommandFailed(format!(
            "invalid git branch reference `{branch}`"
        )));
    }
    let dest_str = dest_dir.to_string_lossy().to_string();
    let mut args = vec![
        "-c",
        "submodule.recurse=false",
        "clone",
        "--depth",
        "1",
        "--single-branch",
        "--no-recurse-submodules",
    ];
    if let Some(branch) = branch_hint {
        args.push("--branch");
        args.push(branch);
    }
    args.push("--");
    args.push(repo_url);
    args.push(&dest_str);

    let clone_err = match run_git_bounded_async(&args, GIT_CMD_TIMEOUT).await {
        Ok(_) => {
            let commit = run_git_bounded_async(
                &["-C", &dest_str, "rev-parse", "HEAD"],
                GIT_READONLY_TIMEOUT,
            )
            .await
            .ok()
            .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string())
            .filter(|s| !s.is_empty());
            return Ok(commit);
        }
        Err(err) => err,
    };

    if let Some(commit_ref) = branch_hint.filter(|b| is_hex_commit_ref(b))
        && matches!(clone_err, GitExecError::CommandFailed(_))
    {
        let _ = remove_dir_all_force(dest_dir);
        if fs::create_dir_all(dest_dir).is_ok()
            && run_git_bounded_async(&["-C", &dest_str, "init"], GIT_READONLY_TIMEOUT)
                .await
                .is_ok()
            && run_git_bounded_async(
                &["-C", &dest_str, "remote", "add", "origin", "--", repo_url],
                GIT_READONLY_TIMEOUT,
            )
            .await
            .is_ok()
            && run_git_bounded_async(
                &[
                    "-c",
                    "submodule.recurse=false",
                    "-C",
                    &dest_str,
                    "fetch",
                    "--depth",
                    "1",
                    "--no-recurse-submodules",
                    "origin",
                    commit_ref,
                ],
                GIT_CMD_TIMEOUT,
            )
            .await
            .is_ok()
            && run_git_bounded_async(
                &["-C", &dest_str, "checkout", "FETCH_HEAD"],
                GIT_READONLY_TIMEOUT,
            )
            .await
            .is_ok()
        {
            let commit = run_git_bounded_async(
                &["-C", &dest_str, "rev-parse", "HEAD"],
                GIT_READONLY_TIMEOUT,
            )
            .await
            .ok()
            .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string())
            .filter(|s| !s.is_empty());
            return Ok(commit);
        }
    }

    Err(clone_err)
}

/// Inspects a remote Git URL or `owner/repo` shorthand into cached candidate skills.
pub(crate) async fn inspect_git_skills(
    staging_cache: &SkillImportStagingCache,
    staging_parent_dir: &Path,
    raw_source: &str,
) -> ZevanResult<StagedImportEntry> {
    inspect_git_skills_inner(
        staging_cache,
        staging_parent_dir,
        raw_source,
        false,
        "https://github.com",
        "https://api.github.com",
    )
    .await
}

async fn inspect_git_skills_inner(
    staging_cache: &SkillImportStagingCache,
    staging_parent_dir: &Path,
    raw_source: &str,
    force_http_fallback: bool,
    github_web_base: &str,
    github_api_base: &str,
) -> ZevanResult<StagedImportEntry> {
    let mut parsed = parse_git_source(raw_source)?;
    let staging_id = format!("stg-{}", generate_uuid_v4());
    let staging_root = staging_parent_dir.join(&staging_id);
    fs::create_dir_all(&staging_root)?;
    let mut cleanup_guard = StagingCleanupGuard(Some(staging_root.clone()));

    let mut fallback_reason: Option<String> = None;
    let mut git_clone_error: Option<String> = None;
    let mut resolved_commit: Option<String> = None;
    let mut from_archive = false;

    if !force_http_fallback {
        if let Some((slash_branch, slash_sub)) = resolve_slash_branch_from_remote(&parsed).await {
            let is_gitlab_dash = parsed.canonical_ref.contains("/-/tree/");
            let base = parsed
                .canonical_ref
                .split("/-/tree/")
                .next()
                .or_else(|| parsed.canonical_ref.split("/tree/").next())
                .unwrap_or(&parsed.canonical_ref)
                .to_string();
            parsed.branch_hint = Some(slash_branch.clone());
            parsed.subpath_hint = slash_sub;
            parsed.canonical_ref =
                build_canonical_git_ref(&base, Some(&slash_branch), is_gitlab_dash);
        }
        match git_clone_shallow_async(
            &parsed.repo_url,
            parsed.branch_hint.as_deref(),
            &staging_root,
        )
        .await
        {
            Ok(commit) => {
                resolved_commit = commit;
            }
            Err(GitExecError::SpawnUnavailable(reason)) => {
                fallback_reason = Some(reason);
                from_archive = true;
            }
            Err(GitExecError::CommandFailed(reason)) => {
                if parsed.github_repo.is_some() {
                    let _ = remove_dir_all_force(&staging_root);
                    fs::create_dir_all(&staging_root)?;
                    git_clone_error = Some(reason.clone());
                    fallback_reason = Some(format!("git clone fallback: {reason}"));
                    from_archive = true;
                } else {
                    return Err(ZevanError::Internal(format!("git clone failed: {reason}")));
                }
            }
        }
    } else {
        fallback_reason = Some("https archive download requested".to_string());
        from_archive = true;
    }

    if from_archive {
        let Some((owner, repo)) = parsed.github_repo.as_ref() else {
            return Err(ZevanError::Internal(
                fallback_reason.unwrap_or_else(|| "git executable unavailable".to_string()),
            ));
        };
        let bytes = match download_zip_bytes_for_github(
            owner,
            repo,
            parsed.branch_hint.as_deref(),
            github_web_base,
        )
        .await
        {
            Ok(b) => b,
            Err(archive_err) => {
                if let Some(git_err) = git_clone_error {
                    return Err(ZevanError::Internal(format!(
                        "git clone failed: {git_err} (HTTPS archive fallback failed: {archive_err})"
                    )));
                }
                return Err(archive_err);
            }
        };
        let extract_root = staging_root.clone();
        tokio::task::spawn_blocking(move || extract_zip_bytes_safely(&bytes, &extract_root))
            .await
            .map_err(|e| ZevanError::Internal(format!("archive worker failed: {e}")))??;
        resolved_commit =
            fetch_github_head_commit(owner, repo, parsed.branch_hint.as_deref(), github_api_base)
                .await
                .ok()
                .flatten();
    }

    let default_name = parsed
        .github_repo
        .as_ref()
        .map(|(_, repo)| repo.clone())
        .unwrap_or_else(|| "git-skill".to_string());
    let root_for_walk = staging_root.clone();
    let sub_hint = parsed.subpath_hint.clone();
    let (scan_base, candidates) = tokio::task::spawn_blocking(move || {
        discover_skills_in_dir(
            &root_for_walk,
            &default_name,
            sub_hint.as_deref(),
            from_archive,
        )
    })
    .await
    .map_err(|e| ZevanError::Internal(format!("discovery join failed: {e}")))??;

    if candidates.is_empty() {
        return Err(ZevanError::Validation(
            "no SKILL.md directories found in repository".into(),
        ));
    }

    let _ = scan_base;
    cleanup_guard.disarm();
    let entry = StagedImportEntry {
        logo_png: None,
        staging_id,
        source_type: "git".to_string(),
        source_ref: parsed.canonical_ref,
        source_commit: resolved_commit,
        fallback_reason,
        staging_root,
        candidates,
        created_at: now_unix_secs(),
    };
    Ok(staging_cache.insert(entry))
}

/// Checks whether an upstream Git repository has newer commits than `recorded_commit`.
pub(crate) async fn check_git_upstream_update(
    source_ref: &str,
    recorded_commit: Option<&str>,
) -> ZevanResult<UpstreamCheckResult> {
    check_git_upstream_update_inner(source_ref, recorded_commit, false, "https://api.github.com")
        .await
}

async fn check_git_upstream_update_inner(
    source_ref: &str,
    recorded_commit: Option<&str>,
    force_http: bool,
    github_api_base: &str,
) -> ZevanResult<UpstreamCheckResult> {
    let parsed = parse_git_source(source_ref)?;
    if !force_http {
        let mut ls_args: Vec<String> =
            vec!["ls-remote".into(), "--".into(), parsed.repo_url.clone()];
        let full_ref = (!parsed.ref_and_subpath_segs.is_empty())
            .then(|| parsed.ref_and_subpath_segs.join("/"));
        if parsed.ref_and_subpath_segs.len() > 1 {
            let first = &parsed.ref_and_subpath_segs[0];
            ls_args.push(format!("refs/heads/{first}"));
            ls_args.push(format!("refs/tags/{first}"));
            ls_args.push(format!("refs/tags/{first}^{{}}"));
            ls_args.push(format!("refs/heads/{first}/*"));
            ls_args.push(format!("refs/tags/{first}/*"));
        } else if let Some(ref b) = parsed.branch_hint {
            ls_args.push(format!("refs/heads/{b}"));
            ls_args.push(format!("refs/tags/{b}"));
            ls_args.push(format!("refs/tags/{b}^{{}}"));
        } else {
            ls_args.push("HEAD".into());
        }
        let arg_refs: Vec<&str> = ls_args.iter().map(String::as_str).collect();
        if let Ok(stdout) = run_git_bounded_async(&arg_refs, GIT_READONLY_TIMEOUT).await {
            let latest = if !parsed.ref_and_subpath_segs.is_empty() {
                let (heads, tags) = parse_ls_remote_refs(&stdout);
                match_longest_ref_prefix(&parsed.ref_and_subpath_segs, &heads, &tags)
                    .map(|(_, _, sha)| sha)
            } else {
                String::from_utf8_lossy(&stdout)
                    .split_whitespace()
                    .next()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            };
            if latest.is_none()
                && let Some(commit_ref) = full_ref.as_deref().filter(|r| is_hex_commit_ref(r))
                && recorded_commit.is_some_and(|local| {
                    local.eq_ignore_ascii_case(commit_ref) || local.starts_with(commit_ref)
                })
            {
                return Ok(UpstreamCheckResult { has_update: false });
            }
            let has_update = match (latest.as_deref(), recorded_commit) {
                (Some(remote), Some(local)) => remote != local,
                (Some(_), None) => true,
                _ => false,
            };
            return Ok(UpstreamCheckResult { has_update });
        }
    }

    if let Some((owner, repo)) = parsed.github_repo {
        let http_ref = if !parsed.ref_and_subpath_segs.is_empty()
            && parsed
                .ref_and_subpath_segs
                .iter()
                .all(|s| is_valid_git_branch_ref(s))
        {
            let joined = parsed.ref_and_subpath_segs.join("/");
            if is_valid_git_branch_ref(&joined) {
                Some(joined)
            } else {
                parsed.branch_hint.clone()
            }
        } else {
            parsed.branch_hint.clone()
        };
        let latest =
            fetch_github_head_commit(&owner, &repo, http_ref.as_deref(), github_api_base).await?;
        let has_update = match (latest.as_deref(), recorded_commit) {
            (Some(remote), Some(local)) => remote != local,
            (Some(_), None) => true,
            _ => false,
        };
        return Ok(UpstreamCheckResult { has_update });
    }

    Ok(UpstreamCheckResult { has_update: false })
}

/// Fetches the latest tree for an existing Git-backed skill and locates the recorded subpath.
pub(crate) async fn fetch_latest_git_skill_candidate(
    staging_cache: &SkillImportStagingCache,
    staging_parent_dir: &Path,
    source_ref: &str,
    subpath: Option<&str>,
) -> ZevanResult<(StagedImportEntry, StagedSkillCandidate)> {
    let entry = inspect_git_skills(staging_cache, staging_parent_dir, source_ref).await?;
    let trimmed_sub = subpath.map(str::trim).filter(|s| !s.is_empty());
    let allow_single_fallback = trimmed_sub.is_none_or(|s| s == ".");
    let wanted = trimmed_sub.unwrap_or(".");
    let candidate = entry
        .candidates
        .iter()
        .find(|c| c.subpath == wanted)
        .cloned()
        .or_else(|| {
            if allow_single_fallback && entry.candidates.len() == 1 {
                Some(entry.candidates[0].clone())
            } else {
                None
            }
        })
        .ok_or_else(|| {
            staging_cache.remove(&entry.staging_id);
            ZevanError::NotFound(format!(
                "skill subpath `{wanted}` no longer exists in `{source_ref}`"
            ))
        })?;
    Ok((entry, candidate))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::skills::git_archive::{
        MAX_GITHUB_ARCHIVE_BYTES, download_zip_bytes_for_github_with_limits,
        fetch_github_head_commit_with_limits,
    };
    use std::{
        io::{Read, Write},
        net::TcpListener,
        time::Duration,
    };

    fn sample_repo_zip_bytes() -> Vec<u8> {
        use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};
        let mut buf = Vec::new();
        let mut writer = ZipWriter::new(std::io::Cursor::new(&mut buf));
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        writer
            .start_file("demo-skills-main/skills/alpha/SKILL.md", opts)
            .expect("start");
        writer
            .write_all(
                b"---\nname: Alpha Skill\ndescription: From archive\ntags: [demo]\n---\nBody\n",
            )
            .expect("write");
        writer.finish().expect("finish");
        buf
    }

    fn spawn_mock_github_server(zip_bytes: Vec<u8>, sha: &str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let sha_owned = sha.to_string();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let mut req_buf = [0u8; 2048];
                let n = stream.read(&mut req_buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&req_buf[..n]);
                if req.contains("/archive/refs/heads/main.zip") {
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        zip_bytes.len()
                    );
                    let _ = stream.write_all(hdr.as_bytes());
                    let _ = stream.write_all(&zip_bytes);
                } else if req.contains("/repos/acme/demo-skills/commits/") {
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        sha_owned.len()
                    );
                    let _ = stream.write_all(hdr.as_bytes());
                    let _ = stream.write_all(sha_owned.as_bytes());
                } else {
                    let _ = stream.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                }
            }
        });
        format!("http://{addr}")
    }

    #[test]
    fn parses_shorthand_urls_and_blocks_option_injection() {
        let short = parse_git_source("acme/demo-skills").expect("short");
        assert_eq!(short.repo_url, "https://github.com/acme/demo-skills.git");
        assert_eq!(
            short.github_repo,
            Some(("acme".into(), "demo-skills".into()))
        );

        let tree = parse_git_source("https://github.com/acme/demo-skills/tree/dev/skills/alpha")
            .expect("tree");
        assert_eq!(tree.branch_hint.as_deref(), Some("dev"));
        assert_eq!(tree.subpath_hint.as_deref(), Some("skills/alpha"));
        assert_eq!(
            tree.canonical_ref,
            "https://github.com/acme/demo-skills/tree/dev"
        );

        assert!(parse_git_source("--upload-pack=evil").is_err());
        assert!(parse_git_source("ext::sh -c evil").is_err());
        assert!(
            parse_git_source("https://github.com/acme/demo-skills/tree/--upload-pack=evil")
                .is_err()
        );
        assert!(parse_git_source("https://github.com/acme/demo-skills/tree/-b").is_err());
        assert!(parse_git_source("https://github.com/acme/demo-skills/tree/feat..bar").is_err());
        assert!(parse_git_source("https://github.com/-acme/demo-skills").is_err());
    }

    #[tokio::test]
    async fn https_archive_and_commit_checks_enforce_byte_caps_and_timeouts() {
        let oversized_listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let oversized_addr = oversized_listener.local_addr().expect("addr");
        std::thread::spawn(move || {
            for stream in oversized_listener.incoming().flatten() {
                let mut stream = stream;
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let req = String::from_utf8_lossy(&buf);
                if req.contains("/archive/") {
                    let body = vec![b'Z'; 4096];
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(hdr.as_bytes());
                    let _ = stream.write_all(&body);
                } else {
                    let payload = format!("{{\"sha\":\"{}\"}}", "a".repeat(512));
                    let hdr = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
                    let chunk = format!("{:x}\r\n{}\r\n0\r\n\r\n", payload.len(), payload);
                    let _ = stream.write_all(hdr.as_bytes());
                    let _ = stream.write_all(chunk.as_bytes());
                }
            }
        });
        let oversized_base = format!("http://{oversized_addr}");

        let zip_err = download_zip_bytes_for_github_with_limits(
            "acme",
            "demo",
            Some("main"),
            &oversized_base,
            Duration::from_secs(5),
            1024,
        )
        .await
        .expect_err("oversized zip must fail");
        assert!(matches!(zip_err, ZevanError::Validation(_)));

        let meta_err = fetch_github_head_commit_with_limits(
            "acme",
            "demo",
            Some("main"),
            &oversized_base,
            Duration::from_secs(5),
            128,
        )
        .await
        .expect_err("oversized chunked commit JSON must fail");
        assert!(matches!(meta_err, ZevanError::Validation(_)));

        let slow_listener = TcpListener::bind("127.0.0.1:0").expect("bind slow");
        let slow_addr = slow_listener.local_addr().expect("slow addr");
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = slow_listener.accept() {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                let _ = done_rx.recv_timeout(Duration::from_secs(2));
            }
        });
        let slow_base = format!("http://{slow_addr}");

        let timeout_err = download_zip_bytes_for_github_with_limits(
            "acme",
            "demo",
            Some("main"),
            &slow_base,
            Duration::from_millis(120),
            MAX_GITHUB_ARCHIVE_BYTES,
        )
        .await
        .expect_err("stalled HTTPS archive must time out");
        assert!(timeout_err.to_string().contains("timed out"));
        let _ = done_tx.send(());
    }

    #[tokio::test]
    async fn https_archive_fallback_discovers_skills_and_checks_commits() {
        let tmp = tempfile::tempdir().expect("tmp");
        let cache = SkillImportStagingCache::default();
        let base = spawn_mock_github_server(sample_repo_zip_bytes(), "deadbeef1234");

        let staged =
            inspect_git_skills_inner(&cache, tmp.path(), "acme/demo-skills", true, &base, &base)
                .await
                .expect("inspect archive fallback");

        assert!(staged.fallback_reason.is_some());
        assert_eq!(staged.source_commit.as_deref(), Some("deadbeef1234"));
        assert_eq!(staged.candidates.len(), 1);
        assert_eq!(staged.candidates[0].subpath, "skills/alpha");
        assert_eq!(staged.candidates[0].dir_name, "alpha");
        assert_eq!(staged.candidates[0].description, "From archive");

        let check = check_git_upstream_update_inner(
            "https://github.com/acme/demo-skills",
            Some("oldcommit0000"),
            true,
            &base,
        )
        .await
        .expect("check");
        assert!(check.has_update);

        let same_check = check_git_upstream_update_inner(
            "https://github.com/acme/demo-skills",
            Some("deadbeef1234"),
            true,
            &base,
        )
        .await
        .expect("same commit check");
        assert!(!same_check.has_update);
    }

    #[tokio::test]
    async fn branch_tracking_annotated_tags_and_deleted_subpath_guard() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("upstream");
        fs::create_dir_all(repo.join("skills/alpha")).unwrap();
        fs::create_dir_all(repo.join("skills/beta")).unwrap();
        let run_git = |args: &[&str]| {
            std::process::Command::new("git")
                .args(args)
                .current_dir(&repo)
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "t@example.com")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "t@example.com")
                .output()
                .expect("git")
        };
        if !run_git(&["init"]).status.success() {
            return;
        }
        let _ = run_git(&["checkout", "-b", "main"]);
        fs::write(
            repo.join("skills/alpha/SKILL.md"),
            "---\nname: alpha\ndescription: main-alpha\n---\nM\n",
        )
        .unwrap();
        fs::write(
            repo.join("skills/beta/SKILL.md"),
            "---\nname: beta\ndescription: main-beta\n---\nB\n",
        )
        .unwrap();
        assert!(run_git(&["add", "."]).status.success());
        assert!(run_git(&["commit", "-m", "main"]).status.success());

        // Create annotated tag and a slash branch
        assert!(
            run_git(&["tag", "-a", "v1.0.0", "-m", "release v1"])
                .status
                .success()
        );
        assert!(run_git(&["checkout", "-b", "feat/dev"]).status.success());
        fs::write(
            repo.join("skills/alpha/SKILL.md"),
            "---\nname: alpha\ndescription: feat-alpha\n---\nF\n",
        )
        .unwrap();
        assert!(run_git(&["add", "."]).status.success());
        assert!(run_git(&["commit", "-m", "feat"]).status.success());
        let feat_head = String::from_utf8_lossy(&run_git(&["rev-parse", "HEAD"]).stdout)
            .trim()
            .to_string();

        let _ = run_git(&["checkout", "main"]);
        let repo_url = format!(
            "file://{}",
            crate::skills::fs_util::format_posix_path(&repo)
        );
        let cache = SkillImportStagingCache::default();
        let staging = tmp.path().join("staging");

        // Deleting a named subpath must return NotFound even when a single sibling skill remains
        let _ = fs::remove_dir_all(repo.join("skills/alpha"));
        assert!(run_git(&["add", "."]).status.success());
        assert!(run_git(&["commit", "-m", "delete alpha"]).status.success());
        let missing =
            fetch_latest_git_skill_candidate(&cache, &staging, &repo_url, Some("skills/alpha"))
                .await;
        assert!(matches!(missing, Err(ZevanError::NotFound(_))));

        // Annotated tag `refs/tags/v1.0.0` resolves peeled commit accurately
        let tag_sha = String::from_utf8_lossy(&run_git(&["rev-parse", "v1.0.0^{commit}"]).stdout)
            .trim()
            .to_string();
        let mut parsed_ls = HashMap::new();
        let ls_out = run_git_bounded_async(
            &[
                "ls-remote",
                "--",
                &repo_url,
                "refs/tags/v1.0.0",
                "refs/tags/v1.0.0^{}",
            ],
            GIT_READONLY_TIMEOUT,
        )
        .await
        .unwrap();
        let (heads, tags) = parse_ls_remote_refs(&ls_out);
        let _ = parsed_ls.insert("t", tags.get("v1.0.0").cloned());
        assert_eq!(
            tags.get("v1.0.0").map(String::as_str),
            Some(tag_sha.as_str())
        );
        assert!(heads.is_empty());

        // Slash-branch prefix matching finds `feat/dev`
        let ls_feat = run_git_bounded_async(&["ls-remote", "--", &repo_url], GIT_READONLY_TIMEOUT)
            .await
            .unwrap();
        let (f_heads, f_tags) = parse_ls_remote_refs(&ls_feat);
        let (b, sub, sha) = match_longest_ref_prefix(
            &["feat".into(), "dev".into(), "skills".into(), "alpha".into()],
            &f_heads,
            &f_tags,
        )
        .unwrap();
        assert_eq!(b, "feat/dev");
        assert_eq!(sub.as_deref(), Some("skills/alpha"));
        assert_eq!(sha, feat_head);
    }

    #[test]
    fn startup_cleanup_removes_only_orphaned_stg_subdirectories() {
        let tmp = tempfile::tempdir().unwrap();
        let staging_dir = tmp.path().join("tmp").join("skill-staging");
        let orphan = staging_dir.join("stg-11111111-1111-4111-8111-111111111111");
        let other_dir = staging_dir.join("keep-dir");
        let stg_file = staging_dir.join("stg-note.txt");
        let other_file = staging_dir.join("readme.txt");
        fs::create_dir_all(orphan.join("nested")).unwrap();
        fs::write(orphan.join("nested/SKILL.md"), "---\nname: old\n---\n").unwrap();
        fs::create_dir_all(&other_dir).unwrap();
        fs::write(other_dir.join("keep.txt"), "keep").unwrap();
        fs::write(&stg_file, "file").unwrap();
        fs::write(&other_file, "other").unwrap();

        cleanup_orphaned_skill_staging_dirs(tmp.path());

        assert!(!orphan.exists());
        assert!(other_dir.exists());
        assert!(stg_file.exists());
        assert!(other_file.exists());
    }

    #[test]
    fn staging_cache_expires_stale_entries_on_get_and_cleans_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("stg-expired-1");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("SKILL.md"), "---\nname: old\n---\n").unwrap();

        let cache = SkillImportStagingCache::default();
        cache.insert(StagedImportEntry {
            logo_png: None,
            staging_id: "stg-expired-1".into(),
            source_type: "local".into(),
            source_ref: "demo".into(),
            source_commit: None,
            fallback_reason: None,
            staging_root: root.clone(),
            candidates: Vec::new(),
            created_at: now_unix_secs() - STAGING_TTL_SECS - 10,
        });

        let err = cache
            .get("stg-expired-1")
            .expect_err("expired entry must fail");
        assert!(matches!(err, ZevanError::NotFound(_)));
        assert!(!root.exists());
    }

    #[test]
    fn staging_cache_serializes_preview_read_against_concurrent_remove() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("stg-concurrent-1");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("SKILL.md"), "hello").unwrap();

        let cache = Arc::new(SkillImportStagingCache::default());
        cache.insert(StagedImportEntry {
            logo_png: None,
            staging_id: "stg-concurrent-1".into(),
            source_type: "local".into(),
            source_ref: "demo".into(),
            source_commit: None,
            fallback_reason: None,
            staging_root: root.clone(),
            candidates: Vec::new(),
            created_at: now_unix_secs(),
        });

        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();

        let reader_cache = Arc::clone(&cache);
        let reader = std::thread::spawn(move || {
            reader_cache.with_entry_read("stg-concurrent-1", |entry| {
                let file = fs::File::open(entry.staging_root.join("SKILL.md"))?;
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                let mut text = String::new();
                std::io::Read::read_to_string(&mut std::io::BufReader::new(file), &mut text)?;
                Ok(text)
            })
        });

        entered_rx.recv().unwrap();

        let remover_cache = Arc::clone(&cache);
        let (removed_tx, removed_rx) = std::sync::mpsc::channel();
        let remover = std::thread::spawn(move || {
            let removed = remover_cache.remove("stg-concurrent-1");
            removed_tx.send(removed).unwrap();
        });

        // Remover must stay blocked until the in-flight reader releases its shared lock
        assert!(removed_rx.recv_timeout(Duration::from_millis(80)).is_err());
        assert!(root.exists());

        release_tx.send(()).unwrap();
        let read_res = reader.join().unwrap().unwrap();
        assert_eq!(read_res, "hello");
        assert!(removed_rx.recv_timeout(Duration::from_secs(5)).unwrap());
        remover.join().unwrap();

        assert!(!root.exists());
        assert!(matches!(
            cache.with_entry_read("stg-concurrent-1", |_| Ok(())),
            Err(ZevanError::NotFound(_))
        ));
    }
}
