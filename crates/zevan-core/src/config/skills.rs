//! Global skill library configuration, retention limits, and safe directory validation.

use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{ZevanError, ZevanResult};

use super::manifest::deserialize_optional_trimmed;

/// Default maximum number of historical version snapshots retained per skill.
const DEFAULT_MAX_VERSIONS_PER_SKILL: usize = 20;

fn has_windows_drive_prefix_raw(raw: &str) -> bool {
    let b = raw.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

pub(super) fn join_tilde_subpath(home: &Path, raw: &str) -> ZevanResult<PathBuf> {
    if raw == "~" {
        return Err(ZevanError::Validation(
            "skills.storeDir cannot point directly to the home directory".into(),
        ));
    }
    let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix(r"~\")) else {
        return Err(ZevanError::Validation(
            "skills.storeDir must start with `~/` when using tilde expansion".into(),
        ));
    };
    if rest.is_empty()
        || rest.starts_with('/')
        || rest.starts_with('\\')
        || has_windows_drive_prefix_raw(rest)
    {
        return Err(ZevanError::Validation(format!(
            "skills.storeDir has invalid tilde path `{raw}`"
        )));
    }
    let mut joined = home.to_path_buf();
    let mut pushed = false;
    for comp in Path::new(rest).components() {
        match comp {
            Component::Normal(seg) => {
                joined.push(seg);
                pushed = true;
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(ZevanError::Validation(format!(
                    "skills.storeDir contains invalid path segments in `{raw}`"
                )));
            }
        }
    }
    if !pushed {
        return Err(ZevanError::Validation(
            "skills.storeDir cannot point directly to the home directory".into(),
        ));
    }
    Ok(joined)
}

/// Default installation strategy for managed skills.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum SkillInstallMode {
    #[default]
    Link,
    Copy,
}

/// Global preferences for skill library storage, install defaults, retention, and project Git ignore behavior.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SkillsConfig {
    #[serde(default = "default_skill_install_mode")]
    pub default_install_mode: SkillInstallMode,
    #[serde(
        default,
        deserialize_with = "deserialize_optional_trimmed",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(test, ts(optional = nullable))]
    pub store_dir: Option<String>,
    #[serde(default = "default_git_exclude")]
    pub git_exclude: bool,
    #[serde(default = "default_max_versions_per_skill")]
    pub max_versions_per_skill: usize,
}

impl SkillsConfig {
    /// Validates skill retention cap and `skills.storeDir`, preventing tilde hijacking, traversal, and protected directories.
    pub fn validate(&self, data_root: Option<&Path>) -> ZevanResult<()> {
        if !matches!(self.max_versions_per_skill, 10 | 20 | 50) {
            return Err(ZevanError::Validation(
                "skills.maxVersionsPerSkill must be one of 10, 20, or 50".into(),
            ));
        }
        let Some(ref raw) = self.store_dir else {
            return Ok(());
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        if trimmed.contains('\0') {
            return Err(ZevanError::Validation(
                "skills.storeDir contains invalid null byte".into(),
            ));
        }
        let home_dir = dirs::home_dir();
        let resolved = if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with(r"~\")
        {
            let home = home_dir
                .as_deref()
                .ok_or_else(|| ZevanError::Validation("unable to resolve home directory".into()))?;
            join_tilde_subpath(home, trimmed)?
        } else {
            let p = Path::new(trimmed);
            if p.components().any(|c| matches!(c, Component::ParentDir)) {
                return Err(ZevanError::Validation(
                    "skills.storeDir cannot contain parent traversal (`..`)".into(),
                ));
            }
            if !p.is_absolute() {
                return Err(ZevanError::Validation(
                    "skills.storeDir must be an absolute path or start with `~/`".into(),
                ));
            }
            p.to_path_buf()
        };
        crate::skills::fs_util::validate_safe_managed_dir(
            &resolved,
            home_dir.as_deref(),
            data_root,
        )?;
        Ok(())
    }
}

fn default_skill_install_mode() -> SkillInstallMode {
    SkillInstallMode::Link
}

fn default_git_exclude() -> bool {
    true
}

fn default_max_versions_per_skill() -> usize {
    DEFAULT_MAX_VERSIONS_PER_SKILL
}

impl Default for SkillsConfig {
    fn default() -> Self {
        Self {
            default_install_mode: default_skill_install_mode(),
            store_dir: None,
            git_exclude: default_git_exclude(),
            max_versions_per_skill: default_max_versions_per_skill(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn max_versions_per_skill_defaults_to_20_and_validates_allowed_tiers() {
        let def = SkillsConfig::default();
        assert_eq!(def.max_versions_per_skill, 20);
        assert!(def.validate(None).is_ok());

        let legacy: SkillsConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(legacy.max_versions_per_skill, 20);
        assert!(legacy.validate(None).is_ok());

        for allowed in [10usize, 20, 50] {
            let cfg = SkillsConfig {
                max_versions_per_skill: allowed,
                ..SkillsConfig::default()
            };
            assert!(
                cfg.validate(None).is_ok(),
                "expected {allowed} to be accepted"
            );
        }

        for invalid in [0usize, 1, 5, 15, 25, 49, 51, 100] {
            let cfg = SkillsConfig {
                max_versions_per_skill: invalid,
                ..SkillsConfig::default()
            };
            assert!(
                cfg.validate(None).is_err(),
                "expected {invalid} to be rejected"
            );
        }
    }
}
