//! Zero-disk GitHub REST API tree listing and bounded raw file preview fetching

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use futures::StreamExt;
use serde::Deserialize;
use url::Url;

use crate::{
    error::{ZevanError, ZevanResult},
    skills::{
        discovery::is_valid_git_branch_ref,
        fs_util::{MAX_TEXT_SNAPSHOT_BYTES, should_ignore_rel_path, validate_skill_rel_path},
    },
    state::GatewayState,
};

use super::{
    READS, host,
    preview::{MAX_REDIRECT_HOPS, PREVIEW_HTTP_TIMEOUT, PreviewHttpEnv},
    preview_cache::{
        MAX_PREVIEW_FILES, MarketPreviewFileContent, MarketPreviewFileEntry, MarketPreviewMode,
        MarketPreviewResponse, PreviewEntryKind, decode_preview_file_bytes,
        pick_default_preview_file,
    },
    preview_zip::cap_preview_file_list,
};

const GITHUB_TREE_TIMEOUT: Duration = Duration::from_secs(20);
const GITHUB_TREE_MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Deserialize)]
struct GithubTreePayload {
    #[serde(default)]
    tree: Vec<GithubTreeItem>,
}

#[derive(Deserialize)]
struct GithubTreeItem {
    path: String,
    #[serde(rename = "type")]
    item_type: String,
    #[serde(default)]
    size: Option<u64>,
}

enum GithubTreeFetchOutcome {
    Ok {
        git_ref: String,
        tree: GithubTreePayload,
    },
    Fallback(&'static str),
}

fn build_github_tree_url(
    api_base: &str,
    owner: &str,
    repo: &str,
    git_ref: &str,
) -> ZevanResult<Url> {
    let mut url = Url::parse(api_base)
        .map_err(|_| ZevanError::Internal("invalid GitHub API base URL".into()))?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| ZevanError::Internal("invalid GitHub API URL".into()))?;
        segs.push("repos");
        segs.push(owner);
        segs.push(repo);
        segs.push("git");
        segs.push("trees");
        segs.extend(git_ref.split('/'));
    }
    url.query_pairs_mut().append_pair("recursive", "1");
    Ok(url)
}

fn build_github_raw_url(
    raw_base: &str,
    owner: &str,
    repo: &str,
    git_ref: &str,
    repo_path: &str,
) -> ZevanResult<Url> {
    let mut url = Url::parse(raw_base)
        .map_err(|_| ZevanError::Internal("invalid GitHub raw base URL".into()))?;
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| ZevanError::Internal("invalid GitHub raw URL".into()))?;
        segs.push(owner);
        segs.push(repo);
        segs.extend(git_ref.split('/'));
        segs.extend(repo_path.split('/'));
    }
    Ok(url)
}

async fn fetch_github_tree(
    env: PreviewHttpEnv<'_>,
    owner: &str,
    repo: &str,
    branch_hint: Option<&str>,
) -> GithubTreeFetchOutcome {
    let refs: Vec<&str> = match branch_hint {
        Some(branch) => {
            if !is_valid_git_branch_ref(branch) {
                return GithubTreeFetchOutcome::Fallback("invalid_git_ref");
            }
            vec![branch]
        }
        None => vec!["HEAD", "main", "master"],
    };

    let Ok(_permit) = READS.acquire().await else {
        return GithubTreeFetchOutcome::Fallback("github_api_unavailable");
    };

    for git_ref in refs {
        let Ok(url) = build_github_tree_url(env.github_api_base, owner, repo, git_ref) else {
            return GithubTreeFetchOutcome::Fallback("github_api_unavailable");
        };
        if env.validate_market_host && host(&url).is_err() {
            return GithubTreeFetchOutcome::Fallback("github_api_unavailable");
        }
        let req_fut = env
            .client
            .get(url)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .header("User-Agent", "Zevan/0.3")
            .send();
        let resp = match tokio::time::timeout(GITHUB_TREE_TIMEOUT, req_fut).await {
            Ok(Ok(resp)) => resp,
            _ => return GithubTreeFetchOutcome::Fallback("github_api_unavailable"),
        };
        let status = resp.status().as_u16();
        if status == 403 || status == 429 {
            return GithubTreeFetchOutcome::Fallback("github_rate_limited");
        }
        if status == 404 {
            continue;
        }
        if !resp.status().is_success() {
            return GithubTreeFetchOutcome::Fallback("github_api_unavailable");
        }
        let bytes = match tokio::time::timeout(
            GITHUB_TREE_TIMEOUT,
            crate::sse_client::read_response_bytes_bounded(
                resp,
                GITHUB_TREE_MAX_BYTES,
                "github tree",
            ),
        )
        .await
        {
            Ok(Ok(bytes)) => bytes,
            _ => return GithubTreeFetchOutcome::Fallback("github_api_unavailable"),
        };
        let Ok(tree) = serde_json::from_slice::<GithubTreePayload>(&bytes) else {
            return GithubTreeFetchOutcome::Fallback("github_api_invalid_response");
        };
        return GithubTreeFetchOutcome::Ok {
            git_ref: git_ref.to_string(),
            tree,
        };
    }

    GithubTreeFetchOutcome::Fallback("github_not_found")
}

/// Streams a single raw GitHub file into memory with a 1 MiB text truncation and binary guard
pub(super) async fn fetch_github_raw_file(
    env: PreviewHttpEnv<'_>,
    owner: &str,
    repo: &str,
    git_ref: &str,
    repo_path: &str,
    rel_path: &str,
) -> ZevanResult<MarketPreviewFileContent> {
    let _permit = READS
        .acquire()
        .await
        .map_err(|_| ZevanError::Internal("market preview semaphore closed".into()))?;
    let mut url = build_github_raw_url(env.github_raw_base, owner, repo, git_ref, repo_path)?;

    let fetch_fut = async {
        for _ in 0..MAX_REDIRECT_HOPS {
            if env.validate_market_host && host(&url).is_err() {
                return Err(ZevanError::Validation(
                    "blocked redirect host during preview file read".into(),
                ));
            }
            let resp = env
                .client
                .get(url.clone())
                .header("User-Agent", "Zevan/0.3")
                .send()
                .await
                .map_err(|_| ZevanError::Internal("failed to fetch preview file".into()))?;
            if resp.status().is_redirection() {
                let next_loc = resp
                    .headers()
                    .get("location")
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| ZevanError::Internal("invalid preview redirect".into()))?;
                url = url
                    .join(next_loc)
                    .map_err(|_| ZevanError::Internal("invalid preview redirect".into()))?;
                continue;
            }
            if resp.status().as_u16() == 404 {
                return Err(ZevanError::NotFound(format!(
                    "preview file `{rel_path}` not found"
                )));
            }
            if !resp.status().is_success() {
                return Err(ZevanError::Internal(format!(
                    "upstream returned HTTP {} for preview file",
                    resp.status()
                )));
            }
            let declared_size = resp.content_length();
            let mut stream = resp.bytes_stream();
            let mut buf = Vec::with_capacity(
                declared_size
                    .and_then(|n| usize::try_from(n).ok())
                    .map_or(0, |n| n.min(MAX_TEXT_SNAPSHOT_BYTES + 1)),
            );
            let mut stream_truncated = false;
            while let Some(chunk_res) = stream.next().await {
                let chunk = chunk_res
                    .map_err(|_| ZevanError::Internal("failed to stream preview file".into()))?;
                let remaining = (MAX_TEXT_SNAPSHOT_BYTES + 1).saturating_sub(buf.len());
                if chunk.len() >= remaining {
                    buf.extend_from_slice(&chunk[..remaining]);
                    stream_truncated = true;
                    break;
                }
                buf.extend_from_slice(&chunk);
            }
            return Ok(decode_preview_file_bytes(
                rel_path.to_string(),
                &buf,
                declared_size,
                stream_truncated,
            ));
        }
        Err(ZevanError::Internal(
            "too many redirects fetching preview file".into(),
        ))
    };

    tokio::time::timeout(PREVIEW_HTTP_TIMEOUT, fetch_fut)
        .await
        .map_err(|_| ZevanError::Internal("preview file fetch timed out".into()))?
}

/// Fetches a GitHub repository file tree and default `SKILL.md` into the in-memory preview cache
#[expect(
    clippy::too_many_arguments,
    reason = "Internal GitHub preview helper separates cache keys from resolved repository coordinates"
)]
pub(super) async fn preview_github_repo_source(
    state: &Arc<GatewayState>,
    env: PreviewHttpEnv<'_>,
    cache_url: String,
    cache_subpath: Option<String>,
    owner: String,
    repo: String,
    branch_hint: Option<String>,
    effective_subpath: Option<String>,
) -> ZevanResult<MarketPreviewResponse> {
    let (git_ref, tree) = match fetch_github_tree(env, &owner, &repo, branch_hint.as_deref()).await
    {
        GithubTreeFetchOutcome::Ok { git_ref, tree } => (git_ref, tree),
        GithubTreeFetchOutcome::Fallback(reason) => {
            return Ok(MarketPreviewResponse::empty_with_reason(
                MarketPreviewMode::Fallback,
                reason,
            ));
        }
    };

    let mut seen_lower = HashSet::new();
    let mut files = Vec::new();
    let mut all_repo_paths = HashMap::new();
    for item in tree.tree {
        if item.item_type != "blob" {
            continue;
        }
        let rel = match effective_subpath.as_deref() {
            Some(sub) => {
                let Some(rest) = item
                    .path
                    .strip_prefix(sub)
                    .and_then(|s| s.strip_prefix('/'))
                else {
                    continue;
                };
                rest
            }
            None => item.path.as_str(),
        };
        let Ok(clean_rel) = validate_skill_rel_path(rel) else {
            continue;
        };
        if should_ignore_rel_path(&clean_rel) {
            continue;
        }
        let lower = clean_rel.to_ascii_lowercase();
        if !seen_lower.insert(lower) {
            continue;
        }
        all_repo_paths.insert(clean_rel.clone(), item.path);
        files.push(MarketPreviewFileEntry {
            path: clean_rel,
            size: item.size.unwrap_or(0),
            is_dir: false,
        });
    }

    cap_preview_file_list(&mut files, MAX_PREVIEW_FILES);
    let allowed: HashSet<&str> = files.iter().map(|f| f.path.as_str()).collect();
    let repo_paths: HashMap<String, String> = all_repo_paths
        .into_iter()
        .filter(|(k, _)| allowed.contains(k.as_str()))
        .collect();

    let default_file = pick_default_preview_file(&files);
    let mut cached_files = HashMap::new();
    let mut cached_file_bytes = 0usize;
    let default_content = match default_file.as_deref() {
        Some(rel_path) => match repo_paths.get(rel_path) {
            Some(repo_path) => {
                match fetch_github_raw_file(env, &owner, &repo, &git_ref, repo_path, rel_path).await
                {
                    Ok(content) => {
                        cached_file_bytes = cached_file_bytes.saturating_add(content.content.len());
                        cached_files.insert(rel_path.to_string(), content.clone());
                        Some(content)
                    }
                    Err(_) => None,
                }
            }
            None => None,
        },
        None => None,
    };

    let metadata_bytes = files
        .iter()
        .map(|f| f.path.len().saturating_add(32))
        .sum::<usize>();
    let payload_bytes = metadata_bytes.saturating_add(cached_file_bytes).max(64);
    let resp = MarketPreviewResponse {
        mode: MarketPreviewMode::GithubApi,
        preview_id: None,
        reason: None,
        files,
        default_file,
        default_content,
    };
    let cached = state.market_preview_cache.insert(
        cache_url,
        cache_subpath,
        resp,
        PreviewEntryKind::GithubApi {
            owner,
            repo,
            git_ref,
            repo_paths,
            cached_files,
            cached_file_bytes,
        },
        payload_bytes,
    );
    Ok(cached)
}
