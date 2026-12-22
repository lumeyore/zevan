//! Incremental cancellable per-source skill discovery, single-source retry, and selection-scoped conflict plans.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::ErrorKind,
    path::Path,
};

use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{
    config::ConfigSnapshot,
    error::{ZevanError, ZevanResult},
    skills::{
        diff::SkillFileDiff,
        fs_links::resolve_parent_symlinks,
        fs_util::{
            CollectedSkillFile, collect_skill_tree_sanitized, format_posix_path,
            resolve_skill_payload_dir,
        },
        install_health::{GitProbeScope, SkillScopeIndex},
        registry::{
            ResolvedSkillTarget, SkillTargetKind, inspect_target_dir_link, resolve_skill_targets,
        },
        scanner::{
            ScanConflictVariant, ScanEntryCache, ScanRootContext, ScannedInstalledEntry,
            ScannedSkillGroup, ScannedSummaryCache, ScannedTreeCache, SkillScanRoot,
            build_scan_roots_with_targets, dir_name_group_key, same_dir_name, scan_entries_in_root,
            scan_entries_in_root_with_cache,
        },
        semantic_diff::{compare_skill_trees_semantic, compute_semantic_content_hash},
    },
    store::{SkillRecord, ZevanStore},
};

/// Stable descriptor of one root directory scanned during incremental discovery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DiscoverySourceDescriptor {
    pub source_key: String,
    pub target_kind: SkillTargetKind,
    pub target_id: String,
    pub target_client_id: String,
    pub display_name: String,
    pub icon_id: String,
    pub root_dir: String,
    pub is_dir_link: bool,
    pub aliased_to_target_id: Option<String>,
    pub dir_link_status: String,
}

/// Source-level error recorded when a scan root cannot be read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SourceScanFailure {
    pub source: DiscoverySourceDescriptor,
    pub error_code: String,
    pub error_message: String,
}

/// Streamable progress and batch events emitted during incremental discovery.
#[derive(Debug, Clone)]
pub(crate) enum SkillDiscoveryEvent {
    ScanStarted {
        scan_id: String,
        total_sources: usize,
    },
    SourceStarted {
        scan_id: String,
        source_index: usize,
        total_sources: usize,
        source: DiscoverySourceDescriptor,
    },
    SourceBatch {
        scan_id: String,
        source: DiscoverySourceDescriptor,
        entries: Vec<ScannedInstalledEntry>,
    },
    SourceFailed {
        scan_id: String,
        failure: SourceScanFailure,
    },
    ScanCancelled {
        scan_id: String,
        completed_sources: usize,
        total_sources: usize,
    },
    ScanCompleted {
        scan_id: String,
        completed_sources: usize,
        failed_sources: usize,
    },
}

/// Summary returned when an incremental discovery run finishes or cancels.
#[derive(Debug, Clone)]
pub(crate) struct IncrementalScanSummary {
    pub discovered_entries: Vec<ScannedInstalledEntry>,
    pub failed_sources: Vec<SourceScanFailure>,
    #[cfg(test)]
    pub scope_read_dir_count: usize,
    #[cfg(test)]
    pub tree_disk_reads: usize,
}

/// Result of retrying discovery for a single source root.
#[derive(Debug, Clone)]
pub(crate) enum SourceScanOutcome {
    Succeeded {
        source: DiscoverySourceDescriptor,
        entries: Vec<ScannedInstalledEntry>,
    },
    Failed(SourceScanFailure),
    Cancelled {
        source: DiscoverySourceDescriptor,
    },
}

/// Guard handle returned when a new scan supersedes any prior in-flight scan.
#[derive(Debug, Clone)]
pub(crate) struct ActiveScanHandle {
    pub scan_id: String,
    pub generation: u64,
    pub cancel_token: CancellationToken,
}

#[derive(Debug)]
struct ActiveScanSlot {
    scan_id: String,
    generation: u64,
    cancel_token: CancellationToken,
}

#[derive(Debug, Default)]
struct ActiveScanState {
    next_generation: u64,
    active: Option<ActiveScanSlot>,
}

/// Coordinates monotonic scan generations so cancelled or older responses never overwrite newer results.
#[derive(Debug, Default)]
pub(crate) struct ActiveScanCoordinator {
    state: Mutex<ActiveScanState>,
}

impl ActiveScanCoordinator {
    /// Starts a new scan generation and cancels any previous in-flight scan token.
    pub(crate) fn begin_scan(&self) -> ActiveScanHandle {
        let mut guard = self.state.lock();
        if let Some(prev) = guard.active.take() {
            prev.cancel_token.cancel();
        }
        guard.next_generation = guard.next_generation.saturating_add(1);
        let generation = guard.next_generation;
        let scan_id = format!("scan-{generation}");
        let token = CancellationToken::new();
        guard.active = Some(ActiveScanSlot {
            scan_id: scan_id.clone(),
            generation,
            cancel_token: token.clone(),
        });
        ActiveScanHandle {
            scan_id,
            generation,
            cancel_token: token,
        }
    }

    /// Cancels the currently active scan without starting a new one and returns whether one was active.
    pub(crate) fn cancel_current(&self) -> bool {
        let mut guard = self.state.lock();
        if let Some(prev) = guard.active.take() {
            let was_active = !prev.cancel_token.is_cancelled();
            prev.cancel_token.cancel();
            was_active
        } else {
            false
        }
    }

    /// Cancels the active scan only if it still owns `generation`.
    pub(crate) fn cancel_if_current(&self, generation: u64) -> bool {
        let mut guard = self.state.lock();
        let matches = guard
            .active
            .as_ref()
            .is_some_and(|slot| !slot.cancel_token.is_cancelled() && slot.generation == generation);
        if matches && let Some(slot) = guard.active.take() {
            slot.cancel_token.cancel();
            true
        } else {
            false
        }
    }

    /// Cancels the active scan matching optional `scan_id` and `generation`, or any active scan when both are absent.
    pub(crate) fn cancel_matching(&self, scan_id: Option<&str>, generation: Option<u64>) -> bool {
        let norm_scan_id = scan_id.map(str::trim).filter(|s| !s.is_empty());
        match (norm_scan_id, generation) {
            (None, None) => self.cancel_current(),
            (None, Some(target_gen)) => self.cancel_if_current(target_gen),
            (Some(sid), expected_gen) => {
                let mut guard = self.state.lock();
                let matches = guard.active.as_ref().is_some_and(|slot| {
                    !slot.cancel_token.is_cancelled()
                        && slot.scan_id == sid
                        && expected_gen.is_none_or(|g| slot.generation == g)
                });
                if matches && let Some(slot) = guard.active.take() {
                    slot.cancel_token.cancel();
                    true
                } else {
                    false
                }
            }
        }
    }

    /// Marks `generation` finished and releases its active token when still current.
    pub(crate) fn finish_if_current(&self, generation: u64) -> bool {
        let mut guard = self.state.lock();
        let is_active = guard
            .active
            .as_ref()
            .is_some_and(|slot| slot.generation == generation && !slot.cancel_token.is_cancelled());
        if is_active {
            guard.active = None;
            true
        } else {
            false
        }
    }

    /// Returns whether `generation` still owns the latest active scan slot.
    pub(crate) fn is_current(&self, generation: u64) -> bool {
        let guard = self.state.lock();
        guard
            .active
            .as_ref()
            .is_some_and(|slot| slot.generation == generation && !slot.cancel_token.is_cancelled())
    }
}

/// Selected skill that passed comparison cleanly with no unresolved conflict.
#[derive(Debug, Clone)]
pub(crate) struct ReadyAdoptItem {
    pub dir_name: String,
    pub sample_path: String,
    pub content_hash: String,
    pub semantic_hash: String,
    pub occurrences: Vec<ScannedInstalledEntry>,
    pub metadata_only_diffs: Vec<SkillFileDiff>,
}

/// Selected skill whose comparison could not finish and therefore cannot be marked conflict-free.
#[derive(Debug, Clone)]
pub(crate) struct IncompleteComparisonItem {
    pub dir_name: String,
    pub reason: String,
    pub paths: Vec<String>,
}

/// Conflict plan evaluated exclusively for user-selected skills.
#[derive(Debug, Clone)]
pub(crate) struct SelectionConflictPlan {
    pub ready_without_conflict: Vec<ReadyAdoptItem>,
    pub unresolved_conflicts: Vec<ScannedSkillGroup>,
    pub incomplete_comparisons: Vec<IncompleteComparisonItem>,
    pub can_confirm_directly: bool,
}

/// Parameters controlling an incremental cancellable discovery run.
pub(crate) struct IncrementalScanRequest<'a> {
    pub store_dir: &'a Path,
    pub home_dir: &'a Path,
    pub scan_id: &'a str,
    pub cancel: &'a CancellationToken,
    pub source_key_filter: Option<&'a str>,
}

/// Parameters for retrying discovery on a single source root.
pub(crate) struct RetryDiscoveryRequest<'a> {
    pub store_dir: &'a Path,
    pub home_dir: &'a Path,
    pub source_key: &'a str,
    pub cancel: &'a CancellationToken,
}

/// Computes the stable source identifier used for incremental progress and per-source retry.
pub(crate) fn source_key_for_root(root: &SkillScanRoot) -> String {
    match root.target_kind {
        SkillTargetKind::Shared => "shared".to_string(),
        SkillTargetKind::Client => format!("client:{}", root.target_id),
        SkillTargetKind::Project => format!(
            "project:{}:{}",
            root.target_id,
            root.project_rel_dir.as_deref().unwrap_or(".agents/skills")
        ),
    }
}

/// Computes a case-normalized key identifying the physical directory slot of `path`.
pub(super) fn physical_slot_key(path: &Path) -> String {
    let resolved = format_posix_path(&resolve_parent_symlinks(path))
        .trim_end_matches('/')
        .to_string();
    if cfg!(any(windows, target_os = "macos")) {
        resolved.to_ascii_lowercase()
    } else {
        resolved
    }
}

fn descriptor_for_root(
    root: &SkillScanRoot,
    targets: &[ResolvedSkillTarget],
) -> DiscoverySourceDescriptor {
    let link_info = inspect_target_dir_link(&root.root_dir, &root.target_id, targets);
    DiscoverySourceDescriptor {
        source_key: source_key_for_root(root),
        target_kind: root.target_kind,
        target_id: root.target_id.clone(),
        target_client_id: root.target_client_id.clone(),
        display_name: root.target_name.clone(),
        icon_id: root.icon_id.clone(),
        root_dir: format_posix_path(&root.root_dir),
        is_dir_link: link_info.is_dir_link,
        aliased_to_target_id: link_info.aliased_to_target_id,
        dir_link_status: link_info.status.to_string(),
    }
}

fn classify_io_error_code(err: &std::io::Error) -> &'static str {
    match err.kind() {
        ErrorKind::PermissionDenied => "permission_denied",
        ErrorKind::NotADirectory => "not_a_directory",
        ErrorKind::TimedOut => "timed_out",
        _ => "io_error",
    }
}

enum RootReadability {
    Readable,
    Missing,
    Failed(Box<SourceScanFailure>),
}

fn check_root_readability(
    root: &SkillScanRoot,
    source: &DiscoverySourceDescriptor,
) -> RootReadability {
    match fs::read_dir(&root.root_dir) {
        Ok(_) => RootReadability::Readable,
        Err(err) if err.kind() == ErrorKind::NotFound => RootReadability::Missing,
        Err(err) => RootReadability::Failed(Box::new(SourceScanFailure {
            source: source.clone(),
            error_code: classify_io_error_code(&err).to_string(),
            error_message: err.to_string(),
        })),
    }
}

/// Scans skill sources incrementally, emitting per-source batches, supporting cancellation and single-source retry.
pub(crate) fn scan_skill_sources_incremental<F>(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    req: IncrementalScanRequest<'_>,
    collect: bool,
    on_event: F,
) -> ZevanResult<IncrementalScanSummary>
where
    F: FnMut(SkillDiscoveryEvent),
{
    scan_skill_sources_with_tree_cache(store, snapshot, req, None, collect, on_event)
}

/// Scans skill sources incrementally while optionally populating a caller-owned tree cache.
pub(super) fn scan_skill_sources_with_tree_cache<F>(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    req: IncrementalScanRequest<'_>,
    mut tree_cache: Option<&mut ScannedTreeCache>,
    collect: bool,
    mut on_event: F,
) -> ZevanResult<IncrementalScanSummary>
where
    F: FnMut(SkillDiscoveryEvent),
{
    let IncrementalScanRequest {
        store_dir,
        home_dir,
        scan_id,
        cancel,
        source_key_filter,
    } = req;
    let targets = resolve_skill_targets(store, home_dir)?;
    let all_roots = build_scan_roots_with_targets(&targets, snapshot)?;
    let roots: Vec<SkillScanRoot> = match source_key_filter {
        Some(key) => all_roots
            .into_iter()
            .filter(|r| source_key_for_root(r) == key)
            .collect(),
        None => all_roots,
    };
    let total_sources = roots.len();
    on_event(SkillDiscoveryEvent::ScanStarted {
        scan_id: scan_id.to_string(),
        total_sources,
    });
    let selected = roots
        .iter()
        .filter(|r| r.target_kind == SkillTargetKind::Project)
        .map(|r| r.target_id.clone())
        .collect();
    let scope_index = SkillScopeIndex::build_until(
        &targets,
        snapshot,
        GitProbeScope::Projects(&selected),
        || cancel.is_cancelled(),
    );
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
    let mut summary_cache = ScannedSummaryCache::default();
    let finish_summary = |discovered_entries, failed_sources, summary_reads: usize| {
        #[cfg(not(test))]
        let _ = summary_reads;
        IncrementalScanSummary {
            discovered_entries,
            failed_sources,
            #[cfg(test)]
            scope_read_dir_count: scope_index.read_dir_count(),
            #[cfg(test)]
            tree_disk_reads: summary_reads,
        }
    };

    let mut discovered_entries = Vec::new();
    let mut failed_sources = Vec::new();
    let mut completed_sources = 0usize;
    for (idx, root) in roots.iter().enumerate() {
        if cancel.is_cancelled() {
            break;
        }
        let source = descriptor_for_root(root, &targets);
        on_event(SkillDiscoveryEvent::SourceStarted {
            scan_id: scan_id.to_string(),
            source_index: idx,
            total_sources,
            source: source.clone(),
        });

        match check_root_readability(root, &source) {
            RootReadability::Missing => {
                if cancel.is_cancelled() {
                    break;
                }
                on_event(SkillDiscoveryEvent::SourceBatch {
                    scan_id: scan_id.to_string(),
                    source,
                    entries: Vec::new(),
                });
                completed_sources += 1;
            }
            RootReadability::Failed(failure) => {
                let failure = *failure;
                if cancel.is_cancelled() {
                    break;
                }
                failed_sources.push(failure.clone());
                on_event(SkillDiscoveryEvent::SourceFailed {
                    scan_id: scan_id.to_string(),
                    failure,
                });
                completed_sources += 1;
            }
            RootReadability::Readable => {
                let mut entry_cache = match tree_cache.as_deref_mut() {
                    Some(cache) => ScanEntryCache::FullTree(cache),
                    None => ScanEntryCache::Summary(&mut summary_cache),
                };
                let entries =
                    scan_entries_in_root_with_cache(root, &scan_ctx, Some(&mut entry_cache));
                if cancel.is_cancelled() {
                    break;
                }
                if collect {
                    discovered_entries.extend(entries.iter().cloned());
                }
                on_event(SkillDiscoveryEvent::SourceBatch {
                    scan_id: scan_id.to_string(),
                    source,
                    entries,
                });
                completed_sources += 1;
            }
        }
    }

    let reads = {
        #[cfg(test)]
        {
            tree_cache
                .as_ref()
                .map_or(summary_cache.disk_reads(), |c| c.disk_reads())
        }
        #[cfg(not(test))]
        {
            0
        }
    };
    if cancel.is_cancelled() {
        on_event(SkillDiscoveryEvent::ScanCancelled {
            scan_id: scan_id.to_string(),
            completed_sources,
            total_sources,
        });
    } else {
        on_event(SkillDiscoveryEvent::ScanCompleted {
            scan_id: scan_id.to_string(),
            completed_sources,
            failed_sources: failed_sources.len(),
        });
    }
    Ok(finish_summary(discovered_entries, failed_sources, reads))
}

/// Retries discovery for a single previously failed source root identified by `source_key`.
pub(crate) fn retry_discovery_source(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    req: RetryDiscoveryRequest<'_>,
) -> ZevanResult<SourceScanOutcome> {
    let RetryDiscoveryRequest {
        store_dir,
        home_dir,
        source_key,
        cancel,
    } = req;
    let targets = resolve_skill_targets(store, home_dir)?;
    let roots = build_scan_roots_with_targets(&targets, snapshot)?;
    let root = roots
        .into_iter()
        .find(|r| source_key_for_root(r) == source_key)
        .ok_or_else(|| {
            ZevanError::NotFound(format!("discovery source `{source_key}` not found"))
        })?;
    let source = descriptor_for_root(&root, &targets);
    if cancel.is_cancelled() {
        return Ok(SourceScanOutcome::Cancelled { source });
    }
    match check_root_readability(&root, &source) {
        RootReadability::Missing => Ok(SourceScanOutcome::Succeeded {
            source,
            entries: Vec::new(),
        }),
        RootReadability::Failed(failure) => Ok(SourceScanOutcome::Failed(*failure)),
        RootReadability::Readable => {
            let scope_index = SkillScopeIndex::build_until(
                &targets,
                snapshot,
                if root.target_kind == SkillTargetKind::Project {
                    GitProbeScope::Project(&root.target_id)
                } else {
                    GitProbeScope::None
                },
                || cancel.is_cancelled(),
            );
            if cancel.is_cancelled() {
                return Ok(SourceScanOutcome::Cancelled { source });
            }
            let library_skills = store.list_skills()?;
            let installs = store.list_all_skill_installs()?;
            let entries = scan_entries_in_root(
                &root,
                &library_skills,
                store_dir,
                &installs,
                &targets,
                &scope_index,
                snapshot,
            );
            if cancel.is_cancelled() {
                return Ok(SourceScanOutcome::Cancelled { source });
            }
            Ok(SourceScanOutcome::Succeeded { source, entries })
        }
    }
}

/// Evaluates conflicts strictly for the user's selected skill names without blocking on unrelated conflicts.
pub(crate) fn inspect_selection_conflicts(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    home_dir: &Path,
    selected_dir_names: &[String],
) -> ZevanResult<SelectionConflictPlan> {
    let wanted_keys: HashSet<String> = selected_dir_names
        .iter()
        .map(|name| dir_name_group_key(name.trim()))
        .filter(|k| !k.is_empty())
        .collect();
    if wanted_keys.is_empty() {
        return Ok(SelectionConflictPlan {
            ready_without_conflict: Vec::new(),
            unresolved_conflicts: Vec::new(),
            incomplete_comparisons: Vec::new(),
            can_confirm_directly: true,
        });
    }

    let targets = resolve_skill_targets(store, home_dir)?;
    let scope_index = SkillScopeIndex::build(&targets, snapshot, GitProbeScope::AllProjects);
    let roots = build_scan_roots_with_targets(&targets, snapshot)?;
    let library_skills = store.list_skills()?;
    let installs = store.list_all_skill_installs()?;

    let mut seen_physical_roots = HashSet::new();
    let mut by_dir: BTreeMap<String, Vec<ScannedInstalledEntry>> = BTreeMap::new();
    for root in roots {
        let root_key = physical_slot_key(&root.root_dir);
        if !seen_physical_roots.insert(root_key) {
            continue;
        }
        for entry in scan_entries_in_root(
            &root,
            &library_skills,
            store_dir,
            &installs,
            &targets,
            &scope_index,
            snapshot,
        ) {
            if !entry.is_managed && wanted_keys.contains(&dir_name_group_key(&entry.dir_name)) {
                by_dir
                    .entry(dir_name_group_key(&entry.dir_name))
                    .or_default()
                    .push(entry);
            }
        }
    }

    let mut ready_without_conflict = Vec::new();
    let mut unresolved_conflicts = Vec::new();
    let mut incomplete_comparisons = Vec::new();

    for (_, occurrences) in by_dir {
        let dir_name = occurrences[0].dir_name.clone();
        let bad_paths: Vec<String> = occurrences
            .iter()
            .filter(|occ| occ.is_dangling_link || occ.content_hash.is_empty())
            .map(|occ| occ.path.clone())
            .collect();
        if !bad_paths.is_empty() {
            incomplete_comparisons.push(IncompleteComparisonItem {
                dir_name,
                reason: "dangling or unreadable skill directory cannot be compared".into(),
                paths: bad_paths,
            });
            continue;
        }

        let mut by_semantic: HashMap<
            String,
            (Vec<CollectedSkillFile>, Vec<ScannedInstalledEntry>),
        > = HashMap::new();
        let mut read_failed_paths = Vec::new();
        for occ in occurrences {
            match collect_skill_tree_sanitized(Path::new(&occ.path)) {
                Ok(tree) => {
                    let sem = compute_semantic_content_hash(&tree.files);
                    by_semantic
                        .entry(sem)
                        .or_insert_with(|| (tree.files, Vec::new()))
                        .1
                        .push(occ);
                }
                Err(_) => read_failed_paths.push(occ.path),
            }
        }
        if !read_failed_paths.is_empty() {
            incomplete_comparisons.push(IncompleteComparisonItem {
                dir_name,
                reason: "failed to read skill files for comparison".into(),
                paths: read_failed_paths,
            });
            continue;
        }

        let existing_lib: Vec<&SkillRecord> = library_skills
            .iter()
            .filter(|s| same_dir_name(&s.dir_name, &dir_name))
            .collect();
        let mut lib_trees: Vec<(String, Vec<CollectedSkillFile>)> =
            Vec::with_capacity(existing_lib.len());
        let mut lib_read_failed_paths = Vec::new();
        for lib in &existing_lib {
            let payload_dir = resolve_skill_payload_dir(store_dir, &lib.id, &lib.dir_name);
            match collect_skill_tree_sanitized(&payload_dir) {
                Ok(tree) => {
                    let sem = compute_semantic_content_hash(&tree.files);
                    lib_trees.push((sem, tree.files));
                }
                Err(_) => lib_read_failed_paths.push(format_posix_path(&payload_dir)),
            }
        }
        if !lib_read_failed_paths.is_empty() {
            incomplete_comparisons.push(IncompleteComparisonItem {
                dir_name,
                reason: "failed to read library skill files for comparison".into(),
                paths: lib_read_failed_paths,
            });
            continue;
        }
        let lib_sem_hashes: Vec<&str> = lib_trees.iter().map(|(sem, _)| sem.as_str()).collect();

        let mut variants_raw: Vec<(String, Vec<CollectedSkillFile>, Vec<ScannedInstalledEntry>)> =
            by_semantic
                .into_iter()
                .map(|(sem, (files, occs))| (sem, files, occs))
                .collect();
        variants_raw.sort_by(|a, b| b.2[0].mtime_secs.cmp(&a.2[0].mtime_secs));

        let has_conflict = variants_raw.len() > 1
            || (!existing_lib.is_empty()
                && variants_raw
                    .iter()
                    .any(|(sem, _, _)| !lib_sem_hashes.contains(&sem.as_str())));

        if !has_conflict {
            let (sem_hash, base_files, occs) = variants_raw.remove(0);
            let mut metadata_only_diffs = Vec::new();
            for other in occs.iter().skip(1) {
                if let Ok(other_tree) = collect_skill_tree_sanitized(Path::new(&other.path)) {
                    let cmp = compare_skill_trees_semantic(&base_files, &other_tree.files);
                    metadata_only_diffs.extend(cmp.metadata_only_diffs);
                }
            }
            let sample = &occs[0];
            ready_without_conflict.push(ReadyAdoptItem {
                dir_name,
                sample_path: sample.path.clone(),
                content_hash: sample.content_hash.clone(),
                semantic_hash: sem_hash,
                occurrences: occs,
                metadata_only_diffs,
            });
            continue;
        }

        let baseline_files = if let Some((_, first_lib_files)) = lib_trees.first() {
            first_lib_files.clone()
        } else {
            variants_raw[0].1.clone()
        };

        let mut variants = Vec::with_capacity(variants_raw.len());
        for (idx, (_, files, occs)) in variants_raw.into_iter().enumerate() {
            let sample = &occs[0];
            let diffs = if idx > 0 || !existing_lib.is_empty() {
                compare_skill_trees_semantic(&baseline_files, &files).content_diffs
            } else {
                Vec::new()
            };
            variants.push(ScanConflictVariant {
                content_hash: sample.content_hash.clone(),
                sample_path: sample.path.clone(),
                display_name: sample.display_name.clone(),
                description: sample.description.clone(),
                warnings: sample.warnings.clone(),
                occurrences: occs,
                diffs_from_baseline: diffs,
            });
        }

        unresolved_conflicts.push(ScannedSkillGroup {
            dir_name,
            has_conflict: true,
            existing_library_skill_ids: existing_lib.into_iter().map(|s| s.id.clone()).collect(),
            variants,
        });
    }

    let can_confirm_directly = unresolved_conflicts.is_empty() && incomplete_comparisons.is_empty();
    Ok(SelectionConflictPlan {
        ready_without_conflict,
        unresolved_conflicts,
        incomplete_comparisons,
        can_confirm_directly,
    })
}

#[cfg(test)]
mod tests {
    use indexmap::IndexMap;

    use super::*;
    use crate::config::{AppConfig, ProjectManifest, VersionedDoc};

    fn make_snapshot(projects: Vec<(&str, &Path)>) -> ConfigSnapshot {
        let mut map = IndexMap::new();
        for (id, root) in projects {
            map.insert(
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
        ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "1".into(),
            },
            global: VersionedDoc {
                data: Default::default(),
                revision: "1".into(),
            },
            projects: map,
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        }
    }

    #[test]
    fn incremental_scan_supports_cancellation_and_monotonic_generation_guard() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("store");
        let home = tmp.path().join("home");
        fs::create_dir_all(home.join(".claude/skills/alpha")).unwrap();
        fs::write(
            home.join(".claude/skills/alpha/SKILL.md"),
            "---\nname: alpha\n---\nBody\n",
        )
        .unwrap();

        let snap = make_snapshot(vec![]);
        let coord = ActiveScanCoordinator::default();
        let first = coord.begin_scan();
        assert!(coord.is_current(first.generation));

        let second = coord.begin_scan();
        assert!(first.cancel_token.is_cancelled());
        assert!(!coord.is_current(first.generation));
        assert!(coord.is_current(second.generation));
        assert!(!coord.finish_if_current(first.generation));

        let third = coord.begin_scan();
        assert!(second.cancel_token.is_cancelled());
        assert!(coord.cancel_current());
        assert!(third.cancel_token.is_cancelled());
        assert!(!coord.cancel_current());
        let active = coord.begin_scan();
        assert!(coord.finish_if_current(active.generation));
        assert!(!coord.is_current(active.generation));
        let second = coord.begin_scan();

        let mut cancelled_events = Vec::new();
        let summary_cancelled = scan_skill_sources_incremental(
            &store,
            &snap,
            IncrementalScanRequest {
                store_dir: &store_dir,
                home_dir: &home,
                scan_id: &first.scan_id,
                cancel: &first.cancel_token,
                source_key_filter: None,
            },
            true,
            |ev| cancelled_events.push(ev),
        )
        .unwrap();
        assert!(summary_cancelled.discovered_entries.is_empty());
        assert!(
            cancelled_events
                .iter()
                .any(|ev| matches!(ev, SkillDiscoveryEvent::ScanCancelled { .. }))
        );

        let mut ok_events = Vec::new();
        let summary_ok = scan_skill_sources_incremental(
            &store,
            &snap,
            IncrementalScanRequest {
                store_dir: &store_dir,
                home_dir: &home,
                scan_id: &second.scan_id,
                cancel: &second.cancel_token,
                source_key_filter: None,
            },
            true,
            |ev| ok_events.push(ev),
        )
        .unwrap();
        assert!(
            ok_events
                .iter()
                .any(|ev| matches!(ev, SkillDiscoveryEvent::ScanCompleted { .. }))
        );
        assert_eq!(summary_ok.discovered_entries.len(), 1);

        let retried = retry_discovery_source(
            &store,
            &snap,
            RetryDiscoveryRequest {
                store_dir: &store_dir,
                home_dir: &home,
                source_key: "client:claude-code",
                cancel: &second.cancel_token,
            },
        )
        .unwrap();
        assert!(matches!(
            retried,
            SourceScanOutcome::Succeeded { entries, .. } if entries.len() == 1
        ));
    }

    #[test]
    fn selection_conflict_plan_ignores_unselected_conflicts_and_allows_direct_confirm() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("store");
        let home = tmp.path().join("home");

        let conflict_a = home.join(".claude/skills/conflicted");
        let conflict_b = home.join(".cursor/skills/conflicted");
        fs::create_dir_all(&conflict_a).unwrap();
        fs::create_dir_all(&conflict_b).unwrap();
        fs::write(
            conflict_a.join("SKILL.md"),
            "---\nname: conflicted\n---\nA\n",
        )
        .unwrap();
        fs::write(
            conflict_b.join("SKILL.md"),
            "---\nname: conflicted\n---\nB\n",
        )
        .unwrap();

        let clean_a = home.join(".claude/skills/clean-skill");
        let clean_b = home.join(".cursor/skills/clean-skill");
        fs::create_dir_all(&clean_a).unwrap();
        fs::create_dir_all(&clean_b).unwrap();
        fs::write(
            clean_a.join("SKILL.md"),
            "---\nname: clean-skill\n---\nSame\n",
        )
        .unwrap();
        fs::write(
            clean_b.join("SKILL.md"),
            "---\nname: clean-skill\n---\nSame\n",
        )
        .unwrap();
        fs::write(clean_a.join(".magpie-library"), r#"{"source":"github"}"#).unwrap();
        fs::write(clean_b.join(".magpie-library"), r#"{"source":"local"}"#).unwrap();

        let snap = make_snapshot(vec![]);
        let plan = inspect_selection_conflicts(
            &store,
            &snap,
            &store_dir,
            &home,
            &["clean-skill".to_string()],
        )
        .unwrap();
        assert!(plan.can_confirm_directly);
        assert!(plan.unresolved_conflicts.is_empty());
        assert!(plan.incomplete_comparisons.is_empty());
        assert_eq!(plan.ready_without_conflict.len(), 1);
        assert_eq!(plan.ready_without_conflict[0].metadata_only_diffs.len(), 1);
    }

    #[test]
    fn active_scan_coordinator_scoped_cancel_protects_newer_generation() {
        let coord = ActiveScanCoordinator::default();
        assert!(!coord.cancel_matching(None, None));

        let run1 = coord.begin_scan();
        let run2 = coord.begin_scan();
        assert!(run1.cancel_token.is_cancelled());
        assert!(coord.is_current(run2.generation));

        assert!(!coord.cancel_matching(Some(&run1.scan_id), Some(run1.generation)));
        assert!(!coord.cancel_if_current(run1.generation));
        assert!(!coord.cancel_matching(Some("scan-wrong"), Some(run2.generation)));
        assert!(!coord.cancel_matching(Some(&run2.scan_id), Some(run2.generation + 1)));
        assert!(coord.is_current(run2.generation));
        assert!(!run2.cancel_token.is_cancelled());

        assert!(coord.cancel_matching(Some(&run2.scan_id), Some(run2.generation)));
        assert!(run2.cancel_token.is_cancelled());
        assert!(!coord.is_current(run2.generation));
        assert!(!coord.cancel_matching(Some(&run2.scan_id), Some(run2.generation)));

        let run3 = coord.begin_scan();
        assert!(coord.cancel_if_current(run3.generation));
        assert!(run3.cancel_token.is_cancelled());

        let run4 = coord.begin_scan();
        assert!(coord.cancel_matching(Some("   "), None));
        assert!(run4.cancel_token.is_cancelled());
    }

    #[test]
    fn incremental_scan_cancelled_before_start_never_emits_completed() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("store");
        let home = tmp.path().join("home");
        let snap = make_snapshot(vec![]);

        let cancel = CancellationToken::new();
        cancel.cancel();

        let mut events = Vec::new();
        let summary = scan_skill_sources_incremental(
            &store,
            &snap,
            IncrementalScanRequest {
                store_dir: &store_dir,
                home_dir: &home,
                scan_id: "scan-pre-cancelled",
                cancel: &cancel,
                source_key_filter: Some("client:nonexistent"),
            },
            true,
            |ev| events.push(ev),
        )
        .unwrap();

        assert!(summary.discovered_entries.is_empty());
        assert_eq!(events.len(), 2);
        assert!(matches!(
            &events[0],
            SkillDiscoveryEvent::ScanStarted {
                scan_id,
                total_sources: 0,
            } if scan_id == "scan-pre-cancelled"
        ));
        assert!(matches!(
            &events[1],
            SkillDiscoveryEvent::ScanCancelled {
                scan_id,
                completed_sources: 0,
                total_sources: 0,
            } if scan_id == "scan-pre-cancelled"
        ));
    }

    #[test]
    fn selection_conflict_plan_reports_unreadable_library_copy_as_incomplete() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("store");
        let home = tmp.path().join("home");

        let local_skill = home.join(".claude/skills/broken-lib");
        fs::create_dir_all(&local_skill).unwrap();
        fs::write(
            local_skill.join("SKILL.md"),
            "---\nname: broken-lib\n---\nLocal body\n",
        )
        .unwrap();

        let rec = crate::skills::workbench::create_blank_library_skill(
            &store,
            &store_dir,
            "broken-lib",
            Some("broken-lib"),
            None,
            "Test",
            &[],
        )
        .unwrap();
        let lib_dir = resolve_skill_payload_dir(&store_dir, &rec.id, &rec.dir_name);
        fs::remove_dir_all(&lib_dir).unwrap();

        let snap = make_snapshot(vec![]);
        let plan = inspect_selection_conflicts(
            &store,
            &snap,
            &store_dir,
            &home,
            &["broken-lib".to_string()],
        )
        .unwrap();

        assert!(!plan.can_confirm_directly);
        assert!(plan.ready_without_conflict.is_empty());
        assert!(plan.unresolved_conflicts.is_empty());
        assert_eq!(plan.incomplete_comparisons.len(), 1);
        assert_eq!(plan.incomplete_comparisons[0].dir_name, "broken-lib");
        assert_eq!(plan.incomplete_comparisons[0].paths.len(), 1);
    }

    #[test]
    fn incremental_scan_populates_shadow_diagnostics_and_semantic_hash_with_single_read_per_physical_slot()
     {
        use crate::{
            config::SkillInstallMode,
            skills::{
                diagnostics::{PrecedenceCertainty, ShadowDiagnosticKind},
                fs_links::install_skill_target,
            },
        };

        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("store");
        let home = tmp.path().join("home");

        let shared_root = home.join(".agents/skills");
        let shared_skill = shared_root.join("clash");
        fs::create_dir_all(&shared_skill).unwrap();
        fs::write(
            shared_skill.join("SKILL.md"),
            "---\nname: clash\n---\nSame body\n",
        )
        .unwrap();
        fs::write(
            shared_skill.join(".magpie-library"),
            r#"{"source":"github","repo":"acme/clash"}"#,
        )
        .unwrap();

        let cursor_root = home.join(".cursor/skills");
        let (alias_mode, _) =
            install_skill_target(&shared_root, &cursor_root, SkillInstallMode::Link, true).unwrap();

        let codex_skill = home.join(".codex/skills/clash");
        fs::create_dir_all(&codex_skill).unwrap();
        fs::write(
            codex_skill.join("SKILL.md"),
            "---\nname: clash\n---\nSame body\n",
        )
        .unwrap();
        fs::write(
            codex_skill.join(".magpie-library"),
            r#"{"source":"local","repo":"acme/clash"}"#,
        )
        .unwrap();

        let snap = make_snapshot(vec![]);
        let cancel = CancellationToken::new();
        let mut batch_entries = Vec::new();
        let summary = scan_skill_sources_incremental(
            &store,
            &snap,
            IncrementalScanRequest {
                store_dir: &store_dir,
                home_dir: &home,
                scan_id: "scan-diag",
                cancel: &cancel,
                source_key_filter: None,
            },
            true,
            |ev| {
                if let SkillDiscoveryEvent::SourceBatch { entries, .. } = ev {
                    batch_entries.extend(entries);
                }
            },
        )
        .unwrap();

        let expected_unique_roots = 2 + usize::from(alias_mode != SkillInstallMode::Link);
        assert_eq!(summary.scope_read_dir_count, expected_unique_roots);
        assert_eq!(summary.tree_disk_reads, expected_unique_roots);

        let shared_entry = batch_entries
            .iter()
            .find(|e| e.target_kind == SkillTargetKind::Shared && e.dir_name == "clash")
            .unwrap();
        let codex_entry = batch_entries
            .iter()
            .find(|e| e.target_id == "codex" && e.dir_name == "clash")
            .unwrap();
        let cursor_entry = batch_entries
            .iter()
            .find(|e| e.target_id == "cursor" && e.dir_name == "clash")
            .unwrap();

        // Semantic hash folds .magpie-library while preserving distinct raw hashes
        assert_ne!(shared_entry.content_hash, codex_entry.content_hash);
        assert!(shared_entry.semantic_hash.is_some());
        assert_eq!(shared_entry.semantic_hash, codex_entry.semantic_hash);

        // Codex distinct physical copy reports uncertain same-scope collision with shared
        assert!(codex_entry.shadow_diagnostics.iter().any(|d| {
            d.kind == ShadowDiagnosticKind::SameScopeSharedCollision
                && d.affected_client_id == "codex"
                && d.precedence_certainty == PrecedenceCertainty::Uncertain
                && d.preferred_side.is_none()
                && d.scope_precedence.is_none()
        }));

        // Aliased cursor root pointing to shared must not report self-collision when linked
        if alias_mode == SkillInstallMode::Link {
            assert!(cursor_entry.shadow_diagnostics.is_empty());
        }
    }
}
