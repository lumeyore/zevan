//! Worktree- and submodule-safe `.git/info/exclude` management with multi-worktree reference guards.

mod read_cache;
mod slots;
pub(crate) use read_cache::TrackedReadCache;

pub(super) use super::installer::cleanup_skill_install_paths;
pub(super) use slots::{find_install_collision, same_install_slot};

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

use crate::{
    config::ConfigSnapshot,
    config_io::{acquire_path_lock, atomic_write},
    error::{ZevanError, ZevanResult},
    skills::{
        fs_links::{remove_installed_skill_target, resolve_parent_symlinks, resolve_slot_path},
        fs_util::format_posix_path,
        git_exec::{GIT_READONLY_TIMEOUT, GitExecError, run_git_bounded_with_timeout},
    },
    store::ZevanStore,
};

const ZEVAN_EXCLUDE_START: &str = "# >>> Zevan managed skills";
const ZEVAN_EXCLUDE_END: &str = "# <<< Zevan managed skills";

/// Detailed Git repository probe outcome distinguishing non-repos from broken `.git` metadata.
#[derive(Debug, Clone)]
pub(crate) enum GitRepoProbe {
    NotRepo,
    Found {
        repo_root: PathBuf,
        common_dir: PathBuf,
    },
    Broken {
        repo_root: PathBuf,
        reason: String,
    },
}

/// Inspects `start_dir` and ancestors for a Git repository, surfacing broken `.git` pointers explicitly.
pub(crate) fn inspect_git_repo_dir(start_dir: &Path) -> GitRepoProbe {
    for anc in start_dir.ancestors() {
        let dot_git = anc.join(".git");
        let Ok(meta) = fs::symlink_metadata(&dot_git) else {
            continue;
        };
        if dot_git.is_dir() {
            return GitRepoProbe::Found {
                repo_root: anc.to_path_buf(),
                common_dir: dot_git,
            };
        }
        if meta.is_file() {
            let raw = match fs::read_to_string(&dot_git) {
                Ok(text) => text,
                Err(err) => {
                    return GitRepoProbe::Broken {
                        repo_root: anc.to_path_buf(),
                        reason: format!("cannot read .git pointer file: {err}"),
                    };
                }
            };
            let Some(rest) = raw
                .trim_start_matches('\u{feff}')
                .lines()
                .find_map(|l| l.trim().strip_prefix("gitdir:"))
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return GitRepoProbe::Broken {
                    repo_root: anc.to_path_buf(),
                    reason: "invalid .git file missing gitdir entry".into(),
                };
            };
            let git_dir = if Path::new(rest).is_absolute() {
                PathBuf::from(rest)
            } else {
                anc.join(rest)
            };
            let commondir_file = git_dir.join("commondir");
            let common_dir = if let Ok(rel_common) = fs::read_to_string(&commondir_file) {
                let trimmed = rel_common.trim();
                if trimmed.is_empty() {
                    git_dir
                } else if Path::new(trimmed).is_absolute() {
                    PathBuf::from(trimmed)
                } else {
                    git_dir.join(trimmed)
                }
            } else {
                git_dir
            };
            let resolved_common = resolve_parent_symlinks(&common_dir);
            if !resolved_common.is_dir() {
                return GitRepoProbe::Broken {
                    repo_root: anc.to_path_buf(),
                    reason: format!(
                        "resolved Git common directory `{}` does not exist",
                        format_posix_path(&resolved_common)
                    ),
                };
            }
            return GitRepoProbe::Found {
                repo_root: anc.to_path_buf(),
                common_dir: resolved_common,
            };
        }
        return GitRepoProbe::Broken {
            repo_root: anc.to_path_buf(),
            reason: "enclosing .git entry is neither a directory nor a readable gitdir file".into(),
        };
    }
    GitRepoProbe::NotRepo
}

/// Resolves the Git repository root and common metadata directory across standard repos, worktrees, and submodules.
pub(crate) fn resolve_git_repo_and_common_dir(start_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    match inspect_git_repo_dir(start_dir) {
        GitRepoProbe::Found {
            repo_root,
            common_dir,
        } => Some((repo_root, common_dir)),
        GitRepoProbe::NotRepo | GitRepoProbe::Broken { .. } => None,
    }
}

/// Resolves the repository root and canonical `.git/info/exclude` path for `project_root`.
pub(crate) fn resolve_git_exclude_file(project_root: &Path) -> Option<(PathBuf, PathBuf)> {
    let (repo_root, common_dir) = resolve_git_repo_and_common_dir(project_root)?;
    if !common_dir.is_dir() {
        return None;
    }
    let exclude_file = resolve_parent_symlinks(&common_dir.join("info").join("exclude"));
    Some((repo_root, exclude_file))
}

fn canonical_rel_strip(repo_root: &Path, target_path: &Path) -> Option<PathBuf> {
    let canon_repo = fs::canonicalize(repo_root).ok()?;
    let canon_parent = target_path
        .parent()
        .and_then(|p| fs::canonicalize(p).ok())?;
    let fname = target_path.file_name()?;
    canon_parent
        .join(fname)
        .strip_prefix(&canon_repo)
        .map(Path::to_path_buf)
        .ok()
}

/// Computes the unescaped POSIX path relative to `repo_root` for `target_path`.
pub(crate) fn repo_rel_posix_path(repo_root: &Path, target_path: &Path) -> Option<String> {
    let rel = target_path
        .strip_prefix(repo_root)
        .map(Path::to_path_buf)
        .ok()
        .or_else(|| canonical_rel_strip(repo_root, target_path));
    match rel {
        Some(r) => {
            let posix = format_posix_path(&r).trim_matches('/').to_string();
            (!posix.is_empty()).then_some(posix)
        }
        None => {
            let repo_norm = format_posix_path(repo_root);
            let target_norm = format_posix_path(target_path);
            let prefix = if repo_norm.ends_with('/') {
                repo_norm
            } else {
                format!("{repo_norm}/")
            };
            if cfg!(any(windows, target_os = "macos")) {
                let low_target = target_norm.to_ascii_lowercase();
                let low_prefix = prefix.to_ascii_lowercase();
                if low_target.starts_with(&low_prefix) {
                    let tail = target_norm[prefix.len()..].trim_matches('/');
                    return (!tail.is_empty()).then(|| tail.to_string());
                }
            } else if let Some(tail) = target_norm.strip_prefix(&prefix) {
                let clean = tail.trim_matches('/');
                return (!clean.is_empty()).then(|| clean.to_string());
            }
            None
        }
    }
}

fn escape_gitignore_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for (idx, ch) in raw.chars().enumerate() {
        if matches!(ch, '\\' | '[' | ']' | '*' | '?') || (idx == 0 && matches!(ch, '#' | '!')) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Computes the Git exclude pattern relative to repo root for a project-installed skill.
pub(crate) fn git_exclude_pattern(repo_root: &Path, target_path: &Path) -> Option<String> {
    repo_rel_posix_path(repo_root, target_path).map(|raw| escape_gitignore_pattern(&raw))
}

fn pattern_match_candidates(repo_root: &Path, target_path: &Path) -> Option<(String, Vec<String>)> {
    let raw = repo_rel_posix_path(repo_root, target_path)?;
    let escaped = escape_gitignore_pattern(&raw);
    let mut all = vec![escaped.clone(), format!("{escaped}/")];
    if raw != escaped {
        all.push(format!("{raw}/"));
        all.push(raw);
    }
    Some((escaped, all))
}

fn line_matches_any(line: &str, candidates: &[String]) -> bool {
    let t = line.trim();
    candidates.iter().any(|c| c == t)
}

fn find_managed_block_ranges(lines: &[String]) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut open_start: Option<usize> = None;
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed == ZEVAN_EXCLUDE_START {
            open_start = Some(idx);
        } else if trimmed == ZEVAN_EXCLUDE_END
            && let Some(start) = open_start.take()
        {
            ranges.push((start, idx));
        }
    }
    ranges
}

/// Adds or removes a skill entry in `<common-git-dir>/info/exclude` without disturbing user rules.
#[cfg(test)]
pub(crate) fn update_git_info_exclude(
    project_root: &Path,
    target_path: &Path,
    add: bool,
) -> ZevanResult<bool> {
    apply_git_info_exclude(project_root, target_path, add).map(|(present, _)| present)
}

/// Restores the previous exclude bytes if the file still contains the applied edit.
pub(super) struct GitExcludeChange {
    path: PathBuf,
    before: Option<String>,
    after: String,
}

impl GitExcludeChange {
    /// Rolls back this change without overwriting an intervening edit.
    pub(super) fn rollback(self) -> ZevanResult<()> {
        let lock = acquire_path_lock(&self.path);
        let _guard = lock.lock();
        if fs::read(&self.path)? != self.after.as_bytes() {
            return Err(ZevanError::Conflict(format!(
                "Git exclude file changed during install: `{}`",
                self.path.display()
            )));
        }
        if let Some(before) = self.before {
            atomic_write(&self.path, before.as_bytes())?;
        } else {
            fs::remove_file(&self.path)?;
        }
        Ok(())
    }
}

/// Edits the exclude file and returns a reversible change when bytes were written.
pub(super) fn apply_git_info_exclude(
    project_root: &Path,
    target_path: &Path,
    add: bool,
) -> ZevanResult<(bool, Option<GitExcludeChange>)> {
    let Some((repo_root, exclude_file)) = resolve_git_exclude_file(project_root) else {
        return Ok((false, None));
    };
    let Some((pattern, candidates)) = pattern_match_candidates(&repo_root, target_path) else {
        return Ok((false, None));
    };
    let escaped_candidates = [&pattern, &format!("{pattern}/")];

    let file_lock = acquire_path_lock(&exclude_file);
    let _guard = file_lock.lock();

    let existing = match fs::read_to_string(&exclude_file) {
        Ok(s) => Some(s),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if !add {
                return Ok((false, None));
            }
            None
        }
        Err(err) => return Err(err.into()),
    };

    let text = existing.as_deref().unwrap_or_default();
    let line_ending = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let mut lines: Vec<String> = text.lines().map(ToString::to_string).collect();
    let lines = if add {
        if lines.iter().any(|l| {
            let t = l.trim();
            escaped_candidates.iter().any(|c| c.as_str() == t)
        }) {
            return Ok((true, None));
        }
        // Upgrade any legacy unescaped entry inside the Zevan managed block.
        let managed_ranges = find_managed_block_ranges(&lines);
        lines = lines
            .into_iter()
            .enumerate()
            .filter_map(|(idx, line)| {
                let inside_managed = managed_ranges.iter().any(|&(s, e)| idx > s && idx < e);
                let trimmed = line.trim();
                if inside_managed && candidates.iter().any(|c| c == trimmed) {
                    None
                } else {
                    Some(line)
                }
            })
            .collect();
        if let Some(info_dir) = exclude_file.parent() {
            fs::create_dir_all(info_dir)?;
        }
        if let Some((_, end_idx)) = find_managed_block_ranges(&lines).last().copied() {
            lines.insert(end_idx, pattern);
        } else {
            lines.push(ZEVAN_EXCLUDE_START.to_string());
            lines.push(pattern);
            lines.push(ZEVAN_EXCLUDE_END.to_string());
        }
        lines
    } else {
        let managed_ranges = find_managed_block_ranges(&lines);
        let mut removed = false;
        let mut kept = Vec::with_capacity(lines.len());
        for (idx, line) in lines.into_iter().enumerate() {
            let inside_managed = managed_ranges.iter().any(|&(s, e)| idx > s && idx < e);
            if inside_managed && line_matches_any(&line, &candidates) {
                removed = true;
                continue;
            }
            kept.push(line);
        }
        if !removed {
            return Ok((false, None));
        }
        strip_empty_managed_block(&mut kept);
        kept
    };
    let mut content = lines.join(line_ending);
    if !content.is_empty() {
        content.push_str(line_ending);
    }
    atomic_write(&exclude_file, content.as_bytes())?;
    Ok((
        true,
        Some(GitExcludeChange {
            path: exclude_file,
            before: existing,
            after: content,
        }),
    ))
}

/// Loads trimmed exclude lines once for repeated lookups against a single project root.
pub(crate) fn load_git_exclude_lookup(project_root: &Path) -> Option<(PathBuf, HashSet<String>)> {
    let (repo_root, exclude_file) = resolve_git_exclude_file(project_root)?;
    let existing = fs::read_to_string(exclude_file).ok()?;
    let lines = existing
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    Some((repo_root, lines))
}

/// Checks whether `target_path` matches a line in a preloaded exclude set.
pub(crate) fn is_target_in_exclude_set(
    repo_root: &Path,
    exclude_lines: &HashSet<String>,
    target_path: &Path,
) -> bool {
    let Some((_, candidates)) = pattern_match_candidates(repo_root, target_path) else {
        return false;
    };
    candidates.iter().any(|c| exclude_lines.contains(c))
}

fn strip_empty_managed_block(lines: &mut Vec<String>) {
    let mut idx = 0;
    while idx + 1 < lines.len() {
        if lines[idx].trim() == ZEVAN_EXCLUDE_START && lines[idx + 1].trim() == ZEVAN_EXCLUDE_END {
            lines.drain(idx..=idx + 1);
        } else {
            idx += 1;
        }
    }
}

/// Returns whether a project skill target path is currently excluded in `<common-git-dir>/info/exclude`.
#[cfg(test)]
pub(crate) fn is_git_info_excluded(project_root: &Path, target_path: &Path) -> bool {
    let Some((repo_root, exclude_file)) = resolve_git_exclude_file(project_root) else {
        return false;
    };
    let Some((_, candidates)) = pattern_match_candidates(&repo_root, target_path) else {
        return false;
    };
    let Ok(existing) = fs::read_to_string(exclude_file) else {
        return false;
    };
    existing.lines().any(|l| line_matches_any(l, &candidates))
}

/// Batched index of Git-tracked paths and ancestor directories for O(1) per-target checks.
#[derive(Debug, Clone)]
pub(crate) struct GitTrackedIndex {
    repo_root: PathBuf,
    tracked_prefixes: HashSet<String>,
}

impl GitTrackedIndex {
    fn key(path_posix: &str) -> String {
        let trimmed = path_posix.trim_matches('/');
        #[cfg(any(windows, target_os = "macos"))]
        {
            trimmed.to_ascii_lowercase()
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            trimmed.to_string()
        }
    }

    pub(crate) fn contains_target(&self, target_path: &Path) -> bool {
        let Some(rel) = repo_rel_posix_path(&self.repo_root, target_path) else {
            return false;
        };
        self.tracked_prefixes.contains(&Self::key(&rel))
    }
}

fn parse_ls_files_z(raw: &[u8]) -> HashSet<String> {
    raw.split(|&b| b == 0)
        .filter(|entry| !entry.is_empty())
        .filter_map(|entry| {
            let text = String::from_utf8_lossy(entry)
                .replace('\\', "/")
                .trim_matches('/')
                .to_string();
            (!text.is_empty()).then_some(text)
        })
        .collect()
}

/// Lists tracked POSIX paths inside `repo_root` using bounded `git ls-files -z`.
pub(crate) fn list_git_tracked_paths(repo_root: &Path) -> Option<HashSet<String>> {
    resolve_git_repo_and_common_dir(repo_root)?;
    let root_str = repo_root.to_str()?;
    let bytes = run_git_bounded_with_timeout(
        &["-C", root_str, "--literal-pathspecs", "ls-files", "-z"],
        GIT_READONLY_TIMEOUT,
    )
    .ok()?;
    Some(parse_ls_files_z(&bytes))
}

/// Lists tracked POSIX paths under specific relative path prefixes in one bounded Git call.
pub(crate) fn list_git_tracked_paths_under(
    repo_root: &Path,
    rel_prefixes: &[String],
) -> Option<HashSet<String>> {
    resolve_git_repo_and_common_dir(repo_root)?;
    if rel_prefixes.is_empty() {
        return Some(HashSet::new());
    }
    let root_str = repo_root.to_str()?;
    let pathspecs: Vec<String> = rel_prefixes
        .iter()
        .map(|prefix| prefix.trim_matches('/'))
        .filter(|trimmed| !trimmed.is_empty())
        .map(|trimmed| {
            if cfg!(any(windows, target_os = "macos")) {
                format!(":(literal,icase){trimmed}")
            } else {
                format!(":(literal){trimmed}")
            }
        })
        .collect();
    if pathspecs.is_empty() {
        return list_git_tracked_paths(repo_root);
    }
    let mut args = vec!["-C", root_str, "ls-files", "-z", "--"];
    args.extend(pathspecs.iter().map(String::as_str));
    let bytes = run_git_bounded_with_timeout(&args, GIT_READONLY_TIMEOUT).ok()?;
    Some(parse_ls_files_z(&bytes))
}

/// Loads a batched `GitTrackedIndex` once per project for fast lookups across many targets.
pub(crate) fn load_git_tracked_index(
    project_root: &Path,
    extra_target_paths: &[&Path],
) -> Option<GitTrackedIndex> {
    let (repo_root, _) = resolve_git_repo_and_common_dir(project_root)?;
    let mut prefixes: Vec<String> = Vec::new();
    for p in extra_target_paths {
        if let Some(rel) = repo_rel_posix_path(&repo_root, p)
            && !prefixes.contains(&rel)
        {
            prefixes.push(rel);
        }
    }
    let files = if prefixes.is_empty() {
        list_git_tracked_paths(&repo_root)?
    } else {
        list_git_tracked_paths_under(&repo_root, &prefixes)?
    };
    let mut tracked_prefixes = HashSet::new();
    for file_rel in files {
        let norm = GitTrackedIndex::key(&file_rel);
        let mut end = norm.len();
        tracked_prefixes.insert(norm.clone());
        while let Some(pos) = norm[..end].rfind('/') {
            tracked_prefixes.insert(norm[..pos].to_string());
            end = pos;
        }
    }
    Some(GitTrackedIndex {
        repo_root,
        tracked_prefixes,
    })
}

/// Checks whether a relative path contains any Git index entries.
#[cfg(test)]
pub(crate) fn is_path_git_tracked(repo_root: &Path, rel_path: &Path) -> bool {
    is_project_target_git_tracked(
        repo_root,
        &repo_root.join(rel_path),
        run_git_bounded_with_timeout,
    )
    .unwrap_or_default()
}

/// Checks whether a target directory is tracked by its enclosing Git repository.
fn is_project_target_git_tracked(
    project_root: &Path,
    target_path: &Path,
    mut run_git: impl FnMut(&[&str], std::time::Duration) -> Result<Vec<u8>, GitExecError>,
) -> ZevanResult<bool> {
    let Some((repo_root, common_dir)) = resolve_git_repo_and_common_dir(project_root) else {
        return Ok(false);
    };
    if !common_dir.join("HEAD").is_file() && !common_dir.join("index").is_file() {
        return Ok(false);
    }
    let Some(rel) = repo_rel_posix_path(&repo_root, target_path) else {
        return Ok(false);
    };
    let root_str = repo_root
        .to_str()
        .ok_or_else(|| ZevanError::Validation("Git repository path must be valid UTF-8".into()))?;
    let pathspec = if cfg!(any(windows, target_os = "macos")) {
        format!(":(literal,icase){rel}")
    } else {
        format!(":(literal){rel}")
    };
    let mut read_index = || -> Result<bool, GitExecError> {
        let bytes = run_git(
            &["-C", root_str, "ls-files", "-z", "--", &pathspec],
            GIT_READONLY_TIMEOUT,
        )?;
        if !cfg!(any(windows, target_os = "macos")) {
            return Ok(!bytes.is_empty());
        }
        let depth = Path::new(&rel).components().count();
        let matches_slot = |bytes: &[u8], allow_missing_icase: bool| {
            let prefixes: HashSet<PathBuf> = parse_ls_files_z(bytes)
                .iter()
                .filter_map(|file| {
                    let path = Path::new(file);
                    (path.components().count() >= depth)
                        .then(|| path.components().take(depth).collect())
                })
                .collect();
            prefixes.into_iter().any(|prefix| {
                if prefix == Path::new(&rel) {
                    return true;
                }
                let tracked_path = repo_root.join(&prefix);
                same_install_slot(&tracked_path, target_path)
                    || (allow_missing_icase && fs::symlink_metadata(&tracked_path).is_err())
            })
        };
        if matches_slot(&bytes, true) {
            return Ok(true);
        }
        // Git's icase pathspec does not include all filesystem aliases
        if fs::symlink_metadata(target_path).is_ok() {
            let complete_index =
                run_git(&["-C", root_str, "ls-files", "-z"], GIT_READONLY_TIMEOUT)?;
            return Ok(matches_slot(&complete_index, false));
        }
        Ok(false)
    };
    match read_index() {
        Ok(tracked) => Ok(tracked),
        Err(_) => Err(ZevanError::Conflict(format!(
            "cannot verify Git index for skill directory `{}`",
            target_path.display()
        ))),
    }
}

/// Removes an installation only when its current filesystem entry is not tracked by Git.
pub(super) fn remove_untracked_skill_install(
    project_root: Option<&Path>,
    path: &Path,
) -> ZevanResult<()> {
    if !is_existing_install_git_tracked(project_root, path)? {
        remove_installed_skill_target(path)?;
    }
    Ok(())
}

/// Checks the stored path and any on-disk spelling that resolves through it.
pub(super) fn is_existing_install_git_tracked(
    root: Option<&Path>,
    path: &Path,
) -> ZevanResult<bool> {
    if is_install_target_git_tracked(root, path)? {
        return Ok(true);
    }
    if fs::symlink_metadata(path).is_ok()
        && let Some(actual) = find_install_collision(path)?
        && actual != path
    {
        return is_install_target_git_tracked(root, &actual);
    }
    Ok(false)
}

/// Checks the requested path and its physical parent before replacing or deleting an install.
pub(super) fn is_install_target_git_tracked(
    project_root: Option<&Path>,
    target_path: &Path,
) -> ZevanResult<bool> {
    if let Some(root) = project_root
        && is_project_target_git_tracked(root, target_path, run_git_bounded_with_timeout)?
    {
        return Ok(true);
    }
    let physical = resolve_slot_path(target_path);
    if let Some(parent) = physical.parent() {
        return is_project_target_git_tracked(parent, &physical, run_git_bounded_with_timeout);
    }
    Ok(false)
}

/// Removes a project skill exclude pattern only when no sibling worktree still has an active install using it.
#[cfg(test)]
pub(crate) fn remove_project_git_exclude_if_unreferenced(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    removed_project_root: &Path,
    removed_target_path: &Path,
    skip_install_ids: &[String],
) -> ZevanResult<bool> {
    apply_unreferenced_git_exclude_removal(
        store,
        snapshot,
        removed_project_root,
        removed_target_path,
        skip_install_ids,
    )
    .map(|change| change.is_some())
}

/// Removes an unreferenced managed rule and captures the edit for compensation.
pub(super) fn apply_unreferenced_git_exclude_removal(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    removed_project_root: &Path,
    removed_target_path: &Path,
    skip_install_ids: &[String],
) -> ZevanResult<Option<GitExcludeChange>> {
    let Some((removed_repo_root, removed_exclude_file)) =
        resolve_git_exclude_file(removed_project_root)
    else {
        return Ok(None);
    };
    let Some(removed_pattern) = git_exclude_pattern(&removed_repo_root, removed_target_path) else {
        return Ok(None);
    };

    let all_installs = store.list_all_skill_installs()?;
    for inst in all_installs {
        if inst.target_kind != "project" || skip_install_ids.contains(&inst.id) {
            continue;
        }
        let Some(proj) = snapshot.projects.get(&inst.target_id) else {
            continue;
        };
        let other_root = Path::new(&proj.data.root);
        if proj.data.root.trim().is_empty() || !other_root.is_dir() {
            continue;
        }
        let Some((other_repo_root, other_exclude_file)) = resolve_git_exclude_file(other_root)
        else {
            continue;
        };
        if !same_install_slot(&removed_exclude_file, &other_exclude_file) {
            continue;
        }
        if git_exclude_pattern(&other_repo_root, Path::new(&inst.target_path))
            .is_some_and(|pat| pat == removed_pattern)
        {
            return Ok(None);
        }
    }

    apply_git_info_exclude(removed_project_root, removed_target_path, false)
        .map(|(_, change)| change)
}

#[cfg(test)]
mod tests;
