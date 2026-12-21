use super::*;
use crate::store::ZevanStore;

fn test_store() -> (tempfile::TempDir, ZevanStore) {
    let tmp = tempfile::tempdir().expect("tempdir");
    let store = ZevanStore::open(&tmp.path().join("zevan.db")).expect("open store");
    (tmp, store)
}

#[test]
fn custom_client_lifecycle_and_shared_override() {
    let (tmp, store) = test_store();
    let home = tmp.path().join("home");
    std::fs::create_dir_all(home.join(".claude").join("skills")).expect("mkdir");

    let targets = resolve_skill_targets(&store, &home).expect("resolve");
    let claude = targets
        .iter()
        .find(|t| t.id == "claude-code")
        .expect("claude");
    assert!(claude.detected);
    assert!(!claude.reads_shared);

    let data_root = tmp.path().join("data-root");
    let store_dir = data_root.join("skills");
    let snapshot = ConfigSnapshot::load_or_init(&crate::DataPaths::from_root(data_root.clone()))
        .expect("snapshot");
    let shared_custom = tmp.path().join("custom-shared");
    let updated_shared = upsert_client_override(
        &store,
        &home,
        &data_root,
        &store_dir,
        UpsertClientOverrideInput {
            id: Some(SHARED_TARGET_ID.into()),
            display_name: None,
            global_dir: Some(format_posix_path(&shared_custom)),
            project_rel_dir: None,
            reads_shared: None,
            reset_to_default: false,
        },
    )
    .expect("override shared");
    assert!(updated_shared.has_path_override);
    assert_eq!(
        format_posix_path(&updated_shared.global_dir),
        format_posix_path(&shared_custom)
    );

    // Dangerous home/storeDir paths must be rejected
    assert!(
        upsert_client_override(
            &store,
            &home,
            &data_root,
            &store_dir,
            UpsertClientOverrideInput {
                id: Some("claude-code".into()),
                display_name: None,
                global_dir: Some("~".into()),
                project_rel_dir: None,
                reads_shared: None,
                reset_to_default: false,
            },
        )
        .is_err()
    );
    assert!(
        upsert_client_override(
            &store,
            &home,
            &data_root,
            &store_dir,
            UpsertClientOverrideInput {
                id: Some("claude-code".into()),
                display_name: None,
                global_dir: Some(format_posix_path(&store_dir.join("nested"))),
                project_rel_dir: None,
                reads_shared: None,
                reset_to_default: false,
            },
        )
        .is_err()
    );

    let custom_dir = tmp.path().join("my-agent-skills");
    let created = upsert_client_override(
        &store,
        &home,
        &data_root,
        &store_dir,
        UpsertClientOverrideInput {
            id: None,
            display_name: Some("My Agent".into()),
            global_dir: Some(format_posix_path(&custom_dir)),
            project_rel_dir: Some(".myagent/skills".into()),
            reads_shared: Some(false),
            reset_to_default: false,
        },
    )
    .expect("create custom");
    assert!(created.is_custom);
    assert_eq!(created.id, "custom-my-agent");
    assert_eq!(created.project_rel_dir, ".myagent/skills");

    assert!(delete_custom_client(&store, &snapshot, "claude-code").is_err());
    delete_custom_client(&store, &snapshot, &created.id).expect("delete custom");
}

#[test]
fn client_universal_capability_and_env_overrides() {
    let (tmp, store) = test_store();
    let home = tmp.path().join("home");
    let custom_claude = tmp.path().join("custom-claude");
    let custom_codex = tmp.path().join("custom-codex");
    let custom_xdg = tmp.path().join("custom-xdg");
    let custom_appdata = tmp.path().join("custom-appdata");
    let custom_pi = tmp.path().join("custom-pi");
    std::fs::create_dir_all(&custom_codex).unwrap();
    std::fs::create_dir_all(&custom_pi).unwrap();
    let env = SkillTargetEnv {
        claude_config_dir: Some(custom_claude.clone()),
        codex_home: Some(custom_codex.clone()),
        xdg_config_home: Some(custom_xdg.clone()),
        app_data_dir: Some(custom_appdata.clone()),
        pi_coding_agent_dir: Some(custom_pi.clone()),
    };

    let targets = resolve_skill_targets_with_env(&store, &home, &env).unwrap();
    let by_id = |id: &str| targets.iter().find(|t| t.id == id).unwrap();

    let claude = by_id("claude-code");
    assert!(!claude.reads_global_universal);
    assert!(!claude.reads_project_universal);
    assert_eq!(claude.scope_precedence, ScopePrecedence::UserOverProject);
    assert_eq!(claude.global_dir, custom_claude.join("skills"));

    let ag = by_id("antigravity");
    assert!(!ag.reads_global_universal);
    assert!(ag.reads_project_universal);
    assert!(!ag.junction_compatible);
    assert_eq!(
        ag.global_dir,
        home.join(".gemini").join("config").join("skills")
    );

    let codex = by_id("codex");
    assert!(codex.reads_global_universal);
    assert!(codex.reads_project_universal);
    assert!(codex.detected);
    assert_eq!(codex.global_dir, custom_codex.join("skills"));

    assert_eq!(
        by_id("opencode").global_dir,
        custom_xdg.join("opencode").join("skills")
    );
    assert!(targets.iter().all(|t| t.id != "copilot"));
    assert_eq!(
        by_id("vscode").global_dir,
        home.join(".copilot").join("skills")
    );
    assert_eq!(by_id("zed").global_dir, home.join(".agents").join("skills"));
    assert_eq!(by_id("zed").project_rel_dir, ".agents/skills");
    assert!(by_id("zed").reads_global_universal);
    assert!(by_id("zed").reads_project_universal);
    assert!(!by_id("zed").detected);
    assert!(by_id("cline").reads_global_universal);
    assert_eq!(
        by_id("cline").scope_precedence,
        ScopePrecedence::UserOverProject
    );
    assert_eq!(by_id("kimi").global_dir, home.join(".kimi").join("skills"));
    assert!(by_id("kimi").reads_global_universal);
    assert!(!by_id("antigravity").detected);

    assert_eq!(by_id("pi").global_dir, custom_pi.join("skills"));
    assert!(by_id("pi").detected);

    // Bare `.gemini` must not detect gemini-cli or antigravity; `.gemini/settings.json` detects only gemini-cli
    std::fs::create_dir_all(home.join(".gemini")).unwrap();
    let bare_gemini = resolve_skill_targets_with_env(&store, &home, &env).unwrap();
    assert!(
        !bare_gemini
            .iter()
            .find(|t| t.id == "gemini-cli")
            .unwrap()
            .detected
    );
    std::fs::write(home.join(".gemini").join("settings.json"), "{}").unwrap();
    let after_gemini = resolve_skill_targets_with_env(&store, &home, &env).unwrap();
    assert!(
        after_gemini
            .iter()
            .find(|t| t.id == "gemini-cli")
            .unwrap()
            .detected
    );
    assert!(
        !after_gemini
            .iter()
            .find(|t| t.id == "antigravity")
            .unwrap()
            .detected
    );

    // Shared `~/.agents/skills` alone must not mark Zed detected; AppData/XDG Zed marker must
    std::fs::create_dir_all(home.join(".agents").join("skills")).unwrap();
    let with_shared_only = resolve_skill_targets_with_env(&store, &home, &env).unwrap();
    assert!(
        !with_shared_only
            .iter()
            .find(|t| t.id == "zed")
            .unwrap()
            .detected
    );
    if cfg!(windows) {
        std::fs::create_dir_all(custom_appdata.join("Zed")).unwrap();
    } else {
        std::fs::create_dir_all(custom_xdg.join("zed")).unwrap();
    }
    let with_zed_marker = resolve_skill_targets_with_env(&store, &home, &env).unwrap();
    let zed_target = with_zed_marker.iter().find(|t| t.id == "zed").unwrap();
    assert!(zed_target.detected);
    // Non-link shared-path overlap must never report aliased_to
    let zed_link =
        inspect_target_dir_link(&zed_target.global_dir, &zed_target.id, &with_zed_marker);
    assert!(!zed_link.is_dir_link);
    assert_eq!(zed_link.aliased_to_target_id, None);
    assert_eq!(zed_link.status, "none");
}

#[test]
fn project_rel_dir_rejects_traversal_and_absolute() {
    assert!(validate_project_rel_dir("../evil").is_err());
    assert!(validate_project_rel_dir("/etc/skills").is_err());
    assert!(validate_project_rel_dir("~/.claude/skills").is_err());
    assert!(validate_project_rel_dir(".").is_err());
    assert!(validate_project_rel_dir("./skills").is_err());
    assert!(validate_project_rel_dir(".git/skills").is_err());
    assert!(validate_project_rel_dir("skills./sub").is_err());
    assert!(validate_project_rel_dir("dir/bad*name").is_err());
    assert_eq!(
        validate_project_rel_dir(".claude\\skills\\").expect("ok"),
        ".claude/skills"
    );
}

#[test]
fn inspect_target_dir_link_classifies_ordinary_shared_external_and_dangling_links() {
    use crate::{
        config::SkillInstallMode,
        skills::{
            fs_links::install_skill_target,
            incremental_scan::{
                IncrementalScanRequest, SkillDiscoveryEvent, scan_skill_sources_incremental,
            },
        },
    };
    use tokio_util::sync::CancellationToken;

    let (tmp, store) = test_store();
    let home = tmp.path().join("home");
    let shared_dir = home.join(".agents").join("skills");
    let cursor_dir = home.join(".cursor").join("skills");
    let external_dir = tmp.path().join("external-skills");
    let doomed_dir = tmp.path().join("doomed-skills");
    std::fs::create_dir_all(&shared_dir).expect("shared dir");
    std::fs::create_dir_all(&cursor_dir).expect("cursor dir");
    std::fs::create_dir_all(&external_dir).expect("external dir");
    std::fs::create_dir_all(&doomed_dir).expect("doomed dir");

    let claude_dir = home.join(".claude").join("skills");
    let codex_dir = home.join(".codex").join("skills");
    let qoder_dir = home.join(".qoder").join("skills");
    let zcode_dir = home.join(".zcode").join("skills");

    let (m_shared, _) =
        install_skill_target(&shared_dir, &claude_dir, SkillInstallMode::Link, true).expect("link");
    let (m_cursor, _) =
        install_skill_target(&cursor_dir, &codex_dir, SkillInstallMode::Link, true).expect("link");
    let (m_ext, _) = install_skill_target(&external_dir, &qoder_dir, SkillInstallMode::Link, true)
        .expect("link");
    let (m_dang, _) =
        install_skill_target(&doomed_dir, &zcode_dir, SkillInstallMode::Link, true).expect("link");

    if m_dang == SkillInstallMode::Link {
        std::fs::remove_dir_all(&doomed_dir).expect("remove doomed target");
    }

    let targets = resolve_skill_targets(&store, &home).expect("resolve");
    let cursor_info = inspect_target_dir_link(&cursor_dir, "cursor", &targets);
    assert!(!cursor_info.is_dir_link);
    assert_eq!(cursor_info.aliased_to_target_id, None);
    assert_eq!(cursor_info.status, "none");

    // Ordinary non-link directory overlapping shared path must stay "none"
    let zed_info = inspect_target_dir_link(&shared_dir, "zed", &targets);
    assert!(!zed_info.is_dir_link);
    assert_eq!(zed_info.aliased_to_target_id, None);
    assert_eq!(zed_info.status, "none");

    if m_shared == SkillInstallMode::Link {
        let info = inspect_target_dir_link(&claude_dir, "claude-code", &targets);
        assert!(info.is_dir_link);
        assert_eq!(info.aliased_to_target_id.as_deref(), Some("shared"));
        assert_eq!(info.status, "shared_alias");
    }
    if m_cursor == SkillInstallMode::Link {
        let info = inspect_target_dir_link(&codex_dir, "codex", &targets);
        assert!(info.is_dir_link);
        assert_eq!(info.aliased_to_target_id.as_deref(), Some("cursor"));
        assert_eq!(info.status, "linked");
    }
    if m_ext == SkillInstallMode::Link {
        let info = inspect_target_dir_link(&qoder_dir, "qoder", &targets);
        assert!(info.is_dir_link);
        assert_eq!(info.aliased_to_target_id, None);
        assert_eq!(info.status, "linked");
    }
    if m_dang == SkillInstallMode::Link {
        let info = inspect_target_dir_link(&zcode_dir, "zcode", &targets);
        assert!(info.is_dir_link);
        assert_eq!(info.aliased_to_target_id, None);
        assert_eq!(info.status, "dangling");
    }

    // Incremental discovery descriptors must emit identical authoritative metadata
    let data_root = tmp.path().join("data");
    let store_dir = data_root.join("skills");
    let snapshot =
        ConfigSnapshot::load_or_init(&crate::DataPaths::from_root(data_root)).expect("snapshot");
    let cancel = CancellationToken::new();
    let mut descriptors = HashMap::new();
    scan_skill_sources_incremental(
        &store,
        &snapshot,
        IncrementalScanRequest {
            store_dir: &store_dir,
            home_dir: &home,
            scan_id: "scan-dir-links",
            cancel: &cancel,
            source_key_filter: None,
        },
        true,
        |ev| {
            if let SkillDiscoveryEvent::SourceBatch { source, .. } = ev {
                descriptors.insert(source.target_id.clone(), source);
            }
        },
    )
    .expect("scan");

    let cursor_desc = descriptors.get("cursor").expect("cursor desc");
    assert!(!cursor_desc.is_dir_link);
    assert_eq!(cursor_desc.dir_link_status, "none");
    if m_shared == SkillInstallMode::Link {
        let claude_desc = descriptors.get("claude-code").expect("claude desc");
        assert!(claude_desc.is_dir_link);
        assert_eq!(claude_desc.aliased_to_target_id.as_deref(), Some("shared"));
        assert_eq!(claude_desc.dir_link_status, "shared_alias");
    }
    if m_cursor == SkillInstallMode::Link {
        let codex_desc = descriptors.get("codex").expect("codex desc");
        assert!(codex_desc.is_dir_link);
        assert_eq!(codex_desc.aliased_to_target_id.as_deref(), Some("cursor"));
        assert_eq!(codex_desc.dir_link_status, "linked");
    }
    if m_ext == SkillInstallMode::Link {
        let qoder_desc = descriptors.get("qoder").expect("qoder desc");
        assert!(qoder_desc.is_dir_link);
        assert_eq!(qoder_desc.aliased_to_target_id, None);
        assert_eq!(qoder_desc.dir_link_status, "linked");
    }
    if m_dang == SkillInstallMode::Link {
        let zcode_desc = descriptors.get("zcode").expect("zcode desc");
        assert!(zcode_desc.is_dir_link);
        assert_eq!(zcode_desc.aliased_to_target_id, None);
        assert_eq!(zcode_desc.dir_link_status, "dangling");
    }
}
