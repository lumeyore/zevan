//! Directory symlink, NTFS junction compatibility, parent realpath aliasing, and safe target removal.

use std::{
    fs,
    path::{Path, PathBuf},
};

#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(windows)]
use std::{
    os::windows::{fs::MetadataExt, process::CommandExt},
    process::Command,
};

pub(crate) use crate::skills::fs_util::remove_dir_all_force;
use crate::{
    config::SkillInstallMode,
    error::{ZevanError, ZevanResult},
    skills::fs_util::{
        copy_skill_dir_clean, find_skill_md_path, format_posix_path, strip_verbatim_prefix,
    },
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

/// Structured fallback reason explaining why a requested link fell back to `copy`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InstallFallbackReason {
    WindowsJunctionIncompatible,
    WslPath,
    SymlinkUnsupported,
}

impl InstallFallbackReason {
    /// Returns the wire-stable snake_case fallback reason code.
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::WindowsJunctionIncompatible => "windows_junction_incompatible",
            Self::WslPath => "wsl_path",
            Self::SymlinkUnsupported => "symlink_unsupported",
        }
    }
}

/// Filesystem probe state for a skill root directory link check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LinkProbeState {
    OrdinaryOrMissing,
    ValidLink,
    DanglingLink,
    Unknown,
}

/// Probes whether a directory path is an OS symlink or junction, dangling, or unreadable.
pub(crate) fn probe_dir_link_state(path: &Path) -> LinkProbeState {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return LinkProbeState::OrdinaryOrMissing;
        }
        Err(_) => return LinkProbeState::Unknown,
    };
    let is_link = if meta.file_type().is_symlink() {
        true
    } else {
        #[cfg(windows)]
        {
            if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                match fs::read_link(path) {
                    Ok(_) => true,
                    Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                        return LinkProbeState::Unknown;
                    }
                    Err(_) => false,
                }
            } else {
                false
            }
        }
        #[cfg(not(windows))]
        {
            false
        }
    };
    if !is_link {
        return LinkProbeState::OrdinaryOrMissing;
    }
    match fs::metadata(path) {
        Ok(_) => LinkProbeState::ValidLink,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => LinkProbeState::DanglingLink,
        Err(_) => LinkProbeState::Unknown,
    }
}

/// Returns whether a path is a symlink or Windows reparse point (including NTFS junctions).
pub(crate) fn is_link_entry(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && fs::read_link(path).is_ok()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Returns whether a path points to a WSL or network UNC location where directory links are unsupported.
pub(crate) fn is_wsl_or_network_path(path: &Path) -> bool {
    let s = path.to_string_lossy().replace('/', r"\");
    let lower = s.to_ascii_lowercase();
    if lower.starts_with(r"\\wsl$\")
        || lower.starts_with(r"\\wsl.localhost\")
        || lower.starts_with(r"\\?\unc\wsl$\")
        || lower.starts_with(r"\\?\unc\wsl.localhost\")
    {
        return true;
    }
    lower.starts_with(r"\\?\unc\") || (lower.starts_with(r"\\") && !lower.starts_with(r"\\?\"))
}

/// Resolves symlinks along existing parent ancestors while preserving any non-existent trailing segments.
pub(crate) fn resolve_parent_symlinks(path: &Path) -> PathBuf {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cur: &Path = abs.as_path();
    loop {
        if let Ok(canon) = fs::canonicalize(cur) {
            let mut rebuilt = strip_verbatim_prefix(&canon);
            for seg in tail.into_iter().rev() {
                rebuilt.push(seg);
            }
            return rebuilt;
        }
        let Some(name) = cur.file_name() else {
            return strip_verbatim_prefix(&abs);
        };
        tail.push(name.to_os_string());
        match cur.parent() {
            Some(parent) => cur = parent,
            None => return strip_verbatim_prefix(&abs),
        }
    }
}

/// Canonicalizes only parent ancestors of `path`, leaving the leaf filename intact without following leaf symlinks.
pub(crate) fn resolve_slot_path(path: &Path) -> PathBuf {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    let (Some(parent), Some(leaf)) = (abs.parent(), abs.file_name()) else {
        return resolve_parent_symlinks(&abs);
    };
    let mut resolved = resolve_parent_symlinks(parent);
    resolved.push(leaf);
    strip_verbatim_prefix(&resolved)
}

pub(crate) fn fold_practical_nfc_case_insensitive(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        let folded = match (c, chars.peek().copied()) {
            ('a' | 'A', Some('\u{0300}')) => {
                chars.next();
                'à'
            }
            ('a' | 'A', Some('\u{0301}')) => {
                chars.next();
                'á'
            }
            ('a' | 'A', Some('\u{0308}')) => {
                chars.next();
                'ä'
            }
            ('e' | 'E', Some('\u{0300}')) => {
                chars.next();
                'è'
            }
            ('e' | 'E', Some('\u{0301}')) => {
                chars.next();
                'é'
            }
            ('e' | 'E', Some('\u{030a}')) | ('e' | 'E', Some('\u{0308}')) => {
                chars.next();
                'ë'
            }
            ('i' | 'I', Some('\u{0301}')) => {
                chars.next();
                'í'
            }
            ('o' | 'O', Some('\u{0301}')) => {
                chars.next();
                'ó'
            }
            ('o' | 'O', Some('\u{0308}')) => {
                chars.next();
                'ö'
            }
            ('u' | 'U', Some('\u{0301}')) => {
                chars.next();
                'ú'
            }
            ('u' | 'U', Some('\u{0308}')) => {
                chars.next();
                'ü'
            }
            ('n' | 'N', Some('\u{0303}')) => {
                chars.next();
                'ñ'
            }
            ('c' | 'C', Some('\u{0327}')) => {
                chars.next();
                'ç'
            }
            _ => c,
        };
        for lc in folded.to_lowercase() {
            out.push(lc);
        }
    }
    out
}

/// Returns whether two paths refer to the same target slot without dereferencing a leaf symlink.
pub(crate) fn same_target_slot(a: &Path, b: &Path) -> bool {
    let sa = format_posix_path(&resolve_slot_path(a))
        .trim_end_matches('/')
        .to_string();
    let sb = format_posix_path(&resolve_slot_path(b))
        .trim_end_matches('/')
        .to_string();
    let matched = if cfg!(any(windows, target_os = "macos")) {
        fold_practical_nfc_case_insensitive(&sa) == fold_practical_nfc_case_insensitive(&sb)
    } else {
        sa == sb
    };
    if matched {
        return true;
    }
    #[cfg(unix)]
    {
        if let (Ok(ma), Ok(mb)) = (fs::symlink_metadata(a), fs::symlink_metadata(b))
            && ma.dev() == mb.dev()
            && ma.ino() == mb.ino()
        {
            return true;
        }
    }
    false
}

/// Returns whether two paths refer to the same physical filesystem location after resolving parent links.
pub(crate) fn paths_overlap(a: &Path, b: &Path) -> bool {
    let ra = format_posix_path(&resolve_parent_symlinks(a))
        .trim_end_matches('/')
        .to_string();
    let rb = format_posix_path(&resolve_parent_symlinks(b))
        .trim_end_matches('/')
        .to_string();
    #[cfg(any(windows, target_os = "macos"))]
    {
        fold_practical_nfc_case_insensitive(&ra) == fold_practical_nfc_case_insensitive(&rb)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        ra == rb
    }
}

fn has_nested_skill_descendant(dir: &Path, remaining_depth: usize) -> bool {
    if remaining_depth == 0 {
        return false;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let child = entry.path();
        if !child.is_dir() {
            continue;
        }
        if find_skill_md_path(&child).is_some()
            || has_nested_skill_descendant(&child, remaining_depth - 1)
        {
            return true;
        }
    }
    false
}

/// Guards install/uninstall target operations against wiping a category folder containing multiple skills.
pub(crate) fn assert_not_category_dir(target_path: &Path) -> ZevanResult<()> {
    let Ok(meta) = fs::symlink_metadata(target_path) else {
        return Ok(());
    };
    if is_link_entry(target_path) || !meta.is_dir() {
        return Ok(());
    }
    if find_skill_md_path(target_path).is_some() {
        return Ok(());
    }
    if has_nested_skill_descendant(target_path, 2) {
        return Err(ZevanError::Validation(format!(
            "refusing to modify category directory `{}` containing child skills",
            format_posix_path(target_path)
        )));
    }
    Ok(())
}

/// Safely removes a managed link, junction, file, or directory without following links into targets.
pub(crate) fn remove_managed_target(path: &Path) -> ZevanResult<()> {
    remove_dir_all_force(path)?;
    Ok(())
}

/// Verifies `target_path` is not a category directory before removing it.
pub(crate) fn remove_installed_skill_target(target_path: &Path) -> ZevanResult<()> {
    assert_not_category_dir(target_path)?;
    remove_managed_target(target_path)
}

/// Installs a library skill folder to a target path using true symlink, NTFS junction fallback, or clean copy.
pub(crate) fn install_skill_target(
    library_dir: &Path,
    target_path: &Path,
    requested_mode: SkillInstallMode,
    junction_compatible: bool,
) -> ZevanResult<(SkillInstallMode, Option<InstallFallbackReason>)> {
    install_skill_target_with_options(
        library_dir,
        target_path,
        requested_mode,
        junction_compatible,
        true,
    )
}

#[cfg_attr(not(windows), allow(unused_variables))]
pub(crate) fn install_skill_target_with_options(
    library_dir: &Path,
    target_path: &Path,
    requested_mode: SkillInstallMode,
    junction_compatible: bool,
    allow_true_symlink: bool,
) -> ZevanResult<(SkillInstallMode, Option<InstallFallbackReason>)> {
    if same_target_slot(library_dir, target_path) {
        return Ok((SkillInstallMode::Link, None));
    }

    if let Some(parent) = target_path.parent() {
        fs::create_dir_all(parent)?;
    }
    if target_path.exists() || is_link_entry(target_path) {
        remove_installed_skill_target(target_path)?;
    }

    if requested_mode == SkillInstallMode::Copy {
        copy_skill_dir_clean(library_dir, target_path)?;
        return Ok((SkillInstallMode::Copy, None));
    }

    if is_wsl_or_network_path(target_path) || is_wsl_or_network_path(library_dir) {
        copy_skill_dir_clean(library_dir, target_path)?;
        return Ok((SkillInstallMode::Copy, Some(InstallFallbackReason::WslPath)));
    }

    match create_dir_link(
        library_dir,
        target_path,
        junction_compatible,
        allow_true_symlink,
    ) {
        Ok(()) => Ok((SkillInstallMode::Link, None)),
        Err(reason) => {
            copy_skill_dir_clean(library_dir, target_path)?;
            Ok((SkillInstallMode::Copy, Some(reason)))
        }
    }
}

#[cfg(windows)]
fn create_dir_link(
    source_dir: &Path,
    target_link: &Path,
    junction_compatible: bool,
    allow_true_symlink: bool,
) -> Result<(), InstallFallbackReason> {
    let src_clean = strip_verbatim_prefix(source_dir);
    let dst_clean = strip_verbatim_prefix(target_link);

    // Prefer a true Windows directory symlink when Developer Mode or privilege allows it
    if allow_true_symlink && std::os::windows::fs::symlink_dir(&src_clean, &dst_clean).is_ok() {
        return Ok(());
    }

    // Do not fall back to NTFS Directory Junction for clients such as Go-based runtimes
    if !junction_compatible {
        return Err(InstallFallbackReason::WindowsJunctionIncompatible);
    }

    let src_str = src_clean.to_string_lossy();
    let dst_str = dst_clean.to_string_lossy();
    if [&src_str, &dst_str].iter().any(|s| {
        s.chars()
            .any(|c| c.is_control() || matches!(c, '"' | '%' | '!'))
    }) {
        return Err(InstallFallbackReason::SymlinkUnsupported);
    }
    let mut cmd = Command::new("cmd.exe");
    cmd.creation_flags(CREATE_NO_WINDOW)
        .arg("/D")
        .arg("/C")
        .raw_arg(format!("mklink /J \"{dst_str}\" \"{src_str}\""));
    let Ok(out) = cmd.output() else {
        return Err(InstallFallbackReason::SymlinkUnsupported);
    };
    if out.status.success() && is_link_entry(target_link) {
        Ok(())
    } else {
        Err(InstallFallbackReason::SymlinkUnsupported)
    }
}

#[cfg(unix)]
fn create_dir_link(
    source_dir: &Path,
    target_link: &Path,
    _junction_compatible: bool,
    _allow_true_symlink: bool,
) -> Result<(), InstallFallbackReason> {
    std::os::unix::fs::symlink(source_dir, target_link)
        .map_err(|_| InstallFallbackReason::SymlinkUnsupported)
}

/// Returns whether a link target resolves to the same directory as `expected_library_dir`.
pub(crate) fn link_points_to(link_path: &Path, expected_library_dir: &Path) -> bool {
    if !is_link_entry(link_path) {
        return false;
    }
    let Ok(canon_link) = fs::canonicalize(link_path) else {
        return false;
    };
    let Ok(canon_expected) = fs::canonicalize(expected_library_dir) else {
        return false;
    };
    canon_link == canon_expected
}

/// Captures the stored destination of a link that still points to the expected directory.
pub(crate) fn owned_link_target(link: &Path, expected: &Path) -> Option<PathBuf> {
    let raw = fs::read_link(link).ok()?;
    let resolved = if raw.is_relative() {
        fs::canonicalize(link.parent()?).ok()?.join(&raw)
    } else {
        raw.clone()
    };
    let actual = fs::canonicalize(resolved).ok()?;
    (actual == fs::canonicalize(expected).ok()?).then_some(raw)
}

/// Detects whether `subpath` or any intermediate ancestor inside `base_dir` is an NTFS Junction or symlink.
pub(crate) fn detect_junction_redirection(
    base_dir: &Path,
    subpath: &str,
) -> Option<(String, String)> {
    if is_link_entry(base_dir)
        && let Ok(target) = resolve_link_target(base_dir)
    {
        return Some((format_posix_path(base_dir), format_posix_path(&target)));
    }
    let mut cur = base_dir.to_path_buf();
    for seg in subpath.split('/').filter(|s| !s.is_empty() && *s != ".") {
        cur.push(seg);
        if is_link_entry(&cur)
            && let Ok(target) = resolve_link_target(&cur)
        {
            return Some((format_posix_path(&cur), format_posix_path(&target)));
        }
    }
    None
}

fn resolve_link_target(link_path: &Path) -> std::io::Result<PathBuf> {
    if let Ok(canon) = fs::canonicalize(link_path) {
        return Ok(canon);
    }
    let raw = fs::read_link(link_path)?;
    if raw.is_relative()
        && let Some(parent) = link_path.parent()
    {
        return Ok(parent.join(raw));
    }
    Ok(raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parent_symlink_overlap_and_category_dir_guard() {
        let dir = tempfile::tempdir().unwrap();
        let store_payload = dir.path().join("store").join("sk_1").join("demo");
        fs::create_dir_all(&store_payload).unwrap();
        fs::write(
            store_payload.join("SKILL.md"),
            "---\nname: demo\n---\nBody\n",
        )
        .unwrap();

        let shared_root = dir.path().join("agents").join("skills");
        fs::create_dir_all(&shared_root).unwrap();
        let client_root = dir.path().join("client").join("skills");
        let (mode, _) =
            install_skill_target(&shared_root, &client_root, SkillInstallMode::Link, true).unwrap();
        assert_eq!(mode, SkillInstallMode::Link);
        assert!(paths_overlap(
            &shared_root.join("demo"),
            &client_root.join("demo")
        ));

        // Category directory with nested skills cannot be removed or overwritten
        let category = dir.path().join("category");
        fs::create_dir_all(category.join("sub-skill")).unwrap();
        fs::write(
            category.join("sub-skill").join("SKILL.md"),
            "---\nname: sub-skill\n---\nBody\n",
        )
        .unwrap();
        assert!(assert_not_category_dir(&category).is_err());
        assert!(remove_installed_skill_target(&category).is_err());
        assert!(category.join("sub-skill").join("SKILL.md").is_file());

        // Short-circuit when source and target share the same physical folder
        let (noop_mode, noop_reason) =
            install_skill_target(&store_payload, &store_payload, SkillInstallMode::Link, true)
                .unwrap();
        assert_eq!(noop_mode, SkillInstallMode::Link);
        assert!(noop_reason.is_none());
        assert!(store_payload.join("SKILL.md").is_file());

        // Non-Dev-Mode fallback on Windows respects junction_compatible flag
        #[cfg(windows)]
        {
            let target_no_j = dir.path().join("ag").join("demo");
            let (m1, r1) = install_skill_target_with_options(
                &store_payload,
                &target_no_j,
                SkillInstallMode::Link,
                false,
                false,
            )
            .unwrap();
            assert_eq!(m1, SkillInstallMode::Copy);
            assert_eq!(r1, Some(InstallFallbackReason::WindowsJunctionIncompatible));
            assert!(!is_link_entry(&target_no_j));
            assert!(target_no_j.join("SKILL.md").is_file());

            let target_j = dir.path().join("cursor").join("demo");
            let (m2, r2) = install_skill_target_with_options(
                &store_payload,
                &target_j,
                SkillInstallMode::Link,
                true,
                false,
            )
            .unwrap();
            assert_eq!(m2, SkillInstallMode::Link);
            assert!(r2.is_none());
            assert!(is_link_entry(&target_j));
            remove_installed_skill_target(&target_j).unwrap();
            assert!(store_payload.join("SKILL.md").is_file());
        }

        remove_managed_target(&client_root).unwrap();
    }

    #[test]
    fn leaf_symlink_to_library_converts_from_link_to_copy_via_slot_path() {
        let dir = tempfile::tempdir().unwrap();
        let library_dir = dir.path().join("store/sk_1/demo");
        fs::create_dir_all(&library_dir).unwrap();
        fs::write(library_dir.join("SKILL.md"), "---\nname: demo\n---\nBody\n").unwrap();

        let target_dir = dir.path().join("cursor/demo");
        let (link_mode, _) =
            install_skill_target(&library_dir, &target_dir, SkillInstallMode::Link, true).unwrap();
        if link_mode == SkillInstallMode::Link {
            assert!(!same_target_slot(&library_dir, &target_dir));
            let (copy_mode, _) =
                install_skill_target(&library_dir, &target_dir, SkillInstallMode::Copy, true)
                    .unwrap();
            assert_eq!(copy_mode, SkillInstallMode::Copy);
            assert!(!is_link_entry(&target_dir));
            assert!(target_dir.join("SKILL.md").is_file());
            assert!(library_dir.join("SKILL.md").is_file());
        }

        assert!(is_wsl_or_network_path(Path::new(
            r"\\?\UNC\fileserver\share"
        )));
        assert!(is_wsl_or_network_path(Path::new(r"\\?\unc\wsl$\Ubuntu")));
        assert!(!is_wsl_or_network_path(Path::new(r"\\?\C:\skills")));
    }

    #[test]
    fn junction_is_detected_as_link_entry_when_present() {
        let dir = tempfile::tempdir().unwrap();
        let regular = dir.path().join("regular");
        fs::create_dir_all(&regular).unwrap();
        assert!(!is_link_entry(&regular));

        #[cfg(windows)]
        {
            let junction = dir.path().join("junction");
            let (mode, _) =
                install_skill_target(&regular, &junction, SkillInstallMode::Link, true).unwrap();
            if mode == SkillInstallMode::Link {
                assert!(is_link_entry(&junction));
                remove_managed_target(&junction).unwrap();
                assert!(!junction.exists());
                assert!(regular.is_dir());
            }
        }
    }
}
