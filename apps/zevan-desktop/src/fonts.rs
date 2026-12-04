//! 本机系统字体扫描、归一化与缓存模块

use std::{collections::HashMap, time::Duration};

use fontdb::Language;
use serde::Serialize;
use tokio::sync::OnceCell;

/// 本机系统字体选项
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFontOption {
    // CSS 规范字体族名
    pub family: String,
    // 优先简体中文展示名称
    pub label: String,
    // 是否为中文或东亚字体
    pub is_cjk: bool,
}

static SYSTEM_FONTS_CACHE: OnceCell<Vec<SystemFontOption>> = OnceCell::const_new();
const WARMUP_DELAY: Duration = Duration::from_millis(800);

// 常见符号与图标字体黑名单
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

// 常用中文字体置顶顺序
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

// 常见东亚字体族前缀关键字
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

/// 在后台线程执行扫描并写入进程级缓存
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
                .map_err(|e| format!("扫描系统字体失败: {e}"))
        })
        .await?;
    Ok(fonts.clone())
}

/// 读取并缓存本机已安装系统字体列表
pub async fn list_system_fonts_cached() -> Result<Vec<SystemFontOption>, String> {
    get_or_init_fonts(&SYSTEM_FONTS_CACHE, scan_system_fonts).await
}

/// 延迟在后台预热系统字体缓存
pub fn warmup_system_fonts() {
    tauri::async_runtime::spawn(async {
        tokio::time::sleep(WARMUP_DELAY).await;
        let _ = list_system_fonts_cached().await;
    });
}

/// 扫描操作系统字体目录并提取去重后的字体族
fn scan_system_fonts() -> Vec<SystemFontOption> {
    let mut db = fontdb::Database::new();
    db.load_system_fonts();
    normalize_font_entries(db.faces().map(|face| face.families.as_slice()))
}

struct FamilyAccumulator {
    // CSS 规范字体族名
    family: String,
    // 当前最佳本地化名称及优先级
    label: Option<(u8, String)>,
    // 是否属于中文或东亚字体
    is_cjk: bool,
}

/// 校验字体族名称是否适合作为界面字体候选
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

/// 判断字体族是否在符号字体黑名单中
fn is_excluded_family(family_lower: &str) -> bool {
    EXCLUDED_FAMILIES.contains(&family_lower)
}

/// 判断字符是否属于东亚表意或假名谚文区间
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

/// 判断文本是否包含中文或东亚文字
fn contains_cjk_char(text: &str) -> bool {
    text.chars().any(is_cjk_char)
}

/// 判断语言标签是否属于英语变体
fn is_english_language(lang: Language) -> bool {
    matches!(
        lang,
        Language::English_UnitedStates
            | Language::English_UnitedKingdom
            | Language::English_Australia
            | Language::English_Canada
            | Language::English_India
            | Language::English_Ireland
            | Language::English_NewZealand
            | Language::English_Singapore
            | Language::English_SouthAfrica
    )
}

/// 判断语言标签是否属于东亚语言
fn is_cjk_language(lang: Language) -> bool {
    matches!(
        lang,
        Language::Chinese_PeoplesRepublicOfChina
            | Language::Chinese_Singapore
            | Language::Chinese_Taiwan
            | Language::Chinese_HongKongSAR
            | Language::Chinese_MacaoSAR
            | Language::Japanese_Japan
            | Language::Korean_Korea
    )
}

/// 判断英文族名是否命中常见中文字体前缀
fn is_known_cjk_family(family_lower: &str) -> bool {
    KNOWN_CJK_PREFIXES
        .iter()
        .any(|prefix| family_lower.starts_with(prefix))
}

/// 计算展示名称优先级
fn label_priority(name: &str, lang: Language) -> u8 {
    let has_cjk = contains_cjk_char(name);
    match lang {
        Language::Chinese_PeoplesRepublicOfChina if has_cjk => 5,
        Language::Chinese_Singapore if has_cjk => 4,
        Language::Chinese_Taiwan | Language::Chinese_HongKongSAR | Language::Chinese_MacaoSAR
            if has_cjk =>
        {
            3
        }
        _ if has_cjk => 2,
        Language::Chinese_PeoplesRepublicOfChina | Language::Chinese_Singapore => 1,
        _ => 0,
    }
}

/// 从单个字面的名称表中挑选 CSS 规范字体族名
fn pick_canonical_family<'a>(valid_entries: &[(&'a str, Language)]) -> Option<&'a str> {
    valid_entries
        .iter()
        .find(|(_, lang)| *lang == Language::English_UnitedStates)
        .or_else(|| {
            valid_entries
                .iter()
                .find(|(_, lang)| is_english_language(*lang))
        })
        .or_else(|| valid_entries.iter().find(|(name, _)| name.is_ascii()))
        .or_else(|| valid_entries.first())
        .map(|(name, _)| *name)
}

/// 归一化、去重并排序字体族列表
pub(crate) fn normalize_font_entries<'a>(
    faces: impl IntoIterator<Item = &'a [(String, Language)]>,
) -> Vec<SystemFontOption> {
    let mut map: HashMap<String, FamilyAccumulator> = HashMap::new();

    for face_families in faces {
        let valid_entries: Vec<(&str, Language)> = face_families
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
    use super::*;

    /// 校验多字重去重、简体中文名称优先与竖排符号字体过滤
    #[test]
    fn normalize_deduplicates_weights_and_filters_vertical_and_symbol_fonts() {
        let samples = [
            // 同一字体族的多个字重面应合并为一条
            vec![
                (
                    "Microsoft YaHei".to_string(),
                    Language::English_UnitedStates,
                ),
                (
                    "微软雅黑".to_string(),
                    Language::Chinese_PeoplesRepublicOfChina,
                ),
            ],
            vec![
                (
                    "Microsoft YaHei".to_string(),
                    Language::English_UnitedStates,
                ),
                ("微軟雅黑".to_string(), Language::Chinese_Taiwan),
            ],
            vec![(
                "microsoft yahei".to_string(),
                Language::English_UnitedStates,
            )],
            // Windows 竖排虚拟字体应被过滤
            vec![
                (
                    "@Microsoft YaHei".to_string(),
                    Language::English_UnitedStates,
                ),
                (
                    "@微软雅黑".to_string(),
                    Language::Chinese_PeoplesRepublicOfChina,
                ),
            ],
            // macOS 隐藏系统字体应被过滤
            vec![(".SF NS".to_string(), Language::English_UnitedStates)],
            // 符号与图标字体应被过滤
            vec![("Wingdings".to_string(), Language::English_UnitedStates)],
            vec![("Webdings".to_string(), Language::English_UnitedStates)],
            vec![("Symbol".to_string(), Language::English_UnitedStates)],
            vec![("Marlett".to_string(), Language::English_UnitedStates)],
            vec![(
                "Segoe MDL2 Assets".to_string(),
                Language::English_UnitedStates,
            )],
            // 空名称与非法字符应被过滤
            vec![("   ".to_string(), Language::English_UnitedStates)],
            vec![("Bad\"Font".to_string(), Language::English_UnitedStates)],
            vec![("Bad\\Font".to_string(), Language::English_UnitedStates)],
            vec![("Bad{Font}".to_string(), Language::English_UnitedStates)],
            vec![("Bad(Font)".to_string(), Language::English_UnitedStates)],
            vec![("Bad,Font".to_string(), Language::English_UnitedStates)],
            vec![("Bad\nFont".to_string(), Language::English_UnitedStates)],
        ];

        let refs: Vec<&[(String, Language)]> = samples.iter().map(Vec::as_slice).collect();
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

    /// 校验中文字体优先排序与其余字体字母序排列
    #[test]
    fn normalize_sorts_preferred_cjk_then_other_cjk_then_latin_alphabetically() {
        let samples = [
            vec![("Roboto".to_string(), Language::English_UnitedStates)],
            vec![("Arial".to_string(), Language::English_UnitedStates)],
            vec![(
                "JetBrainsMono NF".to_string(),
                Language::English_UnitedStates,
            )],
            vec![
                ("SimSun".to_string(), Language::English_UnitedStates),
                ("宋体".to_string(), Language::Chinese_PeoplesRepublicOfChina),
            ],
            vec![
                ("KaiTi".to_string(), Language::English_UnitedStates),
                ("楷体".to_string(), Language::Chinese_PeoplesRepublicOfChina),
            ],
            vec![
                ("CustomHan".to_string(), Language::English_UnitedStates),
                (
                    "自定义黑体".to_string(),
                    Language::Chinese_PeoplesRepublicOfChina,
                ),
            ],
            vec![
                (
                    "Microsoft YaHei".to_string(),
                    Language::English_UnitedStates,
                ),
                (
                    "微软雅黑".to_string(),
                    Language::Chinese_PeoplesRepublicOfChina,
                ),
            ],
        ];

        let refs: Vec<&[(String, Language)]> = samples.iter().map(Vec::as_slice).collect();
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

    /// 校验无简体中文名时回退繁体中文或英文族名
    #[test]
    fn normalize_falls_back_label_when_zh_cn_missing() {
        let samples = [
            vec![
                ("MingLiU".to_string(), Language::English_UnitedStates),
                ("細明體".to_string(), Language::Chinese_Taiwan),
            ],
            vec![("Consolas".to_string(), Language::English_UnitedStates)],
            vec![(
                "仅中文名".to_string(),
                Language::Chinese_PeoplesRepublicOfChina,
            )],
        ];

        let refs: Vec<&[(String, Language)]> = samples.iter().map(Vec::as_slice).collect();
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

    /// 校验并发首次扫描去重且后续调用命中缓存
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
