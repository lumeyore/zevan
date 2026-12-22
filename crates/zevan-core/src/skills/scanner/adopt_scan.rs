//! Full-machine unmanaged skill adoption scan, pre-indexed lookups, and bounded parallel scanning.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize as StdAtomicUsize, Ordering},
    time::UNIX_EPOCH,
};

use chrono::DateTime;

use crate::{
    config::SkillInstallMode,
    skills::{
        catalog::{
            ScanRootContext, ScannedSkillSummary, SummaryScanTier,
            collect_external_skill_summary_tiered, has_skill_md_fast,
            resolve_library_summary_for_link,
        },
        diagnostics::{ShadowDiagnosisQuery, diagnose_skill_shadowing_with_scope_index},
        frontmatter::SkillSecurityWarning,
        fs_links::{is_link_entry, resolve_parent_symlinks},
        fs_util::{format_posix_path, resolve_skill_payload_dir, strip_verbatim_prefix},
        install_health::{
            SkillInstallHealth, detect_same_scope_shadow_with_index,
            detect_scope_conflict_with_index, evaluate_install_health_with_hash,
            parse_install_mode,
        },
        registry::canonical_target_id,
    },
};

use super::{
    ScanIndexes, ScannedInstalledEntry, SkillScanRoot, dir_name_group_key, install_in_root_scope,
};

const MAX_PARALLEL_SCAN_THREADS: usize = 6;

/// Controls tiered summary collection in parallel physical directory workers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ParallelScanMode {
    ClientInstalledView,
    AdoptFullSummary,
}

/// Pre-scanned physical entry returned from deduplicated parallel directory workers.
#[derive(Clone)]
pub(super) struct RawPhysicalDirEntry {
    pub dir_name: String,
    pub is_link: bool,
    pub is_dangling_link: bool,
    pub link_target: Option<String>,
    pub canon_link_target: Option<PathBuf>,
    pub mtime_secs: i64,
    pub summary: Option<ScannedSkillSummary>,
}

struct ParallelWorkItem {
    phys_root_idx: usize,
    entry_idx: usize,
    dir_name: String,
    path: PathBuf,
    slot_path: PathBuf,
}

pub(super) fn entry_mtime_secs(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn format_updated_at_iso(mtime_secs: i64) -> Option<String> {
    if mtime_secs <= 0 {
        return None;
    }
    DateTime::from_timestamp(mtime_secs, 0)
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

fn process_physical_work_item(
    item: &ParallelWorkItem,
    resolved_root: &Path,
    root_target_kind: crate::skills::registry::SkillTargetKind,
    root_target_id: &str,
    mode: ParallelScanMode,
    indexes: &ScanIndexes<'_>,
    duplicate_dir_keys: &HashSet<String>,
) -> Option<(usize, usize, RawPhysicalDirEntry)> {
    let is_link = is_link_entry(&item.path);
    if !is_link && !item.path.is_dir() {
        return None;
    }
    let link_target = if is_link {
        fs::read_link(&item.path)
            .ok()
            .map(|p| format_posix_path(&p))
    } else {
        None
    };
    let canon_link_target = if is_link {
        fs::canonicalize(&item.path).ok()
    } else {
        None
    };
    let is_dangling_link = is_link && canon_link_target.is_none();
    let slot_installs =
        indexes.installs_for_slot(Some(resolved_root), &item.slot_path, &item.dir_name);
    let has_skill_md = !is_dangling_link && has_skill_md_fast(&item.path);
    if !has_skill_md && slot_installs.is_empty() && !is_dangling_link {
        return None;
    }

    let linked_lib = canon_link_target
        .as_ref()
        .and_then(|canon| indexes.libs_by_canon_payload.get(canon).copied());
    let mtime_secs = entry_mtime_secs(&item.path);

    let summary = if is_dangling_link {
        None
    } else {
        match mode {
            ParallelScanMode::AdoptFullSummary => {
                let is_managed_in_scope = slot_installs.iter().any(|inst| {
                    indexes.lib_by_id.contains_key(inst.skill_id.as_str())
                        && (root_target_kind != crate::skills::registry::SkillTargetKind::Project
                            || install_in_root_scope(inst, root_target_kind, root_target_id))
                });
                if is_managed_in_scope {
                    collect_external_skill_summary_tiered(&item.path, SummaryScanTier::Light)
                } else {
                    collect_external_skill_summary_tiered(&item.path, SummaryScanTier::FullSummary)
                }
            }
            ParallelScanMode::ClientInstalledView => {
                if let Some(lib) = linked_lib
                    && let Some(lib_dir) = indexes.lib_payload_dirs.get(lib.id.as_str())
                {
                    Some(resolve_library_summary_for_link(lib_dir, lib))
                } else {
                    let needs_copy_health = slot_installs.iter().any(|inst| {
                        indexes.lib_by_id.contains_key(inst.skill_id.as_str())
                            && parse_install_mode(&inst.mode) != SkillInstallMode::Link
                    });
                    let dir_key = dir_name_group_key(&item.dir_name);
                    let has_same_name_lib = indexes.libs_by_dir_key.contains_key(&dir_key);
                    let has_duplicate_on_disk = duplicate_dir_keys.contains(&dir_key);
                    let tier = if needs_copy_health || has_same_name_lib || has_duplicate_on_disk {
                        SummaryScanTier::ContentHash
                    } else {
                        SummaryScanTier::Light
                    };
                    collect_external_skill_summary_tiered(&item.path, tier)
                }
            }
        }
    };

    Some((
        item.phys_root_idx,
        item.entry_idx,
        RawPhysicalDirEntry {
            dir_name: item.dir_name.clone(),
            is_link,
            is_dangling_link,
            link_target,
            canon_link_target,
            mtime_secs,
            summary,
        },
    ))
}

/// Scans deduplicated physical roots once in parallel using bounded `std::thread::scope` workers.
pub(super) fn scan_physical_roots_parallel(
    phys_roots: &[&SkillScanRoot],
    wanted_dir_keys: Option<&HashSet<String>>,
    mode: ParallelScanMode,
    indexes: &ScanIndexes<'_>,
) -> Vec<(PathBuf, Vec<RawPhysicalDirEntry>)> {
    let mut resolved_roots = Vec::with_capacity(phys_roots.len());
    let mut work_items = Vec::new();
    for (phys_idx, root) in phys_roots.iter().enumerate() {
        let resolved_root = resolve_parent_symlinks(&root.root_dir);
        resolved_roots.push(resolved_root.clone());
        if !root.root_dir.is_dir() {
            continue;
        }
        let Ok(read_dir) = fs::read_dir(&root.root_dir) else {
            continue;
        };
        let mut dir_entries: Vec<_> = read_dir.filter_map(Result::ok).collect();
        dir_entries.sort_by_key(|e| e.file_name());
        for (entry_idx, item) in dir_entries.into_iter().enumerate() {
            let dir_name = item.file_name().to_string_lossy().to_string();
            if dir_name.starts_with('.') {
                continue;
            }
            if let Some(wanted) = wanted_dir_keys
                && !wanted.contains(&dir_name_group_key(&dir_name))
            {
                continue;
            }
            let path = item.path();
            let slot_path = resolved_root.join(&dir_name);
            work_items.push(ParallelWorkItem {
                phys_root_idx: phys_idx,
                entry_idx,
                dir_name,
                path,
                slot_path,
            });
        }
    }

    let mut per_root: Vec<(PathBuf, Vec<RawPhysicalDirEntry>)> = resolved_roots
        .iter()
        .map(|resolved| (resolved.clone(), Vec::new()))
        .collect();
    if work_items.is_empty() {
        return per_root;
    }

    let mut dir_key_counts: HashMap<String, usize> = HashMap::new();
    for item in &work_items {
        *dir_key_counts
            .entry(dir_name_group_key(&item.dir_name))
            .or_insert(0) += 1;
    }
    let duplicate_dir_keys: HashSet<String> = dir_key_counts
        .into_iter()
        .filter_map(|(key, count)| (count >= 2).then_some(key))
        .collect();

    let workers = std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(2)
        .min(MAX_PARALLEL_SCAN_THREADS)
        .min(work_items.len())
        .max(1);

    let mut results = if workers <= 1 {
        work_items
            .iter()
            .filter_map(|item| {
                let root = phys_roots[item.phys_root_idx];
                process_physical_work_item(
                    item,
                    &resolved_roots[item.phys_root_idx],
                    root.target_kind,
                    &root.target_id,
                    mode,
                    indexes,
                    &duplicate_dir_keys,
                )
            })
            .collect::<Vec<_>>()
    } else {
        let next_idx = StdAtomicUsize::new(0);
        let mut merged = Vec::with_capacity(work_items.len());
        std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(workers);
            for _ in 0..workers {
                handles.push(s.spawn(|| {
                    let mut local = Vec::new();
                    loop {
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        let Some(item) = work_items.get(idx) else {
                            break;
                        };
                        let root = phys_roots[item.phys_root_idx];
                        if let Some(res) = process_physical_work_item(
                            item,
                            &resolved_roots[item.phys_root_idx],
                            root.target_kind,
                            &root.target_id,
                            mode,
                            indexes,
                            &duplicate_dir_keys,
                        ) {
                            local.push(res);
                        }
                    }
                    local
                }));
            }
            for h in handles {
                if let Ok(local) = h.join() {
                    merged.extend(local);
                }
            }
        });
        merged
    };

    results.sort_by_key(|(root_idx, entry_idx, _)| (*root_idx, *entry_idx));
    for (root_idx, _, entry) in results {
        per_root[root_idx].1.push(entry);
    }
    per_root
}

/// Converts a pre-scanned physical entry into a `ScannedInstalledEntry` for a specific logical `root`.
pub(super) fn materialize_entry_from_raw(
    root: &SkillScanRoot,
    resolved_root: &Path,
    raw: RawPhysicalDirEntry,
    ctx: &ScanRootContext<'_>,
    indexes: &ScanIndexes<'_>,
) -> ScannedInstalledEntry {
    let slot_path = root.root_dir.join(&raw.dir_name);
    let posix_path = format_posix_path(&slot_path);
    let dir_name = raw.dir_name;
    let is_link = raw.is_link;
    let is_dangling_link = raw.is_dangling_link;
    let link_target = raw.link_target;
    let canon_link_target = raw.canon_link_target;
    let mtime_secs = raw.mtime_secs;

    let root_canon_target_id = canonical_target_id(&root.target_id);
    let root_canon_client_id = canonical_target_id(&root.target_client_id);
    let slot_installs = indexes.installs_for_slot(Some(resolved_root), &slot_path, &dir_name);
    let matched_install = indexes.match_install_for_root(
        &slot_installs,
        root.target_kind,
        root_canon_target_id,
        &root.target_id,
        root_canon_client_id,
    );

    let (
        content_hash,
        semantic_hash,
        summary_canonical_path,
        summary_max_mtime_secs,
        has_skipped_symlinks,
        file_count,
        total_bytes,
        display_name,
        description,
        mut warnings,
    ) = if let Some(s) = raw.summary {
        (
            s.content_hash,
            (!s.semantic_hash.is_empty()).then_some(s.semantic_hash),
            s.canonical_path,
            s.max_mtime_secs,
            s.has_skipped_symlinks,
            s.file_count,
            s.total_bytes,
            s.display_name.unwrap_or_else(|| dir_name.clone()),
            s.description,
            s.warnings,
        )
    } else {
        (
            String::new(),
            None,
            None,
            None,
            false,
            0,
            0,
            dir_name.clone(),
            String::new(),
            Vec::new(),
        )
    };
    let effective_mtime_secs = mtime_secs.max(summary_max_mtime_secs.unwrap_or(0));
    let updated_at = if is_dangling_link {
        None
    } else {
        format_updated_at_iso(effective_mtime_secs)
    };
    let links_to_library = is_link
        && canon_link_target
            .as_ref()
            .is_some_and(|p| indexes.libs_by_canon_payload.contains_key(p));
    let canonical_path = if is_dangling_link {
        None
    } else {
        canon_link_target
            .as_deref()
            .map(|p| format_posix_path(&strip_verbatim_prefix(p)))
            .or(summary_canonical_path)
    };
    if is_dangling_link {
        warnings.push(SkillSecurityWarning {
            severity: "warning".into(),
            category: "dangling_symlink".into(),
            code: "dangling_symlink".into(),
            file_path: String::new(),
            line: 0,
            message: format!(
                "Dangling symlink points to missing target `{}`",
                link_target.as_deref().unwrap_or("unknown")
            ),
            excerpt: link_target.clone().unwrap_or_default(),
        });
    }

    let is_project = root.target_kind == crate::skills::registry::SkillTargetKind::Project;
    let git_tracked = is_project
        && ctx
            .scope_index
            .is_project_target_tracked(&root.target_id, &slot_path);
    let git_excluded = is_project
        && !git_tracked
        && ctx
            .scope_index
            .is_project_target_excluded(&root.target_id, &slot_path);
    let scope_conflict = detect_scope_conflict_with_index(
        ctx.targets,
        ctx.scope_index,
        ctx.snapshot,
        root.target_kind,
        &root.target_id,
        &root.target_client_id,
        &dir_name,
    );
    let shadow_warning = detect_same_scope_shadow_with_index(
        ctx.targets,
        ctx.scope_index,
        ctx.snapshot,
        root.target_kind,
        &root.target_id,
        &root.target_client_id,
        &dir_name,
    );

    if let Some(inst) = matched_install
        && let Some(&lib) = indexes.lib_by_id.get(inst.skill_id.as_str())
    {
        let lib_dir = indexes
            .lib_payload_dirs
            .get(lib.id.as_str())
            .map(PathBuf::as_path);
        let fallback_dir;
        let lib_dir_path = match lib_dir {
            Some(p) => p,
            None => {
                fallback_dir = resolve_skill_payload_dir(ctx.store_dir, &lib.id, &lib.dir_name);
                &fallback_dir
            }
        };
        let health = if parse_install_mode(&inst.mode) == SkillInstallMode::Link
            && is_link
            && canon_link_target.is_some()
            && canon_link_target.as_ref() == indexes.lib_canon_dirs.get(lib.id.as_str())
            && (Path::new(&inst.target_path) == slot_path
                || is_link_entry(Path::new(&inst.target_path)))
        {
            SkillInstallHealth::Ok
        } else {
            let known_hash = (!has_skipped_symlinks && !content_hash.is_empty())
                .then_some(content_hash.as_str());
            evaluate_install_health_with_hash(inst, &lib.content_hash, lib_dir_path, known_hash)
        };
        let target_kind = crate::skills::registry::SkillTargetKind::parse(&inst.target_kind)
            .unwrap_or(root.target_kind);
        let shadow_diagnostics = diagnose_skill_shadowing_with_scope_index(
            ctx.targets,
            ctx.snapshot,
            ctx.scope_index,
            ShadowDiagnosisQuery {
                target_kind,
                target_id: &inst.target_id,
                target_client_id: &inst.target_client_id,
                current_path: &slot_path,
                slug: &dir_name,
            },
        );
        let client_id = if target_kind == crate::skills::registry::SkillTargetKind::Project {
            &inst.target_client_id
        } else {
            &inst.target_id
        };
        let canon_client = canonical_target_id(client_id);
        let real_client = ctx.targets.iter().find(|t| t.id == canon_client);
        let library_matches_content = match health {
            SkillInstallHealth::Ok => Some(true),
            SkillInstallHealth::Stale => Some(false),
            SkillInstallHealth::Broken => None,
        };
        return ScannedInstalledEntry {
            dir_name,
            display_name: if display_name.is_empty() {
                lib.display_name.clone()
            } else {
                display_name
            },
            description: if description.is_empty() {
                lib.description.clone()
            } else {
                description
            },
            target_kind,
            target_id: inst.target_id.clone(),
            target_client_id: inst.target_client_id.clone(),
            target_name: root.target_name.clone(),
            icon_id: real_client.map_or_else(|| root.icon_id.clone(), |t| t.icon_id.clone()),
            path: posix_path,
            is_link,
            is_dangling_link,
            link_target,
            canonical_path,
            links_to_library,
            content_hash,
            semantic_hash,
            file_count,
            total_bytes,
            mtime_secs: effective_mtime_secs,
            updated_at,
            is_managed: true,
            install_id: Some(inst.id.clone()),
            install_mode: Some(inst.mode.clone()),
            library_skill_id: Some(lib.id.clone()),
            library_skill_note: lib.variant_note.clone(),
            library_matches_content,
            status: health.as_str().to_string(),
            has_library_conflict: false,
            git_excluded,
            git_tracked,
            scope_conflict,
            shadow_warning,
            shadow_diagnostics,
            warnings,
        };
    }

    let shadow_diagnostics = diagnose_skill_shadowing_with_scope_index(
        ctx.targets,
        ctx.snapshot,
        ctx.scope_index,
        ShadowDiagnosisQuery {
            target_kind: root.target_kind,
            target_id: &root.target_id,
            target_client_id: &root.target_client_id,
            current_path: &slot_path,
            slug: &dir_name,
        },
    );

    let same_hash_lib = if content_hash.is_empty() {
        None
    } else {
        indexes
            .libs_by_content_hash
            .get(content_hash.as_str())
            .copied()
    };
    let same_name_libs = indexes.libs_by_dir_key.get(&dir_name_group_key(&dir_name));
    let same_name_matched = same_name_libs.and_then(|libs| {
        (!content_hash.is_empty())
            .then(|| {
                libs.iter()
                    .find(|s| s.content_hash == content_hash)
                    .copied()
            })
            .flatten()
    });
    let same_name_lib = same_name_libs.and_then(|libs| libs.first().copied());
    let linked_lib = canon_link_target
        .as_ref()
        .and_then(|canon| indexes.libs_by_canon_payload.get(canon).copied());

    let matched_lib = linked_lib.or(same_name_matched).or(same_hash_lib);
    let has_conflict = matched_lib.is_none() && same_name_lib.is_some();
    let status = if matched_lib.is_some() {
        "ok"
    } else if has_conflict {
        "conflict"
    } else {
        "unmanaged"
    };
    let library_matches_content = if is_dangling_link {
        None
    } else if matched_lib.is_some() {
        Some(true)
    } else if has_conflict {
        Some(false)
    } else {
        None
    };
    let lib_ref = matched_lib.or(same_name_lib);

    ScannedInstalledEntry {
        dir_name,
        display_name,
        description,
        target_kind: root.target_kind,
        target_id: root.target_id.clone(),
        target_client_id: root.target_client_id.clone(),
        target_name: root.target_name.clone(),
        icon_id: root.icon_id.clone(),
        path: posix_path,
        is_link,
        is_dangling_link,
        link_target,
        canonical_path,
        links_to_library,
        content_hash,
        semantic_hash,
        file_count,
        total_bytes,
        mtime_secs: effective_mtime_secs,
        updated_at,
        is_managed: false,
        install_id: None,
        install_mode: None,
        library_skill_id: lib_ref.map(|s| s.id.clone()),
        library_skill_note: lib_ref.and_then(|s| s.variant_note.clone()),
        library_matches_content,
        status: status.to_string(),
        has_library_conflict: has_conflict,
        git_excluded,
        git_tracked,
        scope_conflict,
        shadow_warning,
        shadow_diagnostics,
        warnings,
    }
}
