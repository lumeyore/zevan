//! Updater policy: structured error codes, external URL allowlist, SemVer comparison, and platform support matrix.

use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use tauri::utils::{config::BundleType, platform::bundle_type};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub(crate) const REPO_URL_PREFIX: &str = "https://github.com/lumeyore/zevan";

// Structured error code prefixes parsed by the frontend to render localized diagnostics.
pub(crate) const ERR_NETWORK_TIMEOUT: &str = "UPDATER_NETWORK_TIMEOUT";
pub(crate) const ERR_RATE_LIMITED: &str = "UPDATER_RATE_LIMITED";
pub(crate) const ERR_DOWNLOAD_FAILED: &str = "UPDATER_DOWNLOAD_FAILED";
pub(crate) const ERR_SIGNATURE_INVALID: &str = "UPDATER_SIGNATURE_INVALID";
pub(crate) const ERR_INVALID_URL: &str = "UPDATER_INVALID_URL";
pub(crate) const ERR_INSTALL_LAUNCH_FAILED: &str = "UPDATER_INSTALL_LAUNCH_FAILED";
pub(crate) const ERR_PACKAGE_VERIFY_FAILED: &str = "UPDATER_PACKAGE_VERIFY_FAILED";
pub(crate) const ERR_UNSUPPORTED_PLATFORM: &str = "UPDATER_UNSUPPORTED_PLATFORM";

/// Formats an updater failure with a stable `[CODE] detail` prefix.
pub(crate) fn updater_error(code: &str, detail: impl std::fmt::Display) -> String {
    format!("[{code}] {detail}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedSemver {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<String>,
}

/// Parses a semantic version string with optional `v` prefix and pre-release tags.
fn parse_semver(raw: &str) -> Option<ParsedSemver> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    if trimmed.is_empty() {
        return None;
    }
    let without_build = trimmed.split('+').next().unwrap_or("");
    let (core, pre_part) = match without_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (without_build, None),
    };
    let mut nums = core.split('.');
    let major = nums.next()?.parse::<u64>().ok()?;
    let minor = nums.next()?.parse::<u64>().ok()?;
    let patch = nums.next()?.parse::<u64>().ok()?;
    if nums.next().is_some() {
        return None;
    }
    let pre = match pre_part {
        Some(p) if !p.is_empty() => p.split('.').map(ToString::to_string).collect(),
        Some(_) => return None,
        None => Vec::new(),
    };
    Some(ParsedSemver {
        major,
        minor,
        patch,
        pre,
    })
}

/// Compares SemVer pre-release identifier arrays.
fn compare_pre_identifiers(a: &[String], b: &[String]) -> std::cmp::Ordering {
    match (a.is_empty(), b.is_empty()) {
        (true, true) => return std::cmp::Ordering::Equal,
        (true, false) => return std::cmp::Ordering::Greater,
        (false, true) => return std::cmp::Ordering::Less,
        (false, false) => {}
    }
    for (seg_a, seg_b) in a.iter().zip(b.iter()) {
        let ord = match (seg_a.parse::<u64>(), seg_b.parse::<u64>()) {
            (Ok(na), Ok(nb)) => na.cmp(&nb),
            (Ok(_), Err(_)) => std::cmp::Ordering::Less,
            (Err(_), Ok(_)) => std::cmp::Ordering::Greater,
            (Err(_), Err(_)) => seg_a.cmp(seg_b),
        };
        if ord != std::cmp::Ordering::Equal {
            return ord;
        }
    }
    a.len().cmp(&b.len())
}

/// Returns whether `candidate` is strictly newer than `current` according to SemVer.
pub(crate) fn is_newer_version(current: &str, candidate: &str) -> bool {
    let (Some(cur), Some(cand)) = (parse_semver(current), parse_semver(candidate)) else {
        return false;
    };
    let core_ord = (cand.major, cand.minor, cand.patch).cmp(&(cur.major, cur.minor, cur.patch));
    if core_ord != std::cmp::Ordering::Equal {
        return core_ord == std::cmp::Ordering::Greater;
    }
    compare_pre_identifiers(&cand.pre, &cur.pre) == std::cmp::Ordering::Greater
}

/// Normalizes and validates a remote semantic version string.
pub(crate) fn parse_remote_semver(raw: &str, source_label: &str) -> Result<String, String> {
    let latest = raw.trim().trim_start_matches(['v', 'V']).to_string();
    if parse_semver(&latest).is_none() {
        return Err(updater_error(
            ERR_PACKAGE_VERIFY_FAILED,
            format!("invalid semantic version in {source_label}"),
        ));
    }
    Ok(latest)
}

/// Validates an external URL against the official Zevan repository whitelist.
pub(crate) fn validate_external_url(raw: &str) -> Result<url::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(updater_error(
            ERR_INVALID_URL,
            "external URL cannot be empty",
        ));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '"')
    {
        return Err(updater_error(
            ERR_INVALID_URL,
            "external URL contains illegal characters",
        ));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| updater_error(ERR_INVALID_URL, "invalid external URL format"))?;
    if parsed.scheme() != "https" {
        return Err(updater_error(
            ERR_INVALID_URL,
            "only HTTPS links are allowed",
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(updater_error(
            ERR_INVALID_URL,
            "external URL must not contain credentials",
        ));
    }
    if parsed.host_str() != Some("github.com") {
        return Err(updater_error(
            ERR_INVALID_URL,
            "external URL host is not on the allowlist",
        ));
    }
    if parsed.port().is_some() {
        return Err(updater_error(
            ERR_INVALID_URL,
            "external URL must not specify a non-standard port",
        ));
    }
    let path = parsed.path();
    let allowed = path == "/lumeyore/zevan" || path.starts_with("/lumeyore/zevan/");
    if !allowed {
        return Err(updater_error(
            ERR_INVALID_URL,
            "only official Zevan repository URLs are allowed",
        ));
    }
    Ok(parsed)
}

/// Validates an http/https external web URL without credentials or unsafe characters
pub(crate) fn validate_web_url(raw: &str) -> Result<url::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(updater_error(ERR_INVALID_URL, "web URL cannot be empty"));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '"' | '\'' | '\\'))
    {
        return Err(updater_error(
            ERR_INVALID_URL,
            "web URL contains illegal characters",
        ));
    }
    let lower = trimmed.to_ascii_lowercase();
    let after_scheme = if let Some(rest) = lower.strip_prefix("https://") {
        rest
    } else if let Some(rest) = lower.strip_prefix("http://") {
        rest
    } else {
        return Err(updater_error(
            ERR_INVALID_URL,
            "only HTTP and HTTPS links are allowed",
        ));
    };
    if after_scheme.is_empty() || after_scheme.starts_with(['/', '?', '#']) {
        return Err(updater_error(ERR_INVALID_URL, "web URL missing host"));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| updater_error(ERR_INVALID_URL, "invalid web URL format"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(updater_error(
            ERR_INVALID_URL,
            "only HTTP and HTTPS links are allowed",
        ));
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err(updater_error(ERR_INVALID_URL, "web URL missing host"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(updater_error(
            ERR_INVALID_URL,
            "web URL must not contain credentials",
        ));
    }
    Ok(parsed)
}

/// Spawns the OS default browser handler directly without shell invocation
fn launch_url_in_browser(target: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("rundll32.exe");
        cmd.creation_flags(CREATE_NO_WINDOW)
            .args(["url.dll,FileProtocolHandler", target]);
        cmd.spawn()
            .map_err(|e| format!("failed to launch default browser: {e}"))?;
        Ok(())
    }

    #[cfg(unix)]
    {
        #[cfg(target_os = "macos")]
        let program = "open";
        #[cfg(not(target_os = "macos"))]
        let program = "xdg-open";

        let mut child = Command::new(program)
            .arg(target)
            .spawn()
            .map_err(|e| format!("failed to launch default browser: {e}"))?;
        let _ = std::thread::Builder::new()
            .name("zevan-open-url-reaper".into())
            .spawn(move || {
                let _ = child.wait();
            });
        Ok(())
    }
}

/// Opens a whitelisted external URL in the default system browser.
pub(crate) fn open_whitelisted_url(raw: &str) -> Result<(), String> {
    let parsed = validate_external_url(raw)?;
    launch_url_in_browser(parsed.as_str())
}

/// Validates an external http/https web URL and opens it in the default system browser
#[tauri::command]
pub(crate) fn open_web_url(url: String) -> Result<(), String> {
    let parsed = validate_web_url(&url)?;
    launch_url_in_browser(parsed.as_str())
}

/// Determines whether the current OS and bundle format support in-app auto-install.
pub(crate) fn supports_in_app_auto_install(os: &str, bundle: Option<&BundleType>) -> bool {
    matches!(
        (os, bundle),
        ("macos", Some(BundleType::App))
            | ("windows", Some(BundleType::Nsis))
            | ("linux", Some(BundleType::AppImage))
    )
}

/// Ensures the current runtime bundle supports in-app auto-install.
pub(crate) fn ensure_in_app_auto_install_supported() -> Result<(), String> {
    if supports_in_app_auto_install(std::env::consts::OS, bundle_type().as_ref()) {
        Ok(())
    } else {
        Err(updater_error(
            ERR_UNSUPPORTED_PLATFORM,
            "current installation package does not support in-app auto-update; please download manually from GitHub Releases",
        ))
    }
}

/// Maps OS and CPU architecture to Tauri updater platform keys.
pub(crate) fn updater_platform_key_for(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("windows", "x86_64") => Some("windows-x86_64"),
        ("windows", "aarch64") => Some("windows-aarch64"),
        ("windows", "x86") => Some("windows-i686"),
        ("linux", "x86_64") => Some("linux-x86_64"),
        ("linux", "aarch64") => Some("linux-aarch64"),
        ("macos", "x86_64") => Some("darwin-x86_64"),
        ("macos", "aarch64") => Some("darwin-aarch64"),
        _ => None,
    }
}

/// Returns the Tauri updater platform key for the current build target.
pub(crate) fn current_updater_platform_key() -> &'static str {
    updater_platform_key_for(std::env::consts::OS, std::env::consts::ARCH).unwrap_or("unknown")
}

/// Builds the GitHub release page URL for a version.
pub(crate) fn build_release_url(latest_version: &str, has_update: bool) -> String {
    if has_update {
        let clean = latest_version.trim().trim_start_matches(['v', 'V']);
        format!("{REPO_URL_PREFIX}/releases/tag/v{clean}")
    } else {
        format!("{REPO_URL_PREFIX}/releases/latest")
    }
}

/// Matches missing-manifest updater error strings.
pub(crate) fn is_missing_manifest_error_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("valid release json")
        || lower.contains("release not found")
        || lower.contains("updater manifest")
        || lower.contains("404")
}

/// Formats reqwest network errors with structured updater error codes.
pub(crate) fn format_network_error(prefix: &str, err: &reqwest::Error) -> String {
    if err.is_timeout() {
        return updater_error(
            ERR_NETWORK_TIMEOUT,
            format!("{prefix}: connection timed out"),
        );
    }
    if err.is_connect() {
        return updater_error(
            ERR_NETWORK_TIMEOUT,
            format!("{prefix}: unable to reach GitHub"),
        );
    }
    if let Some(status) = err.status() {
        return match status {
            reqwest::StatusCode::NOT_FOUND => {
                updater_error(ERR_PACKAGE_VERIFY_FAILED, "no public GitHub release found")
            }
            reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::TOO_MANY_REQUESTS => {
                updater_error(
                    ERR_RATE_LIMITED,
                    format!(
                        "{prefix}: GitHub rate limit exceeded (HTTP {})",
                        status.as_u16()
                    ),
                )
            }
            s if s.is_server_error() => updater_error(
                ERR_NETWORK_TIMEOUT,
                format!("{prefix}: remote service unavailable (HTTP {})", s.as_u16()),
            ),
            s => updater_error(
                ERR_DOWNLOAD_FAILED,
                format!("{prefix}: unexpected HTTP status {}", s.as_u16()),
            ),
        };
    }
    updater_error(
        ERR_NETWORK_TIMEOUT,
        format!("{prefix}: network request failed"),
    )
}

/// Formats HTTP status errors when fetching the updater manifest.
pub(crate) fn format_manifest_status_error(status: reqwest::StatusCode) -> String {
    match status {
        reqwest::StatusCode::NOT_FOUND => updater_error(
            ERR_PACKAGE_VERIFY_FAILED,
            "no public release manifest found",
        ),
        reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::TOO_MANY_REQUESTS => updater_error(
            ERR_RATE_LIMITED,
            format!(
                "update manifest access rate-limited (HTTP {})",
                status.as_u16()
            ),
        ),
        s if s.is_server_error() => updater_error(
            ERR_NETWORK_TIMEOUT,
            format!(
                "update service temporarily unavailable (HTTP {})",
                s.as_u16()
            ),
        ),
        s => updater_error(
            ERR_DOWNLOAD_FAILED,
            format!("failed to fetch update manifest (HTTP {})", s.as_u16()),
        ),
    }
}

/// Formats HTTP status errors from the GitHub Releases API.
pub(crate) fn format_release_api_status_error(status: reqwest::StatusCode) -> String {
    match status {
        reqwest::StatusCode::NOT_FOUND => {
            updater_error(ERR_PACKAGE_VERIFY_FAILED, "no public GitHub release found")
        }
        reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::TOO_MANY_REQUESTS => updater_error(
            ERR_RATE_LIMITED,
            format!("GitHub API rate limit exceeded (HTTP {})", status.as_u16()),
        ),
        s if s.is_server_error() => updater_error(
            ERR_NETWORK_TIMEOUT,
            format!(
                "GitHub service temporarily unavailable (HTTP {})",
                s.as_u16()
            ),
        ),
        s => updater_error(
            ERR_DOWNLOAD_FAILED,
            format!("failed to fetch release info (HTTP {})", s.as_u16()),
        ),
    }
}

/// Formats tauri-plugin-updater check errors with structured error codes.
pub(crate) fn format_updater_check_error(err: &tauri_plugin_updater::Error) -> String {
    match err {
        tauri_plugin_updater::Error::Reqwest(req_err) => {
            format_network_error("update check failed", req_err)
        }
        tauri_plugin_updater::Error::Network(msg) => {
            let lower = msg.to_ascii_lowercase();
            if lower.contains("403") || lower.contains("429") || lower.contains("rate limit") {
                updater_error(
                    ERR_RATE_LIMITED,
                    format!("GitHub rate limit exceeded: {msg}"),
                )
            } else {
                updater_error(
                    ERR_NETWORK_TIMEOUT,
                    format!("update check network error: {msg}"),
                )
            }
        }
        tauri_plugin_updater::Error::EmptyEndpoints => {
            updater_error(ERR_INVALID_URL, "updater configuration has no endpoints")
        }
        tauri_plugin_updater::Error::InsecureTransportProtocol => {
            updater_error(ERR_INVALID_URL, "updater endpoint must use HTTPS")
        }
        tauri_plugin_updater::Error::SignedVersionMismatch { .. } => updater_error(
            ERR_SIGNATURE_INVALID,
            "signed package version does not match manifest",
        ),
        tauri_plugin_updater::Error::MissingSignedVersion => updater_error(
            ERR_SIGNATURE_INVALID,
            "update signature is missing version metadata",
        ),
        tauri_plugin_updater::Error::Minisign(_)
        | tauri_plugin_updater::Error::Base64(_)
        | tauri_plugin_updater::Error::SignatureUtf8(_) => updater_error(
            ERR_SIGNATURE_INVALID,
            format!("signature verification failed: {err}"),
        ),
        other => updater_error(ERR_DOWNLOAD_FAILED, format!("update check failed: {other}")),
    }
}

/// Classifies download-stage errors into signature, network, rate-limit, or download failures.
pub(crate) fn format_updater_download_error(err: &tauri_plugin_updater::Error) -> String {
    match err {
        tauri_plugin_updater::Error::Reqwest(req_err) => {
            format_network_error("update download failed", req_err)
        }
        tauri_plugin_updater::Error::SignedVersionMismatch { .. }
        | tauri_plugin_updater::Error::MissingSignedVersion
        | tauri_plugin_updater::Error::Minisign(_)
        | tauri_plugin_updater::Error::Base64(_)
        | tauri_plugin_updater::Error::SignatureUtf8(_) => updater_error(
            ERR_SIGNATURE_INVALID,
            format!("signature verification failed: {err}"),
        ),
        tauri_plugin_updater::Error::Network(msg) => {
            let lower = msg.to_ascii_lowercase();
            if lower.contains("403") || lower.contains("429") || lower.contains("rate limit") {
                updater_error(ERR_RATE_LIMITED, format!("download rate-limited: {msg}"))
            } else {
                updater_error(
                    ERR_DOWNLOAD_FAILED,
                    format!("update download failed: {msg}"),
                )
            }
        }
        other => updater_error(
            ERR_DOWNLOAD_FAILED,
            format!("update download failed: {other}"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::validate_web_url;

    /// Verifies web URL validation accepts clean http/https repo links and blocks unsafe inputs
    #[test]
    fn validate_web_url_accepts_git_repos_and_rejects_unsafe_inputs() {
        for valid in [
            "https://github.com/vercel-labs/agent-skills",
            "https://github.com/vercel-labs/agent-skills/tree/main/skills/my-skill",
            "https://gitlab.com/team/sub/my-skills/-/tree/main/skills/alpha",
            "http://git.internal.local:3000/team/skills",
        ] {
            assert!(validate_web_url(valid).is_ok(), "should accept {valid}");
        }

        for invalid in [
            "",
            "   ",
            "javascript:alert(1)",
            "file:///C:/Windows/System32/calc.exe",
            "data:text/html,<script>alert(1)</script>",
            "ftp://example.com/repo",
            "ssh://git@github.com/acme/skills",
            "https:///missing-host",
            "https://user:pass@github.com/acme/skills",
            "https://user@github.com/acme/skills",
            "https://github.com/acme/skills\" & calc",
            "https://github.com/acme/skills'quote",
            "https://github.com/acme/skills\\bad",
            "https://github.com/acme/skills\ncalc",
            "https://github.com/acme/skills space",
        ] {
            assert!(
                validate_web_url(invalid).is_err(),
                "should reject {invalid}"
            );
        }
    }
}
