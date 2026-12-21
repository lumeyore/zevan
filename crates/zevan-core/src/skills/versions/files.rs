//! File editing and rollback for the library workbench.

use std::{
    fs,
    io::{ErrorKind, Read, Write},
    path::{Component, Path, PathBuf},
};

use crate::{
    config::ConfigSnapshot,
    error::{ZevanError, ZevanResult},
    secret::{generate_uuid_v4, sha256_hex},
    skills::{
        adopt::find_owning_scan_root,
        catalog::invalidate_external_skill_stat_cache,
        frontmatter::extract_frontmatter_from_files,
        fs_links::{is_link_entry, remove_managed_target},
        fs_util::{
            MAX_TEXT_SNAPSHOT_BYTES, build_version_snapshot_records, collect_skill_tree,
            find_skill_md_path, format_posix_path, hash_skill_file_bytes, is_binary_bytes,
            is_binary_prefix_bytes, resolve_contained_leaf_for_delete, resolve_contained_path,
            resolve_skill_payload_dir, should_ignore_rel_path, validate_safe_managed_dir,
            validate_skill_dir_name,
        },
        scanner::build_scan_roots,
    },
    store::{SkillContentUpdate, SkillRecord, SkillVersionRecord, ZevanStore, now_unix_secs},
};

use super::record_skill_disk_stat_cache;

/// File content response for the library workbench editor.
#[derive(Debug, Clone)]
pub(crate) struct WorkbenchFileContent {
    pub rel_path: String,
    pub is_binary: bool,
    pub is_too_large: bool,
    pub size_bytes: u64,
    pub content_hash: String,
    pub text: Option<String>,
}

const BINARY_SNIFF_PREFIX_BYTES: usize = 8192;

/// Reads a single file for workbench preview without loading oversized files into memory.
pub(crate) fn read_workbench_file_bounded(
    rel_path: String,
    full_path: &Path,
) -> ZevanResult<WorkbenchFileContent> {
    let file = fs::File::open(full_path)?;
    let size_bytes = file.metadata()?.len();
    if size_bytes > MAX_TEXT_SNAPSHOT_BYTES as u64 {
        let mut prefix = Vec::with_capacity(BINARY_SNIFF_PREFIX_BYTES);
        file.take(BINARY_SNIFF_PREFIX_BYTES as u64)
            .read_to_end(&mut prefix)?;
        let is_binary = is_binary_prefix_bytes(&prefix);
        return Ok(WorkbenchFileContent {
            rel_path,
            is_binary,
            is_too_large: true,
            size_bytes,
            content_hash: String::new(),
            text: None,
        });
    }
    let mut bytes = Vec::with_capacity(size_bytes as usize);
    file.take((MAX_TEXT_SNAPSHOT_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_TEXT_SNAPSHOT_BYTES {
        let prefix_len = bytes.len().min(BINARY_SNIFF_PREFIX_BYTES);
        let is_binary = is_binary_prefix_bytes(&bytes[..prefix_len]);
        return Ok(WorkbenchFileContent {
            rel_path,
            is_binary,
            is_too_large: true,
            size_bytes: bytes.len() as u64,
            content_hash: String::new(),
            text: None,
        });
    }
    Ok(describe_file(rel_path, bytes))
}

/// Reads a single file from a managed skill directory with strict containment validation.
pub(crate) fn read_library_skill_file(
    store: &ZevanStore,
    store_dir: &Path,
    skill_id: &str,
    raw_rel_path: &str,
) -> ZevanResult<WorkbenchFileContent> {
    let skill = store
        .get_skill(skill_id)?
        .ok_or_else(|| ZevanError::NotFound(format!("skill `{skill_id}` not found")))?;
    let library_dir = resolve_skill_payload_dir(store_dir, &skill.id, &skill.dir_name);
    let (norm_rel, full_path) = resolve_contained_path(&library_dir, raw_rel_path)?;
    if !full_path.is_file() {
        return Err(ZevanError::NotFound(format!(
            "skill file `{norm_rel}` not found"
        )));
    }
    read_workbench_file_bounded(norm_rel, &full_path)
}

/// Describes the committed editor bytes without reading the disk again.
fn describe_file(rel_path: String, bytes: Vec<u8>) -> WorkbenchFileContent {
    let size_bytes = bytes.len() as u64;
    let is_binary = is_binary_bytes(&bytes);
    let is_too_large = bytes.len() > MAX_TEXT_SNAPSHOT_BYTES;
    let content_hash = hash_skill_file_bytes(&bytes, is_binary);
    let text = if is_binary || is_too_large {
        None
    } else {
        std::str::from_utf8(&bytes).ok().map(str::to_string)
    };

    WorkbenchFileContent {
        rel_path,
        is_binary,
        is_too_large,
        size_bytes,
        content_hash,
        text,
    }
}

fn snapshot_tree_and_update_skill(
    store: &ZevanStore,
    store_dir: &Path,
    skill: &SkillRecord,
    library_dir: &Path,
    trigger: &str,
    note: String,
) -> ZevanResult<SkillVersionRecord> {
    let skill_id = &skill.id;
    let tree = collect_skill_tree(library_dir)?;
    let fm = extract_frontmatter_from_files(&tree.files);
    let display_name = match fm.name.filter(|s| !s.trim().is_empty()) {
        Some(name) if name == skill.dir_name && !skill.display_name.is_empty() => {
            skill.display_name.clone()
        }
        Some(name) => name,
        None => {
            if skill.display_name.is_empty() {
                skill.dir_name.clone()
            } else {
                skill.display_name.clone()
            }
        }
    };
    let description = fm.description.unwrap_or_default();
    let now = now_unix_secs();
    let (mut ver, ver_files) =
        build_version_snapshot_records(store_dir, skill_id, 0, trigger, Some(&note), now, &tree)?;

    store.update_skill_content_and_add_next_version(
        &SkillContentUpdate {
            id: skill_id,
            display_name: &display_name,
            description: &description,
            content_hash: &tree.content_hash,
            updated_at: now,
        },
        &mut ver,
        &ver_files,
    )?;
    Ok(ver)
}

/// Runtime context required to validate and update an external skill file on disk.
pub(crate) struct ExternalSkillWriteCtx<'a> {
    pub store: &'a ZevanStore,
    pub snapshot: &'a ConfigSnapshot,
    pub store_dir: &'a Path,
    pub home_dir: &'a Path,
    pub data_root: &'a Path,
}

fn rel_enters_dot_git(canon_root: &Path, canon_target: &Path) -> bool {
    let Ok(rel) = canon_target.strip_prefix(canon_root) else {
        return true;
    };
    rel.components()
        .any(|c| c.as_os_str().to_string_lossy().eq_ignore_ascii_case(".git"))
}

fn validate_editable_target_path(
    root: &Path,
    raw_rel_path: &str,
) -> ZevanResult<(String, PathBuf)> {
    let (norm_rel, full_path) = resolve_contained_path(root, raw_rel_path)?;
    if should_ignore_rel_path(&norm_rel)
        || norm_rel
            .split('/')
            .any(|seg| seg.eq_ignore_ascii_case(".git"))
    {
        return Err(ZevanError::Validation(format!(
            "file path `{norm_rel}` is inside an ignored or protected location"
        )));
    }
    Ok((norm_rel, full_path))
}

fn validate_editable_text_size(content: &str) -> ZevanResult<()> {
    if content.len() > MAX_TEXT_SNAPSHOT_BYTES {
        return Err(ZevanError::Validation(
            "editable skill file exceeds 1 MiB size limit".into(),
        ));
    }
    Ok(())
}

fn validate_external_skill_dir(
    ctx: &ExternalSkillWriteCtx<'_>,
    raw_dir: &str,
) -> ZevanResult<(PathBuf, PathBuf)> {
    let trimmed = raw_dir.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(ZevanError::Validation(
            "skill directory path cannot be empty".into(),
        ));
    }
    let dir = PathBuf::from(trimmed);
    if dir.components().any(|c| {
        matches!(c, Component::ParentDir)
            || c.as_os_str().to_string_lossy().eq_ignore_ascii_case(".git")
    }) {
        return Err(ZevanError::Validation(format!(
            "invalid external skill directory `{}`",
            format_posix_path(&dir)
        )));
    }
    let dir_name = dir
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| ZevanError::Validation("invalid skill folder name".into()))?;
    let valid_name = validate_skill_dir_name(dir_name)?;
    if valid_name.starts_with('.') {
        return Err(ZevanError::Validation(format!(
            "hidden skill directory `{valid_name}` cannot be modified"
        )));
    }
    validate_safe_managed_dir(&dir, Some(ctx.home_dir), Some(ctx.data_root))?;

    let roots = build_scan_roots(ctx.store, ctx.snapshot, ctx.home_dir)?;
    find_owning_scan_root(&roots, &dir)?;

    if let Err(err) = fs::symlink_metadata(&dir) {
        if err.kind() == ErrorKind::NotFound {
            return Err(ZevanError::NotFound(format!(
                "skill directory not found: {}",
                format_posix_path(&dir)
            )));
        }
        return Err(err.into());
    }
    let canon_dir = fs::canonicalize(&dir).map_err(|err| {
        if err.kind() == ErrorKind::NotFound {
            ZevanError::NotFound(format!(
                "skill directory not found: {}",
                format_posix_path(&dir)
            ))
        } else {
            ZevanError::Io(err)
        }
    })?;
    if !canon_dir.is_dir() {
        return Err(ZevanError::Validation(format!(
            "skill path `{}` is not a directory",
            format_posix_path(&dir)
        )));
    }
    validate_safe_managed_dir(&canon_dir, Some(ctx.home_dir), Some(ctx.data_root))?;
    if let Ok(canon_store) = fs::canonicalize(ctx.store_dir)
        && canon_dir.starts_with(&canon_store)
    {
        return Err(ZevanError::Validation(
            "central library skill must be edited via library endpoints".into(),
        ));
    }
    if find_skill_md_path(&canon_dir).is_none() {
        return Err(ZevanError::Validation(format!(
            "directory `{}` is not a valid skill directory",
            format_posix_path(&dir)
        )));
    }
    Ok((dir, canon_dir))
}

fn atomic_write_text_file(
    canon_root: &Path,
    target: &Path,
    content: &str,
    original_meta: Option<&fs::Metadata>,
) -> ZevanResult<()> {
    let parent = target
        .parent()
        .ok_or_else(|| ZevanError::Validation("invalid skill file parent directory".into()))?;
    fs::create_dir_all(parent)?;
    let canon_parent = fs::canonicalize(parent)?;
    if !canon_parent.starts_with(canon_root) || rel_enters_dot_git(canon_root, &canon_parent) {
        return Err(ZevanError::Validation(
            "resolved parent directory escapes skill directory".into(),
        ));
    }
    let file_name = target
        .file_name()
        .ok_or_else(|| ZevanError::Validation("missing skill file name".into()))?;
    let safe_target = canon_parent.join(file_name);
    if original_meta.is_some() {
        if is_link_entry(&safe_target) {
            return Err(ZevanError::Validation(
                "symlink target cannot be overwritten".into(),
            ));
        }
        fs::OpenOptions::new().write(true).open(&safe_target)?;
    }

    let tmp = canon_parent.join(format!(".tmp-{}", generate_uuid_v4()));
    let write_res = (|| -> ZevanResult<()> {
        {
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp)?;
            file.write_all(content.as_bytes())?;
            file.flush()?;
        }
        if let Some(meta) = original_meta {
            fs::set_permissions(&tmp, meta.permissions())?;
        }
        fs::rename(&tmp, &safe_target)?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }

    let canon_written = fs::canonicalize(&safe_target)?;
    if !canon_written.starts_with(canon_root) || rel_enters_dot_git(canon_root, &canon_written) {
        return Err(ZevanError::Validation(
            "resolved file escapes skill directory".into(),
        ));
    }
    Ok(())
}

/// Atomically writes or creates a UTF-8 text file inside a valid external skill directory.
pub(crate) fn write_external_skill_file(
    ctx: ExternalSkillWriteCtx<'_>,
    raw_dir: &str,
    raw_rel_path: &str,
    content: &str,
) -> ZevanResult<WorkbenchFileContent> {
    ctx.snapshot.ensure_writable()?;
    ctx.store.ensure_writable()?;

    let (dir, canon_dir) = validate_external_skill_dir(&ctx, raw_dir)?;
    let (norm_rel, full_path) = validate_editable_target_path(&canon_dir, raw_rel_path)?;
    validate_editable_text_size(content)?;
    if is_binary_bytes(content.as_bytes()) {
        return Err(ZevanError::Validation(
            "editable skill file must be valid UTF-8 text".into(),
        ));
    }

    let (write_target, original_meta) = match fs::symlink_metadata(&full_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || is_link_entry(&full_path) {
                return Err(ZevanError::Validation(format!(
                    "symlink target `{norm_rel}` cannot be overwritten"
                )));
            }
            if !meta.is_file() {
                return Err(ZevanError::Validation(format!(
                    "skill entry `{norm_rel}` is not a regular file"
                )));
            }
            let canon_file = fs::canonicalize(&full_path)?;
            if !canon_file.starts_with(&canon_dir) || rel_enters_dot_git(&canon_dir, &canon_file) {
                return Err(ZevanError::Validation(format!(
                    "resolved path escapes skill directory `{norm_rel}`"
                )));
            }
            let existing = fs::read(&canon_file)?;
            if is_binary_bytes(&existing) || existing.len() > MAX_TEXT_SNAPSHOT_BYTES {
                return Err(ZevanError::Validation(format!(
                    "binary or oversized file `{norm_rel}` is read-only"
                )));
            }
            (canon_file, Some(meta))
        }
        Err(err) if err.kind() == ErrorKind::NotFound => (full_path, None),
        Err(err) => return Err(err.into()),
    };

    atomic_write_text_file(&canon_dir, &write_target, content, original_meta.as_ref())?;
    invalidate_external_skill_stat_cache(&canon_dir);
    if dir != canon_dir {
        invalidate_external_skill_stat_cache(&dir);
    }

    Ok(describe_file(norm_rel, content.as_bytes().to_vec()))
}

/// Writes or creates a text file inside a managed skill directory and records a new `edit` snapshot.
pub(crate) fn save_library_skill_file(
    store: &ZevanStore,
    store_dir: &Path,
    skill_id: &str,
    raw_rel_path: &str,
    content: &str,
    create_only: bool,
    expected_edit_hash: Option<&str>,
) -> ZevanResult<(WorkbenchFileContent, SkillVersionRecord)> {
    store.ensure_writable()?;
    let skill = store
        .get_skill(skill_id)?
        .ok_or_else(|| ZevanError::NotFound(format!("skill `{skill_id}` not found")))?;
    let library_dir = resolve_skill_payload_dir(store_dir, &skill.id, &skill.dir_name);
    if !library_dir.is_dir() {
        return Err(ZevanError::NotFound(format!(
            "skill directory for `{skill_id}` missing on disk"
        )));
    }

    let (norm_rel, full_path) = validate_editable_target_path(&library_dir, raw_rel_path)?;
    if create_only && full_path.exists() {
        return Err(ZevanError::Conflict(format!(
            "file `{norm_rel}` already exists in skill"
        )));
    }
    if full_path.is_file() {
        let existing = match fs::read(&full_path) {
            Err(err) if err.kind() == ErrorKind::NotFound && expected_edit_hash.is_some() => {
                return Err(edit_conflict(&norm_rel));
            }
            result => result?,
        };
        if expected_edit_hash.is_some_and(|expected| expected != sha256_hex(&existing)) {
            return Err(edit_conflict(&norm_rel));
        }
        if is_binary_bytes(&existing) || existing.len() > MAX_TEXT_SNAPSHOT_BYTES {
            return Err(ZevanError::Validation(format!(
                "binary or oversized file `{norm_rel}` is read-only"
            )));
        }
    } else if expected_edit_hash.is_some() {
        return Err(edit_conflict(&norm_rel));
    }
    validate_editable_text_size(content)?;

    let file = describe_file(norm_rel.clone(), content.as_bytes().to_vec());
    let action = if create_only { "Created" } else { "Edited" };
    let full_path = if full_path.exists() {
        fs::canonicalize(full_path)?
    } else {
        full_path
    };
    let version = change_library_entry(&library_dir, &full_path, Some(content), || {
        snapshot_tree_and_update_skill(
            store,
            store_dir,
            &skill,
            &library_dir,
            "edit",
            format!("{action} {norm_rel}"),
        )
    })?;
    record_skill_disk_stat_cache(&library_dir, skill_id, &version.content_hash);
    Ok((file, version))
}

/// Reports that the exact file bytes no longer match the edit precondition.
fn edit_conflict(rel_path: &str) -> ZevanError {
    ZevanError::Conflict(format!("file `{rel_path}` changed or was deleted"))
}

/// Deletes a non-root `SKILL.md` file inside a managed skill directory and records an `edit` snapshot.
pub(crate) fn delete_library_skill_file(
    store: &ZevanStore,
    store_dir: &Path,
    skill_id: &str,
    raw_rel_path: &str,
) -> ZevanResult<SkillVersionRecord> {
    store.ensure_writable()?;
    let skill = store
        .get_skill(skill_id)?
        .ok_or_else(|| ZevanError::NotFound(format!("skill `{skill_id}` not found")))?;
    let library_dir = resolve_skill_payload_dir(store_dir, &skill.id, &skill.dir_name);
    let (norm_rel, full_path) = resolve_contained_leaf_for_delete(&library_dir, raw_rel_path)?;
    if norm_rel.eq_ignore_ascii_case("SKILL.md") {
        return Err(ZevanError::Validation(
            "root SKILL.md cannot be deleted".into(),
        ));
    }
    if let Err(err) = fs::symlink_metadata(&full_path) {
        if err.kind() == std::io::ErrorKind::NotFound {
            return Err(ZevanError::NotFound(format!(
                "skill file `{norm_rel}` not found"
            )));
        }
        return Err(err.into());
    }
    let version = change_library_entry(&library_dir, &full_path, None, || {
        snapshot_tree_and_update_skill(
            store,
            store_dir,
            &skill,
            &library_dir,
            "edit",
            format!("Deleted {norm_rel}"),
        )
    })?;
    record_skill_disk_stat_cache(&library_dir, skill_id, &version.content_hash);
    Ok(version)
}

/// Stages a replacement and retains the previous entry until the snapshot commits.
fn change_library_entry<T>(
    library_dir: &Path,
    target: &Path,
    content: Option<&str>,
    commit: impl FnOnce() -> ZevanResult<T>,
) -> ZevanResult<T> {
    let original = match fs::symlink_metadata(target) {
        Ok(meta) => Some(meta),
        Err(err) if err.kind() == ErrorKind::NotFound => None,
        Err(err) => return Err(err.into()),
    };
    let parent = fs::canonicalize(library_dir)?;
    let stage = parent.with_file_name(format!(".edit_{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir(&stage)?;
    let backup = stage.join("previous");
    let staged = stage.join("replacement");
    let mut keep_stage = false;
    let result = (|| {
        let mut slot = target;
        if let Some(content) = content {
            if let Some(meta) = &original {
                if !meta.is_file() {
                    return Err(ZevanError::Validation(
                        "skill file is not a regular file".into(),
                    ));
                }
                fs::OpenOptions::new().write(true).open(target)?;
            }
            while let Some(parent) = slot.parent().filter(|p| !p.is_dir()) {
                slot = parent;
            }
            let suffix = target
                .strip_prefix(slot)
                .map_err(|e| ZevanError::Internal(e.to_string()))?;
            let replacement_file = if suffix.as_os_str().is_empty() {
                staged.clone()
            } else {
                let file = staged.join(suffix);
                if let Some(parent) = file.parent() {
                    fs::create_dir_all(parent)?;
                }
                file
            };
            fs::write(&replacement_file, content)?;
            if let Some(meta) = &original {
                fs::set_permissions(&replacement_file, meta.permissions())?;
            }
        }
        if original.is_some() {
            fs::rename(slot, &backup)?;
        }
        let mut installed = false;
        let result = (|| {
            if content.is_some() {
                fs::rename(&staged, slot)?;
                installed = true;
            }
            commit()
        })();
        if let Err(err) = result {
            let rollback = (|| {
                if installed {
                    fs::rename(slot, &staged)?;
                }
                if original.is_some() {
                    fs::rename(&backup, slot)?;
                }
                Ok::<_, std::io::Error>(())
            })();
            if let Err(rollback_err) = rollback {
                keep_stage = true;
                return Err(ZevanError::Internal(format!(
                    "{err}; could not roll back skill file change at {}: {rollback_err}; recovery files at {}",
                    slot.display(),
                    stage.display(),
                )));
            }
            return Err(err);
        }
        result
    })();
    if !keep_stage && let Err(err) = remove_managed_target(&stage) {
        tracing::warn!(path = %stage.display(), %err, "could not clean skill file staging directory");
    }
    result
}

#[cfg(test)]
mod tests {
    use indexmap::IndexMap;

    use super::*;
    use crate::{
        config::{AppConfig, ProjectManifest, VersionedDoc},
        skills::{
            catalog::{SummaryScanTier, collect_external_skill_summary_tiered},
            workbench::create_blank_library_skill,
        },
    };

    fn test_snapshot(projects: Vec<(&str, &Path)>) -> ConfigSnapshot {
        let mut map = IndexMap::new();
        for (id, root) in projects {
            map.insert(
                id.to_string(),
                VersionedDoc {
                    data: ProjectManifest {
                        name: id.to_string(),
                        root: format_posix_path(root),
                        ..Default::default()
                    },
                    revision: "1".into(),
                },
            );
        }
        ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "1".into(),
            },
            global: VersionedDoc {
                data: Default::default(),
                revision: "1".into(),
            },
            projects: map,
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        }
    }

    #[test]
    fn write_external_skill_file_edits_and_invalidates_stat_cache_for_same_size_updates() {
        let tmp = tempfile::tempdir().unwrap();
        let data_root = tmp.path().join("data");
        let store_dir = data_root.join("skills");
        let home = tmp.path().join("home");
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();

        let claude_skill = home.join(".claude/skills/ext-alpha");
        let shared_skill = home.join(".agents/skills/ext-shared");
        let proj_root = tmp.path().join("proj-one");
        let proj_skill = proj_root.join(".agents/skills/ext-project");
        for dir in [&claude_skill, &shared_skill, &proj_skill] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(
            claude_skill.join("SKILL.md"),
            "---\nname: Ext Alpha\ndescription: OldDesc01\n---\nBody\n",
        )
        .unwrap();
        fs::write(
            shared_skill.join("SKILL.md"),
            "---\nname: Ext Shared\ndescription: Shared001\n---\nBody\n",
        )
        .unwrap();
        fs::write(
            proj_skill.join("SKILL.md"),
            "---\nname: Ext Project\ndescription: ProjOld01\n---\nBody\n",
        )
        .unwrap();

        let snap = test_snapshot(vec![("p1", &proj_root)]);

        // Warm external stat cache before editing with identical byte length.
        let before =
            collect_external_skill_summary_tiered(&claude_skill, SummaryScanTier::FullSummary)
                .unwrap();
        assert_eq!(before.description, "OldDesc01");

        let updated_md = "---\nname: Ext Alpha\ndescription: NewDesc02\n---\nBody\n";
        assert_eq!(
            updated_md.len(),
            fs::read_to_string(claude_skill.join("SKILL.md"))
                .unwrap()
                .len()
        );
        let ctx = ExternalSkillWriteCtx {
            store: &store,
            snapshot: &snap,
            store_dir: &store_dir,
            home_dir: &home,
            data_root: &data_root,
        };
        let written = write_external_skill_file(
            ExternalSkillWriteCtx {
                store: ctx.store,
                snapshot: ctx.snapshot,
                store_dir: ctx.store_dir,
                home_dir: ctx.home_dir,
                data_root: ctx.data_root,
            },
            &format_posix_path(&claude_skill),
            "SKILL.md",
            updated_md,
        )
        .unwrap();
        assert_eq!(written.rel_path, "SKILL.md");
        assert_eq!(written.text.as_deref(), Some(updated_md));
        assert_eq!(
            fs::read_to_string(claude_skill.join("SKILL.md")).unwrap(),
            updated_md
        );

        let after =
            collect_external_skill_summary_tiered(&claude_skill, SummaryScanTier::FullSummary)
                .unwrap();
        assert_eq!(after.description, "NewDesc02");

        // Nested references file creation and project skill write also succeed.
        let ref_written = write_external_skill_file(
            ExternalSkillWriteCtx {
                store: ctx.store,
                snapshot: ctx.snapshot,
                store_dir: ctx.store_dir,
                home_dir: ctx.home_dir,
                data_root: ctx.data_root,
            },
            &format_posix_path(&shared_skill),
            "references/guide.md",
            "# Guide\n",
        )
        .unwrap();
        assert_eq!(ref_written.rel_path, "references/guide.md");
        assert_eq!(
            fs::read_to_string(shared_skill.join("references/guide.md")).unwrap(),
            "# Guide\n"
        );

        write_external_skill_file(
            ctx,
            &format_posix_path(&proj_skill),
            "references/notes.md",
            "Project note\n",
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(proj_skill.join("references/notes.md")).unwrap(),
            "Project note\n"
        );
    }

    #[test]
    fn write_external_skill_file_rejects_untrusted_dirs_traversal_symlinks_and_oversized() {
        let tmp = tempfile::tempdir().unwrap();
        let data_root = tmp.path().join("data");
        let store_dir = data_root.join("skills");
        let home = tmp.path().join("home");
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let snap = test_snapshot(vec![]);

        let allowed = home.join(".claude/skills/safe-ext");
        fs::create_dir_all(&allowed).unwrap();
        fs::write(allowed.join("SKILL.md"), "---\nname: safe-ext\n---\n").unwrap();
        fs::write(allowed.join("asset.bin"), b"\x00\x01\x02bin").unwrap();

        let outside_skill = tmp.path().join("outside/arbitrary-skill");
        fs::create_dir_all(&outside_skill).unwrap();
        fs::write(outside_skill.join("SKILL.md"), "---\nname: outside\n---\n").unwrap();

        let no_skill_md = home.join(".claude/skills/not-a-skill");
        fs::create_dir_all(&no_skill_md).unwrap();

        let lib_skill =
            create_blank_library_skill(&store, &store_dir, "lib-skill", None, None, "Lib", &[])
                .unwrap();
        let lib_payload = resolve_skill_payload_dir(&store_dir, &lib_skill.id, &lib_skill.dir_name);
        let linked_lib = home.join(".claude/skills/lib-linked");
        let _ = crate::skills::fs_links::install_skill_target(
            &lib_payload,
            &linked_lib,
            crate::config::SkillInstallMode::Link,
            true,
        );

        let call = |dir: &Path, rel: &str, content: &str| {
            write_external_skill_file(
                ExternalSkillWriteCtx {
                    store: &store,
                    snapshot: &snap,
                    store_dir: &store_dir,
                    home_dir: &home,
                    data_root: &data_root,
                },
                &format_posix_path(dir),
                rel,
                content,
            )
        };

        assert!(call(&outside_skill, "SKILL.md", "bad").is_err());
        assert!(call(&home, "SKILL.md", "bad").is_err());
        assert!(call(&data_root, "SKILL.md", "bad").is_err());
        assert!(call(&no_skill_md, "note.md", "bad").is_err());
        assert!(call(&home.join(".claude/skills/.git"), "config", "bad").is_err());
        if linked_lib.exists() {
            assert!(call(&linked_lib, "SKILL.md", "bypass").is_err());
        }

        for bad_rel in [
            "../escape.md",
            "references/../../escape.md",
            "/abs.md",
            "C:/abs.md",
            ".git/config",
            ".GIT/config",
            "CON.md",
            "bad:name.md",
        ] {
            assert!(
                call(&allowed, bad_rel, "blocked").is_err(),
                "expected `{bad_rel}` to be rejected"
            );
        }

        let big = "a".repeat(MAX_TEXT_SNAPSHOT_BYTES + 1);
        assert!(call(&allowed, "SKILL.md", &big).is_err());
        assert!(call(&allowed, "SKILL.md", "bad\0nul").is_err());
        assert!(call(&allowed, "asset.bin", "overwrite binary").is_err());

        // Escaping directory/file symlink inside the skill folder must be rejected.
        let outside_target_dir = tmp.path().join("outside-target");
        fs::create_dir_all(&outside_target_dir).unwrap();
        let outside_file = outside_target_dir.join("secret.md");
        fs::write(&outside_file, "keep").unwrap();

        let escape_dir_link = allowed.join("refs-link");
        let escape_file_link = allowed.join("file-link.md");
        #[cfg(windows)]
        let dir_linked = crate::skills::fs_links::install_skill_target(
            &outside_target_dir,
            &escape_dir_link,
            crate::config::SkillInstallMode::Link,
            true,
        )
        .is_ok();
        #[cfg(unix)]
        let dir_linked = std::os::unix::fs::symlink(&outside_target_dir, &escape_dir_link).is_ok();
        if dir_linked && crate::skills::fs_links::is_link_entry(&escape_dir_link) {
            assert!(call(&allowed, "refs-link/secret.md", "pwned").is_err());
            assert_eq!(fs::read_to_string(&outside_file).unwrap(), "keep");
        }

        #[cfg(windows)]
        let file_linked =
            std::os::windows::fs::symlink_file(&outside_file, &escape_file_link).is_ok();
        #[cfg(unix)]
        let file_linked = std::os::unix::fs::symlink(&outside_file, &escape_file_link).is_ok();
        if file_linked {
            assert!(call(&allowed, "file-link.md", "pwned").is_err());
            assert_eq!(fs::read_to_string(&outside_file).unwrap(), "keep");
        }
    }

    #[test]
    fn read_workbench_file_bounded_caps_oversized_text_and_binary_files() {
        let tmp = tempfile::tempdir().unwrap();
        let big_text = tmp.path().join("huge.md");
        fs::write(&big_text, vec![b'a'; MAX_TEXT_SNAPSHOT_BYTES + 128]).unwrap();
        let text_res = read_workbench_file_bounded("huge.md".into(), &big_text).unwrap();
        assert!(text_res.is_too_large);
        assert!(!text_res.is_binary);
        assert_eq!(text_res.size_bytes, (MAX_TEXT_SNAPSHOT_BYTES + 128) as u64);
        assert!(text_res.text.is_none());
        assert!(text_res.content_hash.is_empty());

        let big_bin = tmp.path().join("huge.bin");
        let mut bin_bytes = vec![0u8; MAX_TEXT_SNAPSHOT_BYTES + 64];
        bin_bytes[0] = 0xFF;
        fs::write(&big_bin, &bin_bytes).unwrap();
        let bin_res = read_workbench_file_bounded("huge.bin".into(), &big_bin).unwrap();
        assert!(bin_res.is_too_large);
        assert!(bin_res.is_binary);
        assert_eq!(bin_res.size_bytes, bin_bytes.len() as u64);
        assert!(bin_res.text.is_none());
        assert!(bin_res.content_hash.is_empty());
    }
}
