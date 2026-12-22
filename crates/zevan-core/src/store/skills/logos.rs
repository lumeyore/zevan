//! Optional, replaceable skill metadata. Keep the main DB compatible with older binaries
//! and keep image bytes out of skill files, snapshots and the hot library list.
use super::{SkillRecord, ZevanStore};
use rusqlite::{Connection, OpenFlags, params};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::PathBuf, time::Duration};

fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

const MAX_PNG: usize = 24 * 1024;

#[derive(Default)]
pub(crate) struct SkillLogoIndex(HashMap<String, (String, String)>);

/// Stable across user edits, different for another source or an ID reused after deletion.
fn identity(skill: &SkillRecord) -> String {
    let fields = (
        &skill.id,
        skill.created_at,
        &skill.source_type,
        &skill.source_ref,
        &skill.source_subpath,
    );
    sha256_hex(&serde_json::to_vec(&fields).unwrap_or_default())
}

impl SkillLogoIndex {
    pub(crate) fn get(&self, skill: &SkillRecord) -> Option<String> {
        let (key, digest) = self.0.get(&skill.id)?;
        (key == &identity(skill)).then(|| digest.clone())
    }
}

impl ZevanStore {
    fn logo_db(&self, mode: OpenFlags) -> rusqlite::Result<Connection> {
        let path = self
            .read_conn
            .lock()
            .path()
            .map(PathBuf::from)
            .ok_or(rusqlite::Error::InvalidQuery)?
            .with_extension("skill-logos-v1.sqlite");
        let db = Connection::open_with_flags(path, mode | OpenFlags::SQLITE_OPEN_NOFOLLOW)?;
        db.busy_timeout(Duration::ZERO)?;
        db.pragma_update(None, "trusted_schema", false)?;
        Ok(db)
    }

    pub(crate) fn save_skill_logos(
        &self,
        records: &[SkillRecord],
        png: &[u8],
    ) -> rusqlite::Result<()> {
        if self.is_read_only() || png.is_empty() || png.len() > MAX_PNG {
            return Ok(());
        }
        let mut db =
            self.logo_db(OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE)?;
        let tx = db.transaction()?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS logos (
            skill TEXT PRIMARY KEY, identity TEXT NOT NULL, digest TEXT NOT NULL, png BLOB NOT NULL
        );
        CREATE INDEX IF NOT EXISTS logos_index ON logos(digest,skill,identity);",
        )?;
        let digest = sha256_hex(png);
        for record in records {
            tx.execute(
                "INSERT OR REPLACE INTO logos(skill,identity,digest,png) VALUES (?1,?2,?3,?4)",
                params![record.id, identity(record), digest, png],
            )?;
        }
        tx.commit()
    }

    pub(crate) fn remove_skill_logo(&self, id: &str) {
        if let Ok(db) = self.logo_db(OpenFlags::SQLITE_OPEN_READ_WRITE)
            && let Err(err) = db.execute("DELETE FROM logos WHERE skill=?1", [id])
        {
            tracing::warn!(%err, "could not remove optional skill logo");
        }
    }

    pub(crate) fn skill_logo_index(&self) -> SkillLogoIndex {
        fn load(store: &ZevanStore) -> rusqlite::Result<SkillLogoIndex> {
            let db = store.logo_db(OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let mut stmt =
                db.prepare("SELECT skill,identity,digest FROM logos INDEXED BY logos_index")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?;
            Ok(SkillLogoIndex(rows.collect::<rusqlite::Result<_>>()?))
        }
        load(self).unwrap_or_default()
    }

    pub(crate) fn skill_logo_id(&self, record: &SkillRecord) -> Option<String> {
        if record.source_type != "archive" {
            return None;
        }
        self.logo_db(OpenFlags::SQLITE_OPEN_READ_ONLY)
            .ok()?
            .query_row(
                "SELECT digest FROM logos WHERE skill=?1 AND identity=?2",
                params![record.id, identity(record)],
                |row| row.get(0),
            )
            .ok()
    }

    pub(crate) fn skill_logo_png(&self, digest: &str) -> Option<Vec<u8>> {
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let db = self.logo_db(OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
        let bytes: Vec<u8> = db
            .query_row(
                "SELECT png FROM logos WHERE digest=?1 AND length(png) <= ?2 LIMIT 1",
                params![digest, MAX_PNG as i64],
                |row| row.get(0),
            )
            .ok()?;
        (sha256_hex(&bytes) == digest && bytes.starts_with(b"\x89PNG\r\n\x1a\n")).then_some(bytes)
    }
}
