//! Pure-reqwest WebDAV remote backup provider supporting HTTPS and local LAN HTTP NAS hosts.

use std::net::IpAddr;

use reqwest::{Method, StatusCode};
use url::Url;

use crate::{
    error::{ZevanError, ZevanResult},
    redact::redact_error_text,
    sse_client::shared_http_client,
};

use super::{
    extract_xml_blocks, extract_xml_tag_text, parse_snapshot_info,
    types::{RemoteBackupProvider, RemoteSnapshotInfo, WebdavBackupConfig},
    validate_snapshot_filename,
};

const PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:getcontentlength/>
    <d:resourcetype/>
  </d:prop>
</d:propfind>"#;

/// Returns whether a parsed URL host points to loopback, RFC1918 LAN, or a `.local` NAS address.
pub(crate) fn is_local_or_lan_host(url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let lower = host
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = lower.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                if v4.is_loopback() || v4.is_link_local() {
                    return true;
                }
                matches!(v4.octets(), [10, ..] | [172, 16..=31, ..] | [192, 168, ..])
            }
            IpAddr::V6(v6) => v6.is_loopback() || ((v6.segments()[0] & 0xfe00) == 0xfc00),
        };
    }
    false
}

/// Validates WebDAV endpoint URL, allowing HTTPS or loopback/LAN HTTP for local NAS servers.
pub(crate) fn validate_webdav_url(raw: &str) -> ZevanResult<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ZevanError::Validation("WebDAV URL is required".into()));
    }
    let parsed = Url::parse(trimmed)
        .map_err(|e| ZevanError::Validation(format!("invalid WebDAV URL: {e}")))?;
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" if is_local_or_lan_host(&parsed) => Ok(parsed),
        "http" => Err(ZevanError::Validation(
            "security policy: plain HTTP WebDAV is only allowed for localhost or private LAN NAS addresses; use HTTPS for remote hosts".into(),
        )),
        other => Err(ZevanError::Validation(format!(
            "unsupported WebDAV URL scheme `{other}`; expected https or LAN http"
        ))),
    }
}

fn normalized_base_segments(base_path: &str) -> Vec<String> {
    base_path
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .map(String::from)
        .collect()
}

fn join_webdav_url(base: &Url, segments: &[String], trailing_slash: bool) -> ZevanResult<Url> {
    let mut url = base.clone();
    {
        let mut path_segs = url
            .path_segments_mut()
            .map_err(|_| ZevanError::Validation("WebDAV URL cannot be a base".into()))?;
        path_segs.pop_if_empty();
        for seg in segments {
            path_segs.push(seg);
        }
        if trailing_slash {
            path_segs.push("");
        }
    }
    Ok(url)
}

fn apply_basic_auth(
    req: reqwest::RequestBuilder,
    cfg: &WebdavBackupConfig,
    password: Option<&str>,
) -> reqwest::RequestBuilder {
    if cfg.username.is_empty() && password.is_none() {
        req
    } else {
        req.basic_auth(&cfg.username, password)
    }
}

/// Recursively ensures every directory segment in `base_path` exists via `MKCOL`.
async fn ensure_remote_dirs(
    cfg: &WebdavBackupConfig,
    password: Option<&str>,
    base_url: &Url,
) -> ZevanResult<()> {
    let client = shared_http_client().map_err(ZevanError::Internal)?;
    let method = Method::from_bytes(b"MKCOL")
        .map_err(|e| ZevanError::Internal(format!("invalid MKCOL method: {e}")))?;
    let segments = normalized_base_segments(&cfg.base_path);
    let mut acc = Vec::with_capacity(segments.len());
    for seg in segments {
        acc.push(seg);
        let dir_url = join_webdav_url(base_url, &acc, true)?;
        let resp = apply_basic_auth(client.request(method.clone(), dir_url), cfg, password)
            .send()
            .await
            .map_err(|e| {
                ZevanError::Internal(format!(
                    "WebDAV MKCOL failed: {}",
                    redact_error_text(&e.to_string())
                ))
            })?;
        let st = resp.status();
        // 201 Created, 200 OK, 301/302 Redirect, 405 Method Not Allowed (already exists), 409/403 handled below
        if !(st.is_success() || st == StatusCode::METHOD_NOT_ALLOWED || st.is_redirection()) {
            return Err(ZevanError::Internal(format!(
                "WebDAV directory creation failed with HTTP {st}"
            )));
        }
    }
    Ok(())
}

/// Parses WebDAV `PROPFIND` XML response into sorted `RemoteSnapshotInfo` items.
pub(crate) fn parse_propfind_snapshots(xml: &str) -> Vec<RemoteSnapshotInfo> {
    let mut items = Vec::new();
    for block in extract_xml_blocks(xml, "response") {
        let Some(href) = extract_xml_tag_text(&block, "href") else {
            continue;
        };
        let trimmed_href = href.trim_end_matches('/');
        let raw_name = trimmed_href.rsplit('/').next().unwrap_or("");
        let decoded_name = url::form_urlencoded::parse(format!("k={raw_name}").as_bytes())
            .next()
            .map(|(_, v)| v.into_owned())
            .unwrap_or_else(|| raw_name.to_string());
        let size_bytes = extract_xml_tag_text(&block, "getcontentlength")
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        if let Some(info) =
            parse_snapshot_info(&decoded_name, size_bytes, RemoteBackupProvider::Webdav)
        {
            items.push(info);
        }
    }
    items.sort_by(|a, b| b.name.cmp(&a.name));
    items
}

/// Tests WebDAV connectivity, ensures the target folder exists, and counts existing snapshots.
pub(crate) async fn test_connection(
    cfg: &WebdavBackupConfig,
    password: Option<&str>,
) -> ZevanResult<usize> {
    let base_url = validate_webdav_url(&cfg.url)?;
    ensure_remote_dirs(cfg, password, &base_url).await?;
    let snapshots = list_snapshots(cfg, password).await?;
    Ok(snapshots.len())
}

/// Lists remote snapshot archives stored in the configured WebDAV directory.
pub(crate) async fn list_snapshots(
    cfg: &WebdavBackupConfig,
    password: Option<&str>,
) -> ZevanResult<Vec<RemoteSnapshotInfo>> {
    let base_url = validate_webdav_url(&cfg.url)?;
    let segments = normalized_base_segments(&cfg.base_path);
    let dir_url = join_webdav_url(&base_url, &segments, true)?;
    let client = shared_http_client().map_err(ZevanError::Internal)?;
    let method = Method::from_bytes(b"PROPFIND")
        .map_err(|e| ZevanError::Internal(format!("invalid PROPFIND method: {e}")))?;

    let resp = apply_basic_auth(
        client
            .request(method, dir_url)
            .header("Depth", "1")
            .header("Content-Type", "application/xml; charset=utf-8")
            .body(PROPFIND_BODY),
        cfg,
        password,
    )
    .send()
    .await
    .map_err(|e| {
        ZevanError::Internal(format!(
            "WebDAV PROPFIND failed: {}",
            redact_error_text(&e.to_string())
        ))
    })?;

    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(Vec::new());
    }
    if !(resp.status().is_success() || resp.status().as_u16() == 207) {
        return Err(ZevanError::Internal(format!(
            "WebDAV PROPFIND failed with HTTP {}",
            resp.status()
        )));
    }
    let body = resp
        .text()
        .await
        .map_err(|e| ZevanError::Internal(format!("WebDAV response read failed: {e}")))?;
    Ok(parse_propfind_snapshots(&body))
}

/// Uploads snapshot archive bytes to WebDAV after ensuring the target folder exists.
pub(crate) async fn upload_snapshot(
    cfg: &WebdavBackupConfig,
    password: Option<&str>,
    filename: &str,
    bytes: Vec<u8>,
) -> ZevanResult<()> {
    let clean = validate_snapshot_filename(filename)?;
    let base_url = validate_webdav_url(&cfg.url)?;
    ensure_remote_dirs(cfg, password, &base_url).await?;
    let mut segments = normalized_base_segments(&cfg.base_path);
    segments.push(clean.to_string());
    let file_url = join_webdav_url(&base_url, &segments, false)?;
    let client = shared_http_client().map_err(ZevanError::Internal)?;

    let resp = apply_basic_auth(
        client
            .put(file_url)
            .header("Content-Type", "application/octet-stream")
            .body(bytes),
        cfg,
        password,
    )
    .send()
    .await
    .map_err(|e| {
        ZevanError::Internal(format!(
            "WebDAV PUT failed: {}",
            redact_error_text(&e.to_string())
        ))
    })?;
    if !resp.status().is_success() {
        return Err(ZevanError::Internal(format!(
            "WebDAV upload failed with HTTP {}",
            resp.status()
        )));
    }
    Ok(())
}

/// Downloads a remote snapshot archive from WebDAV.
pub(crate) async fn download_snapshot(
    cfg: &WebdavBackupConfig,
    password: Option<&str>,
    filename: &str,
) -> ZevanResult<Vec<u8>> {
    let clean = validate_snapshot_filename(filename)?;
    let base_url = validate_webdav_url(&cfg.url)?;
    let mut segments = normalized_base_segments(&cfg.base_path);
    segments.push(clean.to_string());
    let file_url = join_webdav_url(&base_url, &segments, false)?;
    let client = shared_http_client().map_err(ZevanError::Internal)?;

    let resp = apply_basic_auth(client.get(file_url), cfg, password)
        .send()
        .await
        .map_err(|e| {
            ZevanError::Internal(format!(
                "WebDAV GET failed: {}",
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
            "WebDAV download failed with HTTP {}",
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

/// Deletes a remote snapshot archive from WebDAV.
pub(crate) async fn delete_snapshot(
    cfg: &WebdavBackupConfig,
    password: Option<&str>,
    filename: &str,
) -> ZevanResult<()> {
    let clean = validate_snapshot_filename(filename)?;
    let base_url = validate_webdav_url(&cfg.url)?;
    let mut segments = normalized_base_segments(&cfg.base_path);
    segments.push(clean.to_string());
    let file_url = join_webdav_url(&base_url, &segments, false)?;
    let client = shared_http_client().map_err(ZevanError::Internal)?;

    let resp = apply_basic_auth(client.delete(file_url), cfg, password)
        .send()
        .await
        .map_err(|e| {
            ZevanError::Internal(format!(
                "WebDAV DELETE failed: {}",
                redact_error_text(&e.to_string())
            ))
        })?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(());
    }
    if !resp.status().is_success() {
        return Err(ZevanError::Internal(format!(
            "WebDAV delete failed with HTTP {}",
            resp.status()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;

    use super::*;

    #[test]
    fn webdav_url_policy_allows_https_loopback_and_lan_and_rejects_public_http() {
        assert!(validate_webdav_url("https://dav.example.com/remote.php/dav").is_ok());
        assert!(validate_webdav_url("http://127.0.0.1:8080/dav").is_ok());
        assert!(validate_webdav_url("http://localhost:5005/dav").is_ok());
        assert!(validate_webdav_url("http://nas.local:5005/dav").is_ok());

        let lan_ip = Ipv4Addr::new(192, 168, 1, 20);
        let lan_url = format!("http://{lan_ip}:5005/dav");
        assert!(validate_webdav_url(&lan_url).is_ok());

        assert!(validate_webdav_url("http://dav.example.com/dav").is_err());
        assert!(validate_webdav_url("ftp://dav.example.com/dav").is_err());
    }

    #[test]
    fn propfind_xml_parser_extracts_sorted_snapshots() {
        let xml = r#"<?xml version="1.0"?>
        <D:multistatus xmlns:D="DAV:">
          <D:response>
            <D:href>/zevan-backups/zevan-backup-20261214-100000-workstation.zevan-backup.enc</D:href>
            <D:propstat><D:prop><D:getcontentlength>4096</D:getcontentlength></D:prop></D:propstat>
          </D:response>
          <D:response>
            <D:href>/zevan-backups/zevan-backup-20261214-120000-laptop-skills.zevan-backup</D:href>
            <D:propstat><D:prop><D:getcontentlength>8192</D:getcontentlength></D:prop></D:propstat>
          </D:response>
          <D:response>
            <D:href>/zevan-backups/readme.txt</D:href>
            <D:propstat><D:prop><D:getcontentlength>10</D:getcontentlength></D:prop></D:propstat>
          </D:response>
        </D:multistatus>"#;

        let list = parse_propfind_snapshots(xml);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].host, "laptop");
        assert!(list[0].include_skills);
        assert!(!list[0].encrypted);
        assert_eq!(list[0].size_bytes, 8192);
        assert_eq!(list[1].host, "workstation");
        assert!(list[1].encrypted);
        assert!(!list[1].include_skills);
    }
}
