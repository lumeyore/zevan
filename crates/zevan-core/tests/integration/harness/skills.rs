//! Skills-specific integration test harness helpers, SSE frame parsing, and fixture utilities.

use std::{fs, path::PathBuf};

use reqwest::StatusCode;
use serde_json::Value;
use zevan_core::{AppConfig, GatewayStartOptions, GlobalManifest, ProjectManifest};

use super::TestGatewayHarness;

impl TestGatewayHarness {
    /// Starts a skills-configured gateway with `git_exclude` enabled and an isolated home directory.
    pub(crate) async fn start_skills(
        global_manifest: GlobalManifest,
        projects: Vec<(&str, ProjectManifest)>,
    ) -> Self {
        let mut cfg = AppConfig::generate_default();
        cfg.skills.git_exclude = true;
        let harness = Self::start_custom(
            tempfile::tempdir().unwrap(),
            cfg,
            global_manifest,
            projects,
            GatewayStartOptions {
                startup_probe: false,
                offline_recheck: false,
                ..Default::default()
            },
        )
        .await;
        harness
            .gw
            .state
            .set_skills_home_dir(harness.skills_home_dir());
        harness
    }

    /// Returns the isolated skills home directory under this harness's temp root.
    pub(crate) fn skills_home_dir(&self) -> PathBuf {
        self._temp_dir.path().join("home")
    }

    /// Fetches a completed admin SSE endpoint and parses all `event:`/`data:` frames.
    pub(crate) async fn admin_sse(&self, path: &str) -> Vec<(String, Value)> {
        let resp = self
            .http
            .get(format!("{}/api/v1{path}", self.base_url))
            .bearer_auth(&self.admin_token)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        parse_sse_events(&resp.text().await.unwrap())
    }
}

/// Parses SSE `event:` and `data:` frames from a completed `text/event-stream` response body.
pub(crate) fn parse_sse_events(raw: &str) -> Vec<(String, Value)> {
    let mut out = Vec::new();
    for block in raw.replace("\r\n", "\n").split("\n\n") {
        let mut event_name = String::new();
        let mut data_lines = Vec::new();
        for line in block.lines() {
            if let Some(ev) = line.strip_prefix("event:") {
                event_name = ev.trim().to_string();
            } else if let Some(d) = line.strip_prefix("data:") {
                data_lines.push(d.trim());
            }
        }
        if !data_lines.is_empty()
            && let Ok(val) = serde_json::from_str::<Value>(&data_lines.join("\n"))
        {
            out.push((event_name, val));
        }
    }
    out
}

/// Writes a minimal `SKILL.md` fixture under `dir`.
pub(crate) fn write_test_skill(dir: &std::path::Path, name: &str, body: &str) {
    fs::create_dir_all(dir).unwrap();
    fs::write(
        dir.join("SKILL.md"),
        format!("---\nname: {name}\ndescription: Desc {name}\n---\n{body}\n"),
    )
    .unwrap();
}

/// Runs a git command inside `dir` with deterministic author/committer identity.
pub(crate) fn run_git_in(dir: &std::path::Path, args: &[&str]) -> bool {
    std::process::Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "Tester")
        .env("GIT_AUTHOR_EMAIL", "tester@example.com")
        .env("GIT_COMMITTER_NAME", "Tester")
        .env("GIT_COMMITTER_EMAIL", "tester@example.com")
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}
