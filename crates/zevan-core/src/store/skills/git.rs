//! SQLite transactions for Git check and pull operations.

use rusqlite::{OptionalExtension, TransactionBehavior, params};

use crate::error::{ZevanError, ZevanResult};

use super::{
    SkillRecord, SkillVersionFileRecord, SkillVersionRecord, ZevanStore, assign_next_version_in_tx,
    map_skill_row, prune_old_versions_in_tx,
};

#[derive(Debug, Clone)]
pub(crate) struct SkillGitPullUpdate<'a> {
    pub id: &'a str,
    pub display_name: &'a str,
    pub description: &'a str,
    pub source_commit: Option<&'a str>,
    pub content_hash: &'a str,
    pub updated_at: i64,
}

impl ZevanStore {
    /// Updates Git check status only while the checked source and commit are current.
    pub(crate) fn update_skill_git_state(
        &self,
        checked: &SkillRecord,
        has_upstream_update: bool,
        updated_at: i64,
    ) -> ZevanResult<bool> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let conn = lock.lock();
        let affected = conn.execute(
            "UPDATE skills
             SET has_upstream_update = ?2, updated_at = ?3
             WHERE id = ?1 AND source_type = ?4 AND source_ref IS ?5
               AND source_subpath IS ?6 AND source_commit IS ?7",
            params![
                checked.id,
                i64::from(has_upstream_update),
                updated_at,
                checked.source_type,
                checked.source_ref,
                checked.source_subpath,
                checked.source_commit,
            ],
        )?;
        Ok(affected > 0)
    }

    /// Commits the previous and incoming Git snapshots and advances source metadata atomically.
    pub(crate) fn update_skill_after_git_pull(
        &self,
        update: &SkillGitPullUpdate<'_>,
        (previous, previous_files): (&mut SkillVersionRecord, &[SkillVersionFileRecord]),
        (incoming, incoming_files): (&mut SkillVersionRecord, &[SkillVersionFileRecord]),
    ) -> ZevanResult<SkillRecord> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        assign_next_version_in_tx(&tx, previous, previous_files)?;
        let updated = tx
            .query_row(
                "UPDATE skills
                 SET display_name = ?2,
                     description = ?3,
                     source_commit = ?4,
                     has_upstream_update = 0,
                     content_hash = ?5,
                     updated_at = ?6
                 WHERE id = ?1
                 RETURNING id, dir_name, display_name, variant_note, description, source_type,
                           source_ref, source_subpath, source_commit, has_upstream_update,
                           content_hash, created_at, updated_at",
                params![
                    update.id,
                    update.display_name,
                    update.description,
                    update.source_commit,
                    update.content_hash,
                    update.updated_at
                ],
                map_skill_row,
            )
            .optional()?
            .ok_or_else(|| ZevanError::NotFound(format!("skill `{}` not found", update.id)))?;
        assign_next_version_in_tx(&tx, incoming, incoming_files)?;
        prune_old_versions_in_tx(&tx, update.id, self.max_skill_versions())?;
        tx.commit()?;
        Ok(updated)
    }
}
