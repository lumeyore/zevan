//! Zero-disk market skill preview routing, archive streaming, and guarded Git fallback handlers

use std::{fs, io::Read, sync::Arc, time::Duration};

use axum::{
    Json,
    extract::{Path, Query, State},
    response::IntoResponse,
};
use futures::StreamExt;
use serde::Deserialize;
use url::Url;

use crate::{
    api::skills::{build_skill_ctx, run_blocking},
    error::{ZevanError, ZevanResult},
    secret::sha256_hex,
    skills::{
        discovery::parse_git_source,
        fs_util::{
            MAX_TEXT_SNAPSHOT_BYTES, collect_skill_tree_sanitized, resolve_contained_path,
            validate_skill_rel_path,
        },
        git_source::inspect_git_skills as core_inspect_git,
    },
    state::GatewayState,
};

use super::{
    READS, archive, host,
    preview_cache::{
        MAX_PREVIEW_ARCHIVE_BYTES, MAX_PREVIEW_FILES, MarketPreviewFileContent,
        MarketPreviewFileEntry, MarketPreviewMode, MarketPreviewRequest, MarketPreviewResponse,
        PreviewEntryKind, PreviewReadTarget, decode_preview_file_bytes, is_valid_preview_id,
        pick_default_preview_file,
    },
    preview_github::{fetch_github_raw_file, preview_github_repo_source},
    preview_zip::{cap_preview_file_list, read_zip_entry_in_memory, scan_zip_bytes_in_memory},
};

pub(super) const PREVIEW_HTTP_TIMEOUT: Duration = Duration::from_secs(35);
pub(super) const MAX_REDIRECT_HOPS: usize = 5;

const GITHUB_API_BASE: &str = "https://api.github.com";
const GITHUB_RAW_BASE: &str = "https://raw.githubusercontent.com";

const KNOWN_NON_GITHUB_GIT_HOSTS: &[&str] = &[
    "gitlab.com",
    "gitee.com",
    "bitbucket.org",
    "codeberg.org",
    "gitcode.com",
    "git.sr.ht",
];

/// Query parameters for `GET /api/v1/market/skills/preview/{id}/read`
#[derive(Deserialize)]
pub(crate) struct MarketPreviewReadQuery {
    pub path: String,
}

/// Classified preview source target derived strictly from request parameters before I/O
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PreviewSourceTarget {
    MemoryZip {
        url: String,
        format: Option<String>,
    },
    GithubRepo {
        owner: String,
        repo: String,
        branch_hint: Option<String>,
        subpath: Option<String>,
    },
    NonGithubGit {
        url: String,
        subpath: Option<String>,
    },
}

#[derive(Clone, Copy)]
pub(super) struct PreviewHttpEnv<'a> {
    pub(super) client: &'a reqwest::Client,
    pub(super) github_api_base: &'a str,
    pub(super) github_raw_base: &'a str,
    pub(super) validate_market_host: bool,
}

fn prod_http_env() -> ZevanResult<PreviewHttpEnv<'static>> {
    let client = crate::sse_client::market_http_client()
        .map_err(|_| ZevanError::Internal("market HTTP client unavailable".into()))?;
    Ok(PreviewHttpEnv {
        client,
        github_api_base: GITHUB_API_BASE,
        github_raw_base: GITHUB_RAW_BASE,
        validate_market_host: true,
    })
}

/// Validates and normalizes an optional relative subpath parameter
pub(crate) fn normalize_preview_subpath(raw: Option<&str>) -> ZevanResult<Option<String>> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty() && *s != ".") else {
        return Ok(None);
    };
    let clean = trimmed.trim_matches('/');
    if clean.is_empty() || clean == "." {
        return Ok(None);
    }
    Ok(Some(validate_skill_rel_path(clean)?))
}

fn is_archive_like_path(path_lower: &str) -> bool {
    path_lower.ends_with(".zip")
        || path_lower.ends_with(".skill")
        || path_lower.ends_with(".tar.gz")
        || path_lower.ends_with(".tgz")
}

fn is_github_archive_url(url: &Url) -> bool {
    let host_lower = url.host_str().unwrap_or_default().to_ascii_lowercase();
    if host_lower == "codeload.github.com" {
        return true;
    }
    if host_lower != "github.com" && host_lower != "www.github.com" {
        return false;
    }
    let path_lower = url.path().to_ascii_lowercase();
    is_archive_like_path(&path_lower)
        || path_lower.contains("/archive/")
        || path_lower.contains("/releases/download/")
}

fn is_non_github_git_http_url(url: &Url) -> bool {
    let path_lower = url.path().to_ascii_lowercase();
    if is_archive_like_path(&path_lower) {
        return false;
    }
    if path_lower.ends_with(".git") {
        return true;
    }
    let host_lower = url.host_str().unwrap_or_default().to_ascii_lowercase();
    if !KNOWN_NON_GITHUB_GIT_HOSTS.contains(&host_lower.as_str()) {
        return false;
    }
    if path_lower.contains("/archive/")
        || path_lower.contains("/-/archive/")
        || path_lower.contains("/download")
        || path_lower.contains("/raw/")
        || path_lower.contains("/-/raw/")
    {
        return false;
    }
    let seg_count = url
        .path_segments()
        .map(|it| it.filter(|s| !s.is_empty()).count())
        .unwrap_or(0);
    seg_count >= 2
}

fn merge_github_subpath(
    url_subpath: Option<&str>,
    req_subpath: Option<&str>,
) -> ZevanResult<Option<String>> {
    let url_clean = normalize_preview_subpath(url_subpath)?;
    match (url_clean, req_subpath) {
        (None, None) => Ok(None),
        (Some(u), None) => Ok(Some(u)),
        (None, Some(r)) => Ok(Some(r.to_string())),
        (Some(u), Some(r)) => {
            if r == u || r.starts_with(&format!("{u}/")) {
                Ok(Some(r.to_string()))
            } else {
                Ok(Some(format!("{u}/{r}")))
            }
        }
    }
}

/// Classifies and validates a market preview request URL without performing any network or disk I/O
pub(crate) fn classify_preview_target(
    raw_url: &str,
    req_subpath: Option<&str>,
    format: Option<&str>,
    validate_market_host: bool,
) -> ZevanResult<PreviewSourceTarget> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.chars().any(char::is_whitespace) {
        return Err(ZevanError::Validation("invalid market preview URL".into()));
    }
    if trimmed.starts_with("file://") {
        return Err(ZevanError::Validation(
            "local file URLs are not allowed for market preview".into(),
        ));
    }

    if trimmed.starts_with("ssh://") || trimmed.starts_with("git@") {
        let parsed = parse_git_source(trimmed)?;
        if let Some((owner, repo)) = parsed.github_repo {
            let subpath = merge_github_subpath(parsed.subpath_hint.as_deref(), req_subpath)?;
            return Ok(PreviewSourceTarget::GithubRepo {
                owner,
                repo,
                branch_hint: parsed.branch_hint,
                subpath,
            });
        }
        return Ok(PreviewSourceTarget::NonGithubGit {
            url: trimmed.to_string(),
            subpath: req_subpath.map(str::to_string),
        });
    }

    let parsed_url = Url::parse(trimmed)
        .map_err(|_| ZevanError::Validation("invalid market preview URL".into()))?;
    if validate_market_host {
        host(&parsed_url)?;
    } else if !matches!(parsed_url.scheme(), "http" | "https") {
        return Err(ZevanError::Validation("invalid market preview URL".into()));
    }

    if is_github_archive_url(&parsed_url) {
        return Ok(PreviewSourceTarget::MemoryZip {
            url: trimmed.to_string(),
            format: format.map(str::to_string),
        });
    }

    let host_lower = parsed_url
        .host_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if matches!(
        host_lower.as_str(),
        "github.com" | "www.github.com" | "raw.githubusercontent.com"
    ) {
        let parsed = parse_git_source(trimmed)?;
        if let Some((owner, repo)) = parsed.github_repo {
            let subpath = merge_github_subpath(parsed.subpath_hint.as_deref(), req_subpath)?;
            return Ok(PreviewSourceTarget::GithubRepo {
                owner,
                repo,
                branch_hint: parsed.branch_hint,
                subpath,
            });
        }
    }

    if is_non_github_git_http_url(&parsed_url) {
        return Ok(PreviewSourceTarget::NonGithubGit {
            url: trimmed.to_string(),
            subpath: req_subpath.map(str::to_string),
        });
    }

    Ok(PreviewSourceTarget::MemoryZip {
        url: trimmed.to_string(),
        format: format.map(str::to_string),
    })
}

enum ArchiveFetchResult {
    Downloaded {
        bytes: Vec<u8>,
        content_type: Option<String>,
    },
    TooLarge,
    Fallback(&'static str),
}

async fn fetch_archive_bytes_for_preview(
    env: PreviewHttpEnv<'_>,
    initial_url: &str,
    max_bytes: usize,
) -> ArchiveFetchResult {
    let Ok(_permit) = READS.acquire().await else {
        return ArchiveFetchResult::Fallback("download_unavailable");
    };
    let Ok(mut url) = Url::parse(initial_url) else {
        return ArchiveFetchResult::Fallback("invalid_url");
    };

    let fetch_fut = async {
        for _ in 0..MAX_REDIRECT_HOPS {
            if env.validate_market_host && host(&url).is_err() {
                return ArchiveFetchResult::Fallback("blocked_redirect_host");
            }
            let resp = match env.client.get(url.clone()).send().await {
                Ok(resp) => resp,
                Err(_) => return ArchiveFetchResult::Fallback("network_error"),
            };
            if resp.status().is_redirection() {
                let Some(next_loc) = resp.headers().get("location").and_then(|v| v.to_str().ok())
                else {
                    return ArchiveFetchResult::Fallback("invalid_redirect");
                };
                match url.join(next_loc) {
                    Ok(joined) => {
                        url = joined;
                        continue;
                    }
                    Err(_) => return ArchiveFetchResult::Fallback("invalid_redirect"),
                }
            }
            if matches!(resp.status().as_u16(), 403 | 429) {
                return ArchiveFetchResult::Fallback("upstream_rate_limited");
            }
            if !resp.status().is_success() {
                return ArchiveFetchResult::Fallback("upstream_http_error");
            }
            if resp
                .content_length()
                .is_some_and(|declared| declared > max_bytes as u64)
            {
                return ArchiveFetchResult::TooLarge;
            }
            let content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_ascii_lowercase());
            let initial_cap = resp
                .content_length()
                .and_then(|n| usize::try_from(n).ok())
                .map_or(0, |n| n.min(max_bytes).min(256 * 1024));
            let mut out = Vec::with_capacity(initial_cap);
            let mut stream = resp.bytes_stream();
            while let Some(chunk_res) = stream.next().await {
                let Ok(chunk) = chunk_res else {
                    return ArchiveFetchResult::Fallback("stream_read_failed");
                };
                if out.len().saturating_add(chunk.len()) > max_bytes {
                    return ArchiveFetchResult::TooLarge;
                }
                out.extend_from_slice(&chunk);
            }
            return ArchiveFetchResult::Downloaded {
                bytes: out,
                content_type,
            };
        }
        ArchiveFetchResult::Fallback("too_many_redirects")
    };

    tokio::time::timeout(PREVIEW_HTTP_TIMEOUT, fetch_fut)
        .await
        .unwrap_or(ArchiveFetchResult::Fallback("download_timeout"))
}

fn detect_archive_format_hint(
    url: &str,
    explicit_format: Option<&str>,
    content_type: Option<&str>,
    bytes: &[u8],
) -> Option<&'static str> {
    if bytes.starts_with(b"PK\x03\x04") {
        return Some("zip");
    }
    if content_type.is_some_and(|ct| ct.contains("zip")) {
        return Some("zip");
    }
    if bytes.starts_with(&[31, 139]) {
        return Some("archive");
    }
    if explicit_format == Some("skill0-json") {
        return Some("skill0-json");
    }
    if explicit_format == Some("skill-md") {
        return Some("skill-md");
    }
    let path_lower = Url::parse(url)
        .ok()
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_default();
    if path_lower.ends_with("/skill.md") {
        return Some("skill-md");
    }
    if content_type.is_some_and(|ct| ct.contains("json"))
        || bytes
            .iter()
            .copied()
            .find(|b| !b.is_ascii_whitespace())
            .is_some_and(|b| b == b'{')
    {
        return Some("skill0-json");
    }
    None
}

async fn preview_memory_zip_source(
    state: &Arc<GatewayState>,
    env: PreviewHttpEnv<'_>,
    url: String,
    subpath: Option<String>,
    format: Option<String>,
    max_archive_bytes: usize,
) -> ZevanResult<MarketPreviewResponse> {
    let fetched = fetch_archive_bytes_for_preview(env, &url, max_archive_bytes).await;
    let (raw_bytes, content_type) = match fetched {
        ArchiveFetchResult::Downloaded {
            bytes,
            content_type,
        } => (bytes, content_type),
        ArchiveFetchResult::TooLarge => {
            return Ok(MarketPreviewResponse::empty_with_reason(
                MarketPreviewMode::Fallback,
                "archive_too_large",
            ));
        }
        ArchiveFetchResult::Fallback(reason) => {
            return Ok(MarketPreviewResponse::empty_with_reason(
                MarketPreviewMode::Fallback,
                reason,
            ));
        }
    };

    let url_for_work = url.clone();
    let subpath_for_work = subpath.clone();
    let format_for_work = format.clone();
    let prepared = run_blocking(move || {
        let raw_sha256 = sha256_hex(&raw_bytes);
        let Some(fmt_hint) = detect_archive_format_hint(
            &url_for_work,
            format_for_work.as_deref(),
            content_type.as_deref(),
            &raw_bytes,
        ) else {
            return Ok(None);
        };
        let zip_bytes = if fmt_hint == "zip" {
            raw_bytes
        } else {
            match archive::as_zip(raw_bytes, Some(fmt_hint)) {
                Ok(converted) => converted,
                Err(_) => return Ok(None),
            }
        };
        let Ok(scanned) = scan_zip_bytes_in_memory(&zip_bytes, subpath_for_work.as_deref()) else {
            return Ok(None);
        };
        Ok(Some((zip_bytes, raw_sha256, scanned)))
    })
    .await?;

    let Some((zip_bytes, raw_sha256, scanned)) = prepared else {
        return Ok(MarketPreviewResponse::empty_with_reason(
            MarketPreviewMode::Fallback,
            "unsupported_archive_format",
        ));
    };

    let payload_bytes = zip_bytes.len();
    let resp = MarketPreviewResponse {
        mode: MarketPreviewMode::MemoryZip,
        preview_id: None,
        reason: None,
        files: scanned.files,
        default_file: scanned.default_file,
        default_content: scanned.default_content,
    };
    let cached = state.market_preview_cache.insert(
        url,
        subpath,
        resp,
        PreviewEntryKind::MemoryZip {
            zip_bytes: Arc::new(zip_bytes),
            raw_sha256,
            entry_names: scanned.entry_names,
        },
        payload_bytes,
    );
    Ok(cached)
}

fn read_staged_file_bounded(
    candidate_dir: &std::path::Path,
    rel_path: &str,
) -> ZevanResult<MarketPreviewFileContent> {
    let (norm_rel, full) = resolve_contained_path(candidate_dir, rel_path)?;
    if !full.is_file() {
        return Err(ZevanError::NotFound(format!(
            "preview file `{norm_rel}` not found"
        )));
    }
    let file = fs::File::open(&full)?;
    let declared_size = file.metadata()?.len();
    let mut buf = Vec::with_capacity((declared_size as usize).min(MAX_TEXT_SNAPSHOT_BYTES + 1));
    file.take((MAX_TEXT_SNAPSHOT_BYTES + 1) as u64)
        .read_to_end(&mut buf)?;
    let truncated =
        buf.len() > MAX_TEXT_SNAPSHOT_BYTES || declared_size > MAX_TEXT_SNAPSHOT_BYTES as u64;
    Ok(decode_preview_file_bytes(
        norm_rel,
        &buf,
        Some(declared_size),
        truncated,
    ))
}

async fn preview_non_github_git_source(
    state: &Arc<GatewayState>,
    url: String,
    subpath: Option<String>,
    force_git_clone: bool,
) -> ZevanResult<MarketPreviewResponse> {
    if !force_git_clone {
        return Ok(MarketPreviewResponse::empty_with_reason(
            MarketPreviewMode::ManualGitRequired,
            "non_github_git_requires_manual_preview",
        ));
    }
    let staging_dir = {
        let _guard = state.read_skill_storage().await;
        build_skill_ctx(state).staging_dir
    };
    let Ok(entry) = core_inspect_git(&state.skill_staging, &staging_dir, &url).await else {
        return Ok(MarketPreviewResponse::empty_with_reason(
            MarketPreviewMode::Fallback,
            "git_preview_failed",
        ));
    };

    let staging = Arc::clone(&state.skill_staging);
    let staging_id = entry.staging_id.clone();
    let req_sub = subpath.clone();
    let scanned = run_blocking(move || {
        staging.with_entry_read(&staging_id, |staged| {
            let candidate = match req_sub.as_deref() {
                Some(target) => staged.candidates.iter().find(|c| c.subpath == target),
                None => staged.candidates.first(),
            }
            .or_else(|| staged.candidates.first())
            .ok_or_else(|| ZevanError::NotFound("no skill candidate found in repository".into()))?;
            let tree = collect_skill_tree_sanitized(&candidate.source_dir)?;
            let mut files: Vec<MarketPreviewFileEntry> = tree
                .files
                .into_iter()
                .map(|f| MarketPreviewFileEntry {
                    path: f.rel_path,
                    size: f.size_bytes,
                    is_dir: false,
                })
                .collect();
            cap_preview_file_list(&mut files, MAX_PREVIEW_FILES);
            let default_file = pick_default_preview_file(&files);
            let default_content = match default_file.as_deref() {
                Some(rel) => read_staged_file_bounded(&candidate.source_dir, rel).ok(),
                None => None,
            };
            Ok((
                candidate.subpath.clone(),
                files,
                default_file,
                default_content,
            ))
        })
    })
    .await;

    let Ok((resolved_subpath, files, default_file, default_content)) = scanned else {
        return Ok(MarketPreviewResponse::empty_with_reason(
            MarketPreviewMode::Fallback,
            "git_preview_failed",
        ));
    };

    let metadata_bytes = files
        .iter()
        .map(|f| f.path.len().saturating_add(32))
        .sum::<usize>()
        .max(64);
    let resp = MarketPreviewResponse {
        mode: MarketPreviewMode::Fallback,
        preview_id: None,
        reason: Some("git_clone_preview".into()),
        files,
        default_file,
        default_content,
    };
    let cached = state.market_preview_cache.insert(
        url,
        subpath,
        resp,
        PreviewEntryKind::StagedGit {
            staging_id: entry.staging_id,
            subpath: resolved_subpath,
        },
        metadata_bytes,
    );
    Ok(cached)
}

pub(super) async fn preview_skill_with_env(
    state: &Arc<GatewayState>,
    env: PreviewHttpEnv<'_>,
    req: MarketPreviewRequest,
    max_archive_bytes: usize,
) -> ZevanResult<MarketPreviewResponse> {
    let trimmed_url = req.url.trim().to_string();
    let norm_subpath = normalize_preview_subpath(req.subpath.as_deref())?;
    let target = classify_preview_target(
        &trimmed_url,
        norm_subpath.as_deref(),
        req.format.as_deref(),
        env.validate_market_host,
    )?;

    if let Some(cached) = state
        .market_preview_cache
        .get_by_key(&trimmed_url, norm_subpath.as_deref())
    {
        return Ok(cached);
    }

    match target {
        PreviewSourceTarget::MemoryZip { url, format } => {
            preview_memory_zip_source(state, env, url, norm_subpath, format, max_archive_bytes)
                .await
        }
        PreviewSourceTarget::GithubRepo {
            owner,
            repo,
            branch_hint,
            subpath,
        } => {
            preview_github_repo_source(
                state,
                env,
                trimmed_url,
                norm_subpath,
                owner,
                repo,
                branch_hint,
                subpath,
            )
            .await
        }
        PreviewSourceTarget::NonGithubGit { url, subpath } => {
            preview_non_github_git_source(state, url, subpath, req.force_git_clone).await
        }
    }
}

pub(super) async fn read_preview_file_with_env(
    state: &Arc<GatewayState>,
    env: PreviewHttpEnv<'_>,
    preview_id: &str,
    raw_path: &str,
) -> ZevanResult<MarketPreviewFileContent> {
    if !is_valid_preview_id(preview_id) {
        return Err(ZevanError::Validation("invalid preview ID".into()));
    }
    let norm_path = validate_skill_rel_path(raw_path)?;
    let target = state
        .market_preview_cache
        .lookup_read_target(preview_id, &norm_path)
        .ok_or_else(|| {
            ZevanError::NotFound(format!(
                "market preview `{preview_id}` expired or not found"
            ))
        })?;

    match target {
        PreviewReadTarget::MemoryZip {
            zip_bytes,
            entry_name,
        } => {
            let raw_name = entry_name.ok_or_else(|| {
                ZevanError::NotFound(format!("preview file `{norm_path}` not found"))
            })?;
            run_blocking(move || read_zip_entry_in_memory(&zip_bytes, &raw_name, &norm_path)).await
        }
        PreviewReadTarget::GithubApiCached(content) => Ok(content),
        PreviewReadTarget::GithubApiFetch {
            owner,
            repo,
            git_ref,
            repo_path,
        } => {
            let repo_path = repo_path.ok_or_else(|| {
                ZevanError::NotFound(format!("preview file `{norm_path}` not found"))
            })?;
            let content =
                fetch_github_raw_file(env, &owner, &repo, &git_ref, &repo_path, &norm_path).await?;
            state
                .market_preview_cache
                .cache_github_file(preview_id, content.clone());
            Ok(content)
        }
        PreviewReadTarget::StagedGit {
            staging_id,
            subpath,
        } => {
            let staging = Arc::clone(&state.skill_staging);
            run_blocking(move || {
                staging.with_entry_read(&staging_id, |entry| {
                    let candidate = entry
                        .candidates
                        .iter()
                        .find(|c| c.subpath == subpath)
                        .or_else(|| entry.candidates.first())
                        .ok_or_else(|| {
                            ZevanError::NotFound("staged preview candidate not found".into())
                        })?;
                    read_staged_file_bounded(&candidate.source_dir, &norm_path)
                })
            })
            .await
        }
    }
}

/// Handles `POST /api/v1/market/skills/preview` with zero disk writes for ZIP and GitHub sources
pub(in crate::api) async fn preview_skill(
    State(state): State<Arc<GatewayState>>,
    Json(req): Json<MarketPreviewRequest>,
) -> ZevanResult<impl IntoResponse> {
    let env = prod_http_env()?;
    let resp = preview_skill_with_env(&state, env, req, MAX_PREVIEW_ARCHIVE_BYTES).await?;
    Ok(Json(resp))
}

/// Handles `GET /api/v1/market/skills/preview/{id}/read?path=...` strictly within the cached preview
pub(in crate::api) async fn read_preview_file(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
    Query(q): Query<MarketPreviewReadQuery>,
) -> ZevanResult<impl IntoResponse> {
    let env = prod_http_env()?;
    let content = read_preview_file_with_env(&state, env, &id, &q.path).await?;
    Ok(Json(content))
}
