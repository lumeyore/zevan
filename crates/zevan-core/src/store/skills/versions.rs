//! SQLite transactions for querying, pruning, and deleting historical skill version snapshots.

use std::collections::HashSet;

use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};

use crate::error::{ZevanError, ZevanResult};

use super::{SkillVersionRecord, ZevanStore, prune_old_versions_in_tx};

const EXTERNAL_VERSION_FILE: &str = "size_bytes > 0 AND length(content_blob) = 0";
const EFFECTIVE_BLOB_KEY: &str = "COALESCE(blob_key, content_hash)";

fn map_version_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<SkillVersionRecord> {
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

fn find_skill_version_in_tx(
    tx: &Transaction<'_>,
    skill_id: &str,
    selector: &str,
) -> rusqlite::Result<Option<SkillVersionRecord>> {
    let by_id = tx
        .query_row(
            "SELECT id, skill_id, version_num, trigger, note, content_hash, file_count, total_bytes, created_at
             FROM skill_versions
             WHERE skill_id = ?1 AND id = ?2",
            params![skill_id, selector],
            map_version_row,
        )
        .optional()?;
    if by_id.is_some() {
        return Ok(by_id);
    }

    if !selector.is_empty()
        && selector.bytes().all(|b| b.is_ascii_digit())
        && let Ok(version_num) = selector.parse::<i64>()
        && version_num > 0
    {
        return tx
            .query_row(
                "SELECT id, skill_id, version_num, trigger, note, content_hash, file_count, total_bytes, created_at
                 FROM skill_versions
                 WHERE skill_id = ?1 AND version_num = ?2
                 ORDER BY created_at DESC, id DESC
                 LIMIT 1",
                params![skill_id, version_num],
                map_version_row,
            )
            .optional();
    }

    Ok(None)
}

fn collect_unreferenced_blobs_after_delete(
    tx: &Transaction<'_>,
    candidate_keys: HashSet<String>,
) -> rusqlite::Result<Vec<String>> {
    let mut unreferenced = Vec::new();
    let sql = format!(
        "SELECT 1 FROM skill_version_files
         WHERE {EFFECTIVE_BLOB_KEY} = ?1 AND {EXTERNAL_VERSION_FILE}
         LIMIT 1"
    );
    let mut ref_stmt = tx.prepare(&sql)?;
    for key in candidate_keys {
        let still_referenced: Option<i64> =
            ref_stmt.query_row(params![&key], |r| r.get(0)).optional()?;
        if still_referenced.is_none() {
            unreferenced.push(key);
        }
    }
    Ok(unreferenced)
}

impl ZevanStore {
    /// Deletes one historical snapshot by version ID or positive version number and returns newly unreferenced blob keys.
    pub(crate) fn delete_skill_version(
        &self,
        skill_id: &str,
        version_selector: &str,
    ) -> ZevanResult<(SkillVersionRecord, Vec<String>)> {
        let selector = version_selector.trim();
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let skill_exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM skills WHERE id = ?1",
                params![skill_id],
                |r| r.get(0),
            )
            .optional()?;
        if skill_exists.is_none() {
            return Err(ZevanError::NotFound(format!(
                "skill `{skill_id}` not found"
            )));
        }
        if selector.is_empty() {
            return Err(ZevanError::NotFound(format!(
                "version `{version_selector}` not found"
            )));
        }
        let target = find_skill_version_in_tx(&tx, skill_id, selector)?
            .ok_or_else(|| ZevanError::NotFound(format!("version `{selector}` not found")))?;

        let mut candidate_keys = HashSet::new();
        {
            let sql = format!(
                "SELECT {EFFECTIVE_BLOB_KEY} FROM skill_version_files
                 WHERE version_id = ?1 AND {EXTERNAL_VERSION_FILE} AND {EFFECTIVE_BLOB_KEY} != ''"
            );
            let mut stmt = tx.prepare(&sql)?;
            let rows = stmt.query_map(params![&target.id], |r| r.get::<_, String>(0))?;
            for row in rows {
                candidate_keys.insert(row?);
            }
        }

        tx.execute(
            "DELETE FROM skill_versions WHERE id = ?1 AND skill_id = ?2",
            params![&target.id, skill_id],
        )?;
        let unreferenced = collect_unreferenced_blobs_after_delete(&tx, candidate_keys)?;
        tx.commit()?;
        Ok((target, unreferenced))
    }

    /// Returns aggregate snapshot counts and inline SQLite blob bytes: `(total_versions, skill_count, db_bytes)`.
    pub(crate) fn skill_version_stats(&self) -> ZevanResult<(u64, u64, u64)> {
        let conn = self.read_conn.lock();
        let (total_versions, skill_count): (i64, i64) = conn.query_row(
            "SELECT COUNT(*), COUNT(DISTINCT skill_id) FROM skill_versions",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let db_bytes: i64 = conn.query_row(
            "SELECT COALESCE(SUM(LENGTH(content_blob)), 0) FROM skill_version_files",
            [],
            |r| r.get(0),
        )?;
        Ok((
            total_versions.max(0) as u64,
            skill_count.max(0) as u64,
            db_bytes.max(0) as u64,
        ))
    }

    /// Trims historical snapshots across all skills down to `max_versions`, returning newly unreferenced blob keys.
    pub(crate) fn prune_all_skill_versions_to_limit(
        &self,
        max_versions: usize,
    ) -> ZevanResult<Vec<String>> {
        let limit = max_versions.max(1);
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let skill_ids: Vec<String> = {
            let mut stmt = tx.prepare("SELECT DISTINCT skill_id FROM skill_versions")?;
            stmt.query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        let mut unreferenced = HashSet::new();
        for skill_id in &skill_ids {
            for hash in prune_old_versions_in_tx(&tx, skill_id, limit)? {
                unreferenced.insert(hash);
            }
        }
        tx.commit()?;
        Ok(unreferenced.into_iter().collect())
    }

    /// Transactionally purges all historical skill snapshots without modifying `skills`, tags, or installs,
    /// returning `(deleted_versions, freed_db_bytes)`.
    pub(crate) fn clear_all_skill_versions(&self) -> ZevanResult<(u64, u64)> {
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let deleted_versions: i64 =
            tx.query_row("SELECT COUNT(*) FROM skill_versions", [], |r| r.get(0))?;
        let freed_db_bytes: i64 = tx.query_row(
            "SELECT COALESCE(SUM(LENGTH(content_blob)), 0) FROM skill_version_files",
            [],
            |r| r.get(0),
        )?;
        tx.execute("DELETE FROM skill_versions", [])?;
        tx.commit()?;
        Ok((deleted_versions.max(0) as u64, freed_db_bytes.max(0) as u64))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{SkillRecord, SkillVersionFileRecord};

    fn make_skill(id: &str) -> SkillRecord {
        SkillRecord {
            id: id.into(),
            dir_name: id.into(),
            display_name: id.into(),
            variant_note: None,
            description: String::new(),
            source_type: "blank".into(),
            source_ref: None,
            source_subpath: None,
            source_commit: None,
            has_upstream_update: false,
            content_hash: "h0".into(),
            created_at: 100,
            updated_at: 100,
        }
    }

    fn make_ver(id: &str, skill_id: &str, version_num: i64) -> SkillVersionRecord {
        SkillVersionRecord {
            id: id.into(),
            skill_id: skill_id.into(),
            version_num,
            trigger: "edit".into(),
            note: None,
            content_hash: format!("hash-{version_num}"),
            file_count: 1,
            total_bytes: 16,
            created_at: 100 + version_num,
        }
    }

    fn make_ext_file(rel_path: &str, hash: &str) -> SkillVersionFileRecord {
        SkillVersionFileRecord {
            rel_path: rel_path.into(),
            content_hash: hash.into(),
            is_binary: true,
            is_executable: false,
            size_bytes: 16,
            content_blob: Vec::new(),
            blob_key: None,
        }
    }

    #[test]
    fn delete_skill_version_supports_id_and_num_and_tracks_shared_blobs() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();
        let shared = "a".repeat(64);
        let unique = "b".repeat(64);

        let v1 = make_ver("ver_1", "sk_a", 1);
        store
            .insert_skill_with_tags_and_version(
                &make_skill("sk_a"),
                &[],
                &v1,
                &[
                    make_ext_file("shared.bin", &shared),
                    make_ext_file("unique.bin", &unique),
                ],
            )
            .unwrap();
        let mut v2 = make_ver("ver_2", "sk_a", 0);
        store
            .record_skill_version_next_num(&mut v2, &[make_ext_file("shared.bin", &shared)])
            .unwrap();
        assert_eq!(v2.version_num, 2);

        // Missing skill or version returns NotFound
        assert!(matches!(
            store.delete_skill_version("sk_missing", "ver_1"),
            Err(ZevanError::NotFound(_))
        ));
        assert!(matches!(
            store.delete_skill_version("sk_a", "ver_missing"),
            Err(ZevanError::NotFound(_))
        ));

        // Deleting v1 by ID frees unique blob while retaining shared blob
        let (deleted, unreferenced) = store.delete_skill_version("sk_a", "ver_1").unwrap();
        assert_eq!(deleted.id, "ver_1");
        assert_eq!(unreferenced, vec![unique]);
        assert!(store.get_skill_version_files("ver_1").unwrap().is_empty());

        // Deleting v2 by numeric version_num frees shared blob and leaves 0 versions
        let (deleted_v2, unreferenced_v2) = store.delete_skill_version("sk_a", "2").unwrap();
        assert_eq!(deleted_v2.id, "ver_2");
        assert_eq!(unreferenced_v2, vec![shared]);
        assert!(store.list_skill_versions("sk_a").unwrap().is_empty());
        assert_eq!(store.next_skill_version_num("sk_a").unwrap(), 1);
    }

    #[test]
    fn stats_prune_all_and_clear_all_skill_versions_preserve_skills() {
        let dir = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&dir.path().join("zevan.db")).unwrap();

        assert_eq!(store.skill_version_stats().unwrap(), (0, 0, 0));

        let inline_file = |text: &[u8]| SkillVersionFileRecord {
            rel_path: "SKILL.md".into(),
            content_hash: "inline-hash".into(),
            is_binary: false,
            is_executable: false,
            size_bytes: text.len() as i64,
            content_blob: text.to_vec(),
            blob_key: None,
        };
        let blob_a = "c".repeat(64);
        let blob_b = "d".repeat(64);

        store
            .insert_skill_with_tags_and_version(
                &make_skill("sk_1"),
                &["tag-one".into()],
                &make_ver("v1_1", "sk_1", 1),
                &[inline_file(b"12345"), make_ext_file("a.bin", &blob_a)],
            )
            .unwrap();
        let mut v1_2 = make_ver("v1_2", "sk_1", 0);
        store
            .record_skill_version_next_num(
                &mut v1_2,
                &[inline_file(b"1234567890"), make_ext_file("b.bin", &blob_b)],
            )
            .unwrap();
        let mut v1_3 = make_ver("v1_3", "sk_1", 0);
        store
            .record_skill_version_next_num(&mut v1_3, &[inline_file(b"abc")])
            .unwrap();

        store
            .insert_skill_with_tags_and_version(
                &make_skill("sk_2"),
                &[],
                &make_ver("v2_1", "sk_2", 1),
                &[inline_file(b"xy")],
            )
            .unwrap();

        assert_eq!(store.skill_version_stats().unwrap(), (4, 2, 20));

        // Prune all skills down to 1 retained snapshot each
        let unreferenced = store.prune_all_skill_versions_to_limit(1).unwrap();
        assert_eq!(unreferenced.len(), 2);
        assert!(unreferenced.contains(&blob_a));
        assert!(unreferenced.contains(&blob_b));
        assert_eq!(store.skill_version_stats().unwrap(), (2, 2, 5));

        // Clear all snapshots and verify skills & tags survive
        let (deleted_versions, freed_db_bytes) = store.clear_all_skill_versions().unwrap();
        assert_eq!(deleted_versions, 2);
        assert_eq!(freed_db_bytes, 5);
        assert_eq!(store.skill_version_stats().unwrap(), (0, 0, 0));
        assert_eq!(store.count_skills().unwrap(), 2);
        assert_eq!(store.list_tags_for_skill("sk_1").unwrap().len(), 1);
    }
}
