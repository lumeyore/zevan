//! SQLite catalog migration, project-rename persistence, and legacy catalog backfill helpers.

use std::sync::atomic::Ordering;

use rusqlite::{OptionalExtension, params};

use crate::error::ZevanResult;

use super::ZevanStore;

/// Mapping specification for migrating a legacy SQLite `catalog` row into its v2 scope key.
#[derive(Debug, Clone)]
pub(crate) struct CatalogMigrationSpec {
    pub old_upstream: String,
    pub old_project: String,
    pub old_fingerprint: String,
    pub new_upstream: String,
    pub new_project: String,
    pub new_fingerprint: String,
}

/// Candidate legacy SQLite `catalog` source row used for idempotent v2 startup backfill.
#[derive(Debug, Clone)]
pub(crate) struct LegacyCatalogSource {
    pub old_upstream: String,
    pub old_project: String,
    pub old_fingerprint: String,
}

type RawCatalogPayload = (i64, Option<String>, Option<String>, String);

impl ZevanStore {
    /// Migrates matching SQLite `catalog` rows from legacy `(upstream, project, fingerprint)` keys
    /// into their v2 keys using `INSERT OR IGNORE`, preserving existing v2 rows untouched.
    pub(crate) fn migrate_catalog_entries(
        &self,
        specs: &[CatalogMigrationSpec],
    ) -> ZevanResult<usize> {
        if specs.is_empty() {
            return Ok(0);
        }
        let Some(ref lock) = self.write_conn else {
            return Ok(0);
        };
        let mut migrated = 0usize;
        let mut invalidated: Vec<(String, String, String)> = Vec::new();
        {
            let mut conn = lock.lock();
            let tx = conn.transaction()?;
            for spec in specs {
                if spec.old_upstream == spec.new_upstream
                    && spec.old_project == spec.new_project
                    && spec.old_fingerprint == spec.new_fingerprint
                {
                    continue;
                }
                let exact: Option<RawCatalogPayload> = tx
                    .query_row(
                        "SELECT fetched_at, server_info, instructions, tools
                         FROM catalog
                         WHERE upstream = ?1 AND project = ?2 AND fingerprint = ?3
                         LIMIT 1",
                        params![spec.old_upstream, spec.old_project, spec.old_fingerprint],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                    )
                    .optional()?;
                let payload = match exact {
                    Some(row) => Some(row),
                    None => tx
                        .query_row(
                            "SELECT fetched_at, server_info, instructions, tools
                             FROM catalog
                             WHERE upstream = ?1 AND project = ?2
                               AND TRIM(tools) NOT IN ('', '[]')
                             ORDER BY fetched_at DESC
                             LIMIT 1",
                            params![spec.old_upstream, spec.old_project],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                        )
                        .optional()?,
                };
                let Some((fetched_at, server_info, instructions, tools)) = payload else {
                    continue;
                };
                let inserted = tx.execute(
                    "INSERT OR IGNORE INTO catalog
                        (fingerprint, upstream, project, fetched_at, server_info, instructions, tools)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        spec.new_fingerprint,
                        spec.new_upstream,
                        spec.new_project,
                        fetched_at,
                        server_info,
                        instructions,
                        tools,
                    ],
                )?;
                if inserted > 0 {
                    migrated += 1;
                    invalidated.push((
                        spec.new_upstream.clone(),
                        spec.new_project.clone(),
                        spec.new_fingerprint.clone(),
                    ));
                }
            }
            tx.commit()?;
        }
        if !invalidated.is_empty() {
            let mut cache = self.catalog_cache.write();
            for key in invalidated {
                cache.remove(&key);
            }
            self.catalog_rev.fetch_add(1, Ordering::AcqRel);
        }
        Ok(migrated)
    }

    fn insert_backfilled_catalog(
        &self,
        conn: &rusqlite::Connection,
        dst_upstream: &str,
        dst_project: &str,
        dst_fingerprint: &str,
        payload: RawCatalogPayload,
    ) -> ZevanResult<bool> {
        let (fetched_at, server_info, instructions, tools) = payload;
        let inserted = conn.execute(
            "INSERT OR IGNORE INTO catalog
                (fingerprint, upstream, project, fetched_at, server_info, instructions, tools)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                dst_fingerprint,
                dst_upstream,
                dst_project,
                fetched_at,
                server_info,
                instructions,
                tools,
            ],
        )?;
        if inserted > 0 {
            let mut cache = self.catalog_cache.write();
            cache.remove(&(
                dst_upstream.to_string(),
                dst_project.to_string(),
                dst_fingerprint.to_string(),
            ));
            self.catalog_rev.fetch_add(1, Ordering::AcqRel);
            return Ok(true);
        }
        Ok(false)
    }

    /// Backfills a missing v2 catalog row from the best matching legacy project row without overwriting existing rows.
    /// Prefers an exact `(old_upstream, old_project, old_fingerprint)` match with non-empty tools,
    /// then falls back to the newest non-empty row matching any `(old_upstream, old_project)` candidate.
    pub(crate) fn backfill_catalog_from_legacy_sources(
        &self,
        dst_upstream: &str,
        dst_project: &str,
        dst_fingerprint: &str,
        sources: &[LegacyCatalogSource],
    ) -> ZevanResult<bool> {
        if sources.is_empty() || self.write_conn.is_none() {
            return Ok(false);
        }
        if self
            .get_catalog_cached(dst_upstream, dst_project, dst_fingerprint)?
            .is_some()
        {
            return Ok(false);
        }
        let Some(ref lock) = self.write_conn else {
            return Ok(false);
        };

        let conn = lock.lock();
        let mut best: Option<RawCatalogPayload> = None;
        for src in sources {
            let row: Option<RawCatalogPayload> = conn
                .query_row(
                    "SELECT fetched_at, server_info, instructions, tools
                     FROM catalog
                     WHERE upstream = ?1 AND project = ?2 AND fingerprint = ?3
                       AND TRIM(tools) NOT IN ('', '[]')
                     LIMIT 1",
                    params![src.old_upstream, src.old_project, src.old_fingerprint],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            if let Some(candidate) = row
                && best.as_ref().is_none_or(|cur| candidate.0 > cur.0)
            {
                best = Some(candidate);
            }
        }
        if best.is_none() {
            for src in sources {
                let row: Option<RawCatalogPayload> = conn
                    .query_row(
                        "SELECT fetched_at, server_info, instructions, tools
                         FROM catalog
                         WHERE upstream = ?1 AND project = ?2
                           AND TRIM(tools) NOT IN ('', '[]')
                         ORDER BY fetched_at DESC
                         LIMIT 1",
                        params![src.old_upstream, src.old_project],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                    )
                    .optional()?;
                if let Some(candidate) = row
                    && best.as_ref().is_none_or(|cur| candidate.0 > cur.0)
                {
                    best = Some(candidate);
                }
            }
        }
        let Some(payload) = best else {
            return Ok(false);
        };
        self.insert_backfilled_catalog(&conn, dst_upstream, dst_project, dst_fingerprint, payload)
    }

    /// Backfills a missing v2 catalog row by exact `(project, fingerprint)` lookup across legacy rows.
    /// Since `catalog_fingerprint` excludes upstream names, this deterministically recovers any
    /// collision-renamed service regardless of name truncation or numeric attempt suffixes.
    pub(crate) fn backfill_catalog_from_legacy_fingerprints(
        &self,
        dst_upstream: &str,
        dst_project: &str,
        dst_fingerprint: &str,
        project_fingerprints: &[(String, String)],
    ) -> ZevanResult<bool> {
        if project_fingerprints.is_empty() || self.write_conn.is_none() {
            return Ok(false);
        }
        if self
            .get_catalog_cached(dst_upstream, dst_project, dst_fingerprint)?
            .is_some()
        {
            return Ok(false);
        }
        let Some(ref lock) = self.write_conn else {
            return Ok(false);
        };

        let conn = lock.lock();
        let mut best: Option<RawCatalogPayload> = None;
        for (old_project, old_fp) in project_fingerprints {
            let row: Option<RawCatalogPayload> = conn
                .query_row(
                    "SELECT fetched_at, server_info, instructions, tools
                     FROM catalog
                     WHERE project = ?1 AND fingerprint = ?2
                       AND TRIM(tools) NOT IN ('', '[]')
                     ORDER BY fetched_at DESC
                     LIMIT 1",
                    params![old_project, old_fp],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            if let Some(candidate) = row
                && best.as_ref().is_none_or(|cur| candidate.0 > cur.0)
            {
                best = Some(candidate);
            }
        }
        let Some(payload) = best else {
            return Ok(false);
        };
        self.insert_backfilled_catalog(&conn, dst_upstream, dst_project, dst_fingerprint, payload)
    }

    /// Migrates a renamed project ID atomically in a transaction and clears rejection records for the new ID.
    pub fn rename_project(&self, old_id: &str, new_id: &str) -> ZevanResult<()> {
        if old_id == new_id {
            return Ok(());
        }
        self.flush_pending_calls_if_any();
        self.rejected_aggregator
            .clear("unregistered_project", Some(new_id));
        let Some(ref lock) = self.write_conn else {
            return Err(self.read_only_err());
        };
        let mut conn = lock.lock();
        let tx = conn.transaction()?;
        // Clear any residual catalog rows belonging to the target project ID first
        tx.execute("DELETE FROM catalog WHERE project = ?1", params![new_id])?;
        tx.execute(
            "UPDATE catalog SET project = ?2 WHERE project = ?1",
            params![old_id, new_id],
        )?;
        tx.execute(
            "UPDATE calls SET project = ?2 WHERE project = ?1",
            params![old_id, new_id],
        )?;
        tx.execute(
            "UPDATE sessions SET project = ?2 WHERE project = ?1",
            params![old_id, new_id],
        )?;
        super::rename_project_usage_daily_in_tx(&tx, old_id, new_id)?;
        super::rename_project_skill_installs_in_tx(&tx, old_id, new_id)?;
        tx.execute(
            "DELETE FROM rejected WHERE kind = 'unregistered_project' AND detail = ?1",
            params![new_id],
        )?;
        tx.commit()?;
        // Invalidate cached catalog entries affected by the project rename and bump catalog_rev
        let mut cache = self.catalog_cache.write();
        cache.retain(|(_, scope, _), _| scope != old_id && scope != new_id);
        self.catalog_rev.fetch_add(1, Ordering::AcqRel);
        Ok(())
    }
}
