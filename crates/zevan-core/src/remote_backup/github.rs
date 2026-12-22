//! Pure GitHub REST API remote backup provider enforcing private-repository-only uploads.

use base64::Engine;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};

use crate::{
    error::{ZevanError, ZevanResult},
    redact::redact_error_text,
    sse_client::shared_http_client,
};

use super::{
    parse_snapshot_info,
    types::{GithubBackupConfig, RemoteBackupProvider, RemoteSnapshotInfo},
    validate_snapshot_filename,
};

const DEFAULT_GITHUB_API_BASE: &str = "https://api.github.com";
const GITHUB_API_VERSION: &str = "2022-11-28";
const GITHUB_USER_AGENT: &str = "zevan-remote-backup";
/// Maximum archive size allowed by the GitHub Contents API platform ceiling (95 MiB).
pub(crate) const GITHUB_PLATFORM_MAX_BYTES: usize = 95 * 1024 * 1024;

/// Clamps the configured upload byte limit to the GitHub Contents API platform ceiling.
pub(crate) fn effective_github_upload_limit(max_upload_bytes: usize) -> usize {
    max_upload_bytes.min(GITHUB_PLATFORM_MAX_BYTES)
}

#[derive(Deserialize)]
struct GithubRepoMeta {
    private: bool,
}

#[derive(Deserialize)]
struct GithubContentEntry {
    name: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    sha: String,
    #[serde(rename = "type", default)]
    kind: String,
}

#[derive(Serialize)]
struct GithubPutFileBody {
    message: String,
    content: String,
    branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha: Option<String>,
}

#[derive(Serialize)]
struct GithubDeleteFileBody {
    message: String,
    sha: String,
    branch: String,
}

fn is_valid_github_ident(raw: &str) -> bool {
    !raw.is_empty()
        && raw != "."
        && raw != ".."
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn validate_github_config(cfg: &GithubBackupConfig, token: &str) -> ZevanResult<()> {
    let owner = cfg.owner.trim();
    let repo = cfg.repo.trim();
    if owner.is_empty() || repo.is_empty() {
        return Err(ZevanError::Validation(
            "GitHub repository owner and repo name are required".into(),
        ));
    }
    if !is_valid_github_ident(owner) || !is_valid_github_ident(repo) {
        return Err(ZevanError::Validation(
            "GitHub repository owner and repo contain invalid identifier characters".into(),
        ));
    }
    if token.trim().is_empty() {
        return Err(ZevanError::Validation(
            "GitHub fine-grained personal access token is required".into(),
        ));
    }
    Ok(())
}

/// Percent-encodes a single URL component using RFC 3986 unreserved bytes.
fn encode_url_component(raw: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(raw.len());
    for &b in raw.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

fn normalized_repo_segments(path: &str, filename: Option<&str>) -> ZevanResult<Vec<String>> {
    let mut segments = Vec::new();
    for raw_seg in path.trim().split('/') {
        let seg = raw_seg.trim();
        if seg.is_empty() {
            continue;
        }
        if seg == ".." || seg.contains('\\') {
            return Err(ZevanError::Validation(
                "GitHub backup path must not contain `..` segments or backslashes".into(),
            ));
        }
        if seg != "." {
            segments.push(seg.to_string());
        }
    }
    if let Some(f) = filename {
        segments.push(f.to_string());
    }
    Ok(segments)
}

fn effective_branch(cfg: &GithubBackupConfig) -> &str {
    let trimmed = cfg.branch.trim();
    if trimmed.is_empty() { "main" } else { trimmed }
}

fn build_github_repo_url(api_base: &str, cfg: &GithubBackupConfig) -> String {
    format!(
        "{}/repos/{}/{}",
        api_base.trim_end_matches('/'),
        encode_url_component(cfg.owner.trim()),
        encode_url_component(cfg.repo.trim()),
    )
}

fn build_github_contents_url(
    api_base: &str,
    cfg: &GithubBackupConfig,
    segments: &[String],
    include_ref: bool,
) -> String {
    let mut url = format!("{}/contents", build_github_repo_url(api_base, cfg));
    for seg in segments {
        url.push('/');
        url.push_str(&encode_url_component(seg));
    }
    if include_ref {
        url.push_str("?ref=");
        url.push_str(&encode_url_component(effective_branch(cfg)));
    }
    url
}

fn github_request(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    token: &str,
    accept: &str,
) -> reqwest::RequestBuilder {
    client
        .request(method, url)
        .header("Authorization", format!("Bearer {token}"))
        .header("User-Agent", GITHUB_USER_AGENT)
        .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
        .header("Accept", accept)
}

/// Verifies via `GET /repos/{owner}/{repo}` that the target repository is strictly private.
async fn ensure_private_repo_with_base(
    api_base: &str,
    cfg: &GithubBackupConfig,
    token: &str,
) -> ZevanResult<()> {
    validate_github_config(cfg, token)?;
    let client = shared_http_client().map_err(ZevanError::Internal)?;
    let url = build_github_repo_url(api_base, cfg);
    let resp = github_request(
        client,
        reqwest::Method::GET,
        &url,
        token,
        "application/vnd.github+json",
    )
    .send()
    .await
    .map_err(|e| {
        ZevanError::Internal(format!(
            "GitHub repository check failed: {}",
            redact_error_text(&e.to_string())
        ))
    })?;

    if resp.status() == StatusCode::UNAUTHORIZED || resp.status() == StatusCode::FORBIDDEN {
        return Err(ZevanError::Validation(format!(
            "GitHub authentication failed (HTTP {}); check your fine-grained PAT permissions",
            resp.status()
        )));
    }
    if resp.status() == StatusCode::NOT_FOUND {
        return Err(ZevanError::NotFound(format!(
            "GitHub repository `{}/{}` not found or token lacks access",
            cfg.owner.trim(),
            cfg.repo.trim()
        )));
    }
    if !resp.status().is_success() {
        return Err(ZevanError::Internal(format!(
            "GitHub repository check returned HTTP {}",
            resp.status()
        )));
    }

    let meta: GithubRepoMeta = resp
        .json()
        .await
        .map_err(|e| ZevanError::Internal(format!("invalid GitHub repository response: {e}")))?;
    if !meta.private {
        return Err(ZevanError::Validation(
            "security policy: remote backup refuses public GitHub repositories; switch to a private repository".into(),
        ));
    }
    Ok(())
}

/// Lists remote snapshots from a GitHub repository directory using `api_base`.
async fn list_snapshots_with_base(
    api_base: &str,
    cfg: &GithubBackupConfig,
    token: &str,
) -> ZevanResult<Vec<RemoteSnapshotInfo>> {
    validate_github_config(cfg, token)?;
    let client = shared_http_client().map_err(ZevanError::Internal)?;
    let segments = normalized_repo_segments(&cfg.path, None)?;
    let url = build_github_contents_url(api_base, cfg, &segments, true);

    let resp = github_request(
        client,
        reqwest::Method::GET,
        &url,
        token,
        "application/vnd.github+json",
    )
    .send()
    .await
    .map_err(|e| {
        ZevanError::Internal(format!(
            "GitHub list snapshots failed: {}",
            redact_error_text(&e.to_string())
        ))
    })?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(Vec::new());
    }
    if !resp.status().is_success() {
        return Err(ZevanError::Internal(format!(
            "GitHub list snapshots failed with HTTP {}",
            resp.status()
        )));
    }

    let entries: Vec<GithubContentEntry> = resp
        .json()
        .await
        .map_err(|e| ZevanError::Internal(format!("invalid GitHub contents list: {e}")))?;
    let mut snapshots = Vec::new();
    for entry in entries {
        if entry.kind != "file" {
            continue;
        }
        if let Some(info) =
            parse_snapshot_info(&entry.name, entry.size, RemoteBackupProvider::Github)
        {
            snapshots.push(info);
        }
    }
    snapshots.sort_by(|a, b| b.name.cmp(&a.name));
    Ok(snapshots)
}

async fn fetch_file_sha(
    api_base: &str,
    cfg: &GithubBackupConfig,
    token: &str,
    segments: &[String],
) -> ZevanResult<Option<String>> {
    let client = shared_http_client().map_err(ZevanError::Internal)?;
    let url = build_github_contents_url(api_base, cfg, segments, true);
    let resp = github_request(
        client,
        reqwest::Method::GET,
        &url,
        token,
        "application/vnd.github+json",
    )
    .send()
    .await
    .map_err(|e| {
        ZevanError::Internal(format!(
            "GitHub file lookup failed: {}",
            redact_error_text(&e.to_string())
        ))
    })?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(ZevanError::Internal(format!(
            "GitHub file lookup failed with HTTP {}",
            resp.status()
        )));
    }
    let meta: GithubContentEntry = resp
        .json()
        .await
        .map_err(|e| ZevanError::Internal(format!("invalid GitHub file metadata: {e}")))?;
    Ok((!meta.sha.is_empty()).then_some(meta.sha))
}

async fn upload_snapshot_with_base(
    api_base: &str,
    cfg: &GithubBackupConfig,
    token: &str,
    filename: &str,
    bytes: Vec<u8>,
    max_bytes: usize,
) -> ZevanResult<()> {
    let clean = validate_snapshot_filename(filename)?;
    let effective_max = effective_github_upload_limit(max_bytes);
    if bytes.len() > effective_max {
        let actual_mib = bytes.len() as f64 / (1024.0 * 1024.0);
        let limit_mib = effective_max as f64 / (1024.0 * 1024.0);
        let message = if max_bytes > GITHUB_PLATFORM_MAX_BYTES {
            format!(
                "archive size ({actual_mib:.1} MiB) exceeds the {limit_mib:.0} MiB effective GitHub remote backup limit (GitHub Contents API 100 MiB platform ceiling); configure skipSkillOverMb, disable includeSkills, or use S3/WebDAV"
            )
        } else {
            format!(
                "archive size ({actual_mib:.1} MiB) exceeds the {limit_mib:.0} MiB GitHub remote backup limit (GitHub Contents API 100 MiB platform ceiling); raise maxUploadMb (up to 95 MiB on GitHub), configure skipSkillOverMb, or use S3/WebDAV"
            )
        };
        return Err(ZevanError::Validation(message));
    }
    ensure_private_repo_with_base(api_base, cfg, token).await?;

    let segments = normalized_repo_segments(&cfg.path, Some(clean))?;
    let existing_sha = fetch_file_sha(api_base, cfg, token, &segments).await?;
    let branch = effective_branch(cfg).to_string();
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let body = GithubPutFileBody {
        message: format!("chore(backup): upload {clean}"),
        content: encoded,
        branch,
        sha: existing_sha,
    };

    let client = shared_http_client().map_err(ZevanError::Internal)?;
    let url = build_github_contents_url(api_base, cfg, &segments, false);
    let resp = github_request(
        client,
        reqwest::Method::PUT,
        &url,
        token,
        "application/vnd.github+json",
    )
    .json(&body)
    .send()
    .await
    .map_err(|e| {
        ZevanError::Internal(format!(
            "GitHub upload failed: {}",
            redact_error_text(&e.to_string())
        ))
    })?;
    if !resp.status().is_success() {
        return Err(ZevanError::Internal(format!(
            "GitHub upload failed with HTTP {}",
            resp.status()
        )));
    }
    Ok(())
}

/// Tests GitHub repository privacy and token access, returning existing snapshot count.
pub(crate) async fn test_connection(cfg: &GithubBackupConfig, token: &str) -> ZevanResult<usize> {
    ensure_private_repo_with_base(DEFAULT_GITHUB_API_BASE, cfg, token).await?;
    let snapshots = list_snapshots_with_base(DEFAULT_GITHUB_API_BASE, cfg, token).await?;
    Ok(snapshots.len())
}

/// Lists remote snapshots stored in the configured private GitHub repository.
pub(crate) async fn list_snapshots(
    cfg: &GithubBackupConfig,
    token: &str,
) -> ZevanResult<Vec<RemoteSnapshotInfo>> {
    ensure_private_repo_with_base(DEFAULT_GITHUB_API_BASE, cfg, token).await?;
    list_snapshots_with_base(DEFAULT_GITHUB_API_BASE, cfg, token).await
}

/// Uploads a snapshot archive to the configured private GitHub repository.
pub(crate) async fn upload_snapshot(
    cfg: &GithubBackupConfig,
    token: &str,
    filename: &str,
    bytes: Vec<u8>,
    max_bytes: usize,
) -> ZevanResult<()> {
    upload_snapshot_with_base(
        DEFAULT_GITHUB_API_BASE,
        cfg,
        token,
        filename,
        bytes,
        max_bytes,
    )
    .await
}

/// Downloads raw snapshot archive bytes from GitHub.
pub(crate) async fn download_snapshot(
    cfg: &GithubBackupConfig,
    token: &str,
    filename: &str,
) -> ZevanResult<Vec<u8>> {
    let clean = validate_snapshot_filename(filename)?;
    validate_github_config(cfg, token)?;
    let segments = normalized_repo_segments(&cfg.path, Some(clean))?;
    let url = build_github_contents_url(DEFAULT_GITHUB_API_BASE, cfg, &segments, true);
    let client = shared_http_client().map_err(ZevanError::Internal)?;
    let resp = github_request(
        client,
        reqwest::Method::GET,
        &url,
        token,
        "application/vnd.github.raw+json",
    )
    .send()
    .await
    .map_err(|e| {
        ZevanError::Internal(format!(
            "GitHub download failed: {}",
            redact_error_text(&e.to_string())
        ))
    })?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Err(ZevanError::NotFound(format!(
            "remote snapshot `{clean}` not found"
        )));
    }
    if !resp.status().is_success() {
        return Err(ZevanError::Internal(format!(
            "GitHub download failed with HTTP {}",
            resp.status()
        )));
    }
    crate::sse_client::read_response_bytes_bounded(
        resp,
        super::types::MAX_MAX_UPLOAD_MB as usize * 1024 * 1024,
        "backup download",
    )
    .await
}

/// Deletes a snapshot archive from the configured GitHub repository.
pub(crate) async fn delete_snapshot(
    cfg: &GithubBackupConfig,
    token: &str,
    filename: &str,
) -> ZevanResult<()> {
    let clean = validate_snapshot_filename(filename)?;
    validate_github_config(cfg, token)?;
    let segments = normalized_repo_segments(&cfg.path, Some(clean))?;
    let Some(sha) = fetch_file_sha(DEFAULT_GITHUB_API_BASE, cfg, token, &segments).await? else {
        return Ok(());
    };
    let branch = effective_branch(cfg).to_string();
    let body = GithubDeleteFileBody {
        message: format!("chore(backup): prune {clean}"),
        sha,
        branch,
    };
    let url = build_github_contents_url(DEFAULT_GITHUB_API_BASE, cfg, &segments, false);
    let client = shared_http_client().map_err(ZevanError::Internal)?;
    let resp = github_request(
        client,
        reqwest::Method::DELETE,
        &url,
        token,
        "application/vnd.github+json",
    )
    .json(&body)
    .send()
    .await
    .map_err(|e| {
        ZevanError::Internal(format!(
            "GitHub delete failed: {}",
            redact_error_text(&e.to_string())
        ))
    })?;
    if !resp.status().is_success() && resp.status() != StatusCode::NOT_FOUND {
        return Err(ZevanError::Internal(format!(
            "GitHub delete failed with HTTP {}",
            resp.status()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use axum::{Json, Router, routing::get};
    use serde_json::json;
    use tokio::net::TcpListener;

    use super::*;

    #[tokio::test]
    async fn github_provider_rejects_public_repo_and_oversized_archive() {
        let app = Router::new()
            .route(
                "/repos/alice/public-repo",
                get(|| async { Json(json!({ "private": false })) }),
            )
            .route(
                "/repos/alice/private-repo",
                get(|| async { Json(json!({ "private": true })) }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base = format!("http://{addr}");

        let public_cfg = GithubBackupConfig {
            owner: "alice".into(),
            repo: "public-repo".into(),
            branch: "main".into(),
            path: "zevan-backups".into(),
        };
        let err = ensure_private_repo_with_base(&base, &public_cfg, "test-token-value")
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("public GitHub repositories"),
            "unexpected error: {err}"
        );

        let private_cfg = GithubBackupConfig {
            owner: "alice".into(),
            repo: "private-repo".into(),
            branch: "main".into(),
            path: "zevan-backups".into(),
        };
        assert!(
            ensure_private_repo_with_base(&base, &private_cfg, "test-token-value")
                .await
                .is_ok()
        );

        // Enforce dynamic configured limit below the GitHub platform ceiling
        let custom_cap = 50 * 1024 * 1024;
        let huge = vec![0u8; custom_cap + 1];
        let size_err = upload_snapshot_with_base(
            &base,
            &private_cfg,
            "test-token-value",
            "zevan-backup-20261214-120000-host.zevan-backup",
            huge,
            custom_cap,
        )
        .await
        .unwrap_err();
        let size_msg = size_err.to_string();
        assert!(size_msg.contains("50 MiB"), "unexpected error: {size_msg}");
        assert!(size_msg.contains("100 MiB"), "unexpected error: {size_msg}");

        // Enforce the 95 MiB GitHub platform ceiling even when maxUploadMb is higher
        assert_eq!(
            effective_github_upload_limit(256 * 1024 * 1024),
            GITHUB_PLATFORM_MAX_BYTES
        );
        assert_eq!(
            effective_github_upload_limit(64 * 1024 * 1024),
            64 * 1024 * 1024
        );
        let over_platform = vec![0u8; GITHUB_PLATFORM_MAX_BYTES + 1];
        let cap_err = upload_snapshot_with_base(
            &base,
            &private_cfg,
            "test-token-value",
            "zevan-backup-20261214-120000-host.zevan-backup",
            over_platform,
            256 * 1024 * 1024,
        )
        .await
        .unwrap_err();
        let cap_msg = cap_err.to_string();
        assert!(cap_msg.contains("95 MiB"), "unexpected error: {cap_msg}");
        assert!(cap_msg.contains("100 MiB"), "unexpected error: {cap_msg}");

        server.abort();
    }

    #[tokio::test]
    async fn github_provider_validates_identifiers_and_percent_encodes_urls() {
        use std::sync::{Arc, Mutex};

        for bad_owner in ["", ".", "..", "a/b", "a?b", "a#b", "a b", "a\\b"] {
            let cfg = GithubBackupConfig {
                owner: bad_owner.into(),
                repo: "valid-repo".into(),
                branch: "main".into(),
                path: "backups".into(),
            };
            assert!(
                validate_github_config(&cfg, "tok").is_err(),
                "expected invalid owner `{bad_owner}`"
            );
        }
        for bad_repo in ["", ".", "..", "r/s", "r&s", "r#s", "r s"] {
            let cfg = GithubBackupConfig {
                owner: "alice".into(),
                repo: bad_repo.into(),
                branch: "main".into(),
                path: "backups".into(),
            };
            assert!(
                validate_github_config(&cfg, "tok").is_err(),
                "expected invalid repo `{bad_repo}`"
            );
        }
        for bad_path in ["../escape", "dir/../other", r"dir\sub"] {
            assert!(
                normalized_repo_segments(bad_path, None).is_err(),
                "expected rejected path `{bad_path}`"
            );
        }

        let captured = Arc::new(Mutex::new(String::new()));
        let cap_clone = Arc::clone(&captured);
        let app = Router::new().fallback(move |req: axum::extract::Request| {
            let cap_clone = Arc::clone(&cap_clone);
            async move {
                *cap_clone.lock().unwrap() = req.uri().to_string();
                Json(json!([]))
            }
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let cfg = GithubBackupConfig {
            owner: "alice.dev".into(),
            repo: "my_repo-1".into(),
            branch: "feat/a#b?c&d e".into(),
            path: "zevan backups/a#b?c&d".into(),
        };
        let list = list_snapshots_with_base(&format!("http://{addr}"), &cfg, "tok")
            .await
            .unwrap();
        assert!(list.is_empty());
        assert_eq!(
            *captured.lock().unwrap(),
            "/repos/alice.dev/my_repo-1/contents/zevan%20backups/a%23b%3Fc%26d?ref=feat%2Fa%23b%3Fc%26d%20e"
        );

        server.abort();
    }
}
