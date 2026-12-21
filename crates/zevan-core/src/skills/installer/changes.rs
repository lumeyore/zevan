//! Tracks reversible filesystem and Git exclude changes for skill installers

use std::{
    fs,
    path::{Path, PathBuf},
};

use crate::{
    error::{ZevanError, ZevanResult},
    secret::generate_uuid_v4,
    skills::{
        fs_links::{assert_not_category_dir, remove_managed_target},
        git_exclude::GitExcludeChange,
    },
};

/// Tracks filesystem changes until the installation record has been committed
#[derive(Default)]
pub(crate) struct InstallChanges {
    pub(super) moved: Vec<(PathBuf, PathBuf)>,
    pub(super) created: Option<PathBuf>,
    pub(super) excludes: Vec<GitExcludeChange>,
}

impl InstallChanges {
    /// Moves an existing leaf to a sibling path so a later failure can restore it
    pub(crate) fn move_aside(&mut self, path: &Path) -> ZevanResult<()> {
        self.stage_path(path, true)
    }

    /// Allows legacy nested payloads only when staging a library container.
    pub(in crate::skills) fn stage_path(&mut self, path: &Path, leaf: bool) -> ZevanResult<()> {
        match fs::symlink_metadata(path) {
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err.into()),
        }
        if leaf {
            assert_not_category_dir(path)?;
        }
        let backup = path.with_file_name(format!(".zevan-install-{}", generate_uuid_v4()));
        fs::rename(path, &backup)?;
        self.moved.push((path.to_path_buf(), backup));
        Ok(())
    }

    /// Stages the previous target and records its replacement for rollback.
    pub(crate) fn replace_path(&mut self, path: &Path) -> ZevanResult<()> {
        self.move_aside(path)?;
        self.created = Some(path.to_owned());
        Ok(())
    }

    /// Removes partial writes and restores preserved entries when the operation fails
    pub(crate) fn finish<T>(self, result: ZevanResult<T>) -> ZevanResult<T> {
        let Err(err) = result else {
            for (_, backup) in self.moved {
                if let Err(err) = remove_managed_target(&backup) {
                    tracing::warn!(
                        %err,
                        path = %backup.display(),
                        "failed to remove superseded skill install"
                    );
                }
            }
            return result;
        };
        let mut failures = Vec::new();
        if let Some(path) = self.created
            && let Err(err) = remove_managed_target(&path)
        {
            failures.push(format!("remove `{}`: {err}", path.display()));
        }
        for (path, backup) in self.moved.into_iter().rev() {
            if let Err(err) = fs::rename(&backup, &path) {
                failures.push(format!(
                    "restore `{}` from `{}`: {err}",
                    path.display(),
                    backup.display()
                ));
            }
        }
        for change in self.excludes.into_iter().rev() {
            if let Err(err) = change.rollback() {
                failures.push(err.to_string());
            }
        }
        if failures.is_empty() {
            Err(err)
        } else {
            Err(ZevanError::Internal(format!(
                "{err}; skill target rollback failed: {}",
                failures.join("; ")
            )))
        }
    }
}
