use super::*;
use crate::config::SkillInstallMode;
use crate::skills::{
    catalog::test_external_cache_counters_for_dir,
    fs_links::install_skill_target,
    installer::{InstallSkillTargetInput, install_skill_to_target},
    versions::save_library_skill_file,
    workbench::{create_blank_library_skill, refresh_library_skill_from_disk},
};

fn write_skill_with_mtime(dir: &Path, name: &str, body: &str, mtime_secs: u64) {
    fs::create_dir_all(dir).expect("mkdir");
    let md = dir.join("SKILL.md");
    fs::write(
        &md,
        format!("---\nname: {name}\ndescription: {name}\n---\n{body}\n"),
    )
    .expect("write");
    let mtime = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(mtime_secs);
    fs::File::options()
        .write(true)
        .open(&md)
        .expect("open md")
        .set_modified(mtime)
        .expect("set mtime");
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        if let Ok(handle) = fs::OpenOptions::new()
            .write(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(dir)
        {
            let _ = handle.set_modified(mtime);
        }
    }
    #[cfg(not(windows))]
    if let Ok(handle) = fs::File::open(dir) {
        let _ = handle.set_modified(mtime);
    }
}

#[test]
fn client_installed_views_classify_three_same_name_cases_without_regressing_light_scan() {
    let tmp = tempfile::tempdir().expect("tmp");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("db");
    let store_dir = tmp.path().join("skills");
    let home = tmp.path().join("home");
    let snap = make_empty_snapshot();

    // Unique unmanaged skill keeps light scan mode (big-asset.txt unopened)
    let unique_skill = home.join(".agents/skills/unique-only");
    write_skill_with_mtime(&unique_skill, "unique-only", "unique", 1_700_000_000);
    fs::write(unique_skill.join("big-asset.txt"), vec![b'u'; 4096]).expect("write big");

    // Case 1: claude-code links/junctions to shared physical dir `shared-phys`
    let shared_phys = home.join(".agents/skills/case-one");
    write_skill_with_mtime(&shared_phys, "case-one", "shared body", 1_700_000_123);
    let claude_link = home.join(".claude/skills/case-one");
    install_skill_target(&shared_phys, &claude_link, SkillInstallMode::Link, true)
        .expect("link or junction");

    // Case 2: unmanaged copies in two different roots with identical content (not in library)
    let codex_case2 = home.join(".codex/skills/case-two");
    let cursor_case2 = home.join(".cursor/skills/case-two");
    write_skill_with_mtime(&codex_case2, "case-two", "identical body", 1_700_000_200);
    write_skill_with_mtime(&cursor_case2, "case-two", "identical body", 1_700_000_200);

    // Case 3: unmanaged copies in two different roots with differing content (not in library)
    let codex_case3 = home.join(".codex/skills/case-three");
    let cursor_case3 = home.join(".cursor/skills/case-three");
    write_skill_with_mtime(&codex_case3, "case-three", "codex variant", 1_700_000_300);
    write_skill_with_mtime(&cursor_case3, "case-three", "cursor variant", 1_700_000_400);

    // Library matching + conflict + managed stale detection
    let mut lib_rec = create_blank_library_skill(
        &store,
        &store_dir,
        "lib-status",
        Some("lib-status"),
        None,
        "desc",
        &[],
    )
    .expect("create lib");
    let lib_dir = resolve_skill_payload_dir(&store_dir, &lib_rec.id, &lib_rec.dir_name);

    // Unmanaged differing copy alongside managed copy install that later goes stale
    let cursor_lib_conflict = home.join(".cursor/skills/lib-status");
    write_skill_with_mtime(
        &cursor_lib_conflict,
        "lib-status",
        "diverged copy",
        1_700_000_500,
    );
    install_skill_to_target(
        &store,
        &snap,
        &store_dir,
        &crate::config::SkillsConfig::default(),
        &home,
        InstallSkillTargetInput {
            skill_id: lib_rec.id.clone(),
            target_kind: SkillTargetKind::Client,
            target_id: "claude-code".into(),
            target_client_id: None,
            mode: Some(SkillInstallMode::Copy),
            force_overwrite: false,
        },
    )
    .expect("install managed copy");
    // Unmanaged identical copy in codex (matches before library edit, then verify healthy link too)
    let codex_lib_copy = home.join(".codex/skills/lib-match");
    let mut lib_match = create_blank_library_skill(
        &store,
        &store_dir,
        "lib-match",
        Some("lib-match"),
        None,
        "desc",
        &[],
    )
    .expect("create lib_match");
    let lib_match_dir = resolve_skill_payload_dir(&store_dir, &lib_match.id, &lib_match.dir_name);
    fs::create_dir_all(&codex_lib_copy).expect("mkdir match");
    fs::copy(
        lib_match_dir.join("SKILL.md"),
        codex_lib_copy.join("SKILL.md"),
    )
    .expect("copy match");
    refresh_library_skill_from_disk(&store, &store_dir, &mut lib_match).unwrap();

    // Edit `lib-status` in central library so claude-code managed copy becomes stale
    save_library_skill_file(
        &store,
        &store_dir,
        &lib_rec.id,
        "SKILL.md",
        "---\nname: lib-status\n---\nUpdated central library\n",
        false,
        None,
    )
    .expect("update lib");
    let _ = lib_dir;
    refresh_library_skill_from_disk(&store, &store_dir, &mut lib_rec).unwrap();

    let views = scan_client_installed_views(&store, &snap, &store_dir, &home).expect("scan views");
    let find_entry = |target_id: &str, dir_name: &str| {
        views
            .iter()
            .find(|v| v.target_id == target_id)
            .unwrap_or_else(|| panic!("missing view {target_id}"))
            .entries
            .iter()
            .find(|e| e.dir_name == dir_name)
            .unwrap_or_else(|| panic!("missing entry {dir_name} in {target_id}"))
            .clone()
    };

    // Light scan guarantee preserved for single-instance unique skills
    assert_eq!(test_external_cache_counters_for_dir(&unique_skill).0, 1);

    // Case 1: canonicalPath matches across symlink/junction without UNC verbatim prefix
    let shared_c1 = find_entry("shared", "case-one");
    let claude_c1 = find_entry("claude-code", "case-one");
    let c1_canon = shared_c1
        .canonical_path
        .as_deref()
        .expect("c1 canonicalPath");
    assert!(!c1_canon.starts_with(r"\\?\") && !c1_canon.starts_with("//?/"));
    assert_eq!(shared_c1.canonical_path, claude_c1.canonical_path);
    assert_eq!(
        shared_c1.updated_at.as_deref(),
        Some("2023-11-14T22:15:23Z")
    );
    assert_eq!(shared_c1.library_matches_content, None);

    // Case 2: distinct dirs with identical hash
    let codex_c2 = find_entry("codex", "case-two");
    let cursor_c2 = find_entry("cursor", "case-two");
    assert_ne!(codex_c2.canonical_path, cursor_c2.canonical_path);
    assert!(!codex_c2.content_hash.is_empty());
    assert_eq!(codex_c2.content_hash, cursor_c2.content_hash);
    assert_eq!(codex_c2.library_matches_content, None);

    // Case 3: distinct dirs with differing hashes
    let codex_c3 = find_entry("codex", "case-three");
    let cursor_c3 = find_entry("cursor", "case-three");
    assert_ne!(codex_c3.canonical_path, cursor_c3.canonical_path);
    assert!(!codex_c3.content_hash.is_empty());
    assert!(!cursor_c3.content_hash.is_empty());
    assert_ne!(codex_c3.content_hash, cursor_c3.content_hash);

    // Managed stale & unmanaged conflict vs unmanaged matching library
    let claude_stale = find_entry("claude-code", "lib-status");
    assert_eq!(claude_stale.status, "stale");
    assert_eq!(claude_stale.library_matches_content, Some(false));

    let cursor_conflict = find_entry("cursor", "lib-status");
    assert_eq!(cursor_conflict.status, "conflict");
    assert_eq!(cursor_conflict.library_matches_content, Some(false));

    let codex_ok = find_entry("codex", "lib-match");
    assert_eq!(codex_ok.status, "ok");
    assert_eq!(codex_ok.library_matches_content, Some(true));
}
