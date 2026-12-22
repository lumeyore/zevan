//! Isolated HTTP integration regressions for v0.3.0 skills review items 4, 5, 8, and 9.

use std::fs;

use anyhow::{Context, Result};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use zevan_core::GlobalManifest;

use crate::harness::{TestGatewayHarness, path_posix};

#[tokio::test]
async fn catalog_reports_library_baseline_diffs_and_library_local_metadata_diffs() -> Result<()> {
    let h = TestGatewayHarness::start_skills(GlobalManifest::default(), vec![]).await;
    let home = h.skills_home_dir();

    // Seed opposite-order managed-and-local conflicts
    let pairs = [
        ("order-a", "Candidate One", "Candidate Two"),
        ("order-b", "Candidate Two", "Candidate One"),
    ];
    for (dir_name, lib_body, local_body) in pairs {
        let seed_dir = home.join(format!(".claude/skills/{dir_name}"));
        fs::create_dir_all(&seed_dir)?;
        fs::write(
            seed_dir.join("SKILL.md"),
            format!("---\nname: {dir_name}\n---\n{lib_body}\n"),
        )?;
        let (st, _) = h
            .admin_json(
                Method::POST,
                "/skills/adopt/planned",
                Some(json!({
                    "actions": [{
                        "strategy": "import_selected",
                        "dirName": dir_name,
                        "chosenPath": path_posix(&seed_dir),
                        "syncTargets": [],
                        "replaceOriginalWithLink": false
                    }]
                })),
            )
            .await;
        assert_eq!(st, StatusCode::OK);
        fs::write(
            seed_dir.join("SKILL.md"),
            format!("---\nname: {dir_name}\n---\n{local_body}\n"),
        )?;
    }

    // Seed one library skill and one local copy differing only in recognized `.magpie-library`
    let meta_dir = home.join(".claude/skills/meta-sync");
    fs::create_dir_all(&meta_dir)?;
    fs::write(
        meta_dir.join("SKILL.md"),
        "---\nname: meta-sync\n---\nSame body\n",
    )?;
    fs::write(
        meta_dir.join(".magpie-library"),
        r#"{"source":"github","repo":"acme/meta","installedAt":"2026-01-01"}"#,
    )?;
    let (st_meta, _) = h
        .admin_json(
            Method::POST,
            "/skills/adopt/planned",
            Some(json!({
                "actions": [{
                    "strategy": "import_selected",
                    "dirName": "meta-sync",
                    "chosenPath": path_posix(&meta_dir),
                    "syncTargets": [],
                    "replaceOriginalWithLink": false
                }]
            })),
        )
        .await;
    assert_eq!(st_meta, StatusCode::OK);
    fs::write(
        meta_dir.join(".magpie-library"),
        r#"{"source":"local","repo":"acme/meta","installedAt":"2026-02-02"}"#,
    )?;

    let (st_cat, catalog) = h.admin_json(Method::GET, "/skills/catalog", None).await;
    assert_eq!(st_cat, StatusCode::OK);
    let rows = catalog["rows"].as_array().context("catalog rows")?;

    for (dir_name, lib_body, local_body) in pairs {
        let row = rows
            .iter()
            .find(|r| r["dirName"] == dir_name)
            .with_context(|| format!("missing row {dir_name}"))?;
        assert_eq!(row["managementState"], "managed_and_local");
        assert_eq!(row["hasContentConflict"], true);
        let variants = row["variants"].as_array().context("variants")?;
        assert_eq!(variants.len(), 2);
        assert!(
            !variants[0]["librarySkillIds"]
                .as_array()
                .context("lib ids")?
                .is_empty()
        );
        assert!(
            variants[0]["diffsFromBaseline"]
                .as_array()
                .context("base diffs")?
                .is_empty()
        );
        let local_diffs = variants[1]["diffsFromBaseline"]
            .as_array()
            .context("local diffs")?;
        assert_eq!(local_diffs.len(), 1);
        let unified = local_diffs[0]["unifiedDiff"]
            .as_str()
            .context("diff text")?;
        assert!(unified.contains(&format!("-{lib_body}")));
        assert!(unified.contains(&format!("+{local_body}")));
    }

    let meta_row = rows
        .iter()
        .find(|r| r["dirName"] == "meta-sync")
        .context("meta-sync row")?;
    assert_eq!(meta_row["managementState"], "managed_and_local");
    assert_eq!(meta_row["hasContentConflict"], false);
    assert_eq!(meta_row["hasSourceMetadataOnlyDiff"], true);
    let meta_diffs = meta_row["variants"][0]["metadataOnlyDiffs"]
        .as_array()
        .context("metadataOnlyDiffs")?;
    assert_eq!(meta_diffs.len(), 1);
    assert_eq!(meta_diffs[0]["relPath"], ".magpie-library");

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn compare_dirs_detects_trailing_newline_only_difference() -> Result<()> {
    let h = TestGatewayHarness::start_skills(GlobalManifest::default(), vec![]).await;
    let home = h.skills_home_dir();

    let left = home.join(".claude/skills/nl-check");
    let right = home.join(".cursor/skills/nl-check");
    fs::create_dir_all(&left)?;
    fs::create_dir_all(&right)?;
    fs::write(left.join("SKILL.md"), "---\nname: nl-check\n---\nbody")?;
    fs::write(right.join("SKILL.md"), "---\nname: nl-check\n---\nbody\n")?;

    let (st, cmp) = h
        .admin_json(
            Method::POST,
            "/skills/compare-dirs",
            Some(json!({
                "leftPath": path_posix(&left),
                "rightPath": path_posix(&right)
            })),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_ne!(cmp["leftSemanticHash"], cmp["rightSemanticHash"]);
    assert_eq!(cmp["isSemanticallyEquivalent"], false);
    let diffs = cmp["contentDiffs"].as_array().context("contentDiffs")?;
    assert_eq!(diffs.len(), 1);
    assert_eq!(diffs[0]["relPath"], "SKILL.md");
    assert!(
        diffs[0]["unifiedDiff"]
            .as_str()
            .context("unifiedDiff")?
            .contains("Trailing newline")
    );

    h.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn adopt_plan_dedups_link_sync_overlap_and_handles_case_variant_keep_versions() -> Result<()>
{
    let h = TestGatewayHarness::start_skills(GlobalManifest::default(), vec![]).await;
    let home = h.skills_home_dir();

    let claude_dir = home.join(".claude/skills/overlap");
    let cursor_dir = home.join(".cursor/skills/overlap");
    fs::create_dir_all(&claude_dir)?;
    fs::create_dir_all(&cursor_dir)?;
    fs::write(
        claude_dir.join("SKILL.md"),
        "---\nname: overlap\n---\nClaude source\n",
    )?;
    fs::write(
        cursor_dir.join("SKILL.md"),
        "---\nname: overlap\n---\nCursor old\n",
    )?;

    let overlap_payload = json!({
        "actions": [{
            "strategy": "import_selected",
            "dirName": "overlap",
            "chosenPath": path_posix(&claude_dir),
            "syncTargets": [
                { "targetKind": "client", "targetId": "claude-code", "mode": "copy" },
                { "targetKind": "client", "targetId": "cursor", "mode": "copy" }
            ],
            "replaceOriginalWithLink": true
        }]
    });

    let (st_prev, preview) = h
        .admin_json(
            Method::POST,
            "/skills/adopt/preview",
            Some(overlap_payload.clone()),
        )
        .await;
    assert_eq!(st_prev, StatusCode::OK);
    let targets = preview["overwriteTargets"]
        .as_array()
        .context("overwriteTargets")?;
    assert_eq!(targets.len(), 2);
    assert_eq!(
        targets
            .iter()
            .filter(|t| t["targetId"] == "claude-code")
            .count(),
        1
    );

    let (st_exec, exec_resp) = h
        .admin_json(Method::POST, "/skills/adopt/planned", Some(overlap_payload))
        .await;
    assert_eq!(st_exec, StatusCode::OK);
    let adopted_id = exec_resp["adopted"][0]["id"]
        .as_str()
        .context("adopted skill id")?;
    let (st_detail, detail) = h
        .admin_json(Method::GET, &format!("/skills/{adopted_id}"), None)
        .await;
    assert_eq!(st_detail, StatusCode::OK);
    let installs = detail["skill"]["installs"].as_array().context("installs")?;
    let claude_inst = installs
        .iter()
        .find(|i| i["targetId"] == "claude-code")
        .context("claude install")?;
    if fs::symlink_metadata(&claude_dir)?.file_type().is_symlink() {
        assert_eq!(claude_inst["mode"], "link");
    }
    assert!(fs::read_to_string(cursor_dir.join("SKILL.md"))?.contains("Claude source"));

    // KeepVersions case-variant behavior aligns with platform dir-name matching
    let upper = home.join(".claude/skills/CaseMix");
    let lower = home.join(".cursor/skills/casemix");
    fs::create_dir_all(&upper)?;
    fs::create_dir_all(&lower)?;
    fs::write(upper.join("SKILL.md"), "---\nname: CaseMix\n---\nUpper\n")?;
    fs::write(lower.join("SKILL.md"), "---\nname: casemix\n---\nLower\n")?;

    let keep_payload = json!({
        "actions": [{
            "strategy": "keep_versions",
            "dirName": "CaseMix",
            "items": [
                {
                    "path": path_posix(&upper),
                    "variantNote": "Upper",
                    "replaceOriginalWithLink": false
                },
                {
                    "path": path_posix(&lower),
                    "variantNote": "Lower",
                    "replaceOriginalWithLink": false
                }
            ]
        }]
    });
    let (st_keep_prev, _) = h
        .admin_json(
            Method::POST,
            "/skills/adopt/preview",
            Some(keep_payload.clone()),
        )
        .await;
    let (st_keep_exec, keep_resp): (StatusCode, Value) = h
        .admin_json(Method::POST, "/skills/adopt/planned", Some(keep_payload))
        .await;
    if cfg!(any(windows, target_os = "macos")) {
        assert_eq!(st_keep_prev, StatusCode::OK);
        assert_eq!(st_keep_exec, StatusCode::OK);
        assert_eq!(keep_resp["adopted"].as_array().map(Vec::len), Some(2));
    } else {
        assert_eq!(st_keep_prev, StatusCode::BAD_REQUEST);
        assert_eq!(st_keep_exec, StatusCode::BAD_REQUEST);
    }

    h.shutdown().await;
    Ok(())
}
