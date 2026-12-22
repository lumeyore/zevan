//! Optional local skill library archiving, preview validation, and restore during configuration backups.

mod commit;

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STD};
use serde::{Deserialize, Serialize};

pub(crate) use self::commit::StagedSkillsCommit;
use self::commit::{PlannedInstallRebuild, StagedDirSwap};

use crate::{
    backup::{BackupMode, DiffBucket},
    config::SkillInstallMode,
    error::{ZevanError, ZevanResult},
    secret::generate_uuid_v4,
    skills::{
        fs_archive_git::{
            ArchiveLimits, extract_zip_bytes_safely_with_limits,
            pack_skills_to_zip_bytes_with_limits,
        },
        fs_links::{owned_link_target, same_target_slot},
        fs_util::{
            ScopedTempDir, build_version_snapshot_records, collect_skill_tree_with_limits,
            copy_skill_dir_clean_with_limit, find_skill_md_path, measure_skill_uncompressed_bytes,
            preferred_skill_payload_dir, remove_dir_all_force, resolve_skill_payload_dir,
            validate_skill_dir_name, validate_skill_id,
        },
        git_exclude::same_install_slot,
        install_health::parse_install_mode,
        presets::BUILTIN_SKILL_CLIENTS,
        registry::canonical_target_id,
    },
    store::{
        SkillBackupDbOp, SkillRecord, ZevanStore, normalize_skill_group_note, now_unix_secs,
        validate_skill_group_key,
    },
};

const MAX_SKILLS_ARCHIVE_DECODED_BYTES: usize = 48 * 1024 * 1024;

#[cfg(test)]
use crate::skills::{fs_archive_git::pack_skills_to_zip_bytes, fs_util::collect_skill_tree};

/// Metadata for a skill skipped during backup export because it exceeds the configured size threshold.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct SkippedBackupSkill {
    pub id: String,
    pub dir_name: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub size_bytes: u64,
}

/// Dynamic size and entry bounds governing skill backup archiving, extraction, and oversized skipping.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SkillsBackupLimits {
    pub max_archive_decoded_bytes: usize,
    pub archive: ArchiveLimits,
    pub skip_skill_over_mb: Option<u32>,
}

impl Default for SkillsBackupLimits {
    fn default() -> Self {
        Self {
            max_archive_decoded_bytes: MAX_SKILLS_ARCHIVE_DECODED_BYTES,
            archive: ArchiveLimits::default(),
            skip_skill_over_mb: None,
        }
    }
}

impl SkillsBackupLimits {
    /// Derives archive, single-file, and skip limits from the configured remote backup upload ceiling.
    pub(crate) fn from_remote_config(max_upload_mb: u32, skip_skill_over_mb: Option<u32>) -> Self {
        let clamped_mb = max_upload_mb.clamp(50, 512);
        let max_upload_bytes = (clamped_mb as usize) * 1024 * 1024;
        let max_archive_decoded_bytes =
            (max_upload_bytes.saturating_sub(1024 * 1024) / 4).saturating_mul(3);
        let max_uncompressed_bytes = (u64::from(clamped_mb) * 1024 * 1024)
            .saturating_mul(2)
            .clamp(100 * 1024 * 1024, 1024 * 1024 * 1024);
        let max_entries = if clamped_mb >= 256 {
            20_000
        } else if clamped_mb >= 128 {
            10_000
        } else {
            5_000
        };
        let max_single_file_bytes =
            (u64::from(clamped_mb / 2) * 1024 * 1024).clamp(16 * 1024 * 1024, 64 * 1024 * 1024);
        Self {
            max_archive_decoded_bytes,
            archive: ArchiveLimits {
                max_entries,
                max_uncompressed_bytes,
                max_single_file_bytes,
            },
            skip_skill_over_mb: skip_skill_over_mb.filter(|&v| v > 0),
        }
    }
}

/// Output of exporting the local skill library with configured limits and optional size skips.
pub(crate) struct SkillsBundleExportOutcome {
    pub bundle: SkillsBackupBundle,
    pub skipped_skills: Vec<SkippedBackupSkill>,
}

/// Exported library skill metadata record embedded in a backup bundle.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct SkillBackupRecord {
    pub id: String,
    pub dir_name: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub variant_note: Option<String>,
    #[serde(default)]
    pub description: String,
    pub source_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub source_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub source_subpath: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional = nullable))]
    pub source_commit: Option<String>,
    #[serde(default)]
    pub content_hash: String,
    #[serde(default)]
    #[cfg_attr(test, ts(type = "number"))]
    pub created_at: i64,
    #[serde(default)]
    #[cfg_attr(test, ts(type = "number"))]
    pub updated_at: i64,
    #[serde(default)]
    pub tags: Vec<String>,
}

/// Bundled central skill metadata plus zipped directory payload.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct SkillsBackupBundle {
    #[serde(default)]
    pub skills: Vec<SkillBackupRecord>,
    pub archive_base64: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub group_notes: BTreeMap<String, String>,
}

/// Packs all managed library skill folders and SQLite metadata into a `SkillsBackupBundle` with default limits.
#[cfg(test)]
pub(crate) fn export_skills_bundle(
    store: &ZevanStore,
    store_dir: &Path,
) -> ZevanResult<SkillsBackupBundle> {
    export_skills_bundle_with_limits(store, store_dir, SkillsBackupLimits::default())
        .map(|outcome| outcome.bundle)
}

/// Packs managed library skill folders under explicit archive limits, skipping skills over `skip_skill_over_mb`.
pub(crate) fn export_skills_bundle_with_limits(
    store: &ZevanStore,
    store_dir: &Path,
    limits: SkillsBackupLimits,
) -> ZevanResult<SkillsBundleExportOutcome> {
    let skills = store.list_skills()?;
    let tag_links = store.list_all_skill_tag_links()?;
    let mut tags_map: HashMap<String, Vec<String>> = HashMap::new();
    for (sid, tag) in tag_links {
        tags_map.entry(sid).or_default().push(tag.name);
    }

    let skip_threshold_bytes = limits
        .skip_skill_over_mb
        .filter(|&v| v > 0)
        .map(|mb| u64::from(mb) * 1024 * 1024);
    let mut records = Vec::with_capacity(skills.len());
    let mut pack_items = Vec::with_capacity(skills.len());
    let mut skipped_skills = Vec::new();
    for s in skills {
        let dir = resolve_skill_payload_dir(store_dir, &s.id, &s.dir_name);
        if !dir.is_dir() || find_skill_md_path(&dir).is_none() {
            return Err(ZevanError::Validation(format!(
                "cannot export skill `{}` ({}): directory or SKILL.md is missing on disk",
                s.dir_name, s.id
            )));
        }
        validate_skill_dir_name(&s.dir_name)?;
        if let Some(threshold) = skip_threshold_bytes {
            let size_bytes = measure_skill_uncompressed_bytes(&dir)?;
            if size_bytes > threshold {
                skipped_skills.push(SkippedBackupSkill {
                    id: s.id,
                    dir_name: s.dir_name,
                    size_bytes,
                });
                continue;
            }
        }
        pack_items.push((s.id.clone(), dir));
        records.push(SkillBackupRecord {
            tags: tags_map.remove(&s.id).unwrap_or_default(),
            id: s.id,
            dir_name: s.dir_name,
            display_name: s.display_name,
            variant_note: s.variant_note,
            description: s.description,
            source_type: s.source_type,
            source_ref: s.source_ref,
            source_subpath: s.source_subpath,
            source_commit: s.source_commit,
            content_hash: s.content_hash,
            created_at: s.created_at,
            updated_at: s.updated_at,
        });
    }

    let zip_bytes = pack_skills_to_zip_bytes_with_limits(&pack_items, limits.archive)?;
    validate_skills_archive_size(zip_bytes.len(), limits.max_archive_decoded_bytes)?;
    let archive_base64 = BASE64_STD.encode(zip_bytes);
    let group_notes = store.list_skill_group_notes()?;
    Ok(SkillsBundleExportOutcome {
        bundle: SkillsBackupBundle {
            skills: records,
            archive_base64,
            group_notes,
        },
        skipped_skills,
    })
}

fn decode_skills_archive(archive_base64: &str, max_decoded_bytes: usize) -> ZevanResult<Vec<u8>> {
    let encoded = archive_base64.trim();
    validate_skills_archive_size(
        encoded.len().div_ceil(4).saturating_mul(3),
        max_decoded_bytes,
    )?;
    let bytes = BASE64_STD.decode(encoded).map_err(|e| {
        ZevanError::Validation(format!("invalid skills archive base64 payload: {e}"))
    })?;
    validate_skills_archive_size(bytes.len(), max_decoded_bytes)?;
    Ok(bytes)
}

fn validate_skills_archive_size(size: usize, max_decoded_bytes: usize) -> ZevanResult<()> {
    if size > max_decoded_bytes {
        let limit_mib = max_decoded_bytes as f64 / (1024.0 * 1024.0);
        return Err(ZevanError::Validation(format!(
            "skills backup archive exceeds maximum decoded size limit ({limit_mib:.1} MiB)"
        )));
    }
    Ok(())
}

struct StagedSkillBackupEntry<'a> {
    record: &'a SkillBackupRecord,
    staged_dir: PathBuf,
}

/// Decoded, extracted, and validated skills backup staged in a temporary directory prior to commit.
pub(crate) struct PreparedSkillsImport<'a> {
    mode: BackupMode,
    max_single_file_bytes: u64,
    _staging: ScopedTempDir,
    entries: Vec<StagedSkillBackupEntry<'a>>,
    group_notes: BTreeMap<String, String>,
}

/// Decodes, extracts, and validates all skill entries using default limits before any disk or config mutation occurs.
#[cfg(test)]
pub(crate) fn prepare_skills_import<'a>(
    bundle_opt: Option<&'a SkillsBackupBundle>,
    mode: BackupMode,
) -> ZevanResult<Option<PreparedSkillsImport<'a>>> {
    prepare_skills_import_with_limits(bundle_opt, mode, SkillsBackupLimits::default())
}

/// Decodes, extracts, and validates all skill entries under explicit limits before any disk or config mutation occurs.
pub(crate) fn prepare_skills_import_with_limits<'a>(
    bundle_opt: Option<&'a SkillsBackupBundle>,
    mode: BackupMode,
    limits: SkillsBackupLimits,
) -> ZevanResult<Option<PreparedSkillsImport<'a>>> {
    let Some(bundle) = bundle_opt else {
        return Ok(None);
    };
    let zip_bytes =
        decode_skills_archive(&bundle.archive_base64, limits.max_archive_decoded_bytes)?;
    let staging = ScopedTempDir::new("zevan-skills-restore")?;
    extract_zip_bytes_safely_with_limits(&zip_bytes, staging.path(), limits.archive)?;

    let mut seen_ids = HashSet::new();
    let mut entries = Vec::with_capacity(bundle.skills.len());
    for rec in &bundle.skills {
        validate_skill_id(&rec.id)?;
        if rec.id != rec.id.trim() {
            return Err(ZevanError::Validation(format!(
                "invalid whitespace in backup skill ID `{}`",
                rec.id
            )));
        }
        validate_skill_dir_name(&rec.dir_name)?;
        if !seen_ids.insert(rec.id.to_ascii_lowercase()) {
            return Err(ZevanError::Validation(format!(
                "duplicate skill id `{}` in backup bundle",
                rec.id
            )));
        }
        let staged_dir = resolve_skill_payload_dir(staging.path(), &rec.id, &rec.dir_name);
        if find_skill_md_path(&staged_dir).is_none() {
            return Err(ZevanError::Validation(format!(
                "backup archive is missing SKILL.md for skill `{}`",
                rec.id
            )));
        }
        // Validate skill tree containment and file size bounds before touching target storage
        let _ = collect_skill_tree_with_limits(
            &staged_dir,
            limits.archive.max_entries,
            limits.archive.max_uncompressed_bytes,
            limits.archive.max_single_file_bytes,
        )?;
        entries.push(StagedSkillBackupEntry {
            record: rec,
            staged_dir,
        });
    }

    let mut group_notes = BTreeMap::new();
    for (raw_key, raw_note) in &bundle.group_notes {
        let key = validate_skill_group_key(raw_key)?;
        if let Some(note) = normalize_skill_group_note(Some(raw_note))? {
            group_notes.insert(key, note);
        }
    }

    Ok(Some(PreparedSkillsImport {
        mode,
        max_single_file_bytes: limits.archive.max_single_file_bytes,
        _staging: staging,
        entries,
        group_notes,
    }))
}

/// Validates and summarizes diffs for importing a `SkillsBackupBundle` with default limits.
#[cfg(test)]
pub(crate) fn preview_skills_backup(
    store: &ZevanStore,
    store_dir: &Path,
    bundle_opt: Option<&SkillsBackupBundle>,
    mode: BackupMode,
) -> ZevanResult<(DiffBucket, Vec<String>)> {
    preview_skills_backup_with_limits(
        store,
        store_dir,
        bundle_opt,
        mode,
        SkillsBackupLimits::default(),
    )
}

/// Validates and summarizes diffs for importing a `SkillsBackupBundle` under explicit limits.
pub(crate) fn preview_skills_backup_with_limits(
    store: &ZevanStore,
    store_dir: &Path,
    bundle_opt: Option<&SkillsBackupBundle>,
    mode: BackupMode,
    limits: SkillsBackupLimits,
) -> ZevanResult<(DiffBucket, Vec<String>)> {
    let Some(prepared) = prepare_skills_import_with_limits(bundle_opt, mode, limits)? else {
        return Ok((DiffBucket::default(), Vec::new()));
    };

    let mut bucket = DiffBucket::default();
    let mut warnings = Vec::new();
    let existing = prepared.validate_library_slots(store, store_dir)?;
    for entry in &prepared.entries {
        let rec = entry.record;
        let label = format!("{} ({})", rec.dir_name, rec.id);
        if existing.contains_key(&rec.id) {
            match mode {
                BackupMode::Merge => bucket.skipped.push(label),
                BackupMode::Overwrite => bucket.overwritten.push(label),
            }
        } else {
            bucket.added.push(label);
        }
    }

    if mode == BackupMode::Overwrite && !bucket.overwritten.is_empty() {
        warnings.push(
            "Overwrite mode replaces local skill files for matching skill IDs in the central library"
                .into(),
        );
    }

    Ok((bucket, warnings))
}

impl PreparedSkillsImport<'_> {
    /// Validates backup IDs against existing database IDs and occupied filesystem slots.
    fn validate_library_slots(
        &self,
        store: &ZevanStore,
        store_dir: &Path,
    ) -> ZevanResult<HashMap<String, SkillRecord>> {
        let existing: HashMap<_, _> = store
            .list_skills()?
            .into_iter()
            .map(|skill| (skill.id.clone(), skill))
            .collect();
        let mut by_slot = HashMap::new();
        for id in existing.keys() {
            by_slot
                .entry(id.to_ascii_lowercase())
                .and_modify(|owner| *owner = "")
                .or_insert(id.as_str());
        }
        for entry in &self.entries {
            let id = &entry.record.id;
            if by_slot
                .get(&id.to_ascii_lowercase())
                .is_some_and(|owner| *owner != id)
            {
                return Err(ZevanError::Conflict(format!(
                    "backup skill ID `{id}` conflicts with an existing library ID"
                )));
            }
            if !existing.contains_key(id) {
                match fs::symlink_metadata(store_dir.join(id)) {
                    Ok(_) => {
                        return Err(ZevanError::Conflict(format!(
                            "backup skill ID `{id}` conflicts with an occupied library slot"
                        )));
                    }
                    Err(err) if err.kind() == ErrorKind::NotFound => {}
                    Err(err) => return Err(err.into()),
                }
            }
        }
        Ok(existing)
    }

    /// Stages all disk copies and snapshot payloads without altering existing library folders or SQLite rows.
    pub(crate) fn prepare_commit(
        self,
        store: &ZevanStore,
        store_dir: &Path,
    ) -> ZevanResult<StagedSkillsCommit> {
        let mut bucket = DiffBucket::default();
        let overwrite_group_notes = self.mode == BackupMode::Overwrite;
        if self.entries.is_empty() {
            if !self.group_notes.is_empty() {
                store.ensure_writable()?;
            }
            return Ok(StagedSkillsCommit {
                store_dir: store_dir.to_path_buf(),
                created_store_dir: false,
                stage_root: None,
                rollback_root: None,
                swaps: Vec::new(),
                db_ops: Vec::new(),
                install_rebuilds: Vec::new(),
                group_notes: self.group_notes,
                overwrite_group_notes,
                bucket,
            });
        }
        store.ensure_writable()?;

        let existing_map = self.validate_library_slots(store, store_dir)?;

        let store_existed = store_dir.exists();
        if !store_existed {
            fs::create_dir_all(store_dir)?;
        }
        let stage_root = store_dir.join(format!(".backup-stage-{}", generate_uuid_v4()));
        let rollback_root = store_dir.join(format!(".backup-rollback-{}", generate_uuid_v4()));
        fs::create_dir_all(&stage_root)?;

        let mut swaps = Vec::new();
        let mut db_ops = Vec::new();
        let mut install_rebuilds = Vec::new();
        let now = now_unix_secs();

        let stage_res: ZevanResult<()> = (|| {
            for entry in &self.entries {
                let rec = entry.record;
                let label = format!("{} ({})", rec.dir_name, rec.id);
                let display = if rec.display_name.trim().is_empty() {
                    rec.dir_name.clone()
                } else {
                    rec.display_name.clone()
                };

                if let Some(existing) = existing_map.get(&rec.id) {
                    if self.mode == BackupMode::Merge {
                        bucket.skipped.push(label);
                        continue;
                    }
                    let live_payload =
                        resolve_skill_payload_dir(store_dir, &rec.id, &existing.dir_name);
                    let pre_restore_snapshot = if live_payload.is_dir() {
                        let pre_tree = collect_skill_tree_with_limits(
                            &live_payload,
                            usize::MAX,
                            u64::MAX,
                            self.max_single_file_bytes,
                        )?;
                        Some(build_version_snapshot_records(
                            store_dir,
                            &rec.id,
                            0,
                            "pre_restore",
                            Some("Backup before archive restore overwrite"),
                            now,
                            &pre_tree,
                        )?)
                    } else {
                        None
                    };

                    let staged_container = stage_root.join(&rec.id);
                    let staged_payload =
                        preferred_skill_payload_dir(&stage_root, &rec.id, &rec.dir_name);
                    let new_tree = copy_skill_dir_clean_with_limit(
                        &entry.staged_dir,
                        &staged_payload,
                        self.max_single_file_bytes,
                    )?;
                    let new_payload =
                        preferred_skill_payload_dir(store_dir, &rec.id, &rec.dir_name);
                    if existing.dir_name != rec.dir_name
                        || !same_target_slot(&live_payload, &new_payload)
                    {
                        let mut rebuilds: Vec<PlannedInstallRebuild> = Vec::new();
                        for inst in store.list_skill_installs_for_skill(&rec.id)? {
                            if parse_install_mode(&inst.mode) != SkillInstallMode::Link {
                                continue;
                            }
                            let lookup_id = if inst.target_client_id.trim().is_empty() {
                                inst.target_id.as_str()
                            } else {
                                inst.target_client_id.as_str()
                            };
                            let canonical = canonical_target_id(lookup_id);
                            let junction_compatible = BUILTIN_SKILL_CLIENTS
                                .iter()
                                .find(|c| c.id == canonical)
                                .map(|c| c.junction_compatible)
                                .unwrap_or(true);
                            let target = Path::new(&inst.target_path);
                            let old_link_target = owned_link_target(target, &live_payload)
                                .ok_or_else(|| commit::changed_install_target(target))?;
                            if let Some(plan) = rebuilds.iter_mut().find(|plan| {
                                same_install_slot(
                                    Path::new(&plan.previous_record.target_path),
                                    target,
                                )
                            }) {
                                plan.junction_compatible &= junction_compatible;
                                plan.aliases.push(inst);
                                continue;
                            }
                            rebuilds.push(PlannedInstallRebuild {
                                previous_record: inst,
                                aliases: Vec::new(),
                                old_link_target,
                                new_lib_dir: new_payload.clone(),
                                new_content_hash: new_tree.content_hash.clone(),
                                junction_compatible,
                            });
                        }
                        install_rebuilds.extend(rebuilds);
                    }
                    let (new_version, new_files) = build_version_snapshot_records(
                        store_dir,
                        &rec.id,
                        0,
                        "import",
                        Some("Backup import overwrite"),
                        now,
                        &new_tree,
                    )?;

                    db_ops.push(SkillBackupDbOp::Overwrite {
                        id: rec.id.clone(),
                        dir_name: rec.dir_name.clone(),
                        display_name: display,
                        variant_note: rec.variant_note.clone(),
                        description: rec.description.clone(),
                        source_type: rec.source_type.clone(),
                        source_ref: rec.source_ref.clone(),
                        source_subpath: rec.source_subpath.clone(),
                        source_commit: rec.source_commit.clone(),
                        content_hash: new_tree.content_hash.clone(),
                        updated_at: now,
                        tags: rec.tags.clone(),
                        pre_restore_snapshot,
                        new_version,
                        new_files,
                    });
                    swaps.push(StagedDirSwap {
                        container_dir: store_dir.join(&rec.id),
                        staged_container,
                        backup_container: rollback_root.join(&rec.id),
                        replace_existing: true,
                    });
                    bucket.overwritten.push(label);
                } else {
                    let staged_container = stage_root.join(&rec.id);
                    let staged_payload =
                        preferred_skill_payload_dir(&stage_root, &rec.id, &rec.dir_name);
                    let new_tree = copy_skill_dir_clean_with_limit(
                        &entry.staged_dir,
                        &staged_payload,
                        self.max_single_file_bytes,
                    )?;
                    let new_rec = SkillRecord {
                        id: rec.id.clone(),
                        dir_name: rec.dir_name.clone(),
                        display_name: display,
                        variant_note: rec.variant_note.clone(),
                        description: rec.description.clone(),
                        source_type: rec.source_type.clone(),
                        source_ref: rec.source_ref.clone(),
                        source_subpath: rec.source_subpath.clone(),
                        source_commit: rec.source_commit.clone(),
                        has_upstream_update: false,
                        content_hash: new_tree.content_hash.clone(),
                        created_at: if rec.created_at > 0 {
                            rec.created_at
                        } else {
                            now
                        },
                        updated_at: now,
                    };
                    let (ver, ver_files) = build_version_snapshot_records(
                        store_dir,
                        &new_rec.id,
                        1,
                        "import",
                        Some("Restored from backup"),
                        now,
                        &new_tree,
                    )?;
                    db_ops.push(SkillBackupDbOp::Insert {
                        skill: new_rec,
                        tags: rec.tags.clone(),
                        version: ver,
                        files: ver_files,
                    });
                    swaps.push(StagedDirSwap {
                        container_dir: store_dir.join(&rec.id),
                        staged_container,
                        backup_container: rollback_root.join(&rec.id),
                        replace_existing: false,
                    });
                    bucket.added.push(label);
                }
            }
            Ok(())
        })();

        if let Err(err) = stage_res {
            let _ = remove_dir_all_force(&stage_root);
            if !store_existed {
                let _ = fs::remove_dir(store_dir);
            }
            return Err(err);
        }

        if db_ops.is_empty() {
            let _ = remove_dir_all_force(&stage_root);
            if !store_existed {
                let _ = fs::remove_dir(store_dir);
            }
            return Ok(StagedSkillsCommit {
                store_dir: store_dir.to_path_buf(),
                created_store_dir: false,
                stage_root: None,
                rollback_root: None,
                swaps: Vec::new(),
                db_ops: Vec::new(),
                install_rebuilds: Vec::new(),
                group_notes: self.group_notes,
                overwrite_group_notes,
                bucket,
            });
        }

        Ok(StagedSkillsCommit {
            store_dir: store_dir.to_path_buf(),
            created_store_dir: !store_existed,
            stage_root: Some(stage_root),
            rollback_root: Some(rollback_root),
            swaps,
            db_ops,
            install_rebuilds,
            group_notes: self.group_notes,
            overwrite_group_notes,
            bucket,
        })
    }

    /// Commits previously validated staged skill folders and metadata atomically into the central library.
    #[cfg(test)]
    pub(crate) fn commit(self, store: &ZevanStore, store_dir: &Path) -> ZevanResult<DiffBucket> {
        self.prepare_commit(store, store_dir)?.commit(store)
    }
}

/// Extracts bundled skill directories and restores metadata/tags into the central skill library.
#[cfg(test)]
pub(crate) fn import_skills_bundle(
    store: &ZevanStore,
    store_dir: &Path,
    bundle_opt: Option<&SkillsBackupBundle>,
    mode: BackupMode,
) -> ZevanResult<DiffBucket> {
    let Some(prepared) = prepare_skills_import(bundle_opt, mode)? else {
        return Ok(DiffBucket::default());
    };
    prepared.commit(store, store_dir)
}

#[cfg(test)]
mod tests;
