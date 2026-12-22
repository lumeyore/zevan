//! Isolated HTTP and SSE regression tests for v0.3.0 scan cancellation, stream framing, target normalization, and selection-plan completeness.

use std::fs;

use anyhow::{Context, Result};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use zevan_core::{GlobalManifest, ProjectManifest};

use crate::harness::{TestGatewayHarness, path_posix, write_test_skill};

async fn post_ok(h: &TestGatewayHarness, path: &str, body: Value) -> Result<Value> {
    let body_opt = (!body.is_null()).then_some(body);
    let (st, val) = h.admin_json(Method::POST, path, body_opt).await;
    assert_eq!(st, StatusCode::OK, "POST {path}: {val}");
    Ok(val)
}

#[tokio::test]
async fn scan_cancel_accepts_scoped_payload_rejects_malformed_json_and_preserves_stream_invariants()
-> Result<()> {
    let tmp = tempfile::tempdir()?;
    let proj_a = tmp.path().join("proj-a");
    let proj_b = tmp.path().join("proj-b");
    write_test_skill(&proj_a.join(".agents/skills/sk-a"), "sk-a", "A");
    write_test_skill(&proj_b.join(".agents/skills/sk-b"), "sk-b", "B");

    let h = TestGatewayHarness::start_skills(
        GlobalManifest::default(),
        vec![
            (
                "proj-a",
                ProjectManifest {
                    name: "proj-a".into(),
                    root: path_posix(&proj_a),
                    ..Default::default()
                },
            ),
            (
                "proj-b",
                ProjectManifest {
                    name: "proj-b".into(),
                    root: path_posix(&proj_b),
                    ..Default::default()
                },
            ),
        ],
    )
    .await;
    write_test_skill(
        &h.skills_home_dir().join(".claude/skills/alpha"),
        "alpha",
        "Alpha",
    );

    let first = h.admin_sse("/skills/scan/stream").await;
    let first_start = first
        .iter()
        .find(|(ev, _)| ev == "scan_started")
        .context("first scan_started")?;
    let gen1 = first_start.1["generation"].as_u64().context("gen1")?;
    let scan_id_1 = first_start.1["scanId"].as_str().context("scan_id_1")?;
    assert!(first.iter().any(|(ev, _)| ev == "scan_completed"));

    // Stale cancel payload returns cancelled: false when idle
    let stale_idle = post_ok(
        &h,
        "/skills/scan/cancel",
        json!({ "scanId": scan_id_1, "generation": gen1 }),
    )
    .await?;
    assert_eq!(stale_idle["ok"], true);
    assert_eq!(stale_idle["cancelled"], false);

    // Malformed JSON cancel body returns 400
    let bad_resp = h
        .http
        .post(format!("{}/api/v1/skills/scan/cancel", h.base_url))
        .bearer_auth(&h.admin_token)
        .header("content-type", "application/json")
        .body("{not-json")
        .send()
        .await?;
    assert_eq!(bad_resp.status(), StatusCode::BAD_REQUEST);

    // Concurrent stream plus stale cancel never kills the newer generation or leaks post-terminal frames
    let (ev_a, ev_b, stale_cancel) = tokio::join!(
        h.admin_sse("/skills/scan/stream"),
        h.admin_sse("/skills/scan/stream"),
        post_ok(
            &h,
            "/skills/scan/cancel",
            json!({ "scanId": scan_id_1, "generation": gen1 }),
        ),
    );
    let cancel_val = stale_cancel?;
    assert_eq!(cancel_val["cancelled"], false);

    for stream_events in [&ev_a, &ev_b] {
        let mut saw_terminal = false;
        let mut started_total: Option<u64> = None;
        for (name, val) in stream_events {
            assert!(
                !saw_terminal,
                "received event `{name}` after terminal SSE event"
            );
            if name == "scan_started" {
                started_total = val["totalSources"].as_u64();
            } else if name == "scan_cancelled" {
                if let Some(total) = started_total {
                    assert_eq!(val["totalSources"].as_u64(), Some(total));
                }
                saw_terminal = true;
            } else if name == "scan_completed" || name == "scan_failed" {
                saw_terminal = true;
            }
        }
        assert!(saw_terminal, "stream must end with a terminal event");
    }

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn direct_install_http_normalizes_target_and_client_ids_across_outcomes() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo)?;
    let h = TestGatewayHarness::start_skills(
        GlobalManifest::default(),
        vec![(
            "repo",
            ProjectManifest {
                name: "repo".into(),
                root: path_posix(&repo),
                ..Default::default()
            },
        )],
    )
    .await;
    let claude_src = h.skills_home_dir().join(".claude/skills/norm-http");
    write_test_skill(&claude_src, "norm-http", "Canonical body");

    let res = post_ok(
        &h,
        "/skills/adopt-and-install",
        json!({
            "sourcePath": path_posix(&claude_src),
            "targets": [
                { "targetKind": "client", "targetId": " copilot ", "targetClientId": "copilot", "mode": "copy" },
                { "targetKind": "project", "targetId": " repo ", "targetClientId": " copilot ", "mode": "copy" },
                { "targetKind": "shared", "targetId": "  shared  ", "targetClientId": "claude-code", "mode": "copy" },
                { "targetKind": "client", "targetId": " missing-client ", "targetClientId": "codex", "mode": "copy" },
                { "targetKind": "project", "targetId": " missing-repo ", "targetClientId": " copilot ", "mode": "copy" }
            ]
        }),
    )
    .await?;

    assert_eq!(res["succeededCount"], 3);
    assert_eq!(res["failedCount"], 2);
    let items = res["results"].as_array().context("results array")?;
    assert_eq!(items.len(), 5);
    assert_eq!(
        (
            items[0]["targetId"].as_str(),
            items[0]["targetClientId"].as_str()
        ),
        (Some("vscode"), Some(""))
    );
    assert_eq!(
        (
            items[1]["targetId"].as_str(),
            items[1]["targetClientId"].as_str()
        ),
        (Some("repo"), Some("vscode"))
    );
    assert_eq!(
        (
            items[2]["targetId"].as_str(),
            items[2]["targetClientId"].as_str()
        ),
        (Some("shared"), Some(""))
    );
    assert_eq!(
        (
            items[3]["targetId"].as_str(),
            items[3]["targetClientId"].as_str()
        ),
        (Some("missing-client"), Some(""))
    );
    assert_eq!(
        (
            items[4]["targetId"].as_str(),
            items[4]["targetClientId"].as_str()
        ),
        (Some("missing-repo"), Some("vscode"))
    );

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn selection_plan_http_marks_unreadable_library_copy_incomplete() -> Result<()> {
    let h = TestGatewayHarness::start_skills(GlobalManifest::default(), vec![]).await;
    let home = h.skills_home_dir();

    let created = post_ok(
        &h,
        "/skills/blank",
        json!({
            "dirName": "broken-lib-http",
            "displayName": "Broken Lib HTTP",
            "description": "Test",
            "tags": []
        }),
    )
    .await?;
    let skill_id = created["id"].as_str().context("created skill id")?;
    let lib_dir = h.data_dir.join("skills").join(skill_id);
    assert!(lib_dir.is_dir(), "expected created skill payload dir");
    fs::remove_dir_all(&lib_dir)?;

    write_test_skill(
        &home.join(".claude/skills/broken-lib-http"),
        "broken-lib-http",
        "Local copy",
    );

    let plan = post_ok(
        &h,
        "/skills/scan/selection-plan",
        json!({ "selectedDirNames": ["broken-lib-http"] }),
    )
    .await?;

    assert_eq!(plan["canConfirmDirectly"], false);
    assert_eq!(
        plan["readyWithoutConflict"].as_array().map(Vec::len),
        Some(0)
    );
    assert_eq!(
        plan["unresolvedConflicts"].as_array().map(Vec::len),
        Some(0)
    );
    assert_eq!(
        plan["incompleteComparisons"].as_array().map(Vec::len),
        Some(1)
    );
    assert_eq!(
        plan["incompleteComparisons"][0]["dirName"],
        "broken-lib-http"
    );

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn sse_scan_and_retry_source_emit_shadow_diagnostics_unknown_certainty_and_semantic_hash()
-> Result<()> {
    let tmp = tempfile::tempdir()?;
    let proj = tmp.path().join("proj-diag");
    fs::create_dir_all(&proj)?;
    let h = TestGatewayHarness::start_skills(
        GlobalManifest::default(),
        vec![(
            "proj-diag",
            ProjectManifest {
                name: "proj-diag".into(),
                root: path_posix(&proj),
                ..Default::default()
            },
        )],
    )
    .await;
    let home = h.skills_home_dir();

    // Register a custom client with readsShared: null (unknown universal-read status)
    let custom_global = home.join(".custom-agent/skills");
    let (st_custom, custom_body) = h
        .admin_json(
            Method::PUT,
            "/skills/clients/override",
            Some(json!({
                "displayName": "Custom Agent",
                "globalDir": path_posix(&custom_global),
                "projectRelDir": ".custom-agent/skills",
                "readsShared": null,
                "resetToDefault": false
            })),
        )
        .await;
    assert_eq!(st_custom, StatusCode::OK, "PUT override: {custom_body}");
    let custom_id = custom_body["id"]
        .as_str()
        .context("custom client id")?
        .to_string();

    // Shared + Codex copy with provenance-only .magpie-library difference
    let shared_dir = home.join(".agents/skills/shared-clash");
    let codex_dir = home.join(".codex/skills/shared-clash");
    write_test_skill(&shared_dir, "shared-clash", "Identical body");
    write_test_skill(&codex_dir, "shared-clash", "Identical body");
    fs::write(
        shared_dir.join(".magpie-library"),
        r#"{"source":"github","repo":"acme/a"}"#,
    )?;
    fs::write(
        codex_dir.join(".magpie-library"),
        r#"{"source":"local","repo":"acme/b"}"#,
    )?;

    // Claude global vs project (confirmed user_over_project)
    write_test_skill(
        &home.join(".claude/skills/scope-clash"),
        "scope-clash",
        "Global",
    );
    write_test_skill(
        &proj.join(".claude/skills/scope-clash"),
        "scope-clash",
        "Project",
    );

    // Custom client global vs project (explicitly uncertain precedence) and shared same-name (no false shared collision)
    write_test_skill(&custom_global.join("shared-clash"), "shared-clash", "Own");
    write_test_skill(
        &proj.join(".custom-agent/skills/shared-clash"),
        "shared-clash",
        "Proj own",
    );

    let events = h.admin_sse("/skills/scan/stream").await;
    assert!(events.iter().any(|(ev, _)| ev == "scan_completed"));

    let find_entry = |source_key: &str, dir_name: &str| -> Option<Value> {
        events.iter().find_map(|(ev, val)| {
            if ev != "source_batch" || val["source"]["sourceKey"] != source_key {
                return None;
            }
            val["entries"]
                .as_array()?
                .iter()
                .find(|e| e["dirName"] == dir_name)
                .cloned()
        })
    };

    let shared_entry = find_entry("shared", "shared-clash").context("shared entry")?;
    let codex_entry = find_entry("client:codex", "shared-clash").context("codex entry")?;
    assert_ne!(shared_entry["contentHash"], codex_entry["contentHash"]);
    assert!(shared_entry["semanticHash"].is_string());
    assert_eq!(shared_entry["semanticHash"], codex_entry["semanticHash"]);
    let codex_diags = codex_entry["shadowDiagnostics"]
        .as_array()
        .context("codex shadowDiagnostics")?;
    assert!(codex_diags.iter().any(|d| {
        d["kind"] == "same_scope_shared_collision"
            && d["affectedClientId"] == "codex"
            && d["precedenceCertainty"] == "uncertain"
            && d.get("preferredSide").is_none()
            && d.get("scopePrecedence").is_none()
    }));

    let claude_entry = find_entry("client:claude-code", "scope-clash").context("claude entry")?;
    let claude_diags = claude_entry["shadowDiagnostics"]
        .as_array()
        .context("claude shadowDiagnostics")?;
    assert!(claude_diags.iter().any(|d| {
        d["kind"] == "cross_scope_global_vs_project"
            && d["affectedClientId"] == "claude-code"
            && d["precedenceCertainty"] == "confirmed"
            && d["preferredSide"] == "current"
            && d["scopePrecedence"] == "user_over_project"
    }));

    let custom_key = format!("client:{custom_id}");
    let custom_entry = find_entry(&custom_key, "shared-clash").context("custom entry")?;
    let custom_diags = custom_entry["shadowDiagnostics"]
        .as_array()
        .context("custom shadowDiagnostics")?;
    assert!(
        !custom_diags
            .iter()
            .any(|d| d["kind"] == "same_scope_shared_collision"),
        "unknown readsShared custom client must not infer shared-dir collision"
    );
    assert!(custom_diags.iter().any(|d| {
        d["kind"] == "cross_scope_global_vs_project"
            && d["affectedClientId"] == custom_id
            && d["precedenceCertainty"] == "uncertain"
            && d.get("preferredSide").is_none()
            && d.get("scopePrecedence").is_none()
    }));

    // Single-source retry returns identical indexed diagnostics and semanticHash
    let retry = post_ok(
        &h,
        "/skills/scan/retry-source",
        json!({ "sourceKey": "client:codex" }),
    )
    .await?;
    assert_eq!(retry["status"], "succeeded");
    let retried_entry = &retry["entries"][0];
    assert_eq!(retried_entry["semanticHash"], shared_entry["semanticHash"]);
    assert!(
        retried_entry["shadowDiagnostics"]
            .as_array()
            .is_some_and(|arr| arr
                .iter()
                .any(|d| d["kind"] == "same_scope_shared_collision"))
    );

    h.shutdown().await;
    Ok(())
}
