//! Supported client config specs and structured import source metadata.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Scope level of a scanned MCP configuration source.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts-export", derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum ImportScopeKind {
    #[default]
    User,
    Project,
}

/// Base directory kind for user-level client configurations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UserConfigBase {
    Home,
    AppData,
}

/// Supported client configuration file format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientConfigFormat {
    Json,
    CodexToml,
}

/// User-level configuration path and container specification for a supported client.
#[derive(Debug, Clone, Copy)]
pub struct SupportedClientConfigSpec {
    pub id: &'static str,
    pub client_name: &'static str,
    pub scan_label: &'static str,
    pub format: ClientConfigFormat,
    pub base: UserConfigBase,
    pub rel_path: &'static [&'static str],
    pub container_path: &'static [&'static str],
}

/// Project-level JSON/JSONC configuration source specification.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ProjectJsonSourceSpec {
    pub client_name: &'static str,
    pub label: &'static str,
    pub rel_path: &'static str,
    pub table_path: &'static [&'static str],
}

/// Shared user-level configuration specs for all supported clients.
pub const SUPPORTED_CLIENT_SPECS: &[SupportedClientConfigSpec] = &[
    SupportedClientConfigSpec {
        id: "claude-code",
        client_name: "Claude Code",
        scan_label: "Claude Code (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::Home,
        rel_path: &[".claude.json"],
        container_path: &["mcpServers"],
    },
    SupportedClientConfigSpec {
        id: "codex",
        client_name: "Codex",
        scan_label: "Codex (User)",
        format: ClientConfigFormat::CodexToml,
        base: UserConfigBase::Home,
        rel_path: &[".codex", "config.toml"],
        container_path: &["mcp_servers"],
    },
    SupportedClientConfigSpec {
        id: "cursor",
        client_name: "Cursor",
        scan_label: "Cursor (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::Home,
        rel_path: &[".cursor", "mcp.json"],
        container_path: &["mcpServers"],
    },
    SupportedClientConfigSpec {
        id: "antigravity",
        client_name: "Antigravity",
        scan_label: "Antigravity (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::Home,
        rel_path: &[".gemini", "config", "mcp_config.json"],
        container_path: &["mcpServers"],
    },
    SupportedClientConfigSpec {
        id: "zcode",
        client_name: "ZCode",
        scan_label: "ZCode (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::Home,
        rel_path: &[".zcode", "cli", "config.json"],
        container_path: &["mcp", "servers"],
    },
    SupportedClientConfigSpec {
        id: "qoder",
        client_name: "Qoder",
        scan_label: "Qoder (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::Home,
        rel_path: &[".qoder", "settings.json"],
        container_path: &["mcpServers"],
    },
    SupportedClientConfigSpec {
        id: "gemini-cli",
        client_name: "Gemini CLI",
        scan_label: "Gemini CLI (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::Home,
        rel_path: &[".gemini", "settings.json"],
        container_path: &["mcpServers"],
    },
    SupportedClientConfigSpec {
        id: "windsurf",
        client_name: "Windsurf",
        scan_label: "Windsurf (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::Home,
        rel_path: &[".codeium", "windsurf", "mcp_config.json"],
        container_path: &["mcpServers"],
    },
    SupportedClientConfigSpec {
        id: "opencode",
        client_name: "OpenCode",
        scan_label: "OpenCode (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::Home,
        rel_path: &[".config", "opencode", "opencode.json"],
        container_path: &["mcp"],
    },
    SupportedClientConfigSpec {
        id: "workbuddy",
        client_name: "WorkBuddy",
        scan_label: "WorkBuddy (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::Home,
        rel_path: &[".workbuddy", "mcp.json"],
        container_path: &["mcpServers"],
    },
    SupportedClientConfigSpec {
        id: "kimi",
        client_name: "Kimi",
        scan_label: "Kimi (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::Home,
        rel_path: &[".kimi-code", "mcp.json"],
        container_path: &["mcpServers"],
    },
    SupportedClientConfigSpec {
        id: "pi",
        client_name: "pi",
        scan_label: "pi (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::Home,
        rel_path: &[".pi", "agent", "mcp.json"],
        container_path: &["mcpServers"],
    },
    SupportedClientConfigSpec {
        id: "codebuddy",
        client_name: "CodeBuddy",
        scan_label: "CodeBuddy (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::Home,
        rel_path: &[".codebuddy", "mcp.json"],
        container_path: &["mcpServers"],
    },
    SupportedClientConfigSpec {
        id: "kiro-cli",
        client_name: "Kiro CLI",
        scan_label: "Kiro CLI (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::Home,
        rel_path: &[".kiro", "settings", "mcp.json"],
        container_path: &["mcpServers"],
    },
    SupportedClientConfigSpec {
        id: "trae",
        client_name: "Trae",
        scan_label: "Trae (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::AppData,
        rel_path: &["Trae", "User", "mcp.json"],
        container_path: &["mcpServers"],
    },
    SupportedClientConfigSpec {
        id: "vscode",
        client_name: "VS Code",
        scan_label: "VS Code (User)",
        format: ClientConfigFormat::Json,
        base: UserConfigBase::AppData,
        rel_path: &["Code", "User", "mcp.json"],
        container_path: &["servers"],
    },
];

/// Project-level JSON/JSONC configuration file specs scanned inside each project root.
pub(crate) const PROJECT_JSON_SOURCES: &[ProjectJsonSourceSpec] = &[
    ProjectJsonSourceSpec {
        client_name: "Claude Code",
        label: "Claude Code (.mcp.json)",
        rel_path: ".mcp.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "OpenCode",
        label: "OpenCode (opencode.json)",
        rel_path: "opencode.json",
        table_path: &["mcp"],
    },
    ProjectJsonSourceSpec {
        client_name: "pi",
        label: "pi (.pi/mcp-adapter.json)",
        rel_path: ".pi/mcp-adapter.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "pi",
        label: "pi (.pi/mcp.json)",
        rel_path: ".pi/mcp.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "ZCode",
        label: "ZCode (.zcode/config.json)",
        rel_path: ".zcode/config.json",
        table_path: &["mcp", "servers"],
    },
    ProjectJsonSourceSpec {
        client_name: "Qoder",
        label: "Qoder (.qoder/settings.local.json)",
        rel_path: ".qoder/settings.local.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "Qoder",
        label: "Qoder (.qoder/mcp.json)",
        rel_path: ".qoder/mcp.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "Agents",
        label: "Agents (.agents/mcp.json)",
        rel_path: ".agents/mcp.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "Cursor",
        label: "Cursor (.cursor/mcp.json)",
        rel_path: ".cursor/mcp.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "VS Code",
        label: "VS Code (.vscode/mcp.json)",
        rel_path: ".vscode/mcp.json",
        table_path: &["servers"],
    },
    ProjectJsonSourceSpec {
        client_name: "Gemini CLI",
        label: "Gemini CLI (.gemini/settings.json)",
        rel_path: ".gemini/settings.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "Windsurf",
        label: "Windsurf (.windsurf/mcp.json)",
        rel_path: ".windsurf/mcp.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "WorkBuddy",
        label: "WorkBuddy (.workbuddy/mcp.json)",
        rel_path: ".workbuddy/mcp.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "Kimi",
        label: "Kimi (.kimi/mcp.json)",
        rel_path: ".kimi/mcp.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "CodeBuddy",
        label: "CodeBuddy (.codebuddy/mcp.json)",
        rel_path: ".codebuddy/mcp.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "Kiro CLI",
        label: "Kiro CLI (.kiro/settings/mcp.json)",
        rel_path: ".kiro/settings/mcp.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "Trae",
        label: "Trae (.trae/mcp.json)",
        rel_path: ".trae/mcp.json",
        table_path: &["mcpServers"],
    },
    ProjectJsonSourceSpec {
        client_name: "DSH",
        label: "DSH (.dsh/mcp.json)",
        rel_path: ".dsh/mcp.json",
        table_path: &["mcpServers"],
    },
];

/// Finds a supported client specification by canonical client ID.
pub fn find_supported_client_spec(client_id: &str) -> Option<&'static SupportedClientConfigSpec> {
    SUPPORTED_CLIENT_SPECS
        .iter()
        .find(|spec| spec.id == client_id)
}

/// Resolves user-level target paths and scan labels for a supported client.
pub fn resolve_user_client_targets(
    client_id: &str,
    home_dir: &Path,
    app_data_dir: Option<&Path>,
) -> Vec<(&'static str, PathBuf)> {
    let Some(spec) = find_supported_client_spec(client_id) else {
        return Vec::new();
    };
    let Some(base_dir) = (match spec.base {
        UserConfigBase::Home => Some(home_dir),
        UserConfigBase::AppData => app_data_dir,
    }) else {
        return Vec::new();
    };
    let mut primary = base_dir.to_path_buf();
    for seg in spec.rel_path {
        primary.push(seg);
    }
    let mut out = vec![(spec.scan_label, primary)];
    if spec.id == "trae" {
        let cn_dir = base_dir.join("Trae CN");
        let cn = cn_dir.join("User").join("mcp.json");
        if cfg!(windows) || cn.exists() || cn_dir.exists() {
            out.push(("Trae CN (User)", cn));
        }
    }
    out
}

/// Extracts the clean client display name from a scan label (e.g. `"Trae CN (User)"` -> `"Trae CN"`).
pub(crate) fn extract_source_client_name(label: &str) -> String {
    let trimmed = label.trim();
    if let Some((head, _)) = trimmed.split_once('(') {
        let clean = head.trim();
        if !clean.is_empty() {
            return clean.to_string();
        }
    }
    trimmed.to_string()
}
