//! On-demand local system font enumeration, normalization, and caching.

use std::collections::HashMap;

use serde::Serialize;
use tokio::sync::OnceCell;

/// Local system font option.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SystemFontOption {
    // Canonical CSS font family name
    pub family: String,
    // Preferred Simplified Chinese display label
    pub label: String,
    // Whether this is a Chinese or East Asian font
    pub is_cjk: bool,
}

/// Font name language tag.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FontLanguage {
    EnglishUs,
    #[cfg(any(not(windows), test))]
    EnglishOther,
    ChineseSimplified,
    #[cfg(any(not(windows), test))]
    ChineseSingapore,
    ChineseTraditional,
    Japanese,
    Korean,
    #[cfg(any(not(windows), test))]
    Other,
}

static SYSTEM_FONTS_CACHE: OnceCell<Vec<SystemFontOption>> = OnceCell::const_new();

// Blocklist of common symbol and icon fonts
const EXCLUDED_FAMILIES: &[&str] = &[
    "bookshelf symbol 7",
    "dingbats",
    "hololens mdl2 assets",
    "marlett",
    "ms outlook",
    "ms reference specialty",
    "mt extra",
    "opensymbol",
    "segoe fluent icons",
    "segoe mdl2 assets",
    "standard symbols ps",
    "symbol",
    "webdings",
    "wingdings",
    "wingdings 2",
    "wingdings 3",
    "zapf dingbats",
];

// Pinning order for common Chinese fonts
const PREFERRED_CJK_FAMILIES: &[&str] = &[
    "microsoft yahei ui",
    "microsoft yahei",
    "pingfang sc",
    "dengxian",
    "simhei",
    "simsun",
    "nsimsun",
    "kaiti",
    "fangsong",
    "stsong",
    "stkaiti",
    "stheiti",
    "stfangsong",
    "harmonyos sans sc",
    "misans",
    "noto sans cjk sc",
    "source han sans sc",
    "source han sans cn",
    "lxgw wenkai",
];

// Common East Asian font family prefix keywords
const KNOWN_CJK_PREFIXES: &[&str] = &[
    "dengxian",
    "fangsong",
    "harmonyos sans sc",
    "hiragino sans gb",
    "kaiti",
    "lishu",
    "lxgw",
    "malgun gothic",
    "meiryo",
    "microsoft jhenghei",
    "microsoft yahei",
    "mingliu",
    "misans",
    "noto sans cjk",
    "noto serif cjk",
    "nsimsun",
    "pingfang",
    "pmingliu",
    "sarasa",
    "simhei",
    "simsun",
    "source han",
    "stfangsong",
    "stheiti",
    "stkaiti",
    "stsong",
    "stxihei",
    "stzhongsong",
    "wenquanyi",
    "youyuan",
    "yu gothic",
    "yu mincho",
];

// Mapping between canonical English family names and localized East Asian names
const KNOWN_CJK_ALIASES: &[(&str, &str, FontLanguage)] = &[
    (
        "Microsoft YaHei UI",
        "微软雅黑 UI",
        FontLanguage::ChineseSimplified,
    ),
    (
        "Microsoft YaHei",
        "微软雅黑",
        FontLanguage::ChineseSimplified,
    ),
    ("PingFang SC", "苹方-简", FontLanguage::ChineseSimplified),
    ("DengXian", "等线", FontLanguage::ChineseSimplified),
    ("SimHei", "黑体", FontLanguage::ChineseSimplified),
    ("SimSun", "宋体", FontLanguage::ChineseSimplified),
    ("NSimSun", "新宋体", FontLanguage::ChineseSimplified),
    ("KaiTi", "楷体", FontLanguage::ChineseSimplified),
    ("FangSong", "仿宋", FontLanguage::ChineseSimplified),
    ("YouYuan", "幼圆", FontLanguage::ChineseSimplified),
    ("LiSu", "隶书", FontLanguage::ChineseSimplified),
    ("STSong", "华文宋体", FontLanguage::ChineseSimplified),
    ("STKaiti", "华文楷体", FontLanguage::ChineseSimplified),
    ("STHeiti", "华文黑体", FontLanguage::ChineseSimplified),
    ("STFangsong", "华文仿宋", FontLanguage::ChineseSimplified),
    ("STXihei", "华文细黑", FontLanguage::ChineseSimplified),
    ("STZhongsong", "华文中宋", FontLanguage::ChineseSimplified),
    (
        "Hiragino Sans GB",
        "冬青黑体简体中文",
        FontLanguage::ChineseSimplified,
    ),
    (
        "HarmonyOS Sans SC",
        "鸿蒙黑体",
        FontLanguage::ChineseSimplified,
    ),
    (
        "Noto Sans CJK SC",
        "思源黑体",
        FontLanguage::ChineseSimplified,
    ),
    (
        "Source Han Sans SC",
        "思源黑体 SC",
        FontLanguage::ChineseSimplified,
    ),
    (
        "Source Han Sans CN",
        "思源黑体 CN",
        FontLanguage::ChineseSimplified,
    ),
    ("LXGW WenKai", "霞鹜文楷", FontLanguage::ChineseSimplified),
    (
        "WenQuanYi Micro Hei",
        "文泉驿微米黑",
        FontLanguage::ChineseSimplified,
    ),
    (
        "Microsoft JhengHei UI",
        "微軟正黑體 UI",
        FontLanguage::ChineseTraditional,
    ),
    (
        "Microsoft JhengHei",
        "微軟正黑體",
        FontLanguage::ChineseTraditional,
    ),
    ("MingLiU", "細明體", FontLanguage::ChineseTraditional),
    ("PMingLiU", "新細明體", FontLanguage::ChineseTraditional),
];

/// Runs font scanning on a background thread and populates the process-level cache.
async fn get_or_init_fonts<F>(
    cache: &OnceCell<Vec<SystemFontOption>>,
    scanner: F,
) -> Result<Vec<SystemFontOption>, String>
where
    F: FnOnce() -> Vec<SystemFontOption> + Send + 'static,
{
    let fonts = cache
        .get_or_try_init(|| async move {
            tokio::task::spawn_blocking(scanner)
                .await
                .map_err(|e| format!("failed to scan system fonts: {e}"))
        })
        .await?;
    Ok(fonts.clone())
}

/// Lists and caches locally installed system fonts on demand.
pub(crate) async fn list_system_fonts_cached() -> Result<Vec<SystemFontOption>, String> {
    get_or_init_fonts(&SYSTEM_FONTS_CACHE, scan_system_fonts).await
}

/// Enumerates installed font families via lightweight native OS APIs.
fn scan_system_fonts() -> Vec<SystemFontOption> {
    #[cfg(windows)]
    let raw_faces = scan_windows_gdi_fonts();

    #[cfg(target_os = "linux")]
    let raw_faces = scan_linux_fc_list_fonts();

    #[cfg(not(any(windows, target_os = "linux")))]
    let raw_faces = scan_unix_fallback_fonts();

    let refs: Vec<&[(String, FontLanguage)]> = raw_faces.iter().map(Vec::as_slice).collect();
    normalize_font_entries(refs)
}

/// Expands a single system font name into canonical family and localized alias pairs.
fn expand_single_family_name(
    raw_name: &str,
    cjk_lang_hint: Option<FontLanguage>,
) -> Vec<(String, FontLanguage)> {
    let trimmed = raw_name.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    for &(canonical, localized, lang) in KNOWN_CJK_ALIASES {
        if canonical.eq_ignore_ascii_case(trimmed) || localized == trimmed {
            return vec![
                (canonical.to_string(), FontLanguage::EnglishUs),
                (localized.to_string(), lang),
            ];
        }
    }
    if contains_cjk_char(trimmed) {
        return vec![(
            trimmed.to_string(),
            cjk_lang_hint.unwrap_or(FontLanguage::ChineseSimplified),
        )];
    }
    if let Some(lang) = cjk_lang_hint {
        return vec![
            (trimmed.to_string(), FontLanguage::EnglishUs),
            (trimmed.to_string(), lang),
        ];
    }
    if is_known_cjk_family(&lower) {
        return vec![
            (trimmed.to_string(), FontLanguage::EnglishUs),
            (trimmed.to_string(), FontLanguage::ChineseSimplified),
        ];
    }
    vec![(trimmed.to_string(), FontLanguage::EnglishUs)]
}

#[cfg(windows)]
#[allow(unsafe_code)]
fn scan_windows_gdi_fonts() -> Vec<Vec<(String, FontLanguage)>> {
    use std::collections::HashSet;
    use windows::Win32::{
        Foundation::LPARAM,
        Graphics::Gdi::{
            CHINESEBIG5_CHARSET, DEFAULT_CHARSET, EnumFontFamiliesExW, GB2312_CHARSET, GetDC,
            HANGEUL_CHARSET, JOHAB_CHARSET, LOGFONTW, ReleaseDC, SHIFTJIS_CHARSET, TEXTMETRICW,
        },
    };

    struct Collector {
        // Deduplicate by raw font name and charset bucket
        seen: HashSet<String>,
        faces: Vec<Vec<(String, FontLanguage)>>,
    }

    unsafe extern "system" fn enum_proc(
        lpelfe: *const LOGFONTW,
        _lpntme: *const TEXTMETRICW,
        _font_type: u32,
        lparam: LPARAM,
    ) -> i32 {
        if lpelfe.is_null() || lparam.0 == 0 {
            return 1;
        }
        // SAFETY: `EnumFontFamiliesExW` invokes this callback synchronously with a valid
        // `LOGFONTW` pointer and the `&mut Collector` pointer passed via `lparam`.
        let logfont = unsafe { &*lpelfe };
        let collector = unsafe { &mut *(lparam.0 as *mut Collector) };
        let end = logfont
            .lfFaceName
            .iter()
            .position(|&ch| ch == 0)
            .unwrap_or(logfont.lfFaceName.len());
        let raw_name = String::from_utf16_lossy(&logfont.lfFaceName[..end]);
        let trimmed = raw_name.trim();
        if trimmed.is_empty() || trimmed.starts_with('@') {
            return 1;
        }
        let charset_lang = match logfont.lfCharSet {
            GB2312_CHARSET => Some(FontLanguage::ChineseSimplified),
            CHINESEBIG5_CHARSET => Some(FontLanguage::ChineseTraditional),
            SHIFTJIS_CHARSET => Some(FontLanguage::Japanese),
            HANGEUL_CHARSET | JOHAB_CHARSET => Some(FontLanguage::Korean),
            _ => None,
        };
        let dedup_key = format!(
            "{}|{}",
            trimmed.to_ascii_lowercase(),
            u8::from(charset_lang.is_some())
        );
        if collector.seen.insert(dedup_key) {
            collector
                .faces
                .push(expand_single_family_name(trimmed, charset_lang));
        }
        1
    }

    // SAFETY: `GetDC(None)` obtains the screen device context and is released with `ReleaseDC`.
    let hdc = unsafe { GetDC(None) };
    if hdc.is_invalid() {
        return Vec::new();
    }

    let logfont = LOGFONTW {
        lfCharSet: DEFAULT_CHARSET,
        ..Default::default()
    };
    let mut collector = Collector {
        seen: HashSet::new(),
        faces: Vec::new(),
    };

    // SAFETY: `hdc` is valid, `logfont` is initialized, `enum_proc` matches `FONTENUMPROCW`,
    // and `collector` remains pinned on stack for the synchronous enumeration call.
    unsafe {
        let _ = EnumFontFamiliesExW(
            hdc,
            &logfont as *const LOGFONTW,
            Some(enum_proc),
            LPARAM(&mut collector as *mut Collector as isize),
            0,
        );
        let _ = ReleaseDC(None, hdc);
    }

    collector.faces
}

/// Maps an `fc-list` language tag to the internal language enum.
#[cfg(any(not(windows), test))]
fn map_fc_lang(raw: &str) -> FontLanguage {
    let lower = raw.trim().to_ascii_lowercase();
    if lower == "en" || lower == "en-us" {
        FontLanguage::EnglishUs
    } else if lower.starts_with("en-") {
        FontLanguage::EnglishOther
    } else if lower == "zh-cn" || lower == "zh-hans" || lower == "zh" {
        FontLanguage::ChineseSimplified
    } else if lower == "zh-sg" {
        FontLanguage::ChineseSingapore
    } else if lower == "zh-tw" || lower == "zh-hk" || lower == "zh-mo" || lower == "zh-hant" {
        FontLanguage::ChineseTraditional
    } else if lower == "ja" || lower.starts_with("ja-") {
        FontLanguage::Japanese
    } else if lower == "ko" || lower.starts_with("ko-") {
        FontLanguage::Korean
    } else {
        FontLanguage::Other
    }
}

/// Parses `fc-list : family familylang` stdout into font name pairs.
#[cfg(any(not(windows), test))]
pub(crate) fn parse_fc_list_output(output: &str) -> Vec<Vec<(String, FontLanguage)>> {
    let mut faces = Vec::new();
    for raw_line in output.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let (names_part, langs_part) = match line.split_once(":familylang=") {
            Some((n, l)) => (n, Some(l)),
            None => (line, None),
        };
        let names: Vec<&str> = names_part
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if names.is_empty() {
            continue;
        }
        let langs: Vec<FontLanguage> = langs_part
            .map(|lp| lp.split(',').map(map_fc_lang).collect())
            .unwrap_or_default();

        if names.len() == 1 {
            let mut expanded = expand_single_family_name(names[0], None);
            if let Some(&lang) = langs.first()
                && expanded.len() == 1
            {
                expanded[0].1 = lang;
            }
            if !expanded.is_empty() {
                faces.push(expanded);
            }
            continue;
        }

        let mut entries = Vec::with_capacity(names.len());
        for (idx, name) in names.into_iter().enumerate() {
            let lang = langs.get(idx).copied().unwrap_or_else(|| {
                if contains_cjk_char(name) {
                    FontLanguage::ChineseSimplified
                } else {
                    FontLanguage::EnglishUs
                }
            });
            entries.push((name.to_string(), lang));
        }
        faces.push(entries);
    }
    faces
}

#[cfg(not(windows))]
fn run_fc_list_fonts() -> Option<Vec<Vec<(String, FontLanguage)>>> {
    let output = std::process::Command::new("fc-list")
        .args([":", "family", "familylang"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let parsed = parse_fc_list_output(&text);
    (!parsed.is_empty()).then_some(parsed)
}

#[cfg(target_os = "linux")]
fn scan_linux_fc_list_fonts() -> Vec<Vec<(String, FontLanguage)>> {
    run_fc_list_fonts().unwrap_or_default()
}

#[cfg(not(any(windows, target_os = "linux")))]
fn scan_unix_fallback_fonts() -> Vec<Vec<(String, FontLanguage)>> {
    if let Some(fc_fonts) = run_fc_list_fonts() {
        return fc_fonts;
    }

    let mut dirs = vec![
        std::path::PathBuf::from("/System/Library/Fonts"),
        std::path::PathBuf::from("/System/Library/Fonts/Supplemental"),
        std::path::PathBuf::from("/Library/Fonts"),
    ];
    if let Ok(home) = std::env::var("HOME") {
        dirs.push(std::path::PathBuf::from(home).join("Library/Fonts"));
    }

    let mut faces = Vec::new();
    for dir in dirs {
        let Ok(read_dir) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            let path = entry.path();
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .map(str::to_ascii_lowercase);
            if !matches!(ext.as_deref(), Some("ttf" | "otf" | "ttc")) {
                continue;
            }
            if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                let expanded = expand_single_family_name(stem, None);
                if !expanded.is_empty() {
                    faces.push(expanded);
                }
            }
        }
    }
    faces
}

struct FamilyAccumulator {
    // Canonical CSS font family name
    family: String,
    // Best localized display label found so far and its priority
    label: Option<(u8, String)>,
    // Whether the font belongs to Chinese or East Asian scripts
    is_cjk: bool,
}

/// Checks whether a font family name is valid as a UI font candidate.
fn is_valid_family_name(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with('@') || trimmed.starts_with('.') {
        return false;
    }
    !trimmed.chars().any(|c| {
        c.is_control() || matches!(c, '"' | '\'' | ';' | '\\' | '{' | '}' | '(' | ')' | ',')
    })
}

/// Checks whether a font family is in the symbol font blocklist.
fn is_excluded_family(family_lower: &str) -> bool {
    EXCLUDED_FAMILIES.contains(&family_lower)
}

/// Checks whether a character falls in East Asian CJK, Kana, or Hangul ranges.
fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3040..=0x30FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xAC00..=0xD7AF
            | 0xF900..=0xFAFF
    )
}

/// Checks whether text contains any Chinese or East Asian characters.
fn contains_cjk_char(text: &str) -> bool {
    text.chars().any(is_cjk_char)
}

/// Checks whether a language tag represents an English variant.
fn is_english_language(lang: FontLanguage) -> bool {
    match lang {
        FontLanguage::EnglishUs => true,
        #[cfg(any(not(windows), test))]
        FontLanguage::EnglishOther => true,
        _ => false,
    }
}

/// Checks whether a language tag represents an East Asian language.
fn is_cjk_language(lang: FontLanguage) -> bool {
    match lang {
        FontLanguage::ChineseSimplified
        | FontLanguage::ChineseTraditional
        | FontLanguage::Japanese
        | FontLanguage::Korean => true,
        #[cfg(any(not(windows), test))]
        FontLanguage::ChineseSingapore => true,
        _ => false,
    }
}

/// Checks whether an English family name matches a known CJK font prefix.
fn is_known_cjk_family(family_lower: &str) -> bool {
    KNOWN_CJK_PREFIXES
        .iter()
        .any(|prefix| family_lower.starts_with(prefix))
}

/// Computes display label priority.
fn label_priority(name: &str, lang: FontLanguage) -> u8 {
    let has_cjk = contains_cjk_char(name);
    match lang {
        FontLanguage::ChineseSimplified if has_cjk => 5,
        #[cfg(any(not(windows), test))]
        FontLanguage::ChineseSingapore if has_cjk => 4,
        FontLanguage::ChineseTraditional if has_cjk => 3,
        _ if has_cjk => 2,
        FontLanguage::ChineseSimplified => 1,
        #[cfg(any(not(windows), test))]
        FontLanguage::ChineseSingapore => 1,
        _ => 0,
    }
}

/// Selects the canonical CSS font family name from a face's name entries.
fn pick_canonical_family<'a>(valid_entries: &[(&'a str, FontLanguage)]) -> Option<&'a str> {
    valid_entries
        .iter()
        .find(|(_, lang)| *lang == FontLanguage::EnglishUs)
        .or_else(|| {
            valid_entries
                .iter()
                .find(|(_, lang)| is_english_language(*lang))
        })
        .or_else(|| valid_entries.iter().find(|(name, _)| name.is_ascii()))
        .or_else(|| valid_entries.first())
        .map(|(name, _)| *name)
}

/// Normalizes, deduplicates, and sorts the font family list.
pub(crate) fn normalize_font_entries<'a>(
    faces: impl IntoIterator<Item = &'a [(String, FontLanguage)]>,
) -> Vec<SystemFontOption> {
    let mut map: HashMap<String, FamilyAccumulator> = HashMap::new();

    for face_families in faces {
        let valid_entries: Vec<(&str, FontLanguage)> = face_families
            .iter()
            .filter_map(|(name, lang)| {
                let trimmed = name.trim();
                is_valid_family_name(trimmed).then_some((trimmed, *lang))
            })
            .collect();

        let Some(canonical_family) = pick_canonical_family(&valid_entries) else {
            continue;
        };

        let family_key = canonical_family.to_ascii_lowercase();
        if is_excluded_family(&family_key) {
            continue;
        }

        let face_is_cjk = is_known_cjk_family(&family_key)
            || valid_entries
                .iter()
                .any(|(name, lang)| is_cjk_language(*lang) || contains_cjk_char(name));

        let best_face_label = valid_entries
            .iter()
            .filter_map(|(name, lang)| {
                let rank = label_priority(name, *lang);
                (rank > 0).then_some((rank, *name))
            })
            .max_by_key(|(rank, _)| *rank);

        let entry = map.entry(family_key).or_insert_with(|| FamilyAccumulator {
            family: canonical_family.to_string(),
            label: None,
            is_cjk: false,
        });

        entry.is_cjk |= face_is_cjk;

        if let Some((rank, candidate)) = best_face_label {
            let should_replace = match &entry.label {
                Some((existing_rank, _)) => rank > *existing_rank,
                None => true,
            };
            if should_replace {
                entry.label = Some((rank, candidate.to_string()));
            }
        }
    }

    let mut options: Vec<SystemFontOption> = map
        .into_values()
        .map(|acc| {
            let label = acc
                .label
                .map(|(_, text)| text)
                .unwrap_or_else(|| acc.family.clone());
            SystemFontOption {
                family: acc.family,
                label,
                is_cjk: acc.is_cjk,
            }
        })
        .collect();

    options.sort_by(|a, b| {
        let a_lower = a.family.to_ascii_lowercase();
        let b_lower = b.family.to_ascii_lowercase();
        let a_pref = PREFERRED_CJK_FAMILIES
            .iter()
            .position(|&name| name == a_lower);
        let b_pref = PREFERRED_CJK_FAMILIES
            .iter()
            .position(|&name| name == b_lower);

        (a_pref.is_none(), a_pref.unwrap_or(usize::MAX))
            .cmp(&(b_pref.is_none(), b_pref.unwrap_or(usize::MAX)))
            .then_with(|| (!a.is_cjk).cmp(&(!b.is_cjk)))
            .then_with(|| a.label.to_lowercase().cmp(&b.label.to_lowercase()))
            .then_with(|| a_lower.cmp(&b_lower))
    });

    options
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    /// Verifies weight deduplication, Simplified Chinese label priority, and vertical/symbol filtering.
    #[test]
    fn normalize_deduplicates_weights_and_filters_vertical_and_symbol_fonts() {
        let samples = [
            // Multiple weight faces of the same family collapse into one entry
            vec![
                ("Microsoft YaHei".to_string(), FontLanguage::EnglishUs),
                ("微软雅黑".to_string(), FontLanguage::ChineseSimplified),
            ],
            vec![
                ("Microsoft YaHei".to_string(), FontLanguage::EnglishUs),
                ("微軟雅黑".to_string(), FontLanguage::ChineseTraditional),
            ],
            vec![("microsoft yahei".to_string(), FontLanguage::EnglishUs)],
            // Filter out Windows vertical virtual fonts
            vec![
                ("@Microsoft YaHei".to_string(), FontLanguage::EnglishUs),
                ("@微软雅黑".to_string(), FontLanguage::ChineseSimplified),
            ],
            // Filter out hidden macOS system fonts
            vec![(".SF NS".to_string(), FontLanguage::EnglishUs)],
            // Filter out symbol and icon fonts
            vec![("Wingdings".to_string(), FontLanguage::EnglishUs)],
            vec![("Webdings".to_string(), FontLanguage::EnglishUs)],
            vec![("Symbol".to_string(), FontLanguage::EnglishUs)],
            vec![("Marlett".to_string(), FontLanguage::EnglishUs)],
            vec![("Segoe MDL2 Assets".to_string(), FontLanguage::EnglishUs)],
            // Filter out blank names and invalid characters
            vec![("   ".to_string(), FontLanguage::EnglishUs)],
            vec![("Bad\"Font".to_string(), FontLanguage::EnglishUs)],
            vec![("Bad\\Font".to_string(), FontLanguage::EnglishUs)],
            vec![("Bad{Font}".to_string(), FontLanguage::EnglishUs)],
            vec![("Bad(Font)".to_string(), FontLanguage::EnglishUs)],
            vec![("Bad,Font".to_string(), FontLanguage::EnglishUs)],
            vec![("Bad\nFont".to_string(), FontLanguage::EnglishUs)],
        ];

        let refs: Vec<&[(String, FontLanguage)]> = samples.iter().map(Vec::as_slice).collect();
        let result = normalize_font_entries(refs);

        assert_eq!(
            result,
            vec![SystemFontOption {
                family: "Microsoft YaHei".to_string(),
                label: "微软雅黑".to_string(),
                is_cjk: true,
            }]
        );
    }

    /// Verifies CJK fonts sort first and remaining fonts sort alphabetically.
    #[test]
    fn normalize_sorts_preferred_cjk_then_other_cjk_then_latin_alphabetically() {
        let samples = [
            vec![("Roboto".to_string(), FontLanguage::EnglishUs)],
            vec![("Arial".to_string(), FontLanguage::EnglishUs)],
            vec![("JetBrainsMono NF".to_string(), FontLanguage::EnglishUs)],
            vec![
                ("SimSun".to_string(), FontLanguage::EnglishUs),
                ("宋体".to_string(), FontLanguage::ChineseSimplified),
            ],
            vec![
                ("KaiTi".to_string(), FontLanguage::EnglishUs),
                ("楷体".to_string(), FontLanguage::ChineseSimplified),
            ],
            vec![
                ("CustomHan".to_string(), FontLanguage::EnglishUs),
                ("自定义黑体".to_string(), FontLanguage::ChineseSimplified),
            ],
            vec![
                ("Microsoft YaHei".to_string(), FontLanguage::EnglishUs),
                ("微软雅黑".to_string(), FontLanguage::ChineseSimplified),
            ],
        ];

        let refs: Vec<&[(String, FontLanguage)]> = samples.iter().map(Vec::as_slice).collect();
        let result = normalize_font_entries(refs);

        let families: Vec<&str> = result.iter().map(|opt| opt.family.as_str()).collect();
        assert_eq!(
            families,
            vec![
                "Microsoft YaHei",
                "SimSun",
                "KaiTi",
                "CustomHan",
                "Arial",
                "JetBrainsMono NF",
                "Roboto",
            ]
        );
        assert!(result[0].is_cjk);
        assert!(result[3].is_cjk);
        assert!(!result[4].is_cjk);
        assert_eq!(result[4].label, "Arial");
    }

    /// Verifies fallback to Traditional Chinese or English family name when Simplified Chinese is absent.
    #[test]
    fn normalize_falls_back_label_when_zh_cn_missing() {
        let samples = [
            vec![
                ("MingLiU".to_string(), FontLanguage::EnglishUs),
                ("細明體".to_string(), FontLanguage::ChineseTraditional),
            ],
            vec![("Consolas".to_string(), FontLanguage::EnglishUs)],
            vec![("仅中文名".to_string(), FontLanguage::ChineseSimplified)],
        ];

        let refs: Vec<&[(String, FontLanguage)]> = samples.iter().map(Vec::as_slice).collect();
        let result = normalize_font_entries(refs);

        let ming = result
            .iter()
            .find(|opt| opt.family == "MingLiU")
            .expect("MingLiU option");
        assert_eq!(ming.label, "細明體");
        assert!(ming.is_cjk);

        let consolas = result
            .iter()
            .find(|opt| opt.family == "Consolas")
            .expect("Consolas option");
        assert_eq!(consolas.label, "Consolas");
        assert!(!consolas.is_cjk);

        let cn_only = result
            .iter()
            .find(|opt| opt.family == "仅中文名")
            .expect("Chinese-only option");
        assert_eq!(cn_only.label, "仅中文名");
        assert!(cn_only.is_cjk);
    }

    /// Verifies Chinese font alias merging and Linux fc-list output parsing.
    #[test]
    fn alias_expansion_and_fc_list_parsing_merge_localized_families() {
        let raw_samples = [
            expand_single_family_name("微软雅黑", Some(FontLanguage::ChineseSimplified)),
            expand_single_family_name("Microsoft YaHei", Some(FontLanguage::ChineseSimplified)),
            expand_single_family_name("Segoe UI", None),
        ];
        let refs: Vec<&[(String, FontLanguage)]> = raw_samples.iter().map(Vec::as_slice).collect();
        let normalized = normalize_font_entries(refs);
        assert_eq!(
            normalized,
            vec![
                SystemFontOption {
                    family: "Microsoft YaHei".to_string(),
                    label: "微软雅黑".to_string(),
                    is_cjk: true,
                },
                SystemFontOption {
                    family: "Segoe UI".to_string(),
                    label: "Segoe UI".to_string(),
                    is_cjk: false,
                },
            ]
        );

        let fc_sample = "\
Noto Sans CJK SC,思源黑体:familylang=en,zh-cn
DejaVu Sans:familylang=en
Wingdings:familylang=en
";
        let fc_faces = parse_fc_list_output(fc_sample);
        let fc_refs: Vec<&[(String, FontLanguage)]> = fc_faces.iter().map(Vec::as_slice).collect();
        let fc_res = normalize_font_entries(fc_refs);
        assert_eq!(
            fc_res,
            vec![
                SystemFontOption {
                    family: "Noto Sans CJK SC".to_string(),
                    label: "思源黑体".to_string(),
                    is_cjk: true,
                },
                SystemFontOption {
                    family: "DejaVu Sans".to_string(),
                    label: "DejaVu Sans".to_string(),
                    is_cjk: false,
                },
            ]
        );
    }

    /// Verifies Windows native GDI font enumeration is non-empty and excludes symbol fonts.
    #[cfg(windows)]
    #[test]
    fn windows_gdi_font_scan_returns_normalized_system_fonts() {
        let fonts = scan_system_fonts();
        assert!(!fonts.is_empty(), "expected installed Windows system fonts");
        assert!(
            !fonts
                .iter()
                .any(|f| f.family.starts_with('@') || f.family.eq_ignore_ascii_case("Wingdings")),
            "vertical or excluded symbol font leaked into scan result"
        );
        if let Some(segoe) = fonts
            .iter()
            .find(|f| f.family.eq_ignore_ascii_case("Segoe UI"))
        {
            assert!(!segoe.is_cjk, "Segoe UI should not be marked as CJK");
        }
        if let Some(yahei) = fonts
            .iter()
            .find(|f| f.family.eq_ignore_ascii_case("Microsoft YaHei"))
        {
            assert!(yahei.is_cjk);
            assert_eq!(yahei.label, "微软雅黑");
        }
    }

    /// Verifies concurrent first scans deduplicate and subsequent calls hit cache.
    #[tokio::test]
    async fn cache_deduplicates_concurrent_scans_and_reuses_result() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };

        let cache = Arc::new(OnceCell::new());
        let scan_count = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();

        for _ in 0..4 {
            let cache_clone = Arc::clone(&cache);
            let counter = Arc::clone(&scan_count);
            handles.push(tokio::spawn(async move {
                get_or_init_fonts(&cache_clone, move || {
                    counter.fetch_add(1, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(30));
                    vec![SystemFontOption {
                        family: "Microsoft YaHei".to_string(),
                        label: "微软雅黑".to_string(),
                        is_cjk: true,
                    }]
                })
                .await
            }));
        }

        for handle in handles {
            let fonts = handle.await.expect("join task").expect("load cached fonts");
            assert_eq!(fonts.len(), 1);
            assert_eq!(fonts[0].family, "Microsoft YaHei");
        }
        assert_eq!(scan_count.load(Ordering::SeqCst), 1);

        let cached = get_or_init_fonts(&cache, {
            let counter = Arc::clone(&scan_count);
            move || {
                counter.fetch_add(1, Ordering::SeqCst);
                Vec::new()
            }
        })
        .await
        .expect("reuse cached fonts");
        assert_eq!(cached.len(), 1);
        assert_eq!(scan_count.load(Ordering::SeqCst), 1);
    }
}
