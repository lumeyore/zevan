//! UI language contracts, BCP-47 locale normalization, and zero-dependency OS locale detection.

use serde::{Deserialize, Serialize};

/// User-configured UI language preference persisted in `config.json`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum UiLanguage {
    #[default]
    #[serde(rename = "system")]
    System,
    #[serde(rename = "en")]
    En,
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "zh-TW")]
    ZhTw,
    #[serde(rename = "ja")]
    Ja,
    #[serde(rename = "ko")]
    Ko,
    #[serde(rename = "de")]
    De,
    #[serde(rename = "fr")]
    Fr,
    #[serde(rename = "es")]
    Es,
}

impl UiLanguage {
    /// Returns the canonical serialized language identifier.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::En => "en",
            Self::ZhCn => "zh-CN",
            Self::ZhTw => "zh-TW",
            Self::Ja => "ja",
            Self::Ko => "ko",
            Self::De => "de",
            Self::Fr => "fr",
            Self::Es => "es",
        }
    }

    /// Resolves this preference into a concrete supported locale using the live OS locale.
    pub fn resolve(self) -> ResolvedLanguage {
        self.resolve_with(detect_system_locale)
    }

    /// Resolves this preference using a caller-supplied system locale detector.
    pub fn resolve_with<F>(self, detect: F) -> ResolvedLanguage
    where
        F: FnOnce() -> ResolvedLanguage,
    {
        match self {
            Self::System => detect(),
            Self::En => ResolvedLanguage::En,
            Self::ZhCn => ResolvedLanguage::ZhCn,
            Self::ZhTw => ResolvedLanguage::ZhTw,
            Self::Ja => ResolvedLanguage::Ja,
            Self::Ko => ResolvedLanguage::Ko,
            Self::De => ResolvedLanguage::De,
            Self::Fr => ResolvedLanguage::Fr,
            Self::Es => ResolvedLanguage::Es,
        }
    }
}

/// Concrete resolved UI language (one of the 8 supported BCP-47 locales).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum ResolvedLanguage {
    #[serde(rename = "en")]
    En,
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "zh-TW")]
    ZhTw,
    #[serde(rename = "ja")]
    Ja,
    #[serde(rename = "ko")]
    Ko,
    #[serde(rename = "de")]
    De,
    #[serde(rename = "fr")]
    Fr,
    #[serde(rename = "es")]
    Es,
}

impl ResolvedLanguage {
    /// All 8 supported concrete UI locales in canonical order.
    pub const ALL: [Self; 8] = [
        Self::En,
        Self::ZhCn,
        Self::ZhTw,
        Self::Ja,
        Self::Ko,
        Self::De,
        Self::Fr,
        Self::Es,
    ];

    /// Returns the canonical BCP-47 tag for this locale.
    pub const fn as_bcp47(self) -> &'static str {
        match self {
            Self::En => "en",
            Self::ZhCn => "zh-CN",
            Self::ZhTw => "zh-TW",
            Self::Ja => "ja",
            Self::Ko => "ko",
            Self::De => "de",
            Self::Fr => "fr",
            Self::Es => "es",
        }
    }
}

/// Normalizes an arbitrary POSIX or BCP-47 locale string into a supported [`ResolvedLanguage`].
pub fn normalize_locale(raw: &str) -> ResolvedLanguage {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return ResolvedLanguage::En;
    }

    // Strip `.charset` (e.g. `.UTF-8`) and `@modifier` (e.g. `@euro`) suffixes in either order.
    let base = trimmed
        .split(['.', '@'])
        .next()
        .map(str::trim)
        .unwrap_or("");
    if base.is_empty() {
        return ResolvedLanguage::En;
    }

    let normalized = base.replace('_', "-").to_ascii_lowercase();
    if normalized == "c" || normalized == "posix" {
        return ResolvedLanguage::En;
    }

    let mut subtags = normalized.split('-').filter(|s| !s.is_empty());
    let Some(primary) = subtags.next() else {
        return ResolvedLanguage::En;
    };

    match primary {
        "zh" => {
            if subtags.any(|tag| matches!(tag, "hant" | "tw" | "hk" | "mo")) {
                ResolvedLanguage::ZhTw
            } else {
                ResolvedLanguage::ZhCn
            }
        }
        "ja" => ResolvedLanguage::Ja,
        "ko" => ResolvedLanguage::Ko,
        "de" => ResolvedLanguage::De,
        "fr" => ResolvedLanguage::Fr,
        "es" => ResolvedLanguage::Es,
        "en" => ResolvedLanguage::En,
        _ => ResolvedLanguage::En,
    }
}

/// Reads the first non-empty POSIX locale environment variable (`LC_ALL`, `LC_MESSAGES`, `LANG`).
fn detect_locale_from_env<F>(mut get_var: F) -> Option<ResolvedLanguage>
where
    F: FnMut(&str) -> Option<String>,
{
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Some(raw) = get_var(key)
            && !raw.trim().is_empty()
        {
            return Some(normalize_locale(&raw));
        }
    }
    None
}

/// Reads the user's preferred Windows locale from HKCU registry keys without `unsafe` FFI.
#[cfg(windows)]
fn read_windows_registry_locale() -> Option<String> {
    use winreg::{
        RegKey,
        enums::{HKEY_CURRENT_USER, KEY_READ},
    };

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);

    // 1. User-selected Windows Display Language (REG_MULTI_SZ)
    if let Ok(key) = hkcu.open_subkey_with_flags(r"Control Panel\Desktop", KEY_READ)
        && let Ok(langs) = key.get_value::<Vec<String>, _>("PreferredUILanguages")
        && let Some(first) = langs
            .into_iter()
            .map(|s| s.trim().to_string())
            .find(|s| !s.is_empty())
    {
        return Some(first);
    }

    // 2. User default locale name (REG_SZ, backing store of GetUserDefaultLocaleName)
    if let Ok(key) = hkcu.open_subkey_with_flags(r"Control Panel\International", KEY_READ)
        && let Ok(locale) = key.get_value::<String, _>("LocaleName")
    {
        let trimmed = locale.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }

    // 3. Cached machine display language fallback (REG_MULTI_SZ)
    if let Ok(key) = hkcu.open_subkey_with_flags(r"Control Panel\Desktop\MuiCached", KEY_READ)
        && let Ok(langs) = key.get_value::<Vec<String>, _>("MachinePreferredUILanguages")
        && let Some(first) = langs
            .into_iter()
            .map(|s| s.trim().to_string())
            .find(|s| !s.is_empty())
    {
        return Some(first);
    }

    None
}

/// Extracts the first locale tag from macOS `defaults read -g AppleLanguages` output.
#[cfg(any(target_os = "macos", test))]
fn parse_macos_apple_languages(output: &str) -> Option<String> {
    for line in output.lines() {
        let cleaned = line
            .trim()
            .trim_matches(|c| matches!(c, '(' | ')' | ',' | '"' | '\'' | ';'))
            .trim();
        if !cleaned.is_empty() {
            return Some(cleaned.to_string());
        }
    }
    None
}

/// Reads macOS global locale preferences once when POSIX locale environment variables are absent.
#[cfg(target_os = "macos")]
fn read_macos_defaults_locale() -> Option<String> {
    use std::{process::Command, sync::OnceLock};

    static MACOS_LOCALE_CACHE: OnceLock<Option<String>> = OnceLock::new();
    MACOS_LOCALE_CACHE
        .get_or_init(|| {
            if let Ok(out) = Command::new("defaults")
                .args(["read", "-g", "AppleLanguages"])
                .output()
                && out.status.success()
                && let Some(first) =
                    parse_macos_apple_languages(&String::from_utf8_lossy(&out.stdout))
            {
                return Some(first);
            }
            if let Ok(out) = Command::new("defaults")
                .args(["read", "-g", "AppleLocale"])
                .output()
                && out.status.success()
            {
                let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !text.is_empty() {
                    return Some(text);
                }
            }
            None
        })
        .clone()
}

/// Detects the native OS locale and normalizes it into a supported [`ResolvedLanguage`].
pub fn detect_system_locale() -> ResolvedLanguage {
    #[cfg(windows)]
    {
        if let Some(raw) = read_windows_registry_locale() {
            return normalize_locale(&raw);
        }
        detect_locale_from_env(|key| std::env::var(key).ok()).unwrap_or(ResolvedLanguage::En)
    }

    #[cfg(not(windows))]
    {
        if let Some(lang) = detect_locale_from_env(|key| std::env::var(key).ok()) {
            return lang;
        }
        #[cfg(target_os = "macos")]
        if let Some(raw) = read_macos_defaults_locale() {
            return normalize_locale(&raw);
        }
        ResolvedLanguage::En
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_locale_covers_all_boundary_inputs() {
        let cases = [
            ("zh-CN", ResolvedLanguage::ZhCn),
            ("zh-Hans-CN", ResolvedLanguage::ZhCn),
            ("zh-SG", ResolvedLanguage::ZhCn),
            ("zh", ResolvedLanguage::ZhCn),
            ("zh-TW", ResolvedLanguage::ZhTw),
            ("zh-Hant-HK", ResolvedLanguage::ZhTw),
            ("zh-Hant", ResolvedLanguage::ZhTw),
            ("zh-HK", ResolvedLanguage::ZhTw),
            ("zh-MO", ResolvedLanguage::ZhTw),
            ("ja-JP", ResolvedLanguage::Ja),
            ("ko-KR", ResolvedLanguage::Ko),
            ("de-AT", ResolvedLanguage::De),
            ("de-CH", ResolvedLanguage::De),
            ("fr-CA", ResolvedLanguage::Fr),
            ("es-419", ResolvedLanguage::Es),
            ("es-MX", ResolvedLanguage::Es),
            ("en-GB", ResolvedLanguage::En),
            ("ru-RU", ResolvedLanguage::En),
            ("pt-BR", ResolvedLanguage::En),
            ("zh_CN.UTF-8", ResolvedLanguage::ZhCn),
            ("zh_TW.UTF-8", ResolvedLanguage::ZhTw),
            ("de_DE.UTF-8@euro", ResolvedLanguage::De),
            ("fr_FR@euro", ResolvedLanguage::Fr),
            ("C", ResolvedLanguage::En),
            ("POSIX", ResolvedLanguage::En),
            ("C.UTF-8", ResolvedLanguage::En),
            ("", ResolvedLanguage::En),
            ("   ", ResolvedLanguage::En),
        ];

        for (raw, expected) in cases {
            assert_eq!(
                normalize_locale(raw),
                expected,
                "unexpected locale normalization for `{raw}`"
            );
        }
    }

    #[test]
    fn env_locale_precedence_follows_lc_all_lc_messages_lang() {
        let from_lc_all = detect_locale_from_env(|k| match k {
            "LC_ALL" => Some("ja_JP.UTF-8".into()),
            "LC_MESSAGES" => Some("de_DE.UTF-8".into()),
            "LANG" => Some("fr_FR.UTF-8".into()),
            _ => None,
        });
        assert_eq!(from_lc_all, Some(ResolvedLanguage::Ja));

        let from_lc_messages = detect_locale_from_env(|k| match k {
            "LC_ALL" => Some("   ".into()),
            "LC_MESSAGES" => Some("ko_KR.UTF-8".into()),
            "LANG" => Some("zh_CN.UTF-8".into()),
            _ => None,
        });
        assert_eq!(from_lc_messages, Some(ResolvedLanguage::Ko));

        let from_lang = detect_locale_from_env(|k| match k {
            "LANG" => Some("es_MX.UTF-8".into()),
            _ => None,
        });
        assert_eq!(from_lang, Some(ResolvedLanguage::Es));

        let none = detect_locale_from_env(|_| None);
        assert_eq!(none, None);
    }

    #[test]
    fn parse_macos_apple_languages_extracts_first_tag() {
        let sample = "(\n    \"zh-Hant-TW\",\n    \"en-US\"\n)\n";
        assert_eq!(
            parse_macos_apple_languages(sample).as_deref(),
            Some("zh-Hant-TW")
        );
        assert_eq!(
            normalize_locale(parse_macos_apple_languages(sample).as_deref().unwrap()),
            ResolvedLanguage::ZhTw
        );
        assert_eq!(parse_macos_apple_languages("(\n)\n"), None);
    }

    #[test]
    fn ui_language_serde_roundtrip_and_invalid_rejection() {
        assert_eq!(UiLanguage::default(), UiLanguage::System);

        let all = [
            (UiLanguage::System, "\"system\""),
            (UiLanguage::En, "\"en\""),
            (UiLanguage::ZhCn, "\"zh-CN\""),
            (UiLanguage::ZhTw, "\"zh-TW\""),
            (UiLanguage::Ja, "\"ja\""),
            (UiLanguage::Ko, "\"ko\""),
            (UiLanguage::De, "\"de\""),
            (UiLanguage::Fr, "\"fr\""),
            (UiLanguage::Es, "\"es\""),
        ];
        for (variant, expected_json) in all {
            assert_eq!(serde_json::to_string(&variant).unwrap(), expected_json);
            let parsed: UiLanguage = serde_json::from_str(expected_json).unwrap();
            assert_eq!(parsed, variant);
            assert_eq!(format!("\"{}\"", variant.as_str()), expected_json);
        }

        for invalid in [
            "\"\"",
            "\"zh_CN\"",
            "\"zh-cn\"",
            "\"en-US\"",
            "\"pt-BR\"",
            "\"invalid\"",
            "123",
        ] {
            assert!(
                serde_json::from_str::<UiLanguage>(invalid).is_err(),
                "invalid UiLanguage payload `{invalid}` must be rejected"
            );
        }
    }

    #[test]
    fn ui_language_resolve_with_delegates_only_for_system() {
        assert_eq!(
            UiLanguage::System.resolve_with(|| ResolvedLanguage::Fr),
            ResolvedLanguage::Fr
        );
        for lang in ResolvedLanguage::ALL {
            let ui = serde_json::from_str::<UiLanguage>(&format!("\"{}\"", lang.as_bcp47()))
                .expect("resolved bcp47 must be valid UiLanguage");
            assert_eq!(ui.resolve_with(|| ResolvedLanguage::Es), lang);
        }
    }
}
