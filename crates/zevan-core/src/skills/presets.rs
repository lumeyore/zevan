//! Built-in AI client skill presets, capability matrix, and environment path overrides.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::{fs_util::format_posix_path, registry::expand_user_dir_path};

/// Identifier of the cross-client shared skills directory (`~/.agents/skills`).
pub(crate) const SHARED_TARGET_ID: &str = "shared";

/// Default relative directory inside a project for shared agent skills.
pub(crate) const DEFAULT_SHARED_PROJECT_REL_DIR: &str = ".agents/skills";

/// Precedence order when the same skill exists in both global and project scope.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ScopePrecedence {
    UserOverProject,
    ProjectOverUser,
}

impl ScopePrecedence {
    /// Returns the wire-stable snake_case identifier.
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::UserOverProject => "user_over_project",
            Self::ProjectOverUser => "project_over_user",
        }
    }
}

/// Environment overrides affecting standard client skill directory resolution.
#[derive(Debug, Clone, Default)]
pub(crate) struct SkillTargetEnv {
    pub claude_config_dir: Option<PathBuf>,
    pub codex_home: Option<PathBuf>,
    pub xdg_config_home: Option<PathBuf>,
    pub app_data_dir: Option<PathBuf>,
    pub pi_coding_agent_dir: Option<PathBuf>,
}

impl SkillTargetEnv {
    /// Resolves standard environment variables only when running against the host user's real home dir.
    pub(crate) fn for_home_dir(home_dir: &Path) -> Self {
        let is_real_home = dirs::home_dir().is_some_and(|real| {
            format_posix_path(&real).eq_ignore_ascii_case(&format_posix_path(home_dir))
        });
        if !is_real_home {
            return Self::default();
        }
        Self::from_process(home_dir)
    }

    fn from_process(home_dir: &Path) -> Self {
        Self {
            claude_config_dir: read_env_dir("CLAUDE_CONFIG_DIR", home_dir),
            codex_home: read_env_dir("CODEX_HOME", home_dir),
            xdg_config_home: read_env_dir("XDG_CONFIG_HOME", home_dir),
            app_data_dir: dirs::config_dir(),
            pi_coding_agent_dir: read_env_dir("PI_CODING_AGENT_DIR", home_dir),
        }
    }
}

fn read_env_dir(var_name: &str, home_dir: &Path) -> Option<PathBuf> {
    let raw = std::env::var(var_name).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    expand_user_dir_path(trimmed, home_dir).ok()
}

/// Built-in static skill directory definition for a known AI client.
#[derive(Debug, Clone, Copy)]
pub(crate) struct BuiltinSkillClientSpec {
    pub id: &'static str,
    pub display_name: &'static str,
    pub icon_id: &'static str,
    pub global_rel: &'static [&'static str],
    pub project_rel: &'static str,
    pub reads_global_universal: bool,
    pub reads_project_universal: bool,
    pub junction_compatible: bool,
    pub scope_precedence: ScopePrecedence,
    pub description_budget_limit: Option<usize>,
    pub detect_markers: &'static [&'static str],
}

/// Canonical built-in AI client skill targets ordered by prominence.
pub(crate) const BUILTIN_SKILL_CLIENTS: &[BuiltinSkillClientSpec] = &[
    BuiltinSkillClientSpec {
        id: "claude-code",
        display_name: "Claude Code",
        icon_id: "claude-code",
        global_rel: &[".claude", "skills"],
        project_rel: ".claude/skills",
        reads_global_universal: false,
        reads_project_universal: false,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::UserOverProject,
        description_budget_limit: Some(15_000),
        detect_markers: &[".claude", ".claude.json"],
    },
    BuiltinSkillClientSpec {
        id: "codex",
        display_name: "Codex",
        icon_id: "codex",
        global_rel: &[".codex", "skills"],
        project_rel: ".codex/skills",
        reads_global_universal: true,
        reads_project_universal: true,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".codex"],
    },
    BuiltinSkillClientSpec {
        id: "antigravity",
        display_name: "Antigravity",
        icon_id: "antigravity",
        global_rel: &[".gemini", "config", "skills"],
        project_rel: ".agents/skills",
        reads_global_universal: false,
        reads_project_universal: true,
        junction_compatible: false,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[
            ".gemini/config",
            ".gemini/antigravity",
            ".gemini/antigravity-ide",
        ],
    },
    BuiltinSkillClientSpec {
        id: "cursor",
        display_name: "Cursor",
        icon_id: "cursor",
        global_rel: &[".cursor", "skills"],
        project_rel: ".cursor/skills",
        reads_global_universal: true,
        reads_project_universal: true,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".cursor"],
    },
    BuiltinSkillClientSpec {
        id: "opencode",
        display_name: "OpenCode",
        icon_id: "opencode",
        global_rel: &[".config", "opencode", "skills"],
        project_rel: ".opencode/skills",
        reads_global_universal: true,
        reads_project_universal: true,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".config/opencode"],
    },
    BuiltinSkillClientSpec {
        id: "dsh",
        display_name: "DSH",
        icon_id: "dsh",
        global_rel: &[".dsh", "skills"],
        project_rel: ".dsh/skills",
        reads_global_universal: false,
        reads_project_universal: false,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".dsh"],
    },
    BuiltinSkillClientSpec {
        id: "zcode",
        display_name: "ZCode",
        icon_id: "zcode",
        global_rel: &[".zcode", "skills"],
        project_rel: ".zcode/skills",
        reads_global_universal: false,
        reads_project_universal: false,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".zcode"],
    },
    BuiltinSkillClientSpec {
        id: "qoder",
        display_name: "Qoder",
        icon_id: "qoder",
        global_rel: &[".qoder", "skills"],
        project_rel: ".qoder/skills",
        reads_global_universal: false,
        reads_project_universal: false,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".qoder"],
    },
    BuiltinSkillClientSpec {
        id: "gemini-cli",
        display_name: "Gemini CLI",
        icon_id: "gemini-cli",
        global_rel: &[".gemini", "skills"],
        project_rel: ".gemini/skills",
        reads_global_universal: true,
        reads_project_universal: true,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".gemini/settings.json", ".gemini/skills"],
    },
    BuiltinSkillClientSpec {
        id: "workbuddy",
        display_name: "WorkBuddy",
        icon_id: "workbuddy",
        global_rel: &[".workbuddy", "skills"],
        project_rel: ".workbuddy/skills",
        reads_global_universal: false,
        reads_project_universal: false,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".workbuddy"],
    },
    BuiltinSkillClientSpec {
        id: "codebuddy",
        display_name: "CodeBuddy",
        icon_id: "codebuddy",
        global_rel: &[".codebuddy", "skills"],
        project_rel: ".codebuddy/skills",
        reads_global_universal: false,
        reads_project_universal: false,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".codebuddy"],
    },
    BuiltinSkillClientSpec {
        id: "kiro-cli",
        display_name: "Kiro CLI",
        icon_id: "kiro-cli",
        global_rel: &[".kiro", "skills"],
        project_rel: ".kiro/skills",
        reads_global_universal: false,
        reads_project_universal: false,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".kiro"],
    },
    BuiltinSkillClientSpec {
        id: "vscode",
        display_name: "VS Code",
        icon_id: "vscode",
        global_rel: &[".copilot", "skills"],
        project_rel: ".github/skills",
        reads_global_universal: true,
        reads_project_universal: true,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".vscode", ".copilot"],
    },
    BuiltinSkillClientSpec {
        id: "windsurf",
        display_name: "Windsurf",
        icon_id: "windsurf",
        global_rel: &[".codeium", "windsurf", "skills"],
        project_rel: ".windsurf/skills",
        reads_global_universal: false,
        reads_project_universal: false,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".codeium/windsurf"],
    },
    BuiltinSkillClientSpec {
        id: "cline",
        display_name: "Cline",
        icon_id: "cline",
        global_rel: &[".cline", "skills"],
        project_rel: ".clinerules/skills",
        reads_global_universal: true,
        reads_project_universal: true,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::UserOverProject,
        description_budget_limit: Some(12_000),
        detect_markers: &[".cline"],
    },
    BuiltinSkillClientSpec {
        id: "trae",
        display_name: "Trae",
        icon_id: "trae",
        global_rel: &[".trae", "skills"],
        project_rel: ".trae/skills",
        reads_global_universal: false,
        reads_project_universal: false,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".trae"],
    },
    BuiltinSkillClientSpec {
        id: "kimi",
        display_name: "Kimi",
        icon_id: "kimi",
        global_rel: &[".kimi", "skills"],
        project_rel: ".kimi/skills",
        reads_global_universal: true,
        reads_project_universal: true,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".kimi"],
    },
    BuiltinSkillClientSpec {
        id: "pi",
        display_name: "pi",
        icon_id: "pi",
        global_rel: &[".pi", "agent", "skills"],
        project_rel: ".pi/skills",
        reads_global_universal: true,
        reads_project_universal: true,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".pi"],
    },
    BuiltinSkillClientSpec {
        id: "zed",
        display_name: "Zed",
        icon_id: "zed",
        global_rel: &[".agents", "skills"],
        project_rel: ".agents/skills",
        reads_global_universal: true,
        reads_project_universal: true,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".config/zed"],
    },
    BuiltinSkillClientSpec {
        id: "roo-code",
        display_name: "Roo Code",
        icon_id: "roo-code",
        global_rel: &[".roo", "skills"],
        project_rel: ".roo/skills",
        reads_global_universal: false,
        reads_project_universal: false,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: Some(12_000),
        detect_markers: &[".roo"],
    },
];

/// Resolves the default global skills directory for a built-in client preset.
pub(crate) fn default_client_global_dir(
    spec: &BuiltinSkillClientSpec,
    home_dir: &Path,
    env: &SkillTargetEnv,
) -> PathBuf {
    match spec.id {
        "claude-code" => {
            if let Some(dir) = &env.claude_config_dir {
                return dir.join("skills");
            }
        }
        "codex" => {
            if let Some(dir) = &env.codex_home {
                return dir.join("skills");
            }
        }
        "opencode" => {
            if let Some(dir) = &env.xdg_config_home {
                return dir.join("opencode").join("skills");
            }
        }
        "pi" => {
            if let Some(dir) = &env.pi_coding_agent_dir {
                return dir.join("skills");
            }
        }
        _ => {}
    }
    let mut out = home_dir.to_path_buf();
    for seg in spec.global_rel {
        out.push(seg);
    }
    out
}

/// Returns whether a built-in client preset appears installed on this machine.
pub(crate) fn is_builtin_detected(
    spec: &BuiltinSkillClientSpec,
    home_dir: &Path,
    effective_global_dir: &Path,
    env: &SkillTargetEnv,
) -> bool {
    let shares_default_universal = spec.global_rel == [".agents", "skills"]
        && format_posix_path(effective_global_dir)
            .eq_ignore_ascii_case(&format_posix_path(&home_dir.join(".agents").join("skills")));
    if !shares_default_universal && effective_global_dir.exists() {
        return true;
    }
    if spec.id == "claude-code" && env.claude_config_dir.as_ref().is_some_and(|d| d.exists()) {
        return true;
    }
    if spec.id == "codex" && env.codex_home.as_ref().is_some_and(|d| d.exists()) {
        return true;
    }
    if spec.id == "opencode"
        && env
            .xdg_config_home
            .as_ref()
            .is_some_and(|d| d.join("opencode").exists())
    {
        return true;
    }
    if spec.id == "pi" && env.pi_coding_agent_dir.as_ref().is_some_and(|d| d.exists()) {
        return true;
    }
    if spec.id == "zed" {
        if cfg!(windows) {
            let zed_appdata = env
                .app_data_dir
                .as_ref()
                .map(|d| d.join("Zed"))
                .unwrap_or_else(|| home_dir.join("AppData").join("Roaming").join("Zed"));
            if zed_appdata.exists() {
                return true;
            }
        }
        if !cfg!(windows)
            && env
                .xdg_config_home
                .as_ref()
                .is_some_and(|d| d.join("zed").exists())
        {
            return true;
        }
    }
    spec.detect_markers.iter().any(|marker| {
        let mut target = home_dir.to_path_buf();
        for seg in marker.split('/') {
            target.push(seg);
        }
        target.exists()
    })
}
