//! Skill ID allocation, library admission, blank creation, and staged import confirmation.

use std::{
    collections::HashSet,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use crate::{
    config::dedup_trimmed_strings,
    error::{ZevanError, ZevanResult},
    secret::generate_uuid_v4,
    skills::{
        discovery::discover_skills_in_dir,
        frontmatter::{extract_frontmatter_from_files, render_blank_skill_md},
        fs_archive_git::extract_zip_bytes_safely,
        fs_util::{
            ScopedTempDir, build_version_snapshot_records, copy_skill_dir_sanitized_tree,
            find_skill_md_path, format_posix_path, preferred_skill_payload_dir,
            remove_dir_all_force, validate_skill_dir_name, validate_skill_id,
        },
        git_source::{SkillImportStagingCache, StagedImportEntry, StagedSkillCandidate},
        versions::record_skill_disk_stat_cache,
    },
    store::{SkillRecord, SkillVersionFileRecord, SkillVersionRecord, ZevanStore, now_unix_secs},
};

/// Metadata parameters when admitting a folder into the central skill library.
#[derive(Debug, Clone)]
pub(crate) struct AdmitLibrarySkillSpec {
    pub dir_name: String,
    pub display_name: Option<String>,
    pub variant_note: Option<String>,
    pub source_type: String,
    pub source_ref: Option<String>,
    pub source_subpath: Option<String>,
    pub source_commit: Option<String>,
    pub extra_tags: Vec<String>,
    pub version_note: Option<String>,
}

/// Single candidate selection submitted when confirming a staged import.
#[derive(Debug, Clone)]
pub(crate) struct CommitImportSelection {
    pub subpath: String,
    pub dir_name_override: Option<String>,
    pub variant_note: Option<String>,
    pub extra_tags: Vec<String>,
}

fn collect_store_entry_names_lower(store_dir: &Path) -> ZevanResult<HashSet<String>> {
    let mut names = HashSet::new();
    let entries = match fs::read_dir(store_dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(names),
        Err(err) => return Err(err.into()),
    };
    for entry in entries {
        let entry = entry?;
        if let Some(name) = entry.file_name().to_str() {
            names.insert(name.to_ascii_lowercase());
        }
    }
    Ok(names)
}

fn is_skill_id_slot_available(
    store: &ZevanStore,
    store_dir: &Path,
    disk_names_lower: &HashSet<String>,
    candidate: &str,
) -> ZevanResult<bool> {
    if disk_names_lower.contains(&candidate.to_ascii_lowercase()) {
        return Ok(false);
    }
    if fs::symlink_metadata(store_dir.join(candidate)).is_ok() {
        return Ok(false);
    }
    Ok(!store.has_skill_id_case_insensitive(candidate)?)
}

fn build_skill_id_stem(clean_dir_name: &str) -> String {
    let prefix: String = clean_dir_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .chars()
        .take(48)
        .collect();
    let trimmed = prefix.trim_matches('-');
    if trimmed.is_empty() {
        "skill".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Allocates a flat `<slug>` ID when unused and valid, or a versioned/hex variant ID otherwise.
pub(crate) fn allocate_internal_skill_id(
    store: &ZevanStore,
    store_dir: &Path,
    dir_name: &str,
) -> ZevanResult<String> {
    let clean_dir_name = validate_skill_dir_name(dir_name)?;
    let disk_names_lower = collect_store_entry_names_lower(store_dir)?;

    if validate_skill_id(&clean_dir_name).is_ok()
        && is_skill_id_slot_available(store, store_dir, &disk_names_lower, &clean_dir_name)?
    {
        return Ok(clean_dir_name);
    }

    let stem = build_skill_id_stem(&clean_dir_name);
    for version in 2..=32 {
        let candidate = format!("{stem}-v{version}");
        if is_skill_id_slot_available(store, store_dir, &disk_names_lower, &candidate)? {
            return Ok(candidate);
        }
    }

    for _ in 0..8 {
        let uuid = generate_uuid_v4();
        let short = &uuid[..8];
        let candidate = format!("{stem}-{short}");
        if is_skill_id_slot_available(store, store_dir, &disk_names_lower, &candidate)? {
            return Ok(candidate);
        }
    }
    Err(ZevanError::Internal(
        "failed to allocate unique internal skill identifier".into(),
    ))
}

/// Holds an imported payload and its rows until the transaction commits.
struct PreparedSkillImport {
    library_dir: PathBuf,
    record: SkillRecord,
    tags: Vec<String>,
    version: SkillVersionRecord,
    files: Vec<SkillVersionFileRecord>,
}

impl PreparedSkillImport {
    /// Records the committed skill in the disk-stat cache and returns its library record.
    fn finish(self) -> SkillRecord {
        record_skill_disk_stat_cache(
            &self.library_dir,
            &self.record.id,
            &self.record.content_hash,
        );
        self.record
    }
}

/// Cleans payloads created by an unsuccessful single or batch import.
fn rollback_skill_imports(containers: Vec<PathBuf>, error: ZevanError) -> ZevanError {
    let mut failures = Vec::new();
    for path in containers {
        if let Err(err) = remove_dir_all_force(&path) {
            failures.push(format!("`{}`: {err}", path.display()));
        }
    }
    if failures.is_empty() {
        error
    } else {
        ZevanError::Internal(format!(
            "{error}; import rollback failed: {}",
            failures.join("; ")
        ))
    }
}

/// Copies a verified skill source directory into the central library and writes DB metadata + v1 snapshot.
pub(crate) fn admit_dir_into_library(
    store: &ZevanStore,
    store_dir: &Path,
    src_dir: &Path,
    spec: AdmitLibrarySkillSpec,
) -> ZevanResult<SkillRecord> {
    store.ensure_writable()?;
    let mut containers = Vec::new();
    let result = (|| {
        let prepared = prepare_library_skill(store, store_dir, src_dir, spec, &mut containers)?;
        store.insert_skill_with_tags_and_version(
            &prepared.record,
            &prepared.tags,
            &prepared.version,
            &prepared.files,
        )?;
        Ok(prepared.finish())
    })();
    result.map_err(|err| rollback_skill_imports(containers, err))
}

/// Validates and copies one candidate before adding any library records.
fn prepare_library_skill(
    store: &ZevanStore,
    store_dir: &Path,
    src_dir: &Path,
    spec: AdmitLibrarySkillSpec,
    containers: &mut Vec<PathBuf>,
) -> ZevanResult<PreparedSkillImport> {
    let clean_dir_name = validate_skill_dir_name(&spec.dir_name)?;
    if find_skill_md_path(src_dir).is_none() {
        return Err(ZevanError::Validation(
            "skill directory must contain a root SKILL.md file".into(),
        ));
    }

    let id = allocate_internal_skill_id(store, store_dir, &clean_dir_name)?;
    let container_dir = store_dir.join(&id);
    let library_dir = preferred_skill_payload_dir(store_dir, &id, &clean_dir_name);
    fs::create_dir_all(store_dir)?;
    // Skip creating an empty shell when flat layout swaps directly into container_dir
    if library_dir != container_dir {
        fs::create_dir(&container_dir)?;
    }
    containers.push(container_dir);
    let copied_tree = copy_skill_dir_sanitized_tree(src_dir, &library_dir)?;

    let fm = extract_frontmatter_from_files(&copied_tree.files);
    let display_name = spec
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| fm.name.as_deref().map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or(&clean_dir_name)
        .to_string();
    let description = fm.description.unwrap_or_default();

    let mut raw_tags = fm.tags;
    raw_tags.extend(spec.extra_tags);
    let merged_tags = dedup_trimmed_strings(&raw_tags);
    let variant_note = spec
        .variant_note
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let now = now_unix_secs();
    let record = SkillRecord {
        id: id.clone(),
        dir_name: clean_dir_name,
        display_name,
        variant_note,
        description,
        source_type: spec.source_type,
        source_ref: spec.source_ref,
        source_subpath: spec.source_subpath,
        source_commit: spec.source_commit,
        has_upstream_update: false,
        content_hash: copied_tree.content_hash.clone(),
        created_at: now,
        updated_at: now,
    };

    let v_note = spec
        .version_note
        .unwrap_or_else(|| "Initial import".to_string());
    let (ver, ver_files) = build_version_snapshot_records(
        store_dir,
        &id,
        1,
        "import",
        Some(&v_note),
        now,
        &copied_tree,
    )?;

    Ok(PreparedSkillImport {
        library_dir,
        record,
        tags: merged_tags,
        version: ver,
        files: ver_files,
    })
}

/// Creates a brand-new blank skill inside the library with standard YAML frontmatter and v1 snapshot.
pub(crate) fn create_blank_library_skill(
    store: &ZevanStore,
    store_dir: &Path,
    dir_name: &str,
    display_name: Option<&str>,
    variant_note: Option<&str>,
    description: &str,
    tags: &[String],
) -> ZevanResult<SkillRecord> {
    store.ensure_writable()?;
    let clean_dir = validate_skill_dir_name(dir_name)?;
    let temp = ScopedTempDir::new("zevan-skill-blank")?;
    let draft_dir = temp.path().join(&clean_dir);
    fs::create_dir_all(&draft_dir)?;
    let heading = display_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&clean_dir);
    let content = render_blank_skill_md(&clean_dir, heading, description.trim());
    fs::write(draft_dir.join("SKILL.md"), content.as_bytes())?;

    admit_dir_into_library(
        store,
        store_dir,
        &draft_dir,
        AdmitLibrarySkillSpec {
            dir_name: clean_dir,
            display_name: display_name.map(str::to_string),
            variant_note: variant_note.map(str::to_string),
            source_type: "blank".to_string(),
            source_ref: None,
            source_subpath: None,
            source_commit: None,
            extra_tags: tags.to_vec(),
            version_note: Some("Created blank skill".to_string()),
        },
    )
}

/// Inspects a local directory and stages immutable copies of discovered skills for confirmation.
pub(crate) fn inspect_local_skills_dir(
    staging_cache: &SkillImportStagingCache,
    staging_parent_dir: &Path,
    raw_dir_path: &str,
) -> ZevanResult<StagedImportEntry> {
    let trimmed = raw_dir_path.trim();
    if trimmed.is_empty() {
        return Err(ZevanError::Validation(
            "local directory path is required".into(),
        ));
    }
    let src_dir = PathBuf::from(trimmed);
    if !src_dir.is_dir() {
        return Err(ZevanError::NotFound(format!(
            "local skill directory `{trimmed}` does not exist"
        )));
    }
    let default_name = src_dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("local-skill");
    let (_, discovered) = discover_skills_in_dir(&src_dir, default_name, None, false)?;
    if discovered.is_empty() {
        return Err(ZevanError::Validation(
            "no SKILL.md files found inside the selected directory".into(),
        ));
    }

    let staging_id = format!("stg-{}", generate_uuid_v4());
    let staging_root = staging_parent_dir.join(&staging_id);
    fs::create_dir_all(&staging_root)?;

    let mut isolated_candidates: Vec<StagedSkillCandidate> = Vec::with_capacity(discovered.len());
    for (idx, mut cand) in discovered.into_iter().enumerate() {
        let dest = staging_root.join(format!("c-{idx}"));
        if let Err(err) = copy_skill_dir_sanitized_tree(&cand.source_dir, &dest) {
            let _ = remove_dir_all_force(&staging_root);
            return Err(err);
        }
        cand.source_dir = dest;
        isolated_candidates.push(cand);
    }

    Ok(staging_cache.insert(StagedImportEntry {
        staging_id,
        logo_png: None,
        source_type: "local".to_string(),
        source_ref: format_posix_path(&src_dir),
        source_commit: None,
        fallback_reason: None,
        staging_root,
        candidates: isolated_candidates,
        created_at: now_unix_secs(),
    }))
}

/// Safely extracts an uploaded `.zip` / `.skill` archive into staging and inspects discovered skills.
pub(crate) fn inspect_skill_archive_bytes(
    staging_cache: &SkillImportStagingCache,
    staging_parent_dir: &Path,
    file_name: &str,
    bytes: &[u8],
    logo_png: Option<Vec<u8>>,
) -> ZevanResult<StagedImportEntry> {
    if bytes.is_empty() {
        return Err(ZevanError::Validation("archive file is empty".into()));
    }
    let staging_id = format!("stg-{}", generate_uuid_v4());
    let staging_root = staging_parent_dir.join(&staging_id);
    fs::create_dir_all(&staging_root)?;

    if let Err(err) = extract_zip_bytes_safely(bytes, &staging_root) {
        let _ = remove_dir_all_force(&staging_root);
        return Err(err);
    }

    let base_stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("archive-skill");
    let (_, candidates) = match discover_skills_in_dir(&staging_root, base_stem, None, true) {
        Ok(res) => res,
        Err(err) => {
            let _ = remove_dir_all_force(&staging_root);
            return Err(err);
        }
    };
    if candidates.is_empty() {
        let _ = remove_dir_all_force(&staging_root);
        return Err(ZevanError::Validation(
            "no SKILL.md files found inside archive".into(),
        ));
    }

    Ok(staging_cache.insert(StagedImportEntry {
        staging_id,
        logo_png,
        source_type: "archive".to_string(),
        source_ref: file_name.trim().to_string(),
        source_commit: None,
        fallback_reason: None,
        staging_root,
        candidates,
        created_at: now_unix_secs(),
    }))
}

/// Commits user-selected staged candidates into the central skill library.
pub(crate) fn commit_staged_skill_imports(
    store: &ZevanStore,
    store_dir: &Path,
    staging_cache: &SkillImportStagingCache,
    staging_id: &str,
    selections: &[CommitImportSelection],
) -> ZevanResult<Vec<SkillRecord>> {
    store.ensure_writable()?;
    if selections.is_empty() {
        return Err(ZevanError::Validation(
            "select at least one skill candidate to import".into(),
        ));
    }
    let (records, logo_png) = staging_cache.commit_entry(staging_id, |staged| {
        let mut prepared = Vec::with_capacity(selections.len());
        let mut containers = Vec::new();

        let result = (|| {
            for sel in selections {
                let candidate = staged
                    .candidates
                    .iter()
                    .find(|c| c.subpath == sel.subpath)
                    .ok_or_else(|| {
                        ZevanError::NotFound(format!(
                            "staged candidate subpath `{}` not found",
                            sel.subpath
                        ))
                    })?;
                let dir_name = sel
                    .dir_name_override
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&candidate.dir_name)
                    .to_string();
                prepared.push(prepare_library_skill(
                    store,
                    store_dir,
                    &candidate.source_dir,
                    AdmitLibrarySkillSpec {
                        dir_name,
                        display_name: Some(candidate.display_name.clone()),
                        variant_note: sel.variant_note.clone(),
                        source_type: staged.source_type.clone(),
                        source_ref: Some(staged.source_ref.clone()),
                        source_subpath: Some(candidate.subpath.clone()),
                        source_commit: staged.source_commit.clone(),
                        extra_tags: sel.extra_tags.clone(),
                        version_note: Some(format!("Imported from {}", staged.source_type)),
                    },
                    &mut containers,
                )?);
            }

            let rows: Vec<_> = prepared
                .iter()
                .map(|candidate| {
                    (
                        &candidate.record,
                        candidate.tags.as_slice(),
                        &candidate.version,
                        candidate.files.as_slice(),
                    )
                })
                .collect();
            store.insert_skill_batch_with_tags_and_versions(&rows)
        })();
        result.map_err(|err| rollback_skill_imports(containers, err))?;
        let records: Vec<_> = prepared
            .into_iter()
            .map(PreparedSkillImport::finish)
            .collect();
        Ok((records, staged.logo_png.clone()))
    })?;
    // Metadata is optional and must never change the result of the library commit.
    if let Some(png) = logo_png
        && let Err(err) = store.save_skill_logos(&records, &png)
    {
        tracing::warn!(%err, "could not save optional skill logo");
    }
    Ok(records)
}
