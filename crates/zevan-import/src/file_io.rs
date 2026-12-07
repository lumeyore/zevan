//! 只读有界文件读取与 JSONC 文本解析

use std::{fs, io::Read, path::Path};

use serde_json::Value as JsonValue;

/// 单个配置文件读取体积上限
pub(crate) const MAX_CONFIG_FILE_BYTES: u64 = 16 * 1024 * 1024;

/// 以只读方式按字节上限读取普通文本文件
pub(crate) fn read_file_bounded(path: &Path, max_bytes: u64) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("目标路径不是普通文件".into());
    }
    if meta.len() > max_bytes {
        return Err(format!("文件体积超过上限（{max_bytes} 字节）"));
    }
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    if buf.len() as u64 > max_bytes {
        return Err(format!("文件体积超过上限（{max_bytes} 字节）"));
    }
    String::from_utf8(buf).map_err(|e| format!("文件不是有效的 UTF-8 文本: {e}"))
}

/// 剥离 JSONC 文本中的 UTF-8 BOM、单行与块注释及尾随逗号
pub fn strip_jsonc(raw: &str) -> String {
    let without_bom = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    strip_jsonc_comments_and_commas(without_bom)
}

/// 解析兼容 BOM、注释与尾随逗号的 JSONC 文本
pub fn parse_jsonc(raw: &str) -> Result<JsonValue, String> {
    let stripped = strip_jsonc(raw);
    serde_json::from_str(&stripped).map_err(|e| format!("JSON 解析失败: {e}"))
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

    // 清理对象或数组闭合前的尾随逗号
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
