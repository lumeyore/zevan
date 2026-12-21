//! Line-level unified diff and directory tree comparison helpers for skill versions and conflict resolution.

use std::collections::{BTreeSet, HashMap};

use crate::skills::fs_util::CollectedSkillFile;

const MAX_DIFF_LINES_PER_SIDE: usize = 2500;
const CONTEXT_LINES: usize = 3;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DiffStatus {
    Added,
    Removed,
    Modified,
}

impl DiffStatus {
    /// Returns the wire/DTO string representation.
    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            Self::Added => "added",
            Self::Removed => "removed",
            Self::Modified => "modified",
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct SkillFileDiff {
    pub rel_path: String,
    pub status: DiffStatus,
    pub is_binary: bool,
    pub unified_diff: String,
    pub additions: usize,
    pub deletions: usize,
}

/// Computes a unified line diff between `old_text` and `new_text` with 3-line context windows.
pub(crate) fn diff_text_unified(
    rel_path: &str,
    old_text: &str,
    new_text: &str,
) -> (String, usize, usize) {
    let old_norm = old_text.replace("\r\n", "\n");
    let new_norm = new_text.replace("\r\n", "\n");
    if old_norm == new_norm {
        return (String::new(), 0, 0);
    }

    let old_lines: Vec<&str> = old_norm.lines().collect();
    let new_lines: Vec<&str> = new_norm.lines().collect();
    if old_lines == new_lines {
        return format_trailing_newline_diff(rel_path, &old_lines, &old_norm, &new_norm);
    }

    if old_lines.len() > MAX_DIFF_LINES_PER_SIDE || new_lines.len() > MAX_DIFF_LINES_PER_SIDE {
        let mut fallback = format!(
            "--- a/{rel_path}\n+++ b/{rel_path}\n@@ -1,{} +1,{} @@\n",
            old_lines.len(),
            new_lines.len()
        );
        fallback.push_str(&format!(
            " (file too large for full line diff: {} vs {} lines)\n",
            old_lines.len(),
            new_lines.len()
        ));
        return (fallback, new_lines.len(), old_lines.len());
    }

    let ops = compute_lcs_ops(&old_lines, &new_lines);
    let additions = ops.iter().filter(|op| matches!(op, DiffOp::Add(_))).count();
    let deletions = ops.iter().filter(|op| matches!(op, DiffOp::Del(_))).count();
    let hunks = format_unified_hunks(rel_path, &ops);
    (hunks, additions, deletions)
}

fn format_trailing_newline_diff(
    rel_path: &str,
    old_lines: &[&str],
    old_norm: &str,
    new_norm: &str,
) -> (String, usize, usize) {
    let line_no = old_lines.len().max(1);
    let last_line = old_lines.last().copied().unwrap_or("");
    match (old_norm.ends_with('\n'), new_norm.ends_with('\n')) {
        (false, true) => (
            format!(
                "--- a/{rel_path}\n+++ b/{rel_path}\nTrailing newline added\n@@ -{line_no},1 +{line_no},1 @@\n-{last_line}\n\\ No newline at end of file\n+{last_line}\n"
            ),
            1,
            1,
        ),
        (true, false) => (
            format!(
                "--- a/{rel_path}\n+++ b/{rel_path}\nTrailing newline removed\n@@ -{line_no},1 +{line_no},1 @@\n-{last_line}\n+{last_line}\n\\ No newline at end of file\n"
            ),
            1,
            1,
        ),
        _ => (
            format!("--- a/{rel_path}\n+++ b/{rel_path}\nLine ending bytes changed\n"),
            0,
            0,
        ),
    }
}

fn format_mode_change(old_exec: bool, new_exec: bool) -> String {
    let old_mode = if old_exec { "100755" } else { "100644" };
    let new_mode = if new_exec { "100755" } else { "100644" };
    format!("old mode {old_mode}\nnew mode {new_mode}\n")
}

fn inject_mode_change(rel_path: &str, mode_lines: &str, diff: String) -> String {
    let header = format!("--- a/{rel_path}\n+++ b/{rel_path}\n");
    if let Some(rest) = diff.strip_prefix(&header) {
        format!("{header}{mode_lines}{rest}")
    } else {
        format!("{mode_lines}{diff}")
    }
}

#[derive(Debug, Clone, Copy)]
enum DiffOp<'a> {
    Equal(&'a str),
    Del(&'a str),
    Add(&'a str),
}

fn compute_lcs_ops<'a>(old_lines: &[&'a str], new_lines: &[&'a str]) -> Vec<DiffOp<'a>> {
    let n = old_lines.len();
    let m = new_lines.len();
    let mut dp = vec![vec![0usize; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            if old_lines[i] == new_lines[j] {
                dp[i][j] = dp[i + 1][j + 1] + 1;
            } else {
                dp[i][j] = dp[i + 1][j].max(dp[i][j + 1]);
            }
        }
    }

    let mut ops = Vec::with_capacity(n + m);
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if old_lines[i] == new_lines[j] {
            ops.push(DiffOp::Equal(old_lines[i]));
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            ops.push(DiffOp::Del(old_lines[i]));
            i += 1;
        } else {
            ops.push(DiffOp::Add(new_lines[j]));
            j += 1;
        }
    }
    while i < n {
        ops.push(DiffOp::Del(old_lines[i]));
        i += 1;
    }
    while j < m {
        ops.push(DiffOp::Add(new_lines[j]));
        j += 1;
    }
    ops
}

fn format_unified_hunks(rel_path: &str, ops: &[DiffOp<'_>]) -> String {
    let change_indices: Vec<usize> = ops
        .iter()
        .enumerate()
        .filter_map(|(idx, op)| (!matches!(op, DiffOp::Equal(_))).then_some(idx))
        .collect();
    if change_indices.is_empty() {
        return String::new();
    }

    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for idx in change_indices {
        let start = idx.saturating_sub(CONTEXT_LINES);
        let end = (idx + CONTEXT_LINES + 1).min(ops.len());
        if let Some(last) = ranges.last_mut()
            && start <= last.1
        {
            last.1 = last.1.max(end);
        } else {
            ranges.push((start, end));
        }
    }

    let mut out = format!("--- a/{rel_path}\n+++ b/{rel_path}\n");
    for (start, end) in ranges {
        let old_start = ops[..start]
            .iter()
            .filter(|op| !matches!(op, DiffOp::Add(_)))
            .count()
            + 1;
        let new_start = ops[..start]
            .iter()
            .filter(|op| !matches!(op, DiffOp::Del(_)))
            .count()
            + 1;
        let old_count = ops[start..end]
            .iter()
            .filter(|op| !matches!(op, DiffOp::Add(_)))
            .count();
        let new_count = ops[start..end]
            .iter()
            .filter(|op| !matches!(op, DiffOp::Del(_)))
            .count();
        out.push_str(&format!(
            "@@ -{old_start},{old_count} +{new_start},{new_count} @@\n"
        ));
        for op in &ops[start..end] {
            match op {
                DiffOp::Equal(line) => {
                    out.push(' ');
                    out.push_str(line);
                    out.push('\n');
                }
                DiffOp::Del(line) => {
                    out.push('-');
                    out.push_str(line);
                    out.push('\n');
                }
                DiffOp::Add(line) => {
                    out.push('+');
                    out.push_str(line);
                    out.push('\n');
                }
            }
        }
    }
    out
}

/// Compares two sets of collected files and returns changed entries with unified line diffs.
pub(crate) fn compare_collected_file_sets(
    base_files: &[CollectedSkillFile],
    target_files: &[CollectedSkillFile],
) -> Vec<SkillFileDiff> {
    let base_map: HashMap<&str, &CollectedSkillFile> = base_files
        .iter()
        .map(|f| (f.rel_path.as_str(), f))
        .collect();
    let target_map: HashMap<&str, &CollectedSkillFile> = target_files
        .iter()
        .map(|f| (f.rel_path.as_str(), f))
        .collect();

    let mut all_paths = BTreeSet::new();
    for k in base_map.keys() {
        all_paths.insert(*k);
    }
    for k in target_map.keys() {
        all_paths.insert(*k);
    }

    let mut diffs = Vec::new();
    for rel_path in all_paths {
        match (base_map.get(rel_path), target_map.get(rel_path)) {
            (None, Some(added)) => {
                if added.is_binary || added.is_too_large {
                    let kind = if added.is_binary { "Binary" } else { "Large" };
                    diffs.push(SkillFileDiff {
                        rel_path: rel_path.to_string(),
                        status: DiffStatus::Added,
                        is_binary: added.is_binary,
                        unified_diff: format!("{kind} file {rel_path} added"),
                        additions: 0,
                        deletions: 0,
                    });
                } else {
                    let text = String::from_utf8_lossy(&added.bytes);
                    let (unified, additions, deletions) = diff_text_unified(rel_path, "", &text);
                    diffs.push(SkillFileDiff {
                        rel_path: rel_path.to_string(),
                        status: DiffStatus::Added,
                        is_binary: false,
                        unified_diff: unified,
                        additions,
                        deletions,
                    });
                }
            }
            (Some(removed), None) => {
                if removed.is_binary || removed.is_too_large {
                    let kind = if removed.is_binary { "Binary" } else { "Large" };
                    diffs.push(SkillFileDiff {
                        rel_path: rel_path.to_string(),
                        status: DiffStatus::Removed,
                        is_binary: removed.is_binary,
                        unified_diff: format!("{kind} file {rel_path} removed"),
                        additions: 0,
                        deletions: 0,
                    });
                } else {
                    let text = String::from_utf8_lossy(&removed.bytes);
                    let (unified, additions, deletions) = diff_text_unified(rel_path, &text, "");
                    diffs.push(SkillFileDiff {
                        rel_path: rel_path.to_string(),
                        status: DiffStatus::Removed,
                        is_binary: false,
                        unified_diff: unified,
                        additions,
                        deletions,
                    });
                }
            }
            (Some(a), Some(b)) => {
                let content_changed = a.content_hash != b.content_hash;
                let mode_changed = a.is_executable != b.is_executable;
                if !content_changed && !mode_changed {
                    continue;
                }
                let mode_lines =
                    mode_changed.then(|| format_mode_change(a.is_executable, b.is_executable));
                if !content_changed {
                    let mode_text = mode_lines.unwrap_or_default();
                    diffs.push(SkillFileDiff {
                        rel_path: rel_path.to_string(),
                        status: DiffStatus::Modified,
                        is_binary: a.is_binary || b.is_binary,
                        unified_diff: format!("--- a/{rel_path}\n+++ b/{rel_path}\n{mode_text}"),
                        additions: 0,
                        deletions: 0,
                    });
                } else if a.is_binary || b.is_binary || a.is_too_large || b.is_too_large {
                    let any_binary = a.is_binary || b.is_binary;
                    let kind = if any_binary { "Binary" } else { "Large" };
                    let base_msg = format!("{kind} file {rel_path} modified");
                    let unified = match mode_lines {
                        Some(m) => format!("{m}{base_msg}"),
                        None => base_msg,
                    };
                    diffs.push(SkillFileDiff {
                        rel_path: rel_path.to_string(),
                        status: DiffStatus::Modified,
                        is_binary: any_binary,
                        unified_diff: unified,
                        additions: 0,
                        deletions: 0,
                    });
                } else {
                    let a_text = String::from_utf8_lossy(&a.bytes);
                    let b_text = String::from_utf8_lossy(&b.bytes);
                    let (mut unified, additions, deletions) =
                        diff_text_unified(rel_path, &a_text, &b_text);
                    if unified.is_empty() {
                        unified =
                            format!("--- a/{rel_path}\n+++ b/{rel_path}\nFile bytes modified\n");
                    }
                    if let Some(m) = mode_lines {
                        unified = inject_mode_change(rel_path, &m, unified);
                    }
                    diffs.push(SkillFileDiff {
                        rel_path: rel_path.to_string(),
                        status: DiffStatus::Modified,
                        is_binary: false,
                        unified_diff: unified,
                        additions,
                        deletions,
                    });
                }
            }
            (None, None) => {}
        }
    }
    diffs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unified_diff_reports_hunks_and_counts_accurately() {
        let (diff, adds, dels) = diff_text_unified(
            "SKILL.md",
            "line1\nline2\nline3\n",
            "line1\nline2-updated\nline3\nline4\n",
        );
        assert_eq!(adds, 2);
        assert_eq!(dels, 1);
        assert!(diff.contains("--- a/SKILL.md"));
        assert!(diff.contains("+++ b/SKILL.md"));
        assert!(diff.contains("-line2"));
        assert!(diff.contains("+line2-updated"));
        assert!(diff.contains("+line4"));
    }

    #[test]
    fn trailing_newline_and_executable_bit_changes_emit_file_diffs() {
        let (added_nl, adds, dels) = diff_text_unified("SKILL.md", "body", "body\n");
        assert_eq!((adds, dels), (1, 1));
        assert!(added_nl.contains("Trailing newline added"));
        assert!(added_nl.contains("-body"));
        assert!(added_nl.contains("+body"));

        let (removed_nl, r_adds, r_dels) = diff_text_unified("SKILL.md", "body\n", "body");
        assert_eq!((r_adds, r_dels), (1, 1));
        assert!(removed_nl.contains("Trailing newline removed"));

        let base = vec![CollectedSkillFile {
            rel_path: "scripts/run.sh".into(),
            content_hash: "same-hash".into(),
            is_binary: false,
            is_too_large: false,
            is_executable: false,
            size_bytes: 9,
            bytes: b"echo hi\n".to_vec(),
        }];
        let mut exec = base.clone();
        exec[0].is_executable = true;
        let mode_diffs = compare_collected_file_sets(&base, &exec);
        assert_eq!(mode_diffs.len(), 1);
        assert_eq!(mode_diffs[0].rel_path, "scripts/run.sh");
        assert_eq!(mode_diffs[0].status, DiffStatus::Modified);
        assert!(mode_diffs[0].unified_diff.contains("old mode 100644"));
        assert!(mode_diffs[0].unified_diff.contains("new mode 100755"));

        let mut content_and_mode = exec.clone();
        content_and_mode[0].content_hash = "new-hash".into();
        content_and_mode[0].bytes = b"echo bye\n".to_vec();
        let both_diffs = compare_collected_file_sets(&base, &content_and_mode);
        assert_eq!(both_diffs.len(), 1);
        assert!(both_diffs[0].unified_diff.contains("old mode 100644"));
        assert!(both_diffs[0].unified_diff.contains("new mode 100755"));
        assert!(both_diffs[0].unified_diff.contains("-echo hi"));
        assert!(both_diffs[0].unified_diff.contains("+echo bye"));
    }
}
