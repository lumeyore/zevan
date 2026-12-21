//! Groups unmanaged skill occurrences by directory name and semantic variant

use std::{
    cmp::Ordering as CmpOrdering,
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
};

use crate::{
    config::ConfigSnapshot,
    error::ZevanResult,
    skills::{
        catalog::{ScanRootContext, collect_cached_hashes},
        fs_util::{CollectedSkillFile, collect_skill_tree_sanitized, resolve_skill_payload_dir},
        incremental_scan::physical_slot_key,
        install_health::{GitProbeScope, SkillScopeIndex},
        registry::resolve_skill_targets,
        semantic_diff::compare_skill_trees_semantic,
    },
    store::{SkillRecord, ZevanStore},
};

use super::adopt_scan::{
    ParallelScanMode, materialize_entry_from_raw, scan_physical_roots_parallel,
};
use super::{
    ScanConflictVariant, ScanIndexes, ScannedInstalledEntry, ScannedSkillGroup, SkillScanRoot,
    build_scan_roots_with_targets, dir_name_group_key, same_dir_name,
};

fn compare_normalized_paths(a: &str, b: &str) -> CmpOrdering {
    let norm_a = a.replace('\\', "/");
    let norm_b = b.replace('\\', "/");
    if cfg!(any(windows, target_os = "macos")) {
        norm_a
            .to_ascii_lowercase()
            .cmp(&norm_b.to_ascii_lowercase())
            .then_with(|| norm_a.cmp(&norm_b))
    } else {
        norm_a.cmp(&norm_b)
    }
}

fn compare_installed_entries_deterministic(
    a: &ScannedInstalledEntry,
    b: &ScannedInstalledEntry,
) -> CmpOrdering {
    b.mtime_secs
        .cmp(&a.mtime_secs)
        .then_with(|| a.target_id.cmp(&b.target_id))
        .then_with(|| a.target_client_id.cmp(&b.target_client_id))
        .then_with(|| compare_normalized_paths(&a.path, &b.path))
}

/// Scans shared, client, and registered project roots for all unmanaged skills using parallel stat-cached scans
pub(crate) fn scan_all_for_adopt(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    home_dir: &Path,
) -> ZevanResult<Vec<ScannedSkillGroup>> {
    scan_adopt_groups_internal(store, snapshot, store_dir, home_dir, None)
}

/// Scans only unmanaged groups matching `wanted_dir_keys` to avoid full-machine scans during adoption sync
pub(in crate::skills) fn scan_adopt_groups_for_dir_names(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    home_dir: &Path,
    wanted_dir_keys: &HashSet<String>,
) -> ZevanResult<Vec<ScannedSkillGroup>> {
    scan_adopt_groups_internal(store, snapshot, store_dir, home_dir, Some(wanted_dir_keys))
}

fn scan_adopt_groups_internal(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    home_dir: &Path,
    wanted_dir_keys: Option<&HashSet<String>>,
) -> ZevanResult<Vec<ScannedSkillGroup>> {
    let targets = resolve_skill_targets(store, home_dir)?;
    let scope_index = SkillScopeIndex::build(&targets, snapshot, GitProbeScope::None);
    let roots = build_scan_roots_with_targets(&targets, snapshot)?;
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

    let mut seen_physical_roots: HashSet<String> = HashSet::new();
    let mut unique_roots: Vec<&SkillScanRoot> = Vec::with_capacity(roots.len());
    for root in &roots {
        if seen_physical_roots.insert(physical_slot_key(&root.root_dir)) {
            unique_roots.push(root);
        }
    }

    let phys_results = scan_physical_roots_parallel(
        &unique_roots,
        wanted_dir_keys,
        ParallelScanMode::AdoptFullSummary,
        &indexes,
    );

    let mut all_unmanaged: Vec<ScannedInstalledEntry> = Vec::new();
    for (root, (resolved_root, entries)) in unique_roots.into_iter().zip(phys_results) {
        for raw in entries {
            let entry = materialize_entry_from_raw(root, &resolved_root, raw, &scan_ctx, &indexes);
            if !entry.is_managed {
                all_unmanaged.push(entry);
            }
        }
    }

    let mut by_dir_name: BTreeMap<String, Vec<ScannedInstalledEntry>> = BTreeMap::new();
    for entry in all_unmanaged {
        by_dir_name
            .entry(dir_name_group_key(&entry.dir_name))
            .or_default()
            .push(entry);
    }

    let mut groups = Vec::with_capacity(by_dir_name.len());
    for (_, occurrences) in by_dir_name {
        let dir_name = occurrences[0].dir_name.clone();
        let mut by_semantic_hash: BTreeMap<String, Vec<ScannedInstalledEntry>> = BTreeMap::new();
        for occ in occurrences {
            let sem_key = if occ.is_dangling_link || occ.content_hash.is_empty() {
                format!("dangling:{}", occ.path)
            } else {
                occ.semantic_hash
                    .clone()
                    .unwrap_or_else(|| occ.content_hash.clone())
            };
            by_semantic_hash.entry(sem_key).or_default().push(occ);
        }
        for occs in by_semantic_hash.values_mut() {
            occs.sort_by(compare_installed_entries_deterministic);
        }

        let existing_lib: Vec<&SkillRecord> = library_skills
            .iter()
            .filter(|s| same_dir_name(&s.dir_name, &dir_name))
            .collect();
        let lib_semantic_hashes: Vec<String> = existing_lib
            .iter()
            .map(|lib| {
                let lib_dir = indexes
                    .lib_payload_dirs
                    .get(lib.id.as_str())
                    .map(PathBuf::as_path);
                let fallback;
                let dir_ref = match lib_dir {
                    Some(p) => p,
                    None => {
                        fallback = resolve_skill_payload_dir(store_dir, &lib.id, &lib.dir_name);
                        &fallback
                    }
                };
                collect_cached_hashes(dir_ref)
                    .map(|(_, sem)| sem)
                    .unwrap_or_else(|| lib.content_hash.clone())
            })
            .collect();

        let mut variant_groups: Vec<(String, Vec<ScannedInstalledEntry>)> =
            by_semantic_hash.into_iter().collect();
        variant_groups.sort_by(|(sem_a, occs_a), (sem_b, occs_b)| {
            compare_installed_entries_deterministic(&occs_a[0], &occs_b[0])
                .then_with(|| sem_a.cmp(sem_b))
        });

        let has_conflict = variant_groups.len() > 1
            || (!existing_lib.is_empty()
                && variant_groups
                    .iter()
                    .any(|(sem, _)| !lib_semantic_hashes.contains(sem)));

        let baseline_files: Vec<CollectedSkillFile> = if has_conflict {
            if let Some(first_lib) = existing_lib.first() {
                let lib_dir = indexes
                    .lib_payload_dirs
                    .get(first_lib.id.as_str())
                    .cloned()
                    .unwrap_or_else(|| {
                        resolve_skill_payload_dir(store_dir, &first_lib.id, &first_lib.dir_name)
                    });
                collect_skill_tree_sanitized(&lib_dir)
                    .map(|t| t.files)
                    .unwrap_or_default()
            } else if let Some((_, first_group)) = variant_groups.first() {
                collect_skill_tree_sanitized(Path::new(&first_group[0].path))
                    .map(|t| t.files)
                    .unwrap_or_default()
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        let mut variants = Vec::with_capacity(variant_groups.len());
        for (idx, (_, occs)) in variant_groups.into_iter().enumerate() {
            let sample = &occs[0];
            let diffs = if has_conflict && (idx > 0 || !existing_lib.is_empty()) {
                collect_skill_tree_sanitized(Path::new(&sample.path))
                    .map(|t| compare_skill_trees_semantic(&baseline_files, &t.files).content_diffs)
                    .unwrap_or_default()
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

        groups.push(ScannedSkillGroup {
            dir_name,
            has_conflict,
            existing_library_skill_ids: existing_lib.into_iter().map(|s| s.id.clone()).collect(),
            variants,
        });
    }

    groups.sort_by(|a, b| {
        b.has_conflict
            .cmp(&a.has_conflict)
            .then_with(|| dir_name_group_key(&a.dir_name).cmp(&dir_name_group_key(&b.dir_name)))
            .then_with(|| a.dir_name.cmp(&b.dir_name))
    });
    Ok(groups)
}
