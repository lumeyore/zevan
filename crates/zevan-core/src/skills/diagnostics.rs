//! Universal directory read-status summaries, structured shadow diagnostics, project origins, and Git exclude reports.

use std::{
    fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use crate::{
    config::ConfigSnapshot,
    skills::{
        fs_links::{paths_overlap, resolve_parent_symlinks},
        fs_util::format_posix_path,
        git_exclude::{
            GitRepoProbe, git_exclude_pattern, inspect_git_repo_dir, is_install_target_git_tracked,
            is_target_in_exclude_set, load_git_exclude_lookup,
        },
        install_health::SkillScopeIndex,
        presets::{SHARED_TARGET_ID, ScopePrecedence},
        registry::{ResolvedSkillTarget, SkillTargetKind, canonical_target_id},
    },
};

/// Tri-state declaration of whether a client reads the universal skills directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum UniversalReadStatus {
    ConfirmedReader,
    DedicatedDirectory,
    Unknown,
}

impl UniversalReadStatus {
    /// Returns the wire-stable snake_case status identifier.
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::ConfirmedReader => "confirmed_reader",
            Self::DedicatedDirectory => "dedicated_directory",
            Self::Unknown => "unknown",
        }
    }
}

/// Client descriptor grouped under the universal skills directory summary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct UniversalClientEntry {
    pub id: String,
    pub display_name: String,
    pub icon_id: String,
    pub detected: bool,
    pub is_custom: bool,
    pub has_path_override: bool,
    pub global_dir: String,
    pub status: UniversalReadStatus,
}

/// Summary of the shared universal directory and which clients read, isolate, or have unknown status.
#[derive(Debug, Clone)]
pub(crate) struct UniversalDirectorySummary {
    pub shared_dir: String,
    pub default_shared_dir: String,
    pub has_path_override: bool,
    pub directory_exists: bool,
    pub confirmed_readers: Vec<UniversalClientEntry>,
    pub dedicated_clients: Vec<UniversalClientEntry>,
    pub unknown_clients: Vec<UniversalClientEntry>,
}

/// Builds a universal-directory explanation grouping clients into confirmed readers, dedicated dirs, and unknown status.
pub(crate) fn summarize_universal_directory(
    targets: &[ResolvedSkillTarget],
) -> UniversalDirectorySummary {
    let shared = targets
        .iter()
        .find(|t| t.target_kind == SkillTargetKind::Shared);
    let shared_dir = shared
        .map(|t| format_posix_path(&t.global_dir))
        .unwrap_or_default();
    let default_shared_dir = shared
        .map(|t| format_posix_path(&t.default_global_dir))
        .unwrap_or_default();
    let has_path_override = shared.is_some_and(|t| t.has_path_override);
    let directory_exists = shared.is_some_and(|t| t.global_dir.is_dir());

    let mut confirmed_readers = Vec::new();
    let mut dedicated_clients = Vec::new();
    let mut unknown_clients = Vec::new();

    for target in targets {
        if target.target_kind != SkillTargetKind::Client {
            continue;
        }
        let entry = UniversalClientEntry {
            id: target.id.clone(),
            display_name: target.display_name.clone(),
            icon_id: target.icon_id.clone(),
            detected: target.detected,
            is_custom: target.is_custom,
            has_path_override: target.has_path_override,
            global_dir: format_posix_path(&target.global_dir),
            status: target.universal_read_status,
        };
        match target.universal_read_status {
            UniversalReadStatus::ConfirmedReader => confirmed_readers.push(entry),
            UniversalReadStatus::DedicatedDirectory => dedicated_clients.push(entry),
            UniversalReadStatus::Unknown => unknown_clients.push(entry),
        }
    }

    UniversalDirectorySummary {
        shared_dir,
        default_shared_dir,
        has_path_override,
        directory_exists,
        confirmed_readers,
        dedicated_clients,
        unknown_clients,
    }
}

/// Category of skill shadowing collision between two active directories.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ShadowDiagnosticKind {
    SameScopeSharedCollision,
    CrossScopeGlobalVsProject,
}

impl ShadowDiagnosticKind {
    /// Returns the wire-stable snake_case diagnostic kind identifier.
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::SameScopeSharedCollision => "same_scope_shared_collision",
            Self::CrossScopeGlobalVsProject => "cross_scope_global_vs_project",
        }
    }
}

/// Whether the client's precedence order between two colliding copies is known.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PrecedenceCertainty {
    Confirmed,
    Uncertain,
}

impl PrecedenceCertainty {
    /// Returns the wire-stable snake_case certainty identifier.
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Confirmed => "confirmed",
            Self::Uncertain => "uncertain",
        }
    }
}

/// Indicates which side loads first when precedence is confirmed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ShadowPreferredSide {
    Current,
    Competing,
}

impl ShadowPreferredSide {
    /// Returns the wire-stable snake_case preferred-side identifier.
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Competing => "competing",
        }
    }
}

/// Structured shadowing diagnostic pointing to the affected client, competing path, and load-order certainty.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SkillShadowDiagnostic {
    pub kind: ShadowDiagnosticKind,
    pub affected_client_id: String,
    pub affected_client_name: String,
    pub current_path: String,
    pub competing_path: String,
    pub competing_scope: String,
    pub precedence_certainty: PrecedenceCertainty,
    pub preferred_side: Option<ShadowPreferredSide>,
    pub scope_precedence: Option<ScopePrecedence>,
}

#[cfg(test)]
fn find_slug_dir_in_root(root: &Path, slug_lower: &str) -> Option<PathBuf> {
    let entries = fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir()
            && entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.eq_ignore_ascii_case(slug_lower))
            && crate::skills::fs_util::find_skill_md_path(&path).is_some()
        {
            return Some(path);
        }
    }
    None
}

fn join_rel_dir(base: &Path, rel_dir: &str) -> PathBuf {
    let mut out = base.to_path_buf();
    for seg in rel_dir.split('/').filter(|s| !s.is_empty()) {
        out.push(seg);
    }
    out
}

fn resolve_cross_scope_certainty(
    client: &ResolvedSkillTarget,
    current_is_project: bool,
) -> (
    PrecedenceCertainty,
    Option<ShadowPreferredSide>,
    Option<ScopePrecedence>,
) {
    if client.is_custom {
        return (PrecedenceCertainty::Uncertain, None, None);
    }
    let preferred =
        match (client.scope_precedence, current_is_project) {
            (ScopePrecedence::ProjectOverUser, true)
            | (ScopePrecedence::UserOverProject, false) => ShadowPreferredSide::Current,
            (ScopePrecedence::ProjectOverUser, false)
            | (ScopePrecedence::UserOverProject, true) => ShadowPreferredSide::Competing,
        };
    (
        PrecedenceCertainty::Confirmed,
        Some(preferred),
        Some(client.scope_precedence),
    )
}

/// Query parameters for diagnosing skill shadowing at a concrete on-disk location.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ShadowDiagnosisQuery<'a> {
    pub target_kind: SkillTargetKind,
    pub target_id: &'a str,
    pub target_client_id: &'a str,
    pub current_path: &'a Path,
    pub slug: &'a str,
}

/// Computes structured shadowing and precedence diagnostics for a concrete skill location.
#[cfg(test)]
pub(crate) fn diagnose_skill_shadowing(
    targets: &[ResolvedSkillTarget],
    snapshot: &ConfigSnapshot,
    query: ShadowDiagnosisQuery<'_>,
) -> Vec<SkillShadowDiagnostic> {
    diagnose_skill_shadowing_inner(targets, snapshot, query, find_slug_dir_in_root)
}

/// Computes structured shadowing diagnostics reusing a prebuilt `SkillScopeIndex` without extra disk reads.
pub(crate) fn diagnose_skill_shadowing_with_scope_index(
    targets: &[ResolvedSkillTarget],
    snapshot: &ConfigSnapshot,
    index: &SkillScopeIndex,
    query: ShadowDiagnosisQuery<'_>,
) -> Vec<SkillShadowDiagnostic> {
    diagnose_skill_shadowing_inner(targets, snapshot, query, |root, slug| {
        index.find_slug_dir(root, slug)
    })
}

fn build_shadow_diag(
    client: &ResolvedSkillTarget,
    current_path: &str,
    competing_path: &Path,
    competing_scope: &str,
    cross_scope_current_is_project: Option<bool>,
) -> SkillShadowDiagnostic {
    let (kind, certainty, preferred, precedence) = match cross_scope_current_is_project {
        Some(is_project) => {
            let (c, p, s) = resolve_cross_scope_certainty(client, is_project);
            (ShadowDiagnosticKind::CrossScopeGlobalVsProject, c, p, s)
        }
        None => (
            ShadowDiagnosticKind::SameScopeSharedCollision,
            PrecedenceCertainty::Uncertain,
            None,
            None,
        ),
    };
    SkillShadowDiagnostic {
        kind,
        affected_client_id: client.id.clone(),
        affected_client_name: client.display_name.clone(),
        current_path: current_path.to_string(),
        competing_path: format_posix_path(competing_path),
        competing_scope: competing_scope.to_string(),
        precedence_certainty: certainty,
        preferred_side: preferred,
        scope_precedence: precedence,
    }
}

fn push_project_cross_scope_diags<F>(
    out: &mut Vec<SkillShadowDiagnostic>,
    client: &ResolvedSkillTarget,
    snapshot: &ConfigSnapshot,
    current_path: &Path,
    current_posix: &str,
    slug_lower: &str,
    find_slug: &mut F,
) where
    F: FnMut(&Path, &str) -> Option<PathBuf>,
{
    for proj_doc in snapshot.projects.values() {
        let root = Path::new(&proj_doc.data.root);
        if proj_doc.data.root.trim().is_empty() || !root.is_dir() {
            continue;
        }
        let client_proj_dir = join_rel_dir(root, &client.project_rel_dir);
        let shared_proj_dir = join_rel_dir(root, ".agents/skills");
        let competing = find_slug(&client_proj_dir, slug_lower).or_else(|| {
            client
                .reads_project_universal
                .then(|| find_slug(&shared_proj_dir, slug_lower))
                .flatten()
        });
        if let Some(comp_path) = competing
            && !paths_overlap(current_path, &comp_path)
        {
            out.push(build_shadow_diag(
                client,
                current_posix,
                &comp_path,
                "project",
                Some(false),
            ));
        }
    }
}

fn diagnose_skill_shadowing_inner<F>(
    targets: &[ResolvedSkillTarget],
    snapshot: &ConfigSnapshot,
    query: ShadowDiagnosisQuery<'_>,
    mut find_slug: F,
) -> Vec<SkillShadowDiagnostic>
where
    F: FnMut(&Path, &str) -> Option<PathBuf>,
{
    let ShadowDiagnosisQuery {
        target_kind,
        target_id,
        target_client_id,
        current_path,
        slug,
    } = query;
    let slug_lower = slug.trim().to_ascii_lowercase();
    if slug_lower.is_empty() {
        return Vec::new();
    }
    let current_posix = format_posix_path(current_path);
    let shared_target = targets
        .iter()
        .find(|t| t.target_kind == SkillTargetKind::Shared);
    let shared_global_slug = shared_target.and_then(|s| find_slug(&s.global_dir, &slug_lower));

    let mut out = Vec::new();

    match target_kind {
        SkillTargetKind::Client => {
            let canon_id = canonical_target_id(target_id);
            let Some(client) = targets.iter().find(|t| t.id == canon_id) else {
                return out;
            };
            if client.reads_global_universal
                && let Some(shared_copy) = &shared_global_slug
                && !paths_overlap(current_path, shared_copy)
            {
                out.push(build_shadow_diag(
                    client,
                    &current_posix,
                    shared_copy,
                    "shared",
                    None,
                ));
            }
            push_project_cross_scope_diags(
                &mut out,
                client,
                snapshot,
                current_path,
                &current_posix,
                &slug_lower,
                &mut find_slug,
            );
        }
        SkillTargetKind::Shared => {
            for client in targets
                .iter()
                .filter(|c| c.target_kind == SkillTargetKind::Client && c.reads_global_universal)
            {
                if let Some(client_copy) = find_slug(&client.global_dir, &slug_lower)
                    && !paths_overlap(current_path, &client_copy)
                {
                    out.push(build_shadow_diag(
                        client,
                        &current_posix,
                        &client_copy,
                        "client",
                        None,
                    ));
                }
                push_project_cross_scope_diags(
                    &mut out,
                    client,
                    snapshot,
                    current_path,
                    &current_posix,
                    &slug_lower,
                    &mut find_slug,
                );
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
            let affected_clients: Vec<&ResolvedSkillTarget> = if eff_client == SHARED_TARGET_ID {
                targets
                    .iter()
                    .filter(|c| {
                        c.target_kind == SkillTargetKind::Client && c.reads_project_universal
                    })
                    .collect()
            } else {
                targets.iter().filter(|c| c.id == eff_client).collect()
            };

            for client in affected_clients {
                if let Some(root) = proj_root.as_deref() {
                    let (comp_dir, scope) = if eff_client == SHARED_TARGET_ID {
                        (Some(join_rel_dir(root, &client.project_rel_dir)), "client")
                    } else if client.reads_project_universal {
                        (Some(join_rel_dir(root, ".agents/skills")), "shared")
                    } else {
                        (None, "")
                    };
                    if let Some(dir) = comp_dir
                        && let Some(comp_path) = find_slug(&dir, &slug_lower)
                        && !paths_overlap(current_path, &comp_path)
                    {
                        out.push(build_shadow_diag(
                            client,
                            &current_posix,
                            &comp_path,
                            scope,
                            None,
                        ));
                    }
                }

                let global_competing = find_slug(&client.global_dir, &slug_lower).or_else(|| {
                    client
                        .reads_global_universal
                        .then(|| shared_global_slug.clone())
                        .flatten()
                });
                if let Some(comp_path) = global_competing
                    && !paths_overlap(current_path, &comp_path)
                {
                    out.push(build_shadow_diag(
                        client,
                        &current_posix,
                        &comp_path,
                        "global",
                        Some(true),
                    ));
                }
            }
        }
    }

    out
}

/// Reliable origin classification for a skill discovered inside a project directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ProjectSkillOrigin {
    ProjectNative,
    LibraryInstalled,
    LocalAdded,
    Unknown,
}

impl ProjectSkillOrigin {
    /// Returns the wire-stable snake_case origin identifier.
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::ProjectNative => "project_native",
            Self::LibraryInstalled => "library_installed",
            Self::LocalAdded => "local_added",
            Self::Unknown => "unknown",
        }
    }
}

/// Reliable signals gathered for a project skill entry to determine its origin without guessing.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ProjectOriginSignals {
    pub git_tracked: bool,
    pub has_managed_install_record: bool,
    pub links_to_library: bool,
    pub git_excluded: bool,
    pub has_recognized_source_metadata: bool,
    pub links_outside_project: bool,
}

/// Classifies a project skill's origin strictly from reliable records, falling back to `Unknown`.
pub(crate) fn classify_project_skill_origin(signals: ProjectOriginSignals) -> ProjectSkillOrigin {
    if signals.git_tracked {
        return ProjectSkillOrigin::ProjectNative;
    }
    if signals.has_managed_install_record || signals.links_to_library {
        return ProjectSkillOrigin::LibraryInstalled;
    }
    if signals.git_excluded
        || signals.has_recognized_source_metadata
        || signals.links_outside_project
    {
        return ProjectSkillOrigin::LocalAdded;
    }
    ProjectSkillOrigin::Unknown
}

/// Returns whether a symlink target resolves outside `project_root`.
pub(crate) fn link_resolves_outside_project(project_root: &Path, entry_path: &Path) -> bool {
    let Ok(canon_proj) = fs::canonicalize(project_root) else {
        return false;
    };
    let Ok(canon_entry) = fs::canonicalize(entry_path) else {
        return false;
    };
    !canon_entry.starts_with(&canon_proj)
}

/// Explicit status of local `.git/info/exclude` protection for a project skill target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum GitExcludeState {
    Applied,
    TrackedByGit,
    NotGitRepo,
    Disabled,
    Failed,
}

impl GitExcludeState {
    /// Returns the wire-stable snake_case state identifier.
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Applied => "applied",
            Self::TrackedByGit => "tracked_by_git",
            Self::NotGitRepo => "not_git_repo",
            Self::Disabled => "disabled",
            Self::Failed => "failed",
        }
    }
}

/// Detailed report governing when the UI may show the local-only Git exclude notice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProjectGitExcludeReport {
    pub state: GitExcludeState,
    pub show_local_only_hint: bool,
    pub exclude_file_path: Option<String>,
    pub exclude_pattern: Option<String>,
    pub failure_reason: Option<String>,
}

fn check_exclude_file_writability(exclude_file: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(exclude_file) {
        if meta.is_dir() {
            return Err("Git exclude path is a directory".into());
        }
        if meta.permissions().readonly() {
            return Err("Git exclude file is read-only".into());
        }
    } else if let Some(parent) = exclude_file.parent()
        && let Ok(meta) = fs::symlink_metadata(parent)
        && !meta.is_dir()
    {
        return Err("Git info path is not a directory".into());
    }
    Ok(())
}

/// Probes the current post-install or live Git exclude state for a project skill path.
pub(crate) fn probe_project_git_exclude_state(
    project_root: &Path,
    target_path: &Path,
    git_exclude_enabled: bool,
) -> ProjectGitExcludeReport {
    probe_git_exclude_inner(project_root, target_path, git_exclude_enabled, false, None)
}

/// Previews the expected Git exclude state before installing a skill into a project.
pub(crate) fn preview_project_git_exclude_state(
    project_root: &Path,
    target_path: &Path,
    git_exclude_enabled: bool,
) -> ProjectGitExcludeReport {
    probe_git_exclude_inner(project_root, target_path, git_exclude_enabled, true, None)
}

fn git_exclude_report(
    state: GitExcludeState,
    exclude_file_path: Option<String>,
    exclude_pattern: Option<String>,
    failure_reason: Option<String>,
) -> ProjectGitExcludeReport {
    ProjectGitExcludeReport {
        show_local_only_hint: state == GitExcludeState::Applied,
        state,
        exclude_file_path,
        exclude_pattern,
        failure_reason,
    }
}

pub(crate) fn probe_git_exclude_inner(
    project_root: &Path,
    target_path: &Path,
    git_exclude_enabled: bool,
    preview_mode: bool,
    cache: Option<&mut super::git_exclude::TrackedReadCache>,
) -> ProjectGitExcludeReport {
    let (repo_root, common_dir) = match inspect_git_repo_dir(project_root) {
        GitRepoProbe::NotRepo => {
            return git_exclude_report(GitExcludeState::NotGitRepo, None, None, None);
        }
        GitRepoProbe::Broken { repo_root, reason } => {
            return git_exclude_report(
                GitExcludeState::Failed,
                Some(format_posix_path(&repo_root.join(".git"))),
                None,
                Some(reason),
            );
        }
        GitRepoProbe::Found {
            repo_root,
            common_dir,
        } => (repo_root, common_dir),
    };

    let exclude_file = resolve_parent_symlinks(&common_dir.join("info").join("exclude"));
    let exclude_file_str = Some(format_posix_path(&exclude_file));
    let pattern = git_exclude_pattern(&repo_root, target_path);

    let tracked = match cache {
        Some(cache) => cache.contains(project_root, target_path),
        None => is_install_target_git_tracked(Some(project_root), target_path),
    };
    match tracked {
        Ok(true) => {
            return git_exclude_report(
                GitExcludeState::TrackedByGit,
                exclude_file_str,
                pattern,
                None,
            );
        }
        Err(err) => {
            return git_exclude_report(
                GitExcludeState::Failed,
                exclude_file_str,
                pattern,
                Some(err.to_string()),
            );
        }
        Ok(false) => {}
    }

    if !git_exclude_enabled {
        return git_exclude_report(GitExcludeState::Disabled, exclude_file_str, pattern, None);
    }
    if let Err(reason) = check_exclude_file_writability(&exclude_file) {
        return git_exclude_report(
            GitExcludeState::Failed,
            exclude_file_str,
            pattern,
            Some(reason),
        );
    }
    if pattern.is_none() {
        return git_exclude_report(
            GitExcludeState::Failed,
            exclude_file_str,
            None,
            Some("target path is outside the enclosing Git repository".into()),
        );
    }
    if preview_mode
        || load_git_exclude_lookup(project_root)
            .is_some_and(|(root, lines)| is_target_in_exclude_set(&root, &lines, target_path))
    {
        return git_exclude_report(GitExcludeState::Applied, exclude_file_str, pattern, None);
    }
    git_exclude_report(
        GitExcludeState::Failed,
        exclude_file_str,
        pattern,
        Some("Git exclude rule is missing from .git/info/exclude".into()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::{AppConfig, ProjectManifest, VersionedDoc},
        skills::{
            git_exclude::update_git_info_exclude,
            registry::{UpsertClientOverrideInput, resolve_skill_targets, upsert_client_override},
        },
        store::ZevanStore,
    };
    use indexmap::IndexMap;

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
    fn universal_directory_summary_distinguishes_confirmed_dedicated_and_unknown_without_dir_false_positive()
     {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let home = tmp.path().join("home");
        let data_root = tmp.path().join("data");
        let store_dir = tmp.path().join("store");
        fs::create_dir_all(home.join(".agents/skills")).unwrap();

        upsert_client_override(
            &store,
            &home,
            &data_root,
            &store_dir,
            UpsertClientOverrideInput {
                id: None,
                display_name: Some("My Custom Agent".into()),
                global_dir: Some(format_posix_path(&home.join(".my-agent/skills"))),
                project_rel_dir: None,
                reads_shared: None,
                reset_to_default: false,
            },
        )
        .unwrap();

        let targets = resolve_skill_targets(&store, &home).unwrap();
        let summary = summarize_universal_directory(&targets);
        assert!(summary.directory_exists);
        assert!(summary.confirmed_readers.iter().any(|c| c.id == "codex"));
        assert!(
            summary
                .dedicated_clients
                .iter()
                .any(|c| c.id == "claude-code")
        );
        assert!(
            summary
                .unknown_clients
                .iter()
                .any(|c| c.display_name == "My Custom Agent")
        );
        // Existing `~/.agents/skills` alone must not mark Zed or Codex as detected
        let zed = summary
            .confirmed_readers
            .iter()
            .find(|c| c.id == "zed")
            .unwrap();
        assert!(!zed.detected);
        let codex = summary
            .confirmed_readers
            .iter()
            .find(|c| c.id == "codex")
            .unwrap();
        assert!(!codex.detected);
    }

    #[test]
    fn shadow_diagnostics_identify_paths_and_mark_uncertain_load_order() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let home = tmp.path().join("home");
        let proj_root = tmp.path().join("proj");

        let shared_skill = home.join(".agents/skills/review");
        let codex_skill = home.join(".codex/skills/review");
        let proj_skill = proj_root.join(".agents/skills/review");
        for dir in [&shared_skill, &codex_skill, &proj_skill] {
            fs::create_dir_all(dir).unwrap();
            fs::write(dir.join("SKILL.md"), "---\nname: review\n---\nBody\n").unwrap();
        }

        let mut projects = IndexMap::new();
        projects.insert(
            "p1".into(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Proj 1".into(),
                    root: format_posix_path(&proj_root),
                    ..Default::default()
                },
                revision: "1".into(),
            },
        );
        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "1".into(),
            },
            global: VersionedDoc {
                data: Default::default(),
                revision: "1".into(),
            },
            projects,
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        };
        let targets = resolve_skill_targets(&store, &home).unwrap();
        let diags = diagnose_skill_shadowing(
            &targets,
            &snap,
            ShadowDiagnosisQuery {
                target_kind: SkillTargetKind::Client,
                target_id: "codex",
                target_client_id: "",
                current_path: &codex_skill,
                slug: "review",
            },
        );

        let same_scope = diags
            .iter()
            .find(|d| d.kind == ShadowDiagnosticKind::SameScopeSharedCollision)
            .unwrap();
        assert_eq!(same_scope.affected_client_id, "codex");
        assert_eq!(same_scope.competing_path, format_posix_path(&shared_skill));
        assert_eq!(
            same_scope.precedence_certainty,
            PrecedenceCertainty::Uncertain
        );
        assert!(same_scope.preferred_side.is_none());

        let cross_scope = diags
            .iter()
            .find(|d| d.kind == ShadowDiagnosticKind::CrossScopeGlobalVsProject)
            .unwrap();
        assert_eq!(cross_scope.affected_client_id, "codex");
        assert_eq!(cross_scope.competing_path, format_posix_path(&proj_skill));
        assert_eq!(
            cross_scope.precedence_certainty,
            PrecedenceCertainty::Confirmed
        );
        assert_eq!(
            cross_scope.preferred_side,
            Some(ShadowPreferredSide::Competing)
        );
    }

    #[test]
    fn project_origin_classification_separates_all_four_states() {
        assert_eq!(
            classify_project_skill_origin(ProjectOriginSignals {
                git_tracked: true,
                has_managed_install_record: true,
                links_to_library: false,
                git_excluded: false,
                has_recognized_source_metadata: false,
                links_outside_project: false,
            }),
            ProjectSkillOrigin::ProjectNative
        );
        assert_eq!(
            classify_project_skill_origin(ProjectOriginSignals {
                git_tracked: false,
                has_managed_install_record: true,
                links_to_library: false,
                git_excluded: true,
                has_recognized_source_metadata: false,
                links_outside_project: false,
            }),
            ProjectSkillOrigin::LibraryInstalled
        );
        assert_eq!(
            classify_project_skill_origin(ProjectOriginSignals {
                git_tracked: false,
                has_managed_install_record: false,
                links_to_library: false,
                git_excluded: true,
                has_recognized_source_metadata: false,
                links_outside_project: false,
            }),
            ProjectSkillOrigin::LocalAdded
        );
        assert_eq!(
            classify_project_skill_origin(ProjectOriginSignals {
                git_tracked: false,
                has_managed_install_record: false,
                links_to_library: false,
                git_excluded: false,
                has_recognized_source_metadata: false,
                links_outside_project: false,
            }),
            ProjectSkillOrigin::Unknown
        );
    }

    #[test]
    fn git_exclude_report_covers_non_repo_tracked_untracked_and_failure() {
        let tmp = tempfile::tempdir().unwrap();

        let non_repo = tmp.path().join("plain");
        let non_repo_target = non_repo.join(".agents/skills/demo");
        fs::create_dir_all(&non_repo_target).unwrap();
        let r_non = probe_project_git_exclude_state(&non_repo, &non_repo_target, true);
        assert_eq!(r_non.state, GitExcludeState::NotGitRepo);
        assert!(!r_non.show_local_only_hint);

        let broken_repo = tmp.path().join("broken");
        fs::create_dir_all(&broken_repo).unwrap();
        fs::write(broken_repo.join(".git"), "gitdir: ./missing-git-dir\n").unwrap();
        let r_broken = probe_project_git_exclude_state(
            &broken_repo,
            &broken_repo.join(".agents/skills/a"),
            true,
        );
        assert_eq!(r_broken.state, GitExcludeState::Failed);
        assert!(!r_broken.show_local_only_hint);
        assert!(r_broken.failure_reason.is_some());

        let repo = tmp.path().join("repo");
        let tracked = repo.join(".agents/skills/native");
        let untracked = repo.join(".agents/skills/local");
        fs::create_dir_all(&tracked).unwrap();
        fs::create_dir_all(&untracked).unwrap();
        fs::write(tracked.join("SKILL.md"), "---\nname: native\n---\nN\n").unwrap();
        fs::write(untracked.join("SKILL.md"), "---\nname: local\n---\nL\n").unwrap();
        if !run_git(&repo, &["init"]) {
            return;
        }
        assert!(run_git(&repo, &["add", ".agents/skills/native/SKILL.md"]));
        assert!(run_git(&repo, &["commit", "-m", "track native"]));

        let r_tracked = probe_project_git_exclude_state(&repo, &tracked, true);
        assert_eq!(r_tracked.state, GitExcludeState::TrackedByGit);
        assert!(!r_tracked.show_local_only_hint);

        // Before exclude is written, post-install probe reports failure rather than false success
        let r_missing = probe_project_git_exclude_state(&repo, &untracked, true);
        assert_eq!(r_missing.state, GitExcludeState::Failed);
        assert!(!r_missing.show_local_only_hint);

        // After exclude is written, post-install probe reports Applied and enables the hint
        assert!(update_git_info_exclude(&repo, &untracked, true).unwrap());
        let r_applied = probe_project_git_exclude_state(&repo, &untracked, true);
        assert_eq!(r_applied.state, GitExcludeState::Applied);
        assert!(r_applied.show_local_only_hint);

        let r_disabled = probe_project_git_exclude_state(&repo, &untracked, false);
        assert_eq!(r_disabled.state, GitExcludeState::Disabled);
        assert!(!r_disabled.show_local_only_hint);
    }

    #[test]
    fn shadow_index_matches_direct_diagnosis_and_scans_each_physical_root_once() {
        use crate::{config::SkillInstallMode, skills::fs_links::install_skill_target};

        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let home = tmp.path().join("home");
        let proj1 = tmp.path().join("proj1");
        let proj2 = tmp.path().join("proj2");

        let shared_skill = home.join(".agents/skills/demo");
        let codex_skill = home.join(".codex/skills/demo");
        let proj1_skill = proj1.join(".agents/skills/demo");
        let proj2_claude_skill = proj2.join(".claude/skills/demo");
        for dir in [
            &shared_skill,
            &codex_skill,
            &proj1_skill,
            &proj2_claude_skill,
        ] {
            fs::create_dir_all(dir).unwrap();
            fs::write(dir.join("SKILL.md"), "---\nname: demo\n---\nBody\n").unwrap();
        }
        // Alias cursor global root to shared root when directory links are supported
        let cursor_root = home.join(".cursor/skills");
        let (alias_mode, _) = install_skill_target(
            &home.join(".agents/skills"),
            &cursor_root,
            SkillInstallMode::Link,
            true,
        )
        .unwrap();

        let mut projects = IndexMap::new();
        for (id, root) in [("p1", &proj1), ("p2", &proj2)] {
            projects.insert(
                id.to_string(),
                VersionedDoc {
                    data: ProjectManifest {
                        name: id.to_string(),
                        root: format_posix_path(root),
                        ..Default::default()
                    },
                    revision: "1".into(),
                },
            );
        }
        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "1".into(),
            },
            global: VersionedDoc {
                data: Default::default(),
                revision: "1".into(),
            },
            projects,
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        };

        let targets = resolve_skill_targets(&store, &home).unwrap();
        let index = SkillScopeIndex::build(
            &targets,
            &snap,
            crate::skills::install_health::GitProbeScope::None,
        );
        let expected_unique_physical_roots = if alias_mode == SkillInstallMode::Link {
            4
        } else {
            5
        };
        assert_eq!(index.read_dir_count(), expected_unique_physical_roots);

        let queries = [
            ShadowDiagnosisQuery {
                target_kind: SkillTargetKind::Shared,
                target_id: "shared",
                target_client_id: "",
                current_path: &shared_skill,
                slug: "demo",
            },
            ShadowDiagnosisQuery {
                target_kind: SkillTargetKind::Client,
                target_id: "codex",
                target_client_id: "",
                current_path: &codex_skill,
                slug: "demo",
            },
            ShadowDiagnosisQuery {
                target_kind: SkillTargetKind::Project,
                target_id: "p1",
                target_client_id: "shared",
                current_path: &proj1_skill,
                slug: "demo",
            },
            ShadowDiagnosisQuery {
                target_kind: SkillTargetKind::Project,
                target_id: "p2",
                target_client_id: "claude-code",
                current_path: &proj2_claude_skill,
                slug: "demo",
            },
        ];

        for query in queries {
            let direct = diagnose_skill_shadowing(&targets, &snap, query);
            let indexed = diagnose_skill_shadowing_with_scope_index(&targets, &snap, &index, query);
            assert_eq!(indexed, direct);
        }
        assert_eq!(index.read_dir_count(), expected_unique_physical_roots);
    }
}
