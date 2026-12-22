//! Semantic skill comparison that folds recognized `.magpie-library` source metadata without altering write hashes.

use std::collections::HashSet;
use std::path::Path;

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::{
    error::ZevanResult,
    skills::{
        diff::{SkillFileDiff, compare_collected_file_sets},
        fs_util::{CollectedSkillFile, collect_skill_tree_sanitized},
    },
};

const MAX_MAGPIE_METADATA_BYTES: u64 = 64 * 1024;

const FORBIDDEN_METADATA_KEYS: &[&str] = &[
    "allowedtools",
    "body",
    "code",
    "command",
    "commands",
    "content",
    "entrypoint",
    "eval",
    "exec",
    "hook",
    "hooks",
    "instructions",
    "prompt",
    "run",
    "script",
    "scripts",
    "shell",
    "template",
];

const RECOGNIZED_METADATA_KEYS: &[&str] = &[
    "branch",
    "checksum",
    "client",
    "clientid",
    "commit",
    "contenthash",
    "createdat",
    "fetchedat",
    "format",
    "hash",
    "id",
    "importedat",
    "installedat",
    "lastsyncedat",
    "library",
    "librarydir",
    "libraryid",
    "librarypath",
    "managedby",
    "metadata",
    "name",
    "origin",
    "owner",
    "path",
    "provider",
    "ref",
    "registry",
    "repo",
    "repository",
    "schema",
    "schemaversion",
    "sha",
    "skillid",
    "source",
    "sourcecommit",
    "sourceref",
    "sourcesubpath",
    "sourcetype",
    "sourceurl",
    "subpath",
    "syncedat",
    "tag",
    "target",
    "targetid",
    "tool",
    "updatedat",
    "url",
    "version",
];

/// Semantic comparison result separating real skill file diffs from folded `.magpie-library` source metadata diffs.
#[derive(Debug, Clone)]
pub(crate) struct SkillSemanticComparison {
    pub left_raw_hash: String,
    pub right_raw_hash: String,
    pub left_semantic_hash: String,
    pub right_semantic_hash: String,
    pub content_diffs: Vec<SkillFileDiff>,
    pub metadata_only_diffs: Vec<SkillFileDiff>,
    pub is_semantically_equivalent: bool,
    pub has_folded_metadata_diffs: bool,
}

fn normalize_key_token(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

fn is_magpie_metadata_path(rel_path: &str) -> bool {
    let trimmed = rel_path.trim().trim_start_matches("./");
    if trimmed.eq_ignore_ascii_case(".magpie-library")
        || trimmed.eq_ignore_ascii_case(".magpie-library.json")
    {
        return true;
    }
    let mut parts = trimmed.split('/');
    let Some(first) = parts.next() else {
        return false;
    };
    let Some(second) = parts.next() else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    first.eq_ignore_ascii_case(".magpie-library") && second.to_ascii_lowercase().ends_with(".json")
}

fn has_forbidden_metadata_key(val: &Value) -> bool {
    match val {
        Value::Object(map) => map.iter().any(|(k, v)| {
            let norm = normalize_key_token(k);
            FORBIDDEN_METADATA_KEYS.contains(&norm.as_str()) || has_forbidden_metadata_key(v)
        }),
        Value::Array(items) => items.iter().any(has_forbidden_metadata_key),
        _ => false,
    }
}

/// Returns whether a collected file is explicitly recognized `.magpie-library` source metadata.
pub(crate) fn is_recognized_magpie_metadata_file(file: &CollectedSkillFile) -> bool {
    if !is_magpie_metadata_path(&file.rel_path) {
        return false;
    }
    if file.is_binary
        || file.is_too_large
        || file.is_executable
        || file.size_bytes == 0
        || file.size_bytes > MAX_MAGPIE_METADATA_BYTES
    {
        return false;
    }
    recognized_metadata(&file.bytes)
}

fn recognized_metadata(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    if map.is_empty() {
        return false;
    }
    for (key, value) in &map {
        let norm = normalize_key_token(key);
        if FORBIDDEN_METADATA_KEYS.contains(&norm.as_str())
            || !RECOGNIZED_METADATA_KEYS.contains(&norm.as_str())
            || has_forbidden_metadata_key(value)
        {
            return false;
        }
    }
    true
}

/// Only probe supported metadata locations. Never traverse arbitrary attachments.
pub(crate) fn has_magpie_source(root: &Path) -> bool {
    use std::{fs, io::Read};
    let Ok(root) = fs::canonicalize(root) else {
        return false;
    };
    let read = |path: &Path| -> Option<bool> {
        let canonical = fs::canonicalize(path).ok()?;
        if !canonical.starts_with(&root) || !canonical.is_file() {
            return None;
        }
        let file = fs::File::open(canonical).ok()?;
        let meta = file.metadata().ok()?;
        if meta.len() > MAX_MAGPIE_METADATA_BYTES || super::fs_util::is_path_executable(&meta) {
            return None;
        }
        let mut bytes = Vec::new();
        file.take(MAX_MAGPIE_METADATA_BYTES + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        Some(
            bytes.len() as u64 <= MAX_MAGPIE_METADATA_BYTES
                && !super::fs_util::is_binary_bytes(&bytes)
                && recognized_metadata(&bytes),
        )
    };
    let Ok(entries) = fs::read_dir(&root) else {
        return false;
    };
    entries.flatten().any(|e| {
        let name = e.file_name();
        let name = name.to_string_lossy();
        if !is_magpie_metadata_path(&name) {
            return false;
        }
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            if !name.eq_ignore_ascii_case(".magpie-library")
                || super::fs_links::is_link_entry(&e.path())
            {
                return false;
            }
            return fs::read_dir(e.path()).is_ok_and(|items| {
                items.flatten().any(|item| {
                    is_magpie_metadata_path(&format!(
                        "{name}/{}",
                        item.file_name().to_string_lossy()
                    )) && read(&item.path()) == Some(true)
                })
            });
        }
        read(&e.path()) == Some(true)
    })
}

/// Returns whether a collected skill tree contains at least one recognized `.magpie-library` metadata file.
pub(crate) fn has_recognized_magpie_metadata(files: &[CollectedSkillFile]) -> bool {
    files.iter().any(is_recognized_magpie_metadata_file)
}

fn hash_file_slice(files: &[&CollectedSkillFile], include_exec_flag: bool) -> String {
    let mut sorted: Vec<&CollectedSkillFile> = files.to_vec();
    sorted.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    let mut hasher = Sha256::new();
    for f in sorted {
        hasher.update(b"F\0");
        hasher.update(f.rel_path.as_bytes());
        hasher.update(b"\0");
        hasher.update(f.content_hash.as_bytes());
        hasher.update(b"\0");
        if include_exec_flag {
            hasher.update(if f.is_executable { b"X\0" } else { b"N\0" });
        }
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Computes the deterministic semantic hash excluding only recognized `.magpie-library` metadata files.
pub(crate) fn compute_semantic_content_hash(files: &[CollectedSkillFile]) -> String {
    let content_files: Vec<&CollectedSkillFile> = files
        .iter()
        .filter(|f| !is_recognized_magpie_metadata_file(f))
        .collect();
    hash_file_slice(&content_files, true)
}

/// Compares two collected skill trees, folding only recognized `.magpie-library` source metadata diffs.
pub(crate) fn compare_skill_trees_semantic(
    base_files: &[CollectedSkillFile],
    target_files: &[CollectedSkillFile],
) -> SkillSemanticComparison {
    let base_refs: Vec<&CollectedSkillFile> = base_files.iter().collect();
    let target_refs: Vec<&CollectedSkillFile> = target_files.iter().collect();
    let left_raw_hash = hash_file_slice(&base_refs, false);
    let right_raw_hash = hash_file_slice(&target_refs, false);

    // Keep any path classified as non-metadata on either side in the content bucket
    let non_meta_paths: HashSet<&str> = base_files
        .iter()
        .chain(target_files.iter())
        .filter(|f| !is_recognized_magpie_metadata_file(f))
        .map(|f| f.rel_path.as_str())
        .collect();

    let (mut base_content, mut base_meta) = (Vec::new(), Vec::new());
    for file in base_files {
        if !non_meta_paths.contains(file.rel_path.as_str())
            && is_recognized_magpie_metadata_file(file)
        {
            base_meta.push(file.clone());
        } else {
            base_content.push(file.clone());
        }
    }

    let (mut target_content, mut target_meta) = (Vec::new(), Vec::new());
    for file in target_files {
        if !non_meta_paths.contains(file.rel_path.as_str())
            && is_recognized_magpie_metadata_file(file)
        {
            target_meta.push(file.clone());
        } else {
            target_content.push(file.clone());
        }
    }

    let left_semantic_hash = compute_semantic_content_hash(base_files);
    let right_semantic_hash = compute_semantic_content_hash(target_files);
    let content_diffs = compare_collected_file_sets(&base_content, &target_content);
    let metadata_only_diffs = compare_collected_file_sets(&base_meta, &target_meta);
    let is_semantically_equivalent =
        content_diffs.is_empty() && left_semantic_hash == right_semantic_hash;
    let has_folded_metadata_diffs = !metadata_only_diffs.is_empty();

    SkillSemanticComparison {
        left_raw_hash,
        right_raw_hash,
        left_semantic_hash,
        right_semantic_hash,
        content_diffs,
        metadata_only_diffs,
        is_semantically_equivalent,
        has_folded_metadata_diffs,
    }
}

/// Compares two on-disk skill directories semantically without modifying either directory.
pub(crate) fn compare_skill_directories(
    left_dir: &Path,
    right_dir: &Path,
) -> ZevanResult<SkillSemanticComparison> {
    let left_tree = collect_skill_tree_sanitized(left_dir)?;
    let right_tree = collect_skill_tree_sanitized(right_dir)?;
    let mut cmp = compare_skill_trees_semantic(&left_tree.files, &right_tree.files);
    cmp.left_raw_hash = left_tree.content_hash;
    cmp.right_raw_hash = right_tree.content_hash;
    Ok(cmp)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::skills::fs_util::{compute_dir_content_hash, hash_skill_file_bytes};

    #[test]
    fn metadata_probe_skips_unrelated_large_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::File::create(root.join("asset"))
            .unwrap()
            .set_len(128 * 1024 * 1024)
            .unwrap();
        let folder = root.join(".magpie-library");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("source.json"), r#"{"source":"local"}"#).unwrap();
        assert!(has_magpie_source(root));
        std::fs::write(folder.join("source.json"), r#"{"unknown":"x"}"#).unwrap();
        assert!(!has_magpie_source(root));
    }

    fn make_file(rel_path: &str, text: &str, is_executable: bool) -> CollectedSkillFile {
        let bytes = text.as_bytes().to_vec();
        CollectedSkillFile {
            rel_path: rel_path.to_string(),
            content_hash: hash_skill_file_bytes(&bytes, false),
            is_binary: false,
            is_too_large: false,
            is_executable,
            size_bytes: bytes.len() as u64,
            bytes,
        }
    }

    #[test]
    fn folds_only_recognized_magpie_metadata_and_keeps_raw_write_hashes_distinct() {
        let tmp = tempfile::tempdir().unwrap();
        let left = tmp.path().join("left");
        let right = tmp.path().join("right");
        fs::create_dir_all(&left).unwrap();
        fs::create_dir_all(&right).unwrap();
        fs::write(left.join("SKILL.md"), "---\nname: demo\n---\nSame body\n").unwrap();
        fs::write(right.join("SKILL.md"), "---\nname: demo\n---\nSame body\n").unwrap();
        fs::write(
            left.join(".magpie-library"),
            r#"{"source":"github","repo":"acme/demo","installedAt":"2026-01-01T00:00:00Z"}"#,
        )
        .unwrap();
        fs::write(
            right.join(".magpie-library"),
            r#"{"source":"local","repo":"acme/demo","installedAt":"2026-02-02T00:00:00Z"}"#,
        )
        .unwrap();

        let cmp = compare_skill_directories(&left, &right).unwrap();
        assert!(cmp.is_semantically_equivalent);
        assert!(cmp.content_diffs.is_empty());
        assert!(cmp.has_folded_metadata_diffs);
        assert_eq!(cmp.metadata_only_diffs.len(), 1);
        assert_eq!(cmp.metadata_only_diffs[0].rel_path, ".magpie-library");
        assert_eq!(cmp.left_semantic_hash, cmp.right_semantic_hash);

        // Raw write-time content hash remains unchanged and distinct
        let raw_left = compute_dir_content_hash(&left).unwrap();
        let raw_right = compute_dir_content_hash(&right).unwrap();
        assert_ne!(raw_left, raw_right);
        assert_eq!(cmp.left_raw_hash, raw_left);
        assert_eq!(cmp.right_raw_hash, raw_right);
    }

    #[test]
    fn detects_script_template_asset_and_unknown_dotfile_differences() {
        let base = vec![
            make_file("SKILL.md", "---\nname: demo\n---\nBody\n", false),
            make_file("scripts/run.sh", "#!/bin/sh\necho v1\n", true),
            make_file("templates/prompt.txt", "hello v1\n", false),
            make_file("assets/data.json", r#"{"v":1}"#, false),
            make_file(".unknown-meta.json", r#"{"source":"a"}"#, false),
        ];
        let modified_script = vec![
            make_file("SKILL.md", "---\nname: demo\n---\nBody\n", false),
            make_file("scripts/run.sh", "#!/bin/sh\necho v2\n", true),
            make_file("templates/prompt.txt", "hello v1\n", false),
            make_file("assets/data.json", r#"{"v":1}"#, false),
            make_file(".unknown-meta.json", r#"{"source":"a"}"#, false),
        ];
        let cmp_script = compare_skill_trees_semantic(&base, &modified_script);
        assert!(!cmp_script.is_semantically_equivalent);
        assert_eq!(cmp_script.content_diffs.len(), 1);
        assert_eq!(cmp_script.content_diffs[0].rel_path, "scripts/run.sh");

        // Unknown dotfile or malformed `.magpie-library` stays in content diffs as an independent candidate
        let modified_unknown = vec![
            make_file("SKILL.md", "---\nname: demo\n---\nBody\n", false),
            make_file("scripts/run.sh", "#!/bin/sh\necho v1\n", true),
            make_file("templates/prompt.txt", "hello v1\n", false),
            make_file("assets/data.json", r#"{"v":1}"#, false),
            make_file(".unknown-meta.json", r#"{"source":"b"}"#, false),
        ];
        let cmp_unknown = compare_skill_trees_semantic(&base, &modified_unknown);
        assert!(!cmp_unknown.is_semantically_equivalent);
        assert_eq!(cmp_unknown.content_diffs[0].rel_path, ".unknown-meta.json");

        let valid_magpie = vec![
            make_file("SKILL.md", "---\nname: demo\n---\nBody\n", false),
            make_file(".magpie-library", r#"{"source":"github"}"#, false),
        ];
        let unsafe_magpie = vec![
            make_file("SKILL.md", "---\nname: demo\n---\nBody\n", false),
            make_file(
                ".magpie-library",
                r#"{"source":"github","command":"rm -rf /"}"#,
                false,
            ),
        ];
        let cmp_unsafe = compare_skill_trees_semantic(&valid_magpie, &unsafe_magpie);
        assert!(!cmp_unsafe.is_semantically_equivalent);
        assert!(cmp_unsafe.metadata_only_diffs.is_empty());
        assert_eq!(cmp_unsafe.content_diffs[0].rel_path, ".magpie-library");
    }

    #[test]
    fn trailing_newline_and_executable_mode_keep_hashes_and_diffs_consistent() {
        let no_nl = vec![make_file("SKILL.md", "---\nname: demo\n---\nbody", false)];
        let with_nl = vec![make_file("SKILL.md", "---\nname: demo\n---\nbody\n", false)];
        let cmp_nl = compare_skill_trees_semantic(&no_nl, &with_nl);
        assert_ne!(cmp_nl.left_semantic_hash, cmp_nl.right_semantic_hash);
        assert!(!cmp_nl.is_semantically_equivalent);
        assert_eq!(cmp_nl.content_diffs.len(), 1);
        assert_eq!(cmp_nl.content_diffs[0].rel_path, "SKILL.md");
        assert!(
            cmp_nl.content_diffs[0]
                .unified_diff
                .contains("Trailing newline added")
        );

        let non_exec = vec![
            make_file("SKILL.md", "---\nname: demo\n---\nbody\n", false),
            make_file("scripts/run.sh", "#!/bin/sh\necho ok\n", false),
        ];
        let exec = vec![
            make_file("SKILL.md", "---\nname: demo\n---\nbody\n", false),
            make_file("scripts/run.sh", "#!/bin/sh\necho ok\n", true),
        ];
        let cmp_exec = compare_skill_trees_semantic(&non_exec, &exec);
        assert_ne!(cmp_exec.left_semantic_hash, cmp_exec.right_semantic_hash);
        assert!(!cmp_exec.is_semantically_equivalent);
        assert_eq!(cmp_exec.content_diffs.len(), 1);
        assert_eq!(cmp_exec.content_diffs[0].rel_path, "scripts/run.sh");
        assert!(
            cmp_exec.content_diffs[0]
                .unified_diff
                .contains("old mode 100644")
        );
        assert!(
            cmp_exec.content_diffs[0]
                .unified_diff
                .contains("new mode 100755")
        );

        // Executable `.magpie-library` is not folded metadata and must surface in content_diffs
        let meta_regular = vec![
            make_file("SKILL.md", "---\nname: demo\n---\nbody\n", false),
            make_file(".magpie-library", r#"{"source":"github"}"#, false),
        ];
        let meta_exec = vec![
            make_file("SKILL.md", "---\nname: demo\n---\nbody\n", false),
            make_file(".magpie-library", r#"{"source":"github"}"#, true),
        ];
        let cmp_meta_exec = compare_skill_trees_semantic(&meta_regular, &meta_exec);
        assert_ne!(
            cmp_meta_exec.left_semantic_hash,
            cmp_meta_exec.right_semantic_hash
        );
        assert!(!cmp_meta_exec.is_semantically_equivalent);
        assert_eq!(cmp_meta_exec.content_diffs.len(), 1);
        assert_eq!(cmp_meta_exec.content_diffs[0].rel_path, ".magpie-library");
    }
}
