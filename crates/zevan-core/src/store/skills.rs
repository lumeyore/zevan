//! SQLite persistence for central skill library, free-form user tags, installs, version snapshots, and client overrides.

mod git;
mod group_notes;
mod logos;
mod versions;

pub(crate) use git::SkillGitPullUpdate;
pub(in crate::store) use group_notes::apply_skill_group_notes_in_tx;
pub(crate) use group_notes::{MIGRATION_V10, normalize_skill_group_note, validate_skill_group_key};

use chrono::Utc;
use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};

use crate::error::{ZevanError, ZevanResult};

use super::{
    ZevanStore,
    skill_ops::{
        SkillVersionFileRecord, SkillVersionRecord, assign_next_version_in_tx,
        insert_version_in_tx, prune_old_versions_in_tx,
    },
};

/// Append-only SQLite migration v5 introducing skill library, tagging, install tracking, version history, and client overrides.
pub(crate) const MIGRATION_V5: &str = "
CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY,
    dir_name TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    variant_note TEXT,
    description TEXT NOT NULL DEFAULT '',
    source_type TEXT NOT NULL,
    source_ref TEXT,
    source_subpath TEXT,
    source_commit TEXT,
    has_upstream_update INTEGER NOT NULL DEFAULT 0,
    content_hash TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skills_dir_name ON skills(dir_name);

CREATE TABLE IF NOT EXISTS skill_tags (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE,
    created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_skill_tags_name_nc ON skill_tags(name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS skill_tag_map (
    skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
    tag_id TEXT NOT NULL REFERENCES skill_tags(id) ON DELETE CASCADE,
    PRIMARY KEY (skill_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_skill_tag_map_tag ON skill_tag_map(tag_id);

CREATE TABLE IF NOT EXISTS skill_installs (
    id TEXT PRIMARY KEY,
    skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
    target_kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    target_client_id TEXT NOT NULL DEFAULT '',
    target_path TEXT NOT NULL,
    mode TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    installed_at INTEGER NOT NULL,
    UNIQUE(skill_id, target_kind, target_id, target_client_id)
);
CREATE INDEX IF NOT EXISTS idx_skill_installs_target ON skill_installs(target_kind, target_id);
CREATE INDEX IF NOT EXISTS idx_skill_installs_skill ON skill_installs(skill_id);

CREATE TABLE IF NOT EXISTS skill_versions (
    id TEXT PRIMARY KEY,
    skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
    version_num INTEGER NOT NULL,
    trigger TEXT NOT NULL,
    note TEXT,
    content_hash TEXT NOT NULL,
    file_count INTEGER NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skill_versions_skill_num ON skill_versions(skill_id, version_num DESC);

CREATE TABLE IF NOT EXISTS skill_version_files (
    version_id TEXT NOT NULL REFERENCES skill_versions(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    is_binary INTEGER NOT NULL DEFAULT 0,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    content_blob BLOB NOT NULL,
    PRIMARY KEY (version_id, rel_path)
);

CREATE TABLE IF NOT EXISTS skill_client_overrides (
    id TEXT PRIMARY KEY,
    display_name TEXT,
    is_custom INTEGER NOT NULL DEFAULT 0,
    global_dir TEXT,
    project_rel_dir TEXT,
    reads_shared INTEGER,
    updated_at INTEGER NOT NULL
);
";

/// Append-only SQLite migration v6 adding install fallback diagnostics and executable file flags.
pub(crate) const MIGRATION_V6: &str = "
ALTER TABLE skill_installs ADD COLUMN fallback_reason TEXT;
ALTER TABLE skill_version_files ADD COLUMN is_executable INTEGER NOT NULL DEFAULT 0;
";

#[derive(Debug, Clone)]
pub(crate) struct SkillRecord {
    pub id: String,
    pub dir_name: String,
    pub display_name: String,
    pub variant_note: Option<String>,
    pub description: String,
    pub source_type: String,
    pub source_ref: Option<String>,
    pub source_subpath: Option<String>,
    pub source_commit: Option<String>,
    pub has_upstream_update: bool,
    pub content_hash: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct SkillTagRecord {
    pub id: String,
    pub name: String,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct SkillContentUpdate<'a> {
    pub id: &'a str,
    pub display_name: &'a str,
    pub description: &'a str,
    pub content_hash: &'a str,
    pub updated_at: i64,
}

type InitialSkillVersion<'a> = (
    &'a SkillRecord,
    &'a [String],
    &'a SkillVersionRecord,
    &'a [SkillVersionFileRecord],
);

fn map_skill_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<SkillRecord> {
    Ok(SkillRecord {
        id: r.get(0)?,
        dir_name: r.get(1)?,
        display_name: r.get(2)?,
        variant_note: r.get(3)?,
        description: r.get(4)?,
        source_type: r.get(5)?,
        source_ref: r.get(6)?,
        source_subpath: r.get(7)?,
        source_commit: r.get(8)?,
        has_upstream_update: r.get::<_, i64>(9)? != 0,
        content_hash: r.get(10)?,
        created_at: r.get(11)?,
        updated_at: r.get(12)?,
    })
}

pub(super) fn ensure_tag_in_tx(
    tx: &Transaction<'_>,
    raw_name: &str,
    now: i64,
) -> ZevanResult<Option<SkillTagRecord>> {
    let trimmed = raw_name.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let existing: Option<SkillTagRecord> = tx
        .query_row(
            "SELECT id, name, created_at FROM skill_tags WHERE name = ?1 COLLATE NOCASE",
            params![trimmed],
            |r| {
                Ok(SkillTagRecord {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    created_at: r.get(2)?,
                })
            },
        )
        .optional()?;
    if let Some(found) = existing {
        return Ok(Some(found));
    }
    let id = format!("tag_{}", uuid::Uuid::new_v4().simple());
    tx.execute(
        "INSERT INTO skill_tags (id, name, created_at) VALUES (?1, ?2, ?3)",
        params![id, trimmed, now],
    )?;
    Ok(Some(SkillTagRecord {
        id,
        name: trimmed.to_string(),
        created_at: now,
    }))
}

/// Returns current UTC Unix epoch seconds.
pub(crate) fn now_unix_secs() -> i64 {
    Utc::now().timestamp()
}

/// Updates `skill_installs.target_id` for renamed projects inside an active transaction.
pub(crate) fn rename_project_skill_installs_in_tx(
    tx: &Transaction<'_>,
    old_id: &str,
    new_id: &str,
) -> rusqlite::Result<()> {
    tx.execute(
        "UPDATE skill_installs SET target_id = ?2 WHERE target_kind = 'project' AND target_id = ?1",
        params![old_id, new_id],
    )?;
    Ok(())
}

/// Inserts a skill row, tags, and initial version inside an active transaction.
pub(super) fn insert_skill_in_tx(
    tx: &Transaction<'_>,
    skill: &SkillRecord,
    tag_names: &[String],
    version: &SkillVersionRecord,
    files: &[SkillVersionFileRecord],
) -> ZevanResult<()> {
    tx.execute(
        "INSERT INTO skills
            (id, dir_name, display_name, variant_note, description, source_type,
             source_ref, source_subpath, source_commit, has_upstream_update,
             content_hash, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            skill.id,
            skill.dir_name,
            skill.display_name,
            skill.variant_note,
            skill.description,
            skill.source_type,
            skill.source_ref,
            skill.source_subpath,
            skill.source_commit,
            i64::from(skill.has_upstream_update),
            skill.content_hash,
            skill.created_at,
            skill.updated_at,
        ],
    )?;
    for tag_name in tag_names {
        if let Some(tag) = ensure_tag_in_tx(tx, tag_name, skill.created_at)? {
            tx.execute(
                "INSERT OR IGNORE INTO skill_tag_map (skill_id, tag_id) VALUES (?1, ?2)",
                params![skill.id, tag.id],
            )?;
        }
    }
    insert_version_in_tx(tx, version, files)?;
    Ok(())
}

impl ZevanStore {
    /// Counts library records without loading their metadata.
    pub(crate) fn count_skills(&self) -> ZevanResult<i64> {
        Ok(self
            .read_conn
            .lock()
            .query_row("SELECT COUNT(*) FROM skills", [], |row| row.get(0))?)
    }

    /// Lists all central library skills ordered by recent update.
    pub(crate) fn list_skills(&self) -> ZevanResult<Vec<SkillRecord>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, dir_name, display_name, variant_note, description, source_type,
                    source_ref, source_subpath, source_commit, has_upstream_update,
                    content_hash, created_at, updated_at
             FROM skills
             ORDER BY updated_at DESC, dir_name ASC, id ASC",
        )?;
        let rows = stmt.query_map([], map_skill_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Fetches a single skill by internal ID.
    pub(crate) fn get_skill(&self, id: &str) -> ZevanResult<Option<SkillRecord>> {
        let conn = self.read_conn.lock();
        let row = conn
            .query_row(
                "SELECT id, dir_name, display_name, variant_note, description, source_type,
                        source_ref, source_subpath, source_commit, has_upstream_update,
                        content_hash, created_at, updated_at
                 FROM skills
                 WHERE id = ?1",
                params![id],
                map_skill_row,
            )
            .optional()?;
        Ok(row)
    }

    /// Returns whether any library skill already owns `id` case-insensitively.
    pub(crate) fn has_skill_id_case_insensitive(&self, id: &str) -> ZevanResult<bool> {
        let conn = self.read_conn.lock();
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM skills WHERE LOWER(id) = LOWER(?1) LIMIT 1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(exists.is_some())
    }

    /// Lists all library skills sharing a target directory name.
    #[cfg(test)]
    pub(crate) fn list_skills_by_dir_name(&self, dir_name: &str) -> ZevanResult<Vec<SkillRecord>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, dir_name, display_name, variant_note, description, source_type,
                    source_ref, source_subpath, source_commit, has_upstream_update,
                    content_hash, created_at, updated_at
             FROM skills
             WHERE dir_name = ?1 COLLATE NOCASE
             ORDER BY updated_at DESC, id ASC",
        )?;
        let rows = stmt.query_map(params![dir_name], map_skill_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Inserts a newly created or imported skill together with initial tags and v1 snapshot.
    pub(crate) fn insert_skill_with_tags_and_version(
        &self,
        skill: &SkillRecord,
        tag_names: &[String],
        version: &SkillVersionRecord,
        files: &[SkillVersionFileRecord],
    ) -> ZevanResult<()> {
        self.insert_skill_batch_with_tags_and_versions(&[(skill, tag_names, version, files)])
    }

    /// Inserts all skills and their initial versions in one transaction.
    pub(crate) fn insert_skill_batch_with_tags_and_versions(
        &self,
        records: &[InitialSkillVersion<'_>],
    ) -> ZevanResult<()> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (skill, tag_names, version, files) in records {
            insert_skill_in_tx(&tx, skill, tag_names, version, files)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Updates editable metadata fields on an existing skill.
    pub(crate) fn update_skill_metadata(
        &self,
        id: &str,
        display_name: &str,
        variant_note: Option<&str>,
        description: &str,
        updated_at: i64,
    ) -> ZevanResult<bool> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let conn = lock.lock();
        let affected = conn.execute(
            "UPDATE skills
             SET display_name = ?2, variant_note = ?3, description = ?4, updated_at = ?5
             WHERE id = ?1",
            params![id, display_name, variant_note, description, updated_at],
        )?;
        Ok(affected > 0)
    }

    /// Updates skill content hash/metadata and records a new snapshot version atomically.
    pub(crate) fn update_skill_content_and_add_version(
        &self,
        update: &SkillContentUpdate<'_>,
        version: &SkillVersionRecord,
        files: &[SkillVersionFileRecord],
    ) -> ZevanResult<()> {
        let mut assigned = version.clone();
        let _ = self.update_skill_content_and_add_next_version(update, &mut assigned, files)?;
        Ok(())
    }

    /// Updates skill content hash/metadata, assigns sequential version number atomically, and returns pruned blob hashes.
    pub(crate) fn update_skill_content_and_add_next_version(
        &self,
        update: &SkillContentUpdate<'_>,
        version: &mut SkillVersionRecord,
        files: &[SkillVersionFileRecord],
    ) -> ZevanResult<Vec<String>> {
        self.update_skill_content_and_add_versions(update, None, version, files)
    }

    /// Records the previous and current snapshots together before pruning history.
    pub(crate) fn update_skill_content_and_add_versions(
        &self,
        update: &SkillContentUpdate<'_>,
        previous: Option<(&mut SkillVersionRecord, &[SkillVersionFileRecord])>,
        version: &mut SkillVersionRecord,
        files: &[SkillVersionFileRecord],
    ) -> ZevanResult<Vec<String>> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let affected = tx.execute(
            "UPDATE skills
             SET display_name = ?2, description = ?3, content_hash = ?4, updated_at = ?5
             WHERE id = ?1",
            params![
                update.id,
                update.display_name,
                update.description,
                update.content_hash,
                update.updated_at
            ],
        )?;
        if affected == 0 {
            return Err(ZevanError::NotFound(format!(
                "skill `{}` not found",
                update.id
            )));
        }
        if let Some((previous, previous_files)) = previous {
            assign_next_version_in_tx(&tx, previous, previous_files)?;
        }
        assign_next_version_in_tx(&tx, version, files)?;
        let pruned = prune_old_versions_in_tx(&tx, &version.skill_id, self.max_skill_versions())?;
        tx.commit()?;
        Ok(pruned)
    }

    /// Refreshes a skill's synced metadata and content hash after an external disk edit without creating a version snapshot.
    pub(crate) fn update_skill_disk_sync(
        &self,
        update: &SkillContentUpdate<'_>,
    ) -> ZevanResult<bool> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let conn = lock.lock();
        let affected = conn.execute(
            "UPDATE skills
             SET display_name = ?2, description = ?3, content_hash = ?4, updated_at = ?5
             WHERE id = ?1 AND content_hash != ?4",
            params![
                update.id,
                update.display_name,
                update.description,
                update.content_hash,
                update.updated_at
            ],
        )?;
        Ok(affected > 0)
    }

    /// Deletes a skill and cascades tags, installs, and version history.
    pub(crate) fn delete_skill(&self, id: &str) -> ZevanResult<bool> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let conn = lock.lock();
        let deleted = conn.execute("DELETE FROM skills WHERE id = ?1", params![id])?;
        if deleted > 0 {
            self.remove_skill_logo(id);
        }
        Ok(deleted > 0)
    }

    /// Lists all tags with the count of tagged skills.
    pub(crate) fn list_skill_tags(&self) -> ZevanResult<Vec<(SkillTagRecord, usize)>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT t.id, t.name, t.created_at, COUNT(m.skill_id) AS cnt
             FROM skill_tags t
             LEFT JOIN skill_tag_map m ON m.tag_id = t.id
             GROUP BY t.id
             ORDER BY t.name COLLATE NOCASE ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                SkillTagRecord {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    created_at: r.get(2)?,
                },
                r.get::<_, i64>(3)?.max(0) as usize,
            ))
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Lists all `(skill_id, tag)` associations in a single query.
    pub(crate) fn list_all_skill_tag_links(&self) -> ZevanResult<Vec<(String, SkillTagRecord)>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT m.skill_id, t.id, t.name, t.created_at
             FROM skill_tag_map m
             JOIN skill_tags t ON t.id = m.tag_id
             ORDER BY t.name COLLATE NOCASE ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get(0)?,
                SkillTagRecord {
                    id: r.get(1)?,
                    name: r.get(2)?,
                    created_at: r.get(3)?,
                },
            ))
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Lists tags assigned to a single skill.
    pub(crate) fn list_tags_for_skill(&self, skill_id: &str) -> ZevanResult<Vec<SkillTagRecord>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT t.id, t.name, t.created_at
             FROM skill_tag_map m
             JOIN skill_tags t ON t.id = m.tag_id
             WHERE m.skill_id = ?1
             ORDER BY t.name COLLATE NOCASE ASC",
        )?;
        let rows = stmt.query_map(params![skill_id], |r| {
            Ok(SkillTagRecord {
                id: r.get(0)?,
                name: r.get(1)?,
                created_at: r.get(2)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Creates a new global tag or returns the matching case-insensitive existing tag.
    pub(crate) fn create_or_get_skill_tag(
        &self,
        name: &str,
        now: i64,
    ) -> ZevanResult<SkillTagRecord> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(ZevanError::Validation("tag name cannot be empty".into()));
        }
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let tag = ensure_tag_in_tx(&tx, trimmed, now)?
            .ok_or_else(|| ZevanError::Validation("tag name cannot be empty".into()))?;
        tx.commit()?;
        Ok(tag)
    }

    /// Renames a global tag while enforcing case-insensitive uniqueness.
    pub(crate) fn rename_skill_tag(
        &self,
        tag_id: &str,
        new_name: &str,
    ) -> ZevanResult<SkillTagRecord> {
        let trimmed = new_name.trim();
        if trimmed.is_empty() {
            return Err(ZevanError::Validation("tag name cannot be empty".into()));
        }
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current: Option<SkillTagRecord> = tx
            .query_row(
                "SELECT id, name, created_at FROM skill_tags WHERE id = ?1",
                params![tag_id],
                |r| {
                    Ok(SkillTagRecord {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        created_at: r.get(2)?,
                    })
                },
            )
            .optional()?;
        let Some(cur) = current else {
            return Err(ZevanError::NotFound(format!(
                "skill tag `{tag_id}` not found"
            )));
        };
        let conflict: Option<String> = tx
            .query_row(
                "SELECT id FROM skill_tags WHERE name = ?1 COLLATE NOCASE AND id != ?2",
                params![trimmed, tag_id],
                |r| r.get(0),
            )
            .optional()?;
        if conflict.is_some() {
            return Err(ZevanError::Conflict(format!(
                "skill tag `{trimmed}` already exists"
            )));
        }
        tx.execute(
            "UPDATE skill_tags SET name = ?2 WHERE id = ?1",
            params![tag_id, trimmed],
        )?;
        tx.commit()?;
        Ok(SkillTagRecord {
            id: cur.id,
            name: trimmed.to_string(),
            created_at: cur.created_at,
        })
    }

    /// Deletes a global tag and its skill associations.
    pub(crate) fn delete_skill_tag(&self, tag_id: &str) -> ZevanResult<bool> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let conn = lock.lock();
        let affected = conn.execute("DELETE FROM skill_tags WHERE id = ?1", params![tag_id])?;
        Ok(affected > 0)
    }

    /// Replaces the tag set assigned to a single skill.
    pub(crate) fn set_skill_tags(
        &self,
        skill_id: &str,
        tag_ids: &[String],
    ) -> ZevanResult<Vec<SkillTagRecord>> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        {
            let mut conn = lock.lock();
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let exists: Option<String> = tx
                .query_row(
                    "SELECT id FROM skills WHERE id = ?1",
                    params![skill_id],
                    |r| r.get(0),
                )
                .optional()?;
            if exists.is_none() {
                return Err(ZevanError::NotFound(format!(
                    "skill `{skill_id}` not found"
                )));
            }
            tx.execute(
                "DELETE FROM skill_tag_map WHERE skill_id = ?1",
                params![skill_id],
            )?;
            for tag_id in tag_ids {
                let tag_exists: Option<String> = tx
                    .query_row(
                        "SELECT id FROM skill_tags WHERE id = ?1",
                        params![tag_id],
                        |r| r.get(0),
                    )
                    .optional()?;
                if tag_exists.is_none() {
                    return Err(ZevanError::Validation(format!(
                        "unknown skill tag `{tag_id}`"
                    )));
                }
                tx.execute(
                    "INSERT OR IGNORE INTO skill_tag_map (skill_id, tag_id) VALUES (?1, ?2)",
                    params![skill_id, tag_id],
                )?;
            }
            tx.commit()?;
        }
        self.list_tags_for_skill(skill_id)
    }

    /// Adds and removes tags across multiple skills atomically.
    pub(crate) fn batch_update_skill_tags(
        &self,
        skill_ids: &[String],
        add_tag_ids: &[String],
        remove_tag_ids: &[String],
    ) -> ZevanResult<()> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for sid in skill_ids {
            let exists: Option<String> = tx
                .query_row("SELECT id FROM skills WHERE id = ?1", params![sid], |r| {
                    r.get(0)
                })
                .optional()?;
            if exists.is_none() {
                return Err(ZevanError::NotFound(format!("skill `{sid}` not found")));
            }
            for tid in remove_tag_ids {
                tx.execute(
                    "DELETE FROM skill_tag_map WHERE skill_id = ?1 AND tag_id = ?2",
                    params![sid, tid],
                )?;
            }
            for tid in add_tag_ids {
                let tag_exists: Option<String> = tx
                    .query_row(
                        "SELECT id FROM skill_tags WHERE id = ?1",
                        params![tid],
                        |r| r.get(0),
                    )
                    .optional()?;
                if tag_exists.is_none() {
                    return Err(ZevanError::Validation(format!("unknown skill tag `{tid}`")));
                }
                tx.execute(
                    "INSERT OR IGNORE INTO skill_tag_map (skill_id, tag_id) VALUES (?1, ?2)",
                    params![sid, tid],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;
    use rusqlite_migration::{M, Migrations};

    use super::*;
    use crate::store::{
        CURRENT_DB_VERSION, DB_MIGRATIONS, MIGRATION_V1, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4,
        SkillInstallRecord, configure_connection,
    };

    #[test]
    fn migration_v5_upgrades_v4_db_and_cascades_skill_relations() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("v4.db");
        {
            let mut conn = Connection::open(&db_path).unwrap();
            configure_connection(&conn, true).unwrap();
            Migrations::from_slice(&[
                M::up(MIGRATION_V1),
                M::up(MIGRATION_V2),
                M::up(MIGRATION_V3),
                M::up(MIGRATION_V4),
            ])
            .to_latest(&mut conn)
            .unwrap();
        }

        let store = ZevanStore::open(&db_path).unwrap();
        assert_eq!(store.db_schema_version(), CURRENT_DB_VERSION as u32);
        assert!(!store.is_read_only());

        let skill_a = SkillRecord {
            id: "sk_a".into(),
            dir_name: "article-cowriter".into(),
            display_name: "Article Cowriter".into(),
            variant_note: Some("General".into()),
            description: "General writer".into(),
            source_type: "local".into(),
            source_ref: None,
            source_subpath: None,
            source_commit: None,
            has_upstream_update: false,
            content_hash: "hash_a".into(),
            created_at: 1000,
            updated_at: 1000,
        };
        let skill_b = SkillRecord {
            id: "sk_b".into(),
            dir_name: "article-cowriter".into(),
            display_name: "Article Cowriter".into(),
            variant_note: Some("SDS".into()),
            description: "SDS edition".into(),
            source_type: "local".into(),
            source_ref: None,
            source_subpath: None,
            source_commit: None,
            has_upstream_update: false,
            content_hash: "hash_b".into(),
            created_at: 1001,
            updated_at: 1001,
        };
        let ver_a = SkillVersionRecord {
            id: "ver_a1".into(),
            skill_id: "sk_a".into(),
            version_num: 1,
            trigger: "import".into(),
            note: None,
            content_hash: "hash_a".into(),
            file_count: 1,
            total_bytes: 5,
            created_at: 1000,
        };
        let files_a = vec![SkillVersionFileRecord {
            rel_path: "SKILL.md".into(),
            content_hash: "fh".into(),
            is_binary: false,
            is_executable: false,
            size_bytes: 5,
            content_blob: b"hello".to_vec(),
            blob_key: None,
        }];
        let ver_b = SkillVersionRecord {
            id: "ver_b1".into(),
            skill_id: "sk_b".into(),
            version_num: 1,
            trigger: "import".into(),
            note: None,
            content_hash: "hash_b".into(),
            file_count: 0,
            total_bytes: 0,
            created_at: 1001,
        };

        store
            .insert_skill_with_tags_and_version(
                &skill_a,
                &["writing".into(), "Writing".into()],
                &ver_a,
                &files_a,
            )
            .unwrap();
        store
            .insert_skill_with_tags_and_version(&skill_b, &["writing".into()], &ver_b, &[])
            .unwrap();

        assert_eq!(
            store
                .list_skills_by_dir_name("article-cowriter")
                .unwrap()
                .len(),
            2
        );
        assert!(store.has_skill_id_case_insensitive("SK_A").unwrap());
        assert!(!store.has_skill_id_case_insensitive("sk_missing").unwrap());
        let tags = store.list_skill_tags().unwrap();
        assert_eq!(tags.len(), 1);
        assert_eq!(tags[0].1, 2);

        store
            .upsert_skill_install(&SkillInstallRecord {
                id: "inst_1".into(),
                skill_id: "sk_a".into(),
                target_kind: "shared".into(),
                target_id: "shared".into(),
                target_client_id: String::new(),
                target_path: "/tmp/.agents/skills/article-cowriter".into(),
                mode: "link".into(),
                fallback_reason: None,
                content_hash: "hash_a".into(),
                installed_at: 1002,
            })
            .unwrap();

        assert!(store.delete_skill("sk_a").unwrap());
        assert!(store.list_skill_versions("sk_a").unwrap().is_empty());
        assert!(store.get_skill_version_files("ver_a1").unwrap().is_empty());
        assert!(
            store
                .list_skill_installs_for_skill("sk_a")
                .unwrap()
                .is_empty()
        );
        assert_eq!(store.list_skill_tags().unwrap()[0].1, 1);
    }

    #[test]
    fn migration_v6_upgrades_v5_and_persists_exec_and_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("v5.db");
        {
            let mut conn = Connection::open(&db_path).unwrap();
            configure_connection(&conn, true).unwrap();
            Migrations::from_slice(&[
                M::up(MIGRATION_V1),
                M::up(MIGRATION_V2),
                M::up(MIGRATION_V3),
                M::up(MIGRATION_V4),
                M::up(MIGRATION_V5),
            ])
            .to_latest(&mut conn)
            .unwrap();
        }
        let store = ZevanStore::open(&db_path).unwrap();
        assert_eq!(store.db_schema_version(), CURRENT_DB_VERSION as u32);
        let skill = SkillRecord {
            id: "sk_v6".into(),
            dir_name: "demo".into(),
            display_name: "Demo".into(),
            variant_note: None,
            description: "Desc".into(),
            source_type: "local".into(),
            source_ref: None,
            source_subpath: None,
            source_commit: None,
            has_upstream_update: false,
            content_hash: "h1".into(),
            created_at: 100,
            updated_at: 100,
        };
        let ver = SkillVersionRecord {
            id: "ver_v6".into(),
            skill_id: "sk_v6".into(),
            version_num: 1,
            trigger: "import".into(),
            note: None,
            content_hash: "h1".into(),
            file_count: 1,
            total_bytes: 4,
            created_at: 100,
        };
        let files = vec![SkillVersionFileRecord {
            rel_path: "scripts/run.sh".into(),
            content_hash: "fh".into(),
            is_binary: false,
            is_executable: true,
            size_bytes: 4,
            content_blob: b"echo".to_vec(),
            blob_key: None,
        }];
        store
            .insert_skill_with_tags_and_version(&skill, &[], &ver, &files)
            .unwrap();
        store
            .upsert_skill_install(&SkillInstallRecord {
                id: "inst_v6".into(),
                skill_id: "sk_v6".into(),
                target_kind: "client".into(),
                target_id: "antigravity".into(),
                target_client_id: "antigravity".into(),
                target_path: "/tmp/ag/demo".into(),
                mode: "copy".into(),
                fallback_reason: Some("windows_junction_incompatible".into()),
                content_hash: "h1".into(),
                installed_at: 101,
            })
            .unwrap();
        assert!(store.get_skill_version_files("ver_v6").unwrap()[0].is_executable);
        assert_eq!(
            store.list_skill_installs_for_skill("sk_v6").unwrap()[0]
                .fallback_reason
                .as_deref(),
            Some("windows_junction_incompatible")
        );
    }

    #[test]
    fn install_replace_returns_persisted_id_and_retires_old_slot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("installs.db");
        let store = ZevanStore::open(&path).unwrap();
        Connection::open(&path)
            .unwrap()
            .execute(
                "INSERT INTO skills (id, dir_name, source_type, created_at, updated_at)
                 VALUES ('sk_install', 'demo', 'local', 1, 1),
                        ('sk_other_variant', 'demo', 'local', 1, 1)",
                [],
            )
            .unwrap();
        let mut record = SkillInstallRecord {
            id: "old".into(),
            skill_id: "sk_other_variant".into(),
            target_kind: "client".into(),
            target_id: "old-slot".into(),
            target_client_id: String::new(),
            target_path: "old/skills/demo".into(),
            mode: "copy".into(),
            fallback_reason: None,
            content_hash: "tree".into(),
            installed_at: 2,
        };
        assert_eq!(store.upsert_skill_install(&record).unwrap(), "old");
        record.id = "current".into();
        record.skill_id = "sk_install".into();
        record.target_id = "current-slot".into();
        assert_eq!(store.upsert_skill_install(&record).unwrap(), "current");
        record.id = "retry".into();
        record.target_path = "new/skills/demo".into();
        let retained = store
            .replace_skill_install(&record, &["old".into(), "current".into()])
            .unwrap();
        assert_eq!(retained, "current");
        let installs = store
            .list_skill_installs_for_skill(&record.skill_id)
            .unwrap();
        assert_eq!(installs.len(), 1);
        assert_eq!(installs[0].id, retained);
        assert_eq!(installs[0].target_path, record.target_path);
        assert!(
            store
                .list_skill_installs_for_skill("sk_other_variant")
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn upgrading_skill_history_indexes_existing_external_blobs() {
        use super::super::skill_ops::{MIGRATION_V7, version_blob_reference_sql};
        use crate::skills::{
            fs_util::{hash_skill_file_bytes, resolve_skill_payload_dir, store_blobs_dir},
            versions::{gc_orphan_skill_blobs_with_grace, restore_skill_version},
        };

        let asset = b"\x00\xF5";
        let hash = hash_skill_file_bytes(asset, true);
        let text = b"line\r\n".repeat(220_000);
        let text_hash = hash_skill_file_bytes(&text, false);

        let dir = tempfile::tempdir().unwrap();
        for old_version in [5, 6, 7] {
            let path = dir.path().join(format!("v{old_version}.db"));
            let store_dir = dir.path().join(format!("v{old_version}-skills"));
            let blobs = store_blobs_dir(&store_dir);
            std::fs::create_dir_all(&blobs).unwrap();
            std::fs::write(blobs.join(&hash), asset).unwrap();
            std::fs::write(blobs.join(&text_hash), &text).unwrap();
            {
                let mut conn = Connection::open(&path).unwrap();
                configure_connection(&conn, true).unwrap();
                let migrations = [
                    M::up(MIGRATION_V1),
                    M::up(MIGRATION_V2),
                    M::up(MIGRATION_V3),
                    M::up(MIGRATION_V4),
                    M::up(MIGRATION_V5),
                    M::up(MIGRATION_V6),
                    M::up(MIGRATION_V7),
                ];
                Migrations::from_slice(&migrations[..old_version])
                    .to_latest(&mut conn)
                    .unwrap();
                conn.execute_batch(
                    "INSERT INTO skills (id, dir_name, source_type, created_at, updated_at)
                         VALUES ('sk_legacy', 'demo', 'local', 1, 1);
                     INSERT INTO skill_versions (id, skill_id, version_num, trigger, content_hash, created_at)
                         VALUES ('ver_legacy', 'sk_legacy', 1, 'import', 'tree', 1);
                     INSERT INTO skill_installs
                         (id, skill_id, target_kind, target_id, target_path, mode, content_hash, installed_at)
                         VALUES ('inst_legacy', 'sk_legacy', 'client', 'demo', 'demo/skills/demo', 'copy', 'tree', 2);
                     INSERT INTO skill_version_files
                         (version_id, rel_path, content_hash, is_binary, size_bytes, content_blob)
                         VALUES ('ver_legacy', 'bin', 'external', 1, 2, X''),
                                ('ver_legacy', 'script', 'inline', 0, 2, X'6869'),
                                ('ver_legacy', 'empty', 'zero', 0, 0, X'');",
                ).unwrap();
                conn.execute(
                    "UPDATE skill_version_files SET content_hash = ?1 WHERE rel_path = 'bin'",
                    [&hash],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO skill_version_files
                         (version_id, rel_path, content_hash, is_binary, size_bytes, content_blob)
                         VALUES ('ver_legacy', 'large.txt', ?1, 0, ?2, X'')",
                    params![text_hash, text.len() as i64],
                )
                .unwrap();
                if old_version >= 6 {
                    conn.execute_batch(
                        "UPDATE skill_version_files SET is_executable = 1 WHERE rel_path = 'script';
                         UPDATE skill_installs SET fallback_reason = 'windows_junction_incompatible';",
                    ).unwrap();
                }
            }
            let store = ZevanStore::open(&path).unwrap();
            assert_eq!(store.db_schema_version(), CURRENT_DB_VERSION as u32);
            let files = store.get_skill_version_files("ver_legacy").unwrap();
            assert_eq!(files.len(), 4);
            assert!(files.iter().all(|file| file.blob_key.is_none()));
            let script = files.iter().find(|file| file.rel_path == "script").unwrap();
            assert_eq!(script.content_blob, b"hi");
            assert_eq!(script.is_executable, old_version >= 6);
            assert_eq!(
                store.list_referenced_skill_blob_hashes().unwrap(),
                [hash.clone(), text_hash.clone()].into_iter().collect(),
            );
            let installs = store.list_skill_installs_for_skill("sk_legacy").unwrap();
            assert_eq!(installs[0].id, "inst_legacy");
            assert_eq!(
                installs[0].fallback_reason.as_deref(),
                (old_version >= 6).then_some("windows_junction_incompatible"),
            );
            let conn = store.read_conn.lock();
            let plan: String = conn
                .query_row(
                    &format!("EXPLAIN QUERY PLAN {}", version_blob_reference_sql()),
                    [&hash],
                    |row| row.get(3),
                )
                .unwrap();
            assert!(
                plan.contains("SEARCH") && plan.contains("idx_skill_version_files_blob_key"),
                "{plan}",
            );
            drop(conn);
            let payload = resolve_skill_payload_dir(&store_dir, "sk_legacy", "demo");
            assert!(!payload.exists());
            let (_, restored) =
                restore_skill_version(&store, &store_dir, "sk_legacy", "ver_legacy").unwrap();
            assert_eq!(std::fs::read(payload.join("bin")).unwrap(), asset);
            assert_eq!(std::fs::read(payload.join("script")).unwrap(), b"hi");
            assert_eq!(std::fs::read(payload.join("large.txt")).unwrap(), text);
            assert_eq!(restored.version_num, 2);
            let raw_key = store
                .get_skill_version_files(&restored.id)
                .unwrap()
                .into_iter()
                .find(|file| file.rel_path == "large.txt")
                .unwrap()
                .blob_key
                .unwrap();
            assert_ne!(raw_key, text_hash);
            assert_eq!(
                store.list_referenced_skill_blob_hashes().unwrap(),
                [hash.clone(), text_hash.clone(), raw_key.clone()]
                    .into_iter()
                    .collect(),
            );
            assert_eq!(
                gc_orphan_skill_blobs_with_grace(&store, &store_dir, std::time::Duration::ZERO)
                    .unwrap(),
                0,
            );
            assert_eq!(std::fs::read(blobs.join(&text_hash)).unwrap(), text);
            assert_eq!(std::fs::read(blobs.join(raw_key)).unwrap(), text);
            let mut legacy_conn = Connection::open(&path).unwrap();
            assert!(
                Migrations::from_slice(&DB_MIGRATIONS[..7])
                    .to_latest(&mut legacy_conn)
                    .is_err()
            );
            assert_eq!(
                legacy_conn
                    .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                    .unwrap(),
                CURRENT_DB_VERSION as i64,
            );
            assert_eq!(
                store.get_skill_version_files("ver_legacy").unwrap().len(),
                4,
            );
        }
    }

    #[test]
    fn ensure_writable_and_delete_installs_guard_read_only_and_prune_beyond_fifty_versions() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("ops.db");
        let store = ZevanStore::open(&db_path).unwrap();
        store.ensure_writable().unwrap();

        let skill = SkillRecord {
            id: "sk_ops".into(),
            dir_name: "demo".into(),
            display_name: "Demo".into(),
            variant_note: None,
            description: "Desc".into(),
            source_type: "local".into(),
            source_ref: None,
            source_subpath: None,
            source_commit: None,
            has_upstream_update: false,
            content_hash: "h0".into(),
            created_at: 10,
            updated_at: 10,
        };
        let v1 = SkillVersionRecord {
            id: "ver_00".into(),
            skill_id: "sk_ops".into(),
            version_num: 1,
            trigger: "import".into(),
            note: None,
            content_hash: "h0".into(),
            file_count: 1,
            total_bytes: 2,
            created_at: 10,
        };
        let f1 = vec![SkillVersionFileRecord {
            rel_path: "bin.dat".into(),
            content_hash: "deadbeef_old".into(),
            is_binary: true,
            is_executable: false,
            size_bytes: 2,
            content_blob: Vec::new(),
            blob_key: None,
        }];
        store
            .insert_skill_with_tags_and_version(&skill, &[], &v1, &f1)
            .unwrap();
        store
            .upsert_skill_install(&SkillInstallRecord {
                id: "inst_client".into(),
                skill_id: "sk_ops".into(),
                target_kind: "client".into(),
                target_id: "custom-a".into(),
                target_client_id: "custom-a".into(),
                target_path: "/tmp/custom-a/demo".into(),
                mode: "link".into(),
                fallback_reason: None,
                content_hash: "h0".into(),
                installed_at: 11,
            })
            .unwrap();
        store
            .upsert_skill_install(&SkillInstallRecord {
                id: "inst_proj".into(),
                skill_id: "sk_ops".into(),
                target_kind: "project".into(),
                target_id: "proj-1".into(),
                target_client_id: "custom-a".into(),
                target_path: "/tmp/proj-1/.custom-a/demo".into(),
                mode: "link".into(),
                fallback_reason: None,
                content_hash: "h0".into(),
                installed_at: 11,
            })
            .unwrap();
        assert_eq!(
            store.delete_skill_installs_for_client("custom-a").unwrap(),
            2
        );

        let mut pruned_all = Vec::new();
        for i in 1..=55 {
            let mut ver = SkillVersionRecord {
                id: format!("ver_{i:02}"),
                skill_id: "sk_ops".into(),
                version_num: 1,
                trigger: "edit".into(),
                note: None,
                content_hash: format!("h{i}"),
                file_count: 1,
                total_bytes: 2,
                created_at: 20 + i,
            };
            let files = vec![SkillVersionFileRecord {
                rel_path: "bin.dat".into(),
                content_hash: format!("hash_{i}"),
                is_binary: true,
                is_executable: false,
                size_bytes: 2,
                content_blob: Vec::new(),
                blob_key: None,
            }];
            pruned_all.extend(
                store
                    .record_skill_version_next_num(&mut ver, &files)
                    .unwrap(),
            );
            assert_eq!(ver.version_num, i + 1);
        }
        assert_eq!(
            store.list_skill_versions("sk_ops").unwrap().len(),
            crate::store::skill_ops::MAX_SKILL_VERSIONS_PER_SKILL
        );
        assert!(pruned_all.iter().any(|h| h == "deadbeef_old"));
        drop(store);

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.pragma_update(None, "user_version", 999i64).unwrap();
        }
        let ro_store = ZevanStore::open(&db_path).unwrap();
        assert!(ro_store.ensure_writable().is_err());
        assert!(
            ro_store
                .delete_skill_installs_for_project("proj-1")
                .is_err()
        );
        assert!(
            ro_store
                .delete_skill_installs_for_client("custom-a")
                .is_err()
        );
    }

    #[test]
    fn concurrent_version_inserts_assign_unique_sequential_numbers() {
        let dir = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(ZevanStore::open(&dir.path().join("conc.db")).unwrap());
        let skill = SkillRecord {
            id: "sk_conc".into(),
            dir_name: "demo".into(),
            display_name: "Demo".into(),
            variant_note: None,
            description: String::new(),
            source_type: "blank".into(),
            source_ref: None,
            source_subpath: None,
            source_commit: None,
            has_upstream_update: false,
            content_hash: "h0".into(),
            created_at: 1,
            updated_at: 1,
        };
        let v1 = SkillVersionRecord {
            id: "ver_init".into(),
            skill_id: "sk_conc".into(),
            version_num: 1,
            trigger: "import".into(),
            note: None,
            content_hash: "h0".into(),
            file_count: 0,
            total_bytes: 0,
            created_at: 1,
        };
        store
            .insert_skill_with_tags_and_version(&skill, &[], &v1, &[])
            .unwrap();

        let mut handles = Vec::new();
        for t in 0..4 {
            let s = std::sync::Arc::clone(&store);
            handles.push(std::thread::spawn(move || {
                for j in 0..5 {
                    let mut v = SkillVersionRecord {
                        id: format!("ver_t{t}_{j}"),
                        skill_id: "sk_conc".into(),
                        version_num: 0,
                        trigger: "edit".into(),
                        note: None,
                        content_hash: format!("h_{t}_{j}"),
                        file_count: 0,
                        total_bytes: 0,
                        created_at: 10 + (t * 10 + j) as i64,
                    };
                    s.record_skill_version_next_num(&mut v, &[]).unwrap();
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let nums: Vec<i64> = store
            .list_skill_versions("sk_conc")
            .unwrap()
            .into_iter()
            .map(|v| v.version_num)
            .collect();
        let mut sorted = nums.clone();
        sorted.sort_unstable();
        assert_eq!(sorted, (1..=21).collect::<Vec<_>>());
    }
}
