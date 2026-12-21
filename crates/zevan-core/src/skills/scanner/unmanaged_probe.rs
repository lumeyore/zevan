//! Targeted, constant-time probe for unmanaged on-disk copies of a single library skill.

use std::{collections::HashSet, path::Path};

use crate::{
    error::ZevanResult,
    skills::{
        catalog::{collect_cached_hashes, has_skill_md_fast},
        fs_links::{is_link_entry, link_points_to},
        fs_util::{format_posix_path, resolve_skill_payload_dir},
        git_exclude::same_install_slot,
        incremental_scan::physical_slot_key,
        install_health::ResolvedSkillInstall,
        registry::{ResolvedSkillTarget, SkillTargetKind, canonical_target_id},
    },
    store::{SkillRecord, ZevanStore},
};

/// Unmanaged local skill copy detected at a known shared or client root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct UnmanagedSkillLocation {
    pub target_kind: SkillTargetKind,
    pub target_id: String,
    pub target_label: String,
    pub icon_id: String,
    pub path: String,
    pub same_content: bool,
    pub is_symlink: bool,
}

/// Probes known shared and client directories for unmanaged folders matching `skill.dir_name` without full-machine scanning.
pub(crate) fn probe_unmanaged_locations_for_skill(
    store: &ZevanStore,
    store_dir: &Path,
    targets: &[ResolvedSkillTarget],
    skill: &SkillRecord,
    installs: &[ResolvedSkillInstall],
) -> ZevanResult<Vec<UnmanagedSkillLocation>> {
    if skill.dir_name.trim().is_empty() {
        return Ok(Vec::new());
    }

    let all_installs = store.list_all_skill_installs()?;
    let library_dir = resolve_skill_payload_dir(store_dir, &skill.id, &skill.dir_name);
    let mut seen_parent_slots = HashSet::with_capacity(targets.len());
    let mut found = Vec::new();

    for target in targets {
        if !matches!(
            target.target_kind,
            SkillTargetKind::Shared | SkillTargetKind::Client
        ) {
            continue;
        }
        // Deduplicate aliased roots such as `zed` sharing `~/.agents/skills` with `shared`
        if !seen_parent_slots.insert(physical_slot_key(&target.global_dir)) {
            continue;
        }
        let target_canon = canonical_target_id(&target.id);
        if installs.iter().any(|inst| {
            inst.record.target_kind == target.target_kind.as_str()
                && canonical_target_id(&inst.record.target_id) == target_canon
        }) {
            continue;
        }
        if !target.global_dir.is_dir() {
            continue;
        }

        let candidate_dir = target.global_dir.join(&skill.dir_name);
        if !candidate_dir.is_dir() || !has_skill_md_fast(&candidate_dir) {
            continue;
        }
        if all_installs
            .iter()
            .any(|inst| same_install_slot(Path::new(&inst.target_path), &candidate_dir))
        {
            continue;
        }

        let is_symlink = is_link_entry(&candidate_dir);
        let same_content = if is_symlink && link_points_to(&candidate_dir, &library_dir) {
            true
        } else if !skill.content_hash.is_empty() {
            collect_cached_hashes(&candidate_dir)
                .is_some_and(|(raw_hash, _)| raw_hash == skill.content_hash)
        } else {
            false
        };

        found.push(UnmanagedSkillLocation {
            target_kind: target.target_kind,
            target_id: target.id.clone(),
            target_label: target.display_name.clone(),
            icon_id: target.icon_id.clone(),
            path: format_posix_path(&candidate_dir),
            same_content,
            is_symlink,
        });
    }

    Ok(found)
}
