//! Full-machine skill scanner, same-name conflict coordinator, drift resolver, and safe unmanaged actions.

mod counts;
pub(crate) use counts::project_skill_counts;
mod adopt_groups;
mod adopt_scan;
mod unmanaged_probe;

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

pub(super) use self::adopt_groups::scan_adopt_groups_for_dir_names;
pub(crate) use self::adopt_groups::scan_all_for_adopt;
use self::adopt_scan::{
    ParallelScanMode, RawPhysicalDirEntry, entry_mtime_secs, materialize_entry_from_raw,
    scan_physical_roots_parallel,
};
pub(crate) use self::unmanaged_probe::{
    UnmanagedSkillLocation, probe_unmanaged_locations_for_skill,
};
pub(super) use crate::skills::catalog::{
    ScanEntryCache, ScanRootContext, ScannedSummaryCache, ScannedTreeCache, SummaryScanTier,
    collect_external_skill_summary_tiered, has_skill_md_fast,
};
use crate::{
    config::ConfigSnapshot,
    error::{ZevanError, ZevanResult},
    skills::{
        diagnostics::SkillShadowDiagnostic,
        diff::SkillFileDiff,
        frontmatter::SkillSecurityWarning,
        fs_links::{
            detect_junction_redirection, fold_practical_nfc_case_insensitive, is_link_entry,
            resolve_parent_symlinks, resolve_slot_path,
        },
        fs_util::{format_posix_path, resolve_skill_payload_dir},
        git_exclude::same_install_slot,
        incremental_scan::physical_slot_key,
        install_health::{
            GitProbeScope, SkillScopeConflict, SkillScopeIndex, project_scan_dirs_from_targets,
        },
        presets::SHARED_TARGET_ID,
        registry::{
            ResolvedSkillTarget, SkillTargetKind, canonical_target_id, inspect_target_dir_link,
            resolve_skill_targets,
        },
    },
    store::{SkillInstallRecord, SkillRecord, ZevanStore},
};

/// Known skill scan root directory descriptor.
#[derive(Debug, Clone)]
pub(crate) struct SkillScanRoot {
    pub target_kind: SkillTargetKind,
    pub target_id: String,
    pub target_client_id: String,
    pub target_name: String,
    pub icon_id: String,
    pub root_dir: PathBuf,
    pub project_rel_dir: Option<String>,
}

/// Discovered entry inside a global, client, or project skill root.
#[derive(Debug, Clone)]
pub(crate) struct ScannedInstalledEntry {
    pub dir_name: String,
    pub display_name: String,
    pub description: String,
    pub target_kind: SkillTargetKind,
    pub target_id: String,
    pub target_client_id: String,
    pub target_name: String,
    pub icon_id: String,
    pub path: String,
    pub is_link: bool,
    pub is_dangling_link: bool,
    pub link_target: Option<String>,
    pub canonical_path: Option<String>,
    pub links_to_library: bool,
    pub content_hash: String,
    pub semantic_hash: Option<String>,
    pub file_count: usize,
    pub total_bytes: u64,
    pub mtime_secs: i64,
    pub updated_at: Option<String>,
    pub is_managed: bool,
    pub install_id: Option<String>,
    pub install_mode: Option<String>,
    pub library_skill_id: Option<String>,
    pub library_skill_note: Option<String>,
    pub library_matches_content: Option<bool>,
    pub status: String,
    pub has_library_conflict: bool,
    pub git_excluded: bool,
    pub git_tracked: bool,
    pub scope_conflict: Option<SkillScopeConflict>,
    pub shadow_warning: Option<String>,
    pub shadow_diagnostics: Vec<SkillShadowDiagnostic>,
    pub warnings: Vec<SkillSecurityWarning>,
}

/// Conflict resolution variant preview with diffs against baseline.
#[derive(Debug, Clone)]
pub(crate) struct ScanConflictVariant {
    pub content_hash: String,
    pub sample_path: String,
    pub display_name: String,
    pub description: String,
    pub occurrences: Vec<ScannedInstalledEntry>,
    pub diffs_from_baseline: Vec<SkillFileDiff>,
    pub warnings: Vec<SkillSecurityWarning>,
}

/// Deduplicated scan group sharing one `dir_name`.
#[derive(Debug, Clone)]
pub(crate) struct ScannedSkillGroup {
    pub dir_name: String,
    pub has_conflict: bool,
    pub existing_library_skill_ids: Vec<String>,
    pub variants: Vec<ScanConflictVariant>,
}

/// Complete client or shared directory view returned for the installed explorer.
#[derive(Debug, Clone)]
pub(crate) struct ClientInstalledView {
    pub target_id: String,
    pub target_kind: SkillTargetKind,
    pub display_name: String,
    pub icon_id: String,
    pub root_dir: String,
    pub entries: Vec<ScannedInstalledEntry>,
    pub description_char_total: usize,
    pub description_budget_soft_limit: Option<usize>,
    pub description_budget_exceeded: bool,
    pub is_dir_link: bool,
    pub aliased_to_target_id: Option<String>,
    pub dir_link_status: String,
}

/// Complete registered project skills view including NTFS junction redirection banner metadata.
#[derive(Debug, Clone)]
pub(crate) struct ProjectSkillsView {
    pub project_id: String,
    pub project_name: String,
    pub project_root: String,
    pub primary_skills_dir: String,
    pub junction_redirection: Option<(String, String)>,
    pub entries: Vec<ScannedInstalledEntry>,
}

fn build_global_roots_from_targets(targets: &[ResolvedSkillTarget]) -> Vec<SkillScanRoot> {
    targets
        .iter()
        .map(|t| SkillScanRoot {
            target_kind: t.target_kind,
            target_id: t.id.clone(),
            target_client_id: String::new(),
            target_name: t.display_name.clone(),
            icon_id: t.icon_id.clone(),
            root_dir: t.global_dir.clone(),
            project_rel_dir: None,
        })
        .collect()
}

fn push_project_roots_for_doc(
    targets: &[ResolvedSkillTarget],
    proj_id: &str,
    proj_doc: &crate::config::VersionedDoc<crate::config::ProjectManifest>,
    out: &mut Vec<SkillScanRoot>,
) {
    let proj_root = PathBuf::from(&proj_doc.data.root);
    if proj_doc.data.root.trim().is_empty() || !proj_root.is_dir() {
        return;
    }
    let proj_name = proj_doc.data.display_name(proj_id).to_string();
    let scan_dirs = project_scan_dirs_from_targets(targets, &proj_root);
    let mut seen = HashSet::new();
    for dir in scan_dirs {
        if !seen.insert(resolve_parent_symlinks(&dir.full_dir)) {
            continue;
        }
        let display = if dir.client_id == SHARED_TARGET_ID {
            proj_name.clone()
        } else {
            format!("{proj_name} ({})", dir.client_name)
        };
        out.push(SkillScanRoot {
            target_kind: SkillTargetKind::Project,
            target_id: proj_id.to_string(),
            target_client_id: dir.client_id,
            target_name: display,
            icon_id: dir.icon_id,
            root_dir: dir.full_dir,
            project_rel_dir: Some(dir.rel_dir),
        });
    }
}

fn build_project_roots_from_targets(
    targets: &[ResolvedSkillTarget],
    snapshot: &ConfigSnapshot,
    filter_project_id: Option<&str>,
) -> Vec<SkillScanRoot> {
    let mut roots = Vec::new();
    if let Some(proj_id) = filter_project_id {
        if let Some((k, proj_doc)) = snapshot.projects.get_key_value(proj_id) {
            push_project_roots_for_doc(targets, k, proj_doc, &mut roots);
        }
        return roots;
    }
    for (proj_id, proj_doc) in &snapshot.projects {
        push_project_roots_for_doc(targets, proj_id, proj_doc, &mut roots);
    }
    roots
}

/// Builds all shared, client, and registered-project scan roots from pre-resolved `targets`.
pub(super) fn build_scan_roots_with_targets(
    targets: &[ResolvedSkillTarget],
    snapshot: &ConfigSnapshot,
) -> ZevanResult<Vec<SkillScanRoot>> {
    let mut roots = build_global_roots_from_targets(targets);
    roots.extend(build_project_roots_from_targets(targets, snapshot, None));
    Ok(roots)
}

/// Resolves skill targets and enumerates all shared, client, and registered-project scan roots.
pub(crate) fn build_scan_roots(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    home_dir: &Path,
) -> ZevanResult<Vec<SkillScanRoot>> {
    let targets = resolve_skill_targets(store, home_dir)?;
    build_scan_roots_with_targets(&targets, snapshot)
}

pub(super) fn same_dir_name(a: &str, b: &str) -> bool {
    if cfg!(any(windows, target_os = "macos")) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

pub(super) fn dir_name_group_key(name: &str) -> String {
    if cfg!(any(windows, target_os = "macos")) {
        name.to_ascii_lowercase()
    } else {
        name.to_string()
    }
}

/// Pre-built O(1) lookup indexes eliminating O(Entries * Installs) and repeated `canonicalize` calls.
struct ScanIndexes<'a> {
    lib_by_id: HashMap<&'a str, &'a SkillRecord>,
    libs_by_dir_key: HashMap<String, Vec<&'a SkillRecord>>,
    libs_by_content_hash: HashMap<&'a str, &'a SkillRecord>,
    lib_payload_dirs: HashMap<&'a str, PathBuf>,
    lib_canon_dirs: HashMap<&'a str, PathBuf>,
    libs_by_canon_payload: HashMap<PathBuf, &'a SkillRecord>,
    installs_by_slot_key: HashMap<String, Vec<&'a SkillInstallRecord>>,
    non_ascii_installs: Vec<&'a SkillInstallRecord>,
}

impl<'a> ScanIndexes<'a> {
    /// Builds O(1) lookup tables over `library_skills` and `installs` once per scan.
    fn build(
        library_skills: &'a [SkillRecord],
        installs: &'a [SkillInstallRecord],
        store_dir: &Path,
    ) -> Self {
        let mut lib_by_id = HashMap::with_capacity(library_skills.len());
        let mut libs_by_dir_key: HashMap<String, Vec<&'a SkillRecord>> =
            HashMap::with_capacity(library_skills.len());
        let mut libs_by_content_hash = HashMap::with_capacity(library_skills.len());
        let mut lib_payload_dirs = HashMap::with_capacity(library_skills.len());
        let mut lib_canon_dirs = HashMap::with_capacity(library_skills.len());
        let mut libs_by_canon_payload = HashMap::with_capacity(library_skills.len());

        for lib in library_skills {
            lib_by_id.insert(lib.id.as_str(), lib);
            libs_by_dir_key
                .entry(dir_name_group_key(&lib.dir_name))
                .or_default()
                .push(lib);
            if !lib.content_hash.is_empty() {
                libs_by_content_hash
                    .entry(lib.content_hash.as_str())
                    .or_insert(lib);
            }
            let lib_dir = resolve_skill_payload_dir(store_dir, &lib.id, &lib.dir_name);
            if let Ok(canon) = fs::canonicalize(&lib_dir) {
                libs_by_canon_payload.entry(canon.clone()).or_insert(lib);
                lib_canon_dirs.insert(lib.id.as_str(), canon);
            }
            lib_payload_dirs.insert(lib.id.as_str(), lib_dir);
        }

        let mut installs_by_slot_key: HashMap<String, Vec<&'a SkillInstallRecord>> =
            HashMap::with_capacity(installs.len());
        let mut non_ascii_installs = Vec::new();
        let mut resolved_parents: HashMap<&Path, PathBuf> = HashMap::new();

        for inst in installs {
            let target_path = Path::new(&inst.target_path);
            let slot_path = if let (Some(parent), Some(leaf)) =
                (target_path.parent(), target_path.file_name())
            {
                let resolved_parent = resolved_parents
                    .entry(parent)
                    .or_insert_with(|| resolve_parent_symlinks(parent));
                if !inst.target_path.is_ascii() {
                    non_ascii_installs.push(inst);
                }
                let mut p = resolved_parent.clone();
                p.push(leaf);
                p
            } else {
                resolve_slot_path(target_path)
            };
            installs_by_slot_key
                .entry(slot_lookup_key(&slot_path))
                .or_default()
                .push(inst);
        }

        Self {
            lib_by_id,
            libs_by_dir_key,
            libs_by_content_hash,
            lib_payload_dirs,
            lib_canon_dirs,
            libs_by_canon_payload,
            installs_by_slot_key,
            non_ascii_installs,
        }
    }

    /// Returns tracked install records occupying the slot at `raw_slot_path`.
    fn installs_for_slot(
        &self,
        resolved_root: Option<&Path>,
        raw_slot_path: &Path,
        dir_name: &str,
    ) -> Vec<&'a SkillInstallRecord> {
        let key = if let Some(parent) = resolved_root {
            slot_lookup_key(&parent.join(dir_name))
        } else {
            slot_lookup_key(&resolve_slot_path(raw_slot_path))
        };
        let mut out = Vec::new();
        if let Some(bucket) = self.installs_by_slot_key.get(&key) {
            for &rec in bucket {
                if same_install_slot(Path::new(&rec.target_path), raw_slot_path) {
                    out.push(rec);
                }
            }
        }
        if !self.non_ascii_installs.is_empty()
            && (!dir_name.is_ascii() || !raw_slot_path.to_string_lossy().is_ascii())
        {
            for &rec in &self.non_ascii_installs {
                if same_install_slot(Path::new(&rec.target_path), raw_slot_path)
                    && !out.iter().any(|existing| existing.id == rec.id)
                {
                    out.push(rec);
                }
            }
        }
        out
    }

    /// Selects the live managed install matching `target_kind` and logical target identity,
    /// falling back on global roots to any live install occupying the exact physical slot.
    fn match_install_for_root(
        &self,
        candidates: &[&'a SkillInstallRecord],
        target_kind: SkillTargetKind,
        canon_target_id: &str,
        raw_target_id: &str,
        canon_client_id: &str,
    ) -> Option<&'a SkillInstallRecord> {
        let live = candidates
            .iter()
            .copied()
            .filter(|r| self.lib_by_id.contains_key(r.skill_id.as_str()));
        let mut in_scope = live
            .clone()
            .filter(|r| install_in_root_scope(r, target_kind, raw_target_id));
        if let Some(first) = in_scope.next() {
            if target_match_exact(first, target_kind, canon_target_id, canon_client_id) {
                return Some(first);
            }
            return in_scope
                .find(|r| target_match_exact(r, target_kind, canon_target_id, canon_client_id))
                .or(Some(first));
        }
        if target_kind == SkillTargetKind::Project {
            return None;
        }
        // Preserve managed ownership when a registered project aliases a global shared or client root
        live.clone().next()
    }
}

fn install_in_root_scope(
    rec: &SkillInstallRecord,
    target_kind: SkillTargetKind,
    raw_target_id: &str,
) -> bool {
    if target_kind == SkillTargetKind::Project {
        rec.target_kind == "project" && rec.target_id == raw_target_id
    } else {
        matches!(rec.target_kind.as_str(), "shared" | "client")
    }
}

fn target_match_exact(
    rec: &SkillInstallRecord,
    target_kind: SkillTargetKind,
    canon_target_id: &str,
    canon_client_id: &str,
) -> bool {
    rec.target_kind == target_kind.as_str()
        && (target_kind == SkillTargetKind::Project
            || canonical_target_id(&rec.target_id) == canon_target_id)
        && canonical_target_id(&rec.target_client_id) == canon_client_id
}

fn slot_lookup_key(resolved: &Path) -> String {
    let mut posix = format_posix_path(resolved);
    while posix.ends_with('/') && posix.len() > 1 {
        posix.pop();
    }
    if cfg!(any(windows, target_os = "macos")) {
        fold_practical_nfc_case_insensitive(&posix)
    } else {
        posix
    }
}

pub(super) fn scan_entries_in_root(
    root: &SkillScanRoot,
    library_skills: &[SkillRecord],
    store_dir: &Path,
    installs: &[crate::store::SkillInstallRecord],
    targets: &[ResolvedSkillTarget],
    scope_index: &SkillScopeIndex,
    snapshot: &ConfigSnapshot,
) -> Vec<ScannedInstalledEntry> {
    let ctx = ScanRootContext {
        library_skills,
        store_dir,
        installs,
        targets,
        scope_index,
        snapshot,
    };
    scan_entries_in_root_with_cache(root, &ctx, None)
}

/// Scans one skill root using an optional physical-slot full-tree or lightweight summary cache.
pub(super) fn scan_entries_in_root_with_cache(
    root: &SkillScanRoot,
    ctx: &ScanRootContext<'_>,
    entry_cache: Option<&mut ScanEntryCache<'_>>,
) -> Vec<ScannedInstalledEntry> {
    let indexes = ScanIndexes::build(ctx.library_skills, ctx.installs, ctx.store_dir);
    scan_root_entries_with_indexes(root, ctx, &indexes, entry_cache)
}

fn scan_root_entries_with_indexes(
    root: &SkillScanRoot,
    ctx: &ScanRootContext<'_>,
    indexes: &ScanIndexes<'_>,
    mut entry_cache: Option<&mut ScanEntryCache<'_>>,
) -> Vec<ScannedInstalledEntry> {
    if !root.root_dir.is_dir() {
        return Vec::new();
    }
    let Ok(read_dir) = fs::read_dir(&root.root_dir) else {
        return Vec::new();
    };

    let mut dir_entries: Vec<_> = read_dir.filter_map(Result::ok).collect();
    dir_entries.sort_by_key(|e| e.file_name());
    let resolved_root = resolve_parent_symlinks(&root.root_dir);
    let mut entries_out = Vec::with_capacity(dir_entries.len());

    for item in dir_entries {
        let Some((dir_name, path, is_link, canon_link_target)) =
            counts::admit(&item, &resolved_root, indexes)
        else {
            continue;
        };
        let is_dangling_link = is_link && canon_link_target.is_none();
        let link_target = if is_link {
            fs::read_link(&path).ok().map(|p| format_posix_path(&p))
        } else {
            None
        };
        let summary = if is_dangling_link {
            None
        } else if let Some(cache) = entry_cache.as_deref_mut() {
            cache.get_or_collect_summary(&path)
        } else {
            collect_external_skill_summary_tiered(&path, SummaryScanTier::FullSummary)
        };
        let mtime_secs = entry_mtime_secs(&path);

        let raw = RawPhysicalDirEntry {
            dir_name,
            is_link,
            is_dangling_link,
            link_target,
            canon_link_target,
            mtime_secs,
            summary,
        };
        entries_out.push(materialize_entry_from_raw(
            root,
            &resolved_root,
            raw,
            ctx,
            indexes,
        ));
    }

    entries_out
}

fn compute_effective_description_chars(
    target: &ResolvedSkillTarget,
    own_entries: &[ScannedInstalledEntry],
    shared_entries: &[ScannedInstalledEntry],
) -> usize {
    let mut active_slugs: HashMap<String, usize> = HashMap::new();
    if target.target_kind == SkillTargetKind::Client && target.reads_global_universal {
        for e in shared_entries {
            active_slugs.insert(
                e.dir_name.to_ascii_lowercase(),
                e.description.chars().count(),
            );
        }
    }
    for e in own_entries {
        active_slugs.insert(
            e.dir_name.to_ascii_lowercase(),
            e.description.chars().count(),
        );
    }
    active_slugs.into_values().sum()
}

/// Scans shared directory and all client global roots for the installed cross-client directory explorer.
pub(crate) fn scan_client_installed_views(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    home_dir: &Path,
) -> ZevanResult<Vec<ClientInstalledView>> {
    let targets = resolve_skill_targets(store, home_dir)?;
    let scope_index = SkillScopeIndex::build(&targets, snapshot, GitProbeScope::None);
    let roots = build_global_roots_from_targets(&targets);
    let library_skills = store.list_skills()?;
    let installs = store.list_all_skill_installs()?;

    let scan_ctx = ScanRootContext {
        library_skills: &library_skills,
        store_dir,
        installs: &installs,
        targets: &targets,
        scope_index: &scope_index,
        snapshot,
    };
    let indexes = ScanIndexes::build(&library_skills, &installs, store_dir);

    let mut phys_index_by_key: HashMap<String, usize> = HashMap::with_capacity(roots.len());
    let mut unique_roots: Vec<&SkillScanRoot> = Vec::with_capacity(roots.len());
    let mut root_to_phys_idx: Vec<usize> = Vec::with_capacity(roots.len());
    for root in &roots {
        let key = physical_slot_key(&root.root_dir);
        let idx = if let Some(&existing) = phys_index_by_key.get(&key) {
            existing
        } else {
            let next = unique_roots.len();
            unique_roots.push(root);
            phys_index_by_key.insert(key, next);
            next
        };
        root_to_phys_idx.push(idx);
    }

    let phys_scanned = scan_physical_roots_parallel(
        &unique_roots,
        None,
        ParallelScanMode::ClientInstalledView,
        &indexes,
    );

    let mut scanned_pairs = Vec::with_capacity(roots.len());
    for (root, phys_idx) in roots.into_iter().zip(root_to_phys_idx) {
        let (resolved_root, raw_entries) = &phys_scanned[phys_idx];
        let mut entries = Vec::with_capacity(raw_entries.len());
        for raw in raw_entries {
            entries.push(materialize_entry_from_raw(
                &root,
                resolved_root,
                raw.clone(),
                &scan_ctx,
                &indexes,
            ));
        }
        scanned_pairs.push((root, entries));
    }

    let shared_entries: Vec<ScannedInstalledEntry> = scanned_pairs
        .iter()
        .find(|(r, _)| r.target_kind == SkillTargetKind::Shared)
        .map(|(_, e)| e.clone())
        .unwrap_or_default();

    let mut out = Vec::with_capacity(scanned_pairs.len());
    for (root, entries) in scanned_pairs {
        let target_opt = targets.iter().find(|t| t.id == root.target_id);
        let description_char_total = target_opt
            .map(|t| compute_effective_description_chars(t, &entries, &shared_entries))
            .unwrap_or_else(|| entries.iter().map(|e| e.description.chars().count()).sum());
        let description_budget_soft_limit = target_opt.and_then(|t| t.description_budget_limit);
        let description_budget_exceeded =
            description_budget_soft_limit.is_some_and(|limit| description_char_total > limit);
        let link_info = target_opt
            .map(|t| inspect_target_dir_link(&t.global_dir, &t.id, &targets))
            .unwrap_or_else(|| inspect_target_dir_link(&root.root_dir, &root.target_id, &targets));

        out.push(ClientInstalledView {
            target_id: root.target_id,
            target_kind: root.target_kind,
            display_name: root.target_name,
            icon_id: root.icon_id,
            root_dir: format_posix_path(&root.root_dir),
            entries,
            description_char_total,
            description_budget_soft_limit,
            description_budget_exceeded,
            is_dir_link: link_info.is_dir_link,
            aliased_to_target_id: link_info.aliased_to_target_id,
            dir_link_status: link_info.status.to_string(),
        });
    }
    Ok(out)
}

/// Scans skill directories of a single registered Zevan project including NTFS Junction detection.
pub(crate) fn scan_registered_project_skills(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    home_dir: &Path,
    project_id: &str,
) -> ZevanResult<ProjectSkillsView> {
    let proj_doc = snapshot
        .projects
        .get(project_id)
        .ok_or_else(|| ZevanError::NotFound(format!("project `{project_id}` not found")))?;
    let proj_root = PathBuf::from(&proj_doc.data.root);
    let targets = resolve_skill_targets(store, home_dir)?;
    let scope_index =
        SkillScopeIndex::build(&targets, snapshot, GitProbeScope::Project(project_id));
    let roots = build_project_roots_from_targets(&targets, snapshot, Some(project_id));
    let library_skills = store.list_skills()?;
    let installs = store.list_all_skill_installs()?;

    let scan_ctx = ScanRootContext {
        library_skills: &library_skills,
        store_dir,
        installs: &installs,
        targets: &targets,
        scope_index: &scope_index,
        snapshot,
    };
    let indexes = ScanIndexes::build(&library_skills, &installs, store_dir);
    let mut summary_cache = ScannedSummaryCache::default();
    let mut entry_cache = ScanEntryCache::Summary(&mut summary_cache);
    let mut primary_dir = format_posix_path(&proj_root.join(".agents").join("skills"));
    let mut junction_redirection = None;
    let mut all_entries = Vec::new();
    for root in roots {
        if root.target_client_id == SHARED_TARGET_ID {
            primary_dir = format_posix_path(&root.root_dir);
        }
        if junction_redirection.is_none()
            && let Some(rel) = root.project_rel_dir.as_deref()
        {
            junction_redirection = detect_junction_redirection(&proj_root, rel);
        }
        all_entries.extend(scan_root_entries_with_indexes(
            &root,
            &scan_ctx,
            &indexes,
            Some(&mut entry_cache),
        ));
    }

    Ok(ProjectSkillsView {
        project_id: project_id.to_string(),
        project_name: proj_doc.data.display_name(project_id).to_string(),
        project_root: format_posix_path(&proj_root),
        primary_skills_dir: primary_dir,
        junction_redirection,
        entries: all_entries,
    })
}

#[cfg(test)]
mod tests;
