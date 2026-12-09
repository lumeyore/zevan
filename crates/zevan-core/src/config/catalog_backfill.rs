//! SQLite catalog migration and idempotent startup backfill for `v1 -> v2` single-track upgrades.

use std::collections::HashMap;

use super::{
    ConfigSnapshot, DataPaths, GlobalManifest, ProjectManifest, ProjectScopeMode,
    catalog_scope_key, migration::sanitize_slug_segment,
};
use crate::store::{CatalogMigrationSpec, LegacyCatalogSource, ZevanStore};

/// Migrates SQLite `catalog` rows for project upstreams merged into `global.json` during `v1 -> v2`.
pub(super) fn migrate_v1_catalogs_on_disk(
    paths: &DataPaths,
    global: &GlobalManifest,
    validated_projects: &[(String, std::path::PathBuf, String, ProjectManifest, bool)],
    migrated_entries: &[(String, String, String)],
) -> usize {
    if migrated_entries.is_empty() || !paths.db_file.exists() {
        return 0;
    }
    let project_roots: HashMap<&str, &str> = validated_projects
        .iter()
        .map(|(pid, _, _, manifest, _)| (pid.as_str(), manifest.root.as_str()))
        .collect();
    let mut specs: Vec<CatalogMigrationSpec> = Vec::with_capacity(migrated_entries.len());
    for (old_pid, old_name, new_name) in migrated_entries {
        let Some(def) = global.upstreams.get(new_name) else {
            continue;
        };
        let old_root = project_roots.get(old_pid.as_str()).copied();
        let old_fp = def.catalog_fingerprint(old_root);
        let (effective_scope, effective_root) =
            def.effective_runtime_scope(old_root.map(|r| (old_pid.as_str(), r)));
        let new_project = catalog_scope_key(effective_scope).to_string();
        let new_fp = def.catalog_fingerprint(effective_root);
        specs.push(CatalogMigrationSpec {
            old_upstream: old_name.clone(),
            old_project: old_pid.clone(),
            old_fingerprint: old_fp,
            new_upstream: new_name.clone(),
            new_project,
            new_fingerprint: new_fp,
        });
    }
    match ZevanStore::open(&paths.db_file) {
        Ok(store) if !store.is_read_only() => match store.migrate_catalog_entries(&specs) {
            Ok(count) => count,
            Err(err) => {
                tracing::warn!(error = %err, "failed to migrate SQLite catalog rows during v1 -> v2 upgrade");
                0
            }
        },
        Ok(_) => 0,
        Err(err) => {
            tracing::warn!(error = %err, "failed to open zevan.db for v1 -> v2 catalog migration");
            0
        }
    }
}

/// Collects plausible pre-collision legacy upstream names by stripping an optional `-<attempt>`
/// suffix and matching either the full `pid_slug` or its truncated `1..=6` character prefixes.
fn legacy_collision_base_names(name: &str, pid: &str, snap: &ConfigSnapshot) -> Vec<String> {
    let pid_slug = sanitize_slug_segment(pid);
    let mut stems = vec![name];
    if let Some((prefix, digits)) = name.rsplit_once('-')
        && !prefix.is_empty()
        && !digits.is_empty()
        && digits.bytes().all(|b| b.is_ascii_digit())
    {
        stems.push(prefix);
    }

    let mut pid_parts: Vec<String> = Vec::new();
    if pid_slug.len() > 6 {
        pid_parts.push(pid_slug.clone());
    }
    for len in (1..=pid_slug.len().min(6)).rev() {
        let prefix: String = pid_slug.chars().take(len).collect();
        let trimmed = prefix.trim_matches('-').to_string();
        if !trimmed.is_empty() && !pid_parts.contains(&trimmed) {
            pid_parts.push(trimmed);
        }
    }

    let mut bases = Vec::new();
    for stem in stems {
        for p_part in &pid_parts {
            let suffix = format!("-{p_part}");
            let Some(base) = stem.strip_suffix(&suffix) else {
                continue;
            };
            if base.is_empty() {
                continue;
            }
            if snap
                .global
                .data
                .upstreams
                .get(base)
                .is_some_and(|other| other.project_scope.contains_project(pid))
            {
                continue;
            }
            if !bases.iter().any(|existing| existing == base) {
                bases.push(base.to_string());
            }
        }
    }
    bases
}

/// Idempotently backfills missing v2 catalog rows from legacy project-scoped rows
/// for upstreams migrated into `projectScope.mode == Selected` (including collision-renamed services).
pub(crate) fn backfill_migrated_catalogs(store: &ZevanStore, snap: &ConfigSnapshot) -> usize {
    if store.is_read_only() {
        return 0;
    }
    let mut backfilled = 0usize;
    for (name, def) in &snap.global.data.upstreams {
        if def.project_scope.mode != ProjectScopeMode::Selected
            || def.project_scope.projects.is_empty()
        {
            continue;
        }
        if def.is_project_expanded() {
            for pid in &def.project_scope.projects {
                let Some(pdoc) = snap.projects.get(pid) else {
                    continue;
                };
                let dst_fp = snap.catalog_fingerprint_for(pid, name, def, Some(&pdoc.data.root));
                let scope_key = catalog_scope_key(pid);
                let fp_sources = [(pid.clone(), dst_fp.to_string())];
                let res = match store.backfill_catalog_from_legacy_fingerprints(
                    name,
                    scope_key,
                    dst_fp.as_ref(),
                    &fp_sources,
                ) {
                    Ok(true) => Ok(true),
                    Ok(false) => {
                        let sources: Vec<LegacyCatalogSource> =
                            legacy_collision_base_names(name, pid, snap)
                                .into_iter()
                                .map(|base| LegacyCatalogSource {
                                    old_upstream: base,
                                    old_project: pid.clone(),
                                    old_fingerprint: dst_fp.to_string(),
                                })
                                .collect();
                        if sources.is_empty() {
                            Ok(false)
                        } else {
                            store.backfill_catalog_from_legacy_sources(
                                name,
                                scope_key,
                                dst_fp.as_ref(),
                                &sources,
                            )
                        }
                    }
                    Err(err) => Err(err),
                };
                match res {
                    Ok(true) => backfilled += 1,
                    Ok(false) => {}
                    Err(err) => {
                        tracing::warn!(
                            upstream = %name,
                            project = %pid,
                            error = %err,
                            "failed to backfill renamed project-expanded catalog row on startup"
                        );
                    }
                }
            }
            continue;
        }

        let dst_fp = snap.catalog_fingerprint_for("global", name, def, None);
        let scope_key = catalog_scope_key("global");
        let mut exact_name_sources: Vec<LegacyCatalogSource> = Vec::new();
        let mut fp_sources: Vec<(String, String)> = Vec::new();
        let mut renamed_sources: Vec<LegacyCatalogSource> = Vec::new();
        for pid in &def.project_scope.projects {
            let old_root = snap.projects.get(pid).map(|p| p.data.root.as_str());
            let old_fp = def.catalog_fingerprint(old_root);
            exact_name_sources.push(LegacyCatalogSource {
                old_upstream: name.clone(),
                old_project: pid.clone(),
                old_fingerprint: old_fp.clone(),
            });
            fp_sources.push((pid.clone(), old_fp.clone()));
            for base in legacy_collision_base_names(name, pid, snap) {
                renamed_sources.push(LegacyCatalogSource {
                    old_upstream: base,
                    old_project: pid.clone(),
                    old_fingerprint: old_fp.clone(),
                });
            }
        }
        let res = match store.backfill_catalog_from_legacy_sources(
            name,
            scope_key,
            dst_fp.as_ref(),
            &exact_name_sources,
        ) {
            Ok(true) => Ok(true),
            Ok(false) => match store.backfill_catalog_from_legacy_fingerprints(
                name,
                scope_key,
                dst_fp.as_ref(),
                &fp_sources,
            ) {
                Ok(true) => Ok(true),
                Ok(false) if !renamed_sources.is_empty() => store
                    .backfill_catalog_from_legacy_sources(
                        name,
                        scope_key,
                        dst_fp.as_ref(),
                        &renamed_sources,
                    ),
                other => other,
            },
            Err(err) => Err(err),
        };
        match res {
            Ok(true) => backfilled += 1,
            Ok(false) => {}
            Err(err) => {
                tracing::warn!(
                    upstream = %name,
                    error = %err,
                    "failed to backfill legacy project catalog row on startup"
                );
            }
        }
    }
    if backfilled > 0 {
        tracing::info!(
            backfilled,
            "backfilled migrated project upstream catalogs into unified scope"
        );
    }
    backfilled
}
