//! Archive packing/extraction and OS file manager launching.

use std::{
    collections::HashSet,
    fs,
    io::{Cursor, Read, Write},
    path::{Component, Path, PathBuf},
    process::Command,
};

#[cfg(windows)]
use std::{
    os::windows::process::CommandExt,
    process::{Child, Stdio},
    time::{Duration, Instant},
};

use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};

#[cfg(windows)]
use crate::skills::fs_util::format_windows_native_path;
use crate::{
    error::{ZevanError, ZevanResult},
    skills::{
        fs_links::{assert_not_category_dir, is_link_entry, remove_managed_target},
        fs_util::{
            MAX_SINGLE_FILE_BYTES, collect_skill_tree_with_limits, format_posix_path,
            set_path_executable, should_ignore_rel_path, strip_verbatim_prefix, validate_skill_id,
            validate_skill_rel_path,
        },
    },
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_ARCHIVE_ENTRIES: usize = 5000;
const MAX_ARCHIVE_UNCOMPRESSED_BYTES: u64 = 100 * 1024 * 1024;
#[cfg(windows)]
const TRASH_TIMEOUT: Duration = Duration::from_secs(15);

/// Configurable entry count, expanded byte, and per-file bounds for skill ZIP archives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ArchiveLimits {
    pub max_entries: usize,
    pub max_uncompressed_bytes: u64,
    pub max_single_file_bytes: u64,
}

impl Default for ArchiveLimits {
    fn default() -> Self {
        Self {
            max_entries: MAX_ARCHIVE_ENTRIES,
            max_uncompressed_bytes: MAX_ARCHIVE_UNCOMPRESSED_BYTES,
            max_single_file_bytes: MAX_SINGLE_FILE_BYTES,
        }
    }
}

fn has_windows_drive_prefix(raw: &str) -> bool {
    let b = raw.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

fn check_archive_collision(
    norm_rel: &str,
    is_dir: bool,
    seen_files: &mut HashSet<String>,
    seen_dirs: &mut HashSet<String>,
) -> ZevanResult<()> {
    let lower = norm_rel.to_ascii_lowercase();
    let mut prefix = String::new();
    let parts: Vec<&str> = lower.split('/').collect();
    for seg in parts.iter().take(parts.len().saturating_sub(1)) {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(seg);
        if seen_files.contains(&prefix) {
            return Err(ZevanError::Validation(format!(
                "archive path `{norm_rel}` collides with existing file `{prefix}`"
            )));
        }
        seen_dirs.insert(prefix.clone());
    }
    if is_dir {
        if seen_files.contains(&lower) {
            return Err(ZevanError::Validation(format!(
                "archive directory `{norm_rel}` collides with existing file"
            )));
        }
        seen_dirs.insert(lower);
    } else {
        if seen_files.contains(&lower) || seen_dirs.contains(&lower) {
            return Err(ZevanError::Validation(format!(
                "archive entry `{norm_rel}` collides case-insensitively with an existing path"
            )));
        }
        seen_files.insert(lower);
    }
    Ok(())
}

fn validate_archive_entries(count: usize, max_entries: usize) -> ZevanResult<()> {
    if count > max_entries {
        return Err(ZevanError::Validation(format!(
            "archive contains too many entries ({count} > {max_entries})",
        )));
    }
    Ok(())
}

fn account_archive_file(
    path: &str,
    size: u64,
    total_bytes: &mut u64,
    limits: ArchiveLimits,
) -> ZevanResult<()> {
    if size > limits.max_single_file_bytes {
        return Err(ZevanError::Validation(format!(
            "archive file `{path}` exceeds size limit"
        )));
    }
    *total_bytes += size;
    if *total_bytes > limits.max_uncompressed_bytes {
        return Err(ZevanError::Validation(
            "archive uncompressed size exceeds safety limit".into(),
        ));
    }
    Ok(())
}

/// Safely extracts a ZIP archive into `dest_dir`, blocking traversal, symlinks, and oversized payloads.
pub(crate) fn extract_zip_bytes_safely(zip_bytes: &[u8], dest_dir: &Path) -> ZevanResult<usize> {
    extract_zip_bytes_safely_with_limits(zip_bytes, dest_dir, ArchiveLimits::default())
}

/// Safely extracts a ZIP archive into `dest_dir` while enforcing explicit entry and byte limits.
pub(crate) fn extract_zip_bytes_safely_with_limits(
    zip_bytes: &[u8],
    dest_dir: &Path,
    limits: ArchiveLimits,
) -> ZevanResult<usize> {
    let mut archive = ZipArchive::new(Cursor::new(zip_bytes))
        .map_err(|e| ZevanError::Validation(format!("invalid ZIP archive: {e}")))?;
    validate_archive_entries(archive.len(), limits.max_entries)?;
    fs::create_dir_all(dest_dir)?;
    let canon_dest = fs::canonicalize(dest_dir)?;
    let mut total_written = 0u64;
    let mut extracted_files = 0usize;

    let mut seen_files = HashSet::new();
    let mut seen_dirs = HashSet::new();

    for idx in 0..archive.len() {
        let mut entry = archive.by_index(idx).map_err(|e| {
            ZevanError::Validation(format!("failed to read archive entry #{idx}: {e}"))
        })?;
        let raw_name_cow = entry.name().map_err(|e| {
            ZevanError::Validation(format!("archive entry #{idx} has invalid filename: {e}"))
        })?;
        if entry.is_symlink() {
            return Err(ZevanError::Validation(format!(
                "archive contains forbidden symlink entry `{raw_name_cow}`"
            )));
        }
        let raw_name = raw_name_cow.replace('\\', "/");
        if raw_name.contains('\0')
            || raw_name.starts_with('/')
            || has_windows_drive_prefix(&raw_name)
        {
            return Err(ZevanError::Validation(format!(
                "archive entry `{raw_name}` escapes target directory"
            )));
        }
        let Some(enclosed) = entry.enclosed_name() else {
            return Err(ZevanError::Validation(format!(
                "archive entry `{raw_name}` contains invalid path traversal"
            )));
        };
        let rel_str = format_posix_path(&enclosed);
        if rel_str.is_empty() || rel_str == "." || should_ignore_rel_path(&rel_str) {
            continue;
        }
        let rel_trimmed = if entry.is_dir() {
            rel_str.trim_end_matches('/')
        } else {
            rel_str.as_str()
        };
        if rel_trimmed.is_empty() {
            continue;
        }
        let norm_rel = validate_skill_rel_path(rel_trimmed)?;
        check_archive_collision(&norm_rel, entry.is_dir(), &mut seen_files, &mut seen_dirs)?;

        let target = canon_dest.join(&norm_rel);
        if !target.starts_with(&canon_dest) {
            return Err(ZevanError::Validation(format!(
                "archive entry `{raw_name}` escapes destination"
            )));
        }
        if entry.is_dir() {
            fs::create_dir_all(&target)?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        let is_executable = entry.unix_mode().is_some_and(|m| (m & 0o111) != 0);
        let remaining = limits.max_uncompressed_bytes.saturating_sub(total_written);
        let mut estimated = total_written;
        account_archive_file(&rel_str, entry.size(), &mut estimated, limits)?;
        let mut limited = (&mut entry).take(limits.max_single_file_bytes.min(remaining) + 1);
        let mut buf = Vec::new();
        limited.read_to_end(&mut buf)?;
        account_archive_file(&rel_str, buf.len() as u64, &mut total_written, limits)?;
        fs::write(&target, &buf)?;
        set_path_executable(&target, is_executable)?;
        extracted_files += 1;
    }

    Ok(extracted_files)
}

/// Packs a collection of `(skill_id, skill_dir)` folders into a single DEFLATE ZIP byte vector.
#[cfg(test)]
pub(crate) fn pack_skills_to_zip_bytes(items: &[(String, PathBuf)]) -> ZevanResult<Vec<u8>> {
    pack_skills_to_zip_bytes_with_limits(items, ArchiveLimits::default())
}

/// Packs `(skill_id, skill_dir)` folders into a DEFLATE ZIP byte vector under explicit archive limits.
pub(crate) fn pack_skills_to_zip_bytes_with_limits(
    items: &[(String, PathBuf)],
    limits: ArchiveLimits,
) -> ZevanResult<Vec<u8>> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = ZipWriter::new(&mut cursor);
        let mut entry_count = 0;
        let mut total_bytes = 0;
        let mut seen_files = HashSet::new();
        let mut seen_dirs = HashSet::new();
        for (skill_id, dir) in items {
            validate_skill_id(skill_id)?;
            if !dir.is_dir() {
                continue;
            }
            let tree = collect_skill_tree_with_limits(
                dir,
                limits.max_entries.saturating_sub(entry_count),
                limits.max_uncompressed_bytes.saturating_sub(total_bytes),
                limits.max_single_file_bytes,
            )?;
            entry_count += tree.file_count;
            total_bytes += tree.total_bytes;
            for file in tree.files {
                let zip_path = validate_skill_rel_path(&format!("{skill_id}/{}", file.rel_path))?;
                check_archive_collision(&zip_path, false, &mut seen_files, &mut seen_dirs)?;
                let opts = SimpleFileOptions::default()
                    .compression_method(CompressionMethod::Deflated)
                    .unix_permissions(if file.is_executable { 0o755 } else { 0o644 });
                writer
                    .start_file(zip_path, opts)
                    .map_err(|e| ZevanError::Internal(format!("zip write error: {e}")))?;
                writer.write_all(&file.bytes)?;
            }
        }
        writer
            .finish()
            .map_err(|e| ZevanError::Internal(format!("zip finalize error: {e}")))?;
    }
    Ok(cursor.into_inner())
}

fn expand_tilde_open_target(raw: &str, home_dir: Option<&Path>) -> ZevanResult<PathBuf> {
    if raw == "~" {
        return home_dir
            .map(Path::to_path_buf)
            .ok_or_else(|| ZevanError::NotFound("unable to determine home directory".into()));
    }
    let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix(r"~\")) else {
        return Ok(PathBuf::from(raw));
    };
    let home = home_dir
        .ok_or_else(|| ZevanError::NotFound("unable to determine home directory".into()))?;
    if rest.starts_with('/') || rest.starts_with('\\') || has_windows_drive_prefix(rest) {
        return Err(ZevanError::Validation(format!(
            "invalid tilde path `{raw}`"
        )));
    }
    let mut joined = home.to_path_buf();
    for comp in Path::new(rest).components() {
        match comp {
            Component::Normal(seg) => joined.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(ZevanError::Validation(format!(
                    "invalid tilde path `{raw}`"
                )));
            }
        }
    }
    Ok(joined)
}

/// Resolves an open-directory request by expanding leading `~` and walking ancestors to the first existing directory.
pub(crate) fn resolve_open_directory_target(
    raw_path: &str,
    home_dir: Option<&Path>,
) -> ZevanResult<PathBuf> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(ZevanError::Validation(
            "directory path cannot be empty".into(),
        ));
    }
    let expanded = expand_tilde_open_target(trimmed, home_dir)?;
    let clean = strip_verbatim_prefix(&expanded);
    if clean.is_dir() {
        return Ok(clean);
    }
    let mut cursor = clean.parent();
    while let Some(candidate) = cursor {
        if candidate.is_dir() {
            return Ok(strip_verbatim_prefix(candidate));
        }
        if home_dir.is_some_and(|h| candidate == h) {
            break;
        }
        cursor = candidate.parent();
    }
    Err(ZevanError::NotFound(format!(
        "directory does not exist: {}",
        format_posix_path(&clean)
    )))
}

/// Opens an existing directory (or its nearest existing ancestor) in the OS file manager.
pub fn open_directory_in_file_manager(raw_path: &str) -> ZevanResult<String> {
    let resolved = resolve_open_directory_target(raw_path, dirs::home_dir().as_deref())?;
    let os_target = strip_verbatim_prefix(&resolved);
    #[cfg(windows)]
    {
        let win_target = format_windows_native_path(&os_target.to_string_lossy());
        Command::new("explorer.exe").arg(&win_target).spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        let mut child = Command::new("open").arg(&os_target).spawn()?;
        let _ = std::thread::Builder::new()
            .name("zevan-open-dir-reaper".into())
            .spawn(move || {
                let _ = child.wait();
            });
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut child = Command::new("xdg-open").arg(&os_target).spawn()?;
        let _ = std::thread::Builder::new()
            .name("zevan-open-dir-reaper".into())
            .spawn(move || {
                let _ = child.wait();
            });
    }

    Ok(format_posix_path(&os_target))
}

/// Moves an unmanaged global/client skill directory to the OS Recycle Bin / Trash cleanly.
pub(crate) fn move_to_trash(path: &Path) -> ZevanResult<()> {
    if fs::symlink_metadata(path).is_err() {
        return Ok(());
    }
    assert_not_category_dir(path)?;
    // Never follow an external symlink or Windows junction when deleting
    if is_link_entry(path) {
        return remove_managed_target(path);
    }

    let clean = strip_verbatim_prefix(path);
    #[cfg(windows)]
    {
        let native = format_windows_native_path(&clean.to_string_lossy());
        let ps_script = concat!(
            "$sig = '[DllImport(\"shell32.dll\", CharSet=CharSet.Unicode)] ",
            "public static extern int SHFileOperation(ref SHFILEOPSTRUCT lpFileOp); ",
            "[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] ",
            "public struct SHFILEOPSTRUCT { public IntPtr hwnd; public uint wFunc; ",
            "public string pFrom; public string pTo; public ushort fFlags; ",
            "[MarshalAs(UnmanagedType.Bool)] public bool fAnyOperationsAborted; ",
            "public IntPtr hNameMappings; public string lpszProgressTitle; }'; ",
            "Add-Type -MemberDefinition $sig -Name Win32FileOp -Namespace ZevanTrash | Out-Null; ",
            "$op = New-Object ZevanTrash.Win32FileOp+SHFILEOPSTRUCT; ",
            "$op.wFunc = 3; $op.pFrom = $env:ZEVAN_TRASH_PATH + [char]0 + [char]0; ",
            "$op.fFlags = 0x0454; ",
            "$rc = [ZevanTrash.Win32FileOp]::SHFileOperation([ref]$op); ",
            "if ($rc -ne 0 -or $op.fAnyOperationsAborted) { ",
            "Write-Error (\"SHFileOperation failed with code \" + $rc); exit 1 }"
        );
        let mut cmd = Command::new("powershell.exe");
        cmd.creation_flags(CREATE_NO_WINDOW)
            .env("ZEVAN_TRASH_PATH", &native)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                ps_script,
            ]);
        let child = cmd.spawn()?;
        let (status, stderr) = wait_child_with_timeout(child, TRASH_TIMEOUT)?;
        if !status.success() {
            return Err(ZevanError::Internal(format!(
                "failed to move skill to Recycle Bin: {}",
                stderr.trim()
            )));
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        // Use Foundation NSFileManager via JXA so hidden dot directories and headless runs avoid Finder AppleEvents (-1728 / TCC prompts).
        let target = crate::skills::fs_links::resolve_slot_path(&clean);
        const MACOS_TRASH_JXA: &str = concat!(
            "ObjC.import('Foundation');",
            "function run(argv) {",
            " if (!argv || argv.length === 0 || !argv[0]) {",
            " throw new Error('missing target path');",
            " }",
            " var url = $.NSURL.fileURLWithPath($(argv[0]));",
            " var resulting = Ref();",
            " var error = Ref();",
            " var ok = $.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, resulting, error);",
            " if (!ok) {",
            " var detail = 'unknown NSFileManager error';",
            " if (error[0]) {",
            " try {",
            " var desc = error[0].localizedDescription;",
            " if (desc) { detail = String(ObjC.unwrap(desc) || detail); }",
            " } catch (_) {}",
            " }",
            " throw new Error(detail);",
            " }",
            "}"
        );
        let output = Command::new("osascript")
            .args(["-l", "JavaScript", "-e", MACOS_TRASH_JXA, "--"])
            .arg(&target)
            .output()?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(ZevanError::Internal(format!(
                "failed to move skill to Trash: {stderr}"
            )));
        }
        Ok(())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(out) = Command::new("gio").arg("trash").arg(&clean).output()
            && out.status.success()
        {
            return Ok(());
        }
        if let Ok(out) = Command::new("trash-put").arg(&clean).output()
            && out.status.success()
        {
            return Ok(());
        }
        move_to_xdg_trash(&clean)
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn move_to_xdg_trash(path: &Path) -> ZevanResult<()> {
    let trash_root = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|h| h.join(".local").join("share")))
        .ok_or_else(|| ZevanError::Internal("unable to locate XDG Trash directory".into()))?
        .join("Trash");
    let files_dir = trash_root.join("files");
    let info_dir = trash_root.join("info");
    fs::create_dir_all(&files_dir)?;
    fs::create_dir_all(&info_dir)?;

    let base_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("skill")
        .to_string();
    let mut dest_name = base_name.clone();
    let mut idx = 2u32;
    while files_dir.join(&dest_name).exists()
        || info_dir.join(format!("{dest_name}.trashinfo")).exists()
    {
        dest_name = format!("{base_name}.{idx}");
        idx += 1;
    }

    let encoded_orig = url::Url::from_file_path(path)
        .map(|u| u.path().to_string())
        .unwrap_or_else(|_| path.to_string_lossy().into_owned());
    let deleted_at = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S");
    let info_body = format!("[Trash Info]\nPath={encoded_orig}\nDeletionDate={deleted_at}\n");
    let info_path = info_dir.join(format!("{dest_name}.trashinfo"));
    fs::write(&info_path, info_body)?;

    let dest_path = files_dir.join(&dest_name);
    if fs::rename(path, &dest_path).is_err() {
        let copy_res = (|| -> ZevanResult<()> {
            if fs::symlink_metadata(path).is_ok_and(|m| m.is_dir()) {
                crate::skills::fs_util::copy_skill_dir_clean(path, &dest_path)?;
            } else {
                fs::copy(path, &dest_path)?;
            }
            crate::skills::fs_util::remove_dir_all_force(path)?;
            Ok(())
        })();
        if let Err(err) = copy_res {
            let _ = fs::remove_file(&info_path);
            let _ = crate::skills::fs_util::remove_dir_all_force(&dest_path);
            return Err(err);
        }
    }
    Ok(())
}

#[cfg(windows)]
fn wait_child_with_timeout(
    mut child: Child,
    timeout: Duration,
) -> ZevanResult<(std::process::ExitStatus, String)> {
    let stderr_handle = child.stderr.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = String::new();
            let _ = pipe.read_to_string(&mut buf);
            buf
        })
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(h) = stderr_handle {
                let _ = h.join();
            }
            return Err(ZevanError::Internal(
                "timed out moving skill to Recycle Bin".into(),
            ));
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    Ok((status, stderr))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::SkillInstallMode,
        skills::fs_links::{
            detect_junction_redirection, install_skill_target, link_points_to,
            remove_managed_target,
        },
        skills::git_exclude::{is_git_info_excluded, update_git_info_exclude},
    };

    #[test]
    fn zip_extraction_blocks_traversal_and_extracts_valid_skill() {
        let mut evil_buf = Cursor::new(Vec::new());
        {
            let mut zw = ZipWriter::new(&mut evil_buf);
            let opts = SimpleFileOptions::default();
            zw.start_file("../evil.txt", opts).unwrap();
            zw.write_all(b"boom").unwrap();
            zw.finish().unwrap();
        }
        let dir = tempfile::tempdir().unwrap();
        assert!(extract_zip_bytes_safely(&evil_buf.into_inner(), &dir.path().join("out")).is_err());

        let mut good_buf = Cursor::new(Vec::new());
        {
            let mut zw = ZipWriter::new(&mut good_buf);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zw.start_file("my-skill/SKILL.md", opts).unwrap();
            zw.write_all(b"---\nname: My Skill\n---\nHello").unwrap();
            zw.finish().unwrap();
        }
        let ok_dir = dir.path().join("ok");
        let count = extract_zip_bytes_safely(&good_buf.into_inner(), &ok_dir).unwrap();
        assert_eq!(count, 1);
        assert!(ok_dir.join("my-skill").join("SKILL.md").is_file());
    }

    #[test]
    fn git_exclude_and_junction_detection_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let lib = dir.path().join("lib").join("sk_1");
        fs::create_dir_all(&lib).unwrap();
        fs::write(lib.join("SKILL.md"), b"---\nname: Demo\n---\nBody\n").unwrap();

        let repo = dir.path().join("repo");
        fs::create_dir_all(repo.join(".git").join("info")).unwrap();
        let agents_skills = repo.join(".agents").join("skills");
        fs::create_dir_all(&agents_skills).unwrap();
        let target = agents_skills.join("demo");

        let (mode, fallback) =
            install_skill_target(&lib, &target, SkillInstallMode::Link, true).unwrap();
        assert_eq!(mode, SkillInstallMode::Link, "fallback={fallback:?}");
        assert!(link_points_to(&target, &lib));

        assert!(update_git_info_exclude(&repo, &target, true).unwrap());
        assert!(update_git_info_exclude(&repo, &target, true).unwrap());
        assert!(is_git_info_excluded(&repo, &target));
        let exclude_text =
            fs::read_to_string(repo.join(".git").join("info").join("exclude")).unwrap();
        assert_eq!(exclude_text.matches(".agents/skills/demo").count(), 1);
        assert!(!repo.join(".gitignore").exists());

        remove_managed_target(&target).unwrap();
        assert!(!target.exists());
        assert!(lib.join("SKILL.md").is_file());
        assert!(
            fs::read_to_string(lib.join("SKILL.md"))
                .unwrap()
                .contains("name: Demo")
        );
        assert!(update_git_info_exclude(&repo, &target, false).unwrap());
        assert!(!is_git_info_excluded(&repo, &target));

        let shared_cfg = dir.path().join("shared_agents");
        fs::create_dir_all(shared_cfg.join("skills")).unwrap();
        let main_proj = dir.path().join("main");
        fs::create_dir_all(&main_proj).unwrap();
        let main_agents = main_proj.join(".agents");
        let _ =
            install_skill_target(&shared_cfg, &main_agents, SkillInstallMode::Link, true).unwrap();
        let detected = detect_junction_redirection(&main_proj, ".agents/skills");
        assert!(detected.is_some());
        remove_managed_target(&main_agents).unwrap();
    }

    #[test]
    fn extract_zip_blocks_drive_prefix_case_collisions_and_file_dir_conflicts() {
        let dir = tempfile::tempdir().unwrap();
        let make_zip = |names: &[(&str, &[u8])]| {
            let mut buf = Cursor::new(Vec::new());
            {
                let mut w = ZipWriter::new(&mut buf);
                let opts = SimpleFileOptions::default();
                for (name, body) in names {
                    w.start_file(*name, opts).unwrap();
                    w.write_all(body).unwrap();
                }
                w.finish().unwrap();
            }
            buf.into_inner()
        };

        let drive_zip = make_zip(&[(r"C:\evil\SKILL.md", b"x")]);
        assert!(extract_zip_bytes_safely(&drive_zip, &dir.path().join("z1")).is_err());

        let dup_zip = make_zip(&[("demo/SKILL.md", b"a"), ("demo/skill.md", b"b")]);
        assert!(extract_zip_bytes_safely(&dup_zip, &dir.path().join("z2")).is_err());

        let clash_zip = make_zip(&[("demo/docs", b"file"), ("demo/DOCS/guide.md", b"nested")]);
        assert!(extract_zip_bytes_safely(&clash_zip, &dir.path().join("z3")).is_err());

        let trailing_dot_zip = make_zip(&[("demo/bad.", b"x")]);
        assert!(extract_zip_bytes_safely(&trailing_dot_zip, &dir.path().join("z4")).is_err());
    }

    #[test]
    fn resolve_open_directory_expands_tilde_and_walks_multi_level_ancestors() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let existing_sub = home.join("workspace/skills");
        fs::create_dir_all(&existing_sub).unwrap();

        assert_eq!(
            resolve_open_directory_target("~", Some(&home)).unwrap(),
            home
        );
        assert_eq!(
            resolve_open_directory_target("~/workspace/skills/missing/a/b", Some(&home)).unwrap(),
            existing_sub
        );
        assert_eq!(
            resolve_open_directory_target(
                &home.join("missing/x/y/z").to_string_lossy(),
                Some(&home)
            )
            .unwrap(),
            home
        );
        assert!(resolve_open_directory_target(r"~/C:\Windows", Some(&home)).is_err());
        assert!(resolve_open_directory_target("~//etc", Some(&home)).is_err());
    }

    #[test]
    fn packing_rejects_entry_and_expanded_size_overflow() {
        let tmp = tempfile::tempdir().unwrap();
        let entries = tmp.path().join("entries");
        let large = tmp.path().join("large");
        fs::create_dir(&entries).unwrap();
        fs::create_dir(&large).unwrap();
        for n in 0..=MAX_ARCHIVE_ENTRIES {
            fs::write(entries.join(format!("{n}.txt")), []).unwrap();
        }
        let result = pack_skills_to_zip_bytes(&[("sk_entries".into(), entries)]);
        assert!(
            matches!(result, Err(ZevanError::Validation(msg)) if msg.contains("too many entries"))
        );

        for n in 0..7 {
            let file = fs::File::create(large.join(format!("{n}.txt"))).unwrap();
            file.set_len(15 * 1024 * 1024).unwrap();
        }
        let result = pack_skills_to_zip_bytes(&[("sk_large".into(), large)]);
        assert!(
            matches!(result, Err(ZevanError::Validation(msg)) if msg.contains("uncompressed size"))
        );
    }
}
