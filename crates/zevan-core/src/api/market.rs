//! Admin-only market reads. No cookies, credentials, proxy, or automatic redirects.
use super::{GatewayState, ZevanError, ZevanResult, skills};
use axum::{
    Json, Router,
    extract::State,
    response::IntoResponse,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{net::IpAddr, sync::Arc, time::Duration};
use url::Url;

mod archive;
mod logos;
mod preview;
mod preview_cache;
mod preview_github;
#[cfg(test)]
mod preview_tests;
mod preview_zip;
pub(super) use logos::installed_logo;
pub(crate) use preview_cache::MarketMemoryPreviewCache;

/// Builds admin market catalog, logo, inspect, zero-disk preview, and staging routes
pub(super) fn market_routes() -> Router<Arc<GatewayState>> {
    Router::new()
        .route("/market/catalog", post(catalog))
        .route("/market/logo", post(logo))
        .route("/market/inspect", post(inspect))
        .route("/market/skills/preview", post(preview::preview_skill))
        .route(
            "/market/skills/preview/{id}/read",
            get(preview::read_preview_file),
        )
        .route("/skills/import/stage", post(stage_skill_import))
}
const MIB: usize = 1024 * 1024;
static READS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
fn invalid<T>(_: T) -> ZevanError {
    ZevanError::Validation("Invalid or unavailable market resource".into())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    url: String,
    name: Option<String>,
    #[serde(rename = "logoPng")]
    logo_png: Option<String>,
    digest: Option<String>,
    format: Option<String>,
    #[serde(default, alias = "previewId")]
    preview_id: Option<String>,
    search: Option<String>,
    category: Option<String>,
    page: Option<u8>,
    #[serde(alias = "pageSize")]
    page_size: Option<u8>,
}

/// Request payload for `POST /api/v1/skills/import/stage` with optional `preview_id` reuse
#[derive(Deserialize)]
pub(super) struct StageSkillImportRequest {
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default, rename = "logoPng", alias = "logo_png")]
    logo_png: Option<String>,
    #[serde(default)]
    digest: Option<String>,
    #[serde(default)]
    format: Option<String>,
    #[serde(default, alias = "previewId")]
    preview_id: Option<String>,
}

pub(crate) fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => !matches!(
            a.octets(),
            [0 | 10 | 127 | 224..=255, ..]
                | [100, 64..=127, ..]
                | [169, 254, ..]
                | [172, 16..=31, ..]
                | [192, 0 | 168, ..]
                | [192, 88, 99, _]
                | [198, 18 | 19, ..]
                | [198, 51, 100, _]
                | [203, 0, 113, _]
        ),
        IpAddr::V6(a) => {
            matches!(a.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    a.segments(),
                    [0x2001, 0..=0x1ff | 0xdb8, ..] | [0x2002 | 0x3fff, ..]
                )
        }
    }
}

fn host(url: &Url) -> ZevanResult<&str> {
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > 4096
        || url.fragment().is_some()
    {
        return Err(invalid(()));
    }
    url.domain()
        .filter(|s| {
            s.contains('.')
                && !s.ends_with('.')
                && !s.ends_with(".local")
                && !s.ends_with(".localhost")
        })
        .ok_or_else(|| invalid(()))
}

async fn read(r: &Request, max: usize, query: bool) -> ZevanResult<Vec<u8>> {
    tokio::time::timeout(Duration::from_secs(35), fetch(r, max, query))
        .await
        .map_err(invalid)?
}
#[derive(Debug, PartialEq, Eq, Serialize)]
struct ModelScopeFilter {
    category: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
struct ModelScopeQuery {
    search: String,
    page_number: u8,
    page_size: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    filter: Option<ModelScopeFilter>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
struct ModelScopeDolphinCriterion {
    #[serde(rename = "Category")]
    category: &'static str,
    #[serde(rename = "Predicate")]
    predicate: &'static str,
    #[serde(rename = "StringValues")]
    string_values: Vec<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
struct ModelScopeDolphinQuery {
    #[serde(rename = "PageNumber")]
    page_number: u8,
    #[serde(rename = "PageSize")]
    page_size: u8,
    #[serde(rename = "Query")]
    query: String,
    #[serde(rename = "Sort")]
    sort: &'static str,
    #[serde(rename = "Criterion")]
    criterion: Vec<ModelScopeDolphinCriterion>,
}

/// Trims surrounding whitespace and caps an optional query field to `max_chars` Unicode scalar values.
fn trimmed_chars(raw: Option<&str>, max_chars: usize) -> String {
    raw.unwrap_or("").trim().chars().take(max_chars).collect()
}

/// Builds a bounded ModelScope web skills query supporting server-side L1 category filtering.
fn modelscope_dolphin_query(r: &Request) -> ModelScopeDolphinQuery {
    let size = r.page_size.unwrap_or(24).clamp(1, 48);
    let page = r.page.unwrap_or(1).clamp(1, 100);
    let category = trimmed_chars(r.category.as_deref(), 80);
    let criterion = if category.is_empty() {
        Vec::new()
    } else {
        vec![ModelScopeDolphinCriterion {
            category: "L1",
            predicate: "contains",
            string_values: vec![category],
        }]
    };
    ModelScopeDolphinQuery {
        page_number: page,
        page_size: size,
        query: trimmed_chars(r.search.as_deref(), 180),
        sort: "Default",
        criterion,
    }
}

/// Builds a bounded ModelScope query satisfying page_number * page_size <= 100.
fn modelscope_query(r: &Request) -> ModelScopeQuery {
    let size = r.page_size.unwrap_or(24).clamp(1, 100);
    let max_page = u8::try_from((100 / u32::from(size)).max(1)).unwrap_or(1);
    let category = trimmed_chars(r.category.as_deref(), 80);
    ModelScopeQuery {
        search: trimmed_chars(r.search.as_deref(), 180),
        page_number: r.page.unwrap_or(1).clamp(1, max_page),
        page_size: size,
        filter: if category.is_empty() {
            None
        } else {
            Some(ModelScopeFilter { category })
        },
    }
}

#[derive(Debug, PartialEq, Eq)]
enum MarketRequestKind {
    Get,
    PutModelScope(ModelScopeQuery),
    PutDolphin(ModelScopeDolphinQuery),
}

/// Selects the HTTP method and request payload kind for a validated market endpoint.
fn resolve_market_request_kind(
    url: &Url,
    domain: &str,
    r: &Request,
    query: bool,
) -> MarketRequestKind {
    if !query || url.query().is_some() {
        return MarketRequestKind::Get;
    }
    match (domain, url.path()) {
        ("modelscope.cn", "/openapi/v1/mcp/servers") => {
            MarketRequestKind::PutModelScope(modelscope_query(r))
        }
        ("www.modelscope.cn", "/api/v1/dolphin/skills") => {
            MarketRequestKind::PutDolphin(modelscope_dolphin_query(r))
        }
        _ => MarketRequestKind::Get,
    }
}

/// Checks whether a parsed catalog JSON payload matches an allowed market response shape
fn is_allowed_catalog_payload(data: &Value) -> bool {
    let root = data
        .get("data")
        .or_else(|| data.get("Data"))
        .unwrap_or(data);
    [
        "servers",
        "skills",
        "SkillList",
        "mcp_server_list",
        "server_config",
        "items",
        "results",
    ]
    .iter()
    .any(|k| root.get(k).is_some_and(Value::is_array))
        || root.get("server_config").is_some_and(Value::is_null)
}

async fn fetch(r: &Request, max: usize, query: bool) -> ZevanResult<Vec<u8>> {
    let _guard = READS.acquire().await.map_err(invalid)?;
    let mut url = Url::parse(&r.url).map_err(invalid)?;
    for _ in 0..5 {
        let domain = host(&url)?;
        let client = crate::sse_client::market_http_client().map_err(invalid)?;
        let req = match resolve_market_request_kind(&url, domain, r, query) {
            MarketRequestKind::PutModelScope(body) => client.put(url.clone()).json(&body),
            MarketRequestKind::PutDolphin(body) => client.put(url.clone()).json(&body),
            MarketRequestKind::Get => client.get(url.clone()),
        };
        let resp = req.send().await.map_err(invalid)?;
        if resp.status().is_redirection() {
            let target = resp
                .headers()
                .get("location")
                .ok_or_else(|| invalid(()))?
                .to_str()
                .map_err(invalid)?;
            url = url.join(target).map_err(invalid)?;
            continue;
        }
        if !resp.status().is_success() {
            return Err(invalid(()));
        }
        return crate::sse_client::read_response_bytes_bounded(resp, max, "market response")
            .await
            .map_err(invalid);
    }
    Err(invalid(()))
}

pub(super) async fn catalog(Json(r): Json<Request>) -> ZevanResult<Json<Value>> {
    let bytes = read(&r, 4 * MIB, true).await?;
    let data: Value = serde_json::from_slice(&bytes).map_err(invalid)?;
    if !is_allowed_catalog_payload(&data) {
        return Err(invalid(()));
    }
    Ok(Json(data))
}

pub(super) async fn logo(Json(r): Json<Request>) -> ZevanResult<Json<String>> {
    let bytes = read(&r, 512 * 1024, false).await?;
    let kind = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "png"
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        "jpeg"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "webp"
    } else if bytes.starts_with(b"GIF8") {
        "gif"
    } else {
        return Err(invalid(()));
    };
    Ok(Json(format!(
        "data:image/{kind};base64,{}",
        STANDARD.encode(bytes)
    )))
}

fn sanitize_market_archive_stem(name: Option<&str>) -> String {
    let stem: String = name
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(64)
        .collect();
    if stem.is_empty() {
        "market".to_string()
    } else {
        stem
    }
}

fn verify_expected_digest(expected: Option<&str>, actual_sha256_hex: &str) -> ZevanResult<()> {
    if let Some(digest) = expected {
        let value = format!("sha256:{actual_sha256_hex}");
        if !digest.eq_ignore_ascii_case(&value) {
            return Err(invalid(()));
        }
    }
    Ok(())
}

async fn stage_zip_bytes_into_import(
    state: Arc<GatewayState>,
    name: Option<&str>,
    logo_png: Option<String>,
    content: Arc<Vec<u8>>,
) -> ZevanResult<Json<super::dto::SkillImportInspectionDto>> {
    let stem = sanitize_market_archive_stem(name);
    let _guard = state.read_skill_storage().await;
    let ctx = skills::build_skill_ctx(&state);
    let staging = Arc::clone(&state.skill_staging);
    let archive_name = format!("{stem}.zip");
    let entry = skills::run_blocking(move || {
        let logo = logo_png.as_deref().and_then(logos::sanitized_png);
        crate::skills::workbench::inspect_skill_archive_bytes(
            &staging,
            &ctx.staging_dir,
            &archive_name,
            &content,
            logo,
        )
    })
    .await?;
    Ok(Json(skills::map_staged_entry(entry)))
}

pub(super) async fn inspect(
    State(state): State<Arc<GatewayState>>,
    Json(r): Json<Request>,
) -> ZevanResult<impl IntoResponse> {
    if let Some(preview_id) = r
        .preview_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Some((zip_bytes, raw_sha256)) = state
            .market_preview_cache
            .get_memory_zip(preview_id, Some(&r.url))
    {
        verify_expected_digest(r.digest.as_deref(), &raw_sha256)?;
        return stage_zip_bytes_into_import(state, r.name.as_deref(), r.logo_png, zip_bytes).await;
    }
    let bytes = read(&r, 16 * MIB, false).await?;
    inspect_download(state, r, bytes).await
}

/// Stages a market skill import, reusing in-memory preview ZIP bytes when `preview_id` hits
pub(super) async fn stage_skill_import(
    State(state): State<Arc<GatewayState>>,
    Json(payload): Json<StageSkillImportRequest>,
) -> ZevanResult<impl IntoResponse> {
    let raw_url = payload
        .url
        .as_deref()
        .or(payload.source.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if let Some(preview_id) = payload
        .preview_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Some((zip_bytes, raw_sha256)) = state
            .market_preview_cache
            .get_memory_zip(preview_id, raw_url.as_deref())
    {
        verify_expected_digest(payload.digest.as_deref(), &raw_sha256)?;
        return stage_zip_bytes_into_import(
            state,
            payload.name.as_deref(),
            payload.logo_png,
            zip_bytes,
        )
        .await;
    }

    let url = raw_url.ok_or_else(|| {
        ZevanError::Validation("provide `url` or an active `preview_id` to stage import".into())
    })?;
    let target = preview::classify_preview_target(&url, None, payload.format.as_deref(), true)?;
    match target {
        preview::PreviewSourceTarget::GithubRepo { .. }
        | preview::PreviewSourceTarget::NonGithubGit { .. } => {
            let staging_dir = {
                let _guard = state.read_skill_storage().await;
                skills::build_skill_ctx(&state).staging_dir
            };
            let entry = crate::skills::git_source::inspect_git_skills(
                &state.skill_staging,
                &staging_dir,
                &url,
            )
            .await?;
            Ok(Json(skills::map_staged_entry(entry)))
        }
        preview::PreviewSourceTarget::MemoryZip { url, format } => {
            let req = Request {
                url,
                name: payload.name,
                logo_png: payload.logo_png,
                digest: payload.digest,
                format,
                preview_id: None,
                search: None,
                category: None,
                page: None,
                page_size: None,
            };
            let bytes = read(&req, 16 * MIB, false).await?;
            inspect_download(state, req, bytes).await
        }
    }
}

async fn inspect_download(
    state: Arc<GatewayState>,
    r: Request,
    bytes: Vec<u8>,
) -> ZevanResult<Json<super::dto::SkillImportInspectionDto>> {
    let name = r.name.clone();
    let logo_png = r.logo_png.clone();
    let content = tokio::task::spawn_blocking(move || {
        if let Some(digest) = r.digest {
            use std::fmt::Write;
            let mut value = String::from("sha256:");
            for byte in Sha256::digest(&bytes) {
                write!(value, "{byte:02x}").map_err(invalid)?;
            }
            if !digest.eq_ignore_ascii_case(&value) {
                return Err(invalid(()));
            }
        }
        archive::as_zip(bytes, r.format.as_deref())
    })
    .await
    .map_err(invalid)??;
    stage_zip_bytes_into_import(state, name.as_deref(), logo_png, Arc::new(content)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn market_routes_reject_local_addresses_before_io()
    -> Result<(), Box<dyn std::error::Error>> {
        use axum::{
            body::Body,
            http::{Request as HttpRequest, StatusCode},
        };
        use tower::ServiceExt;
        let dir = tempfile::tempdir()?;
        let state =
            GatewayState::initialize(super::super::DataPaths::from_root(dir.path().to_path_buf()))?;
        let app = super::super::admin_api_routes().with_state(state);
        for route in ["/market/catalog", "/market/inspect", "/market/logo"] {
            let req = HttpRequest::post(route)
                .header("Content-Type", "application/json")
                .body(Body::from(r#"{"url":"https://127.0.0.1/private"}"#))?;
            assert_eq!(
                app.clone().oneshot(req).await?.status(),
                StatusCode::BAD_REQUEST
            );
        }
        Ok(())
    }
    #[test]
    fn reject_non_public() {
        for ip in [[192, 168, 0, 1], [172, 18, 0, 1]] {
            assert!(!public(IpAddr::from(ip)));
        }
        for ip in [
            "127.0.0.1",
            "169.254.169.254",
            "::ffff:127.0.0.1",
            "100.64.0.1",
            "::1",
            "fd00::1",
        ] {
            assert!(ip.parse().is_ok_and(|a| !public(a)));
        }
        for s in [
            "http://example.org",
            "https://localhost",
            "https://localhost.",
            "https://printer.local.",
            "https://example.com.",
            "https://user@example.com",
            "https://example.org:8443",
            "https://127.0.0.1",
        ] {
            assert!(Url::parse(s).is_ok_and(|url| host(&url).is_err()));
        }
    }

    #[test]
    fn modelscope_query_enforces_dynamic_page_budget_and_aliases() {
        let snake: Request = serde_json::from_str(
            r#"{"url":"https://modelscope.cn/openapi/v1/mcp/servers","page":6,"page_size":24}"#,
        )
        .unwrap();
        assert_eq!(
            modelscope_query(&snake),
            ModelScopeQuery {
                search: String::new(),
                page_number: 4,
                page_size: 24,
                filter: None,
            }
        );

        let camel: Request = serde_json::from_str(
            r#"{"url":"https://modelscope.cn/openapi/v1/mcp/servers","page":10,"pageSize":20}"#,
        )
        .unwrap();
        assert_eq!(
            modelscope_query(&camel),
            ModelScopeQuery {
                search: String::new(),
                page_number: 5,
                page_size: 20,
                filter: None,
            }
        );

        let with_cat: Request = serde_json::from_str(
            r#"{"url":"https://modelscope.cn/openapi/v1/mcp/servers","category":" browser-automation ","page":1,"page_size":24}"#,
        )
        .unwrap();
        let cat_query = modelscope_query(&with_cat);
        assert_eq!(
            cat_query.filter,
            Some(ModelScopeFilter {
                category: "browser-automation".into(),
            })
        );
        let serialized = serde_json::to_value(&cat_query).unwrap();
        assert_eq!(serialized["filter"]["category"], "browser-automation");
        assert!(
            serde_json::to_value(modelscope_query(&camel))
                .unwrap()
                .get("filter")
                .is_none()
        );

        for (page, page_size, expected_page, expected_size) in [
            (None, None, 1, 24),
            (Some(0), Some(0), 1, 1),
            (Some(255), Some(1), 100, 1),
            (Some(50), Some(200), 1, 100),
            (Some(3), Some(30), 3, 30),
            (Some(4), Some(30), 3, 30),
        ] {
            let req = Request {
                url: "https://modelscope.cn/openapi/v1/mcp/servers".into(),
                name: None,
                logo_png: None,
                digest: None,
                format: None,
                preview_id: None,
                search: None,
                category: None,
                page,
                page_size,
            };
            let q = modelscope_query(&req);
            assert_eq!(q.page_number, expected_page);
            assert_eq!(q.page_size, expected_size);
            assert!(u32::from(q.page_number) * u32::from(q.page_size) <= 100);
        }

        assert!(
            serde_json::from_str::<Request>(r#"{"url":"https://example.com","unknown":1}"#)
                .is_err()
        );
    }

    #[test]
    fn catalog_payload_whitelist_supports_new_markets_and_null_server_config() {
        for raw in [
            r#"{"servers":[]}"#,
            r#"{"skills":[]}"#,
            r#"{"Data":{"SkillList":[]}}"#,
            r#"{"data":{"mcp_server_list":[]}}"#,
            r#"{"data":{"server_config":[]}}"#,
            r#"{"data":{"server_config":null}}"#,
            r#"{"server_config":null}"#,
            r#"{"items":[]}"#,
            r#"{"data":{"items":[]}}"#,
            r#"{"results":[]}"#,
            r#"{"data":{"results":[]}}"#,
        ] {
            let val: Value = serde_json::from_str(raw).unwrap();
            assert!(is_allowed_catalog_payload(&val), "expected allow: {raw}");
        }

        for raw in [
            r#"{"data":{"server_config":{}}}"#,
            r#"{"data":{"server_config":"none"}}"#,
            r#"{"Data":{"SkillList":{}}}"#,
            r#"{"items":{}}"#,
            r#"{"results":null}"#,
            r#"{"other":[]}"#,
            r#"[]"#,
        ] {
            let val: Value = serde_json::from_str(raw).unwrap();
            assert!(!is_allowed_catalog_payload(&val), "expected reject: {raw}");
        }
    }

    #[test]
    fn modelscope_dolphin_query_builds_bounded_l1_criterion() {
        let req: Request = serde_json::from_str(
            r#"{"url":"https://www.modelscope.cn/api/v1/dolphin/skills","search":" react ","category":" frontend-development ","page":200,"page_size":99}"#,
        )
        .unwrap();
        let q = modelscope_dolphin_query(&req);
        assert_eq!(q.page_number, 100);
        assert_eq!(q.page_size, 48);
        assert_eq!(q.query, "react");
        assert_eq!(q.sort, "Default");
        assert_eq!(
            q.criterion,
            vec![ModelScopeDolphinCriterion {
                category: "L1",
                predicate: "contains",
                string_values: vec!["frontend-development".into()],
            }]
        );
        let json = serde_json::to_value(&q).unwrap();
        assert_eq!(json["PageNumber"], 100);
        assert_eq!(json["PageSize"], 48);
        assert_eq!(json["Criterion"][0]["Category"], "L1");
        assert_eq!(
            json["Criterion"][0]["StringValues"][0],
            "frontend-development"
        );

        let empty_cat: Request = serde_json::from_str(
            r#"{"url":"https://www.modelscope.cn/api/v1/dolphin/skills","page":0,"page_size":0}"#,
        )
        .unwrap();
        let q2 = modelscope_dolphin_query(&empty_cat);
        assert_eq!(q2.page_number, 1);
        assert_eq!(q2.page_size, 1);
        assert!(q2.criterion.is_empty());
    }

    #[test]
    fn market_request_dispatch_routes_endpoints_and_query_guards() {
        let mk_req = |url: &str| Request {
            url: url.into(),
            name: None,
            logo_png: None,
            digest: None,
            format: None,
            preview_id: None,
            search: Some(" agent ".into()),
            category: Some(" dev ".into()),
            page: Some(2),
            page_size: Some(20),
        };

        let mcp_url = Url::parse("https://modelscope.cn/openapi/v1/mcp/servers").unwrap();
        let mcp_domain = host(&mcp_url).unwrap();
        let mcp_req = mk_req(mcp_url.as_str());
        assert_eq!(
            resolve_market_request_kind(&mcp_url, mcp_domain, &mcp_req, true),
            MarketRequestKind::PutModelScope(modelscope_query(&mcp_req))
        );
        assert_eq!(
            resolve_market_request_kind(&mcp_url, mcp_domain, &mcp_req, false),
            MarketRequestKind::Get
        );

        let mcp_with_query =
            Url::parse("https://modelscope.cn/openapi/v1/mcp/servers?page=1").unwrap();
        assert_eq!(
            resolve_market_request_kind(
                &mcp_with_query,
                host(&mcp_with_query).unwrap(),
                &mcp_req,
                true
            ),
            MarketRequestKind::Get
        );

        let dolphin_url = Url::parse("https://www.modelscope.cn/api/v1/dolphin/skills").unwrap();
        let dolphin_domain = host(&dolphin_url).unwrap();
        let dolphin_req = mk_req(dolphin_url.as_str());
        assert_eq!(
            resolve_market_request_kind(&dolphin_url, dolphin_domain, &dolphin_req, true),
            MarketRequestKind::PutDolphin(modelscope_dolphin_query(&dolphin_req))
        );
        assert_eq!(
            resolve_market_request_kind(&dolphin_url, dolphin_domain, &dolphin_req, false),
            MarketRequestKind::Get
        );

        let dolphin_with_query =
            Url::parse("https://www.modelscope.cn/api/v1/dolphin/skills?tab=hot").unwrap();
        assert_eq!(
            resolve_market_request_kind(
                &dolphin_with_query,
                host(&dolphin_with_query).unwrap(),
                &dolphin_req,
                true
            ),
            MarketRequestKind::Get
        );

        for get_url in [
            "https://api.cocoloop.cn/api/v1/store/skills?tab=all",
            "https://api.skillhub.cn/api/skills?category=dev",
        ] {
            let parsed = Url::parse(get_url).unwrap();
            let domain = host(&parsed).unwrap();
            assert_eq!(
                resolve_market_request_kind(&parsed, domain, &mk_req(get_url), true),
                MarketRequestKind::Get
            );
        }
    }

    #[test]
    fn modelscope_queries_trim_and_cap_search_and_category_lengths() {
        let long_search = format!("  {}  ", "技".repeat(200));
        let long_category = format!("  {}  ", "c".repeat(100));
        let req = Request {
            url: "https://modelscope.cn/openapi/v1/mcp/servers".into(),
            name: None,
            logo_png: None,
            digest: None,
            format: None,
            preview_id: None,
            search: Some(long_search),
            category: Some(long_category),
            page: Some(1),
            page_size: Some(24),
        };

        let mcp = modelscope_query(&req);
        assert_eq!(mcp.search.chars().count(), 180);
        assert!(mcp.search.chars().all(|c| c == '技'));
        let mcp_cat = mcp.filter.unwrap().category;
        assert_eq!(mcp_cat.chars().count(), 80);
        assert!(mcp_cat.chars().all(|c| c == 'c'));

        let dolphin = modelscope_dolphin_query(&req);
        assert_eq!(dolphin.query.chars().count(), 180);
        assert!(dolphin.query.chars().all(|c| c == '技'));
        assert_eq!(dolphin.criterion[0].string_values[0].chars().count(), 80);
        assert!(
            dolphin.criterion[0].string_values[0]
                .chars()
                .all(|c| c == 'c')
        );
    }
}
