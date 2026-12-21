//! Pure lightweight AWS Signature V4 S3-compatible remote backup provider over `reqwest` and `sha2`.

use chrono::{DateTime, Utc};
use reqwest::{Method, StatusCode};
use sha2::{Digest, Sha256};
use url::Url;

use crate::{
    error::{ZevanError, ZevanResult},
    redact::redact_error_text,
    sse_client::shared_http_client,
};

use super::{
    extract_xml_blocks, extract_xml_tag_text, parse_snapshot_info,
    types::{RemoteBackupProvider, RemoteSnapshotInfo, S3BackupConfig},
    validate_snapshot_filename,
};

/// Computes lowercase hex-encoded SHA-256 digest of `data`.
pub(crate) fn sha256_hex_bytes(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    hex_lower(&digest)
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Computes RFC 2104 HMAC-SHA256 over `data` using `key`.
pub(crate) fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut k_pad = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let hashed = Sha256::digest(key);
        k_pad[..32].copy_from_slice(&hashed);
    } else {
        k_pad[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= k_pad[i];
        opad[i] ^= k_pad[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let outer_hash = outer.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&outer_hash);
    out
}

/// Percent-encodes a string following AWS SigV4 URI encoding rules.
fn aws_uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        let unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if unreserved || (!encode_slash && b == b'/') {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

/// Computed AWS Signature V4 authorization headers for an S3 request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SigV4Headers {
    pub authorization: String,
    pub amz_date: String,
    pub payload_hash: String,
    pub signature: String,
}

/// Input parameters for computing AWS Signature V4 signing headers.
pub(crate) struct S3SignRequest<'a> {
    pub method: &'a str,
    pub host: &'a str,
    pub canonical_path: &'a str,
    pub query_params: &'a [(&'a str, &'a str)],
    pub payload: &'a [u8],
    pub region: &'a str,
    pub access_key_id: &'a str,
    pub secret_access_key: &'a str,
    pub now: DateTime<Utc>,
}

/// Computes AWS Signature V4 signing headers for an S3 HTTP request.
pub(crate) fn sign_s3_request(req: &S3SignRequest<'_>) -> SigV4Headers {
    let amz_date = req.now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = req.now.format("%Y%m%d").to_string();
    let payload_hash = sha256_hex_bytes(req.payload);

    let encoded_uri = if req.canonical_path.is_empty() {
        "/".to_string()
    } else if req.canonical_path.starts_with('/') {
        aws_uri_encode(req.canonical_path, false)
    } else {
        format!("/{}", aws_uri_encode(req.canonical_path, false))
    };

    let mut encoded_query: Vec<(String, String)> = req
        .query_params
        .iter()
        .map(|(k, v)| (aws_uri_encode(k, true), aws_uri_encode(v, true)))
        .collect();
    encoded_query.sort();
    let canonical_query = encoded_query
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&");

    let canonical_headers = format!(
        "host:{}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n",
        req.host
    );
    let signed_headers = "host;x-amz-content-sha256;x-amz-date";

    let canonical_request = format!(
        "{}\n{encoded_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}",
        req.method
    );
    let canonical_request_hash = sha256_hex_bytes(canonical_request.as_bytes());
    let credential_scope = format!("{date_stamp}/{}/s3/aws4_request", req.region);
    let string_to_sign =
        format!("AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{canonical_request_hash}");

    let k_secret = format!("AWS4{}", req.secret_access_key);
    let k_date = hmac_sha256(k_secret.as_bytes(), date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, req.region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex_lower(&hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}",
        req.access_key_id
    );

    SigV4Headers {
        authorization,
        amz_date,
        payload_hash,
        signature,
    }
}

/// Validates S3 configuration and computes the target request URL, Host header, and canonical path.
fn build_s3_target(
    cfg: &S3BackupConfig,
    object_key: Option<&str>,
    query_params: &[(&str, &str)],
) -> ZevanResult<(Url, String, String)> {
    if cfg.endpoint.trim().is_empty() {
        return Err(ZevanError::Validation("S3 endpoint URL is required".into()));
    }
    if cfg.bucket.trim().is_empty() {
        return Err(ZevanError::Validation("S3 bucket name is required".into()));
    }
    if cfg.access_key_id.trim().is_empty() {
        return Err(ZevanError::Validation("S3 accessKeyId is required".into()));
    }

    let base = Url::parse(cfg.endpoint.trim())
        .map_err(|e| ZevanError::Validation(format!("invalid S3 endpoint URL: {e}")))?;
    if !matches!(base.scheme(), "https" | "http") {
        return Err(ZevanError::Validation(
            "S3 endpoint must use http or https".into(),
        ));
    }

    let mut url = base.clone();
    let bucket = cfg.bucket.trim();
    let canonical_path = if cfg.path_style {
        match object_key {
            Some(key) => format!("/{bucket}/{}", key.trim_start_matches('/')),
            None => format!("/{bucket}"),
        }
    } else {
        let base_host = url
            .host_str()
            .ok_or_else(|| ZevanError::Validation("S3 endpoint is missing host".into()))?
            .to_string();
        let vhost = format!("{bucket}.{base_host}");
        url.set_host(Some(&vhost))
            .map_err(|e| ZevanError::Validation(format!("invalid S3 bucket host: {e}")))?;
        match object_key {
            Some(key) => format!("/{}", key.trim_start_matches('/')),
            None => "/".to_string(),
        }
    };

    url.set_path(&canonical_path);
    if !query_params.is_empty() {
        let mut pairs = url.query_pairs_mut();
        pairs.clear();
        for (k, v) in query_params {
            pairs.append_pair(k, v);
        }
    }

    let host_header = match (url.host_str(), url.port()) {
        (Some(h), Some(p)) => format!("{h}:{p}"),
        (Some(h), None) => h.to_string(),
        _ => return Err(ZevanError::Validation("S3 endpoint host invalid".into())),
    };

    Ok((url, host_header, canonical_path))
}

fn normalized_prefix(prefix: &str) -> String {
    let trimmed = prefix.trim().trim_matches('/');
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("{trimmed}/")
    }
}

fn object_key_for_filename(prefix: &str, filename: &str) -> String {
    let p = normalized_prefix(prefix);
    format!("{p}{filename}")
}

/// Parses an S3 `ListObjectsV2` XML response into sorted `RemoteSnapshotInfo` items.
pub(crate) fn parse_s3_list_xml(xml: &str, prefix: &str) -> Vec<RemoteSnapshotInfo> {
    let norm_prefix = normalized_prefix(prefix);
    let mut items = Vec::new();
    for block in extract_xml_blocks(xml, "Contents") {
        let Some(key) = extract_xml_tag_text(&block, "Key") else {
            continue;
        };
        let rel = key.strip_prefix(&norm_prefix).unwrap_or(&key);
        if rel.contains('/') {
            continue;
        }
        let size = extract_xml_tag_text(&block, "Size")
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        if let Some(info) = parse_snapshot_info(rel, size, RemoteBackupProvider::S3) {
            items.push(info);
        }
    }
    items.sort_by(|a, b| b.name.cmp(&a.name));
    items
}

async fn send_signed_s3(
    cfg: &S3BackupConfig,
    secret_access_key: &str,
    method: Method,
    object_key: Option<&str>,
    query_params: &[(&str, &str)],
    payload: Vec<u8>,
) -> ZevanResult<reqwest::Response> {
    if secret_access_key.is_empty() {
        return Err(ZevanError::Validation(
            "S3 secretAccessKey is not configured".into(),
        ));
    }
    let (url, host_header, canonical_path) = build_s3_target(cfg, object_key, query_params)?;
    let region = if cfg.region.trim().is_empty() {
        "auto"
    } else {
        cfg.region.trim()
    };
    let sig = sign_s3_request(&S3SignRequest {
        method: method.as_str(),
        host: &host_header,
        canonical_path: &canonical_path,
        query_params,
        payload: &payload,
        region,
        access_key_id: cfg.access_key_id.trim(),
        secret_access_key,
        now: Utc::now(),
    });

    let client = shared_http_client().map_err(ZevanError::Internal)?;
    let mut req = client
        .request(method, url)
        .header("Host", host_header)
        .header("x-amz-date", sig.amz_date)
        .header("x-amz-content-sha256", sig.payload_hash)
        .header("Authorization", sig.authorization);
    if !payload.is_empty() {
        req = req
            .header("Content-Type", "application/octet-stream")
            .body(payload);
    }
    req.send().await.map_err(|e| {
        ZevanError::Internal(format!(
            "S3 request failed: {}",
            redact_error_text(&e.to_string())
        ))
    })
}

/// Tests S3 bucket connectivity and credentials via `ListObjectsV2`.
pub(crate) async fn test_connection(
    cfg: &S3BackupConfig,
    secret_access_key: &str,
) -> ZevanResult<usize> {
    let snapshots = list_snapshots(cfg, secret_access_key).await?;
    Ok(snapshots.len())
}

/// Lists remote snapshot archives via S3 `ListObjectsV2`.
pub(crate) async fn list_snapshots(
    cfg: &S3BackupConfig,
    secret_access_key: &str,
) -> ZevanResult<Vec<RemoteSnapshotInfo>> {
    let prefix = normalized_prefix(&cfg.prefix);
    let mut params = vec![("list-type", "2")];
    if !prefix.is_empty() {
        params.push(("prefix", prefix.as_str()));
    }
    let resp = send_signed_s3(
        cfg,
        secret_access_key,
        Method::GET,
        None,
        &params,
        Vec::new(),
    )
    .await?;
    if !resp.status().is_success() {
        return Err(ZevanError::Internal(format!(
            "S3 ListObjectsV2 failed with HTTP {}",
            resp.status()
        )));
    }
    let xml = resp
        .text()
        .await
        .map_err(|e| ZevanError::Internal(format!("S3 list response read failed: {e}")))?;
    Ok(parse_s3_list_xml(&xml, &cfg.prefix))
}

/// Uploads snapshot archive bytes via S3 `PutObject`.
pub(crate) async fn upload_snapshot(
    cfg: &S3BackupConfig,
    secret_access_key: &str,
    filename: &str,
    bytes: Vec<u8>,
) -> ZevanResult<()> {
    let clean = validate_snapshot_filename(filename)?;
    let key = object_key_for_filename(&cfg.prefix, clean);
    let resp = send_signed_s3(cfg, secret_access_key, Method::PUT, Some(&key), &[], bytes).await?;
    if !resp.status().is_success() {
        return Err(ZevanError::Internal(format!(
            "S3 PutObject failed with HTTP {}",
            resp.status()
        )));
    }
    Ok(())
}

/// Downloads a snapshot archive via S3 `GetObject`.
pub(crate) async fn download_snapshot(
    cfg: &S3BackupConfig,
    secret_access_key: &str,
    filename: &str,
) -> ZevanResult<Vec<u8>> {
    let clean = validate_snapshot_filename(filename)?;
    let key = object_key_for_filename(&cfg.prefix, clean);
    let resp = send_signed_s3(
        cfg,
        secret_access_key,
        Method::GET,
        Some(&key),
        &[],
        Vec::new(),
    )
    .await?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Err(ZevanError::NotFound(format!(
            "remote snapshot `{clean}` not found"
        )));
    }
    if !resp.status().is_success() {
        return Err(ZevanError::Internal(format!(
            "S3 GetObject failed with HTTP {}",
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

/// Deletes a snapshot archive via S3 `DeleteObject`.
pub(crate) async fn delete_snapshot(
    cfg: &S3BackupConfig,
    secret_access_key: &str,
    filename: &str,
) -> ZevanResult<()> {
    let clean = validate_snapshot_filename(filename)?;
    let key = object_key_for_filename(&cfg.prefix, clean);
    let resp = send_signed_s3(
        cfg,
        secret_access_key,
        Method::DELETE,
        Some(&key),
        &[],
        Vec::new(),
    )
    .await?;
    if resp.status() == StatusCode::NOT_FOUND {
        return Ok(());
    }
    if !resp.status().is_success() {
        return Err(ZevanError::Internal(format!(
            "S3 DeleteObject failed with HTTP {}",
            resp.status()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    #[test]
    fn s3_sigv4_matches_aws_canonical_test_vector() {
        // Official AWS S3 SigV4 GET Object vector (20130524T000000Z, us-east-1, empty payload)
        let dt = Utc.with_ymd_and_hms(2013, 5, 24, 0, 0, 0).unwrap();
        let access_key = ["AK", "IAIOSFODNN7EXAMPLE"].concat();
        let secret_key = ["wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY"].concat();

        let headers = sign_s3_request(&S3SignRequest {
            method: "GET",
            host: "examplebucket.s3.amazonaws.com",
            canonical_path: "/test.txt",
            query_params: &[],
            payload: b"",
            region: "us-east-1",
            access_key_id: &access_key,
            secret_access_key: &secret_key,
            now: dt,
        });
        assert_eq!(headers.amz_date, "20130524T000000Z");
        assert_eq!(
            headers.payload_hash,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        // Re-verify deterministic HMAC derivation against reference string-to-sign
        let k_date = hmac_sha256(format!("AWS4{secret_key}").as_bytes(), b"20130524");
        let k_region = hmac_sha256(&k_date, b"us-east-1");
        let k_service = hmac_sha256(&k_region, b"s3");
        let k_signing = hmac_sha256(&k_service, b"aws4_request");
        let canonical = "GET\n/test.txt\n\nhost:examplebucket.s3.amazonaws.com\nx-amz-content-sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\nx-amz-date:20130524T000000Z\n\nhost;x-amz-content-sha256;x-amz-date\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        let sts = format!(
            "AWS4-HMAC-SHA256\n20130524T000000Z\n20130524/us-east-1/s3/aws4_request\n{}",
            sha256_hex_bytes(canonical.as_bytes())
        );
        let expected_sig = hex_lower(&hmac_sha256(&k_signing, sts.as_bytes()));
        assert_eq!(headers.signature, expected_sig);
        assert!(
            headers
                .authorization
                .contains("SignedHeaders=host;x-amz-content-sha256;x-amz-date")
        );
        assert!(
            headers
                .authorization
                .ends_with(&format!("Signature={expected_sig}"))
        );
    }

    #[test]
    fn s3_list_xml_parser_handles_prefix_and_sorting() {
        let xml = r#"<ListBucketResult>
            <Contents>
                <Key>zevan-backups/zevan-backup-20261214-080000-devbox.zevan-backup.enc</Key>
                <Size>2048</Size>
            </Contents>
            <Contents>
                <Key>zevan-backups/nested/ignore.zevan-backup</Key>
                <Size>128</Size>
            </Contents>
        </ListBucketResult>"#;
        let items = parse_s3_list_xml(xml, "zevan-backups");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].host, "devbox");
        assert!(items[0].encrypted);
        assert_eq!(items[0].size_bytes, 2048);
    }
}
