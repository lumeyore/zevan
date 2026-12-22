//! Per-request physical-slot caches for full skill trees and lightweight summaries

use std::{collections::HashMap, path::Path};

use super::tree_cache::{
    ScannedSkillSummary, SummaryScanTier, collect_external_skill_summary_tiered,
};
use crate::skills::{
    fs_util::{CollectedSkillTree, collect_skill_tree_sanitized},
    incremental_scan::physical_slot_key,
};

/// Per-request cache of collected skill trees keyed by `physical_slot_key`
#[derive(Default)]
pub(in crate::skills) struct ScannedTreeCache {
    entries: HashMap<String, Option<CollectedSkillTree>>,
    #[cfg(test)]
    disk_reads: usize,
}

impl ScannedTreeCache {
    /// Collects or reuses the sanitized skill tree for `path` keyed by its physical slot
    pub(in crate::skills) fn get_or_collect(&mut self, path: &Path) -> Option<&CollectedSkillTree> {
        let key = physical_slot_key(path);
        if !self.entries.contains_key(&key) {
            #[cfg(test)]
            {
                self.disk_reads += 1;
            }
            self.entries
                .insert(key.clone(), collect_skill_tree_sanitized(path).ok());
        }
        self.entries.get(&key).and_then(Option::as_ref)
    }

    /// Returns a previously collected tree matching `slot_key` without reading disk
    pub(in crate::skills) fn get_by_slot_key(&self, slot_key: &str) -> Option<&CollectedSkillTree> {
        self.entries.get(slot_key).and_then(Option::as_ref)
    }

    #[cfg(test)]
    pub(in crate::skills) fn disk_reads(&self) -> usize {
        self.disk_reads
    }
}

/// Per-scan cache of lightweight skill summaries keyed by physical slot without retaining file trees
#[derive(Default)]
pub(in crate::skills) struct ScannedSummaryCache {
    entries: HashMap<String, Option<ScannedSkillSummary>>,
    #[cfg(test)]
    disk_reads: usize,
}

impl ScannedSummaryCache {
    /// Collects or reuses lightweight summary metadata for `path` keyed by its physical slot
    pub(in crate::skills) fn get_or_collect(
        &mut self,
        path: &Path,
    ) -> Option<&ScannedSkillSummary> {
        let key = physical_slot_key(path);
        if !self.entries.contains_key(&key) {
            #[cfg(test)]
            {
                self.disk_reads += 1;
            }
            let summary = collect_external_skill_summary_tiered(path, SummaryScanTier::FullSummary);
            self.entries.insert(key.clone(), summary);
        }
        self.entries.get(&key).and_then(Option::as_ref)
    }

    #[cfg(test)]
    pub(in crate::skills) fn disk_reads(&self) -> usize {
        self.disk_reads
    }
}

/// Physical-slot scan cache supporting either full tree retention or lightweight summary reuse
pub(in crate::skills) enum ScanEntryCache<'a> {
    FullTree(&'a mut ScannedTreeCache),
    Summary(&'a mut ScannedSummaryCache),
}

impl ScanEntryCache<'_> {
    /// Returns extracted summary metadata for `path`, reading disk at most once per physical slot
    pub(in crate::skills) fn get_or_collect_summary(
        &mut self,
        path: &Path,
    ) -> Option<ScannedSkillSummary> {
        match self {
            Self::FullTree(cache) => cache
                .get_or_collect(path)
                .map(|tree| ScannedSkillSummary::from_tree_at_path(tree, path)),
            Self::Summary(cache) => cache.get_or_collect(path).cloned(),
        }
    }
}
