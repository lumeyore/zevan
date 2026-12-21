//! Request-local Git snapshot for display only. Writes always re-read the live index.
use super::*;
use std::collections::HashMap;

#[derive(Default)]
pub(crate) struct TrackedReadCache(HashMap<PathBuf, Option<TrackedPaths>>);

struct TrackedPaths {
    files: HashSet<String>,
    by_depth: HashMap<usize, HashSet<PathBuf>>,
}

impl TrackedPaths {
    fn prefixes(&mut self, depth: usize) -> &HashSet<PathBuf> {
        self.by_depth.entry(depth).or_insert_with(|| {
            self.files
                .iter()
                .filter_map(|file| {
                    let path = Path::new(file);
                    (path.components().count() >= depth)
                        .then(|| path.components().take(depth).collect())
                })
                .collect()
        })
    }
}

impl TrackedReadCache {
    fn tracked(&mut self, root: &Path, path: &Path) -> ZevanResult<bool> {
        let Some((repo, common)) = resolve_git_repo_and_common_dir(root) else {
            return Ok(false);
        };
        if !common.join("HEAD").is_file() && !common.join("index").is_file() {
            return Ok(false);
        }
        let Some(rel) = repo_rel_posix_path(&repo, path) else {
            return Ok(false);
        };
        let files = self.0.entry(repo.clone()).or_insert_with(|| {
            list_git_tracked_paths(&repo).map(|files| TrackedPaths {
                files,
                by_depth: HashMap::new(),
            })
        });
        let Some(files) = files else {
            return is_project_target_git_tracked(root, path, run_git_bounded_with_timeout);
        };
        let depth = Path::new(&rel).components().count();
        let prefixes = files.prefixes(depth);
        if prefixes.contains(Path::new(&rel)) {
            return Ok(true);
        }
        if !cfg!(any(windows, target_os = "macos")) {
            return Ok(false);
        }
        for prefix in prefixes {
            let candidate = repo.join(prefix);
            if (format_posix_path(prefix).eq_ignore_ascii_case(&rel)
                && fs::symlink_metadata(&candidate).is_err())
                || (same_install_slot(&candidate, path))
            {
                return Ok(true);
            }
        }
        Ok(false)
    }
    pub(crate) fn contains(&mut self, project: &Path, path: &Path) -> ZevanResult<bool> {
        if self.tracked(project, path)? {
            return Ok(true);
        }
        let physical = resolve_slot_path(path);
        if physical == path
            && resolve_git_repo_and_common_dir(project)
                == physical.parent().and_then(resolve_git_repo_and_common_dir)
        {
            return Ok(false);
        }
        if let Some(parent) = physical.parent() {
            return self.tracked(parent, &physical);
        }
        Ok(false)
    }
}
