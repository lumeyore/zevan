//! Read-only parsing, normalization, and conflict detection for client MCP configs.
//!
//! Produces candidate definitions only without spawning processes or making network requests.

mod display_redact;
mod file_io;
pub mod redact;
mod sources;
mod toml_scan;

pub use display_redact::{
    REDACTED_DISPLAY_MASK, RedactedImportDisplay, build_redacted_import_display, redact_config_text,
};
use file_io::{MAX_CONFIG_FILE_BYTES, read_file_bounded};
pub use file_io::{parse_jsonc, strip_jsonc};
pub use sources::{
    ClientConfigFormat, ImportScopeKind, SUPPORTED_CLIENT_SPECS, SupportedClientConfigSpec,
    UserConfigBase, find_supported_client_spec, resolve_user_client_targets,
};
use sources::{PROJECT_JSON_SOURCES, extract_source_client_name};

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use sha2::{Digest, Sha256};

/// Normalized transport protocol type.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum ImportedTransport {
    Stdio,
    Http,
    Sse,
}

/// Scan request parameters.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanRequest {
    /// Whether to scan user-level global config files.
    #[serde(default = "default_true")]
    pub include_user_files: bool,
    /// Optional user home directory override for tests.
    #[serde(default)]
    pub user_home: Option<PathBuf>,
    /// Optional system app data directory override for tests.
    #[serde(default)]
    pub app_data_dir: Option<PathBuf>,
    /// Project root directories to scan.
    #[serde(default)]
    pub project_roots: Vec<PathBuf>,
}

fn default_true() -> bool {
    true
}

/// Summary status of a single scanned configuration file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ScannedFileReport {
    pub source_kind: String,
    #[serde(default)]
    pub client_name: String,
    #[serde(default)]
    pub scope_kind: ImportScopeKind,
    pub scope_hint: String,
    pub path: String,
    pub exists: bool,
    pub entry_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Normalized candidate MCP server definition.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ImportCandidate {
    pub raw_name: String,
    pub suggested_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub suggested_scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_root: Option<String>,
    pub source_label: String,
    #[serde(default)]
    pub client_name: String,
    #[serde(default)]
    pub scope_kind: ImportScopeKind,
    pub source_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_modified_at: Option<u64>,
    pub transport: ImportedTransport,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[cfg_attr(feature = "ts-export", ts(type = "'global' | 'project' | 'session'"))]
    pub suggested_share: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup_timeout_sec: Option<u64>,
    pub enabled: bool,
    pub fingerprint: String,
    #[serde(default)]
    pub warnings: Vec<String>,
    #[serde(default)]
    pub redacted: RedactedImportDisplay,
}

/// Conflict group across multiple sources with the same scope and upstream name.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ConflictGroup {
    pub suggested_scope: String,
    pub suggested_name: String,
    pub has_difference: bool,
    pub sources: Vec<ConflictSourceItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ConflictSourceItem {
    pub source_label: String,
    #[serde(default)]
    pub client_name: String,
    #[serde(default)]
    pub scope_kind: ImportScopeKind,
    pub source_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_modified_at: Option<u64>,
    pub fingerprint: String,
    pub endpoint_summary: String,
}

/// Complete scan output.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub files: Vec<ScannedFileReport>,
    pub candidates: Vec<ImportCandidate>,
    pub conflicts: Vec<ConflictGroup>,
}

/// Reads a file's last-modified Unix timestamp in milliseconds.
fn file_modified_ms(path: &Path) -> Option<u64> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    let dur = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    u64::try_from(dur.as_millis()).ok()
}

/// Scans and normalizes all discovered client MCP configuration files.
pub fn scan_configs(req: &ScanRequest) -> ScanResult {
    let mut files = Vec::new();
    let mut candidates = Vec::new();

    let home = req.user_home.clone().or_else(dirs::home_dir);
    let app_data = req.app_data_dir.clone().or_else(|| {
        if let Some(ref custom_home) = req.user_home {
            Some(custom_home.join(".config"))
        } else {
            dirs::config_dir().or_else(|| home.as_ref().map(|h| h.join(".config")))
        }
    });

    if req.include_user_files
        && let Some(ref home_dir) = home
    {
        for spec in SUPPORTED_CLIENT_SPECS {
            let targets = resolve_user_client_targets(spec.id, home_dir, app_data.as_deref());
            for (label, path) in targets {
                let client_name = extract_source_client_name(label);
                if spec.id == "claude-code" {
                    scan_claude_user_file(&path, &req.project_roots, &mut files, &mut candidates);
                } else if spec.format == ClientConfigFormat::CodexToml {
                    scan_toml_file(
                        &path,
                        label,
                        &client_name,
                        ImportScopeKind::User,
                        "global",
                        None,
                        &mut files,
                        &mut candidates,
                    );
                } else {
                    scan_json_table_file(
                        &path,
                        label,
                        &client_name,
                        ImportScopeKind::User,
                        "global",
                        None,
                        spec.container_path,
                        &mut files,
                        &mut candidates,
                    );
                }
            }
        }
    }

    for root in &req.project_roots {
        let project_slug = suggest_project_id(root);
        let root_str = normalize_slashes(root);

        for src in PROJECT_JSON_SOURCES {
            let full_path = root.join(src.rel_path);
            scan_json_table_file(
                &full_path,
                src.label,
                src.client_name,
                ImportScopeKind::Project,
                &project_slug,
                Some(&root_str),
                src.table_path,
                &mut files,
                &mut candidates,
            );
        }

        // Project-level Codex `.codex/config.toml`
        let codex_proj = root.join(".codex").join("config.toml");
        scan_toml_file(
            &codex_proj,
            "Codex (.codex/config.toml)",
            "Codex",
            ImportScopeKind::Project,
            &project_slug,
            Some(&root_str),
            &mut files,
            &mut candidates,
        );

        // Per-server directory `.agents/servers/*.json`
        let agents_servers_dir = root.join(".agents").join("servers");
        scan_agents_servers_dir(
            &agents_servers_dir,
            &project_slug,
            &root_str,
            &mut files,
            &mut candidates,
        );
    }

    let conflicts = build_conflict_groups(&candidates);

    ScanResult {
        files,
        candidates,
        conflicts,
    }
}

/// Checks whether an external server entry points to Zevan's own gateway endpoint.
pub fn is_zevan_entry(key: &str, url: Option<&str>) -> bool {
    let clean = key.trim();
    if clean.eq_ignore_ascii_case("zevan") || clean.eq_ignore_ascii_case("zevan-gateway") {
        return true;
    }
    if clean.to_ascii_lowercase().starts_with("zevan-")
        && url.is_some_and(|u| u.contains("/gateway"))
    {
        return true;
    }
    if let Some(raw_url) = url.map(str::trim).filter(|s| !s.is_empty())
        && let Ok(parsed) = url::Url::parse(raw_url)
    {
        let is_loopback_host = match parsed.host() {
            Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            None => false,
        };
        let path_lower = parsed.path().to_ascii_lowercase();
        let is_gateway_path = path_lower == "/gateway" || path_lower.starts_with("/gateway/");
        if is_loopback_host && is_gateway_path {
            return true;
        }
    }
    false
}

/// Checks whether an import candidate points to Zevan's own endpoint to prevent circular imports.
fn is_self_gateway_entry(cand: &ImportCandidate) -> bool {
    is_zevan_entry(&cand.raw_name, cand.url.as_deref())
}

/// Appends a valid non-self candidate and increments the source server count.
fn push_candidate_if_external(
    cand: Option<ImportCandidate>,
    candidates: &mut Vec<ImportCandidate>,
    count: &mut usize,
) {
    if let Some(c) = cand
        && !is_self_gateway_entry(&c)
    {
        *count += 1;
        candidates.push(c);
    }
}

fn scan_claude_user_file(
    path: &Path,
    project_roots: &[PathBuf],
    files: &mut Vec<ScannedFileReport>,
    candidates: &mut Vec<ImportCandidate>,
) {
    let path_str = normalize_slashes(path);
    if !path.exists() {
        files.push(ScannedFileReport {
            source_kind: "Claude Code (~/.claude.json)".into(),
            client_name: "Claude Code".into(),
            scope_kind: ImportScopeKind::User,
            scope_hint: "global".into(),
            path: path_str,
            exists: false,
            entry_count: 0,
            error: None,
        });
        return;
    }

    let raw = match read_file_bounded(path, MAX_CONFIG_FILE_BYTES) {
        Ok(s) => s,
        Err(e) => {
            files.push(ScannedFileReport {
                source_kind: "Claude Code (~/.claude.json)".into(),
                client_name: "Claude Code".into(),
                scope_kind: ImportScopeKind::User,
                scope_hint: "global".into(),
                path: path_str,
                exists: true,
                entry_count: 0,
                error: Some(e),
            });
            return;
        }
    };

    let doc = match parse_jsonc(&raw) {
        Ok(v) => v,
        Err(e) => {
            files.push(ScannedFileReport {
                source_kind: "Claude Code (~/.claude.json)".into(),
                client_name: "Claude Code".into(),
                scope_kind: ImportScopeKind::User,
                scope_hint: "global".into(),
                path: path_str,
                exists: true,
                entry_count: 0,
                error: Some(e),
            });
            return;
        }
    };

    let mtime = file_modified_ms(path);
    let mut count = 0usize;
    if let Some(servers) = table_at(&doc, &["mcpServers"]) {
        for (name, def) in servers {
            let cand = convert_json_entry(
                name,
                def,
                SourceMeta::new("Claude Code (User)", "Claude Code", ImportScopeKind::User),
                &path_str,
                mtime,
                "global",
                None,
            );
            push_candidate_if_external(cand, candidates, &mut count);
        }
    }

    // Parse project-level local scope entries inside `~/.claude.json`.
    if let Some(projects_obj) = doc.get("projects").and_then(JsonValue::as_object) {
        for (proj_key, proj_val) in projects_obj {
            let Some(servers) = proj_val.get("mcpServers").and_then(JsonValue::as_object) else {
                continue;
            };
            if servers.is_empty() {
                continue;
            }
            let matched_root = find_matching_project_root(proj_key, project_roots);
            if !project_roots.is_empty() && matched_root.is_none() {
                continue;
            }
            let target_root = matched_root.unwrap_or_else(|| PathBuf::from(proj_key));
            let scope = suggest_project_id(&target_root);
            let root_norm = normalize_slashes(&target_root);
            for (name, def) in servers {
                let cand = convert_json_entry(
                    name,
                    def,
                    SourceMeta::new(
                        "Claude Code (local scope)",
                        "Claude Code",
                        ImportScopeKind::Project,
                    ),
                    &path_str,
                    mtime,
                    &scope,
                    Some(&root_norm),
                );
                push_candidate_if_external(cand, candidates, &mut count);
            }
        }
    }

    files.push(ScannedFileReport {
        source_kind: "Claude Code (~/.claude.json)".into(),
        client_name: "Claude Code".into(),
        scope_kind: ImportScopeKind::User,
        scope_hint: "global".into(),
        path: path_str,
        exists: true,
        entry_count: count,
        error: None,
    });
}

#[derive(Clone, Copy)]
struct SourceMeta<'a> {
    label: &'a str,
    client_name: &'a str,
    scope_kind: ImportScopeKind,
}

impl<'a> SourceMeta<'a> {
    const fn new(label: &'a str, client_name: &'a str, scope_kind: ImportScopeKind) -> Self {
        Self {
            label,
            client_name,
            scope_kind,
        }
    }
}

fn find_matching_project_root(key: &str, roots: &[PathBuf]) -> Option<PathBuf> {
    let norm_key = normalize_slashes(Path::new(key)).to_ascii_lowercase();
    let norm_key = norm_key.trim_end_matches('/');
    for r in roots {
        let norm_r = normalize_slashes(r).to_ascii_lowercase();
        let norm_r = norm_r.trim_end_matches('/');
        if norm_key == norm_r {
            return Some(r.clone());
        }
    }
    None
}

#[expect(clippy::too_many_arguments)]
fn scan_json_table_file(
    path: &Path,
    label: &str,
    client_name: &str,
    scope_kind: ImportScopeKind,
    scope: &str,
    project_root: Option<&str>,
    table_path: &[&str],
    files: &mut Vec<ScannedFileReport>,
    candidates: &mut Vec<ImportCandidate>,
) {
    let path_str = normalize_slashes(path);
    if !path.exists() {
        files.push(ScannedFileReport {
            source_kind: label.into(),
            client_name: client_name.into(),
            scope_kind,
            scope_hint: scope.into(),
            path: path_str,
            exists: false,
            entry_count: 0,
            error: None,
        });
        return;
    }

    let raw = match read_file_bounded(path, MAX_CONFIG_FILE_BYTES) {
        Ok(s) => s,
        Err(e) => {
            files.push(ScannedFileReport {
                source_kind: label.into(),
                client_name: client_name.into(),
                scope_kind,
                scope_hint: scope.into(),
                path: path_str,
                exists: true,
                entry_count: 0,
                error: Some(e),
            });
            return;
        }
    };

    let doc = match parse_jsonc(&raw) {
        Ok(v) => v,
        Err(e) => {
            files.push(ScannedFileReport {
                source_kind: label.into(),
                client_name: client_name.into(),
                scope_kind,
                scope_hint: scope.into(),
                path: path_str,
                exists: true,
                entry_count: 0,
                error: Some(e),
            });
            return;
        }
    };

    let Some(servers) = table_at(&doc, table_path) else {
        files.push(ScannedFileReport {
            source_kind: label.into(),
            client_name: client_name.into(),
            scope_kind,
            scope_hint: scope.into(),
            path: path_str,
            exists: true,
            entry_count: 0,
            error: None,
        });
        return;
    };

    let mtime = file_modified_ms(path);
    let mut count = 0usize;
    let source = SourceMeta::new(label, client_name, scope_kind);
    for (name, def) in servers {
        let cand = convert_json_entry(name, def, source, &path_str, mtime, scope, project_root);
        push_candidate_if_external(cand, candidates, &mut count);
    }

    files.push(ScannedFileReport {
        source_kind: label.into(),
        client_name: client_name.into(),
        scope_kind,
        scope_hint: scope.into(),
        path: path_str,
        exists: true,
        entry_count: count,
        error: None,
    });
}

fn scan_agents_servers_dir(
    dir: &Path,
    scope: &str,
    project_root: &str,
    files: &mut Vec<ScannedFileReport>,
    candidates: &mut Vec<ImportCandidate>,
) {
    let dir_str = normalize_slashes(dir);
    if !dir.is_dir() {
        files.push(ScannedFileReport {
            source_kind: "Generic (.agents/servers/*.json)".into(),
            client_name: "Generic".into(),
            scope_kind: ImportScopeKind::Project,
            scope_hint: scope.into(),
            path: dir_str,
            exists: false,
            entry_count: 0,
            error: None,
        });
        return;
    }

    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) => {
            files.push(ScannedFileReport {
                source_kind: "Generic (.agents/servers/*.json)".into(),
                client_name: "Generic".into(),
                scope_kind: ImportScopeKind::Project,
                scope_hint: scope.into(),
                path: dir_str,
                exists: true,
                entry_count: 0,
                error: Some(e.to_string()),
            });
            return;
        }
    };

    let mut count = 0usize;
    let mut child_errors = Vec::new();
    let dir_source = SourceMeta::new(
        "Generic (.agents/servers)",
        "Generic",
        ImportScopeKind::Project,
    );
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|s| s.to_str()) != Some("json") || p.is_dir() {
            continue;
        }
        let file_name = p
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("server.json");
        let file_stem = p
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("server")
            .to_string();
        let p_str = normalize_slashes(&p);
        let mtime = file_modified_ms(&p);
        let raw = match read_file_bounded(&p, MAX_CONFIG_FILE_BYTES) {
            Ok(s) => s,
            Err(err) => {
                child_errors.push(format!("{file_name}: {err}"));
                continue;
            }
        };
        let doc = match parse_jsonc(&raw) {
            Ok(v) => v,
            Err(err) => {
                child_errors.push(format!("{file_name}: {err}"));
                continue;
            }
        };
        if let Some(servers) = table_at(&doc, &["mcpServers"]) {
            for (name, def) in servers {
                let cand = convert_json_entry(
                    name,
                    def,
                    dir_source,
                    &p_str,
                    mtime,
                    scope,
                    Some(project_root),
                );
                push_candidate_if_external(cand, candidates, &mut count);
            }
        } else {
            let name = doc
                .get("name")
                .and_then(JsonValue::as_str)
                .unwrap_or(&file_stem);
            let cand = convert_json_entry(
                name,
                &doc,
                dir_source,
                &p_str,
                mtime,
                scope,
                Some(project_root),
            );
            push_candidate_if_external(cand, candidates, &mut count);
        }
    }

    child_errors.sort();
    files.push(ScannedFileReport {
        source_kind: "Generic (.agents/servers/*.json)".into(),
        client_name: "Generic".into(),
        scope_kind: ImportScopeKind::Project,
        scope_hint: scope.into(),
        path: dir_str,
        exists: true,
        entry_count: count,
        error: (!child_errors.is_empty()).then(|| child_errors.join("; ")),
    });
}

#[expect(clippy::too_many_arguments)]
fn scan_toml_file(
    path: &Path,
    label: &str,
    client_name: &str,
    scope_kind: ImportScopeKind,
    scope: &str,
    project_root: Option<&str>,
    files: &mut Vec<ScannedFileReport>,
    candidates: &mut Vec<ImportCandidate>,
) {
    let path_str = normalize_slashes(path);
    if !path.exists() {
        files.push(ScannedFileReport {
            source_kind: label.into(),
            client_name: client_name.into(),
            scope_kind,
            scope_hint: scope.into(),
            path: path_str,
            exists: false,
            entry_count: 0,
            error: None,
        });
        return;
    }

    let raw = match read_file_bounded(path, MAX_CONFIG_FILE_BYTES) {
        Ok(s) => s,
        Err(e) => {
            files.push(ScannedFileReport {
                source_kind: label.into(),
                client_name: client_name.into(),
                scope_kind,
                scope_hint: scope.into(),
                path: path_str,
                exists: true,
                entry_count: 0,
                error: Some(e),
            });
            return;
        }
    };

    let servers = match toml_scan::parse_codex_mcp_servers(&raw) {
        Ok(list) => list,
        Err(e) => {
            files.push(ScannedFileReport {
                source_kind: label.into(),
                client_name: client_name.into(),
                scope_kind,
                scope_hint: scope.into(),
                path: path_str,
                exists: true,
                entry_count: 0,
                error: Some(e),
            });
            return;
        }
    };

    let mtime = file_modified_ms(path);
    let mut count = 0usize;
    let source = SourceMeta::new(label, client_name, scope_kind);
    for (name, json_val) in servers {
        let cand = convert_codex_entry(
            &name,
            &json_val,
            source,
            &path_str,
            mtime,
            scope,
            project_root,
        );
        push_candidate_if_external(cand, candidates, &mut count);
    }

    files.push(ScannedFileReport {
        source_kind: label.into(),
        client_name: client_name.into(),
        scope_kind,
        scope_hint: scope.into(),
        path: path_str,
        exists: true,
        entry_count: count,
        error: None,
    });
}

fn convert_codex_entry(
    raw_name: &str,
    def: &JsonValue,
    source: SourceMeta<'_>,
    source_path: &str,
    source_modified_at: Option<u64>,
    scope: &str,
    project_root: Option<&str>,
) -> Option<ImportCandidate> {
    let obj = def.as_object()?;
    let mut merged = obj.clone();

    // Merge Codex-specific http_headers, env_http_headers, and bearer_token_env_var
    let mut headers = serde_json::Map::new();
    if let Some(h) = obj.get("headers").and_then(JsonValue::as_object) {
        headers.extend(h.clone());
    }
    if let Some(h) = obj.get("http_headers").and_then(JsonValue::as_object) {
        headers.extend(h.clone());
    }
    if let Some(eh) = obj.get("env_http_headers").and_then(JsonValue::as_object) {
        for (k, v) in eh {
            if let Some(var_name) = v.as_str()
                && !var_name.is_empty()
            {
                headers.insert(k.clone(), JsonValue::String(format!("${{env:{var_name}}}")));
            }
        }
    }
    if let Some(bearer_var) = obj.get("bearer_token_env_var").and_then(JsonValue::as_str)
        && !bearer_var.is_empty()
    {
        headers.insert(
            "Authorization".into(),
            JsonValue::String(format!("Bearer ${{env:{bearer_var}}}")),
        );
    }
    if !headers.is_empty() {
        merged.insert("headers".into(), JsonValue::Object(headers));
    }
    for key in [
        "http_headers",
        "httpHeaders",
        "env_http_headers",
        "bearer_token_env_var",
    ] {
        merged.remove(key);
    }

    // Convert Codex `env_vars` parent environment references into `${env:VAR}`
    let mut env_map = serde_json::Map::new();
    if let Some(e) = obj.get("env").and_then(JsonValue::as_object) {
        env_map.extend(e.clone());
    }
    if let Some(arr) = obj.get("env_vars").and_then(JsonValue::as_array) {
        for item in arr {
            if let Some(var) = item.as_str()
                && !env_map.contains_key(var)
            {
                env_map.insert(var.into(), JsonValue::String(format!("${{env:{var}}}")));
            }
        }
    }
    if !env_map.is_empty() {
        merged.insert("env".into(), JsonValue::Object(env_map));
    }

    if let Some(startup_sec) = obj.get("startup_timeout_sec").and_then(JsonValue::as_u64) {
        merged.insert(
            "startupTimeoutSec".into(),
            JsonValue::Number(startup_sec.into()),
        );
    }

    convert_json_entry(
        raw_name,
        &JsonValue::Object(merged),
        source,
        source_path,
        source_modified_at,
        scope,
        project_root,
    )
}

fn convert_json_entry(
    raw_name: &str,
    def: &JsonValue,
    source: SourceMeta<'_>,
    source_path: &str,
    source_modified_at: Option<u64>,
    scope: &str,
    project_root: Option<&str>,
) -> Option<ImportCandidate> {
    let obj = def.as_object()?;
    let mut warnings = Vec::new();

    let (suggested_name, title) = sanitize_upstream_name(raw_name, &mut warnings);
    let nested_transport = obj.get("transport").and_then(JsonValue::as_object);
    let type_str = obj
        .get("type")
        .and_then(JsonValue::as_str)
        .or_else(|| obj.get("transport").and_then(JsonValue::as_str))
        .or_else(|| {
            nested_transport
                .and_then(|t| t.get("type"))
                .and_then(JsonValue::as_str)
        })
        .map(str::to_ascii_lowercase);

    // Support standard string commands and OpenCode array format `command: ["npx", "-y", ...]`
    let (command, mut cmd_inline_args) = match obj.get("command") {
        Some(JsonValue::String(s)) => (
            Some(s.trim()).filter(|v| !v.is_empty()).map(String::from),
            Vec::new(),
        ),
        Some(JsonValue::Array(arr)) => {
            let mut strs = arr.iter().filter_map(JsonValue::as_str);
            let first = strs
                .next()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(String::from);
            let rest = if first.is_some() {
                strs.map(normalize_var_syntax).collect::<Vec<_>>()
            } else {
                Vec::new()
            };
            (first, rest)
        }
        _ => (None, Vec::new()),
    };

    let url = first_non_empty_str(obj, &["url", "httpUrl", "serverUrl"])
        .or_else(|| nested_transport.and_then(|t| first_non_empty_str(t, &["url"])))
        .map(String::from);

    let transport = match (type_str.as_deref(), command.is_some(), url.as_ref()) {
        (Some("sse"), _, Some(_)) => ImportedTransport::Sse,
        (Some("http" | "streamable-http" | "streamablehttp" | "streamable_http"), _, Some(_)) => {
            ImportedTransport::Http
        }
        (Some("remote"), _, Some(u)) => {
            if is_sse_url(u) {
                ImportedTransport::Sse
            } else {
                ImportedTransport::Http
            }
        }
        (_, true, _) => ImportedTransport::Stdio,
        (_, false, Some(u)) => {
            if is_sse_url(u) {
                warnings.push("No explicit transport type; inferred sse from /sse path".into());
                ImportedTransport::Sse
            } else {
                ImportedTransport::Http
            }
        }
        _ => return None,
    };

    if obj.get("oauth").is_some() {
        warnings.push("Contains OAuth fields; OAuth upstreams are not yet supported".into());
    }

    let mut args = std::mem::take(&mut cmd_inline_args);
    if let Some(arr) = obj.get("args").and_then(JsonValue::as_array) {
        args.extend(
            arr.iter()
                .filter_map(JsonValue::as_str)
                .map(normalize_var_syntax),
        );
    }

    let mut env = extract_string_map(obj.get("environment"));
    env.extend(extract_string_map(obj.get("env")));
    let mut headers = extract_string_map(nested_transport.and_then(|t| t.get("headers")));
    headers.extend(extract_string_map(obj.get("headers")));
    headers.extend(extract_string_map(obj.get("httpHeaders")));
    headers.extend(extract_string_map(obj.get("http_headers")));
    let mut cwd = obj
        .get("cwd")
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(normalize_var_syntax);

    let enabled = !(obj.get("disabled").and_then(JsonValue::as_bool) == Some(true)
        || obj.get("enabled").and_then(JsonValue::as_bool) == Some(false)
        || obj.get("enable").and_then(JsonValue::as_bool) == Some(false));

    let startup_timeout_sec = first_u64(obj, &["startupTimeoutSec", "startup_timeout_sec"])
        .or_else(|| first_u64(obj, &["timeout"]).map(|ms| (ms / 1000).max(1)));

    let suggested_share = match transport {
        ImportedTransport::Stdio => "session".to_string(),
        ImportedTransport::Http | ImportedTransport::Sse => {
            if scope == "global" {
                "global".to_string()
            } else {
                "project".to_string()
            }
        }
    };

    let mut url = url.map(|u| normalize_var_syntax(&u));
    let mut command = command.map(|c| normalize_var_syntax(&c));

    // Strip transport fields unrelated to the resolved transport type
    match transport {
        ImportedTransport::Stdio => {
            url = None;
            headers.clear();
        }
        ImportedTransport::Http | ImportedTransport::Sse => {
            command = None;
            args.clear();
            env.clear();
            cwd = None;
        }
    }

    let fingerprint = compute_candidate_fingerprint(
        transport,
        command.as_deref(),
        &args,
        &env,
        cwd.as_deref(),
        url.as_deref(),
        &headers,
    );

    let redacted = build_redacted_import_display(
        transport,
        command.as_deref(),
        &args,
        cwd.as_deref(),
        url.as_deref(),
        &env,
        &headers,
    );

    Some(ImportCandidate {
        raw_name: raw_name.to_string(),
        suggested_name,
        title,
        suggested_scope: scope.to_string(),
        project_root: project_root.map(String::from),
        source_label: source.label.to_string(),
        client_name: source.client_name.to_string(),
        scope_kind: source.scope_kind,
        source_path: source_path.to_string(),
        source_modified_at,
        transport,
        command,
        args,
        env,
        cwd,
        url,
        headers,
        suggested_share,
        startup_timeout_sec,
        enabled,
        fingerprint,
        warnings,
        redacted,
    })
}

/// Checks whether a URL path points to an SSE endpoint.
fn is_sse_url(raw_url: &str) -> bool {
    if let Ok(parsed) = url::Url::parse(raw_url) {
        let trimmed = parsed.path().trim_end_matches('/').to_ascii_lowercase();
        return trimmed == "/sse" || trimmed.ends_with("/sse");
    }
    let without_frag = raw_url.split('#').next().unwrap_or(raw_url);
    let without_query = without_frag.split('?').next().unwrap_or(without_frag);
    let trimmed = without_query.trim_end_matches('/').to_ascii_lowercase();
    trimmed == "/sse" || trimmed.ends_with("/sse")
}

fn extract_string_map(val: Option<&JsonValue>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    if let Some(obj) = val.and_then(JsonValue::as_object) {
        for (k, v) in obj {
            match v {
                JsonValue::String(s) => {
                    out.insert(k.clone(), normalize_var_syntax(s));
                }
                JsonValue::Number(n) => {
                    out.insert(k.clone(), n.to_string());
                }
                JsonValue::Bool(b) => {
                    out.insert(k.clone(), b.to_string());
                }
                _ => {}
            }
        }
    }
    out
}

/// Converts external workspace variable syntax into Zevan syntax.
fn normalize_var_syntax(input: &str) -> String {
    input
        .replace("${workspaceFolder}", "${projectRoot}")
        .replace("${workspaceRoot}", "${projectRoot}")
}

/// Normalizes an external config key into a lowercase kebab-case slug up to 16 chars.
pub fn sanitize_slug_key(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            prev_dash = false;
        } else if !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 16 {
            break;
        }
    }
    out.trim_end_matches('-').to_string()
}

/// Normalizes a raw name into an upstream name matching `^[a-z0-9-]{1,16}$`.
pub fn sanitize_upstream_name(raw: &str, warnings: &mut Vec<String>) -> (String, Option<String>) {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() {
            slug.push(lower);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        slug = "mcp".into();
    }
    let title = if slug != raw || slug.len() > 16 {
        Some(raw.to_string())
    } else {
        None
    };
    if slug.len() > 16 {
        slug.truncate(16);
        while slug.ends_with('-') {
            slug.pop();
        }
        warnings.push(format!(
            "Upstream name exceeded 16 characters and was shortened to `{slug}`"
        ));
    } else if slug != raw {
        warnings.push(format!("Upstream name normalized to `{slug}`"));
    }
    (slug, title)
}

pub fn suggest_project_id(root: &Path) -> String {
    let base = root
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("project");
    let mut dummy = Vec::new();
    let slug = sanitize_upstream_name(base, &mut dummy).0;
    if slug.eq_ignore_ascii_case("global") {
        "global-proj".to_string()
    } else {
        slug
    }
}

fn compute_candidate_fingerprint(
    transport: ImportedTransport,
    command: Option<&str>,
    args: &[String],
    env: &BTreeMap<String, String>,
    cwd: Option<&str>,
    url: Option<&str>,
    headers: &BTreeMap<String, String>,
) -> String {
    let payload = serde_json::json!({
        "transport": transport,
        "command": command,
        "args": args,
        "env": env,
        "cwd": cwd,
        "url": url,
        "headers": headers,
    });
    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let digest = hasher.finalize();
    hex_encode(&digest[..8])
}

fn build_conflict_groups(candidates: &[ImportCandidate]) -> Vec<ConflictGroup> {
    let mut grouped: IndexMap<(String, String), Vec<&ImportCandidate>> = IndexMap::new();
    for c in candidates {
        grouped
            .entry((c.suggested_scope.clone(), c.suggested_name.clone()))
            .or_default()
            .push(c);
    }

    let mut out = Vec::new();
    for ((scope, name), items) in grouped {
        if items.len() < 2 {
            continue;
        }
        let first_fp = &items[0].fingerprint;
        let has_difference = items.iter().any(|item| &item.fingerprint != first_fp);
        let sources = items
            .into_iter()
            .map(|item| ConflictSourceItem {
                source_label: item.source_label.clone(),
                client_name: item.client_name.clone(),
                scope_kind: item.scope_kind,
                source_path: item.source_path.clone(),
                source_modified_at: item.source_modified_at,
                fingerprint: item.fingerprint.clone(),
                endpoint_summary: display_redact::summarize_endpoint(item),
            })
            .collect();
        out.push(ConflictGroup {
            suggested_scope: scope,
            suggested_name: name,
            has_difference,
            sources,
        });
    }
    out
}

#[cfg(test)]
use display_redact::summarize_endpoint;

fn table_at<'a>(
    doc: &'a JsonValue,
    path: &[&str],
) -> Option<&'a serde_json::Map<String, JsonValue>> {
    let mut cur = doc;
    for key in path {
        cur = cur.get(*key)?;
    }
    cur.as_object()
}

/// Reads the first non-empty string field from an object by key priority.
fn first_non_empty_str<'a>(
    obj: &'a serde_json::Map<String, JsonValue>,
    keys: &[&str],
) -> Option<&'a str> {
    keys.iter().find_map(|k| {
        obj.get(*k)
            .and_then(JsonValue::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    })
}

/// Reads the first unsigned integer field from an object by key priority.
fn first_u64(obj: &serde_json::Map<String, JsonValue>, keys: &[&str]) -> Option<u64> {
    keys.iter()
        .find_map(|k| obj.get(*k).and_then(JsonValue::as_u64))
}

fn normalize_slashes(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_jsonc_with_bom_comments_and_trailing_commas() {
        let text = "\u{feff}{\n  // line comment\n  \"mcpServers\": {\n    \"demo\": { \"command\": \"npx\", \"args\": [\"-y\", \"pkg\",], },\n  },\n}";
        let val = parse_jsonc(text).expect("valid jsonc");
        assert!(table_at(&val, &["mcpServers"]).is_some());
    }

    #[test]
    fn sanitizes_long_upstream_names() {
        let mut warnings = Vec::new();
        let (slug, title) = sanitize_upstream_name("example-long-service-name", &mut warnings);
        assert!(slug.len() <= 16);
        assert_eq!(title.as_deref(), Some("example-long-service-name"));
        assert!(!warnings.is_empty());
    }

    #[test]
    fn convert_json_entry_supports_dialects_non_string_maps_and_strips_cross_transport_fields() {
        let remote_val = serde_json::json!({
            "type": "remote",
            "serverUrl": "https://mcp.example.com/v1/sse/?token=raw_tok#part",
            "httpHeaders": {
                "X-Retry": 3,
                "X-Debug": true
            },
            "http_headers": {
                "Authorization": "Bearer ${env:API_KEY}"
            },
            "startup_timeout_sec": 45,
            "command": "should-be-dropped",
            "args": ["--drop"],
            "env": { "DROP": "1" },
            "cwd": "/tmp"
        });
        let cand = convert_json_entry(
            "windsurf-sse",
            &remote_val,
            SourceMeta::new("Windsurf", "Windsurf", ImportScopeKind::User),
            "/tmp/mcp.json",
            Some(1_700_000_000_000),
            "global",
            None,
        )
        .expect("remote candidate");
        assert_eq!(cand.client_name, "Windsurf");
        assert_eq!(cand.scope_kind, ImportScopeKind::User);
        assert_eq!(cand.source_modified_at, Some(1_700_000_000_000));
        assert_eq!(cand.transport, ImportedTransport::Sse);
        assert_eq!(
            cand.url.as_deref(),
            Some("https://mcp.example.com/v1/sse/?token=raw_tok#part")
        );
        assert_eq!(cand.headers.get("X-Retry").map(String::as_str), Some("3"));
        assert_eq!(
            cand.headers.get("X-Debug").map(String::as_str),
            Some("true")
        );
        assert_eq!(
            cand.headers.get("Authorization").map(String::as_str),
            Some("Bearer ${env:API_KEY}")
        );
        assert_eq!(cand.startup_timeout_sec, Some(45));
        assert!(cand.command.is_none());
        assert!(cand.args.is_empty());
        assert!(cand.env.is_empty());
        assert!(cand.cwd.is_none());

        let stdio_val = serde_json::json!({
            "command": "npx",
            "args": ["-y", "demo-mcp"],
            "env": { "PORT": 8080, "VERBOSE": false },
            "url": "https://unused.example.com/mcp",
            "headers": { "X-Drop": "1" }
        });
        let stdio_cand = convert_json_entry(
            "demo-cli",
            &stdio_val,
            SourceMeta::new(
                "Claude Code (Project)",
                "Claude Code",
                ImportScopeKind::Project,
            ),
            "/tmp/mcp.json",
            None,
            "demo",
            Some("/tmp/demo"),
        )
        .expect("stdio candidate");
        assert_eq!(stdio_cand.client_name, "Claude Code");
        assert_eq!(stdio_cand.scope_kind, ImportScopeKind::Project);
        assert_eq!(stdio_cand.transport, ImportedTransport::Stdio);
        assert_eq!(stdio_cand.env.get("PORT").map(String::as_str), Some("8080"));
        assert_eq!(
            stdio_cand.env.get("VERBOSE").map(String::as_str),
            Some("false")
        );
        assert!(stdio_cand.url.is_none());
        assert!(stdio_cand.headers.is_empty());
    }

    #[test]
    fn summarize_endpoint_redacts_stdio_secrets_and_unparsed_urls() {
        let test_src = SourceMeta::new("Test", "Test", ImportScopeKind::User);
        let stdio = convert_json_entry(
            "cli-secret",
            &serde_json::json!({
                "command": "node",
                "args": [
                    "server.js",
                    "--api-key=secret_1",
                    "--token",
                    "secret_2",
                    "--pat",
                    "secret_3",
                    "postgres://db_u:secret_pg_pw@127.0.0.1:5432/app",
                    "--secret=${env:KEEP_ME}",
                    "--port",
                    "9000"
                ]
            }),
            test_src,
            "/tmp/a.json",
            None,
            "global",
            None,
        )
        .unwrap();
        let summary = summarize_endpoint(&stdio);
        assert_eq!(
            summary,
            "node server.js --api-key=<REDACTED> --token <REDACTED> --pat <REDACTED> postgres://db_u:<REDACTED>@127.0.0.1:5432/app --secret=${env:KEEP_ME} --port 9000"
        );
        for leaked in ["secret_1", "secret_2", "secret_3", "secret_pg_pw"] {
            assert!(!summary.contains(leaked));
        }

        let unparsed = convert_json_entry(
            "tmpl-http",
            &serde_json::json!({
                "type": "http",
                "url": "https://alice:raw_pw@${env:MCP_HOST}/mcp?token=raw_q#sig=raw_f"
            }),
            test_src,
            "/tmp/a.json",
            None,
            "global",
            None,
        )
        .unwrap();
        let url_summary = summarize_endpoint(&unparsed);
        assert_eq!(url_summary, "https://<REDACTED>@${env:MCP_HOST}/mcp");
        for leaked in ["alice", "raw_pw", "raw_q", "raw_f"] {
            assert!(!url_summary.contains(leaked));
        }

        // Verify `=` secret URL flags, DSNs, and positional bare tokens redact while preserving templates
        let mixed = convert_json_entry(
            "mixed-cli",
            &serde_json::json!({
                "command": "node",
                "args": [
                    "server.js",
                    "--auth-url=https://hooks.example.com/raw-secret",
                    "--dsn=postgres://admin:raw_dsn_pw@${env:DB_HOST}:5432/app?token=raw_dsn_tok",
                    "postgres://admin:raw_pos_pw@${env:DB_HOST}:5432/app?token=raw_pos_tok",
                    "postgres://admin:${env:DB_PW}@127.0.0.1:5432/app?token=raw_q_tok",
                    "postgres://${env:DB_USER}:raw_mixed_pw@127.0.0.1:5432/app",
                    "Server=127.0.0.1;Password=raw_semi_pw;Database=app",
                    "host=127.0.0.1 password='my secret pw'",
                    "Bearer raw_pos_bearer_tok",
                    "sk-proj-rawimportsecret99"
                ]
            }),
            test_src,
            "/tmp/a.json",
            None,
            "global",
            None,
        )
        .unwrap();
        let mixed_summary = summarize_endpoint(&mixed);
        assert_eq!(
            mixed_summary,
            "node server.js --auth-url=<REDACTED> --dsn=postgres://admin:<REDACTED>@${env:DB_HOST}:5432/app?token=<REDACTED> postgres://admin:<REDACTED>@${env:DB_HOST}:5432/app?token=<REDACTED> postgres://admin:${env:DB_PW}@127.0.0.1:5432/app?token=<REDACTED> postgres://${env:DB_USER}:<REDACTED>@127.0.0.1:5432/app Server=127.0.0.1;Password=<REDACTED>;Database=app host=127.0.0.1 password=<REDACTED> Bearer <REDACTED> <REDACTED>"
        );
        for leaked in [
            "raw-secret",
            "raw_dsn_pw",
            "raw_dsn_tok",
            "raw_pos_pw",
            "raw_pos_tok",
            "raw_q_tok",
            "raw_mixed_pw",
            "raw_semi_pw",
            "my secret pw",
            "raw_pos_bearer_tok",
            "sk-proj-rawimportsecret99",
        ] {
            assert!(
                !mixed_summary.contains(leaked),
                "summary leaked `{leaked}`: {mixed_summary}"
            );
        }
    }

    #[test]
    fn self_gateway_filter_sse_detection_and_reserved_global_project_id() {
        let test_src = SourceMeta::new("Test", "Test", ImportScopeKind::User);
        // Detect self-gateway entries by alias and loopback /gateway URLs
        for url in [
            "http://127.0.0.1:18765/gateway",
            "http://localhost:18765/gateway?project=demo",
            "http://[::1]:18765/gateway/v1",
        ] {
            let cand = convert_json_entry(
                "custom-alias",
                &serde_json::json!({ "url": url }),
                test_src,
                "/tmp/a.json",
                None,
                "global",
                None,
            )
            .unwrap();
            assert!(is_self_gateway_entry(&cand), "must filter {url}");
        }

        let external = convert_json_entry(
            "external-mcp",
            &serde_json::json!({ "url": "https://mcp.example.com/gateway" }),
            test_src,
            "/tmp/a.json",
            None,
            "global",
            None,
        )
        .unwrap();
        assert!(!is_self_gateway_entry(&external));

        // Increment count only for valid non-self entries
        let mut cands = Vec::new();
        let mut count = 0usize;
        push_candidate_if_external(None, &mut cands, &mut count);
        let self_cand = convert_json_entry(
            "my-local-gw",
            &serde_json::json!({ "url": "http://127.0.0.1:18765/gateway" }),
            test_src,
            "/tmp/a.json",
            None,
            "global",
            None,
        );
        push_candidate_if_external(self_cand, &mut cands, &mut count);
        push_candidate_if_external(Some(external), &mut cands, &mut count);
        assert_eq!(count, 1);
        assert_eq!(cands.len(), 1);

        // Recognize /sse paths with query strings and fragments
        assert!(is_sse_url("https://mcp.example.com/sse?token=abc#x"));
        assert!(is_sse_url("https://mcp.example.com/v2/SSE/?a=1"));
        assert!(!is_sse_url("https://mcp.example.com/mcp?mode=sse"));

        // Avoid reserved name global in suggest_project_id
        assert_eq!(suggest_project_id(Path::new("/work/global")), "global-proj");
        assert_eq!(suggest_project_id(Path::new("/work/Global")), "global-proj");
        assert_eq!(suggest_project_id(Path::new("/work/demo-app")), "demo-app");

        // Verify shared helper function behavior
        assert_eq!(sanitize_slug_key("My_Server.Name!"), "my-server-name");
        assert_eq!(sanitize_slug_key("纯中文名称"), "");
        assert!(is_zevan_entry("zevan-gateway", None));
    }

    /// Verifies OpenCode array command and nested transport dialect parsing.
    #[test]
    fn convert_json_entry_parses_opencode_array_command_and_nested_transport() {
        let opencode_local = serde_json::json!({
            "type": "local",
            "command": ["npx", "-y", "demo-opencode-mcp", "${workspaceFolder}"],
            "environment": {
                "DEMO_KEY": "test-opencode-val"
            },
            "enabled": false
        });
        let opencode_src = SourceMeta::new("OpenCode (User)", "OpenCode", ImportScopeKind::User);
        let oc = convert_json_entry(
            "oc-local",
            &opencode_local,
            opencode_src,
            "/tmp/opencode.json",
            Some(1_710_000_000_000),
            "global",
            None,
        )
        .expect("opencode local");
        assert_eq!(oc.transport, ImportedTransport::Stdio);
        assert_eq!(oc.command.as_deref(), Some("npx"));
        assert_eq!(oc.args, vec!["-y", "demo-opencode-mcp", "${projectRoot}"]);
        assert_eq!(
            oc.env.get("DEMO_KEY").map(String::as_str),
            Some("test-opencode-val")
        );
        assert!(!oc.enabled);

        // Verify OpenCode array commands trim only the first element and preserve empty or whitespace args
        let opencode_preserve = serde_json::json!({
            "type": "local",
            "command": ["  tool  ", "--prefix", "", "--sep", " ", "  keep  ", "${workspaceRoot}"]
        });
        let oc_keep = convert_json_entry(
            "oc-preserve",
            &opencode_preserve,
            opencode_src,
            "/tmp/opencode.json",
            None,
            "global",
            None,
        )
        .expect("opencode preserve args");
        assert_eq!(oc_keep.command.as_deref(), Some("tool"));
        assert_eq!(
            oc_keep.args,
            vec!["--prefix", "", "--sep", " ", "  keep  ", "${projectRoot}"]
        );

        let opencode_empty_cmd = serde_json::json!({
            "type": "local",
            "command": ["   ", "--flag"]
        });
        assert!(
            convert_json_entry(
                "oc-empty-cmd",
                &opencode_empty_cmd,
                opencode_src,
                "/tmp/opencode.json",
                None,
                "global",
                None,
            )
            .is_none()
        );

        let nested_remote = serde_json::json!({
            "transport": {
                "type": "http",
                "url": "https://mcp.example.com/v2/mcp",
                "headers": {
                    "X-Client": "kimi"
                }
            }
        });
        let nr = convert_json_entry(
            "nested-http",
            &nested_remote,
            SourceMeta::new("Kimi (User)", "Kimi", ImportScopeKind::User),
            "/tmp/kimi.json",
            None,
            "global",
            None,
        )
        .expect("nested transport");
        assert_eq!(nr.transport, ImportedTransport::Http);
        assert_eq!(nr.url.as_deref(), Some("https://mcp.example.com/v2/mcp"));
        assert_eq!(nr.headers.get("X-Client").map(String::as_str), Some("kimi"));
    }

    #[test]
    fn codex_headers_preserve_env_and_bearer_precedence_over_http_headers() {
        let codex_val = serde_json::json!({
            "url": "https://mcp.example.com/v1",
            "headers": {
                "X-Shared": "from-headers",
                "Authorization": "Bearer static-old"
            },
            "http_headers": {
                "X-Shared": "from-http-headers",
                "X-Static": "keep-me",
                "Authorization": "Bearer from-http-headers"
            },
            "env_http_headers": {
                "X-Shared": "ENV_SHARED_TOKEN"
            },
            "bearer_token_env_var": "CODEX_API_TOKEN"
        });
        let cand = convert_codex_entry(
            "codex-remote",
            &codex_val,
            SourceMeta::new("Codex", "Codex", ImportScopeKind::User),
            "/tmp/config.toml",
            None,
            "global",
            None,
        )
        .expect("codex candidate");
        assert_eq!(
            cand.headers.get("X-Shared").map(String::as_str),
            Some("${env:ENV_SHARED_TOKEN}")
        );
        assert_eq!(
            cand.headers.get("Authorization").map(String::as_str),
            Some("Bearer ${env:CODEX_API_TOKEN}")
        );
        assert_eq!(
            cand.headers.get("X-Static").map(String::as_str),
            Some("keep-me")
        );
    }

    #[test]
    fn null_or_blank_url_and_timeout_do_not_shadow_fallback_keys() {
        let cases = [
            (
                serde_json::json!({ "url": null, "httpUrl": "https://a.example.com/mcp", "startupTimeoutSec": null, "startup_timeout_sec": 45 }),
                Some("https://a.example.com/mcp"),
                Some(45),
            ),
            (
                serde_json::json!({ "url": "   ", "serverUrl": "https://b.example.com/mcp", "startupTimeoutSec": null, "timeout": 30_000 }),
                Some("https://b.example.com/mcp"),
                Some(30),
            ),
            (
                serde_json::json!({ "url": "", "httpUrl": null, "transport": { "type": "http", "url": "https://c.example.com/mcp" } }),
                Some("https://c.example.com/mcp"),
                None,
            ),
        ];
        let test_src = SourceMeta::new("Test", "Test", ImportScopeKind::User);
        for (idx, (val, expected_url, expected_timeout)) in cases.into_iter().enumerate() {
            let cand = convert_json_entry(
                &format!("svc-{idx}"),
                &val,
                test_src,
                "/tmp/mcp.json",
                None,
                "global",
                None,
            )
            .expect("candidate");
            assert_eq!(cand.url.as_deref(), expected_url);
            assert_eq!(cand.startup_timeout_sec, expected_timeout);
        }
    }

    #[test]
    #[expect(
        clippy::disallowed_methods,
        reason = "test fixture writes temporary files"
    )]
    fn bounded_read_and_agents_servers_dir_handle_oversize_subdirs_and_malformed_json() {
        let unique = format!(
            "zevan-import-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = std::env::temp_dir().join(unique);
        struct CleanupGuard(PathBuf);
        impl Drop for CleanupGuard {
            #[expect(
                clippy::disallowed_methods,
                reason = "clean up temporary directory after test"
            )]
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _guard = CleanupGuard(root.clone());

        let servers_dir = root.join(".agents").join("servers");
        fs::create_dir_all(servers_dir.join("nested.json")).unwrap();
        fs::write(
            servers_dir.join("good.json"),
            r#"{ "name": "ok-svc", "url": "https://good.example.com/mcp" }"#,
        )
        .unwrap();
        fs::write(servers_dir.join("broken.json"), "{ invalid json").unwrap();

        let big_file = root.join("oversized.json");
        fs::write(&big_file, "x".repeat(64)).unwrap();
        let err = read_file_bounded(&big_file, 32).expect_err("oversized file must fail");
        assert!(err.contains("exceeds limit"), "unexpected error: {err}");
        assert!(read_file_bounded(&servers_dir, 1024).is_err());

        let mut files = Vec::new();
        let mut candidates = Vec::new();
        scan_agents_servers_dir(
            &servers_dir,
            "demo",
            &normalize_slashes(&root),
            &mut files,
            &mut candidates,
        );
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].raw_name, "ok-svc");
        assert_eq!(candidates[0].client_name, "Generic");
        assert_eq!(candidates[0].scope_kind, ImportScopeKind::Project);
        let report = files.last().expect("dir report");
        assert_eq!(report.client_name, "Generic");
        assert_eq!(report.scope_kind, ImportScopeKind::Project);
        assert_eq!(report.entry_count, 1);
        let err_msg = report.error.as_deref().expect("child parse error recorded");
        assert!(
            err_msg.contains("broken.json"),
            "unexpected report error: {err_msg}"
        );
        assert!(
            !err_msg.contains("nested.json"),
            "subdir must be skipped: {err_msg}"
        );
    }

    #[test]
    fn structured_client_name_and_scope_kind_flow_into_conflicts_and_deserialize_defaults() {
        let user_cand = convert_json_entry(
            "shared-svc",
            &serde_json::json!({ "url": "https://a.example.com/mcp" }),
            SourceMeta::new("Cursor (User)", "Cursor", ImportScopeKind::User),
            "/tmp/user-cursor.json",
            None,
            "global",
            None,
        )
        .expect("user candidate");
        let project_cand = convert_json_entry(
            "shared-svc",
            &serde_json::json!({ "url": "https://b.example.com/mcp" }),
            SourceMeta::new(
                "VS Code (.vscode/mcp.json)",
                "VS Code",
                ImportScopeKind::Project,
            ),
            "/tmp/demo/.vscode/mcp.json",
            None,
            "global",
            Some("/tmp/demo"),
        )
        .expect("project candidate");

        let conflicts = build_conflict_groups(&[user_cand, project_cand]);
        assert_eq!(conflicts.len(), 1);
        assert!(conflicts[0].has_difference);
        assert_eq!(conflicts[0].sources[0].client_name, "Cursor");
        assert_eq!(conflicts[0].sources[0].scope_kind, ImportScopeKind::User);
        assert_eq!(conflicts[0].sources[1].client_name, "VS Code");
        assert_eq!(conflicts[0].sources[1].scope_kind, ImportScopeKind::Project);

        let legacy_report: ScannedFileReport = serde_json::from_value(serde_json::json!({
            "sourceKind": "Cursor",
            "scopeHint": "global",
            "path": "/tmp/mcp.json",
            "exists": true,
            "entryCount": 1
        }))
        .expect("legacy report deserializes with defaults");
        assert_eq!(legacy_report.client_name, "");
        assert_eq!(legacy_report.scope_kind, ImportScopeKind::User);
    }
}
