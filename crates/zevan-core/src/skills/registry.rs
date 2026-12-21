//! Skill client registry, shared target resolution, and path override helpers.

use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use zevan_import::sanitize_slug_key;

use crate::{
    config::ConfigSnapshot,
    error::{ZevanError, ZevanResult},
    store::{SkillClientOverrideRecord, ZevanStore, now_unix_secs},
};

use super::{
    diagnostics::UniversalReadStatus,
    fs_links::{
        LinkProbeState, is_link_entry, paths_overlap, probe_dir_link_state, resolve_parent_symlinks,
    },
    fs_util::{format_posix_path, validate_safe_managed_dir},
    git_exclude::{cleanup_skill_install_paths, remove_untracked_skill_install, same_install_slot},
    presets::{
        BUILTIN_SKILL_CLIENTS, DEFAULT_SHARED_PROJECT_REL_DIR, SHARED_TARGET_ID, ScopePrecedence,
        SkillTargetEnv, default_client_global_dir, is_builtin_detected,
    },
};

/// Target kind for skill installation and scanning.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SkillTargetKind {
    Shared,
    Client,
    Project,
}

impl SkillTargetKind {
    /// Returns the database string representation.
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Shared => "shared",
            Self::Client => "client",
            Self::Project => "project",
        }
    }

    /// Parses a target kind string from DB or API payloads.
    pub(crate) fn parse(raw: &str) -> ZevanResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "shared" => Ok(Self::Shared),
            "client" => Ok(Self::Client),
            "project" => Ok(Self::Project),
            other => Err(ZevanError::Validation(format!(
                "unsupported skill target kind `{other}`"
            ))),
        }
    }
}

/// Resolved runtime skill client or shared directory descriptor.
#[derive(Debug, Clone)]
pub(crate) struct ResolvedSkillTarget {
    pub id: String,
    pub target_kind: SkillTargetKind,
    pub display_name: String,
    pub icon_id: String,
    pub is_custom: bool,
    pub reads_shared: bool,
    pub reads_global_universal: bool,
    pub reads_project_universal: bool,
    pub universal_read_status: UniversalReadStatus,
    pub junction_compatible: bool,
    pub scope_precedence: ScopePrecedence,
    pub description_budget_limit: Option<usize>,
    pub detected: bool,
    pub global_dir: PathBuf,
    pub default_global_dir: PathBuf,
    pub project_rel_dir: String,
    pub has_path_override: bool,
}

/// Request payload to update built-in/shared directory overrides or create a custom client.
#[derive(Debug, Clone)]
pub(crate) struct UpsertClientOverrideInput {
    pub id: Option<String>,
    pub display_name: Option<String>,
    pub global_dir: Option<String>,
    pub project_rel_dir: Option<String>,
    pub reads_shared: Option<bool>,
    pub reset_to_default: bool,
}

/// Resolves the user home directory or falls back to `fallback_root`.
pub(crate) fn resolve_user_home_dir(fallback_root: &Path) -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| fallback_root.to_path_buf())
}

/// Expands a leading `~` against `home_dir` and rejects non-absolute paths.
pub(crate) fn expand_user_dir_path(raw: &str, home_dir: &Path) -> ZevanResult<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ZevanError::Validation(
            "directory path cannot be empty".into(),
        ));
    }
    let expanded = if trimmed == "~" {
        home_dir.to_path_buf()
    } else if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        let mut out = home_dir.to_path_buf();
        for seg in rest.split(['/', '\\']).filter(|s| !s.is_empty()) {
            if seg == ".." {
                return Err(ZevanError::Validation(
                    "directory path cannot contain `..` segments".into(),
                ));
            }
            out.push(seg);
        }
        out
    } else {
        let p = PathBuf::from(trimmed);
        if !p.is_absolute() {
            return Err(ZevanError::Validation(format!(
                "global skill directory `{trimmed}` must be an absolute path or start with `~/`"
            )));
        }
        p
    };
    if expanded
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(ZevanError::Validation(
            "directory path cannot contain `..` segments".into(),
        ));
    }
    validate_safe_managed_dir(&expanded, Some(home_dir), None)?;
    Ok(expanded)
}

fn dirs_overlap_or_nest(a: &Path, b: &Path) -> bool {
    if paths_overlap(a, b) {
        return true;
    }
    let pa = format_posix_path(&resolve_parent_symlinks(a))
        .trim_end_matches('/')
        .to_string();
    let pb = format_posix_path(&resolve_parent_symlinks(b))
        .trim_end_matches('/')
        .to_string();
    let (na, nb) = if cfg!(any(windows, target_os = "macos")) {
        (pa.to_ascii_lowercase(), pb.to_ascii_lowercase())
    } else {
        (pa, pb)
    };
    na == nb || na.starts_with(&format!("{nb}/")) || nb.starts_with(&format!("{na}/"))
}

fn validate_managed_client_global_dir(
    expanded: &Path,
    home_dir: &Path,
    data_root: &Path,
    store_dir: &Path,
) -> ZevanResult<()> {
    validate_safe_managed_dir(expanded, Some(home_dir), Some(data_root))?;
    if dirs_overlap_or_nest(expanded, store_dir) {
        return Err(ZevanError::Validation(
            "client global skills directory cannot overlap with the central Zevan store directory"
                .into(),
        ));
    }
    Ok(())
}

/// Validates and normalizes a project-relative skill directory such as `.claude/skills`.
pub(crate) fn validate_project_rel_dir(raw: &str) -> ZevanResult<String> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return Err(ZevanError::Validation(
            "project skill relative directory cannot be empty".into(),
        ));
    }
    if trimmed.starts_with('/') || trimmed.starts_with('~') {
        return Err(ZevanError::Validation(
            "project skill directory must be relative to the project root".into(),
        ));
    }
    let stripped = trimmed.trim_end_matches('/');
    if stripped.is_empty() {
        return Err(ZevanError::Validation(
            "project skill relative directory cannot be empty".into(),
        ));
    }
    if stripped == "." || stripped.starts_with("./") || stripped.contains("/./") {
        return Err(ZevanError::Validation(format!(
            "invalid project relative directory `{raw}`"
        )));
    }
    let path = Path::new(stripped);
    if path.is_absolute() || path.has_root() {
        return Err(ZevanError::Validation(
            "project skill directory must be relative to the project root".into(),
        ));
    }
    let mut parts = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Normal(s) => {
                let text = s.to_str().ok_or_else(|| {
                    ZevanError::Validation("project directory must be valid UTF-8".into())
                })?;
                if text.trim().is_empty()
                    || text != text.trim()
                    || text == "."
                    || text == ".."
                    || text.ends_with('.')
                    || text.ends_with(' ')
                    || text.chars().any(|c| {
                        c.is_control() || matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|')
                    })
                {
                    return Err(ZevanError::Validation(format!(
                        "invalid project relative directory `{raw}`"
                    )));
                }
                parts.push(text);
            }
            Component::CurDir
            | Component::ParentDir
            | Component::RootDir
            | Component::Prefix(_) => {
                return Err(ZevanError::Validation(format!(
                    "invalid project relative directory `{raw}`"
                )));
            }
        }
    }
    if parts.is_empty() || parts[0].eq_ignore_ascii_case(".git") {
        return Err(ZevanError::Validation(format!(
            "invalid project relative directory `{raw}`"
        )));
    }
    Ok(parts.join("/"))
}

fn default_shared_global_dir(home_dir: &Path) -> PathBuf {
    home_dir.join(".agents").join("skills")
}

/// Maps deprecated preset client IDs to their canonical ID for stored record compatibility.
pub(crate) fn canonical_target_id(raw: &str) -> &str {
    match raw.trim() {
        "copilot" => "vscode",
        other => other,
    }
}

/// Authoritative OS directory-link classification for a skill root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TargetDirLinkInfo {
    pub is_dir_link: bool,
    pub aliased_to_target_id: Option<String>,
    pub status: &'static str,
}

/// Classifies a root directory link status from filesystem metadata without path-string guessing.
pub(crate) fn inspect_target_dir_link(
    root_dir: &Path,
    target_id: &str,
    all_targets: &[ResolvedSkillTarget],
) -> TargetDirLinkInfo {
    match probe_dir_link_state(root_dir) {
        LinkProbeState::OrdinaryOrMissing => TargetDirLinkInfo {
            is_dir_link: false,
            aliased_to_target_id: None,
            status: "none",
        },
        LinkProbeState::DanglingLink => TargetDirLinkInfo {
            is_dir_link: true,
            aliased_to_target_id: None,
            status: "dangling",
        },
        LinkProbeState::Unknown => TargetDirLinkInfo {
            is_dir_link: is_link_entry(root_dir),
            aliased_to_target_id: None,
            status: "unknown",
        },
        LinkProbeState::ValidLink => {
            let aliased = all_targets
                .iter()
                .find_map(|other| {
                    if other.id == target_id {
                        return None;
                    }
                    (other.target_kind == SkillTargetKind::Shared
                        && paths_overlap(root_dir, &other.global_dir))
                    .then_some(other.id.as_str())
                })
                .or_else(|| {
                    all_targets.iter().find_map(|other| {
                        if other.id == target_id || is_link_entry(&other.global_dir) {
                            return None;
                        }
                        paths_overlap(root_dir, &other.global_dir).then_some(other.id.as_str())
                    })
                })
                .map(str::to_string);
            let status = if aliased.as_deref() == Some(SHARED_TARGET_ID) {
                "shared_alias"
            } else {
                "linked"
            };
            TargetDirLinkInfo {
                is_dir_link: true,
                aliased_to_target_id: aliased,
                status,
            }
        }
    }
}

/// Resolves the shared directory and all built-in + custom client skill targets.
pub(crate) fn resolve_skill_targets(
    store: &ZevanStore,
    home_dir: &Path,
) -> ZevanResult<Vec<ResolvedSkillTarget>> {
    let env = SkillTargetEnv::for_home_dir(home_dir);
    resolve_skill_targets_with_env(store, home_dir, &env)
}

/// Resolves targets using explicit environment directory overrides.
pub(crate) fn resolve_skill_targets_with_env(
    store: &ZevanStore,
    home_dir: &Path,
    env: &SkillTargetEnv,
) -> ZevanResult<Vec<ResolvedSkillTarget>> {
    let overrides = store.list_skill_client_overrides()?;
    let override_map: HashMap<&str, &SkillClientOverrideRecord> =
        overrides.iter().map(|r| (r.id.as_str(), r)).collect();

    let mut targets = Vec::with_capacity(1 + BUILTIN_SKILL_CLIENTS.len() + overrides.len());

    let shared_default = default_shared_global_dir(home_dir);
    let shared_ovr = override_map.get(SHARED_TARGET_ID).copied();
    let shared_global = shared_ovr
        .and_then(|o| o.global_dir.as_deref())
        .and_then(|raw| expand_user_dir_path(raw, home_dir).ok())
        .unwrap_or_else(|| shared_default.clone());
    let shared_project_rel = shared_ovr
        .and_then(|o| o.project_rel_dir.as_deref())
        .and_then(|raw| validate_project_rel_dir(raw).ok())
        .unwrap_or_else(|| DEFAULT_SHARED_PROJECT_REL_DIR.to_string());

    targets.push(ResolvedSkillTarget {
        id: SHARED_TARGET_ID.to_string(),
        target_kind: SkillTargetKind::Shared,
        display_name: "Shared Directory".to_string(),
        icon_id: SHARED_TARGET_ID.to_string(),
        is_custom: false,
        reads_shared: false,
        reads_global_universal: false,
        reads_project_universal: true,
        universal_read_status: UniversalReadStatus::DedicatedDirectory,
        junction_compatible: true,
        scope_precedence: ScopePrecedence::ProjectOverUser,
        description_budget_limit: None,
        detected: shared_global.exists(),
        has_path_override: shared_ovr
            .is_some_and(|o| o.global_dir.is_some() || o.project_rel_dir.is_some()),
        global_dir: shared_global,
        default_global_dir: shared_default,
        project_rel_dir: shared_project_rel,
    });

    let mut seen_ids: HashSet<String> = HashSet::from([SHARED_TARGET_ID.to_string()]);
    for spec in BUILTIN_SKILL_CLIENTS {
        seen_ids.insert(spec.id.to_string());
        let ovr = override_map.get(spec.id).copied().or_else(|| {
            (spec.id == "vscode")
                .then(|| {
                    override_map
                        .get("copilot")
                        .copied()
                        .filter(|o| !o.is_custom)
                })
                .flatten()
        });
        let default_global = default_client_global_dir(spec, home_dir, env);
        let global_dir = ovr
            .and_then(|o| o.global_dir.as_deref())
            .and_then(|raw| expand_user_dir_path(raw, home_dir).ok())
            .unwrap_or_else(|| default_global.clone());
        let project_rel_dir = ovr
            .and_then(|o| o.project_rel_dir.as_deref())
            .and_then(|raw| validate_project_rel_dir(raw).ok())
            .unwrap_or_else(|| spec.project_rel.to_string());
        let reads_global_universal = ovr
            .and_then(|o| o.reads_shared)
            .unwrap_or(spec.reads_global_universal);
        let display_name = ovr
            .and_then(|o| o.display_name.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(spec.display_name)
            .to_string();

        let universal_read_status = if reads_global_universal {
            UniversalReadStatus::ConfirmedReader
        } else {
            UniversalReadStatus::DedicatedDirectory
        };
        targets.push(ResolvedSkillTarget {
            id: spec.id.to_string(),
            target_kind: SkillTargetKind::Client,
            display_name,
            icon_id: spec.icon_id.to_string(),
            is_custom: false,
            reads_shared: reads_global_universal,
            reads_global_universal,
            reads_project_universal: spec.reads_project_universal,
            universal_read_status,
            junction_compatible: spec.junction_compatible,
            scope_precedence: spec.scope_precedence,
            description_budget_limit: spec.description_budget_limit,
            detected: is_builtin_detected(spec, home_dir, &global_dir, env),
            has_path_override: ovr.is_some_and(|o| {
                o.global_dir.is_some() || o.project_rel_dir.is_some() || o.reads_shared.is_some()
            }),
            global_dir,
            default_global_dir: default_global,
            project_rel_dir,
        });
    }

    for rec in overrides {
        if !rec.is_custom || seen_ids.contains(&rec.id) {
            continue;
        }
        let Some(raw_global) = rec.global_dir.as_deref() else {
            continue;
        };
        let Ok(global_dir) = expand_user_dir_path(raw_global, home_dir) else {
            continue;
        };
        let project_rel_dir = rec
            .project_rel_dir
            .as_deref()
            .and_then(|raw| validate_project_rel_dir(raw).ok())
            .unwrap_or_else(|| DEFAULT_SHARED_PROJECT_REL_DIR.to_string());
        let display_name = rec
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&rec.id)
            .to_string();
        let reads_global_universal = rec.reads_shared.unwrap_or(false);
        let universal_read_status = match rec.reads_shared {
            Some(true) => UniversalReadStatus::ConfirmedReader,
            Some(false) => UniversalReadStatus::DedicatedDirectory,
            None => UniversalReadStatus::Unknown,
        };
        targets.push(ResolvedSkillTarget {
            id: rec.id.clone(),
            target_kind: SkillTargetKind::Client,
            display_name,
            icon_id: "custom".to_string(),
            is_custom: true,
            reads_shared: reads_global_universal,
            reads_global_universal,
            reads_project_universal: project_rel_dir == DEFAULT_SHARED_PROJECT_REL_DIR,
            universal_read_status,
            junction_compatible: true,
            scope_precedence: ScopePrecedence::ProjectOverUser,
            description_budget_limit: Some(12_000),
            detected: global_dir.exists(),
            has_path_override: true,
            default_global_dir: global_dir.clone(),
            global_dir,
            project_rel_dir,
        });
    }

    Ok(targets)
}

/// Finds a single resolved target (`shared` or client ID).
pub(crate) fn find_skill_target(
    store: &ZevanStore,
    home_dir: &Path,
    target_id: &str,
) -> ZevanResult<ResolvedSkillTarget> {
    let trimmed = canonical_target_id(target_id);
    resolve_skill_targets(store, home_dir)?
        .into_iter()
        .find(|t| t.id == trimmed)
        .ok_or_else(|| ZevanError::NotFound(format!("unknown skill client target `{trimmed}`")))
}

fn reconcile_superseded_global_installs(
    store: &ZevanStore,
    target_id: &str,
    new_global_dir: &Path,
) -> ZevanResult<()> {
    let all_installs = store.list_all_skill_installs()?;
    let superseded: Vec<_> = all_installs
        .iter()
        .filter(|inst| {
            let matches_target = if target_id == SHARED_TARGET_ID {
                inst.target_kind == SkillTargetKind::Shared.as_str()
            } else {
                inst.target_kind == SkillTargetKind::Client.as_str()
                    && (inst.target_id == target_id
                        || (target_id == "vscode" && inst.target_id == "copilot"))
            };
            if !matches_target {
                return false;
            }
            let tp = Path::new(&inst.target_path);
            !tp.parent()
                .is_some_and(|parent| paths_overlap(parent, new_global_dir))
        })
        .cloned()
        .collect();
    if superseded.is_empty() {
        return Ok(());
    }
    let removed_ids: HashSet<&str> = superseded.iter().map(|i| i.id.as_str()).collect();
    for inst in &superseded {
        let target_path = Path::new(&inst.target_path);
        let shared_by_other = all_installs.iter().any(|other| {
            !removed_ids.contains(other.id.as_str())
                && same_install_slot(Path::new(&other.target_path), target_path)
        });
        if !shared_by_other {
            remove_untracked_skill_install(None, target_path)?;
        }
    }
    for inst in &superseded {
        store.delete_skill_install(&inst.id)?;
    }
    Ok(())
}

/// Updates an existing target override or creates a new custom client target.
pub(crate) fn upsert_client_override(
    store: &ZevanStore,
    home_dir: &Path,
    data_root: &Path,
    store_dir: &Path,
    input: UpsertClientOverrideInput,
) -> ZevanResult<ResolvedSkillTarget> {
    store.ensure_writable()?;
    let existing_overrides = store.list_skill_client_overrides()?;
    let requested_id = input
        .id
        .as_deref()
        .map(canonical_target_id)
        .filter(|s| !s.is_empty());

    if let Some(id) = requested_id {
        let is_builtin = id == SHARED_TARGET_ID || BUILTIN_SKILL_CLIENTS.iter().any(|c| c.id == id);
        let existing_custom = existing_overrides
            .iter()
            .find(|r| r.id == id && r.is_custom);
        if !is_builtin && existing_custom.is_none() {
            return Err(ZevanError::NotFound(format!(
                "unknown skill client target `{id}`"
            )));
        }

        let prev_global = find_skill_target(store, home_dir, id)
            .ok()
            .map(|t| t.global_dir);

        if input.reset_to_default {
            if !is_builtin {
                return Err(ZevanError::Validation(
                    "custom skill clients cannot reset to built-in defaults".into(),
                ));
            }
            store.delete_skill_client_override(id)?;
            if id == "vscode" {
                let _ = store.delete_skill_client_override("copilot");
            }
            let reset_target = find_skill_target(store, home_dir, id)?;
            if prev_global
                .as_deref()
                .is_some_and(|old| !paths_overlap(old, &reset_target.global_dir))
            {
                reconcile_superseded_global_installs(store, id, &reset_target.global_dir)?;
            }
            return Ok(reset_target);
        }

        let prev = existing_overrides.iter().find(|r| r.id == id);
        let global_dir = match input.global_dir.as_deref().map(str::trim) {
            Some("") => {
                if existing_custom.is_some() {
                    return Err(ZevanError::Validation(
                        "custom client global directory cannot be empty".into(),
                    ));
                }
                None
            }
            Some(raw) => {
                let expanded = expand_user_dir_path(raw, home_dir)?;
                validate_managed_client_global_dir(&expanded, home_dir, data_root, store_dir)?;
                Some(format_posix_path(&expanded))
            }
            None => prev.and_then(|p| p.global_dir.clone()),
        };
        let project_rel_dir = match input.project_rel_dir.as_deref().map(str::trim) {
            Some("") => None,
            Some(raw) => Some(validate_project_rel_dir(raw)?),
            None => prev.and_then(|p| p.project_rel_dir.clone()),
        };
        let display_name = input
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| prev.and_then(|p| p.display_name.clone()));
        let reads_shared = input
            .reads_shared
            .or_else(|| prev.and_then(|p| p.reads_shared));

        store.upsert_skill_client_override(&SkillClientOverrideRecord {
            id: id.to_string(),
            display_name,
            is_custom: existing_custom.is_some(),
            global_dir,
            project_rel_dir,
            reads_shared,
            updated_at: now_unix_secs(),
        })?;
        let updated = find_skill_target(store, home_dir, id)?;
        if prev_global
            .as_deref()
            .is_some_and(|old| !paths_overlap(old, &updated.global_dir))
        {
            reconcile_superseded_global_installs(store, id, &updated.global_dir)?;
        }
        return Ok(updated);
    }

    let name = input
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ZevanError::Validation("custom client display name is required".into()))?;
    let raw_global = input
        .global_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ZevanError::Validation("custom client global directory is required".into())
        })?;
    let expanded_global = expand_user_dir_path(raw_global, home_dir)?;
    validate_managed_client_global_dir(&expanded_global, home_dir, data_root, store_dir)?;
    let global_str = format_posix_path(&expanded_global);
    let project_rel_dir = match input.project_rel_dir.as_deref().map(str::trim) {
        Some(raw) if !raw.is_empty() => Some(validate_project_rel_dir(raw)?),
        _ => Some(DEFAULT_SHARED_PROJECT_REL_DIR.to_string()),
    };

    let base_slug = sanitize_slug_key(name);
    let mut slug = if base_slug.is_empty() {
        "custom-client".to_string()
    } else if base_slug.starts_with("custom-") {
        base_slug
    } else {
        format!("custom-{base_slug}")
    };
    let existing_ids: HashSet<String> = resolve_skill_targets(store, home_dir)?
        .into_iter()
        .map(|t| t.id)
        .collect();
    if existing_ids.contains(&slug) {
        let mut idx = 2usize;
        while existing_ids.contains(&format!("{slug}-{idx}")) {
            idx += 1;
        }
        slug = format!("{slug}-{idx}");
    }

    store.upsert_skill_client_override(&SkillClientOverrideRecord {
        id: slug.clone(),
        display_name: Some(name.to_string()),
        is_custom: true,
        global_dir: Some(global_str),
        project_rel_dir,
        reads_shared: input.reads_shared,
        updated_at: now_unix_secs(),
    })?;
    find_skill_target(store, home_dir, &slug)
}

/// Deletes a user-defined custom client and cleans up its unshared installs and `.git/info/exclude` entries.
pub(crate) fn delete_custom_client(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    client_id: &str,
) -> ZevanResult<()> {
    store.ensure_writable()?;
    let trimmed = client_id.trim();
    let rec = store
        .list_skill_client_overrides()?
        .into_iter()
        .find(|r| r.id == trimmed)
        .ok_or_else(|| {
            ZevanError::NotFound(format!("custom skill client `{trimmed}` not found"))
        })?;
    if !rec.is_custom {
        return Err(ZevanError::Validation(format!(
            "built-in client `{trimmed}` cannot be deleted"
        )));
    }

    let all_installs = store.list_all_skill_installs()?;
    let target_installs: Vec<_> = all_installs
        .iter()
        .filter(|inst| {
            (inst.target_kind == SkillTargetKind::Client.as_str() && inst.target_id == trimmed)
                || (inst.target_kind == SkillTargetKind::Project.as_str()
                    && inst.target_client_id == trimmed)
        })
        .collect();
    cleanup_skill_install_paths(store, snapshot, &target_installs, &all_installs, None)?;

    store.delete_skill_installs_for_client(trimmed)?;
    store.delete_skill_client_override(trimmed)?;
    Ok(())
}

/// Extracts effective project skill directory tuples from pre-resolved targets.
pub(crate) fn project_skill_locations_from_targets(
    targets: &[ResolvedSkillTarget],
) -> Vec<(String, String, String, String)> {
    let mut seen = HashSet::new();
    targets
        .iter()
        .filter(|target| seen.insert(target.project_rel_dir.clone()))
        .map(|t| {
            (
                t.id.clone(),
                t.display_name.clone(),
                t.icon_id.clone(),
                t.project_rel_dir.clone(),
            )
        })
        .collect()
}

#[cfg(test)]
mod tests;
