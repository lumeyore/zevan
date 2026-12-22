//! End-to-end HTTP and SSE integration tests for v0.3.0 skill catalog, streaming scan, diffing, adoption, and multi-target install routes.

use std::fs;

use anyhow::{Context, Result};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use zevan_core::{GlobalManifest, ProjectManifest};

use crate::harness::{TestGatewayHarness, path_posix, run_git_in, write_test_skill};

async fn get_ok(h: &TestGatewayHarness, path: &str) -> Result<Value> {
    let (st, val) = h.admin_json(Method::GET, path, None).await;
    assert_eq!(st, StatusCode::OK, "GET {path}: {val}");
    Ok(val)
}

async fn post_ok(h: &TestGatewayHarness, path: &str, body: Value) -> Result<Value> {
    let body_opt = (!body.is_null()).then_some(body);
    let (st, val) = h.admin_json(Method::POST, path, body_opt).await;
    assert_eq!(st, StatusCode::OK, "POST {path}: {val}");
    Ok(val)
}

#[tokio::test]
async fn catalog_aggregates_variants_and_exposes_universal_and_shadow_diagnostics() -> Result<()> {
    let h = TestGatewayHarness::start_skills(GlobalManifest::default(), vec![]).await;
    let home = h.skills_home_dir();

    write_test_skill(
        &home.join(".agents/skills/grill-me"),
        "grill-me",
        "Shared v1",
    );
    write_test_skill(
        &home.join(".cursor/skills/grill-me"),
        "grill-me",
        "Shared v1",
    );
    fs::write(
        home.join(".cursor/skills/grill-me/.magpie-library"),
        r#"{"source":"github","repo":"acme/grill"}"#,
    )?;
    write_test_skill(
        &home.join(".claude/skills/grill-me"),
        "grill-me",
        "Claude v2",
    );

    let cat = get_ok(&h, "/skills/catalog").await?;
    let row = cat["rows"]
        .as_array()
        .context("catalog rows")?
        .iter()
        .find(|r| r["dirName"] == "grill-me")
        .context("grill-me row")?;
    assert_eq!(row["managementState"], "local_only");
    assert_eq!(row["hasContentConflict"], true);
    assert_eq!(row["hasSourceMetadataOnlyDiff"], true);
    assert_eq!(row["variants"].as_array().map(Vec::len), Some(2));
    assert_eq!(row["physicalLocationCount"], 3);

    let summary = &cat["universalSummary"];
    assert_eq!(summary["directoryExists"], true);
    assert!(
        !summary["confirmedReaders"]
            .as_array()
            .context("confirmed")?
            .is_empty()
    );
    assert!(
        summary["dedicatedClients"]
            .as_array()
            .is_some_and(|a| a.iter().any(|c| c["id"] == "claude-code"))
    );

    let clients = get_ok(&h, "/skills/clients").await?;
    assert!(clients["universalSummary"].is_object());

    let installed = get_ok(&h, "/skills/installed").await?;
    let has_shadow = installed["clients"]
        .as_array()
        .context("installed clients")?
        .iter()
        .flat_map(|c| c["entries"].as_array().into_iter().flatten())
        .any(|e| {
            e["dirName"] == "grill-me"
                && e["shadowDiagnostics"]
                    .as_array()
                    .is_some_and(|s| !s.is_empty())
        });
    assert!(
        has_shadow,
        "expected shadow diagnostics for cursor vs shared"
    );

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn streaming_scan_supports_cancellation_generation_and_single_source_retry() -> Result<()> {
    let h = TestGatewayHarness::start_skills(GlobalManifest::default(), vec![]).await;
    let home = h.skills_home_dir();

    write_test_skill(&home.join(".claude/skills/alpha"), "alpha", "Alpha");
    let windsurf_skills = home.join(".codeium/windsurf/skills");
    fs::create_dir_all(windsurf_skills.parent().context("windsurf parent")?)?;
    fs::write(&windsurf_skills, "not a directory")?;

    let events = h.admin_sse("/skills/scan/stream").await;
    let gen_of = |evs: &[(String, Value)]| {
        evs.iter()
            .find(|(ev, _)| ev == "scan_started")
            .and_then(|(_, v)| v["generation"].as_u64())
    };
    let gen1 = gen_of(&events).context("gen1")?;
    assert!(gen1 >= 1);
    assert!(events.iter().any(|(ev, _)| ev == "source_started"));
    assert!(events.iter().any(|(ev, val)| {
        ev == "source_batch"
            && val["entries"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|e| e["dirName"] == "alpha"))
    }));
    assert!(events.iter().any(|(ev, val)| {
        ev == "source_failed" && val["failure"]["source"]["sourceKey"] == "client:windsurf"
    }));
    assert!(events.iter().any(|(ev, _)| ev == "scan_completed"));

    let idle_cancel = post_ok(&h, "/skills/scan/cancel", Value::Null).await?;
    assert_eq!(idle_cancel["ok"], true);
    assert_eq!(idle_cancel["cancelled"], false);

    let (events_a, events_b) = tokio::join!(
        h.admin_sse("/skills/scan/stream"),
        h.admin_sse("/skills/scan/stream?sourceKey=client:claude-code"),
    );
    let (gen_a, gen_b) = (
        gen_of(&events_a).context("gen_a")?,
        gen_of(&events_b).context("gen_b")?,
    );
    assert_ne!(gen_a, gen_b);
    assert!(gen_a > gen1 && gen_b > gen1);
    let newer = if gen_b > gen_a { &events_b } else { &events_a };
    assert!(newer.iter().any(|(ev, _)| ev == "scan_completed"));

    let retry_fail = post_ok(
        &h,
        "/skills/scan/retry-source",
        json!({ "sourceKey": "client:windsurf" }),
    )
    .await?;
    assert_eq!(retry_fail["status"], "failed");
    assert!(retry_fail["failure"]["errorCode"].is_string());

    fs::remove_file(&windsurf_skills)?;
    write_test_skill(&windsurf_skills.join("recovered"), "recovered", "Fixed");
    let retry_ok = post_ok(
        &h,
        "/skills/scan/retry-source",
        json!({ "sourceKey": "client:windsurf" }),
    )
    .await?;
    assert_eq!(retry_ok["status"], "succeeded");
    assert_eq!(retry_ok["entries"][0]["dirName"], "recovered");

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn selection_plan_compare_dirs_and_planned_adopt_keep_unselected_untouched() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let h = TestGatewayHarness::start_skills(GlobalManifest::default(), vec![]).await;
    let home = h.skills_home_dir();

    let claude_clean = home.join(".claude/skills/clean-one");
    let cursor_clean = home.join(".cursor/skills/clean-one");
    write_test_skill(&claude_clean, "clean-one", "Same body");
    write_test_skill(&cursor_clean, "clean-one", "Same body");
    fs::write(claude_clean.join(".magpie-library"), r#"{"source":"a"}"#)?;
    fs::write(cursor_clean.join(".magpie-library"), r#"{"source":"b"}"#)?;

    let claude_clash = home.join(".claude/skills/clash-one");
    let cursor_clash = home.join(".cursor/skills/clash-one");
    write_test_skill(&claude_clash, "clash-one", "Same md");
    write_test_skill(&cursor_clash, "clash-one", "Same md");
    fs::create_dir_all(claude_clash.join("scripts"))?;
    fs::create_dir_all(cursor_clash.join("scripts"))?;
    fs::write(claude_clash.join("scripts/run.sh"), "echo claude\n")?;
    fs::write(cursor_clash.join("scripts/run.sh"), "echo cursor\n")?;

    let plan = post_ok(
        &h,
        "/skills/scan/selection-plan",
        json!({ "selectedDirNames": ["clean-one"] }),
    )
    .await?;
    assert_eq!(plan["canConfirmDirectly"], true);
    assert_eq!(
        plan["unresolvedConflicts"].as_array().map(Vec::len),
        Some(0)
    );
    assert_eq!(plan["readyWithoutConflict"][0]["dirName"], "clean-one");

    let cmp = post_ok(
        &h,
        "/skills/compare-dirs",
        json!({ "leftPath": path_posix(&claude_clash), "rightPath": path_posix(&cursor_clash) }),
    )
    .await?;
    assert_eq!(cmp["isSemanticallyEquivalent"], false);
    assert!(
        cmp["contentDiffs"]
            .as_array()
            .is_some_and(|d| d.iter().any(|x| x["relPath"] == "scripts/run.sh"))
    );

    let outside = tmp.path().join("outside-skill");
    write_test_skill(&outside, "outside-skill", "Blocked");
    let (st_oob, _) = h
        .admin_json(
            Method::POST,
            "/skills/compare-dirs",
            Some(
                json!({ "leftPath": path_posix(&outside), "rightPath": path_posix(&claude_clash) }),
            ),
        )
        .await;
    assert_eq!(st_oob, StatusCode::BAD_REQUEST);

    let action = json!({
        "actions": [{
            "strategy": "import_selected",
            "dirName": "clash-one",
            "chosenPath": path_posix(&claude_clash),
            "syncTargets": [],
            "replaceOriginalWithLink": false
        }]
    });
    let prev = post_ok(&h, "/skills/adopt/preview", action.clone()).await?;
    assert_eq!(prev["libraryCopyCount"], 1);
    assert_eq!(prev["originalDirsUntouched"], true);
    assert_eq!(prev["overwriteTargets"].as_array().map(Vec::len), Some(0));

    let adopted = post_ok(&h, "/skills/adopt/planned", action).await?;
    assert_eq!(adopted["adopted"].as_array().map(Vec::len), Some(1));
    assert_eq!(
        fs::read_to_string(cursor_clash.join("scripts/run.sh"))?,
        "echo cursor\n"
    );

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn recognize_git_direct_install_partial_conflict_and_isolated_retry_no_duplicate()
-> Result<()> {
    let tmp = tempfile::tempdir()?;
    let h = TestGatewayHarness::start_skills(GlobalManifest::default(), vec![]).await;
    let home = h.skills_home_dir();

    for (src, kind) in [
        ("https://github.com/acme/skills", "github_repo"),
        ("acme/skills", "owner_repo"),
        (
            "https://github.com/acme/skills/tree/main/packs/review",
            "github_subdir",
        ),
        (
            "https://github.com/acme/skills/blob/dev/packs/review/SKILL.md",
            "github_skill_md",
        ),
    ] {
        let res = post_ok(
            &h,
            "/skills/inspect/git/recognize",
            json!({ "source": src }),
        )
        .await?;
        assert_eq!(res["valid"], true);
        assert_eq!(res["kind"], kind);
    }

    let bad = post_ok(
        &h,
        "/skills/inspect/git/recognize",
        json!({ "source": "https://github.com/acme/skills/issues/9" }),
    )
    .await?;
    assert_eq!(bad["valid"], false);
    assert_eq!(bad["examples"].as_array().map(Vec::len), Some(4));

    let claude_src = home.join(".claude/skills/handoff");
    write_test_skill(&claude_src, "handoff", "Claude canonical");
    write_test_skill(
        &home.join(".cursor/skills/handoff"),
        "handoff",
        "Cursor pre-existing",
    );

    let ai = post_ok(
        &h,
        "/skills/adopt-and-install",
        json!({
            "sourcePath": path_posix(&claude_src),
            "targets": [
                { "targetKind": "client", "targetId": "codex", "mode": "copy", "forceOverwrite": false },
                { "targetKind": "client", "targetId": "cursor", "mode": "copy", "forceOverwrite": false }
            ]
        }),
    )
    .await?;
    assert_eq!(ai["createdLibraryCopy"], true);
    assert_eq!(ai["succeededCount"], 1);
    assert_eq!(ai["conflictCount"], 1);
    assert!(home.join(".codex/skills/handoff/SKILL.md").is_file());
    let skill_id = ai["skillId"].as_str().context("skillId")?;

    let retry = post_ok(
        &h,
        &format!("/skills/{skill_id}/install-targets"),
        json!({
            "targets": [{ "targetKind": "client", "targetId": "cursor", "mode": "copy", "forceOverwrite": true }]
        }),
    )
    .await?;
    assert_eq!(retry["createdLibraryCopy"], false);
    assert_eq!(retry["succeededCount"], 1);

    let list = get_ok(&h, "/skills").await?;
    let handoff_count = list["skills"]
        .as_array()
        .context("skills list")?
        .iter()
        .filter(|s| s["dirName"] == "handoff")
        .count();
    assert_eq!(handoff_count, 1);

    let local_src = tmp.path().join("local-import/fresh-skill");
    write_test_skill(&local_src, "fresh-skill", "Fresh local");
    let insp = post_ok(
        &h,
        "/skills/inspect/local",
        json!({ "path": path_posix(&local_src) }),
    )
    .await?;
    let ci = post_ok(
        &h,
        "/skills/import/commit-and-install",
        json!({
            "stagingId": insp["stagingId"],
            "selections": [{ "subpath": insp["candidates"][0]["subpath"] }],
            "targets": [{ "targetKind": "client", "targetId": "codex", "mode": "copy" }]
        }),
    )
    .await?;
    assert_eq!(ci["skills"].as_array().map(Vec::len), Some(1));
    assert_eq!(ci["installOutcomes"][0]["succeededCount"], 1);
    assert!(home.join(".codex/skills/fresh-skill/SKILL.md").is_file());

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn project_origin_and_git_exclude_preview_report_all_states() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (plain, repo, broken) = (
        tmp.path().join("plain"),
        tmp.path().join("repo"),
        tmp.path().join("broken"),
    );
    fs::create_dir_all(&plain)?;
    fs::create_dir_all(&repo)?;
    fs::create_dir_all(&broken)?;
    fs::write(broken.join(".git"), "gitdir: ./missing-dir\n")?;

    write_test_skill(
        &repo.join(".agents/skills/native-one"),
        "native-one",
        "Native",
    );
    if !run_git_in(&repo, &["init"]) {
        return Ok(());
    }
    assert!(run_git_in(
        &repo,
        &["add", ".agents/skills/native-one/SKILL.md"]
    ));
    assert!(run_git_in(&repo, &["commit", "-m", "track native"]));

    let pm = |name: &str, root: &std::path::Path| ProjectManifest {
        name: name.into(),
        root: path_posix(root),
        ..Default::default()
    };
    let h = TestGatewayHarness::start_skills(
        GlobalManifest::default(),
        vec![
            ("plain", pm("plain", &plain)),
            ("repo", pm("repo", &repo)),
            ("broken", pm("broken", &broken)),
        ],
    )
    .await;

    for (project_id, dir_name, expected_state, expected_hint) in [
        ("plain", "demo", "not_git_repo", false),
        ("repo", "native-one", "tracked_by_git", false),
        ("repo", "new-local", "applied", true),
        ("broken", "demo", "failed", false),
    ] {
        let report = post_ok(
            &h,
            "/skills/git-exclude/preview",
            json!({ "projectId": project_id, "dirName": dir_name }),
        )
        .await?;
        assert_eq!(report["state"], expected_state);
        assert_eq!(report["showLocalOnlyHint"], expected_hint);
    }

    let proj_skills = get_ok(&h, "/projects/repo/skills").await?;
    assert_eq!(proj_skills["entries"][0]["dirName"], "native-one");
    assert_eq!(proj_skills["entries"][0]["projectOrigin"], "project_native");
    assert_eq!(
        proj_skills["entries"][0]["gitExcludeReport"]["state"],
        "tracked_by_git"
    );

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn cli_skill_and_project_wire_contracts_match_real_gateway_routes() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let proj_dir = tmp.path().join("cli-proj");
    fs::create_dir_all(&proj_dir)?;
    let h = TestGatewayHarness::start_skills(
        GlobalManifest::default(),
        vec![(
            "cli-proj",
            ProjectManifest {
                name: "CLI Project".into(),
                root: path_posix(&proj_dir),
                ..Default::default()
            },
        )],
    )
    .await;
    let home = h.skills_home_dir();

    // Verify ProjectDetail shape expected by `zevan project get` and `project remove`
    let detail = get_ok(&h, "/projects/cli-proj").await?;
    assert_eq!(detail["manifest"]["name"], "CLI Project");
    assert_eq!(detail["manifest"]["root"], path_posix(&proj_dir));
    assert!(detail["services"].is_array());

    // Verify `/skills/scan` -> `groups[].variants[].occurrences[]` -> `/skills/adopt` contract
    write_test_skill(&home.join(".claude/skills/cli-local"), "cli-local", "Body");
    let scan = post_ok(&h, "/skills/scan", Value::Null).await?;
    let chosen_path = scan["groups"][0]["variants"][0]["occurrences"][0]["path"]
        .as_str()
        .context("scan occurrence path")?;
    let adopted = post_ok(
        &h,
        "/skills/adopt",
        json!({
            "actions": [{
                "strategy": "pick_source",
                "dirName": "cli-local",
                "chosenPath": chosen_path,
                "syncOthers": false,
                "replaceOriginalWithLink": false
            }]
        }),
    )
    .await?;
    assert_eq!(adopted["adopted"].as_array().map(Vec::len), Some(1));

    // Verify `/skills/inspect/git` accepts `{ "source": ... }` (not `"url"`)
    let (st_url, _) = h
        .admin_json(
            Method::POST,
            "/skills/inspect/git",
            Some(json!({ "url": "https://github.com/acme/demo/issues/1" })),
        )
        .await;
    assert_eq!(st_url, StatusCode::UNPROCESSABLE_ENTITY);
    let (st_source, _) = h
        .admin_json(
            Method::POST,
            "/skills/inspect/git",
            Some(json!({ "source": "https://github.com/acme/demo/issues/1" })),
        )
        .await;
    assert_eq!(st_source, StatusCode::BAD_REQUEST);

    // Verify `/skills/import/commit` returns `skills` array
    let local_src = tmp.path().join("cli-import/cli-skill");
    write_test_skill(&local_src, "cli-skill", "Imported");
    let insp = post_ok(
        &h,
        "/skills/inspect/local",
        json!({ "path": path_posix(&local_src) }),
    )
    .await?;
    let committed = post_ok(
        &h,
        "/skills/import/commit",
        json!({
            "stagingId": insp["stagingId"],
            "selections": [{ "subpath": insp["candidates"][0]["subpath"], "extraTags": [] }]
        }),
    )
    .await?;
    assert_eq!(committed["skills"].as_array().map(Vec::len), Some(1));

    h.shutdown().await;
    Ok(())
}
