//! HTTP regression tests for v0.3.0 skill security validation, scan stream cancellation, and selection plans.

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
async fn git_exclude_preview_rejects_empty_traversal_and_absolute_dir_names() -> Result<()> {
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

    for bad_dir in [
        "",
        "   ",
        ".",
        "..",
        "../../src/main.rs",
        "/abs/path",
        "C:/Windows/win.ini",
        "nested/skill",
        r"nested\skill",
        "CON",
        "demo.",
    ] {
        let (status, body) = h
            .admin_json(
                Method::POST,
                "/skills/git-exclude/preview",
                Some(json!({ "projectId": "repo", "dirName": bad_dir })),
            )
            .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "dirName `{bad_dir}` must be rejected, got {body}"
        );
    }

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn scan_stream_emits_scan_failed_on_backend_error_and_cancel_validates_payload() -> Result<()>
{
    let h = TestGatewayHarness::start_skills(GlobalManifest::default(), vec![]).await;

    let idle_empty = post_ok(&h, "/skills/scan/cancel", Value::Null).await?;
    assert_eq!(idle_empty["ok"], true);
    assert_eq!(idle_empty["cancelled"], false);

    let idle_targeted = post_ok(
        &h,
        "/skills/scan/cancel",
        json!({ "scanId": "scan-99", "generation": 99 }),
    )
    .await?;
    assert_eq!(idle_targeted["ok"], true);
    assert_eq!(idle_targeted["cancelled"], false);

    let bad_resp = h
        .http
        .post(format!("{}/api/v1/skills/scan/cancel", h.base_url))
        .bearer_auth(&h.admin_token)
        .header("content-type", "application/json")
        .body("{invalid-json")
        .send()
        .await?;
    assert_eq!(bad_resp.status(), StatusCode::BAD_REQUEST);

    rusqlite::Connection::open(h.data_dir.join("zevan.db"))?
        .execute_batch("DROP TABLE skill_client_overrides;")?;

    let events = h.admin_sse("/skills/scan/stream").await;
    assert!(
        !events.iter().any(|(ev, _)| ev == "scan_completed"),
        "backend scan error must not emit scan_completed: {events:?}"
    );
    let (_, failed_payload) = events
        .iter()
        .find(|(ev, _)| ev == "scan_failed")
        .context("expected scan_failed SSE event on backend failure")?;
    assert!(
        failed_payload["errorCode"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert!(
        failed_payload["errorMessage"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn selection_plan_marks_unreadable_library_copy_as_incomplete_without_fake_conflict()
-> Result<()> {
    let h = TestGatewayHarness::start_skills(GlobalManifest::default(), vec![]).await;
    let home = h.skills_home_dir();

    let created = post_ok(
        &h,
        "/skills/blank",
        json!({
            "dirName": "broken-lib",
            "displayName": "Broken Lib",
            "description": "Library copy",
            "tags": []
        }),
    )
    .await?;
    let library_dir = created["libraryDir"]
        .as_str()
        .context("libraryDir in created skill")?;
    fs::remove_dir_all(library_dir)?;

    write_test_skill(
        &home.join(".claude/skills/broken-lib"),
        "broken-lib",
        "Local",
    );

    let plan = post_ok(
        &h,
        "/skills/scan/selection-plan",
        json!({ "selectedDirNames": ["broken-lib"] }),
    )
    .await?;
    assert_eq!(plan["canConfirmDirectly"], false);
    assert_eq!(
        plan["unresolvedConflicts"].as_array().map(Vec::len),
        Some(0),
        "unreadable library copy must not fabricate an unresolved conflict: {plan}"
    );
    let incomplete = plan["incompleteComparisons"]
        .as_array()
        .context("incompleteComparisons array")?;
    assert_eq!(
        incomplete.len(),
        1,
        "expected incomplete comparison: {plan}"
    );
    assert_eq!(incomplete[0]["dirName"], "broken-lib");
    assert!(
        incomplete[0]["paths"]
            .as_array()
            .is_some_and(|paths| !paths.is_empty())
    );

    h.shutdown().await;
    Ok(())
}
