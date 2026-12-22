//! SQLite persistence for skill installations, version snapshots, and client directory overrides.

use std::collections::{BTreeMap, HashSet};

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};

use crate::error::{ZevanError, ZevanResult};

use super::{
    ZevanStore,
    skills::{
        SkillRecord, apply_skill_group_notes_in_tx, ensure_tag_in_tx, insert_skill_in_tx,
        now_unix_secs,
    },
};

#[derive(Debug, Clone)]
pub(crate) struct SkillInstallRecord {
    pub id: String,
    pub skill_id: String,
    pub target_kind: String,
    pub target_id: String,
    pub target_client_id: String,
    pub target_path: String,
    pub mode: String,
    pub fallback_reason: Option<String>,
    pub content_hash: String,
    pub installed_at: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct SkillVersionRecord {
    pub id: String,
    pub skill_id: String,
    pub version_num: i64,
    pub trigger: String,
    pub note: Option<String>,
    pub content_hash: String,
    pub file_count: i64,
    pub total_bytes: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct SkillVersionFileRecord {
    pub rel_path: String,
    pub content_hash: String,
    pub is_binary: bool,
    pub is_executable: bool,
    pub size_bytes: i64,
    pub content_blob: Vec<u8>,
    pub blob_key: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) enum SkillBackupDbOp {
    Insert {
        skill: SkillRecord,
        tags: Vec<String>,
        version: SkillVersionRecord,
        files: Vec<SkillVersionFileRecord>,
    },
    Overwrite {
        id: String,
        dir_name: String,
        display_name: String,
        variant_note: Option<String>,
        description: String,
        source_type: String,
        source_ref: Option<String>,
        source_subpath: Option<String>,
        source_commit: Option<String>,
        content_hash: String,
        updated_at: i64,
        tags: Vec<String>,
        pre_restore_snapshot: Option<(SkillVersionRecord, Vec<SkillVersionFileRecord>)>,
        new_version: SkillVersionRecord,
        new_files: Vec<SkillVersionFileRecord>,
    },
}

#[derive(Debug, Clone)]
pub(crate) struct SkillClientOverrideRecord {
    pub id: String,
    pub display_name: Option<String>,
    pub is_custom: bool,
    pub global_dir: Option<String>,
    pub project_rel_dir: Option<String>,
    pub reads_shared: Option<bool>,
    pub updated_at: i64,
}

fn upsert_skill_install_on_conn(
    conn: &Connection,
    rec: &SkillInstallRecord,
) -> ZevanResult<String> {
    conn.query_row(
            "INSERT INTO skill_installs
                (id, skill_id, target_kind, target_id, target_client_id, target_path, mode, fallback_reason, content_hash, installed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(skill_id, target_kind, target_id, target_client_id) DO UPDATE SET
                target_path = excluded.target_path,
                mode = excluded.mode,
                fallback_reason = excluded.fallback_reason,
                content_hash = excluded.content_hash,
                installed_at = excluded.installed_at
         RETURNING id",
            params![
                rec.id,
                rec.skill_id,
                rec.target_kind,
                rec.target_id,
                rec.target_client_id,
                rec.target_path,
                rec.mode,
                rec.fallback_reason,
                rec.content_hash,
                rec.installed_at,
            ],
        |row| row.get(0),
    )
    .map_err(Into::into)
}

fn map_skill_install_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<SkillInstallRecord> {
    Ok(SkillInstallRecord {
        id: r.get(0)?,
        skill_id: r.get(1)?,
        target_kind: r.get(2)?,
        target_id: r.get(3)?,
        target_client_id: r.get(4)?,
        target_path: r.get(5)?,
        mode: r.get(6)?,
        fallback_reason: r.get(7)?,
        content_hash: r.get(8)?,
        installed_at: r.get(9)?,
    })
}

fn map_skill_version_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<SkillVersionRecord> {
    Ok(SkillVersionRecord {
        id: r.get(0)?,
        skill_id: r.get(1)?,
        version_num: r.get(2)?,
        trigger: r.get(3)?,
        note: r.get(4)?,
        content_hash: r.get(5)?,
        file_count: r.get(6)?,
        total_bytes: r.get(7)?,
        created_at: r.get(8)?,
    })
}

pub(crate) const MAX_SKILL_VERSIONS_PER_SKILL: usize = 50;

/// Indexes content hashes for version payloads stored outside SQLite.
pub(crate) const MIGRATION_V7: &str = "
CREATE INDEX idx_skill_version_files_external_hash ON skill_version_files(content_hash)
WHERE size_bytes > 0 AND length(content_blob) = 0;
";

/// Stores raw-byte addresses for external text while retaining legacy blob keys.
pub(crate) const MIGRATION_V8: &str = "
ALTER TABLE skill_version_files ADD COLUMN blob_key TEXT;
DROP INDEX idx_skill_version_files_external_hash;
CREATE INDEX idx_skill_version_files_blob_key
ON skill_version_files(COALESCE(blob_key, content_hash))
WHERE size_bytes > 0 AND length(content_blob) = 0;
";

pub(super) fn insert_version_in_tx(
    tx: &Transaction<'_>,
    version: &SkillVersionRecord,
    files: &[SkillVersionFileRecord],
) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO skill_versions
            (id, skill_id, version_num, trigger, note, content_hash, file_count, total_bytes, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            version.id,
            version.skill_id,
            version.version_num,
            version.trigger,
            version.note,
            version.content_hash,
            version.file_count,
            version.total_bytes,
            version.created_at,
        ],
    )?;
    let mut stmt = tx.prepare(
        "INSERT INTO skill_version_files
            (version_id, rel_path, content_hash, is_binary, is_executable, size_bytes, content_blob, blob_key)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    )?;
    for f in files {
        stmt.execute(params![
            version.id,
            f.rel_path,
            f.content_hash,
            i64::from(f.is_binary),
            i64::from(f.is_executable),
            f.size_bytes,
            f.content_blob,
            f.blob_key,
        ])?;
    }
    Ok(())
}

/// Inserts a snapshot using atomic `MAX(version_num) + 1`, enforces retention limit, and returns unreferenced pruned hashes.
pub(super) fn insert_next_version_in_tx(
    tx: &Transaction<'_>,
    version: &mut SkillVersionRecord,
    files: &[SkillVersionFileRecord],
    max_versions: usize,
) -> rusqlite::Result<Vec<String>> {
    assign_next_version_in_tx(tx, version, files)?;
    prune_old_versions_in_tx(tx, &version.skill_id, max_versions)
}

pub(super) fn assign_next_version_in_tx(
    tx: &Transaction<'_>,
    version: &mut SkillVersionRecord,
    files: &[SkillVersionFileRecord],
) -> rusqlite::Result<()> {
    version.version_num = next_version_num_on_conn(tx, &version.skill_id)?;
    insert_version_in_tx(tx, version, files)
}

const EXTERNAL_VERSION_FILE: &str = "size_bytes > 0 AND length(content_blob) = 0";
const EFFECTIVE_BLOB_KEY: &str = "COALESCE(blob_key, content_hash)";

pub(super) fn version_blob_reference_sql() -> String {
    format!(
        "SELECT 1 FROM skill_version_files
         WHERE {EFFECTIVE_BLOB_KEY} = ?1 AND {EXTERNAL_VERSION_FILE} LIMIT 1"
    )
}

pub(super) fn prune_old_versions_in_tx(
    tx: &Transaction<'_>,
    skill_id: &str,
    max_versions: usize,
) -> rusqlite::Result<Vec<String>> {
    let keep_limit = max_versions.max(1) as i64;
    let ids: Vec<String> = {
        let mut stmt = tx.prepare(
            "SELECT id FROM skill_versions
             WHERE skill_id = ?1
             ORDER BY version_num DESC, created_at DESC, id DESC
             LIMIT -1 OFFSET ?2",
        )?;
        stmt.query_map(params![skill_id, keep_limit], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?
    };
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut candidate_hashes = HashSet::new();
    {
        let mut hash_stmt = tx.prepare(&format!(
            "SELECT {EFFECTIVE_BLOB_KEY} FROM skill_version_files
             WHERE version_id = ?1 AND {EXTERNAL_VERSION_FILE} AND {EFFECTIVE_BLOB_KEY} != ''"
        ))?;
        for vid in &ids {
            let rows = hash_stmt.query_map(params![vid], |r| r.get::<_, String>(0))?;
            for h in rows {
                candidate_hashes.insert(h?);
            }
        }
    }
    {
        let mut del_stmt = tx.prepare("DELETE FROM skill_versions WHERE id = ?1")?;
        for vid in &ids {
            del_stmt.execute(params![vid])?;
        }
    }
    let mut pruned = Vec::new();
    let mut ref_stmt = tx.prepare(&version_blob_reference_sql())?;
    for hash in candidate_hashes {
        let still_referenced: Option<i64> = ref_stmt
            .query_row(params![&hash], |r| r.get(0))
            .optional()?;
        if still_referenced.is_none() {
            pruned.push(hash);
        }
    }
    Ok(pruned)
}

pub(super) fn next_version_num_on_conn(conn: &Connection, skill_id: &str) -> rusqlite::Result<i64> {
    let max_num: Option<i64> = conn.query_row(
        "SELECT MAX(version_num) FROM skill_versions WHERE skill_id = ?1",
        params![skill_id],
        |r| r.get(0),
    )?;
    Ok(max_num.unwrap_or(0) + 1)
}

impl ZevanStore {
    /// Returns an error if the SQLite store is opened in read-only newer-schema mode.
    pub fn ensure_writable(&self) -> ZevanResult<()> {
        if self.write_conn.is_none() {
            return Err(self.read_only_err());
        }
        Ok(())
    }

    /// Lists all tracked skill installation records.
    pub(crate) fn list_all_skill_installs(&self) -> ZevanResult<Vec<SkillInstallRecord>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, skill_id, target_kind, target_id, target_client_id, target_path, mode, fallback_reason, content_hash, installed_at
             FROM skill_installs
             ORDER BY installed_at DESC, id ASC",
        )?;
        let rows = stmt.query_map([], map_skill_install_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Lists installation records belonging to one skill.
    pub(crate) fn list_skill_installs_for_skill(
        &self,
        skill_id: &str,
    ) -> ZevanResult<Vec<SkillInstallRecord>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, skill_id, target_kind, target_id, target_client_id, target_path, mode, fallback_reason, content_hash, installed_at
             FROM skill_installs
             WHERE skill_id = ?1
             ORDER BY target_kind ASC, target_id ASC, target_client_id ASC",
        )?;
        let rows = stmt.query_map(params![skill_id], map_skill_install_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Lists installation records filtered by target kind and target ID.
    pub(crate) fn list_skill_installs_for_target(
        &self,
        target_kind: &str,
        target_id: &str,
    ) -> ZevanResult<Vec<SkillInstallRecord>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, skill_id, target_kind, target_id, target_client_id, target_path, mode, fallback_reason, content_hash, installed_at
             FROM skill_installs
             WHERE target_kind = ?1 AND target_id = ?2
             ORDER BY installed_at DESC, id ASC",
        )?;
        let rows = stmt.query_map(params![target_kind, target_id], map_skill_install_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Inserts or updates an installation, returning its persisted ID.
    pub(crate) fn upsert_skill_install(&self, rec: &SkillInstallRecord) -> ZevanResult<String> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        upsert_skill_install_on_conn(&lock.lock(), rec)
    }

    /// Removes installation rows in one transaction.
    pub(crate) fn delete_install_rows(&self, ids: &[String]) -> ZevanResult<()> {
        let lock = self
            .write_conn
            .as_ref()
            .ok_or_else(|| self.read_only_err())?;
        let mut conn = lock.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for id in ids {
            if tx.execute("DELETE FROM skill_installs WHERE id = ?1", params![id])? != 1 {
                return Err(ZevanError::Conflict(format!("installation {id} changed")));
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Upserts an installation and removes superseded rows in the same transaction.
    pub(crate) fn replace_skill_install(
        &self,
        rec: &SkillInstallRecord,
        superseded_ids: &[String],
    ) -> ZevanResult<String> {
        if superseded_ids.is_empty() {
            return self.upsert_skill_install(rec);
        }
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let id = upsert_skill_install_on_conn(&tx, rec)?;
        for superseded_id in superseded_ids {
            tx.execute(
                "DELETE FROM skill_installs WHERE id = ?1 AND id != ?2",
                params![superseded_id, id],
            )?;
        }
        tx.commit()?;
        Ok(id)
    }

    /// Updates installation mode, fallback diagnostic reason, synced content hash, and timestamp.
    pub(crate) fn update_skill_install_state(
        &self,
        install_id: &str,
        mode: &str,
        fallback_reason: Option<&str>,
        content_hash: &str,
        installed_at: i64,
    ) -> ZevanResult<bool> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let conn = lock.lock();
        let affected = conn.execute(
            "UPDATE skill_installs SET mode = ?2, fallback_reason = ?3, content_hash = ?4, installed_at = ?5 WHERE id = ?1",
            params![install_id, mode, fallback_reason, content_hash, installed_at],
        )?;
        Ok(affected > 0)
    }

    /// Deletes a single installation record by ID.
    pub(crate) fn delete_skill_install(&self, install_id: &str) -> ZevanResult<bool> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let conn = lock.lock();
        let affected = conn.execute(
            "DELETE FROM skill_installs WHERE id = ?1",
            params![install_id],
        )?;
        Ok(affected > 0)
    }

    /// Removes tracked installation rows when a registered project is deleted.
    pub(crate) fn delete_skill_installs_for_project(&self, project_id: &str) -> ZevanResult<usize> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let conn = lock.lock();
        let count = conn.execute(
            "DELETE FROM skill_installs WHERE target_kind = 'project' AND target_id = ?1",
            params![project_id],
        )?;
        Ok(count)
    }

    /// Removes tracked client and project-override installation rows when a custom client is deleted.
    pub(crate) fn delete_skill_installs_for_client(&self, client_id: &str) -> ZevanResult<usize> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let conn = lock.lock();
        let count = conn.execute(
            "DELETE FROM skill_installs
             WHERE (target_kind = 'client' AND target_id = ?1)
                OR (target_kind = 'project' AND target_client_id = ?1)",
            params![client_id],
        )?;
        Ok(count)
    }

    /// Computes the next sequential version number for a library skill.
    pub(crate) fn next_skill_version_num(&self, skill_id: &str) -> ZevanResult<i64> {
        let conn = self.read_conn.lock();
        Ok(next_version_num_on_conn(&conn, skill_id)?)
    }

    /// Lists recorded snapshots for one skill ordered newest first.
    pub(crate) fn list_skill_versions(
        &self,
        skill_id: &str,
    ) -> ZevanResult<Vec<SkillVersionRecord>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, skill_id, version_num, trigger, note, content_hash, file_count, total_bytes, created_at
             FROM skill_versions
             WHERE skill_id = ?1
             ORDER BY version_num DESC, created_at DESC",
        )?;
        let rows = stmt.query_map(params![skill_id], map_skill_version_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Fetches a single skill version header.
    pub(crate) fn get_skill_version(
        &self,
        skill_id: &str,
        version_id: &str,
    ) -> ZevanResult<Option<SkillVersionRecord>> {
        let conn = self.read_conn.lock();
        let row = conn
            .query_row(
                "SELECT id, skill_id, version_num, trigger, note, content_hash, file_count, total_bytes, created_at
                 FROM skill_versions
                 WHERE skill_id = ?1 AND id = ?2",
                params![skill_id, version_id],
                map_skill_version_row,
            )
            .optional()?;
        Ok(row)
    }

    /// Fetches all snapshot files belonging to a version.
    pub(crate) fn get_skill_version_files(
        &self,
        version_id: &str,
    ) -> ZevanResult<Vec<SkillVersionFileRecord>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT rel_path, content_hash, is_binary, is_executable, size_bytes, content_blob, blob_key
             FROM skill_version_files
             WHERE version_id = ?1
             ORDER BY rel_path ASC",
        )?;
        let rows = stmt.query_map(params![version_id], |r| {
            Ok(SkillVersionFileRecord {
                rel_path: r.get(0)?,
                content_hash: r.get(1)?,
                is_binary: r.get::<_, i64>(2)? != 0,
                is_executable: r.get::<_, i64>(3)? != 0,
                size_bytes: r.get(4)?,
                content_blob: r.get(5)?,
                blob_key: r.get(6)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Atomically assigns the next version number, records a snapshot, enforces retention limit, and returns pruned hashes.
    pub(crate) fn record_skill_version_next_num(
        &self,
        version: &mut SkillVersionRecord,
        files: &[SkillVersionFileRecord],
    ) -> ZevanResult<Vec<String>> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let pruned = insert_next_version_in_tx(&tx, version, files, self.max_skill_versions())?;
        tx.commit()?;
        Ok(pruned)
    }

    /// Collects all external blob keys still referenced by persisted skill version snapshots.
    pub(crate) fn list_referenced_skill_blob_hashes(&self) -> ZevanResult<HashSet<String>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(&format!(
            "SELECT DISTINCT {EFFECTIVE_BLOB_KEY} FROM skill_version_files
             WHERE {EXTERNAL_VERSION_FILE} AND {EFFECTIVE_BLOB_KEY} != ''"
        ))?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = HashSet::new();
        for r in rows {
            out.insert(r?);
        }
        Ok(out)
    }

    /// Lists all persisted skill client directory overrides and custom clients.
    pub(crate) fn list_skill_client_overrides(
        &self,
    ) -> ZevanResult<Vec<SkillClientOverrideRecord>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT id, display_name, is_custom, global_dir, project_rel_dir, reads_shared, updated_at
             FROM skill_client_overrides
             ORDER BY is_custom ASC, id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(SkillClientOverrideRecord {
                id: r.get(0)?,
                display_name: r.get(1)?,
                is_custom: r.get::<_, i64>(2)? != 0,
                global_dir: r.get(3)?,
                project_rel_dir: r.get(4)?,
                reads_shared: r.get::<_, Option<i64>>(5)?.map(|v| v != 0),
                updated_at: r.get(6)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Inserts or updates a client skill directory override or custom client.
    pub(crate) fn upsert_skill_client_override(
        &self,
        rec: &SkillClientOverrideRecord,
    ) -> ZevanResult<()> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let conn = lock.lock();
        conn.execute(
            "INSERT INTO skill_client_overrides
                (id, display_name, is_custom, global_dir, project_rel_dir, reads_shared, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
                display_name = excluded.display_name,
                is_custom = excluded.is_custom,
                global_dir = excluded.global_dir,
                project_rel_dir = excluded.project_rel_dir,
                reads_shared = excluded.reads_shared,
                updated_at = excluded.updated_at",
            params![
                rec.id,
                rec.display_name,
                i64::from(rec.is_custom),
                rec.global_dir,
                rec.project_rel_dir,
                rec.reads_shared.map(i64::from),
                rec.updated_at,
            ],
        )?;
        Ok(())
    }

    /// Deletes a persisted skill client override or custom client record.
    pub(crate) fn delete_skill_client_override(&self, id: &str) -> ZevanResult<bool> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let conn = lock.lock();
        let affected = conn.execute(
            "DELETE FROM skill_client_overrides WHERE id = ?1",
            params![id],
        )?;
        Ok(affected > 0)
    }

    /// Applies skill backup operations, updated installation rows, and group notes atomically, returning pruned blob hashes.
    pub(crate) fn apply_skills_backup_with_installs(
        &self,
        ops: &[SkillBackupDbOp],
        updated_installs: &[SkillInstallRecord],
        group_notes: &BTreeMap<String, String>,
        overwrite_group_notes: bool,
    ) -> ZevanResult<Vec<String>> {
        if ops.is_empty() && updated_installs.is_empty() && group_notes.is_empty() {
            return Ok(Vec::new());
        }
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut overwritten = HashSet::new();
        for op in ops {
            match op {
                SkillBackupDbOp::Insert {
                    skill,
                    tags,
                    version,
                    files,
                } => {
                    insert_skill_in_tx(&tx, skill, tags, version, files)?;
                }
                SkillBackupDbOp::Overwrite {
                    id,
                    dir_name,
                    display_name,
                    variant_note,
                    description,
                    source_type,
                    source_ref,
                    source_subpath,
                    source_commit,
                    content_hash,
                    updated_at,
                    tags,
                    pre_restore_snapshot,
                    new_version,
                    new_files,
                } => {
                    if let Some((pre_ver, pre_files)) = pre_restore_snapshot {
                        let mut ver = pre_ver.clone();
                        assign_next_version_in_tx(&tx, &mut ver, pre_files)?;
                    }
                    let affected = tx.execute(
                        "UPDATE skills
                         SET dir_name = ?2,
                             display_name = ?3,
                             variant_note = ?4,
                             description = ?5,
                             content_hash = ?6,
                             updated_at = ?7,
                             source_type = ?8,
                             source_ref = ?9,
                             source_subpath = ?10,
                             source_commit = ?11,
                             has_upstream_update = 0
                         WHERE id = ?1",
                        params![
                            id,
                            dir_name,
                            display_name,
                            variant_note,
                            description,
                            content_hash,
                            updated_at,
                            source_type,
                            source_ref,
                            source_subpath,
                            source_commit,
                        ],
                    )?;
                    if affected == 0 {
                        return Err(ZevanError::NotFound(format!("skill `{id}` not found")));
                    }
                    tx.execute("DELETE FROM skill_tag_map WHERE skill_id = ?1", params![id])?;
                    for tag_name in tags {
                        if let Some(tag) = ensure_tag_in_tx(&tx, tag_name, *updated_at)? {
                            tx.execute(
                                "INSERT OR IGNORE INTO skill_tag_map (skill_id, tag_id) VALUES (?1, ?2)",
                                params![id, tag.id],
                            )?;
                        }
                    }
                    let mut next_ver = new_version.clone();
                    assign_next_version_in_tx(&tx, &mut next_ver, new_files)?;
                    overwritten.insert(id);
                }
            }
        }
        let max_versions = self.max_skill_versions();
        let mut pruned_hashes = Vec::new();
        for id in overwritten {
            pruned_hashes.extend(prune_old_versions_in_tx(&tx, id, max_versions)?);
        }
        if !updated_installs.is_empty() {
            let mut stmt = tx.prepare(
                "UPDATE skill_installs
                 SET target_path = ?2, mode = ?3, fallback_reason = ?4, content_hash = ?5, installed_at = ?6
                 WHERE id = ?1",
            )?;
            for inst in updated_installs {
                stmt.execute(params![
                    inst.id,
                    inst.target_path,
                    inst.mode,
                    inst.fallback_reason,
                    inst.content_hash,
                    inst.installed_at,
                ])?;
            }
        }
        if !group_notes.is_empty() {
            apply_skill_group_notes_in_tx(
                &tx,
                group_notes,
                overwrite_group_notes,
                now_unix_secs(),
            )?;
        }
        tx.commit()?;
        Ok(pruned_hashes)
    }
}
