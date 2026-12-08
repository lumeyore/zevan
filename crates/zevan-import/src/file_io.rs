//! Bounded read-only file loading and JSONC text parsing.

use std::{fs, io::Read, path::Path};

use serde_json::Value as JsonValue;

/// Maximum byte size allowed for reading a single config file.
pub(crate) const MAX_CONFIG_FILE_BYTES: u64 = 16 * 1024 * 1024;

/// Reads a regular UTF-8 text file in read-only mode within a byte limit.
pub(crate) fn read_file_bounded(path: &Path, max_bytes: u64) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("target path is not a regular file".into());
    }
    if meta.len() > max_bytes {
        return Err(format!("file size exceeds limit ({max_bytes} bytes)"));
    }
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    if buf.len() as u64 > max_bytes {
        return Err(format!("file size exceeds limit ({max_bytes} bytes)"));
    }
    String::from_utf8(buf).map_err(|e| format!("file is not valid UTF-8 text: {e}"))
}

/// Strips UTF-8 BOM, line/block comments, and trailing commas from JSONC text.
pub fn strip_jsonc(raw: &str) -> String {
    let without_bom = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    strip_jsonc_comments_and_commas(without_bom)
}

/// Parses JSONC text supporting BOM, comments, and trailing commas.
pub fn parse_jsonc(raw: &str) -> Result<JsonValue, String> {
    let stripped = strip_jsonc(raw);
    serde_json::from_str(&stripped).map_err(|e| format!("failed to parse JSON: {e}"))
}

fn strip_jsonc_comments_and_commas(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut no_comments = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            no_comments.push(b'"');
            i += 1;
            while i < bytes.len() {
                let b = bytes[i];
                no_comments.push(b);
                if b == b'\\' && i + 1 < bytes.len() {
                    i += 1;
                    no_comments.push(bytes[i]);
                } else if b == b'"' {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                if bytes[i] == b'\r' {
                    no_comments.push(b'\r');
                }
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                if bytes[i] == b'\n' || bytes[i] == b'\r' {
                    no_comments.push(bytes[i]);
                }
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        no_comments.push(bytes[i]);
        i += 1;
    }

    // Strip trailing commas before closing object or array delimiters
    let mut out = Vec::with_capacity(no_comments.len());
    let mut j = 0;
    while j < no_comments.len() {
        if no_comments[j] == b'"' {
            out.push(b'"');
            j += 1;
            while j < no_comments.len() {
                let b = no_comments[j];
                out.push(b);
                if b == b'\\' && j + 1 < no_comments.len() {
                    j += 1;
                    out.push(no_comments[j]);
                } else if b == b'"' {
                    j += 1;
                    break;
                }
                j += 1;
            }
            continue;
        }
        if no_comments[j] == b',' {
            let mut k = j + 1;
            while k < no_comments.len() && no_comments[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < no_comments.len() && (no_comments[k] == b'}' || no_comments[k] == b']') {
                j += 1;
                continue;
            }
        }
        out.push(no_comments[j]);
        j += 1;
    }

    String::from_utf8_lossy(&out).into_owned()
}
