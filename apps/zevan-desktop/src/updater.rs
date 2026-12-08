//! Desktop updater orchestration: check, download, signature verify, and install.

use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::UpdaterExt;

use crate::{
    DesktopState,
    updater_policy::{
        ERR_DOWNLOAD_FAILED, ERR_INSTALL_LAUNCH_FAILED, ERR_NETWORK_TIMEOUT,
        ERR_PACKAGE_VERIFY_FAILED, ERR_SIGNATURE_INVALID, REPO_URL_PREFIX, build_release_url,
        current_updater_platform_key, ensure_in_app_auto_install_supported,
        format_manifest_status_error, format_network_error, format_release_api_status_error,
        format_updater_check_error, format_updater_download_error,
        is_missing_manifest_error_message, is_newer_version, parse_remote_semver, updater_error,
        validate_external_url,
    },
};

pub(crate) use crate::updater_policy::open_whitelisted_url;

pub(crate) const UPDATER_LATEST_JSON_URL: &str =
    "https://github.com/lumeyore/zevan/releases/latest/download/latest.json";
pub(crate) const GITHUB_LATEST_RELEASE_API_URL: &str =
    "https://api.github.com/repos/lumeyore/zevan/releases/latest";
pub(crate) const UPDATE_PROGRESS_EVENT: &str = "zevan://update-download-progress";
const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(15);

/// Cache for a pending or downloaded app update.
pub(crate) struct PendingUpdate {
    // Discovered remote update handle
    pub update: tauri_plugin_updater::Update,
    // Downloaded and signature-verified package bytes
    pub downloaded_bytes: Option<Vec<u8>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
    pub download_size: Option<u64>,
    pub can_auto_install: bool,
    pub release_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateDownloadProgress {
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: Option<f64>,
}

#[derive(Debug, Deserialize)]
struct FallbackLatestManifest {
    version: String,
    notes: Option<String>,
    pub_date: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GithubLatestRelease {
    tag_name: String,
    body: Option<String>,
    published_at: Option<String>,
    html_url: Option<String>,
}

/// Reads the updater public key injected at compile time.
pub(crate) fn compile_time_updater_pubkey() -> Option<&'static str> {
    option_env!("ZEVAN_UPDATER_PUBKEY")
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Resolves the active updater public key.
pub(crate) fn resolve_effective_pubkey(config_pubkey: Option<&str>) -> Option<String> {
    if let Some(key) = compile_time_updater_pubkey() {
        return Some(key.to_string());
    }
    config_pubkey
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

/// Reads the updater public key from Tauri config.
pub(crate) fn read_config_updater_pubkey(app: &AppHandle) -> Option<String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("pubkey"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

/// Extracts the estimated package byte size for the given platform key.
fn extract_platform_download_size(raw_json: &serde_json::Value, platform_key: &str) -> Option<u64> {
    if let Some(platform_size) = raw_json
        .get("platforms")
        .and_then(|platforms| platforms.get(platform_key))
        .and_then(|entry| entry.get("size"))
    {
        return platform_size.as_u64().filter(|&n| n > 0);
    }
    raw_json
        .get("size")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0)
}

/// Determines whether an updater check error should fall back to GitHub Releases API.
fn should_fallback_on_updater_error(err: &tauri_plugin_updater::Error) -> bool {
    match err {
        tauri_plugin_updater::Error::ReleaseNotFound
        | tauri_plugin_updater::Error::TargetNotFound(_)
        | tauri_plugin_updater::Error::TargetsNotFound(_)
        | tauri_plugin_updater::Error::Serialization(_) => true,
        tauri_plugin_updater::Error::Reqwest(req_err) => {
            req_err.status() == Some(reqwest::StatusCode::NOT_FOUND)
        }
        tauri_plugin_updater::Error::Network(msg) => is_missing_manifest_error_message(msg),
        _ => false,
    }
}

/// Fallback update check without a signing pubkey.
async fn check_update_fallback(current_version: &str) -> Result<UpdateCheckResult, String> {
    let client = reqwest::Client::builder()
        .timeout(UPDATE_CHECK_TIMEOUT)
        .user_agent(format!("Zevan/{current_version}"))
        .build()
        .map_err(|_| updater_error(ERR_NETWORK_TIMEOUT, "failed to initialize HTTP client"))?;

    let resp = client
        .get(UPDATER_LATEST_JSON_URL)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| format_network_error("failed to request update manifest", &e))?;

    if resp.status().is_success() {
        let raw_json: serde_json::Value = resp.json().await.map_err(|_| {
            updater_error(
                ERR_PACKAGE_VERIFY_FAILED,
                "invalid update manifest JSON payload",
            )
        })?;
        let manifest: FallbackLatestManifest =
            serde_json::from_value(raw_json.clone()).map_err(|_| {
                updater_error(ERR_PACKAGE_VERIFY_FAILED, "invalid update manifest schema")
            })?;
        let latest = parse_remote_semver(&manifest.version, "update manifest")?;
        let has_update = is_newer_version(current_version, &latest);
        let download_size =
            extract_platform_download_size(&raw_json, current_updater_platform_key());
        return Ok(UpdateCheckResult {
            current_version: current_version.to_string(),
            latest_version: latest.clone(),
            has_update,
            notes: manifest.notes,
            pub_date: manifest.pub_date,
            download_size,
            can_auto_install: false,
            release_url: build_release_url(&latest, has_update),
        });
    }

    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        let api_resp = client
            .get(GITHUB_LATEST_RELEASE_API_URL)
            .header(reqwest::header::ACCEPT, "application/vnd.github+json")
            .send()
            .await
            .map_err(|e| format_network_error("failed to request GitHub release info", &e))?;

        if !api_resp.status().is_success() {
            return Err(format_release_api_status_error(api_resp.status()));
        }

        let rel: GithubLatestRelease = api_resp.json().await.map_err(|_| {
            updater_error(
                ERR_PACKAGE_VERIFY_FAILED,
                "invalid GitHub release JSON payload",
            )
        })?;
        let latest = parse_remote_semver(&rel.tag_name, "GitHub release")?;
        let has_update = is_newer_version(current_version, &latest);
        let fallback_url = build_release_url(&latest, has_update);
        let release_url = rel
            .html_url
            .as_deref()
            .and_then(|u| validate_external_url(u).ok())
            .map(|u| u.to_string())
            .unwrap_or(fallback_url);

        return Ok(UpdateCheckResult {
            current_version: current_version.to_string(),
            latest_version: latest,
            has_update,
            notes: rel.body,
            pub_date: rel.published_at,
            download_size: None,
            can_auto_install: false,
            release_url,
        });
    }

    Err(format_manifest_status_error(resp.status()))
}

/// Checks for desktop application updates.
pub(crate) async fn check_app_update_impl(
    app: &AppHandle,
    state: &Arc<DesktopState>,
) -> Result<UpdateCheckResult, String> {
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    if ensure_in_app_auto_install_supported().is_err() {
        *state.pending_update.lock().await = None;
        return check_update_fallback(&current_version).await;
    }
    let cfg_pubkey = read_config_updater_pubkey(app);
    let Some(effective_pubkey) = resolve_effective_pubkey(cfg_pubkey.as_deref()) else {
        *state.pending_update.lock().await = None;
        return check_update_fallback(&current_version).await;
    };

    let updater = app
        .updater_builder()
        .timeout(UPDATE_CHECK_TIMEOUT)
        .pubkey(effective_pubkey)
        .build()
        .map_err(|e| {
            updater_error(
                ERR_PACKAGE_VERIFY_FAILED,
                format!("failed to initialize updater: {e}"),
            )
        })?;

    let checked = match updater.check().await {
        Ok(found) => found,
        Err(err) if should_fallback_on_updater_error(&err) => {
            tracing::info!(
                "updater did not find a valid manifest; falling back to releases API: {err}"
            );
            *state.pending_update.lock().await = None;
            return check_update_fallback(&current_version).await;
        }
        Err(err) => {
            *state.pending_update.lock().await = None;
            return Err(format_updater_check_error(&err));
        }
    };

    match checked {
        Some(update) => {
            let latest = update
                .version
                .trim()
                .trim_start_matches(['v', 'V'])
                .to_string();
            let pub_date = update.date.map(|dt| {
                let month: u8 = dt.month().into();
                format!("{:04}-{:02}-{:02}", dt.year(), month, dt.day())
            });
            let download_size =
                extract_platform_download_size(&update.raw_json, current_updater_platform_key());
            let notes = update.body.clone();
            let release_url = build_release_url(&latest, true);

            *state.pending_update.lock().await = Some(PendingUpdate {
                update,
                downloaded_bytes: None,
            });

            Ok(UpdateCheckResult {
                current_version,
                latest_version: latest,
                has_update: true,
                notes,
                pub_date,
                download_size,
                can_auto_install: true,
                release_url,
            })
        }
        None => {
            *state.pending_update.lock().await = None;
            Ok(UpdateCheckResult {
                current_version: current_version.clone(),
                latest_version: current_version,
                has_update: false,
                notes: None,
                pub_date: None,
                download_size: None,
                can_auto_install: true,
                release_url: format!("{REPO_URL_PREFIX}/releases/latest"),
            })
        }
    }
}

/// Streams, downloads, and verifies the pending update package.
pub(crate) async fn download_app_update_impl(
    app: &AppHandle,
    state: &Arc<DesktopState>,
) -> Result<u64, String> {
    ensure_in_app_auto_install_supported()?;
    let update = {
        let guard = state.pending_update.lock().await;
        let Some(pending) = guard.as_ref() else {
            return Err(updater_error(
                ERR_DOWNLOAD_FAILED,
                "no pending update available; check for updates first",
            ));
        };
        pending.update.clone()
    };

    let expected_version = update.version.clone();
    let app_for_chunk = app.clone();
    let app_for_done = app.clone();
    let downloaded_atomic = Arc::new(AtomicU64::new(0));
    let total_atomic = Arc::new(AtomicU64::new(0));
    let dl_chunk = Arc::clone(&downloaded_atomic);
    let tot_chunk = Arc::clone(&total_atomic);
    let dl_done = Arc::clone(&downloaded_atomic);
    let tot_done = Arc::clone(&total_atomic);
    let mut last_percent: i32 = -1;
    let mut last_emit = Instant::now();

    let bytes = update
        .download(
            move |chunk_len, total| {
                let downloaded =
                    dl_chunk.fetch_add(chunk_len as u64, Ordering::Relaxed) + chunk_len as u64;
                if let Some(t) = total
                    && t > 0
                {
                    tot_chunk.store(t, Ordering::Relaxed);
                }
                let known_total = match tot_chunk.load(Ordering::Relaxed) {
                    0 => None,
                    n => Some(n),
                };
                let percent =
                    known_total.map(|t| ((downloaded as f64 / t as f64) * 100.0).min(100.0));
                let rounded = percent.map(|p| p.floor() as i32).unwrap_or(-1);
                let should_emit = last_percent < 0
                    || (rounded >= 0 && rounded > last_percent)
                    || last_emit.elapsed() >= Duration::from_millis(80);
                if should_emit {
                    last_percent = rounded.max(0);
                    last_emit = Instant::now();
                    let _ = app_for_chunk.emit(
                        UPDATE_PROGRESS_EVENT,
                        UpdateDownloadProgress {
                            downloaded,
                            total: known_total,
                            percent,
                        },
                    );
                }
            },
            move || {
                let downloaded = dl_done.load(Ordering::Relaxed);
                let known_total = match tot_done.load(Ordering::Relaxed) {
                    0 => Some(downloaded),
                    n => Some(n),
                };
                let _ = app_for_done.emit(
                    UPDATE_PROGRESS_EVENT,
                    UpdateDownloadProgress {
                        downloaded: known_total.unwrap_or(downloaded),
                        total: known_total,
                        percent: Some(100.0),
                    },
                );
            },
        )
        .await
        .map_err(|e| format_updater_download_error(&e))?;

    let size = bytes.len() as u64;
    let mut guard = state.pending_update.lock().await;
    if let Some(pending) = guard.as_mut()
        && pending.update.version == expected_version
    {
        pending.downloaded_bytes = Some(bytes);
    } else {
        *guard = Some(PendingUpdate {
            update,
            downloaded_bytes: Some(bytes),
        });
    }
    Ok(size)
}

/// Stops the gateway gracefully and installs the downloaded update package.
pub(crate) async fn install_downloaded_update_impl(
    app: &AppHandle,
    state: &Arc<DesktopState>,
) -> Result<(), String> {
    ensure_in_app_auto_install_supported()?;
    let (update, bytes) = {
        let mut guard = state.pending_update.lock().await;
        let Some(mut pending) = guard.take() else {
            return Err(updater_error(
                ERR_PACKAGE_VERIFY_FAILED,
                "no downloaded update package; check and download first",
            ));
        };
        let Some(bytes) = pending.downloaded_bytes.take() else {
            *guard = Some(pending);
            return Err(updater_error(
                ERR_PACKAGE_VERIFY_FAILED,
                "update package has not finished downloading",
            ));
        };
        (pending.update, bytes)
    };

    if let Err(err) = update.verify(&bytes) {
        *state.pending_update.lock().await = Some(PendingUpdate {
            update,
            downloaded_bytes: None,
        });
        return Err(updater_error(
            ERR_SIGNATURE_INVALID,
            format!("update signature verification failed: {err}"),
        ));
    }

    if !crate::shutdown_gateway_for_exit(app, state).await {
        *state.pending_update.lock().await = Some(PendingUpdate {
            update,
            downloaded_bytes: Some(bytes),
        });
        return Err(updater_error(
            ERR_INSTALL_LAUNCH_FAILED,
            "application is already exiting or installing an update",
        ));
    }

    if let Err(err) = update.install(&bytes) {
        let recover_res = crate::recover_gateway_after_aborted_exit(app, state).await;
        *state.pending_update.lock().await = Some(PendingUpdate {
            update,
            downloaded_bytes: Some(bytes),
        });
        let app_for_ui = app.clone();
        let _ = app.run_on_main_thread(move || crate::show_or_recreate_main_window(&app_for_ui));
        return match recover_res {
            Ok(()) => Err(updater_error(
                ERR_INSTALL_LAUNCH_FAILED,
                format!("failed to launch update installer: {err}"),
            )),
            Err(recover_err) => {
                tracing::error!(
                    "failed to recover gateway after aborted update install: {recover_err}"
                );
                Err(updater_error(
                    ERR_INSTALL_LAUNCH_FAILED,
                    format!(
                        "failed to launch update installer: {err}; gateway recovery also failed: {recover_err}"
                    ),
                ))
            }
        };
    }

    #[cfg(not(windows))]
    {
        app.restart();
    }

    #[cfg(windows)]
    {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::updater_policy::{
        ERR_INVALID_URL, ERR_RATE_LIMITED, ERR_UNSUPPORTED_PLATFORM, supports_in_app_auto_install,
        updater_platform_key_for,
    };
    use tauri::utils::{config::BundleType, platform::bundle_type};

    /// Verifies external URL allowlist rejection and valid path acceptance.
    #[test]
    fn validate_external_url_enforces_strict_repo_whitelist() {
        assert!(validate_external_url("https://github.com/lumeyore/zevan").is_ok());
        assert!(validate_external_url("https://github.com/lumeyore/zevan/releases").is_ok());
        assert!(
            validate_external_url("https://github.com/lumeyore/zevan/releases/tag/v0.2.0").is_ok()
        );
        assert!(validate_external_url("https://github.com/lumeyore/zevan/issues/new").is_ok());

        // Block non-HTTPS schemes and forged protocol injection
        assert!(validate_external_url("http://github.com/lumeyore/zevan").is_err());
        assert!(validate_external_url("file:///C:/Windows/System32/calc.exe").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());

        // Block domain spoofing, other repositories, and path traversal
        assert!(validate_external_url("https://github.com.evil.example/lumeyore/zevan").is_err());
        assert!(validate_external_url("https://github.com/lumeyore/zevan-evil").is_err());
        assert!(validate_external_url("https://github.com/lumeyore/other").is_err());
        assert!(validate_external_url("https://github.com/lumeyore/zevan/../other").is_err());
        assert!(validate_external_url("https://user@github.com/lumeyore/zevan").is_err());
        assert!(validate_external_url("https://github.com:8443/lumeyore/zevan").is_err());

        // Block whitespace, quotes, and control characters
        assert!(validate_external_url("").is_err());
        assert!(validate_external_url("https://github.com/lumeyore/zevan\" & calc").is_err());
        assert!(validate_external_url("https://github.com/lumeyore/zevan\ncalc").is_err());
    }

    /// Verifies semantic version comparison rules.
    #[test]
    fn is_newer_version_handles_semver_and_prereleases() {
        assert!(is_newer_version("0.1.1", "0.2.0"));
        assert!(is_newer_version("0.2.0", "v0.2.1"));
        assert!(is_newer_version("0.2.0", "1.0.0"));
        assert!(is_newer_version("0.2.0-rc.1", "0.2.0"));
        assert!(is_newer_version("0.2.0-alpha.2", "0.2.0-alpha.10"));
        assert!(is_newer_version("0.2.0-alpha.1", "0.2.0-beta.1"));

        assert!(!is_newer_version("0.2.0", "0.2.0"));
        assert!(!is_newer_version("0.2.0", "v0.2.0"));
        assert!(!is_newer_version("0.2.0", "0.1.1"));
        assert!(!is_newer_version("0.2.0", "0.2.0-rc.1"));
        assert!(!is_newer_version("0.2.0", "not-a-version"));
        assert!(!is_newer_version("invalid", "0.2.0"));
    }

    /// Verifies updater public key resolution priority and empty fallbacks.
    #[test]
    fn resolve_effective_pubkey_skips_blank_values() {
        if compile_time_updater_pubkey().is_none() {
            assert_eq!(resolve_effective_pubkey(None), None);
            assert_eq!(resolve_effective_pubkey(Some("")), None);
            assert_eq!(resolve_effective_pubkey(Some("   ")), None);
            assert_eq!(
                resolve_effective_pubkey(Some("  fake-pubkey-value  ")).as_deref(),
                Some("fake-pubkey-value")
            );
        }
    }

    /// Verifies cross-platform manifest size extraction by arch and fallback handling.
    #[test]
    fn extract_platform_download_size_handles_dual_arch_and_fallback() {
        let dual_arch_raw = r#"{
            "version": "0.2.1",
            "notes": "fix",
            "pub_date": "2026-12-02T00:00:00Z",
            "platforms": {
                "windows-x86_64": {
                    "signature": "sig-x64",
                    "url": "https://github.com/lumeyore/zevan/releases/download/v0.2.1/Zevan_0.2.1_x64-setup.exe",
                    "size": 12345678
                },
                "windows-aarch64": {
                    "signature": "sig-arm64",
                    "url": "https://github.com/lumeyore/zevan/releases/download/v0.2.1/Zevan_0.2.1_arm64-setup.exe",
                    "size": 11223344
                }
            }
        }"#;
        let dual_arch_json: serde_json::Value = serde_json::from_str(dual_arch_raw).unwrap();
        let parsed: FallbackLatestManifest =
            serde_json::from_value(dual_arch_json.clone()).unwrap();
        assert_eq!(parsed.version, "0.2.1");
        assert_eq!(parsed.notes.as_deref(), Some("fix"));
        assert_eq!(
            extract_platform_download_size(&dual_arch_json, "windows-x86_64"),
            Some(12_345_678)
        );
        assert_eq!(
            extract_platform_download_size(&dual_arch_json, "windows-aarch64"),
            Some(11_223_344)
        );
        assert_eq!(
            extract_platform_download_size(&dual_arch_json, "linux-x86_64"),
            None
        );

        let legacy_json: serde_json::Value = serde_json::from_str(
            r#"{"version":"0.2.1","notes":"fix","pub_date":"2026-12-01T00:00:00Z","size":9876543}"#,
        )
        .unwrap();
        assert_eq!(
            extract_platform_download_size(&legacy_json, "windows-x86_64"),
            Some(9_876_543)
        );
        assert_eq!(
            extract_platform_download_size(&legacy_json, "windows-aarch64"),
            Some(9_876_543)
        );

        let zero_size_json: serde_json::Value = serde_json::from_str(
            r#"{
                "version": "0.2.1",
                "size": 0,
                "platforms": {
                    "windows-x86_64": {
                        "signature": "sig-x64",
                        "url": "https://github.com/lumeyore/zevan/releases/download/v0.2.1/Zevan_0.2.1_x64-setup.exe",
                        "size": 0
                    },
                    "windows-aarch64": {
                        "signature": "sig-arm64",
                        "url": "https://github.com/lumeyore/zevan/releases/download/v0.2.1/Zevan_0.2.1_arm64-setup.exe"
                    }
                }
            }"#,
        )
        .unwrap();
        assert_eq!(
            extract_platform_download_size(&zero_size_json, "windows-x86_64"),
            None
        );
        assert_eq!(
            extract_platform_download_size(&zero_size_json, "windows-aarch64"),
            None
        );

        let platform_zero_with_top_size: serde_json::Value = serde_json::from_str(
            r#"{
                "version": "0.2.1",
                "size": 999999,
                "platforms": {
                    "windows-x86_64": {
                        "signature": "sig-x64",
                        "url": "https://github.com/lumeyore/zevan/releases/download/v0.2.1/Zevan_0.2.1_x64-setup.exe",
                        "size": 0
                    }
                }
            }"#,
        )
        .unwrap();
        assert_eq!(
            extract_platform_download_size(&platform_zero_with_top_size, "windows-x86_64"),
            None
        );
    }

    /// Verifies the updater plugin deserializes multi-platform manifests with sizes.
    #[test]
    fn tauri_updater_deserializes_dual_arch_manifest_with_platform_sizes() {
        let raw = r#"{
            "version": "0.2.1",
            "notes": "release notes",
            "pub_date": "2026-12-02T00:00:00Z",
            "platforms": {
                "windows-x86_64": {
                    "signature": "test-sig-x64",
                    "url": "https://github.com/lumeyore/zevan/releases/download/v0.2.1/Zevan_0.2.1_x64-setup.exe",
                    "size": 12345678
                },
                "windows-aarch64": {
                    "signature": "test-sig-arm64",
                    "url": "https://github.com/lumeyore/zevan/releases/download/v0.2.1/Zevan_0.2.1_arm64-setup.exe",
                    "size": 11223344
                }
            }
        }"#;
        let release: tauri_plugin_updater::RemoteRelease = serde_json::from_str(raw).unwrap();
        assert_eq!(release.version.to_string(), "0.2.1");
        assert_eq!(
            release.download_url("windows-x86_64").unwrap().as_str(),
            "https://github.com/lumeyore/zevan/releases/download/v0.2.1/Zevan_0.2.1_x64-setup.exe"
        );
        assert_eq!(release.signature("windows-x86_64").unwrap(), "test-sig-x64");
        assert_eq!(
            release.download_url("windows-aarch64").unwrap().as_str(),
            "https://github.com/lumeyore/zevan/releases/download/v0.2.1/Zevan_0.2.1_arm64-setup.exe"
        );
        assert_eq!(
            release.signature("windows-aarch64").unwrap(),
            "test-sig-arm64"
        );
    }

    /// Verifies platform key mapping for OS and target architecture.
    #[test]
    fn updater_platform_key_maps_supported_targets() {
        assert_eq!(
            updater_platform_key_for("windows", "x86_64"),
            Some("windows-x86_64")
        );
        assert_eq!(
            updater_platform_key_for("windows", "aarch64"),
            Some("windows-aarch64")
        );
        assert_eq!(
            updater_platform_key_for("linux", "x86_64"),
            Some("linux-x86_64")
        );
        assert_eq!(
            updater_platform_key_for("linux", "aarch64"),
            Some("linux-aarch64")
        );
        assert_eq!(
            updater_platform_key_for("macos", "x86_64"),
            Some("darwin-x86_64")
        );
        assert_eq!(
            updater_platform_key_for("macos", "aarch64"),
            Some("darwin-aarch64")
        );
        assert_eq!(updater_platform_key_for("freebsd", "riscv64"), None);

        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        assert_eq!(current_updater_platform_key(), "windows-x86_64");
        #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
        assert_eq!(current_updater_platform_key(), "windows-aarch64");
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        assert_eq!(current_updater_platform_key(), "linux-x86_64");
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        assert_eq!(current_updater_platform_key(), "linux-aarch64");
        #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
        assert_eq!(current_updater_platform_key(), "darwin-x86_64");
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        assert_eq!(current_updater_platform_key(), "darwin-aarch64");
    }

    /// Verifies missing remote manifest errors trigger updater fallback.
    #[test]
    fn updater_error_fallback_classification() {
        assert!(should_fallback_on_updater_error(
            &tauri_plugin_updater::Error::ReleaseNotFound
        ));
        assert!(should_fallback_on_updater_error(
            &tauri_plugin_updater::Error::TargetNotFound("windows-x86_64".into())
        ));
        assert!(should_fallback_on_updater_error(
            &tauri_plugin_updater::Error::TargetsNotFound(vec!["windows-x86_64".into()])
        ));
        let json_err = serde_json::from_str::<serde_json::Value>("not-json").unwrap_err();
        assert!(should_fallback_on_updater_error(
            &tauri_plugin_updater::Error::Serialization(json_err)
        ));
        assert!(should_fallback_on_updater_error(
            &tauri_plugin_updater::Error::Network("404 Not Found".into())
        ));
        assert!(is_missing_manifest_error_message(
            "Could not fetch a valid release JSON from the remote"
        ));

        // Ensure local config, IO, signature, and generic network errors are not misclassified as missing manifest
        assert!(!should_fallback_on_updater_error(
            &tauri_plugin_updater::Error::EmptyEndpoints
        ));
        assert!(!should_fallback_on_updater_error(
            &tauri_plugin_updater::Error::InsecureTransportProtocol
        ));
        assert!(!should_fallback_on_updater_error(
            &tauri_plugin_updater::Error::MissingSignedVersion
        ));
        assert!(!should_fallback_on_updater_error(
            &tauri_plugin_updater::Error::SignedVersionMismatch {
                signed: "0.2.0".into(),
                announced: "0.2.1".into(),
            }
        ));
        assert!(!should_fallback_on_updater_error(
            &tauri_plugin_updater::Error::SignatureUtf8("bad-signature".into())
        ));
        assert!(!should_fallback_on_updater_error(
            &tauri_plugin_updater::Error::Io(std::io::Error::other("404 fake io error"))
        ));
        assert!(!should_fallback_on_updater_error(
            &tauri_plugin_updater::Error::Network("connection reset by peer".into())
        ));
    }

    #[test]
    fn parse_remote_semver_rejects_non_semver_strings() {
        assert_eq!(
            parse_remote_semver(" v0.3.0-rc.1 ", "update manifest").unwrap(),
            "0.3.0-rc.1"
        );
        for bad in ["", "   ", "latest", "not-a-version", "0.3", "v0.3.0-"] {
            let err = parse_remote_semver(bad, "GitHub release").unwrap_err();
            assert!(
                err.starts_with(&format!("[{ERR_PACKAGE_VERIFY_FAILED}]")),
                "unexpected err for `{bad}`: {err}"
            );
        }
    }

    #[test]
    fn updater_errors_emit_all_eight_structured_codes() {
        // 1. UPDATER_NETWORK_TIMEOUT
        assert!(
            format_updater_check_error(&tauri_plugin_updater::Error::Network(
                "dns lookup failed".into()
            ))
            .starts_with(&format!("[{ERR_NETWORK_TIMEOUT}]"))
        );
        assert!(
            format_release_api_status_error(reqwest::StatusCode::BAD_GATEWAY)
                .starts_with(&format!("[{ERR_NETWORK_TIMEOUT}]"))
        );
        assert!(
            format_manifest_status_error(reqwest::StatusCode::SERVICE_UNAVAILABLE)
                .contains("HTTP 503")
        );

        // 2. UPDATER_RATE_LIMITED
        assert!(
            format_release_api_status_error(reqwest::StatusCode::FORBIDDEN)
                .starts_with(&format!("[{ERR_RATE_LIMITED}]"))
        );
        assert!(
            format_release_api_status_error(reqwest::StatusCode::TOO_MANY_REQUESTS)
                .starts_with(&format!("[{ERR_RATE_LIMITED}]"))
        );
        assert!(
            format_manifest_status_error(reqwest::StatusCode::FORBIDDEN)
                .starts_with(&format!("[{ERR_RATE_LIMITED}]"))
        );
        assert!(
            format_updater_check_error(&tauri_plugin_updater::Error::Network(
                "403 API rate limit exceeded".into()
            ))
            .starts_with(&format!("[{ERR_RATE_LIMITED}]"))
        );

        // 3. UPDATER_DOWNLOAD_FAILED
        assert!(
            format_updater_download_error(&tauri_plugin_updater::Error::Network(
                "connection reset".into()
            ))
            .starts_with(&format!("[{ERR_DOWNLOAD_FAILED}]"))
        );
        // Typed classification must not misclassify non-signature I/O errors by substring
        assert!(
            format_updater_download_error(&tauri_plugin_updater::Error::Io(std::io::Error::other(
                "temporary signature cache io error"
            )))
            .starts_with(&format!("[{ERR_DOWNLOAD_FAILED}]"))
        );
        assert!(
            format_manifest_status_error(reqwest::StatusCode::BAD_REQUEST)
                .starts_with(&format!("[{ERR_DOWNLOAD_FAILED}]"))
        );

        // 4. UPDATER_SIGNATURE_INVALID
        for err in [
            tauri_plugin_updater::Error::MissingSignedVersion,
            tauri_plugin_updater::Error::SignedVersionMismatch {
                signed: "0.2.0".into(),
                announced: "0.2.1".into(),
            },
            tauri_plugin_updater::Error::SignatureUtf8("corrupted-base64".into()),
        ] {
            assert!(
                format_updater_check_error(&err).starts_with(&format!("[{ERR_SIGNATURE_INVALID}]")),
                "check error must map to {ERR_SIGNATURE_INVALID}: {err}"
            );
            assert!(
                format_updater_download_error(&err)
                    .starts_with(&format!("[{ERR_SIGNATURE_INVALID}]")),
                "download error must map to {ERR_SIGNATURE_INVALID}: {err}"
            );
        }

        // 5. UPDATER_INVALID_URL
        assert!(
            validate_external_url("http://github.com/lumeyore/zevan")
                .unwrap_err()
                .starts_with(&format!("[{ERR_INVALID_URL}]"))
        );
        assert!(
            format_updater_check_error(&tauri_plugin_updater::Error::InsecureTransportProtocol)
                .starts_with(&format!("[{ERR_INVALID_URL}]"))
        );
        assert!(
            format_updater_check_error(&tauri_plugin_updater::Error::EmptyEndpoints)
                .starts_with(&format!("[{ERR_INVALID_URL}]"))
        );

        // 6. UPDATER_INSTALL_LAUNCH_FAILED
        assert!(
            updater_error(ERR_INSTALL_LAUNCH_FAILED, "spawn failed")
                .starts_with("[UPDATER_INSTALL_LAUNCH_FAILED]")
        );

        // 7. UPDATER_PACKAGE_VERIFY_FAILED
        assert!(
            format_release_api_status_error(reqwest::StatusCode::NOT_FOUND)
                .starts_with(&format!("[{ERR_PACKAGE_VERIFY_FAILED}]"))
        );

        // 8. UPDATER_UNSUPPORTED_PLATFORM
        if !supports_in_app_auto_install(std::env::consts::OS, bundle_type().as_ref()) {
            assert!(
                ensure_in_app_auto_install_supported()
                    .unwrap_err()
                    .starts_with(&format!("[{ERR_UNSUPPORTED_PLATFORM}]"))
            );
        } else {
            assert!(
                updater_error(ERR_UNSUPPORTED_PLATFORM, "unsupported")
                    .starts_with("[UPDATER_UNSUPPORTED_PLATFORM]")
            );
        }
    }

    /// Verifies the in-app auto-update support matrix across all three platforms.
    #[test]
    fn supports_in_app_auto_install_restricts_to_supported_bundles() {
        let cases = [
            ("macos", Some(BundleType::App), true),
            ("macos", None, false),
            ("windows", Some(BundleType::Nsis), true),
            ("windows", Some(BundleType::Msi), false),
            ("windows", None, false),
            ("linux", Some(BundleType::AppImage), true),
            ("linux", Some(BundleType::Deb), false),
            ("linux", Some(BundleType::Rpm), false),
            ("linux", None, false),
            ("freebsd", Some(BundleType::AppImage), false),
        ];
        for (os, bundle, expected) in cases {
            assert_eq!(
                supports_in_app_auto_install(os, bundle.as_ref()),
                expected,
                "unexpected result for ({os}, {bundle:?})"
            );
        }
    }
}
