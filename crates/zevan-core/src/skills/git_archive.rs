//! Bounded HTTPS archive fallback and commit SHA lookup for Git-backed skills.

use std::time::Duration;

use crate::sse_client::read_response_bytes_bounded;

use crate::{
    error::{ZevanError, ZevanResult},
    skills::discovery::is_valid_git_branch_ref,
    sse_client::shared_http_client,
};

const HTTPS_ARCHIVE_TIMEOUT: Duration = Duration::from_secs(45);
const HTTPS_META_TIMEOUT: Duration = Duration::from_secs(15);
pub(super) const MAX_GITHUB_ARCHIVE_BYTES: usize = 64 * 1024 * 1024;
const MAX_GITHUB_META_BYTES: usize = 1024 * 1024;

/// Downloads a ZIP archive of a GitHub repository over unauthenticated HTTPS when `git` fails.
pub(super) async fn download_zip_bytes_for_github(
    owner: &str,
    repo: &str,
    branch_hint: Option<&str>,
    codeload_base: &str,
) -> ZevanResult<Vec<u8>> {
    download_zip_bytes_for_github_with_limits(
        owner,
        repo,
        branch_hint,
        codeload_base,
        HTTPS_ARCHIVE_TIMEOUT,
        MAX_GITHUB_ARCHIVE_BYTES,
    )
    .await
}

pub(super) async fn download_zip_bytes_for_github_with_limits(
    owner: &str,
    repo: &str,
    branch_hint: Option<&str>,
    codeload_base: &str,
    timeout: Duration,
    max_bytes: usize,
) -> ZevanResult<Vec<u8>> {
    let client = shared_http_client().map_err(ZevanError::Internal)?;
    let mut urls: Vec<String> = Vec::new();
    if let Some(b) = branch_hint {
        if !is_valid_git_branch_ref(b) {
            return Err(ZevanError::Validation(format!(
                "invalid git branch reference `{b}`"
            )));
        }
        urls.push(format!("{codeload_base}/{owner}/{repo}/archive/{b}.zip"));
        urls.push(format!(
            "{codeload_base}/{owner}/{repo}/archive/refs/heads/{b}.zip"
        ));
    } else {
        urls.push(format!("{codeload_base}/{owner}/{repo}/archive/HEAD.zip"));
        urls.push(format!(
            "{codeload_base}/{owner}/{repo}/archive/refs/heads/main.zip"
        ));
        urls.push(format!(
            "{codeload_base}/{owner}/{repo}/archive/refs/heads/master.zip"
        ));
    }

    tokio::time::timeout(timeout, async {
        let mut last_err = String::new();
        for url in urls {
            match client
                .get(&url)
                .header("User-Agent", "Zevan/0.3.0")
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => {
                    return read_response_bytes_bounded(resp, max_bytes, "archive download").await;
                }
                Ok(resp) => {
                    last_err = format!("HTTP {} from {url}", resp.status());
                }
                Err(err) => {
                    last_err = err.to_string();
                }
            }
        }

        Err(ZevanError::Internal(format!(
            "failed to download HTTPS repository archive: {last_err}"
        )))
    })
    .await
    .map_err(|_| ZevanError::Internal("HTTPS repository archive download timed out".into()))?
}

/// Fetches the latest commit SHA for a GitHub branch/tag/HEAD over the REST API.
pub(super) async fn fetch_github_head_commit(
    owner: &str,
    repo: &str,
    branch_hint: Option<&str>,
    api_base: &str,
) -> ZevanResult<Option<String>> {
    fetch_github_head_commit_with_limits(
        owner,
        repo,
        branch_hint,
        api_base,
        HTTPS_META_TIMEOUT,
        MAX_GITHUB_META_BYTES,
    )
    .await
}

pub(super) async fn fetch_github_head_commit_with_limits(
    owner: &str,
    repo: &str,
    branch_hint: Option<&str>,
    api_base: &str,
    timeout: Duration,
    max_bytes: usize,
) -> ZevanResult<Option<String>> {
    let client = shared_http_client().map_err(ZevanError::Internal)?;
    let ref_name = match branch_hint {
        Some(b) => {
            if !is_valid_git_branch_ref(b) {
                return Err(ZevanError::Validation(format!(
                    "invalid git branch reference `{b}`"
                )));
            }
            b
        }
        None => "HEAD",
    };
    let url = format!("{api_base}/repos/{owner}/{repo}/commits/{ref_name}");
    let bytes = tokio::time::timeout(timeout, async {
        let resp = client
            .get(&url)
            .header("User-Agent", "Zevan/0.3.0")
            .header("Accept", "application/vnd.github.sha")
            .send()
            .await
            .map_err(|e| ZevanError::Internal(format!("github commit check failed: {e}")))?;
        if !resp.status().is_success() {
            return Ok(None);
        }
        read_response_bytes_bounded(resp, max_bytes, "github commit response")
            .await
            .map(Some)
    })
    .await
    .map_err(|_| ZevanError::Internal("github commit check timed out".into()))??;

    let Some(bytes) = bytes else {
        return Ok(None);
    };
    let text = String::from_utf8(bytes).map_err(|e| {
        ZevanError::Internal(format!("invalid UTF-8 in github commit payload: {e}"))
    })?;
    let trimmed = text.trim();
    if trimmed.starts_with('{') {
        let parsed: serde_json::Value = serde_json::from_str(trimmed)
            .map_err(|e| ZevanError::Internal(format!("invalid github commit payload: {e}")))?;
        Ok(parsed
            .get("sha")
            .and_then(|v| v.as_str())
            .map(str::to_string))
    } else if !trimmed.is_empty() {
        Ok(Some(trimmed.to_string()))
    } else {
        Ok(None)
    }
}
