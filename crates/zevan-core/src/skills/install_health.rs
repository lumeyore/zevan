//! Skill installation health evaluation, global-vs-project scope conflict detection, and view resolution.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

use crate::{
    config::{ConfigSnapshot, SkillInstallMode},
    skills::{
        fs_links::{is_link_entry, link_points_to, paths_overlap},
        fs_util::compute_dir_content_hash,
        git_exclude::{
            GitTrackedIndex, is_target_in_exclude_set, load_git_exclude_lookup,
            load_git_tracked_index,
        },
        incremental_scan::physical_slot_key,
        presets::{SHARED_TARGET_ID, ScopePrecedence},
        registry::{
            ResolvedSkillTarget, SkillTargetKind, canonical_target_id,
            project_skill_locations_from_targets, resolve_skill_targets,
        },
    },
    store::{SkillInstallRecord, ZevanStore},
};

/// Runtime health status of a tracked skill installation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SkillInstallHealth {
    Ok,
    Stale,
    Broken,
}

impl SkillInstallHealth {
    /// Returns the wire/DTO identifier string.
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Stale => "stale",
            Self::Broken => "broken",
        }
    }
}

/// Global-vs-project scope precedence conflict for an active skill slug.
#[derive(Debug, Clone)]
pub(crate) struct SkillScopeConflict {
    pub scope_precedence: ScopePrecedence,
    pub conflicting_scope: &'static str,
}

/// Enriched installation status computed against live disk state.
#[derive(Debug, Clone)]
pub(crate) struct ResolvedSkillInstall {
    pub record: SkillInstallRecord,
    pub target_name: String,
    pub icon_id: String,
    pub reads_shared: bool,
    pub health: SkillInstallHealth,
    pub git_excluded: bool,
    pub git_tracked: bool,
    pub scope_conflict: Option<SkillScopeConflict>,
    pub shadow_warning: Option<String>,
}

/// Resolved project-relative skill scan root directory for a target client.
pub(crate) struct ProjectScanDir {
    pub client_id: String,
    pub client_name: String,
    pub icon_id: String,
    pub rel_dir: String,
    pub full_dir: PathBuf,
}

pub(crate) fn parse_install_mode(raw: &str) -> SkillInstallMode {
    if raw.trim().eq_ignore_ascii_case("copy") {
        SkillInstallMode::Copy
    } else {
        SkillInstallMode::Link
    }
}

pub(crate) fn mode_as_str(mode: SkillInstallMode) -> &'static str {
    match mode {
        SkillInstallMode::Link => "link",
        SkillInstallMode::Copy => "copy",
    }
}

/// Evaluates whether a tracked install record is healthy, stale, or broken on disk.
pub(crate) fn evaluate_install_health(
    record: &SkillInstallRecord,
    library_content_hash: &str,
    library_dir: &Path,
) -> SkillInstallHealth {
    evaluate_install_health_with_hash(record, library_content_hash, library_dir, None)
}

/// Evaluates tracked install health, reusing `known_disk_hash` in copy mode to avoid re-reading disk.
pub(crate) fn evaluate_install_health_with_hash(
    record: &SkillInstallRecord,
    library_content_hash: &str,
    library_dir: &Path,
    known_disk_hash: Option<&str>,
) -> SkillInstallHealth {
    let target = Path::new(&record.target_path);
    if !library_dir.is_dir() {
        return SkillInstallHealth::Broken;
    }
    if !target.exists() && !is_link_entry(target) {
        return SkillInstallHealth::Broken;
    }

    if parse_install_mode(&record.mode) == SkillInstallMode::Link {
        if is_link_entry(target) && link_points_to(target, library_dir) {
            return SkillInstallHealth::Ok;
        }
        return SkillInstallHealth::Broken;
    }

    if !target.is_dir() {
        return SkillInstallHealth::Broken;
    }
    if let Some(disk_hash) = known_disk_hash {
        return if disk_hash == library_content_hash {
            SkillInstallHealth::Ok
        } else {
            SkillInstallHealth::Stale
        };
    }
    match compute_dir_content_hash(target) {
        Ok(disk_hash) if disk_hash == library_content_hash => SkillInstallHealth::Ok,
        Ok(_) => SkillInstallHealth::Stale,
        Err(_) => SkillInstallHealth::Broken,
    }
}

/// Controls which projects probe Git tracked state and `.git/info/exclude` during scope indexing.
#[derive(Debug, Clone, Copy)]
pub(crate) enum GitProbeScope<'a> {
    None,
    Project(&'a str),
    Projects(&'a HashSet<String>),
    AllProjects,
}

impl GitProbeScope<'_> {
    fn includes_project(self, project_id: &str) -> bool {
        match self {
            Self::None => false,
            Self::Project(id) => id == project_id,
            Self::Projects(ids) => ids.contains(project_id),
            Self::AllProjects => true,
        }
    }
}

/// Pre-indexed physical directory slugs and Git exclude tables built once per listing/scan request.
pub(crate) struct SkillScopeIndex {
    global_roots: HashMap<String, PathBuf>,
    project_roots: HashMap<(String, String), PathBuf>,
    logical_to_physical: HashMap<PathBuf, String>,
    slugs_by_physical: HashMap<String, HashMap<String, String>>,
    project_excludes: HashMap<String, Option<(PathBuf, HashSet<String>)>>,
    project_tracked: HashMap<String, Option<GitTrackedIndex>>,
    #[cfg(test)]
    read_dir_count: usize,
}

impl SkillScopeIndex {
    /// Scans each unique physical global and project skill directory once for O(1) conflict and shadow lookups.
    pub(crate) fn build(
        targets: &[ResolvedSkillTarget],
        snapshot: &ConfigSnapshot,
        git_scope: GitProbeScope<'_>,
    ) -> Self {
        Self::build_until(targets, snapshot, git_scope, || false)
    }

    pub(super) fn build_until(
        targets: &[ResolvedSkillTarget],
        snapshot: &ConfigSnapshot,
        git_scope: GitProbeScope<'_>,
        cancelled: impl Fn() -> bool,
    ) -> Self {
        let mut index = Self {
            global_roots: HashMap::with_capacity(targets.len()),
            project_roots: HashMap::new(),
            logical_to_physical: HashMap::new(),
            slugs_by_physical: HashMap::new(),
            project_excludes: HashMap::new(),
            project_tracked: HashMap::new(),
            #[cfg(test)]
            read_dir_count: 0,
        };
        for t in targets {
            if cancelled() {
                return index;
            }
            index.index_root(&t.global_dir);
            index
                .global_roots
                .insert(t.id.clone(), t.global_dir.clone());
        }

        let mut rel_dirs: HashSet<String> = HashSet::new();
        rel_dirs.insert(".agents/skills".to_string());
        for t in targets {
            rel_dirs.insert(t.project_rel_dir.clone());
        }

        for (proj_id, proj_doc) in &snapshot.projects {
            if cancelled() {
                return index;
            }
            let root = Path::new(&proj_doc.data.root);
            if proj_doc.data.root.trim().is_empty() || !root.is_dir() {
                continue;
            }
            let probe_git = git_scope.includes_project(proj_id);
            let mut prefix_paths: Vec<PathBuf> = if probe_git {
                Vec::with_capacity(rel_dirs.len())
            } else {
                Vec::new()
            };
            for rel_dir in &rel_dirs {
                if cancelled() {
                    return index;
                }
                let mut dir = root.to_path_buf();
                for seg in rel_dir.split('/').filter(|s| !s.is_empty()) {
                    dir.push(seg);
                }
                index.index_root(&dir);
                index
                    .project_roots
                    .insert((proj_id.clone(), rel_dir.clone()), dir.clone());
                if probe_git {
                    prefix_paths.push(dir);
                }
            }
            if probe_git && !cancelled() {
                let prefix_refs: Vec<&Path> = prefix_paths.iter().map(PathBuf::as_path).collect();
                index
                    .project_tracked
                    .insert(proj_id.clone(), load_git_tracked_index(root, &prefix_refs));
                index
                    .project_excludes
                    .insert(proj_id.clone(), load_git_exclude_lookup(root));
            }
        }

        index
    }

    fn index_root(&mut self, root: &Path) {
        if self.logical_to_physical.contains_key(root) || !root.is_dir() {
            return;
        }
        let phys_key = physical_slot_key(root);
        self.logical_to_physical
            .insert(root.to_path_buf(), phys_key.clone());
        if self.slugs_by_physical.contains_key(&phys_key) {
            return;
        }
        #[cfg(test)]
        {
            self.read_dir_count += 1;
        }
        self.slugs_by_physical
            .insert(phys_key, collect_dir_skill_slug_map(root));
    }

    /// Resolves a skill directory path under `root` by lowercased slug without reading disk.
    pub(crate) fn find_slug_dir(&self, root: &Path, slug_lower: &str) -> Option<PathBuf> {
        let phys_key = self.logical_to_physical.get(root)?;
        let dir_name = self.slugs_by_physical.get(phys_key)?.get(slug_lower)?;
        Some(root.join(dir_name))
    }

    fn has_global_slug(&self, target_id: &str, slug_lower: &str) -> bool {
        self.global_roots
            .get(target_id)
            .and_then(|root| self.find_slug_dir(root, slug_lower))
            .is_some()
    }

    fn has_project_slug(&self, project_id: &str, rel_dir: &str, slug_lower: &str) -> bool {
        self.project_roots
            .get(&(project_id.to_string(), rel_dir.to_string()))
            .and_then(|root| self.find_slug_dir(root, slug_lower))
            .is_some()
    }

    pub(crate) fn is_project_target_excluded(&self, project_id: &str, target_path: &Path) -> bool {
        self.project_excludes
            .get(project_id)
            .and_then(|opt| opt.as_ref())
            .is_some_and(|(repo_root, lines)| {
                is_target_in_exclude_set(repo_root, lines, target_path)
            })
    }

    pub(crate) fn is_project_target_tracked(&self, project_id: &str, target_path: &Path) -> bool {
        self.project_tracked
            .get(project_id)
            .and_then(|opt| opt.as_ref())
            .is_some_and(|idx| idx.contains_target(target_path))
    }

    #[cfg(test)]
    pub(crate) fn read_dir_count(&self) -> usize {
        self.read_dir_count
    }
}

fn has_direct_skill_md(dir: &Path) -> bool {
    dir.join("SKILL.md").is_file() || dir.join("skill.md").is_file()
}

fn collect_dir_skill_slug_map(root: &Path) -> HashMap<String, String> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return HashMap::new();
    };
    let mut slugs: HashMap<String, String> = HashMap::new();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_file() {
            continue;
        }
        let p = entry.path();
        if (ft.is_dir() || p.is_dir())
            && has_direct_skill_md(&p)
            && let Some(name) = entry.file_name().to_str()
        {
            slugs
                .entry(name.to_ascii_lowercase())
                .and_modify(|existing| {
                    if name < existing.as_str() {
                        *existing = name.to_string();
                    }
                })
                .or_insert_with(|| name.to_string());
        }
    }
    slugs
}

/// Computes whether a skill slug collides between global and project scope using a prebuilt index.
pub(crate) fn detect_scope_conflict_with_index(
    targets: &[ResolvedSkillTarget],
    index: &SkillScopeIndex,
    snapshot: &ConfigSnapshot,
    target_kind: SkillTargetKind,
    target_id: &str,
    target_client_id: &str,
    slug: &str,
) -> Option<SkillScopeConflict> {
    let slug_lower = slug.trim().to_ascii_lowercase();
    if slug_lower.is_empty() {
        return None;
    }
    let in_shared_global = index.has_global_slug(SHARED_TARGET_ID, &slug_lower);

    match target_kind {
        SkillTargetKind::Project => {
            let eff_client = if target_client_id.trim().is_empty() {
                SHARED_TARGET_ID
            } else {
                canonical_target_id(target_client_id)
            };
            if eff_client == SHARED_TARGET_ID {
                let matching_client = targets.iter().find(|t| {
                    t.target_kind == SkillTargetKind::Client
                        && t.reads_project_universal
                        && (index.has_global_slug(&t.id, &slug_lower)
                            || (t.reads_global_universal && in_shared_global))
                });
                matching_client.map(|c| SkillScopeConflict {
                    scope_precedence: c.scope_precedence,
                    conflicting_scope: "global",
                })
            } else {
                let client = targets.iter().find(|t| t.id == eff_client)?;
                let in_global = index.has_global_slug(&client.id, &slug_lower)
                    || (client.reads_global_universal && in_shared_global);
                in_global.then_some(SkillScopeConflict {
                    scope_precedence: client.scope_precedence,
                    conflicting_scope: "global",
                })
            }
        }
        SkillTargetKind::Client => {
            let canon_id = canonical_target_id(target_id);
            let client = targets.iter().find(|t| t.id == canon_id)?;
            let in_project = snapshot.projects.keys().any(|pid| {
                index.has_project_slug(pid, &client.project_rel_dir, &slug_lower)
                    || (client.reads_project_universal
                        && index.has_project_slug(pid, ".agents/skills", &slug_lower))
            });
            in_project.then_some(SkillScopeConflict {
                scope_precedence: client.scope_precedence,
                conflicting_scope: "project",
            })
        }
        SkillTargetKind::Shared => {
            let conflict_client = targets.iter().find(|c| {
                c.target_kind == SkillTargetKind::Client
                    && c.reads_global_universal
                    && snapshot.projects.keys().any(|pid| {
                        index.has_project_slug(pid, &c.project_rel_dir, &slug_lower)
                            || (c.reads_project_universal
                                && index.has_project_slug(pid, ".agents/skills", &slug_lower))
                    })
            });
            conflict_client.map(|c| SkillScopeConflict {
                scope_precedence: c.scope_precedence,
                conflicting_scope: "project",
            })
        }
    }
}

/// Detects same-scope shadowing when a universal-reading client also has a client-specific copy of `slug`.
pub(crate) fn detect_same_scope_shadow_with_index(
    targets: &[ResolvedSkillTarget],
    index: &SkillScopeIndex,
    snapshot: &ConfigSnapshot,
    target_kind: SkillTargetKind,
    target_id: &str,
    target_client_id: &str,
    slug: &str,
) -> Option<String> {
    let slug_lower = slug.trim().to_ascii_lowercase();
    if slug_lower.is_empty() {
        return None;
    }
    let shared_global_dir = targets
        .iter()
        .find(|t| t.id == SHARED_TARGET_ID)
        .map(|t| t.global_dir.as_path());

    match target_kind {
        SkillTargetKind::Client => {
            let canon_id = canonical_target_id(target_id);
            let client = targets.iter().find(|t| t.id == canon_id)?;
            if !client.reads_global_universal {
                return None;
            }
            if shared_global_dir.is_some_and(|s| paths_overlap(&client.global_dir, s)) {
                return None;
            }
            if index.has_global_slug(&client.id, &slug_lower)
                && index.has_global_slug(SHARED_TARGET_ID, &slug_lower)
            {
                return Some(format!(
                    "Duplicate skill in shared directory (~/.agents/skills) alongside {}'s own folder; one may shadow the other.",
                    client.display_name
                ));
            }
            None
        }
        SkillTargetKind::Shared => {
            if !index.has_global_slug(SHARED_TARGET_ID, &slug_lower) {
                return None;
            }
            let colliding: Vec<&str> = targets
                .iter()
                .filter(|c| {
                    c.target_kind == SkillTargetKind::Client
                        && c.reads_global_universal
                        && shared_global_dir.is_none_or(|s| !paths_overlap(&c.global_dir, s))
                        && index.has_global_slug(&c.id, &slug_lower)
                })
                .map(|c| c.display_name.as_str())
                .collect();
            if colliding.is_empty() {
                None
            } else {
                Some(format!(
                    "Also installed in client-specific folders ({}), which may shadow shared (~/.agents/skills).",
                    colliding.join(", ")
                ))
            }
        }
        SkillTargetKind::Project => {
            let eff_client = if target_client_id.trim().is_empty() {
                SHARED_TARGET_ID
            } else {
                canonical_target_id(target_client_id)
            };
            let proj_root = snapshot
                .projects
                .get(target_id)
                .map(|p| PathBuf::from(&p.data.root));
            let same_rel_as_shared = |rel: &str| {
                rel == ".agents/skills"
                    || proj_root.as_ref().is_some_and(|root| {
                        paths_overlap(&root.join(rel), &root.join(".agents/skills"))
                    })
            };
            if eff_client == SHARED_TARGET_ID {
                if !index.has_project_slug(target_id, ".agents/skills", &slug_lower) {
                    return None;
                }
                let colliding: Vec<&str> = targets
                    .iter()
                    .filter(|c| {
                        c.target_kind == SkillTargetKind::Client
                            && c.reads_project_universal
                            && !same_rel_as_shared(&c.project_rel_dir)
                            && index.has_project_slug(target_id, &c.project_rel_dir, &slug_lower)
                    })
                    .map(|c| c.display_name.as_str())
                    .collect();
                if colliding.is_empty() {
                    None
                } else {
                    Some(format!(
                        "Also present in project client folders ({}), which may shadow .agents/skills.",
                        colliding.join(", ")
                    ))
                }
            } else {
                let client = targets.iter().find(|t| t.id == eff_client)?;
                if !client.reads_project_universal || same_rel_as_shared(&client.project_rel_dir) {
                    return None;
                }
                if index.has_project_slug(target_id, &client.project_rel_dir, &slug_lower)
                    && index.has_project_slug(target_id, ".agents/skills", &slug_lower)
                {
                    return Some(format!(
                        "Duplicate skill in project .agents/skills alongside {}'s own project folder; one may shadow the other.",
                        client.display_name
                    ));
                }
                None
            }
        }
    }
}

/// Builds an enriched runtime install view using pre-resolved targets, directory index, and explicit skill slug.
pub(crate) fn resolve_install_view_with_context(
    targets: &[ResolvedSkillTarget],
    scope_index: &SkillScopeIndex,
    snapshot: &ConfigSnapshot,
    record: SkillInstallRecord,
    slug: &str,
    library_content_hash: &str,
    library_dir: &Path,
) -> ResolvedSkillInstall {
    let health = evaluate_install_health(&record, library_content_hash, library_dir);
    let effective_slug = if slug.trim().is_empty() {
        library_dir
            .file_name()
            .and_then(|s| s.to_str())
            .or_else(|| {
                Path::new(&record.target_path)
                    .file_name()
                    .and_then(|s| s.to_str())
            })
            .unwrap_or("")
    } else {
        slug.trim()
    };
    let parsed_kind = SkillTargetKind::parse(&record.target_kind).ok();
    let scope_conflict = parsed_kind.and_then(|kind| {
        detect_scope_conflict_with_index(
            targets,
            scope_index,
            snapshot,
            kind,
            &record.target_id,
            &record.target_client_id,
            effective_slug,
        )
    });
    let shadow_warning = parsed_kind.and_then(|kind| {
        detect_same_scope_shadow_with_index(
            targets,
            scope_index,
            snapshot,
            kind,
            &record.target_id,
            &record.target_client_id,
            effective_slug,
        )
    });

    let (target_name, icon_id, reads_shared, git_excluded, git_tracked) = match parsed_kind {
        Some(SkillTargetKind::Shared) => {
            let meta = targets.iter().find(|t| t.id == SHARED_TARGET_ID);
            (
                meta.map(|m| m.display_name.clone())
                    .unwrap_or_else(|| "Shared Directory".to_string()),
                SHARED_TARGET_ID.to_string(),
                false,
                false,
                false,
            )
        }
        Some(SkillTargetKind::Client) => {
            let canon_id = canonical_target_id(&record.target_id);
            let meta = targets.iter().find(|t| t.id == canon_id);
            (
                meta.map(|m| m.display_name.clone())
                    .unwrap_or_else(|| canon_id.to_string()),
                meta.map(|m| m.icon_id.clone())
                    .unwrap_or_else(|| canon_id.to_string()),
                meta.is_some_and(|m| m.reads_shared),
                false,
                false,
            )
        }
        Some(SkillTargetKind::Project) => {
            let proj_name = snapshot
                .projects
                .get(&record.target_id)
                .map(|p| p.data.display_name(&record.target_id).to_string())
                .unwrap_or_else(|| record.target_id.clone());
            let tracked = scope_index
                .is_project_target_tracked(&record.target_id, Path::new(&record.target_path));
            let excluded = !tracked
                && scope_index
                    .is_project_target_excluded(&record.target_id, Path::new(&record.target_path));
            let canon_client = canonical_target_id(&record.target_client_id);
            let icon = if canon_client.is_empty() || canon_client == SHARED_TARGET_ID {
                "project".to_string()
            } else {
                canon_client.to_string()
            };
            (proj_name, icon, false, excluded, tracked)
        }
        None => (
            record.target_id.clone(),
            "custom".to_string(),
            false,
            false,
            false,
        ),
    };

    ResolvedSkillInstall {
        record,
        target_name,
        icon_id,
        reads_shared,
        health,
        git_excluded,
        git_tracked,
        scope_conflict,
        shadow_warning,
    }
}

/// Builds an enriched runtime install view for a single standalone install mutation.
pub(crate) fn resolve_install_view(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    home_dir: &Path,
    record: SkillInstallRecord,
    slug: &str,
    library_content_hash: &str,
    library_dir: &Path,
) -> ResolvedSkillInstall {
    let targets = resolve_skill_targets(store, home_dir).unwrap_or_default();
    let git_scope =
        if SkillTargetKind::parse(&record.target_kind).ok() == Some(SkillTargetKind::Project) {
            GitProbeScope::Project(&record.target_id)
        } else {
            GitProbeScope::None
        };
    let scope_index = SkillScopeIndex::build(&targets, snapshot, git_scope);
    resolve_install_view_with_context(
        &targets,
        &scope_index,
        snapshot,
        record,
        slug,
        library_content_hash,
        library_dir,
    )
}

/// Lists all project-relative skill directory paths from pre-resolved targets.
pub(crate) fn project_scan_dirs_from_targets(
    targets: &[ResolvedSkillTarget],
    project_root: &Path,
) -> Vec<ProjectScanDir> {
    project_skill_locations_from_targets(targets)
        .into_iter()
        .map(|(client_id, client_name, icon_id, rel_dir)| {
            let mut full_dir = project_root.to_path_buf();
            for seg in rel_dir.split('/').filter(|s| !s.is_empty()) {
                full_dir.push(seg);
            }
            ProjectScanDir {
                client_id,
                client_name,
                icon_id,
                rel_dir,
                full_dir,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::{AppConfig, ProjectManifest, VersionedDoc},
        skills::{fs_util::format_posix_path, git_exclude::update_git_info_exclude},
        store::SkillInstallRecord,
    };
    use indexmap::IndexMap;
    use std::fs;

    fn run_git(dir: &Path, args: &[&str]) -> bool {
        std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Tester")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "Tester")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    #[test]
    fn scope_index_probes_git_only_for_selected_projects_and_preserves_conflicts() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let home = tmp.path().join("home");
        let proj_a = tmp.path().join("proj-a");
        let proj_b = tmp.path().join("proj-b");
        fs::create_dir_all(proj_a.join(".agents/skills/alpha")).unwrap();
        fs::create_dir_all(proj_a.join(".agents/skills/gamma")).unwrap();
        fs::create_dir_all(proj_b.join(".agents/skills/beta")).unwrap();
        fs::write(
            proj_a.join(".agents/skills/alpha/SKILL.md"),
            "---\nname: alpha\n---\nA\n",
        )
        .unwrap();
        fs::write(
            proj_a.join(".agents/skills/gamma/SKILL.md"),
            "---\nname: gamma\n---\nG\n",
        )
        .unwrap();
        fs::write(
            proj_b.join(".agents/skills/beta/SKILL.md"),
            "---\nname: beta\n---\nB\n",
        )
        .unwrap();

        if !run_git(&proj_a, &["init"]) || !run_git(&proj_b, &["init"]) {
            return;
        }
        assert!(run_git(&proj_a, &["add", ".agents/skills/alpha/SKILL.md"]));
        assert!(run_git(&proj_a, &["commit", "-m", "track alpha"]));
        assert!(run_git(&proj_b, &["add", ".agents/skills/beta/SKILL.md"]));
        assert!(run_git(&proj_b, &["commit", "-m", "track beta"]));
        assert!(
            update_git_info_exclude(&proj_a, &proj_a.join(".agents/skills/gamma"), true).unwrap()
        );

        let mut projects = IndexMap::new();
        projects.insert(
            "proj-a".to_string(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Proj A".into(),
                    root: format_posix_path(&proj_a),
                    ..Default::default()
                },
                revision: "pa".into(),
            },
        );
        projects.insert(
            "proj-b".to_string(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Proj B".into(),
                    root: format_posix_path(&proj_b),
                    ..Default::default()
                },
                revision: "pb".into(),
            },
        );
        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "r1".into(),
            },
            global: VersionedDoc {
                data: Default::default(),
                revision: "g1".into(),
            },
            projects,
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        };
        let targets = resolve_skill_targets(&store, &home).unwrap();

        // Shared/client scope performs zero Git probes while keeping project slug conflicts intact
        let none_idx = SkillScopeIndex::build(&targets, &snap, GitProbeScope::None);
        assert!(none_idx.project_tracked.is_empty());
        assert!(none_idx.project_excludes.is_empty());
        assert!(
            detect_scope_conflict_with_index(
                &targets,
                &none_idx,
                &snap,
                SkillTargetKind::Shared,
                SHARED_TARGET_ID,
                "",
                "alpha",
            )
            .is_some()
        );

        // Single-project scope probes only `proj-a` and skips `proj-b`
        let proj_a_idx = SkillScopeIndex::build(&targets, &snap, GitProbeScope::Project("proj-a"));
        assert_eq!(proj_a_idx.project_tracked.len(), 1);
        assert!(proj_a_idx.project_tracked.contains_key("proj-a"));
        assert!(!proj_a_idx.project_tracked.contains_key("proj-b"));
        assert!(!proj_a_idx.project_excludes.contains_key("proj-b"));
        assert!(
            proj_a_idx.is_project_target_tracked("proj-a", &proj_a.join(".agents/skills/alpha"))
        );
        assert!(
            proj_a_idx.is_project_target_excluded("proj-a", &proj_a.join(".agents/skills/gamma"))
        );
        assert!(
            detect_scope_conflict_with_index(
                &targets,
                &proj_a_idx,
                &snap,
                SkillTargetKind::Shared,
                SHARED_TARGET_ID,
                "",
                "beta",
            )
            .is_some()
        );

        // `resolve_install_view` resolves tracked state accurately for project installs
        let lib_dir = tmp.path().join("lib/alpha");
        fs::create_dir_all(&lib_dir).unwrap();
        let proj_view = resolve_install_view(
            &store,
            &snap,
            &home,
            SkillInstallRecord {
                id: "inst-a".into(),
                skill_id: "sk-a".into(),
                target_kind: "project".into(),
                target_id: "proj-a".into(),
                target_client_id: SHARED_TARGET_ID.into(),
                target_path: format_posix_path(&proj_a.join(".agents/skills/alpha")),
                mode: "copy".into(),
                fallback_reason: None,
                content_hash: "h".into(),
                installed_at: 1,
            },
            "alpha",
            "h",
            &lib_dir,
        );
        assert!(proj_view.git_tracked);
        assert!(!proj_view.git_excluded);
    }
}
