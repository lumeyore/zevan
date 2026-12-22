//! Unified read-only skill catalog aggregating library skills and discovered local locations.

mod entry_cache;
mod tree_cache;

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

pub(super) use self::entry_cache::{ScanEntryCache, ScannedSummaryCache, ScannedTreeCache};
pub(crate) use self::tree_cache::invalidate_external_skill_stat_cache;
#[cfg(test)]
pub(super) use self::tree_cache::test_external_cache_counters_for_dir;
pub(super) use self::tree_cache::{
    ScanRootContext, ScannedSkillSummary, SummaryScanTier, collect_cached_hashes,
    collect_external_skill_summary_tiered, has_skill_md_fast, resolve_library_summary_for_link,
};
use crate::{
    config::ConfigSnapshot,
    error::ZevanResult,
    skills::{
        diagnostics::{
            ProjectOriginSignals, ProjectSkillOrigin, SkillShadowDiagnostic,
            UniversalDirectorySummary, classify_project_skill_origin,
            link_resolves_outside_project, summarize_universal_directory,
        },
        diff::SkillFileDiff,
        frontmatter::SkillSecurityWarning,
        fs_links::{link_points_to, resolve_parent_symlinks},
        fs_util::{CollectedSkillFile, format_posix_path, resolve_skill_payload_dir},
        incremental_scan::{
            IncrementalScanRequest, SourceScanFailure, physical_slot_key,
            scan_skill_sources_with_tree_cache,
        },
        registry::{ResolvedSkillTarget, SkillTargetKind, resolve_skill_targets},
        scanner::{ScannedInstalledEntry, dir_name_group_key},
        semantic_diff::{
            compare_skill_trees_semantic, compute_semantic_content_hash,
            has_recognized_magpie_metadata,
        },
        versions::is_skill_disk_stat_cached,
    },
    store::{SkillRecord, ZevanStore},
};

/// Whether a unified skill row exists in the library, locally on disk, or both.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SkillManagementState {
    ManagedOnly,
    LocalOnly,
    ManagedAndLocal,
}

impl SkillManagementState {
    /// Returns the wire-stable snake_case state identifier.
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::ManagedOnly => "managed_only",
            Self::LocalOnly => "local_only",
            Self::ManagedAndLocal => "managed_and_local",
        }
    }
}

/// Client or target badge attributed to an aggregated skill row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SkillClientAttribution {
    pub target_kind: SkillTargetKind,
    pub target_id: String,
    pub target_client_id: String,
    pub display_name: String,
    pub icon_id: String,
    pub is_indirect_shared: bool,
}

/// Traceable on-disk location for one discovered skill occurrence.
#[derive(Debug, Clone)]
pub(crate) struct DiscoveredSkillLocation {
    pub entry: ScannedInstalledEntry,
    pub physical_path: String,
    pub is_shared_physical_alias: bool,
    pub project_origin: Option<ProjectSkillOrigin>,
    pub shadow_diagnostics: Vec<SkillShadowDiagnostic>,
}

/// Content-grouped variant within an aggregated same-name skill row.
#[derive(Debug, Clone)]
pub(crate) struct AggregatedSkillVariant {
    pub semantic_hash: String,
    pub raw_content_hashes: Vec<String>,
    pub sample_path: Option<String>,
    pub display_name: String,
    pub description: String,
    pub library_skill_ids: Vec<String>,
    pub physical_location_count: usize,
    pub locations: Vec<DiscoveredSkillLocation>,
    pub diffs_from_baseline: Vec<SkillFileDiff>,
    pub metadata_only_diffs: Vec<SkillFileDiff>,
    pub warnings: Vec<SkillSecurityWarning>,
}

/// Single aggregated row merging library skills and local occurrences sharing a `dir_name`.
#[derive(Debug, Clone)]
pub(crate) struct AggregatedSkillRow {
    pub dir_name: String,
    pub display_name: String,
    pub description: String,
    pub management_state: SkillManagementState,
    pub library_skill_ids: Vec<String>,
    pub has_content_conflict: bool,
    pub has_source_metadata_only_diff: bool,
    pub physical_location_count: usize,
    pub total_occurrence_count: usize,
    pub client_badges: Vec<SkillClientAttribution>,
    pub variants: Vec<AggregatedSkillVariant>,
}

/// Unified read-only catalog across the central library, shared directory, clients, and projects.
#[derive(Debug, Clone)]
pub(crate) struct UnifiedSkillCatalog {
    pub rows: Vec<AggregatedSkillRow>,
    pub universal_summary: UniversalDirectorySummary,
    pub failed_sources: Vec<SourceScanFailure>,
}

fn compute_entry_project_origin(
    entry: &ScannedInstalledEntry,
    files: &[CollectedSkillFile],
    library_skills: &[SkillRecord],
    store_dir: &Path,
    snapshot: &ConfigSnapshot,
) -> Option<ProjectSkillOrigin> {
    if entry.target_kind != SkillTargetKind::Project {
        return None;
    }
    let entry_path = Path::new(&entry.path);
    let links_to_library = entry.is_link
        && library_skills.iter().any(|lib| {
            link_points_to(
                entry_path,
                &resolve_skill_payload_dir(store_dir, &lib.id, &lib.dir_name),
            )
        });
    let links_outside_project = entry.is_link
        && !links_to_library
        && snapshot.projects.get(&entry.target_id).is_some_and(|proj| {
            link_resolves_outside_project(Path::new(&proj.data.root), entry_path)
        });
    Some(classify_project_skill_origin(ProjectOriginSignals {
        git_tracked: entry.git_tracked,
        has_managed_install_record: entry.is_managed,
        links_to_library,
        git_excluded: entry.git_excluded,
        has_recognized_source_metadata: has_recognized_magpie_metadata(files),
        links_outside_project,
    }))
}

fn collect_client_badges(
    locations: &[DiscoveredSkillLocation],
    targets: &[ResolvedSkillTarget],
) -> Vec<SkillClientAttribution> {
    let mut badges = Vec::new();
    let mut seen: HashSet<(SkillTargetKind, String, String)> = HashSet::new();
    let mut push_badge = |badge: SkillClientAttribution| {
        let key = (
            badge.target_kind,
            badge.target_id.clone(),
            badge.target_client_id.clone(),
        );
        if seen.insert(key) {
            badges.push(badge);
        }
    };

    for loc in locations {
        push_badge(SkillClientAttribution {
            target_kind: loc.entry.target_kind,
            target_id: loc.entry.target_id.clone(),
            target_client_id: loc.entry.target_client_id.clone(),
            display_name: loc.entry.target_name.clone(),
            icon_id: loc.entry.icon_id.clone(),
            is_indirect_shared: false,
        });
        if loc.entry.target_kind == SkillTargetKind::Shared {
            for target in targets
                .iter()
                .filter(|t| t.target_kind == SkillTargetKind::Client && t.reads_global_universal)
            {
                push_badge(SkillClientAttribution {
                    target_kind: SkillTargetKind::Client,
                    target_id: target.id.clone(),
                    target_client_id: String::new(),
                    display_name: target.display_name.clone(),
                    icon_id: target.icon_id.clone(),
                    is_indirect_shared: true,
                });
            }
        }
    }
    badges
}

struct CatalogVariantSlot {
    lib_ids: Vec<String>,
    locations: Vec<DiscoveredSkillLocation>,
    sample_files: Vec<CollectedSkillFile>,
    distinct_raw_trees: Vec<(String, Vec<CollectedSkillFile>)>,
    raw_hashes: Vec<String>,
    sample_path: Option<String>,
    display_name: String,
    description: String,
    warnings: Vec<SkillSecurityWarning>,
}

impl CatalogVariantSlot {
    fn record_raw_tree(&mut self, raw_hash: String, files: &[CollectedSkillFile]) {
        if raw_hash.is_empty() {
            return;
        }
        if !files.is_empty() && !self.distinct_raw_trees.iter().any(|(h, _)| h == &raw_hash) {
            self.distinct_raw_trees
                .push((raw_hash.clone(), files.to_vec()));
        }
        self.raw_hashes.push(raw_hash);
    }
}

struct CatalogBuildOutcome {
    catalog: UnifiedSkillCatalog,
    #[cfg(test)]
    tree_disk_reads: usize,
    #[cfg(test)]
    shadow_read_dir_count: usize,
}

/// Builds the unified read-only skill catalog aggregating library skills and local occurrences by `dir_name`.
pub(crate) fn build_unified_skill_catalog(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    home_dir: &Path,
) -> ZevanResult<UnifiedSkillCatalog> {
    Ok(build_unified_skill_catalog_inner(store, snapshot, store_dir, home_dir)?.catalog)
}

fn build_unified_skill_catalog_inner(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    store_dir: &Path,
    home_dir: &Path,
) -> ZevanResult<CatalogBuildOutcome> {
    let targets = resolve_skill_targets(store, home_dir)?;
    let universal_summary = summarize_universal_directory(&targets);
    let library_skills = store.list_skills()?;
    let mut tree_cache = ScannedTreeCache::default();
    for lib in &library_skills {
        let lib_dir = resolve_skill_payload_dir(store_dir, &lib.id, &lib.dir_name);
        if !is_skill_disk_stat_cached(&lib_dir, &lib.id, &lib.content_hash) {
            let _ = tree_cache.get_or_collect(&lib_dir);
        }
    }

    let cancel = CancellationToken::new();
    let scan = scan_skill_sources_with_tree_cache(
        store,
        snapshot,
        IncrementalScanRequest {
            store_dir,
            home_dir,
            scan_id: "catalog-snapshot",
            cancel: &cancel,
            source_key_filter: None,
        },
        Some(&mut tree_cache),
        true,
        |_| {},
    )?;
    #[cfg(test)]
    let scope_read_dir_count = scan.scope_read_dir_count;

    let mut lib_by_group: BTreeMap<String, Vec<&SkillRecord>> = BTreeMap::new();
    for lib in &library_skills {
        lib_by_group
            .entry(dir_name_group_key(&lib.dir_name))
            .or_default()
            .push(lib);
    }

    let mut entries_by_group: BTreeMap<String, Vec<ScannedInstalledEntry>> = BTreeMap::new();
    for entry in scan.discovered_entries {
        entries_by_group
            .entry(dir_name_group_key(&entry.dir_name))
            .or_default()
            .push(entry);
    }

    let lib_by_id: HashMap<&str, &SkillRecord> =
        library_skills.iter().map(|s| (s.id.as_str(), s)).collect();
    let mut all_keys: Vec<String> = lib_by_group
        .keys()
        .chain(entries_by_group.keys())
        .cloned()
        .collect();
    all_keys.sort();
    all_keys.dedup();

    let mut rows = Vec::with_capacity(all_keys.len());
    for group_key in all_keys {
        let libs = lib_by_group.remove(&group_key).unwrap_or_default();
        let occs = entries_by_group.remove(&group_key).unwrap_or_default();
        let dir_name = libs
            .first()
            .map(|l| l.dir_name.clone())
            .or_else(|| occs.first().map(|o| o.dir_name.clone()))
            .unwrap_or_else(|| group_key.clone());

        let management_state = match (!libs.is_empty(), !occs.is_empty()) {
            (true, false) => SkillManagementState::ManagedOnly,
            (false, true) => SkillManagementState::LocalOnly,
            (true, true) => SkillManagementState::ManagedAndLocal,
            (false, false) => continue,
        };

        let mut variant_map: BTreeMap<String, CatalogVariantSlot> = BTreeMap::new();
        let mut seen_physical_row: HashSet<String> = HashSet::new();

        for lib in &libs {
            let lib_dir = resolve_skill_payload_dir(store_dir, &lib.id, &lib.dir_name);
            let tree_opt = tree_cache.get_by_slot_key(&physical_slot_key(&lib_dir));
            let (files, raw_hash, sem_hash) = if let Some(tree) = tree_opt {
                let raw = if tree.content_hash.is_empty() {
                    lib.content_hash.clone()
                } else {
                    tree.content_hash.clone()
                };
                let sem = if tree.files.is_empty() {
                    lib.content_hash.clone()
                } else {
                    compute_semantic_content_hash(&tree.files)
                };
                (tree.files.clone(), raw, sem)
            } else {
                let (raw, sem) = collect_cached_hashes(&lib_dir)
                    .unwrap_or_else(|| (lib.content_hash.clone(), lib.content_hash.clone()));
                (Vec::new(), raw, sem)
            };
            let entry = variant_map
                .entry(sem_hash)
                .or_insert_with(|| CatalogVariantSlot {
                    lib_ids: Vec::new(),
                    locations: Vec::new(),
                    sample_files: files.clone(),
                    distinct_raw_trees: Vec::new(),
                    raw_hashes: Vec::new(),
                    sample_path: Some(format_posix_path(&lib_dir)),
                    display_name: lib.display_name.clone(),
                    description: lib.description.clone(),
                    warnings: Vec::new(),
                });
            entry.lib_ids.push(lib.id.clone());
            entry.record_raw_tree(raw_hash, &files);
        }

        let mut all_locations_for_badges = Vec::with_capacity(occs.len());
        for occ in occs {
            let occ_path = PathBuf::from(&occ.path);
            let physical = format_posix_path(&resolve_parent_symlinks(&occ_path));
            let phys_key = physical_slot_key(&occ_path);
            let is_shared_physical_alias = !seen_physical_row.insert(phys_key.clone());
            let tree_opt = if occ.is_dangling_link || occ.content_hash.is_empty() {
                None
            } else {
                tree_cache.get_by_slot_key(&phys_key)
            };
            let files = tree_opt.map(|t| t.files.clone()).unwrap_or_default();
            let raw_hash = if !occ.content_hash.is_empty() {
                occ.content_hash.clone()
            } else {
                tree_opt.map(|t| t.content_hash.clone()).unwrap_or_default()
            };
            let sem_hash = if occ.is_dangling_link || files.is_empty() {
                format!("dangling:{}", occ.path)
            } else {
                occ.semantic_hash
                    .clone()
                    .unwrap_or_else(|| compute_semantic_content_hash(&files))
            };
            let project_origin =
                compute_entry_project_origin(&occ, &files, &library_skills, store_dir, snapshot);
            let shadow_diagnostics = occ.shadow_diagnostics.clone();
            let location = DiscoveredSkillLocation {
                entry: occ.clone(),
                physical_path: physical,
                is_shared_physical_alias,
                project_origin,
                shadow_diagnostics,
            };
            all_locations_for_badges.push(location.clone());
            let slot = variant_map
                .entry(sem_hash)
                .or_insert_with(|| CatalogVariantSlot {
                    lib_ids: Vec::new(),
                    locations: Vec::new(),
                    sample_files: files.clone(),
                    distinct_raw_trees: Vec::new(),
                    raw_hashes: Vec::new(),
                    sample_path: Some(occ.path.clone()),
                    display_name: occ.display_name.clone(),
                    description: occ.description.clone(),
                    warnings: occ.warnings.clone(),
                });
            slot.locations.push(location);
            slot.record_raw_tree(raw_hash, &files);
        }

        let (baseline_sem_hash, mut baseline_files) = variant_map
            .iter()
            .find(|(_, v)| !v.lib_ids.is_empty() && !v.sample_files.is_empty())
            .or_else(|| variant_map.iter().find(|(_, v)| !v.lib_ids.is_empty()))
            .or_else(|| variant_map.iter().next())
            .map(|(k, v)| (k.clone(), v.sample_files.clone()))
            .unwrap_or_default();

        let has_content_conflict = variant_map.len() > 1;
        let mut ordered_variants = Vec::with_capacity(variant_map.len());
        if let Some(base_slot) = variant_map.remove(&baseline_sem_hash) {
            ordered_variants.push((baseline_sem_hash.clone(), base_slot));
        }
        ordered_variants.extend(variant_map);

        if has_content_conflict
            && baseline_files.is_empty()
            && let Some((_, base_slot)) = ordered_variants.first_mut()
            && let Some(base_lib_id) = base_slot.lib_ids.first()
            && let Some(lib) = lib_by_id.get(base_lib_id.as_str())
        {
            let lib_dir = resolve_skill_payload_dir(store_dir, &lib.id, &lib.dir_name);
            if let Some(tree) = tree_cache.get_or_collect(&lib_dir) {
                baseline_files = tree.files.clone();
                if base_slot.sample_files.is_empty() {
                    base_slot.sample_files = baseline_files.clone();
                }
            }
        }

        let mut has_source_metadata_only_diff = false;
        let mut variants = Vec::with_capacity(ordered_variants.len());

        for (sem_hash, mut slot) in ordered_variants {
            slot.raw_hashes.sort();
            slot.raw_hashes.dedup();

            if slot.raw_hashes.len() > 1 && slot.distinct_raw_trees.len() < slot.raw_hashes.len() {
                for lib_id in slot.lib_ids.clone() {
                    if let Some(lib) = lib_by_id.get(lib_id.as_str()) {
                        let lib_dir = resolve_skill_payload_dir(store_dir, &lib.id, &lib.dir_name);
                        if let Some(tree) = tree_cache.get_or_collect(&lib_dir) {
                            let raw = if tree.content_hash.is_empty() {
                                lib.content_hash.clone()
                            } else {
                                tree.content_hash.clone()
                            };
                            slot.record_raw_tree(raw, &tree.files);
                            if slot.sample_files.is_empty() {
                                slot.sample_files = tree.files.clone();
                            }
                        }
                    }
                }
            }

            let mut metadata_only_diffs = Vec::new();
            if slot.raw_hashes.len() > 1 && slot.distinct_raw_trees.len() >= 2 {
                let first_files = &slot.distinct_raw_trees[0].1;
                for (_, other_files) in slot.distinct_raw_trees.iter().skip(1) {
                    let cmp = compare_skill_trees_semantic(first_files, other_files);
                    if cmp.has_folded_metadata_diffs {
                        metadata_only_diffs.extend(cmp.metadata_only_diffs);
                        has_source_metadata_only_diff = true;
                    }
                }
            }

            if has_content_conflict
                && sem_hash != baseline_sem_hash
                && slot.sample_files.is_empty()
                && let Some(lib_id) = slot.lib_ids.first()
                && let Some(lib) = lib_by_id.get(lib_id.as_str())
            {
                let lib_dir = resolve_skill_payload_dir(store_dir, &lib.id, &lib.dir_name);
                if let Some(tree) = tree_cache.get_or_collect(&lib_dir) {
                    slot.sample_files = tree.files.clone();
                }
            }

            let diffs_from_baseline = if has_content_conflict && sem_hash != baseline_sem_hash {
                compare_skill_trees_semantic(&baseline_files, &slot.sample_files).content_diffs
            } else {
                Vec::new()
            };
            let physical_location_count = slot
                .locations
                .iter()
                .filter(|l| !l.is_shared_physical_alias)
                .count();

            variants.push(AggregatedSkillVariant {
                semantic_hash: sem_hash,
                raw_content_hashes: slot.raw_hashes,
                sample_path: slot.sample_path,
                display_name: slot.display_name,
                description: slot.description,
                library_skill_ids: slot.lib_ids,
                physical_location_count,
                locations: slot.locations,
                diffs_from_baseline,
                metadata_only_diffs,
                warnings: slot.warnings,
            });
        }

        let display_name = libs
            .first()
            .map(|l| l.display_name.clone())
            .or_else(|| variants.first().map(|v| v.display_name.clone()))
            .unwrap_or_else(|| dir_name.clone());
        let description = libs
            .first()
            .map(|l| l.description.clone())
            .or_else(|| variants.first().map(|v| v.description.clone()))
            .unwrap_or_default();
        let client_badges = collect_client_badges(&all_locations_for_badges, &targets);
        let physical_location_count = seen_physical_row.len();
        let total_occurrence_count = all_locations_for_badges.len();

        rows.push(AggregatedSkillRow {
            dir_name,
            display_name,
            description,
            management_state,
            library_skill_ids: libs.into_iter().map(|l| l.id.clone()).collect(),
            has_content_conflict,
            has_source_metadata_only_diff,
            physical_location_count,
            total_occurrence_count,
            client_badges,
            variants,
        });
    }

    rows.sort_by(|a, b| {
        b.has_content_conflict
            .cmp(&a.has_content_conflict)
            .then_with(|| {
                a.dir_name
                    .to_ascii_lowercase()
                    .cmp(&b.dir_name.to_ascii_lowercase())
            })
    });

    Ok(CatalogBuildOutcome {
        catalog: UnifiedSkillCatalog {
            rows,
            universal_summary,
            failed_sources: scan.failed_sources,
        },
        #[cfg(test)]
        tree_disk_reads: tree_cache.disk_reads(),
        #[cfg(test)]
        shadow_read_dir_count: scope_read_dir_count,
    })
}

#[cfg(test)]
mod tests {
    use std::fs;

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
    fn unified_catalog_aggregates_locations_dedups_shared_physical_dir_and_splits_different_content()
     {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("store");
        let home = tmp.path().join("home");
        let proj = tmp.path().join("proj");

        let shared_dir = home.join(".agents/skills/grill-me");
        let claude_dir = home.join(".claude/skills/grill-me");
        let cursor_dir = home.join(".cursor/skills/grill-me");
        let proj_dir = proj.join(".agents/skills/grill-me");
        for dir in [&shared_dir, &claude_dir, &cursor_dir, &proj_dir] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(
            shared_dir.join("SKILL.md"),
            "---\nname: grill-me\n---\nV1\n",
        )
        .unwrap();
        fs::write(
            claude_dir.join("SKILL.md"),
            "---\nname: grill-me\n---\nV1\n",
        )
        .unwrap();
        fs::write(
            cursor_dir.join("SKILL.md"),
            "---\nname: grill-me\n---\nV2\n",
        )
        .unwrap();
        fs::write(proj_dir.join("SKILL.md"), "---\nname: grill-me\n---\nV1\n").unwrap();

        let snap = make_snapshot(vec![("p1", &proj)]);
        let catalog = build_unified_skill_catalog(&store, &snap, &store_dir, &home).unwrap();
        let row = catalog
            .rows
            .iter()
            .find(|r| r.dir_name == "grill-me")
            .unwrap();

        assert_eq!(row.management_state, SkillManagementState::LocalOnly);
        assert!(row.has_content_conflict);
        assert_eq!(row.variants.len(), 2);
        assert_eq!(row.physical_location_count, 4);
        assert!(row.total_occurrence_count >= 5);
        assert!(
            row.client_badges
                .iter()
                .any(|b| b.target_id == "claude-code")
        );
        assert!(row.client_badges.iter().any(|b| b.target_id == "cursor"));
        assert!(row.client_badges.iter().any(|b| b.target_id == "codex"));
    }

    #[test]
    fn managed_and_local_conflict_computes_diffs_from_library_baseline_regardless_of_hash_order() {
        use crate::skills::{
            fs_util::collect_skill_tree_sanitized,
            workbench::{AdmitLibrarySkillSpec, admit_dir_into_library},
        };

        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("store");
        let home = tmp.path().join("home");

        let body_a = "---\nname: alpha\n---\nCandidate A\n";
        let body_b = "---\nname: alpha\n---\nCandidate B\n";
        let probe_a = tmp.path().join("probe_a");
        let probe_b = tmp.path().join("probe_b");
        fs::create_dir_all(&probe_a).unwrap();
        fs::create_dir_all(&probe_b).unwrap();
        fs::write(probe_a.join("SKILL.md"), body_a).unwrap();
        fs::write(probe_b.join("SKILL.md"), body_b).unwrap();
        let hash_a =
            compute_semantic_content_hash(&collect_skill_tree_sanitized(&probe_a).unwrap().files);
        let hash_b =
            compute_semantic_content_hash(&collect_skill_tree_sanitized(&probe_b).unwrap().files);
        assert_ne!(hash_a, hash_b);

        // Place larger hash in library and smaller hash in local dir
        let (lib_src, lib_marker, local_body, local_marker) = if hash_a > hash_b {
            (&probe_a, "Candidate A", body_b, "Candidate B")
        } else {
            (&probe_b, "Candidate B", body_a, "Candidate A")
        };

        admit_dir_into_library(
            &store,
            &store_dir,
            lib_src,
            AdmitLibrarySkillSpec {
                dir_name: "alpha".into(),
                display_name: None,
                variant_note: None,
                source_type: "local".into(),
                source_ref: None,
                source_subpath: None,
                source_commit: None,
                extra_tags: Vec::new(),
                version_note: None,
            },
        )
        .unwrap();

        let local_dir = home.join(".claude/skills/alpha");
        fs::create_dir_all(&local_dir).unwrap();
        fs::write(local_dir.join("SKILL.md"), local_body).unwrap();

        let snap = make_snapshot(vec![]);
        let outcome = build_unified_skill_catalog_inner(&store, &snap, &store_dir, &home).unwrap();
        let row = outcome
            .catalog
            .rows
            .iter()
            .find(|r| r.dir_name == "alpha")
            .unwrap();
        assert_eq!(row.management_state, SkillManagementState::ManagedAndLocal);
        assert!(row.has_content_conflict);
        assert_eq!(row.variants.len(), 2);
        assert!(!row.variants[0].library_skill_ids.is_empty());
        assert!(row.variants[0].diffs_from_baseline.is_empty());
        assert!(row.variants[1].library_skill_ids.is_empty());
        assert_eq!(row.variants[1].diffs_from_baseline.len(), 1);
        let diff = &row.variants[1].diffs_from_baseline[0].unified_diff;
        assert!(diff.contains(&format!("-{lib_marker}")));
        assert!(diff.contains(&format!("+{local_marker}")));
        assert_eq!(outcome.tree_disk_reads, 2);
    }

    #[test]
    fn catalog_detects_library_vs_local_metadata_only_diff_without_third_read() {
        use crate::skills::workbench::{AdmitLibrarySkillSpec, admit_dir_into_library};

        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("store");
        let home = tmp.path().join("home");

        let seed = tmp.path().join("seed");
        fs::create_dir_all(&seed).unwrap();
        fs::write(seed.join("SKILL.md"), "---\nname: meta-lib\n---\nBody\n").unwrap();
        fs::write(
            seed.join(".magpie-library"),
            r#"{"source":"github","repo":"acme/meta","installedAt":"2026-01-01"}"#,
        )
        .unwrap();
        admit_dir_into_library(
            &store,
            &store_dir,
            &seed,
            AdmitLibrarySkillSpec {
                dir_name: "meta-lib".into(),
                display_name: None,
                variant_note: None,
                source_type: "local".into(),
                source_ref: None,
                source_subpath: None,
                source_commit: None,
                extra_tags: Vec::new(),
                version_note: None,
            },
        )
        .unwrap();

        let local_dir = home.join(".claude/skills/meta-lib");
        fs::create_dir_all(&local_dir).unwrap();
        fs::write(
            local_dir.join("SKILL.md"),
            "---\nname: meta-lib\n---\nBody\n",
        )
        .unwrap();
        fs::write(
            local_dir.join(".magpie-library"),
            r#"{"source":"local","repo":"acme/meta","installedAt":"2026-02-02"}"#,
        )
        .unwrap();

        let snap = make_snapshot(vec![]);
        let outcome = build_unified_skill_catalog_inner(&store, &snap, &store_dir, &home).unwrap();
        let row = outcome
            .catalog
            .rows
            .iter()
            .find(|r| r.dir_name == "meta-lib")
            .unwrap();
        assert_eq!(row.management_state, SkillManagementState::ManagedAndLocal);
        assert!(!row.has_content_conflict);
        assert!(row.has_source_metadata_only_diff);
        assert_eq!(row.variants.len(), 1);
        assert_eq!(row.variants[0].metadata_only_diffs.len(), 1);
        assert_eq!(
            row.variants[0].metadata_only_diffs[0].rel_path,
            ".magpie-library"
        );
        assert_eq!(outcome.tree_disk_reads, 2);
    }

    #[test]
    fn catalog_reuses_scanned_trees_and_shadow_index_across_unmanaged_and_link_aliases() {
        use crate::{
            config::SkillInstallMode,
            skills::{
                fs_links::install_skill_target,
                workbench::{AdmitLibrarySkillSpec, admit_dir_into_library},
            },
        };

        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("store");
        let home = tmp.path().join("home");
        let proj = tmp.path().join("proj");

        // Single unmanaged skill must be read from disk exactly once
        let unmanaged_dir = home.join(".claude/skills/solo-unmanaged");
        fs::create_dir_all(&unmanaged_dir).unwrap();
        fs::write(
            unmanaged_dir.join("SKILL.md"),
            "---\nname: solo-unmanaged\n---\nSolo\n",
        )
        .unwrap();
        let snap_empty = make_snapshot(vec![]);
        let solo_outcome =
            build_unified_skill_catalog_inner(&store, &snap_empty, &store_dir, &home).unwrap();
        assert_eq!(solo_outcome.tree_disk_reads, 1);
        assert_eq!(solo_outcome.shadow_read_dir_count, 1);

        // Library skill linked into shared root plus aliased cursor root and project root
        let seed = tmp.path().join("seed-linked");
        fs::create_dir_all(&seed).unwrap();
        fs::write(seed.join("SKILL.md"), "---\nname: linked\n---\nShared\n").unwrap();
        let lib_rec = admit_dir_into_library(
            &store,
            &store_dir,
            &seed,
            AdmitLibrarySkillSpec {
                dir_name: "linked".into(),
                display_name: None,
                variant_note: None,
                source_type: "local".into(),
                source_ref: None,
                source_subpath: None,
                source_commit: None,
                extra_tags: Vec::new(),
                version_note: None,
            },
        )
        .unwrap();
        let lib_payload = resolve_skill_payload_dir(&store_dir, &lib_rec.id, &lib_rec.dir_name);
        let shared_root = home.join(".agents/skills");
        let shared_linked = shared_root.join("linked");
        let (link_mode, _) =
            install_skill_target(&lib_payload, &shared_linked, SkillInstallMode::Link, true)
                .unwrap();
        let cursor_root = home.join(".cursor/skills");
        let (alias_mode, _) =
            install_skill_target(&shared_root, &cursor_root, SkillInstallMode::Link, true).unwrap();

        let proj_dir = proj.join(".agents/skills/solo-unmanaged");
        fs::create_dir_all(&proj_dir).unwrap();
        fs::write(
            proj_dir.join("SKILL.md"),
            "---\nname: solo-unmanaged\n---\nProj\n",
        )
        .unwrap();

        let snap = make_snapshot(vec![("p1", &proj)]);
        let outcome = build_unified_skill_catalog_inner(&store, &snap, &store_dir, &home).unwrap();

        // Count tree reads for unmanaged claude, unmanaged proj, and library
        let expected_tree_reads = 3
            + usize::from(link_mode != SkillInstallMode::Link)
            + usize::from(alias_mode != SkillInstallMode::Link);
        assert_eq!(outcome.tree_disk_reads, expected_tree_reads);

        // Count shadow root reads across unique existing physical roots
        let expected_shadow_reads = 3 + usize::from(alias_mode != SkillInstallMode::Link);
        assert_eq!(outcome.shadow_read_dir_count, expected_shadow_reads);
    }
}
