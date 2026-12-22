//! Project-scoped skill installation and relocation HTTP regressions.

use std::{fs, path::Path};

use anyhow::{Context, Result};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use zevan_core::{GlobalManifest, ProjectManifest};

use crate::harness::{TestGatewayHarness, path_posix, run_git_in};

async fn admin_ok(
    h: &TestGatewayHarness,
    method: Method,
    path: &str,
    body: Value,
) -> Result<Value> {
    let body_opt = (!body.is_null()).then_some(body);
    let (status, val) = h.admin_json(method, path, body_opt).await;
    assert_eq!(status, StatusCode::OK, "{val}");
    Ok(val)
}

fn project_manifest(id: &str, root: &Path) -> ProjectManifest {
    fs::create_dir_all(root).unwrap();
    ProjectManifest {
        name: id.to_string(),
        root: path_posix(root),
        ..Default::default()
    }
}

/// Links one project skill directory to another without linking individual skills.
fn link_dir(link: &Path, target: &Path) -> Result<()> {
    fs::create_dir_all(link.parent().context("locate parent of link")?)?;
    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .status()?;
        assert!(status.success());
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link)?;
    Ok(())
}

#[tokio::test]
async fn project_junction_does_not_expose_another_projects_install_identity() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let first = tmp.path().join("first");
    let second = tmp.path().join("second");
    let h = TestGatewayHarness::start_skills(
        GlobalManifest::default(),
        vec![
            ("first", project_manifest("first", &first)),
            ("second", project_manifest("second", &second)),
        ],
    )
    .await;
    let skill = admin_ok(
        &h,
        Method::POST,
        "/skills/blank",
        json!({ "dirName": "demo", "displayName": "Demo", "description": "Example" }),
    )
    .await?;
    let id = skill["id"].as_str().context("create library skill")?;
    let install = admin_ok(
        &h,
        Method::POST,
        &format!("/skills/{id}/install"),
        json!({ "targetKind": "project", "targetId": "first", "mode": "copy" }),
    )
    .await?;
    assert_eq!(install["ok"], true);
    let first_skills = first.join(".agents").join("skills");
    let second_skills = second.join(".agents").join("skills");
    link_dir(&second_skills, &first_skills)?;
    let first_scan = admin_ok(&h, Method::GET, "/projects/first/skills", Value::Null).await?;
    let second_scan = admin_ok(&h, Method::GET, "/projects/second/skills", Value::Null).await?;
    let counts = admin_ok(&h, Method::GET, "/skills/project-counts", Value::Null).await?;
    assert_eq!(
        counts["first"],
        first_scan["entries"].as_array().unwrap().len()
    );
    assert_eq!(
        counts["second"],
        second_scan["entries"].as_array().unwrap().len()
    );
    let first_entry = &first_scan["entries"][0];
    let second_entry = &second_scan["entries"][0];
    assert_eq!(first_entry["isManaged"], true);
    assert_eq!(first_entry["installId"], install["install"]["id"]);
    assert_eq!(second_entry["dirName"], "demo");
    assert_eq!(second_entry["isManaged"], false);
    assert_eq!(second_entry["targetId"], "second");
    assert!(second_entry["installId"].is_null());

    admin_ok(
        &h,
        Method::POST,
        &format!("/skills/{id}/uninstall"),
        json!({ "targetKind": "project", "targetId": second_entry["targetId"], "targetClientId": second_entry["targetClientId"] }),
    )
    .await?;
    assert!(first_skills.join("demo/SKILL.md").is_file());
    let owner = admin_ok(&h, Method::GET, "/projects/first/skills", Value::Null).await?;
    assert_eq!(owner["entries"][0]["installId"], first_entry["installId"]);
    h.shutdown().await;
    fs::remove_dir(&second_skills).or_else(|_| fs::remove_file(&second_skills))?;
    Ok(())
}

#[tokio::test]
async fn project_shared_relocation_reuses_the_install_and_moves_git_exclude() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let project = tmp.path().join("repo");
    let h = TestGatewayHarness::start_skills(
        GlobalManifest::default(),
        vec![("demo", project_manifest("demo", &project))],
    )
    .await;
    assert!(run_git_in(&project, &["init"]));
    let skill = admin_ok(
        &h,
        Method::POST,
        "/skills/blank",
        json!({ "dirName": "demo", "displayName": "Demo", "description": "Example" }),
    )
    .await?;
    let id = skill["id"].as_str().context("create library skill")?;
    let install_path = format!("/skills/{id}/install");
    let target = json!({ "targetKind": "project", "targetId": "demo", "mode": "copy" });
    let before = admin_ok(&h, Method::POST, &install_path, target.clone()).await?;
    assert_eq!(before["ok"], true);
    let old_dir = project.join(".agents/skills/demo");
    assert!(old_dir.join("SKILL.md").is_file());

    admin_ok(
        &h,
        Method::PUT,
        "/skills/clients/override",
        json!({ "id": "shared", "projectRelDir": ".relocated/skills" }),
    )
    .await?;
    let scan = admin_ok(&h, Method::GET, "/projects/demo/skills", Value::Null).await?;
    assert!(
        scan["primarySkillsDir"]
            .as_str()
            .context("locate the new shared skill directory")?
            .ends_with("/.relocated/skills")
    );
    assert_eq!(scan["entries"][0]["installId"], before["install"]["id"]);
    let after = admin_ok(&h, Method::POST, &install_path, target).await?;
    assert_eq!(after["ok"], true);
    assert_eq!(after["install"]["id"], before["install"]["id"]);
    assert!(!old_dir.exists());
    assert!(project.join(".relocated/skills/demo/SKILL.md").is_file());
    let excludes = fs::read_to_string(project.join(".git/info/exclude"))?;
    assert!(
        excludes
            .lines()
            .any(|line| line == ".relocated/skills/demo")
    );
    assert!(!excludes.lines().any(|line| line == ".agents/skills/demo"));
    h.shutdown().await;
    Ok(())
}
