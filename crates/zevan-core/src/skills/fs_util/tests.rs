use super::*;
use crate::skills::fs_links::remove_managed_target;

#[test]
fn path_validation_blocks_traversal_reserved_names_and_symlinks() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("skill-root");
    let outside = dir.path().join("outside-secret");
    fs::create_dir_all(root.join("references")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.txt"), b"top-secret").unwrap();

    assert!(resolve_contained_path(&root, "references/guide.md").is_ok());
    for bad in [
        "../outside",
        "references/../../outside",
        "/etc/passwd",
        r"C:\Windows\win.ini",
        "CON",
        "references/nul.txt",
        "bad\0path",
        "",
    ] {
        assert!(
            resolve_contained_path(&root, bad).is_err(),
            "expected `{bad}` to be blocked"
        );
    }

    // Verify symlink escape inside skill root is blocked
    let link_inside = root.join("escape-link");
    #[cfg(windows)]
    let linked = crate::skills::fs_links::install_skill_target(
        &outside,
        &link_inside,
        crate::config::SkillInstallMode::Link,
        true,
    )
    .is_ok_and(|(m, _)| m == crate::config::SkillInstallMode::Link);
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&outside, &link_inside).is_ok();
    if linked {
        assert!(resolve_contained_path(&root, "escape-link/secret.txt").is_err());
        assert!(collect_skill_tree(&root).is_err());
        let san = collect_skill_tree_sanitized(&root).unwrap();
        assert_eq!(san.skipped_symlinks, vec!["escape-link"]);
        remove_managed_target(&link_inside).unwrap();
    }
}

#[test]
fn crlf_normalization_junk_ignore_and_snapshot_blob_guard() {
    let dir = tempfile::tempdir().unwrap();
    let a = dir.path().join("a");
    let b = dir.path().join("b");
    fs::create_dir_all(a.join("__pycache__")).unwrap();
    fs::create_dir_all(a.join("node_modules")).unwrap();
    fs::create_dir_all(a.join(".venv")).unwrap();
    fs::create_dir_all(&b).unwrap();

    fs::write(a.join("SKILL.md"), b"---\r\nname: demo\r\n---\r\nLine\r\n").unwrap();
    fs::write(b.join("SKILL.md"), b"---\nname: demo\n---\nLine\n").unwrap();
    fs::write(a.join("__pycache__/x.pyc"), b"junk").unwrap();
    fs::write(a.join("node_modules/pkg.js"), b"junk").unwrap();
    fs::write(a.join(".venv/cfg"), b"junk").unwrap();
    fs::write(a.join("desktop.ini"), b"junk").unwrap();

    let ta = collect_skill_tree(&a).unwrap();
    let tb = collect_skill_tree(&b).unwrap();
    assert_eq!(ta.file_count, 1);
    assert_eq!(ta.content_hash, tb.content_hash);

    fs::write(a.join("bin.dat"), b"\x00\x01\x02").unwrap();
    fs::write(a.join("huge.txt"), vec![b'x'; MAX_TEXT_SNAPSHOT_BYTES + 16]).unwrap();
    let t_with_assets = collect_skill_tree(&a).unwrap();
    let blob_store = dir.path().join("blob-store");
    let (_, recs) =
        build_version_snapshot_records(&blob_store, "sk1", 1, "edit", None, 10, &t_with_assets)
            .unwrap();
    assert!(
        recs.iter()
            .find(|r| r.rel_path == "bin.dat")
            .unwrap()
            .content_blob
            .is_empty()
    );
    assert!(
        recs.iter()
            .find(|r| r.rel_path == "huge.txt")
            .unwrap()
            .content_blob
            .is_empty()
    );
    assert!(
        !recs
            .iter()
            .find(|r| r.rel_path == "SKILL.md")
            .unwrap()
            .content_blob
            .is_empty()
    );
    // Deleting assets from live disk still restores cleanly from `.blobs`
    fs::remove_file(a.join("bin.dat")).unwrap();
    fs::remove_file(a.join("huge.txt")).unwrap();
    write_version_files_to_dir(&blob_store, &a, &recs).unwrap();
    assert_eq!(fs::read(a.join("bin.dat")).unwrap(), b"\x00\x01\x02");
    assert_eq!(
        fs::read(a.join("huge.txt")).unwrap().len(),
        MAX_TEXT_SNAPSHOT_BYTES + 16
    );
    // Removing both live disk and `.blobs` aborts without deleting `a`
    fs::remove_file(a.join("bin.dat")).unwrap();
    fs::remove_dir_all(store_blobs_dir(&blob_store)).unwrap();
    assert!(write_version_files_to_dir(&blob_store, &a, &recs).is_err());
    assert!(a.join("SKILL.md").is_file());
    assert!(a.join("huge.txt").is_file());

    // `.blobs` must be ignored when scanning directories
    fs::create_dir_all(a.join(".blobs")).unwrap();
    fs::write(a.join(".blobs/deadbeef"), b"ignored-blob").unwrap();
    let t_with_blobs = collect_skill_tree(&a).unwrap();
    assert!(
        !t_with_blobs
            .files
            .iter()
            .any(|f| f.rel_path.contains(".blobs"))
    );

    // Store layout helper supports both canonical <id>/<slug>/ and legacy flat <id>/
    let store = dir.path().join("store");
    let legacy = store.join("legacy-1");
    fs::create_dir_all(&legacy).unwrap();
    fs::write(legacy.join("skill.md"), b"---\nname: demo\n---\n").unwrap();
    assert_eq!(
        resolve_skill_payload_dir(&store, "legacy-1", "demo"),
        legacy
    );
    assert_eq!(
        find_skill_md_path(&legacy).unwrap(),
        legacy.join("skill.md")
    );

    let canonical = canonical_skill_payload_dir(&store, "new-1", "demo");
    fs::create_dir_all(&canonical).unwrap();
    fs::write(canonical.join("SKILL.md"), b"---\nname: demo\n---\n").unwrap();
    assert_eq!(
        resolve_skill_payload_dir(&store, "new-1", "demo"),
        canonical
    );

    assert_eq!(
        preferred_skill_payload_dir(&store, "demo", "demo"),
        store.join("demo")
    );
    assert_eq!(
        preferred_skill_payload_dir(&store, "demo-v2", "demo"),
        store.join("demo-v2").join("demo")
    );
    assert_eq!(
        resolve_skill_payload_dir(&store, "missing-flat", "missing-flat"),
        store.join("missing-flat")
    );

    let flat_with_nested_sub = store.join("flat-sub");
    fs::create_dir_all(flat_with_nested_sub.join("flat-sub")).unwrap();
    fs::write(
        flat_with_nested_sub.join("SKILL.md"),
        b"---\nname: flat-sub\n---\n",
    )
    .unwrap();
    assert_eq!(
        resolve_skill_payload_dir(&store, "flat-sub", "flat-sub"),
        flat_with_nested_sub
    );
}

#[test]
fn windows_explorer_path_formatting_normalizes_forward_slashes_and_unc() {
    assert_eq!(
        format_windows_native_path("C:/Users/<demo>/skills/demo"),
        r"C:\Users\<demo>\skills\demo"
    );
    assert_eq!(
        format_windows_native_path("C:/Users/<demo>/skills/demo/"),
        r"C:\Users\<demo>\skills\demo"
    );
    assert_eq!(format_windows_native_path("C:/"), r"C:\");
    assert_eq!(
        format_windows_native_path("//server/share/skills/demo"),
        r"\\server\share\skills\demo"
    );
    assert_eq!(
        format_windows_native_path(r"\\?\UNC\server\share/skills/demo/"),
        r"\\server\share\skills\demo"
    );
    assert_eq!(
        format_windows_native_path(r"\\?\D:\Projects/skills/"),
        r"D:\Projects\skills"
    );

    #[cfg(windows)]
    {
        assert_eq!(
            strip_verbatim_prefix(Path::new("C:/Users/<demo>/skills/demo")),
            PathBuf::from(r"C:\Users\<demo>\skills\demo")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new("//server/share/skills")),
            PathBuf::from(r"\\server\share\skills")
        );
    }
}

#[test]
fn rel_path_rejects_trailing_dots_whitespace_ads_and_padded_reserved_names() {
    for bad in [
        "file.",
        "dir./file.txt",
        " leading.md",
        "trailing.md ",
        "refs/ sub.md",
        "refs/CON .txt",
        "refs/file.txt:stream",
    ] {
        assert!(
            validate_skill_rel_path(bad).is_err(),
            "expected `{bad}` to be rejected"
        );
    }
    assert_eq!(
        validate_skill_rel_path(r"references\guide.md").unwrap(),
        "references/guide.md"
    );
}

#[test]
fn remove_dir_all_force_clears_readonly_without_following_links() {
    let dir = tempfile::tempdir().unwrap();
    let outside = dir.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    let outside_file = outside.join("keep.txt");
    fs::write(&outside_file, b"keep").unwrap();

    let target = dir.path().join("target");
    let pack_dir = target.join(".git/objects/pack");
    fs::create_dir_all(&pack_dir).unwrap();
    let pack = pack_dir.join("pack-1.pack");
    fs::write(&pack, b"pack").unwrap();
    let mut perms = fs::metadata(&pack).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&pack, perms).unwrap();

    let linked = target.join("link-out");
    #[cfg(windows)]
    let _ = crate::skills::fs_links::install_skill_target(
        &outside,
        &linked,
        crate::config::SkillInstallMode::Link,
        true,
    );
    #[cfg(unix)]
    let _ = std::os::unix::fs::symlink(&outside, &linked);

    remove_dir_all_force(&target).unwrap();
    assert!(!target.exists());
    assert!(outside_file.is_file());
}

#[test]
fn safe_managed_dir_blocks_dangerous_paths_and_dot_temp_payloads() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let data_root = dir.path().join("data");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&data_root).unwrap();

    for bad in ["/", r"C:\", r"C:\Windows", "/etc", "/var", "/System"] {
        assert!(
            validate_safe_managed_dir(Path::new(bad), Some(&home), Some(&data_root)).is_err(),
            "expected `{bad}` to fail guard"
        );
    }
    assert!(validate_safe_managed_dir(&home, Some(&home), Some(&data_root)).is_err());
    assert!(validate_safe_managed_dir(&data_root, Some(&home), Some(&data_root)).is_err());
    assert!(
        validate_safe_managed_dir(&home.join("zevan-skills"), Some(&home), Some(&data_root))
            .is_ok()
    );
    assert!(
        validate_safe_managed_dir(&data_root.join("skills"), Some(&home), Some(&data_root)).is_ok()
    );

    let store = dir.path().join("store");
    let temp_restore = store.join("sk1/.restore_123");
    let real_payload = store.join("sk1/demo");
    fs::create_dir_all(&temp_restore).unwrap();
    fs::create_dir_all(&real_payload).unwrap();
    fs::write(temp_restore.join("SKILL.md"), b"stale").unwrap();
    fs::write(real_payload.join("SKILL.md"), b"real").unwrap();
    assert_eq!(
        resolve_skill_payload_dir(&store, "sk1", "demo"),
        real_payload
    );
}

#[test]
fn copy_sanitized_drops_dangling_symlinks_via_atomic_swap() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("src");
    let dst = dir.path().join("dst");
    let outside = dir.path().join("outside");
    fs::create_dir_all(&src).unwrap();
    fs::create_dir_all(&dst).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(src.join("SKILL.md"), b"---\nname: demo\n---\n").unwrap();
    fs::write(outside.join("secret.txt"), b"x").unwrap();
    fs::write(dst.join("old.txt"), b"old").unwrap();

    #[cfg(windows)]
    let linked = crate::skills::fs_links::install_skill_target(
        &outside,
        &src.join("bad-link"),
        crate::config::SkillInstallMode::Link,
        true,
    )
    .is_ok_and(|(m, _)| m == crate::config::SkillInstallMode::Link);
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&outside, src.join("bad-link")).is_ok();

    let skipped = copy_skill_dir_sanitized(&src, &dst).unwrap();
    assert!(dst.join("SKILL.md").is_file());
    assert!(!dst.join("old.txt").exists());
    if linked {
        assert_eq!(skipped, vec!["bad-link"]);
        assert!(!dst.join("bad-link").exists());
    }
}

#[test]
fn write_snapshot_blob_refreshes_existing_blob_mtime() {
    let dir = tempfile::tempdir().unwrap();
    let blobs = store_blobs_dir(dir.path());
    fs::create_dir_all(&blobs).unwrap();
    let payload = b"reused-blob-bytes";
    let hash = hash_skill_file_bytes(payload, true);
    let blob_path = blobs.join(&hash);
    fs::write(&blob_path, payload).unwrap();

    let old_mtime = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
    let file = fs::File::options().write(true).open(&blob_path).unwrap();
    file.set_modified(old_mtime).unwrap();
    drop(file);

    write_snapshot_blob(&blob_path, payload).unwrap();
    let refreshed_mtime = fs::metadata(&blob_path).unwrap().modified().unwrap();
    assert!(
        refreshed_mtime > old_mtime,
        "reused blob mtime must advance past stale timestamp"
    );
}

#[test]
fn restoring_legacy_external_text_validates_size_and_normalized_hash() {
    let temp = tempfile::tempdir().unwrap();
    let store = temp.path().join("store");
    let live = temp.path().join("live");
    fs::create_dir(&live).unwrap();
    let path = live.join("large.txt");
    let blobs = store_blobs_dir(&store);
    fs::create_dir_all(&blobs).unwrap();
    let lf = b"line\n".repeat(220_000);
    let crlf = b"line\r\n".repeat(220_000);
    let hash = hash_skill_file_bytes(&lf, false);
    let cached = blobs.join(&hash);
    let record = SkillVersionFileRecord {
        rel_path: "large.txt".into(),
        content_hash: hash,
        size_bytes: crlf.len() as i64,
        is_binary: false,
        is_executable: false,
        content_blob: Vec::new(),
        blob_key: None,
    };

    fs::write(&cached, &lf).unwrap();
    fs::write(&path, b"wrong\r".repeat(220_000)).unwrap();
    assert!(write_version_files_to_dir(&store, &live, std::slice::from_ref(&record)).is_err());

    fs::write(&path, &crlf).unwrap();
    write_version_files_to_dir(&store, &live, std::slice::from_ref(&record)).unwrap();
    assert_eq!(fs::read(&path).unwrap(), crlf);
    assert_eq!(fs::read(&cached).unwrap(), lf);

    fs::write(&cached, &crlf).unwrap();
    fs::remove_file(&path).unwrap();
    write_version_files_to_dir(&store, &live, &[record]).unwrap();
    assert_eq!(fs::read(path).unwrap(), crlf);
}

#[test]
fn raw_blob_rejects_same_size_normalized_match_and_repairs_cache_from_exact_bytes() {
    let temp = tempfile::tempdir().unwrap();
    let store = temp.path().join("store");
    let live = temp.path().join("live");
    fs::create_dir(&live).unwrap();
    let path = live.join("large.txt");
    let payload = b"line\r\nline\n".repeat(110_000);
    let alternate = b"line\nline\r\n".repeat(110_000);
    fs::write(&path, &payload).unwrap();
    let tree = collect_skill_tree(&live).unwrap();
    let (_, records) =
        build_version_snapshot_records(&store, "demo", 1, "import", None, 0, &tree).unwrap();
    let cached = store_blobs_dir(&store).join(records[0].blob_key.as_ref().unwrap());
    fs::write(&cached, &alternate).unwrap();
    fs::write(&path, &alternate).unwrap();
    assert!(write_version_files_to_dir(&store, &live, &records).is_err());
    assert_eq!(fs::read(&path).unwrap(), alternate);

    fs::write(&path, &payload).unwrap();
    write_version_files_to_dir(&store, &live, &records).unwrap();
    assert_eq!(fs::read(cached).unwrap(), payload);
    assert_eq!(fs::read(path).unwrap(), payload);
}

#[cfg(windows)]
#[test]
fn readonly_junction_unlink_clears_readonly_without_touching_target() {
    let dir = tempfile::tempdir().unwrap();
    let outside = dir.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    let keep = outside.join("keep.txt");
    fs::write(&keep, b"keep").unwrap();

    let link = dir.path().join("ro-junction");
    let (mode, _) = crate::skills::fs_links::install_skill_target(
        &outside,
        &link,
        crate::config::SkillInstallMode::Link,
        true,
    )
    .unwrap();
    if mode != crate::config::SkillInstallMode::Link {
        return;
    }

    let mut perms = fs::symlink_metadata(&link).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&link, perms).unwrap();

    remove_dir_all_force(&link).unwrap();
    assert!(fs::symlink_metadata(&link).is_err());
    assert!(keep.is_file());
}

#[test]
fn is_binary_prefix_bytes_allows_trailing_truncated_utf8_and_rejects_binary() {
    let chinese = "中文测试文档".as_bytes();
    assert!(!is_binary_prefix_bytes(chinese));
    // Truncate mid 3-byte UTF-8 sequence (after 1st and 2nd byte of the first CJK char)
    assert!(!is_binary_prefix_bytes(&chinese[..1]));
    assert!(!is_binary_prefix_bytes(&chinese[..2]));
    assert!(!is_binary_prefix_bytes(&chinese[..4]));

    // 4-byte emoji truncated at 1/2/3 bytes
    let emoji = "ok🚀".as_bytes();
    assert!(!is_binary_prefix_bytes(&emoji[..3]));
    assert!(!is_binary_prefix_bytes(&emoji[..4]));
    assert!(!is_binary_prefix_bytes(&emoji[..5]));

    // NUL byte or invalid UTF-8 sequences must still be flagged as binary
    assert!(is_binary_prefix_bytes(b"hello\0world"));
    assert!(is_binary_prefix_bytes(&[0xff, 0xfe, 0xfd]));
    assert!(is_binary_prefix_bytes(b"abc\xffdef"));
}
