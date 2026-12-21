//! Convert Agent Skills distribution formats to the existing guarded ZIP inspection stream.
use super::{MIB, ZevanError, ZevanResult, invalid};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use std::{
    collections::HashSet,
    io::{Cursor, Read, Write},
};
use zip::{ZipWriter, write::SimpleFileOptions};

const MAX_SKILL0_FILES: usize = 2048;
const MAX_SKILL0_FILE_BYTES: usize = 16 * MIB;
const MAX_SKILL0_TOTAL_BYTES: usize = 40 * MIB;

#[derive(Deserialize)]
struct Skill0Archive {
    files: Vec<Skill0File>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Skill0File {
    path: String,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    is_binary: bool,
    #[serde(default)]
    binary_content: Option<String>,
}

/// Validates a relative POSIX file path inside a Skill0 download archive
fn validate_skill0_path(path: &str) -> ZevanResult<()> {
    if path.is_empty()
        || path.len() > 1024
        || path.starts_with('/')
        || path.contains(['\\', ':'])
        || path.chars().any(char::is_control)
        || path.split('/').any(|part| matches!(part, "" | "." | ".."))
    {
        return Err(invalid(()));
    }
    Ok(())
}

/// Validates and writes Skill0 JSON archive entries into a ZIP stream
fn write_skill0_json_to_zip(
    bytes: &[u8],
    writer: &mut ZipWriter<Cursor<Vec<u8>>>,
    opts: SimpleFileOptions,
) -> ZevanResult<()> {
    let payload: Skill0Archive = serde_json::from_slice(bytes).map_err(invalid)?;
    if payload.files.is_empty() || payload.files.len() > MAX_SKILL0_FILES {
        return Err(invalid(()));
    }

    let mut seen_files = HashSet::with_capacity(payload.files.len());
    let mut seen_dirs = HashSet::new();
    let mut total_bytes: usize = 0;
    let mut has_root_skill_md = false;

    for file in payload.files {
        validate_skill0_path(&file.path)?;

        let lower = file.path.to_lowercase();
        let mut prefix = String::new();
        let mut parts = lower.split('/').peekable();
        while let Some(part) = parts.next() {
            if parts.peek().is_some() {
                if !prefix.is_empty() {
                    prefix.push('/');
                }
                prefix.push_str(part);
                if seen_files.contains(&prefix) {
                    return Err(invalid(()));
                }
                seen_dirs.insert(prefix.clone());
            }
        }
        if seen_dirs.contains(&lower) || !seen_files.insert(lower) {
            return Err(invalid(()));
        }

        let data = if file.is_binary {
            let raw = file
                .binary_content
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    ZevanError::Validation("Skill0 binary file missing valid binaryContent".into())
                })?;
            if raw.len() > MAX_SKILL0_FILE_BYTES.div_ceil(3) * 4 + 4 {
                return Err(invalid(()));
            }
            STANDARD.decode(raw).map_err(|_| {
                ZevanError::Validation("Skill0 binary file contains invalid base64 content".into())
            })?
        } else {
            file.content
                .as_deref()
                .ok_or_else(|| {
                    ZevanError::Validation("Skill0 text file missing content field".into())
                })?
                .as_bytes()
                .to_vec()
        };

        if data.len() > MAX_SKILL0_FILE_BYTES {
            return Err(invalid(()));
        }
        total_bytes = total_bytes
            .checked_add(data.len())
            .ok_or_else(|| invalid(()))?;
        if total_bytes > MAX_SKILL0_TOTAL_BYTES {
            return Err(invalid(()));
        }

        if file.path.eq_ignore_ascii_case("SKILL.md") {
            let md = std::str::from_utf8(&data).map_err(invalid)?;
            if !md
                .trim_start_matches('\u{feff}')
                .trim_start()
                .starts_with("---")
            {
                return Err(invalid(()));
            }
            has_root_skill_md = true;
        }

        writer.start_file(&file.path, opts).map_err(invalid)?;
        writer.write_all(&data).map_err(invalid)?;
    }

    if !has_root_skill_md {
        return Err(invalid(()));
    }
    Ok(())
}

pub(super) fn as_zip(bytes: Vec<u8>, format: Option<&str>) -> ZevanResult<Vec<u8>> {
    if bytes.starts_with(b"PK\x03\x04") {
        return Ok(bytes);
    }
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    if format == Some("skill-md") {
        let md = std::str::from_utf8(&bytes).map_err(invalid)?;
        if !md.trim_start().starts_with("---") {
            return Err(invalid(()));
        }
        writer.start_file("SKILL.md", opts).map_err(invalid)?;
        writer.write_all(&bytes).map_err(invalid)?;
    } else if format == Some("skill0-json") {
        write_skill0_json_to_zip(&bytes, &mut writer, opts)?;
    } else if bytes.starts_with(&[31, 139]) {
        let stream = flate2::read::GzDecoder::new(bytes.as_slice()).take(40 * MIB as u64);
        let mut tar = tar::Archive::new(stream);
        let mut total = 0;
        for (i, entry) in tar.entries().map_err(invalid)?.enumerate() {
            let mut file = entry.map_err(invalid)?;
            let kind = file.header().entry_type();
            if i >= 2048 {
                return Err(invalid(()));
            }
            if kind.is_dir() {
                continue;
            }
            if !kind.is_file() || file.size() > 16 * MIB as u64 {
                return Err(invalid(()));
            }
            total += file.size();
            if total > 32 * MIB as u64 {
                return Err(invalid(()));
            }
            let path = file.path_bytes();
            let name = std::str::from_utf8(&path)
                .map_err(invalid)?
                .trim_start_matches("./");
            if name.len() > 1024
                || name.contains(['\\', ':'])
                || name.split('/').any(|part| matches!(part, "" | ".." | "."))
            {
                return Err(invalid(()));
            }
            writer.start_file(name, opts).map_err(invalid)?;
            let count = std::io::copy(&mut file, &mut writer).map_err(invalid)?;
            if count != file.size() {
                return Err(invalid(()));
            }
        }
    } else {
        return Err(invalid(()));
    }
    Ok(writer.finish().map_err(invalid)?.into_inner())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tar_to_zip_preserves_skill_not_links() -> Result<(), Box<dyn std::error::Error>> {
        for kind in [tar::EntryType::Regular, tar::EntryType::Symlink] {
            let mut writer = tar::Builder::new(flate2::write::GzEncoder::new(
                Vec::new(),
                flate2::Compression::fast(),
            ));
            let mut header = tar::Header::new_gnu();
            header.set_size(4);
            header.set_entry_type(kind);
            header.set_cksum();
            writer.append_data(&mut header, "demo/SKILL.md", &b"demo"[..])?;
            let archive = writer.into_inner()?.finish()?;
            let result = as_zip(archive, Some("archive"));
            if kind.is_file() {
                let mut zip = zip::ZipArchive::new(Cursor::new(result?))?;
                assert_eq!(zip.by_name("demo/SKILL.md")?.size(), 4);
            } else {
                assert!(result.is_err());
            }
        }
        Ok(())
    }
    #[test]
    fn single_skill() {
        assert!(as_zip(b"<html>not a skill".to_vec(), Some("skill-md")).is_err());
        assert!(
            as_zip(b"---\nname: sample\n---\n".to_vec(), Some("skill-md"))
                .is_ok_and(|buf| buf.starts_with(b"PK"))
        );
    }

    #[test]
    fn skill0_json_converts_valid_bundle_with_text_and_binary_files()
    -> Result<(), Box<dyn std::error::Error>> {
        let png_b64 = STANDARD.encode(b"\x89PNG\r\n\x1a\nbin");
        let payload = format!(
            r#"{{"id":"demo","files":[{{"path":"SKILL.md","content":"---\nname: skill0-demo\n---\nHello\n","isBinary":false}},{{"path":"scripts/run.sh","content":"echo ok\n","isBinary":false}},{{"path":"assets/icon.png","isBinary":true,"binaryContent":"{png_b64}"}}]}}"#
        );
        let zip_bytes = as_zip(payload.into_bytes(), Some("skill0-json"))?;
        let mut archive = zip::ZipArchive::new(Cursor::new(zip_bytes))?;
        assert_eq!(archive.len(), 3);

        let mut skill_md = String::new();
        archive.by_name("SKILL.md")?.read_to_string(&mut skill_md)?;
        assert!(skill_md.contains("name: skill0-demo"));

        let mut bin = Vec::new();
        archive.by_name("assets/icon.png")?.read_to_end(&mut bin)?;
        assert_eq!(bin, b"\x89PNG\r\n\x1a\nbin");
        Ok(())
    }

    #[test]
    fn skill0_json_rejects_traversal_missing_skill_md_and_invalid_entries() {
        let valid_md = r#"{"path":"SKILL.md","content":"---\nname: ok\n---\n","isBinary":false}"#;
        let cases = [
            ("empty files array", r#"{"files":[]}"#.to_string()),
            (
                "parent traversal",
                format!(
                    r#"{{"files":[{valid_md},{{"path":"../evil.txt","content":"x","isBinary":false}}]}}"#
                ),
            ),
            (
                "dot segment",
                format!(
                    r#"{{"files":[{valid_md},{{"path":"./sub/a.txt","content":"x","isBinary":false}}]}}"#
                ),
            ),
            (
                "absolute path",
                format!(
                    r#"{{"files":[{valid_md},{{"path":"/etc/passwd","content":"x","isBinary":false}}]}}"#
                ),
            ),
            (
                "backslash path",
                format!(
                    r#"{{"files":[{valid_md},{{"path":"scripts\\a.sh","content":"x","isBinary":false}}]}}"#
                ),
            ),
            (
                "drive colon path",
                format!(
                    r#"{{"files":[{valid_md},{{"path":"C:evil.txt","content":"x","isBinary":false}}]}}"#
                ),
            ),
            (
                "control character path",
                format!(
                    r#"{{"files":[{valid_md},{{"path":"bad\u0000name.txt","content":"x","isBinary":false}}]}}"#
                ),
            ),
            (
                "case-insensitive duplicate path",
                format!(
                    r#"{{"files":[{valid_md},{{"path":"skill.md","content":"---\nname: dup\n---\n","isBinary":false}}]}}"#
                ),
            ),
            (
                "missing root SKILL.md",
                r#"{"files":[{"path":"nested/SKILL.md","content":"---\nname: n\n---\n","isBinary":false}]}"#.to_string(),
            ),
            (
                "root SKILL.md without frontmatter",
                r##"{"files":[{"path":"SKILL.md","content":"# plain markdown","isBinary":false}]}"##
                    .to_string(),
            ),
            (
                "binary entry missing binaryContent",
                format!(r#"{{"files":[{valid_md},{{"path":"a.bin","isBinary":true}}]}}"#),
            ),
            (
                "binary entry invalid base64",
                format!(
                    r#"{{"files":[{valid_md},{{"path":"a.bin","isBinary":true,"binaryContent":"not!!base64"}}]}} "#
                ),
            ),
            (
                "text entry missing content",
                format!(r#"{{"files":[{valid_md},{{"path":"a.txt","isBinary":false}}]}}"#),
            ),
        ];

        for (label, json) in cases {
            assert!(
                as_zip(json.into_bytes(), Some("skill0-json")).is_err(),
                "expected rejection for {label}"
            );
        }
    }

    #[test]
    fn skill0_json_enforces_file_count_and_size_limits() {
        let mut too_many = String::from(
            r#"{"files":[{"path":"SKILL.md","content":"---\nname: ok\n---\n","isBinary":false}"#,
        );
        for i in 0..MAX_SKILL0_FILES {
            use std::fmt::Write as _;
            let _ = write!(
                too_many,
                r#",{{"path":"f/{i}.txt","content":"a","isBinary":false}}"#
            );
        }
        too_many.push_str("]}");
        assert!(as_zip(too_many.into_bytes(), Some("skill0-json")).is_err());

        let big_single = "a".repeat(MAX_SKILL0_FILE_BYTES + 1);
        let single_json = format!(
            r#"{{"files":[{{"path":"SKILL.md","content":"---\nname: ok\n---\n","isBinary":false}},{{"path":"big.txt","content":"{big_single}","isBinary":false}}]}}"#
        );
        assert!(as_zip(single_json.into_bytes(), Some("skill0-json")).is_err());

        let chunk = "b".repeat(14 * MIB);
        let total_json = format!(
            r#"{{"files":[{{"path":"SKILL.md","content":"---\nname: ok\n---\n","isBinary":false}},{{"path":"a.txt","content":"{chunk}","isBinary":false}},{{"path":"b.txt","content":"{chunk}","isBinary":false}},{{"path":"c.txt","content":"{chunk}","isBinary":false}}]}}"#
        );
        assert!(as_zip(total_json.into_bytes(), Some("skill0-json")).is_err());
    }
}
