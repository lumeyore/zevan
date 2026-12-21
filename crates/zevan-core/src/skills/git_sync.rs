//! Upstream Git update checks and atomic skill pull orchestration.

use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::Arc;

use sha2::{Digest, Sha256};

use crate::{
    error::{ZevanError, ZevanResult},
    skills::{
        frontmatter::{SkillSecurityWarning, extract_frontmatter_from_files},
        fs_util::{
            CollectedSkillTree, build_version_snapshot_records, collect_skill_tree,
            collect_skill_tree_sanitized, resolve_skill_payload_dir,
            stage_collected_tree_into_with,
        },
        git_source::{
            SkillImportStagingCache, StagedImportEntry, StagedSkillCandidate,
            check_git_upstream_update, fetch_latest_git_skill_candidate,
        },
        versions::record_skill_disk_stat_cache,
    },
    store::{SkillGitPullUpdate, SkillRecord, ZevanStore, now_unix_secs},
};

/// Upstream update status for a single Git-sourced library skill.
#[derive(Debug, Clone)]
pub(crate) struct GitSkillUpdateStatus {
    pub skill_id: String,
    pub has_upstream_update: bool,
    pub has_local_edits: bool,
    pub content_hash: String,
}

/// Outcome returned after pulling upstream Git updates into the central library.
#[derive(Debug, Clone)]
pub(crate) struct PullGitUpdateOutcome {
    pub skill: SkillRecord,
    pub fallback_reason: Option<String>,
    pub has_local_edits: bool,
    pub warnings: Vec<SkillSecurityWarning>,
}

/// Compares the current tree with the last imported version.
fn has_skill_local_edits(store: &ZevanStore, id: &str, hash: &str) -> ZevanResult<bool> {
    let versions = store.list_skill_versions(id)?;
    if let Some(latest_import) = versions.iter().find(|v| v.trigger == "import") {
        return Ok(hash != latest_import.content_hash);
    }
    Ok(!versions.is_empty())
}

/// Hashes exact bytes and executable flags to identify the tree approved for replacement.
fn checkout_hash(tree: &CollectedSkillTree) -> String {
    let mut hash = Sha256::new();
    for file in &tree.files {
        hash.update((file.rel_path.len() as u64).to_le_bytes());
        hash.update(file.rel_path.as_bytes());
        hash.update([u8::from(file.is_executable)]);
        hash.update((file.bytes.len() as u64).to_le_bytes());
        hash.update(&file.bytes);
    }
    use std::fmt::Write as _;

    let mut encoded = String::with_capacity(64);
    for byte in hash.finalize() {
        let _ = write!(encoded, "{byte:02x}");
    }
    encoded
}

/// Probes upstream Git commits for a skill snapshot without holding any storage locks.
pub(crate) async fn probe_git_skill_updates(skills: Vec<SkillRecord>) -> Vec<(SkillRecord, bool)> {
    let mut checked = Vec::new();
    for skill in skills {
        if skill.source_type != "git" {
            continue;
        }
        let Some(ref_url) = skill.source_ref.as_deref() else {
            continue;
        };
        let Ok(check) = check_git_upstream_update(ref_url, skill.source_commit.as_deref()).await
        else {
            continue;
        };
        checked.push((skill, check.has_update));
    }
    checked
}

/// Persists upstream check results for skills whose recorded Git baseline still matches.
pub(crate) fn commit_git_skill_check_results(
    store: &ZevanStore,
    store_dir: &Path,
    checked: &[(SkillRecord, bool)],
) -> ZevanResult<Vec<GitSkillUpdateStatus>> {
    let mut results = Vec::new();
    for (skill, has_upstream_update) in checked {
        if let Some(status) = finish_git_check(store, store_dir, skill, *has_upstream_update)? {
            results.push(status);
        }
    }
    Ok(results)
}

/// Checks upstream Git commits across all Git-sourced skills in the library.
#[cfg(test)]
pub(crate) async fn refresh_all_git_skill_updates(
    store: &Arc<ZevanStore>,
    store_dir: &Path,
) -> ZevanResult<Vec<GitSkillUpdateStatus>> {
    let list_store = Arc::clone(store);
    let skills = tokio::task::spawn_blocking(move || list_store.list_skills())
        .await
        .map_err(|err| ZevanError::Internal(format!("git check worker failed: {err}")))??;
    let probed = probe_git_skill_updates(skills).await;
    let check_store = Arc::clone(store);
    let store_dir = store_dir.to_path_buf();
    tokio::task::spawn_blocking(move || {
        commit_git_skill_check_results(&check_store, &store_dir, &probed)
    })
    .await
    .map_err(|err| ZevanError::Internal(format!("git check worker failed: {err}")))?
}

/// Publishes a completed check only when the checked Git source still matches.
fn finish_git_check(
    store: &ZevanStore,
    store_dir: &Path,
    checked: &SkillRecord,
    has_upstream_update: bool,
) -> ZevanResult<Option<GitSkillUpdateStatus>> {
    let library_dir = resolve_skill_payload_dir(store_dir, &checked.id, &checked.dir_name);
    let Ok(tree) = collect_skill_tree(&library_dir) else {
        return Ok(None);
    };
    let Ok(has_local_edits) = has_skill_local_edits(store, &checked.id, &tree.content_hash) else {
        return Ok(None);
    };
    if !store.is_read_only()
        && !store.update_skill_git_state(checked, has_upstream_update, now_unix_secs())?
    {
        return Ok(None);
    }
    Ok(Some(GitSkillUpdateStatus {
        skill_id: checked.id.clone(),
        has_upstream_update,
        has_local_edits,
        content_hash: checkout_hash(&tree),
    }))
}

/// Identifies the local source and checkout read before fetching upstream.
pub(crate) struct GitPullBaseline {
    skill: SkillRecord,
    library_dir: PathBuf,
    checkout_hash: String,
    overwrite_confirmed: bool,
}

impl GitPullBaseline {
    /// Reads the current checkout and validates any explicit overwrite confirmation.
    pub(crate) fn read(
        store: &ZevanStore,
        store_dir: &Path,
        skill_id: &str,
        checked_hash: Option<&str>,
    ) -> ZevanResult<Self> {
        store.ensure_writable()?;
        let skill = store
            .get_skill(skill_id)?
            .ok_or_else(|| ZevanError::NotFound(format!("skill `{skill_id}` not found")))?;
        if skill.source_type != "git" {
            return Err(ZevanError::Validation(
                "only git-sourced skills support upstream pull".into(),
            ));
        }
        if skill.source_ref.is_none() {
            return Err(ZevanError::Validation(
                "git skill has no recorded repository URL".into(),
            ));
        }
        let library_dir = resolve_skill_payload_dir(store_dir, &skill.id, &skill.dir_name);
        let tree = collect_skill_tree(&library_dir)?;
        let checkout_hash = checkout_hash(&tree);
        let allowed = match checked_hash {
            Some(expected) => expected == checkout_hash,
            None => !has_skill_local_edits(store, skill_id, &tree.content_hash)?,
        };
        if !allowed {
            return Err(ZevanError::Conflict(
                "local skill files changed or require overwrite confirmation; check again".into(),
            ));
        }
        Ok(Self {
            skill,
            library_dir,
            checkout_hash,
            overwrite_confirmed: checked_hash.is_some(),
        })
    }

    /// Fetches the candidate without holding the skill storage write lock.
    pub(crate) async fn fetch(
        &self,
        staging_cache: &SkillImportStagingCache,
        staging_dir: &Path,
    ) -> ZevanResult<(StagedImportEntry, StagedSkillCandidate)> {
        let source = self.skill.source_ref.as_deref().ok_or_else(|| {
            ZevanError::Validation("git skill has no recorded repository URL".into())
        })?;
        fetch_latest_git_skill_candidate(
            staging_cache,
            staging_dir,
            source,
            self.skill.source_subpath.as_deref(),
        )
        .await
    }

    /// Swaps the checkout and commits both snapshots after rechecking the fetched baseline.
    pub(crate) fn commit(
        self,
        store: &ZevanStore,
        store_dir: &Path,
        staged: StagedImportEntry,
        candidate: StagedSkillCandidate,
    ) -> ZevanResult<PullGitUpdateOutcome> {
        let id = &self.skill.id;
        let current = store
            .get_skill(id)?
            .ok_or_else(|| ZevanError::Conflict("skill disappeared during Git pull".into()))?;
        let library_dir = resolve_skill_payload_dir(store_dir, id, &current.dir_name);
        let changed = || ZevanError::Conflict("skill changed during Git pull; check again".into());
        if current.source_type != self.skill.source_type
            || current.source_ref != self.skill.source_ref
            || current.source_subpath != self.skill.source_subpath
            || current.source_commit != self.skill.source_commit
            || library_dir != self.library_dir
        {
            return Err(changed());
        }
        let before = collect_skill_tree(&library_dir).map_err(|err| match err {
            ZevanError::NotFound(_) => changed(),
            other => other,
        })?;
        let has_local_edits = has_skill_local_edits(store, id, &before.content_hash)?;
        if checkout_hash(&before) != self.checkout_hash
            || (has_local_edits && !self.overwrite_confirmed)
        {
            return Err(changed());
        }
        let tree = collect_skill_tree_sanitized(&candidate.source_dir)?;
        let fm = extract_frontmatter_from_files(&tree.files);
        let display_name = fm
            .name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(current.display_name);
        let description = fm.description.unwrap_or_default();
        let now = now_unix_secs();
        let (mut previous, previous_files) = build_version_snapshot_records(
            store_dir,
            id,
            0,
            "pre_update",
            Some("Backup before upstream Git pull"),
            now,
            &before,
        )?;
        let (mut incoming, incoming_files) = build_version_snapshot_records(
            store_dir,
            id,
            0,
            "import",
            Some("Upstream update"),
            now,
            &tree,
        )?;
        let skill = stage_collected_tree_into_with(&tree, &library_dir, || {
            store.update_skill_after_git_pull(
                &SkillGitPullUpdate {
                    id,
                    display_name: &display_name,
                    description: &description,
                    source_commit: staged.source_commit.as_deref(),
                    content_hash: &tree.content_hash,
                    updated_at: now,
                },
                (&mut previous, &previous_files),
                (&mut incoming, &incoming_files),
            )
        })?;
        record_skill_disk_stat_cache(&library_dir, id, &tree.content_hash);
        Ok(PullGitUpdateOutcome {
            skill,
            fallback_reason: staged.fallback_reason,
            has_local_edits,
            warnings: candidate.warnings,
        })
    }
}

/// Runs the Git pull against isolated test data with an approved checkout.
#[cfg(test)]
pub(crate) async fn pull_git_skill_upstream_update(
    store: Arc<ZevanStore>,
    store_dir: &Path,
    staging_cache: &SkillImportStagingCache,
    staging_dir: &Path,
    id: &str,
) -> ZevanResult<PullGitUpdateOutcome> {
    let skill = store.get_skill(id)?.unwrap();
    let dir = resolve_skill_payload_dir(store_dir, id, &skill.dir_name);
    let hash = checkout_hash(&collect_skill_tree(&dir)?);
    let baseline = GitPullBaseline::read(&store, store_dir, id, Some(&hash))?;
    let (staged, candidate) = baseline.fetch(staging_cache, staging_dir).await?;
    let staging_id = staged.staging_id.clone();
    let outcome = baseline.commit(&store, store_dir, staged, candidate);
    staging_cache.remove(&staging_id);
    outcome
}

#[cfg(test)]
mod tests;
