//! Unified 3-backend remote snapshot backup engine (WebDAV, S3-compatible, GitHub Private Repo).

pub(crate) mod credentials;
pub(crate) mod crypto;
pub(crate) mod github;
pub(crate) mod s3;
pub(crate) mod schedule;
pub(crate) mod service;
pub(crate) mod sync_coord;
pub(crate) mod types;
pub(crate) mod webdav;

use chrono::{NaiveDateTime, Utc};

use crate::error::{ZevanError, ZevanResult};

pub(crate) use self::sync_coord::RemoteBackupSyncCoord;
pub(crate) use self::types::{RemoteBackupConfig, RemoteBackupProvider};

pub(crate) const SNAPSHOT_PREFIX: &str = "zevan-backup-";
pub(crate) const SNAPSHOT_EXT_PLAIN: &str = ".zevan-backup";
pub(crate) const SNAPSHOT_EXT_ENC: &str = ".zevan-backup.enc";

/// Builds a sanitized local hostname slug for snapshot archive filenames.
pub(crate) fn current_host_slug() -> String {
    let raw = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "local".to_string());
    sanitize_host_slug(&raw)
}

/// Sanitizes a raw hostname into a safe ASCII lowercase slug.
pub(crate) fn sanitize_host_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 24 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() || trimmed == "skills" {
        "local".to_string()
    } else {
        trimmed
    }
}

/// Constructs a remote snapshot filename matching `zevan-backup-YYYYMMDD-HHMMSS-<HOST>.zevan-backup[.enc]`.
pub(crate) fn build_snapshot_filename(host: &str, encrypted: bool, include_skills: bool) -> String {
    let ts = Utc::now().format("%Y%m%d-%H%M%S");
    let clean_host = sanitize_host_slug(host);
    let skills_tag = if include_skills { "-skills" } else { "" };
    let ext = if encrypted {
        SNAPSHOT_EXT_ENC
    } else {
        SNAPSHOT_EXT_PLAIN
    };
    format!("{SNAPSHOT_PREFIX}{ts}-{clean_host}{skills_tag}{ext}")
}

/// Validates a snapshot filename against path traversal and unsupported extensions.
pub(crate) fn validate_snapshot_filename(name: &str) -> ZevanResult<&str> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(ZevanError::Validation(format!(
            "invalid remote snapshot filename `{name}`"
        )));
    }
    if !(trimmed.ends_with(SNAPSHOT_EXT_ENC) || trimmed.ends_with(SNAPSHOT_EXT_PLAIN)) {
        return Err(ZevanError::Validation(format!(
            "unsupported remote snapshot extension `{name}`"
        )));
    }
    Ok(trimmed)
}

/// Parses snapshot metadata from a remote archive filename.
pub(crate) fn parse_snapshot_info(
    name: &str,
    size_bytes: u64,
    provider: RemoteBackupProvider,
) -> Option<types::RemoteSnapshotInfo> {
    let clean = validate_snapshot_filename(name).ok()?;
    let (stem, encrypted) = if let Some(s) = clean.strip_suffix(SNAPSHOT_EXT_ENC) {
        (s, true)
    } else {
        let s = clean.strip_suffix(SNAPSHOT_EXT_PLAIN)?;
        (s, false)
    };
    let rest = stem.strip_prefix(SNAPSHOT_PREFIX)?;
    if rest.len() < 16 {
        return None;
    }
    let dt_part = &rest[..15];
    let created_at = NaiveDateTime::parse_from_str(dt_part, "%Y%m%d-%H%M%S")
        .ok()
        .map(|ndt| {
            ndt.and_utc()
                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
        })
        .unwrap_or_else(|| dt_part.to_string());
    let host_raw = rest.get(16..).unwrap_or("local");
    let (host, include_skills) = match host_raw.strip_suffix("-skills") {
        Some(h) if !h.is_empty() => (h.to_string(), true),
        _ => (
            if host_raw.is_empty() {
                "local".to_string()
            } else {
                host_raw.to_string()
            },
            false,
        ),
    };
    Some(types::RemoteSnapshotInfo {
        name: clean.to_string(),
        created_at,
        host,
        size_bytes,
        encrypted,
        include_skills,
        provider,
    })
}

/// Extracts inner XML substrings for every element matching `local_tag` (ignoring XML namespaces).
pub(crate) fn extract_xml_blocks(xml: &str, local_tag: &str) -> Vec<String> {
    let lower = xml.to_ascii_lowercase();
    let target = local_tag.to_ascii_lowercase();
    let mut blocks = Vec::new();
    let mut cursor = 0usize;

    while cursor < lower.len() {
        let Some(lt_rel) = lower[cursor..].find('<') else {
            break;
        };
        let open_start = cursor + lt_rel;
        let Some(gt_rel) = lower[open_start..].find('>') else {
            break;
        };
        let open_end = open_start + gt_rel;
        let tag_header = &lower[open_start + 1..open_end];
        let trimmed = tag_header.trim();
        if trimmed.starts_with('/') || trimmed.starts_with('?') || trimmed.starts_with('!') {
            cursor = open_end + 1;
            continue;
        }
        let self_closing = trimmed.ends_with('/');
        let tag_token = trimmed
            .trim_end_matches('/')
            .split_whitespace()
            .next()
            .unwrap_or("");
        let local = tag_token.rsplit(':').next().unwrap_or(tag_token);
        if local != target || self_closing {
            cursor = open_end + 1;
            continue;
        }

        let close_needle = format!("</{tag_token}>");
        if let Some(close_rel) = lower[open_end + 1..].find(&close_needle) {
            let content_start = open_end + 1;
            let content_end = content_start + close_rel;
            blocks.push(xml[content_start..content_end].to_string());
            cursor = content_end + close_needle.len();
        } else {
            cursor = open_end + 1;
        }
    }
    blocks
}

/// Extracts the first trimmed text value of an XML child element matching `local_tag`.
pub(crate) fn extract_xml_tag_text(xml: &str, local_tag: &str) -> Option<String> {
    let raw = extract_xml_blocks(xml, local_tag).into_iter().next()?;
    let decoded = raw
        .trim()
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'");
    Some(decoded)
}
