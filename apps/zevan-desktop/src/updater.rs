//! 桌面端更新检查与外链白名单模块

use std::{
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter,
    utils::{config::BundleType, platform::bundle_type},
};
use tauri_plugin_updater::UpdaterExt;

use crate::DesktopState;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub(crate) const REPO_URL_PREFIX: &str = "https://github.com/lumeyore/zevan";
pub(crate) const UPDATER_LATEST_JSON_URL: &str =
    "https://github.com/lumeyore/zevan/releases/latest/download/latest.json";
pub(crate) const GITHUB_LATEST_RELEASE_API_URL: &str =
    "https://api.github.com/repos/lumeyore/zevan/releases/latest";
pub(crate) const UPDATE_PROGRESS_EVENT: &str = "zevan://update-download-progress";
const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(15);

/// 待下载或已就绪更新缓存
pub(crate) struct PendingUpdate {
    // 发现的远端更新句柄
    pub update: tauri_plugin_updater::Update,
    // 已下载并验签的包体
    pub downloaded_bytes: Option<Vec<u8>>,
}

/// 检查更新返回结构
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateCheckResult {
    // 当前应用版本号
    pub current_version: String,
    // 远端最新版本号
    pub latest_version: String,
    // 是否存在可升级版本
    pub has_update: bool,
    // 更新摘要内容
    pub notes: Option<String>,
    // 远端发布日期
    pub pub_date: Option<String>,
    // 更新包预估字节数
    pub download_size: Option<u64>,
    // 是否支持应用内安装
    pub can_auto_install: bool,
    // 对应发行页链接
    pub release_url: String,
}

/// 更新包下载进度事件载荷
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateDownloadProgress {
    // 已下载字节数
    pub downloaded: u64,
    // 总字节数
    pub total: Option<u64>,
    // 下载百分比进度
    pub percent: Option<f64>,
}

#[derive(Debug, Deserialize)]
struct FallbackLatestManifest {
    // 远端版本号
    version: String,
    // 更新说明
    notes: Option<String>,
    // 发布日期
    pub_date: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GithubLatestRelease {
    // 发行标签名
    tag_name: String,
    // 发行说明正文
    body: Option<String>,
    // 发布时间
    published_at: Option<String>,
    // 发行页地址
    html_url: Option<String>,
}

/// 读取编译期注入更新公钥
pub(crate) fn compile_time_updater_pubkey() -> Option<&'static str> {
    option_env!("ZEVAN_UPDATER_PUBKEY")
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// 解析当前生效的更新公钥
pub(crate) fn resolve_effective_pubkey(config_pubkey: Option<&str>) -> Option<String> {
    if let Some(key) = compile_time_updater_pubkey() {
        return Some(key.to_string());
    }
    config_pubkey
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

/// 读取配置中的更新公钥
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

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedSemver {
    // 主版本号
    major: u64,
    // 次版本号
    minor: u64,
    // 修订版本号
    patch: u64,
    // 预发布标识列表
    pre: Vec<String>,
}

/// 解析语义化版本号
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

/// 比较预发布标识优先级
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

/// 判断候选版本是否高于当前版本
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

/// 校验外链是否命中仓库白名单
pub(crate) fn validate_external_url(raw: &str) -> Result<url::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("外链地址不能为空".into());
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '"')
    {
        return Err("外链地址包含非法字符".into());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "外链地址格式无效".to_string())?;
    if parsed.scheme() != "https" {
        return Err("仅允许打开 HTTPS 协议链接".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("外链地址不允许包含凭据信息".into());
    }
    if parsed.host_str() != Some("github.com") {
        return Err("外链域名不在允许白名单内".into());
    }
    if parsed.port().is_some() {
        return Err("外链不允许指定非标准端口".into());
    }
    let path = parsed.path();
    let allowed = path == "/lumeyore/zevan" || path.starts_with("/lumeyore/zevan/");
    if !allowed {
        return Err("仅允许访问 Zevan 官方仓库页面".into());
    }
    Ok(parsed)
}

/// 调用系统浏览器打开白名单链接
pub(crate) fn open_whitelisted_url(raw: &str) -> Result<(), String> {
    let parsed = validate_external_url(raw)?;
    let target = parsed.as_str();

    #[cfg(windows)]
    {
        let mut cmd = Command::new("rundll32.exe");
        cmd.creation_flags(CREATE_NO_WINDOW)
            .args(["url.dll,FileProtocolHandler", target]);
        cmd.spawn()
            .map_err(|e| format!("拉起系统默认浏览器失败: {e}"))?;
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
            .map_err(|e| format!("拉起系统默认浏览器失败: {e}"))?;
        let _ = std::thread::Builder::new()
            .name("zevan-open-url-reaper".into())
            .spawn(move || {
                let _ = child.wait();
            });
        Ok(())
    }
}

/// 判定指定系统与打包形态是否支持应用内自动更新
fn supports_in_app_auto_install(os: &str, bundle: Option<&BundleType>) -> bool {
    matches!(
        (os, bundle),
        ("macos", Some(BundleType::App))
            | ("windows", Some(BundleType::Nsis))
            | ("linux", Some(BundleType::AppImage))
    )
}

/// 校验当前运行态是否允许执行应用内自动更新
fn ensure_in_app_auto_install_supported() -> Result<(), String> {
    if supports_in_app_auto_install(std::env::consts::OS, bundle_type().as_ref()) {
        Ok(())
    } else {
        Err("当前安装包格式不支持应用内自动更新，请前往 GitHub Releases 手动下载更新".into())
    }
}

/// 按系统与架构映射更新清单平台键
fn updater_platform_key_for(os: &str, arch: &str) -> Option<&'static str> {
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

/// 返回当前运行环境对应的更新平台键
fn current_updater_platform_key() -> &'static str {
    updater_platform_key_for(std::env::consts::OS, std::env::consts::ARCH).unwrap_or("unknown")
}

/// 按平台键提取更新包预估字节数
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

/// 构造发行页地址
fn build_release_url(latest_version: &str, has_update: bool) -> String {
    if has_update {
        let clean = latest_version.trim().trim_start_matches(['v', 'V']);
        format!("{REPO_URL_PREFIX}/releases/tag/v{clean}")
    } else {
        format!("{REPO_URL_PREFIX}/releases/latest")
    }
}

/// 判断更新器错误是否可降级检查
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

/// 归一化并校验远端语义化版本号
fn parse_remote_semver(raw: &str, source_label: &str) -> Result<String, String> {
    let latest = raw.trim().trim_start_matches(['v', 'V']).to_string();
    if parse_semver(&latest).is_none() {
        return Err(format!(
            "{source_label}中的版本号格式无效，无法完成更新校验"
        ));
    }
    Ok(latest)
}

/// 匹配远端清单缺失错误文本
fn is_missing_manifest_error_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("valid release json")
        || lower.contains("release not found")
        || lower.contains("updater manifest")
        || lower.contains("404")
}

/// 格式化网络请求失败提示
fn format_network_error(prefix: &str, err: &reqwest::Error) -> String {
    if err.is_timeout() {
        return format!("{prefix}：连接超时，请检查网络或代理设置后重试");
    }
    if err.is_connect() {
        return format!("{prefix}：无法连接到 GitHub，请检查网络连接或代理配置");
    }
    if let Some(status) = err.status() {
        return match status {
            reqwest::StatusCode::NOT_FOUND => {
                "暂未找到公开发行版本，仓库可能尚未公开或未发布 Release".into()
            }
            reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::TOO_MANY_REQUESTS => {
                format!("{prefix}：GitHub 接口请求频率受限，请稍后再试或前往发行页查看")
            }
            s if s.is_server_error() => {
                format!(
                    "{prefix}：远端服务暂时不可用（HTTP {}），请稍后再试",
                    s.as_u16()
                )
            }
            s => format!(
                "{prefix}：远端返回异常状态（HTTP {}），请稍后重试",
                s.as_u16()
            ),
        };
    }
    format!("{prefix}：网络请求异常，请检查网络连接后重试")
}

/// 格式化更新清单状态码提示
fn format_manifest_status_error(status: reqwest::StatusCode) -> String {
    match status {
        reqwest::StatusCode::NOT_FOUND => {
            "暂未找到公开发行版本，仓库可能尚未公开或未发布 Release".into()
        }
        reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::TOO_MANY_REQUESTS => {
            "访问更新清单受限或触发频率限制，请稍后再试或前往发行页查看".into()
        }
        s if s.is_server_error() => {
            format!("更新服务暂时不可用（HTTP {}），请稍后再试", s.as_u16())
        }
        s => format!("获取更新清单失败（HTTP {}），请稍后重试", s.as_u16()),
    }
}

/// 格式化发行版接口状态码提示
fn format_release_api_status_error(status: reqwest::StatusCode) -> String {
    match status {
        reqwest::StatusCode::NOT_FOUND => {
            "暂未找到公开发行版本，仓库可能尚未公开或未发布 Release".into()
        }
        reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::TOO_MANY_REQUESTS => {
            "GitHub 接口请求频率受限，请稍后再试或前往发行页查看".into()
        }
        s if s.is_server_error() => {
            format!("GitHub 服务暂时不可用（HTTP {}），请稍后再试", s.as_u16())
        }
        s => format!("获取发行版信息失败（HTTP {}），请稍后重试", s.as_u16()),
    }
}

/// 格式化更新器检查失败提示
fn format_updater_check_error(err: &tauri_plugin_updater::Error) -> String {
    match err {
        tauri_plugin_updater::Error::Reqwest(req_err) => {
            format_network_error("检查更新失败", req_err)
        }
        tauri_plugin_updater::Error::Network(msg) => {
            let lower = msg.to_ascii_lowercase();
            if lower.contains("403") || lower.contains("429") || lower.contains("rate limit") {
                "GitHub 接口请求频率受限，请稍后再试或前往发行页查看".into()
            } else {
                "检查更新失败：网络请求异常，请检查网络连接后重试".into()
            }
        }
        tauri_plugin_updater::Error::EmptyEndpoints => "更新配置缺少远端地址".into(),
        tauri_plugin_updater::Error::InsecureTransportProtocol => {
            "更新源地址必须使用 HTTPS 协议".into()
        }
        tauri_plugin_updater::Error::SignedVersionMismatch { .. } => {
            "更新包签名版本与清单不一致，已中止检查".into()
        }
        tauri_plugin_updater::Error::MissingSignedVersion => {
            "更新包签名缺少版本声明，无法校验".into()
        }
        _ => "检查更新失败，请检查网络连接或前往发行页查看".into(),
    }
}

/// 执行无公钥降级更新检查
async fn check_update_fallback(current_version: &str) -> Result<UpdateCheckResult, String> {
    let client = reqwest::Client::builder()
        .timeout(UPDATE_CHECK_TIMEOUT)
        .user_agent(format!("Zevan/{current_version}"))
        .build()
        .map_err(|_| "初始化网络客户端失败，请稍后重试".to_string())?;

    let resp = client
        .get(UPDATER_LATEST_JSON_URL)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| format_network_error("请求更新清单失败", &e))?;

    if resp.status().is_success() {
        let raw_json: serde_json::Value = resp
            .json()
            .await
            .map_err(|_| "解析更新清单失败，远端返回内容格式无效".to_string())?;
        let manifest: FallbackLatestManifest = serde_json::from_value(raw_json.clone())
            .map_err(|_| "解析更新清单失败，远端返回内容格式无效".to_string())?;
        let latest = parse_remote_semver(&manifest.version, "更新清单")?;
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
            .map_err(|e| format_network_error("请求发行版信息失败", &e))?;

        if !api_resp.status().is_success() {
            return Err(format_release_api_status_error(api_resp.status()));
        }

        let rel: GithubLatestRelease = api_resp
            .json()
            .await
            .map_err(|_| "解析发行版信息失败，远端返回内容格式无效".to_string())?;
        let latest = parse_remote_semver(&rel.tag_name, "发行版信息")?;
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

/// 检查桌面端应用更新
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
        .map_err(|e| format!("初始化更新器失败: {e}"))?;

    let checked = match updater.check().await {
        Ok(found) => found,
        Err(err) if should_fallback_on_updater_error(&err) => {
            tracing::info!("更新器未获取到有效清单，降级查询发行版接口: {err}");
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

/// 流式下载并验签待安装更新包
pub(crate) async fn download_app_update_impl(
    app: &AppHandle,
    state: &Arc<DesktopState>,
) -> Result<u64, String> {
    ensure_in_app_auto_install_supported()?;
    let update = {
        let guard = state.pending_update.lock().await;
        let Some(pending) = guard.as_ref() else {
            return Err("当前没有待下载的更新，请先检查更新".into());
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
        .map_err(|e| format!("下载或校验更新包失败: {e}"))?;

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

/// 优雅停机后安装已下载更新包
pub(crate) async fn install_downloaded_update_impl(
    app: &AppHandle,
    state: &Arc<DesktopState>,
) -> Result<(), String> {
    ensure_in_app_auto_install_supported()?;
    let (update, bytes) = {
        let mut guard = state.pending_update.lock().await;
        let Some(mut pending) = guard.take() else {
            return Err("当前没有已下载的更新包，请先检查并下载".into());
        };
        let Some(bytes) = pending.downloaded_bytes.take() else {
            *guard = Some(pending);
            return Err("更新包尚未下载完成，请先下载".into());
        };
        (pending.update, bytes)
    };

    if let Err(err) = update.verify(&bytes) {
        *state.pending_update.lock().await = Some(PendingUpdate {
            update,
            downloaded_bytes: None,
        });
        return Err(format!("更新包签名校验失败: {err}"));
    }

    if !crate::shutdown_gateway_for_exit(app, state).await {
        *state.pending_update.lock().await = Some(PendingUpdate {
            update,
            downloaded_bytes: Some(bytes),
        });
        return Err("应用正在退出或安装中，请勿重复操作".into());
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
            Ok(()) => Err(format!("启动更新安装程序失败: {err}")),
            Err(recover_err) => {
                tracing::error!("更新安装失败后恢复网关异常: {recover_err}");
                Err(format!(
                    "启动更新安装程序失败: {err}；恢复网关失败，请重启应用: {recover_err}"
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

    /// 校验外链白名单拦截与合法路径放行
    #[test]
    fn validate_external_url_enforces_strict_repo_whitelist() {
        assert!(validate_external_url("https://github.com/lumeyore/zevan").is_ok());
        assert!(validate_external_url("https://github.com/lumeyore/zevan/releases").is_ok());
        assert!(
            validate_external_url("https://github.com/lumeyore/zevan/releases/tag/v0.2.0").is_ok()
        );
        assert!(validate_external_url("https://github.com/lumeyore/zevan/issues/new").is_ok());

        // 拦截非 HTTPS 与伪造协议注入
        assert!(validate_external_url("http://github.com/lumeyore/zevan").is_err());
        assert!(validate_external_url("file:///C:/Windows/System32/calc.exe").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());

        // 拦截域名混淆、其他仓库与路径穿越
        assert!(validate_external_url("https://github.com.evil.example/lumeyore/zevan").is_err());
        assert!(validate_external_url("https://github.com/lumeyore/zevan-evil").is_err());
        assert!(validate_external_url("https://github.com/lumeyore/other").is_err());
        assert!(validate_external_url("https://github.com/lumeyore/zevan/../other").is_err());
        assert!(validate_external_url("https://user@github.com/lumeyore/zevan").is_err());
        assert!(validate_external_url("https://github.com:8443/lumeyore/zevan").is_err());

        // 拦截空白、引号与控制字符
        assert!(validate_external_url("").is_err());
        assert!(validate_external_url("https://github.com/lumeyore/zevan\" & calc").is_err());
        assert!(validate_external_url("https://github.com/lumeyore/zevan\ncalc").is_err());
    }

    /// 校验语义化版本号比较规则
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

    /// 校验更新公钥解析优先级与空值回退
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

    /// 校验双平台清单按架构提取包体积与兼容回退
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

    /// 校验更新器插件可正常反序列化带体积的双平台清单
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

    /// 校验当前系统与目标架构的平台键映射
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

    /// 校验更新器远端清单缺失错误触发降级判定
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

        // 校验本地配置、IO、签名及普通网络错误不误判为清单缺失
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
            &tauri_plugin_updater::Error::Io(std::io::Error::other("404 fake io error"))
        ));
        assert!(!should_fallback_on_updater_error(
            &tauri_plugin_updater::Error::Network("connection reset by peer".into())
        ));
    }

    /// 校验降级路径拒绝非法 Semver 版本串
    #[test]
    fn parse_remote_semver_rejects_non_semver_strings() {
        assert_eq!(
            parse_remote_semver(" v0.3.0-rc.1 ", "更新清单").unwrap(),
            "0.3.0-rc.1"
        );
        for bad in ["", "   ", "latest", "not-a-version", "0.3", "v0.3.0-"] {
            let err = parse_remote_semver(bad, "发行版信息").unwrap_err();
            assert!(
                err.contains("版本号格式无效"),
                "unexpected err for `{bad}`: {err}"
            );
        }
    }

    /// 校验更新状态码与错误中文提示映射
    #[test]
    fn status_and_updater_errors_map_to_chinese_messages() {
        assert_eq!(
            format_release_api_status_error(reqwest::StatusCode::NOT_FOUND),
            "暂未找到公开发行版本，仓库可能尚未公开或未发布 Release"
        );
        assert!(
            format_release_api_status_error(reqwest::StatusCode::FORBIDDEN).contains("频率受限")
        );
        assert!(
            format_release_api_status_error(reqwest::StatusCode::TOO_MANY_REQUESTS)
                .contains("频率受限")
        );
        assert!(
            format_release_api_status_error(reqwest::StatusCode::BAD_GATEWAY).contains("HTTP 502")
        );

        assert!(format_manifest_status_error(reqwest::StatusCode::FORBIDDEN).contains("频率限制"));
        assert!(
            format_manifest_status_error(reqwest::StatusCode::SERVICE_UNAVAILABLE)
                .contains("HTTP 503")
        );

        assert!(
            format_updater_check_error(&tauri_plugin_updater::Error::Network(
                "403 API rate limit exceeded".into()
            ))
            .contains("频率受限")
        );
        assert!(
            format_updater_check_error(&tauri_plugin_updater::Error::Network(
                "dns lookup failed".into()
            ))
            .contains("网络请求异常")
        );
        assert!(
            format_updater_check_error(&tauri_plugin_updater::Error::InsecureTransportProtocol)
                .contains("HTTPS")
        );
    }

    /// 校验三平台应用内自动更新支持矩阵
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
