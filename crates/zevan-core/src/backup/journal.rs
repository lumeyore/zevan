//! Compensate only successful writes whose revisions still belong to this import.
use crate::{
    config::sha256_hex,
    config_io::{acquire_path_lock, atomic_write, save_locked},
    error::{ZevanError, ZevanResult},
};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Default)]
pub(crate) struct Journal(Vec<(PathBuf, Option<Vec<u8>>, String)>, Vec<PathBuf>);

impl Journal {
    pub(crate) fn save<T: serde::Serialize>(
        &mut self,
        path: &Path,
        backups: &Path,
        prefix: &str,
        revision: Option<&str>,
        value: &T,
    ) -> ZevanResult<()> {
        let lock = acquire_path_lock(path);
        let _guard = lock.lock();
        let before = match fs::read(path) {
            Ok(bytes) if Some(sha256_hex(&bytes).as_str()) == revision => Some(bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && revision.is_none() => None,
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => return Err(ZevanError::RevisionConflict),
        };
        let after = save_locked(path, backups, prefix, revision, value)?;
        self.0.push((path.into(), before, after));
        Ok(())
    }
    pub(crate) fn own_backup(&mut self, path: PathBuf) {
        self.1.push(path);
    }
    pub(crate) fn run<T>(
        &mut self,
        work: impl FnOnce(&mut Self) -> ZevanResult<T>,
    ) -> ZevanResult<T> {
        let err = match work(self) {
            Ok(value) => return Ok(value),
            Err(e) => e,
        };
        let mut failed = 0;
        for (path, before, after) in self.0.drain(..).rev() {
            let lock = acquire_path_lock(&path);
            let _guard = lock.lock();
            let restored = (|| -> ZevanResult<()> {
                if sha256_hex(&fs::read(&path)?) != after {
                    return Err(ZevanError::RevisionConflict);
                }
                match before {
                    Some(bytes) => atomic_write(&path, &bytes)?,
                    None => fs::remove_file(&path)?,
                }
                Ok(())
            })();
            if restored.is_err() {
                failed += 1;
            }
        }
        if failed == 0 {
            for path in self.1.drain(..) {
                let removed = if path.is_dir() {
                    fs::remove_dir_all(path)
                } else {
                    fs::remove_file(path)
                };
                if removed.is_err() {
                    failed += 1;
                }
            }
        }
        if failed > 0 {
            return Err(ZevanError::Conflict(format!(
                "import failed ({err}); {failed} files could not be restored; pre-import snapshot retained"
            )));
        }
        Err(err)
    }
}

/// Creates a directory snapshot of current manifests before importing a backup.
pub(super) fn create_pre_import_snapshot(paths: &crate::config::DataPaths) -> ZevanResult<String> {
    // Generate a unique snapshot directory name
    fs::create_dir_all(&paths.backups_dir)?;
    let base_name = format!(
        "pre-import-{}",
        chrono::Local::now().format("%Y%m%d-%H%M%S")
    );
    let mut folder_name = base_name.clone();
    let mut suffix = 2u32;
    while paths.backups_dir.join(&folder_name).exists() {
        folder_name = format!("{base_name}-{suffix}");
        suffix += 1;
    }

    // Copy global and project manifest files
    let snapshot_dir = paths.backups_dir.join(&folder_name);
    let snapshot_projects_dir = snapshot_dir.join("projects");
    fs::create_dir(&snapshot_dir)?;
    fs::create_dir(&snapshot_projects_dir)?;

    if paths.config_file.try_exists()? {
        crate::config_io::atomic_write(
            &snapshot_dir.join("config.json"),
            &fs::read(&paths.config_file)?,
        )?;
    }
    if paths.global_file.try_exists()? {
        fs::copy(&paths.global_file, snapshot_dir.join("global.json"))?;
    }
    if paths.projects_dir.try_exists()? {
        for entry in fs::read_dir(&paths.projects_dir)? {
            let src = entry?.path();
            if src.extension().and_then(|s| s.to_str()) == Some("json")
                && let Some(fname) = src.file_name()
            {
                fs::copy(&src, snapshot_projects_dir.join(fname))?;
            }
        }
    }

    Ok(format!("backups/{folder_name}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failure_preserves_unrelated_and_concurrent_writes() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("a.json");
        let b = root.path().join("b.json");
        let other = root.path().join("other.json");
        let outcome: ZevanResult<()> = Journal::default().run(|j| {
            j.save(&a, root.path(), "a", None, &1)?;
            j.save(&b, root.path(), "b", None, &2)?;
            fs::write(&b, "3")?;
            fs::write(&other, "4")?;
            Err(ZevanError::RevisionConflict)
        });
        assert!(matches!(outcome, Err(ZevanError::Conflict(_))));
        assert!(!a.exists());
        assert_eq!(fs::read(b).unwrap(), b"3");
        assert_eq!(fs::read(other).unwrap(), b"4");
    }
}
