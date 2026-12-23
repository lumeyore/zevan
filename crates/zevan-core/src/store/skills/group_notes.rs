//! SQLite persistence for UI-only skill group display notes.

use std::collections::BTreeMap;

use rusqlite::{Transaction, params};

use crate::error::{ZevanError, ZevanResult};

use super::{ZevanStore, now_unix_secs};

/// Maximum Unicode scalar character count for a skill group key.
pub(crate) const MAX_SKILL_GROUP_KEY_CHARS: usize = 160;
/// Maximum Unicode scalar character count for a skill group note.
pub(crate) const MAX_SKILL_GROUP_NOTE_CHARS: usize = 200;

/// Append-only SQLite migration v10 introducing persisted skill group display notes.
pub(crate) const MIGRATION_V10: &str = "
CREATE TABLE IF NOT EXISTS skill_group_notes (
    group_key TEXT PRIMARY KEY,
    note TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
";

/// Validates and trims a skill group key against length and allowed characters.
pub(crate) fn validate_skill_group_key(raw: &str) -> ZevanResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ZevanError::Validation(
            "skill groupKey cannot be empty".into(),
        ));
    }
    if trimmed.chars().count() > MAX_SKILL_GROUP_KEY_CHARS {
        return Err(ZevanError::Validation(format!(
            "skill groupKey cannot exceed {MAX_SKILL_GROUP_KEY_CHARS} characters"
        )));
    }
    if !trimmed.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(b, b':' | b'/' | b'-' | b'_' | b'.' | b'@' | b'+' | b'~')
    }) {
        return Err(ZevanError::Validation(format!(
            "skill groupKey `{trimmed}` contains invalid characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Trims and validates an optional skill group note, normalizing blank strings to `None`.
pub(crate) fn normalize_skill_group_note(raw: Option<&str>) -> ZevanResult<Option<String>> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if trimmed.chars().count() > MAX_SKILL_GROUP_NOTE_CHARS {
        return Err(ZevanError::Validation(format!(
            "skill group note cannot exceed {MAX_SKILL_GROUP_NOTE_CHARS} characters"
        )));
    }
    Ok(Some(trimmed.to_string()))
}

/// Applies restored skill group notes inside an active transaction respecting merge vs overwrite mode.
pub(in crate::store) fn apply_skill_group_notes_in_tx(
    tx: &Transaction<'_>,
    notes: &BTreeMap<String, String>,
    overwrite: bool,
    updated_at: i64,
) -> ZevanResult<usize> {
    if notes.is_empty() {
        return Ok(0);
    }
    let sql = if overwrite {
        "INSERT INTO skill_group_notes (group_key, note, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(group_key) DO UPDATE SET
             note = excluded.note,
             updated_at = excluded.updated_at"
    } else {
        "INSERT OR IGNORE INTO skill_group_notes (group_key, note, updated_at)
         VALUES (?1, ?2, ?3)"
    };
    let mut stmt = tx.prepare(sql)?;
    let mut applied = 0usize;
    for (raw_key, raw_note) in notes {
        let key = validate_skill_group_key(raw_key)?;
        if let Some(note) = normalize_skill_group_note(Some(raw_note))? {
            applied += stmt.execute(params![key, note, updated_at])?;
        }
    }
    Ok(applied)
}

impl ZevanStore {
    /// Lists all persisted skill group notes ordered by `group_key`.
    pub fn list_skill_group_notes(&self) -> ZevanResult<BTreeMap<String, String>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare(
            "SELECT group_key, note
             FROM skill_group_notes
             ORDER BY group_key ASC",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut out = BTreeMap::new();
        for row in rows {
            let (k, v) = row?;
            out.insert(k, v);
        }
        Ok(out)
    }

    /// Sets or clears a persisted note for a single skill group.
    pub fn set_skill_group_note(
        &self,
        group_key: &str,
        note: Option<&str>,
    ) -> ZevanResult<Option<String>> {
        let key = validate_skill_group_key(group_key)?;
        let normalized_note = normalize_skill_group_note(note)?;
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let conn = lock.lock();
        if let Some(ref text) = normalized_note {
            let now = now_unix_secs();
            conn.execute(
                "INSERT INTO skill_group_notes (group_key, note, updated_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(group_key) DO UPDATE SET
                     note = excluded.note,
                     updated_at = excluded.updated_at",
                params![key, text, now],
            )?;
        } else {
            conn.execute(
                "DELETE FROM skill_group_notes WHERE group_key = ?1",
                params![key],
            )?;
        }
        Ok(normalized_note)
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;
    use rusqlite_migration::Migrations;

    use super::*;
    use crate::store::{
        CURRENT_DB_VERSION, DB_MIGRATIONS, SkillRecord, SkillVersionRecord, configure_connection,
    };

    #[test]
    fn migration_v9_to_v10_creates_skill_group_notes_and_enforces_validation_and_read_only() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("v9.db");
        {
            let mut conn = Connection::open(&db_path).unwrap();
            configure_connection(&conn, true).unwrap();
            Migrations::from_slice(&DB_MIGRATIONS[..9])
                .to_latest(&mut conn)
                .unwrap();
            conn.execute(
                "INSERT INTO skills (id, dir_name, display_name, description, source_type, content_hash, created_at, updated_at)
                 VALUES ('sk_v9', 'demo-v9', 'Demo V9', 'Pre-existing', 'local', 'hash_v9', 100, 100)",
                [],
            )
            .unwrap();
            let ver: i64 = conn
                .pragma_query_value(None, "user_version", |r| r.get(0))
                .unwrap();
            assert_eq!(ver, 9);
        }

        let store = ZevanStore::open(&db_path).unwrap();
        assert_eq!(store.db_schema_version(), CURRENT_DB_VERSION as u32);
        assert_eq!(store.db_schema_version(), 11);
        assert!(!store.is_read_only());
        assert!(store.get_skill("sk_v9").unwrap().is_some());
        assert!(store.list_skill_group_notes().unwrap().is_empty());

        // Set, trim, update, and clear notes
        let saved = store
            .set_skill_group_note("  prefix:lark  ", Some("  飞书官方套件  "))
            .unwrap();
        assert_eq!(saved.as_deref(), Some("飞书官方套件"));
        let saved_repo = store
            .set_skill_group_note("repo:anthropics/skills", Some("Anthropic official"))
            .unwrap();
        assert_eq!(saved_repo.as_deref(), Some("Anthropic official"));
        let notes = store.list_skill_group_notes().unwrap();
        assert_eq!(notes.len(), 2);
        assert_eq!(
            notes.get("prefix:lark").map(String::as_str),
            Some("飞书官方套件")
        );
        assert_eq!(
            notes.get("repo:anthropics/skills").map(String::as_str),
            Some("Anthropic official")
        );

        let cleared = store
            .set_skill_group_note("prefix:lark", Some("   "))
            .unwrap();
        assert_eq!(cleared, None);
        assert!(
            !store
                .list_skill_group_notes()
                .unwrap()
                .contains_key("prefix:lark")
        );

        let cleared_none = store
            .set_skill_group_note("repo:anthropics/skills", None)
            .unwrap();
        assert_eq!(cleared_none, None);
        assert!(store.list_skill_group_notes().unwrap().is_empty());

        // Validation guards on groupKey and note length
        assert!(store.set_skill_group_note("   ", Some("ok")).is_err());
        assert!(
            store
                .set_skill_group_note(&"a".repeat(MAX_SKILL_GROUP_KEY_CHARS + 1), Some("ok"))
                .is_err()
        );
        for bad_key in ["bad key", "prefix:<x>", "prefix:a\nb", "a\\b", "key;drop"] {
            assert!(
                store.set_skill_group_note(bad_key, Some("ok")).is_err(),
                "expected `{bad_key}` to be rejected"
            );
        }
        let max_note = "注".repeat(MAX_SKILL_GROUP_NOTE_CHARS);
        assert_eq!(
            store
                .set_skill_group_note("prefix:max", Some(&max_note))
                .unwrap()
                .as_deref(),
            Some(max_note.as_str())
        );
        assert!(
            store
                .set_skill_group_note(
                    "prefix:max",
                    Some(&"注".repeat(MAX_SKILL_GROUP_NOTE_CHARS + 1))
                )
                .is_err()
        );

        // Newer user_version opens read-only and blocks note writes
        let skill = SkillRecord {
            id: "sk_ro".into(),
            dir_name: "ro".into(),
            display_name: "RO".into(),
            variant_note: None,
            description: String::new(),
            source_type: "blank".into(),
            source_ref: None,
            source_subpath: None,
            source_commit: None,
            has_upstream_update: false,
            content_hash: "h".into(),
            created_at: 1,
            updated_at: 1,
        };
        let ver = SkillVersionRecord {
            id: "v_ro".into(),
            skill_id: "sk_ro".into(),
            version_num: 1,
            trigger: "import".into(),
            note: None,
            content_hash: "h".into(),
            file_count: 0,
            total_bytes: 0,
            created_at: 1,
        };
        store
            .insert_skill_with_tags_and_version(&skill, &[], &ver, &[])
            .unwrap();
        drop(store);

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.pragma_update(None, "user_version", 999i64).unwrap();
        }
        let ro = ZevanStore::open(&db_path).unwrap();
        assert!(ro.is_read_only());
        assert_eq!(
            ro.list_skill_group_notes()
                .unwrap()
                .get("prefix:max")
                .map(String::as_str),
            Some(max_note.as_str())
        );
        assert!(ro.set_skill_group_note("prefix:max", Some("nope")).is_err());
    }
}
