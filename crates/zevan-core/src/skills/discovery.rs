//! Git URL parsing and recursive `SKILL.md` candidate discovery inside repositories and folders.

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

use serde_json::Value;
use url::Url;
use walkdir::WalkDir;

use crate::{
    error::{ZevanError, ZevanResult},
    skills::{
        frontmatter::{SkillSecurityWarning, extract_frontmatter_from_files, scan_skill_security},
        fs_links::resolve_parent_symlinks,
        fs_util::{
            collect_skill_tree_sanitized, find_skill_md_path, format_posix_path,
            is_ignored_dir_name, resolve_contained_path, validate_skill_dir_name,
        },
        git_source::StagedSkillCandidate,
    },
};

/// Normalized input classification returned for live Git/GitHub link recognition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GitSourceInputKind {
    GithubRepo,
    OwnerRepoShorthand,
    GithubSubdir,
    GithubSkillMd,
    OtherGitUrl,
}

impl GitSourceInputKind {
    /// Returns the wire-stable snake_case input kind identifier.
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::GithubRepo => "github_repo",
            Self::OwnerRepoShorthand => "owner_repo",
            Self::GithubSubdir => "github_subdir",
            Self::GithubSkillMd => "github_skill_md",
            Self::OtherGitUrl => "other_git_url",
        }
    }
}

/// Valid GitHub and shorthand input examples surfaced when link recognition fails.
pub(crate) const GIT_SOURCE_INPUT_EXAMPLES: &[&str] = &[
    "owner/repo",
    "https://github.com/owner/repo",
    "https://github.com/owner/repo/tree/main/skills/my-skill",
    "https://github.com/owner/repo/blob/main/skills/my-skill/SKILL.md",
];

/// Structured result of recognizing a pasted GitHub or Git skill link without network I/O.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RecognizedGitSource {
    pub kind: GitSourceInputKind,
    pub parsed: ParsedGitSource,
}

/// Structured validation failure returned when a pasted skill link cannot be recognized.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GitSourceValidationError {
    pub code: &'static str,
    pub message: String,
    pub examples: Vec<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedGitSource {
    pub repo_url: String,
    pub canonical_ref: String,
    pub github_repo: Option<(String, String)>,
    pub branch_hint: Option<String>,
    pub subpath_hint: Option<String>,
    pub ref_and_subpath_segs: Vec<String>,
}

fn normalize_schemeless_github(trimmed: &str) -> Option<String> {
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("github.com/")
        || lower.starts_with("www.github.com/")
        || lower.starts_with("raw.githubusercontent.com/")
    {
        return Some(format!("https://{trimmed}"));
    }
    None
}

/// Synchronously recognizes a GitHub repo, `owner/repo`, subdirectory, or `SKILL.md` link and returns examples on error.
pub(crate) fn recognize_git_source_input(
    raw: &str,
) -> Result<RecognizedGitSource, GitSourceValidationError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(GitSourceValidationError {
            code: "empty_source",
            message: "git source cannot be empty".into(),
            examples: GIT_SOURCE_INPUT_EXAMPLES.to_vec(),
        });
    }
    let parsed = parse_git_source(trimmed).map_err(|err| GitSourceValidationError {
        code: classify_git_source_error(trimmed, &err.to_string()),
        message: err.to_string(),
        examples: GIT_SOURCE_INPUT_EXAMPLES.to_vec(),
    })?;
    let kind = classify_recognized_kind(trimmed, &parsed);
    Ok(RecognizedGitSource { kind, parsed })
}

fn classify_git_source_error(trimmed: &str, msg: &str) -> &'static str {
    if trimmed.chars().any(char::is_whitespace) {
        return "whitespace_in_url";
    }
    if msg.contains("file link must point to a SKILL.md") {
        return "unsupported_blob_file";
    }
    if msg.contains("invalid git branch reference") || msg.contains("missing branch or ref") {
        return "invalid_branch_ref";
    }
    if msg.contains("GitHub") {
        return "invalid_github_url";
    }
    "invalid_git_source"
}

fn classify_recognized_kind(trimmed: &str, parsed: &ParsedGitSource) -> GitSourceInputKind {
    if parsed.github_repo.is_none() {
        return GitSourceInputKind::OtherGitUrl;
    }
    if parse_owner_repo_shorthand(trimmed).is_some() {
        return GitSourceInputKind::OwnerRepoShorthand;
    }
    let lower = trimmed.to_ascii_lowercase();
    let without_query = lower.split(['?', '#']).next().unwrap_or(&lower);
    if without_query.contains("/blob/")
        || without_query.contains("raw.githubusercontent.com/")
        || without_query.ends_with("/skill.md")
    {
        return GitSourceInputKind::GithubSkillMd;
    }
    if parsed.branch_hint.is_some() || parsed.subpath_hint.is_some() {
        return GitSourceInputKind::GithubSubdir;
    }
    GitSourceInputKind::GithubRepo
}

/// Parses an `owner/repo` shorthand or full repository URL safely while stripping credentials.
pub(crate) fn parse_git_source(raw: &str) -> ZevanResult<ParsedGitSource> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ZevanError::Validation("git source cannot be empty".into()));
    }
    if trimmed.starts_with('-') || trimmed.contains("ext::") {
        return Err(ZevanError::Validation("invalid git source syntax".into()));
    }
    if trimmed.chars().any(char::is_whitespace) {
        return Err(ZevanError::Validation(
            "git source URL cannot contain whitespace".into(),
        ));
    }

    if let Some((owner, repo)) = parse_owner_repo_shorthand(trimmed) {
        let repo_url = format!("https://github.com/{owner}/{repo}.git");
        return Ok(ParsedGitSource {
            repo_url,
            canonical_ref: format!("https://github.com/{owner}/{repo}"),
            github_repo: Some((owner, repo)),
            branch_hint: None,
            subpath_hint: None,
            ref_and_subpath_segs: Vec::new(),
        });
    }

    if let Some(with_scheme) = normalize_schemeless_github(trimmed) {
        return parse_http_git_url(&with_scheme);
    }

    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        return parse_http_git_url(trimmed);
    }

    if trimmed.starts_with("ssh://") {
        let url = Url::parse(trimmed)
            .map_err(|e| ZevanError::Validation(format!("invalid ssh git URL: {e}")))?;
        if url.password().is_some() {
            return Err(ZevanError::Validation(
                "ssh git URL must not contain embedded password".into(),
            ));
        }
        validate_ssh_url_authority(&url)?;
        return Ok(ParsedGitSource {
            repo_url: trimmed.to_string(),
            canonical_ref: trimmed.to_string(),
            github_repo: None,
            branch_hint: None,
            subpath_hint: None,
            ref_and_subpath_segs: Vec::new(),
        });
    }

    if let Some(after_at) = trimmed.strip_prefix("git@") {
        let Some((host, repo_path)) = after_at.split_once(':') else {
            return Err(ZevanError::Validation(
                "invalid scp-style ssh git URL; expected `git@host:path`".into(),
            ));
        };
        if has_dash_prefix(host) || host.is_empty() || host.contains('/') || repo_path.is_empty() {
            return Err(ZevanError::Validation(
                "invalid ssh git host or repository path".into(),
            ));
        }
        return Ok(ParsedGitSource {
            repo_url: trimmed.to_string(),
            canonical_ref: trimmed.to_string(),
            github_repo: None,
            branch_hint: None,
            subpath_hint: None,
            ref_and_subpath_segs: Vec::new(),
        });
    }

    if let Some(after_file) = trimmed.strip_prefix("file://") {
        if after_file.is_empty() {
            return Err(ZevanError::Validation(
                "file git URL missing repository path".into(),
            ));
        }
        return Ok(ParsedGitSource {
            repo_url: trimmed.to_string(),
            canonical_ref: trimmed.to_string(),
            github_repo: None,
            branch_hint: None,
            subpath_hint: None,
            ref_and_subpath_segs: Vec::new(),
        });
    }

    Err(ZevanError::Validation(
        "git source must be `owner/repo` or a valid repository URL".into(),
    ))
}

fn has_dash_prefix(raw: &str) -> bool {
    raw.starts_with('-') || raw.to_ascii_lowercase().starts_with("%2d")
}

fn validate_ssh_url_authority(url: &Url) -> ZevanResult<()> {
    let user = url.username();
    if has_dash_prefix(user) {
        return Err(ZevanError::Validation(
            "ssh git URL username must not start with `-`".into(),
        ));
    }
    let host = url
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| ZevanError::Validation("ssh git URL missing host".into()))?;
    if has_dash_prefix(host) {
        return Err(ZevanError::Validation(
            "ssh git URL host must not start with `-`".into(),
        ));
    }
    Ok(())
}

fn parse_owner_repo_shorthand(raw: &str) -> Option<(String, String)> {
    if raw.contains("://") || raw.contains(':') || raw.contains('\\') {
        return None;
    }
    let parts: Vec<&str> = raw.trim_matches('/').split('/').collect();
    if parts.len() != 2 {
        return None;
    }
    let (owner, repo) = (parts[0], parts[1].strip_suffix(".git").unwrap_or(parts[1]));
    if is_valid_git_slug(owner) && is_valid_git_slug(repo) {
        Some((owner.to_string(), repo.to_string()))
    } else {
        None
    }
}

/// Returns whether a Git branch or tag ref name is safe for CLI arguments and archive URLs.
pub(crate) fn is_valid_git_branch_ref(branch: &str) -> bool {
    if branch.is_empty() || branch.len() > 200 {
        return false;
    }
    if branch.starts_with(['-', '.', '/'])
        || branch.ends_with(['.', '/'])
        || branch.ends_with(".lock")
        || branch.contains("..")
        || branch.contains("//")
        || branch.contains("@{")
    {
        return false;
    }
    for seg in branch.split('/') {
        if seg.is_empty() || seg.starts_with('.') || seg.ends_with('.') || seg.ends_with(".lock") {
            return false;
        }
    }
    branch
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/'))
}

fn is_valid_git_slug(seg: &str) -> bool {
    !seg.is_empty()
        && seg != "."
        && seg != ".."
        && !seg.starts_with('.')
        && !seg.starts_with('-')
        && seg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

fn split_ref_and_subpath_tail(
    raw_tail: &[&str],
    is_blob: bool,
) -> ZevanResult<(Vec<String>, Option<String>, Option<String>)> {
    let mut tail: Vec<String> = raw_tail.iter().map(|s| (*s).to_string()).collect();
    if is_blob {
        if tail
            .last()
            .is_some_and(|s| s.eq_ignore_ascii_case("SKILL.md"))
        {
            tail.pop();
        } else {
            return Err(ZevanError::Validation(
                "file link must point to a SKILL.md file".into(),
            ));
        }
    }
    let Some(first) = tail.first() else {
        return Err(ZevanError::Validation(
            "invalid git tree/blob URL missing branch or ref".into(),
        ));
    };
    if !is_valid_git_branch_ref(first) {
        return Err(ZevanError::Validation(format!(
            "invalid git branch reference `{first}`"
        )));
    }
    let subpath_hint = (tail.len() > 1).then(|| tail[1..].join("/"));
    Ok((tail.clone(), Some(first.clone()), subpath_hint))
}

fn format_base_origin(url: &Url) -> ZevanResult<String> {
    let host = url
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| ZevanError::Validation("git URL missing host".into()))?;
    if has_dash_prefix(host) {
        return Err(ZevanError::Validation(
            "git URL host must not start with `-`".into(),
        ));
    }
    let host_part = if let Some(port) = url.port() {
        format!("{host}:{port}")
    } else {
        host.to_string()
    };
    Ok(format!("{}://{host_part}", url.scheme()))
}

/// Builds the canonical `source_ref` preserving `branch_hint` without subpaths so update checks track the right ref.
pub(crate) fn build_canonical_git_ref(
    base_ref: &str,
    branch: Option<&str>,
    is_gitlab_dash: bool,
) -> String {
    let clean_base = base_ref.trim_end_matches('/');
    match branch.map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) if is_gitlab_dash => format!("{clean_base}/-/tree/{b}"),
        Some(b) => format!("{clean_base}/tree/{b}"),
        None => clean_base.to_string(),
    }
}

fn parse_http_git_url(raw: &str) -> ZevanResult<ParsedGitSource> {
    let mut url =
        Url::parse(raw).map_err(|e| ZevanError::Validation(format!("invalid git URL: {e}")))?;
    // Strip embedded credentials, queries, and fragments so tokens never reach DB, API, or backups
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_query(None);
    url.set_fragment(None);

    let origin = format_base_origin(&url)?;
    let host_lower = url.host_str().unwrap_or_default().to_ascii_lowercase();
    let segs: Vec<&str> = url
        .path_segments()
        .map(|it| it.filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();

    if host_lower == "github.com" || host_lower == "www.github.com" {
        if segs.len() < 2 {
            return Err(ZevanError::Validation(
                "invalid GitHub repository URL".into(),
            ));
        }
        let owner = segs[0];
        let repo = segs[1].strip_suffix(".git").unwrap_or(segs[1]);
        if !is_valid_git_slug(owner) || !is_valid_git_slug(repo) {
            return Err(ZevanError::Validation(
                "invalid GitHub owner or repository name".into(),
            ));
        }
        let (tail, branch_hint, subpath_hint) = if segs.len() == 2 {
            (Vec::new(), None, None)
        } else if segs[2] == "tree" || segs[2] == "blob" {
            if segs.len() < 4 {
                return Err(ZevanError::Validation(
                    "invalid GitHub tree/blob URL missing branch or ref".into(),
                ));
            }
            split_ref_and_subpath_tail(&segs[3..], segs[2] == "blob")?
        } else {
            return Err(ZevanError::Validation(
                "unsupported GitHub URL path; use repository root, /tree/<branch>/<path>, or /blob/<branch>/.../SKILL.md".into(),
            ));
        };
        let github_origin = format!("{}://github.com", url.scheme());
        let base_repo = format!("{github_origin}/{owner}/{repo}");
        return Ok(ParsedGitSource {
            repo_url: format!("{base_repo}.git"),
            canonical_ref: build_canonical_git_ref(&base_repo, branch_hint.as_deref(), false),
            github_repo: Some((owner.to_string(), repo.to_string())),
            branch_hint,
            subpath_hint,
            ref_and_subpath_segs: tail,
        });
    }

    if host_lower == "raw.githubusercontent.com" {
        if segs.len() < 4 {
            return Err(ZevanError::Validation(
                "invalid raw GitHub SKILL.md URL".into(),
            ));
        }
        let owner = segs[0];
        let repo = segs[1].strip_suffix(".git").unwrap_or(segs[1]);
        if !is_valid_git_slug(owner) || !is_valid_git_slug(repo) {
            return Err(ZevanError::Validation(
                "invalid GitHub owner or repository name".into(),
            ));
        }
        let tail_slice =
            if segs.len() >= 6 && segs[2] == "refs" && (segs[3] == "heads" || segs[3] == "tags") {
                &segs[4..]
            } else {
                &segs[2..]
            };
        let (tail, branch_hint, subpath_hint) = split_ref_and_subpath_tail(tail_slice, true)?;
        let base_repo = format!("https://github.com/{owner}/{repo}");
        return Ok(ParsedGitSource {
            repo_url: format!("{base_repo}.git"),
            canonical_ref: build_canonical_git_ref(&base_repo, branch_hint.as_deref(), false),
            github_repo: Some((owner.to_string(), repo.to_string())),
            branch_hint,
            subpath_hint,
            ref_and_subpath_segs: tail,
        });
    }

    // GitLab / Gitee `/-/tree/<ref>/...` or `/-/blob/<ref>/.../SKILL.md`
    if let Some(dash_idx) = segs.iter().position(|&s| s == "-")
        && dash_idx >= 2
        && segs
            .get(dash_idx + 1)
            .is_some_and(|&m| m == "tree" || m == "blob")
        && segs.len() >= dash_idx + 3
    {
        let mut repo_segs: Vec<String> =
            segs[..dash_idx].iter().map(|s| (*s).to_string()).collect();
        if let Some(last) = repo_segs.last_mut() {
            *last = last.strip_suffix(".git").unwrap_or(last).to_string();
        }
        if repo_segs.iter().all(|s| is_valid_git_slug(s)) {
            let is_blob = segs[dash_idx + 1] == "blob";
            let (tail, branch_hint, subpath_hint) =
                split_ref_and_subpath_tail(&segs[dash_idx + 2..], is_blob)?;
            let base_repo = format!("{origin}/{}", repo_segs.join("/"));
            return Ok(ParsedGitSource {
                repo_url: format!("{base_repo}.git"),
                canonical_ref: build_canonical_git_ref(&base_repo, branch_hint.as_deref(), true),
                github_repo: None,
                branch_hint,
                subpath_hint,
                ref_and_subpath_segs: tail,
            });
        }
    }

    // Gitee / Forgejo `/owner/repo/tree/<ref>/...` or `/blob/<ref>/...`
    if segs.len() >= 4
        && (segs[2] == "tree" || segs[2] == "blob")
        && is_valid_git_slug(segs[0])
        && is_valid_git_slug(segs[1].strip_suffix(".git").unwrap_or(segs[1]))
    {
        let owner = segs[0];
        let repo = segs[1].strip_suffix(".git").unwrap_or(segs[1]);
        let (tail, branch_hint, subpath_hint) =
            split_ref_and_subpath_tail(&segs[3..], segs[2] == "blob")?;
        let base_repo = format!("{origin}/{owner}/{repo}");
        return Ok(ParsedGitSource {
            repo_url: format!("{base_repo}.git"),
            canonical_ref: build_canonical_git_ref(&base_repo, branch_hint.as_deref(), false),
            github_repo: None,
            branch_hint,
            subpath_hint,
            ref_and_subpath_segs: tail,
        });
    }

    let clean_url = url.to_string().trim_end_matches('/').to_string();
    Ok(ParsedGitSource {
        canonical_ref: clean_url.clone(),
        repo_url: clean_url,
        github_repo: None,
        branch_hint: None,
        subpath_hint: None,
        ref_and_subpath_segs: Vec::new(),
    })
}

fn sanitize_dir_slug_opt(raw_hint: &str) -> Option<String> {
    let sanitized: String = raw_hint
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = sanitized.trim_matches(['-', '.']);
    if trimmed.is_empty() {
        return None;
    }
    validate_skill_dir_name(trimmed).ok()
}

fn collect_manifest_declared_dirs(
    search_root: &Path,
    seen_roots: &mut HashSet<PathBuf>,
    skill_dirs: &mut Vec<PathBuf>,
) {
    for rel_manifest in [
        ".claude-plugin/marketplace.json",
        ".claude-plugin/plugin.json",
        "plugin.json",
    ] {
        let manifest_path = search_root.join(rel_manifest);
        let Ok(raw) = fs::read_to_string(&manifest_path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let mut declared_paths: Vec<String> = Vec::new();
        collect_manifest_path_strings(&val, &mut declared_paths);
        for raw_rel in declared_paths {
            let trimmed = raw_rel.trim().trim_start_matches("./");
            if trimmed.is_empty() {
                continue;
            }
            if let Ok((_, candidate_path)) = resolve_contained_path(search_root, trimmed)
                && candidate_path.is_dir()
                && find_skill_md_path(&candidate_path).is_some()
            {
                let canon = resolve_parent_symlinks(&candidate_path);
                if seen_roots.insert(canon.clone()) {
                    skill_dirs.push(canon);
                }
            }
        }
    }
}

fn collect_manifest_path_strings(val: &Value, out: &mut Vec<String>) {
    match val {
        Value::Object(map) => {
            if let Some(skills_val) = map.get("skills") {
                match skills_val {
                    Value::String(s) => out.push(s.clone()),
                    Value::Array(arr) => {
                        for item in arr {
                            match item {
                                Value::String(s) => out.push(s.clone()),
                                Value::Object(_) => collect_manifest_path_strings(item, out),
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
            }
            if let Some(Value::String(src)) = map.get("source") {
                out.push(src.clone());
            }
            if let Some(Value::Array(plugins)) = map.get("plugins") {
                for p in plugins {
                    collect_manifest_path_strings(p, out);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                collect_manifest_path_strings(item, out);
            }
        }
        _ => {}
    }
}

/// Discovers skill directories containing `SKILL.md` across standard layouts and plugin manifests.
pub(crate) fn discover_skills_in_dir(
    root: &Path,
    default_root_name: &str,
    subpath_hint: Option<&str>,
    strip_single_wrapper: bool,
) -> ZevanResult<(PathBuf, Vec<StagedSkillCandidate>)> {
    let mut scan_base = resolve_parent_symlinks(root);
    if strip_single_wrapper && find_skill_md_path(&scan_base).is_none() {
        let mut child_dirs = Vec::new();
        for entry in fs::read_dir(&scan_base)? {
            let entry = entry?;
            let path = entry.path();
            if path.is_dir() && entry.file_name() != "__MACOSX" {
                child_dirs.push(path);
            }
        }
        // Only strip top-level wrapper when it is an archive/repo container, not a single skill folder itself
        if child_dirs.len() == 1 && find_skill_md_path(&child_dirs[0]).is_none() {
            scan_base = resolve_parent_symlinks(&child_dirs.remove(0));
        }
    }

    let search_root = if let Some(hint) = subpath_hint {
        let (_, target) = resolve_contained_path(&scan_base, hint)?;
        if !target.exists() {
            return Err(ZevanError::NotFound(format!(
                "subpath `{hint}` not found inside source"
            )));
        }
        resolve_parent_symlinks(&target)
    } else {
        scan_base.clone()
    };

    let mut skill_dirs = Vec::new();
    let mut seen_roots: HashSet<PathBuf> = HashSet::new();
    collect_manifest_declared_dirs(&search_root, &mut seen_roots, &mut skill_dirs);

    let mut iter = WalkDir::new(&search_root)
        .max_depth(6)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter();
    while let Some(entry_res) = iter.next() {
        let Ok(entry) = entry_res else {
            continue;
        };
        let path = entry.path();
        if entry.file_type().is_dir() {
            let name = entry.file_name().to_string_lossy();
            if is_ignored_dir_name(&name)
                || matches!(name.as_ref(), "target" | "dist" | "build" | "__MACOSX")
            {
                iter.skip_current_dir();
                continue;
            }
            if find_skill_md_path(path).is_some() {
                let canon = resolve_parent_symlinks(path);
                if seen_roots.insert(canon.clone()) {
                    skill_dirs.push(canon);
                }
                iter.skip_current_dir();
            }
        }
    }

    let mut candidates = Vec::with_capacity(skill_dirs.len());
    for skill_dir in skill_dirs {
        let rel = skill_dir
            .strip_prefix(&scan_base)
            .unwrap_or_else(|_| Path::new(""));
        let rel_str = rel
            .components()
            .filter_map(|c| c.as_os_str().to_str())
            .collect::<Vec<_>>()
            .join("/");
        let subpath = if rel_str.is_empty() {
            ".".to_string()
        } else {
            rel_str
        };

        let tree = collect_skill_tree_sanitized(&skill_dir)?;
        let fm = extract_frontmatter_from_files(&tree.files);
        let mut warnings = scan_skill_security(&tree.files);
        for skipped in &tree.skipped_symlinks {
            warnings.push(SkillSecurityWarning {
                severity: "warning".into(),
                category: "symlink_escape".into(),
                code: "symlink_escape".into(),
                file_path: skipped.clone(),
                line: 0,
                message: format!(
                    "Skipped escaping or dangling symlink `{}`",
                    format_posix_path(Path::new(skipped))
                ),
                excerpt: skipped.clone(),
            });
        }

        let folder_slug = skill_dir
            .file_name()
            .and_then(|s| s.to_str())
            .and_then(sanitize_dir_slug_opt);
        let fm_slug = fm.name.as_deref().and_then(sanitize_dir_slug_opt);
        let default_slug = sanitize_dir_slug_opt(default_root_name);
        let dir_name = if subpath == "." {
            fm_slug
                .or(default_slug)
                .unwrap_or_else(|| "imported-skill".to_string())
        } else {
            folder_slug
                .or(fm_slug)
                .or(default_slug)
                .unwrap_or_else(|| "imported-skill".to_string())
        };
        let display_name = fm
            .name
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| dir_name.clone());

        candidates.push(StagedSkillCandidate {
            subpath,
            dir_name,
            display_name,
            description: fm.description.unwrap_or_default(),
            tags: fm.tags,
            content_hash: tree.content_hash,
            file_count: tree.file_count,
            total_bytes: tree.total_bytes,
            warnings,
            source_dir: skill_dir,
        });
    }

    Ok((scan_base, candidates))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_credentials_stripped_blob_gitlab_and_slash_branches() {
        let stripped = parse_git_source(
            "https://oauth2:tok_secret_123@github.com/acme/demo-skills/tree/dev/skills/alpha?tab=1#top",
        )
        .unwrap();
        assert_eq!(stripped.repo_url, "https://github.com/acme/demo-skills.git");
        assert_eq!(
            stripped.canonical_ref,
            "https://github.com/acme/demo-skills/tree/dev"
        );
        assert_eq!(stripped.branch_hint.as_deref(), Some("dev"));
        assert_eq!(stripped.subpath_hint.as_deref(), Some("skills/alpha"));
        assert!(!stripped.canonical_ref.contains("tok_secret_123"));
        assert!(!stripped.repo_url.contains("tok_secret_123"));

        let blob = parse_git_source(
            "https://github.com/acme/demo-skills/blob/v1.2.0/skills/beta/SKILL.md",
        )
        .unwrap();
        assert_eq!(blob.branch_hint.as_deref(), Some("v1.2.0"));
        assert_eq!(blob.subpath_hint.as_deref(), Some("skills/beta"));
        assert_eq!(
            blob.canonical_ref,
            "https://github.com/acme/demo-skills/tree/v1.2.0"
        );

        let gitlab =
            parse_git_source("https://gitlab.com/org/sub/repo/-/tree/main/skills/gamma").unwrap();
        assert_eq!(gitlab.repo_url, "https://gitlab.com/org/sub/repo.git");
        assert_eq!(
            gitlab.canonical_ref,
            "https://gitlab.com/org/sub/repo/-/tree/main"
        );
        assert_eq!(gitlab.branch_hint.as_deref(), Some("main"));
        assert_eq!(gitlab.subpath_hint.as_deref(), Some("skills/gamma"));

        let gitee =
            parse_git_source("https://gitee.com/acme/skills/tree/release/v2/my-skill").unwrap();
        assert_eq!(gitee.repo_url, "https://gitee.com/acme/skills.git");
        assert_eq!(
            gitee.ref_and_subpath_segs,
            vec!["release", "v2", "my-skill"]
        );

        assert!(is_valid_git_branch_ref("feat/foo-1.0"));
        assert!(!is_valid_git_branch_ref("feat//foo"));
        assert!(!is_valid_git_branch_ref("feat/.hidden"));
    }

    #[test]
    fn discovery_preserves_manifest_subpaths_single_skill_dir_and_cjk_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        fs::create_dir_all(root.join(".claude-plugin")).unwrap();
        fs::write(
            root.join(".claude-plugin/marketplace.json"),
            r#"{"plugins":[{"skills":["./packs/alpha"]}]}"#,
        )
        .unwrap();
        fs::create_dir_all(root.join("packs/alpha")).unwrap();
        fs::write(
            root.join("packs/alpha/SKILL.md"),
            "---\nname: alpha\ndescription: Manifest skill\n---\nBody\n",
        )
        .unwrap();

        let (_, cands) = discover_skills_in_dir(&root, "repo", None, false).unwrap();
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0].subpath, "packs/alpha");

        #[cfg(windows)]
        {
            let unc_root = PathBuf::from(format!(r"\\?\{}", root.display()));
            let (_, unc_cands) = discover_skills_in_dir(&unc_root, "repo", None, false).unwrap();
            assert_eq!(unc_cands.len(), 1);
            assert_eq!(unc_cands[0].subpath, "packs/alpha");
        }

        // Single-skill archive folder must not strip `my-cool-skill` into `.`
        let single_archive = tmp.path().join("single-archive");
        fs::create_dir_all(single_archive.join("my-cool-skill")).unwrap();
        fs::write(
            single_archive.join("my-cool-skill/SKILL.md"),
            "---\nname: \"代码审查助手\"\n---\nBody\n",
        )
        .unwrap();
        let (_, single_cands) =
            discover_skills_in_dir(&single_archive, "archive-stem", None, true).unwrap();
        assert_eq!(single_cands.len(), 1);
        assert_eq!(single_cands[0].subpath, "my-cool-skill");
        assert_eq!(single_cands[0].dir_name, "my-cool-skill");
        assert_eq!(single_cands[0].display_name, "代码审查助手");

        // Root SKILL.md with CJK name falls back to archive stem (`default_root_name`)
        let root_cjk = tmp.path().join("root-cjk");
        fs::create_dir_all(&root_cjk).unwrap();
        fs::write(
            root_cjk.join("SKILL.md"),
            "---\nname: \"代码审查助手\"\n---\nBody\n",
        )
        .unwrap();
        let (_, cjk_cands) =
            discover_skills_in_dir(&root_cjk, "code-reviewer", None, true).unwrap();
        assert_eq!(cjk_cands[0].dir_name, "code-reviewer");
        assert_eq!(cjk_cands[0].display_name, "代码审查助手");
    }

    #[test]
    fn non_forge_and_local_git_sources_preserve_dot_git_suffix() {
        let local_bare = parse_git_source("file:///tmp/skills/upstream.git").unwrap();
        assert_eq!(local_bare.repo_url, "file:///tmp/skills/upstream.git");
        assert_eq!(local_bare.canonical_ref, "file:///tmp/skills/upstream.git");

        let ssh_url = parse_git_source("ssh://git@git.example.com/team/skills.git").unwrap();
        assert_eq!(
            ssh_url.repo_url,
            "ssh://git@git.example.com/team/skills.git"
        );
        assert_eq!(
            ssh_url.canonical_ref,
            "ssh://git@git.example.com/team/skills.git"
        );

        let scp_ssh = parse_git_source("git@git.example.com:team/skills.git").unwrap();
        assert_eq!(scp_ssh.repo_url, "git@git.example.com:team/skills.git");
        assert_eq!(scp_ssh.canonical_ref, "git@git.example.com:team/skills.git");

        let self_hosted_http =
            parse_git_source("https://user:secret@git.example.com/team/skills.git?tab=1#top")
                .unwrap();
        assert_eq!(
            self_hosted_http.repo_url,
            "https://git.example.com/team/skills.git"
        );
        assert_eq!(
            self_hosted_http.canonical_ref,
            "https://git.example.com/team/skills.git"
        );

        let github = parse_git_source("https://github.com/acme/demo-skills.git").unwrap();
        assert_eq!(github.repo_url, "https://github.com/acme/demo-skills.git");
        assert_eq!(github.canonical_ref, "https://github.com/acme/demo-skills");

        let shorthand = parse_git_source("acme/demo-skills.git").unwrap();
        assert_eq!(
            shorthand.canonical_ref,
            "https://github.com/acme/demo-skills"
        );
    }

    #[test]
    fn recognizes_all_four_github_formats_raw_links_and_returns_examples_on_invalid_input() {
        let shorthand = recognize_git_source_input("acme/demo-skills").unwrap();
        assert_eq!(shorthand.kind, GitSourceInputKind::OwnerRepoShorthand);
        assert_eq!(shorthand.parsed.branch_hint, None);
        assert_eq!(shorthand.parsed.subpath_hint, None);

        let repo = recognize_git_source_input("www.github.com/acme/demo-skills").unwrap();
        assert_eq!(repo.kind, GitSourceInputKind::GithubRepo);
        assert_eq!(
            repo.parsed.canonical_ref,
            "https://github.com/acme/demo-skills"
        );

        let subdir = recognize_git_source_input(
            "https://github.com/acme/demo-skills/tree/release-v2/skills/reviewer",
        )
        .unwrap();
        assert_eq!(subdir.kind, GitSourceInputKind::GithubSubdir);
        assert_eq!(subdir.parsed.branch_hint.as_deref(), Some("release-v2"));
        assert_eq!(
            subdir.parsed.subpath_hint.as_deref(),
            Some("skills/reviewer")
        );

        let blob = recognize_git_source_input(
            "https://github.com/acme/demo-skills/blob/dev/skills/reviewer/SKILL.md",
        )
        .unwrap();
        assert_eq!(blob.kind, GitSourceInputKind::GithubSkillMd);
        assert_eq!(blob.parsed.branch_hint.as_deref(), Some("dev"));
        assert_eq!(blob.parsed.subpath_hint.as_deref(), Some("skills/reviewer"));

        let raw_link = recognize_git_source_input(
            "https://raw.githubusercontent.com/acme/demo-skills/refs/heads/main/skills/alpha/SKILL.md",
        )
        .unwrap();
        assert_eq!(raw_link.kind, GitSourceInputKind::GithubSkillMd);
        assert_eq!(raw_link.parsed.branch_hint.as_deref(), Some("main"));
        assert_eq!(
            raw_link.parsed.subpath_hint.as_deref(),
            Some("skills/alpha")
        );

        let bad_blob =
            recognize_git_source_input("https://github.com/acme/demo-skills/blob/main/README.md")
                .unwrap_err();
        assert_eq!(bad_blob.code, "unsupported_blob_file");
        assert_eq!(bad_blob.examples.len(), 4);

        let bad_issue = recognize_git_source_input("https://github.com/acme/demo-skills/issues/42")
            .unwrap_err();
        assert_eq!(bad_issue.code, "invalid_github_url");
        assert_eq!(bad_issue.examples.len(), 4);

        let bad_empty = recognize_git_source_input("   ").unwrap_err();
        assert_eq!(bad_empty.code, "empty_source");
        assert_eq!(bad_empty.examples.len(), 4);
    }

    #[test]
    fn blocks_dash_prefixed_hosts_and_userinfo_in_git_urls() {
        for bad in [
            "ssh://-oProxyCommand=evil/repo",
            "ssh://git@-oProxyCommand=evil/repo",
            "ssh://-oProxyCommand=evil@github.com/org/repo",
            "ssh://%2doProxyCommand=evil@github.com/org/repo",
            "ssh://git@%2devil/org/repo",
            "ssh:///only/path",
            "git@-evil:org/repo",
            "git@-oProxyCommand=sh:org/repo",
            "git@%2devil:org/repo",
            "git@:org/repo",
            "git@example.com:",
            "git@example.com/org/repo",
            "https://-evil.com/org/repo",
        ] {
            assert!(
                parse_git_source(bad).is_err(),
                "expected `{bad}` to be rejected"
            );
        }

        // Internal hyphens in legitimate usernames and hosts remain valid
        assert!(parse_git_source("ssh://deploy-user@my-git.example.com/org/repo.git").is_ok());
        assert!(parse_git_source("git@my-git.example.com:org/repo.git").is_ok());
    }
}
