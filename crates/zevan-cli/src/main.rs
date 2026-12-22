//! Thin `zevan` CLI entrypoint, global option parsing, and stable exit code formatting.

mod client;
mod cmd_mcp;
mod cmd_other;
mod cmd_path;
mod cmd_skill;

use std::{path::PathBuf, process::ExitCode};

use serde_json::json;

use crate::client::{CliError, CliResult, EXIT_OK, EXIT_USAGE, GatewayClient, GlobalOpts};

/// Structured output returned by `run_cli` for clean process exit and unit testing.
#[derive(Debug, Clone)]
pub(crate) struct CliRunOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    let out = run_cli(&raw_args).await;
    if !out.stdout.is_empty() {
        println!("{}", out.stdout);
    }
    if !out.stderr.is_empty() {
        eprintln!("{}", out.stderr);
    }
    ExitCode::from(u8::try_from(out.exit_code).unwrap_or(1))
}

/// Parses global options and positional command arguments from `raw_args`.
pub(crate) fn parse_global_opts(raw_args: &[String]) -> CliResult<(GlobalOpts, Vec<String>)> {
    let mut opts = GlobalOpts::default();
    let mut rest = Vec::with_capacity(raw_args.len());
    let mut i = 0;
    while i < raw_args.len() {
        let arg = &raw_args[i];
        match arg.as_str() {
            "--json" => opts.json = true,
            "--data-dir" => {
                i += 1;
                let val = raw_args.get(i).ok_or_else(|| {
                    CliError::usage("flag `--data-dir` requires a directory path")
                })?;
                opts.data_dir = Some(PathBuf::from(val));
            }
            "--host" => {
                i += 1;
                let val = raw_args
                    .get(i)
                    .ok_or_else(|| CliError::usage("flag `--host` requires a gateway URL"))?;
                opts.host_override = Some(val.clone());
            }
            "--token" if rest.is_empty() => {
                i += 1;
                let val = raw_args
                    .get(i)
                    .ok_or_else(|| CliError::usage("flag `--token` requires a value"))?;
                opts.token_override = Some(val.clone());
            }
            _ => {
                if let Some(val) = arg.strip_prefix("--data-dir=") {
                    opts.data_dir = Some(PathBuf::from(val));
                } else if let Some(val) = arg.strip_prefix("--host=") {
                    opts.host_override = Some(val.to_string());
                } else {
                    rest.push(arg.clone());
                }
            }
        }
        i += 1;
    }
    Ok((opts, rest))
}

/// Executes a parsed CLI invocation and renders either plain text or pure JSON output.
pub(crate) async fn run_cli(raw_args: &[String]) -> CliRunOutput {
    let (opts, cmd_args) = match parse_global_opts(raw_args) {
        Ok(parsed) => parsed,
        Err(err) => return render_error(err, raw_args.iter().any(|a| a == "--json")),
    };

    if cmd_args.is_empty() || matches!(cmd_args[0].as_str(), "-h" | "--help" | "help") {
        let text = cmd_other::handle_guide(opts.json).unwrap_or_default();
        return CliRunOutput {
            exit_code: EXIT_OK,
            stdout: text,
            stderr: String::new(),
        };
    }

    if matches!(cmd_args[0].as_str(), "-V" | "--version" | "version") {
        let out = if opts.json {
            json!({ "version": env!("CARGO_PKG_VERSION") }).to_string()
        } else {
            format!("zevan {}", env!("CARGO_PKG_VERSION"))
        };
        return CliRunOutput {
            exit_code: EXIT_OK,
            stdout: out,
            stderr: String::new(),
        };
    }

    if cmd_args[0] == "guide" {
        return match cmd_other::handle_guide(opts.json) {
            Ok(stdout) => CliRunOutput {
                exit_code: EXIT_OK,
                stdout,
                stderr: String::new(),
            },
            Err(err) => render_error(err, opts.json),
        };
    }

    if cmd_args[0] == "__path-install" {
        return match cmd_path::handle_path_install(&cmd_args[1..], opts.json) {
            Ok(stdout) => CliRunOutput {
                exit_code: EXIT_OK,
                stdout,
                stderr: String::new(),
            },
            Err(err) => render_error(err, opts.json),
        };
    }

    if cmd_args[0] == "__path-uninstall" {
        return match cmd_path::handle_path_uninstall(&cmd_args[1..], opts.json) {
            Ok(stdout) => CliRunOutput {
                exit_code: EXIT_OK,
                stdout,
                stderr: String::new(),
            },
            Err(err) => render_error(err, opts.json),
        };
    }

    let client = match GatewayClient::discover(&opts) {
        Ok(c) => c,
        Err(err) => return render_error(err, opts.json),
    };

    let result = match cmd_args[0].as_str() {
        "status" => cmd_other::handle_status(&client, opts.json).await,
        "mcp" => cmd_mcp::handle_mcp(&client, &cmd_args[1..], opts.json).await,
        "skill" => cmd_skill::handle_skill(&client, &cmd_args[1..], opts.json).await,
        "project" => cmd_other::handle_project(&client, &cmd_args[1..], opts.json).await,
        "client" => cmd_other::handle_client(&client, &cmd_args[1..], opts.json).await,
        other => Err(CliError {
            code: EXIT_USAGE,
            message: format!("unknown command `{other}` (run `zevan guide` for usage)"),
            detail: None,
        }),
    };

    match result {
        Ok(stdout) => CliRunOutput {
            exit_code: EXIT_OK,
            stdout,
            stderr: String::new(),
        },
        Err(err) => render_error(err, opts.json),
    }
}

fn render_error(err: CliError, json_mode: bool) -> CliRunOutput {
    if json_mode {
        let mut body = json!({
            "ok": false,
            "code": err.code,
            "error": err.message,
        });
        if let Some(detail) = err.detail
            && let Some(obj) = body.as_object_mut()
        {
            obj.insert("detail".to_string(), detail);
        }
        return CliRunOutput {
            exit_code: err.code,
            stdout: serde_json::to_string_pretty(&body).unwrap_or_default(),
            stderr: String::new(),
        };
    }
    CliRunOutput {
        exit_code: err.code,
        stdout: String::new(),
        stderr: format!("error: {}", err.message),
    }
}

#[cfg(test)]
mod tests {
    use axum::{
        Json, Router,
        routing::{delete, get, post},
    };
    use serde_json::{Value, json};
    use tokio::net::TcpListener;

    use super::*;
    use crate::client::{EXIT_CONFLICT, EXIT_UNREACHABLE};

    fn args(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_string()).collect()
    }

    async fn spawn_mock_gateway() -> (String, tokio::task::JoinHandle<()>) {
        let app = Router::new()
            .route(
                "/health",
                get(|| async {
                    Json(json!({
                        "status": "ok",
                        "version": "0.3.0",
                        "listen": "127.0.0.1:18765",
                        "onlineSessions": 1,
                        "runningInstances": 2
                    }))
                }),
            )
            .route(
                "/api/v1/upstreams/global/github",
                get(|| async {
                    Json(json!({
                        "name": "github",
                        "revision": "rev-1",
                        "status": "running",
                        "health": "running",
                        "projectScope": { "mode": "all", "projects": [] },
                        "tools": [{ "originalName": "list_prs" }],
                        "instances": [{ "id": "inst-1" }],
                        "definition": {
                            "transport": "stdio",
                            "command": "npx",
                            "args": ["--api-key=secret-arg-123"],
                            "env": { "GITHUB_TOKEN": "raw-secret-token-xyz" },
                            "headers": { "Authorization": "Bearer raw-bearer-secret" },
                            "url": "https://user:pass-secret@mcp.example.com/sse?token=qsecret",
                            "managed": {
                                "env": { "MANAGED_SECRET": "managed-secret-env" },
                                "args": ["--token", "managed-arg-secret"],
                                "readyUrl": "https://admin:managed-ready-pass@127.0.0.1:9000/health?api_key=managed-qkey",
                                "docker": {
                                    "extraArgs": ["--password=docker-extra-secret"]
                                }
                            }
                        },
                        "redactedDefinition": {
                            "transport": "stdio",
                            "command": "npx",
                            "args": ["--api-key=secret-arg-123"],
                            "env": { "GITHUB_TOKEN": "raw-secret-token-xyz" },
                            "headers": { "Authorization": "Bearer raw-bearer-secret" },
                            "url": "https://user:pass-secret@mcp.example.com/sse?token=qsecret",
                            "managed": {
                                "env": { "MANAGED_SECRET": "managed-secret-env" },
                                "args": ["--token", "managed-arg-secret"],
                                "readyUrl": "https://admin:managed-ready-pass@127.0.0.1:9000/health?api_key=managed-qkey",
                                "docker": {
                                    "extraArgs": ["--password=docker-extra-secret"]
                                }
                            }
                        }
                    }))
                })
                .delete(|| async { Json(json!({ "ok": true, "revision": "rev-2" })) }),
            )
            .route(
                "/api/v1/skills/my-skill",
                get(|| async {
                    Json(json!({
                        "skill": {
                            "id": "my-skill",
                            "displayName": "My Skill",
                            "installs": [{ "targetName": "Universal" }]
                        }
                    }))
                })
                .delete(|| async { Json(json!({ "ok": true })) }),
            )
            .route(
                "/api/v1/projects/demo",
                get(|| async {
                    Json(json!({
                        "id": "demo",
                        "revision": "rev-p1",
                        "entryUrl": "http://127.0.0.1:18765/gateway?project=demo",
                        "rootExists": true,
                        "manifest": {
                            "name": "Demo Project",
                            "root": "/tmp/demo"
                        },
                        "services": [{ "name": "github" }]
                    }))
                })
                .delete(|| async { Json(json!({ "ok": true })) }),
            )
            .route(
                "/api/v1/import/scan",
                post(|| async {
                    Json(json!({
                        "files": [],
                        "candidates": [{
                            "rawName": "github",
                            "suggestedName": "github",
                            "suggestedScope": "global",
                            "sourceLabel": "Claude Desktop",
                            "sourcePath": "/tmp/claude_desktop_config.json",
                            "transport": "stdio",
                            "command": "npx",
                            "args": ["--api-key=discover-arg-secret"],
                            "env": { "GITHUB_TOKEN": "raw-discover-token-xyz" },
                            "headers": { "Authorization": "Bearer discover-bearer-secret" },
                            "url": "https://user:discover-pass-secret@mcp.example.com/sse?token=discover-qsecret",
                            "suggestedShare": "global",
                            "enabled": true,
                            "fingerprint": "fp-1",
                            "warnings": [],
                            "redacted": {
                                "env": { "GITHUB_TOKEN": "raw-discover-token-xyz" },
                                "headers": { "Authorization": "Bearer discover-bearer-secret" }
                            }
                        }],
                        "conflicts": []
                    }))
                }),
            )
            .route("/api/v1/overview", delete(|| async { Json(json!({})) }));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn cli_parses_args_masks_secrets_guards_removals_and_handles_unreachable_gateway() {
        let (host, server) = spawn_mock_gateway().await;

        // 1. Unknown command exits with code 2
        let bad = run_cli(&args(&["unknown-cmd", "--json"])).await;
        assert_eq!(bad.exit_code, EXIT_USAGE);
        let bad_json: Value = serde_json::from_str(&bad.stdout).unwrap();
        assert_eq!(bad_json["code"], EXIT_USAGE);

        // 2. `zevan mcp get` ALWAYS masks all secrets to `***` with zero ANSI codes
        let got = run_cli(&args(&["--host", &host, "mcp", "get", "github", "--json"])).await;
        assert_eq!(got.exit_code, EXIT_OK);
        assert!(!got.stdout.contains('\x1b'));
        for secret in [
            "raw-secret-token-xyz",
            "raw-bearer-secret",
            "secret-arg-123",
            "pass-secret",
            "qsecret",
            "managed-secret-env",
            "managed-arg-secret",
            "managed-ready-pass",
            "managed-qkey",
            "docker-extra-secret",
        ] {
            assert!(
                !got.stdout.contains(secret),
                "CLI output leaked secret `{secret}`: {}",
                got.stdout
            );
        }
        let got_json: Value = serde_json::from_str(&got.stdout).unwrap();
        assert_eq!(got_json["definition"]["env"]["GITHUB_TOKEN"], "***");
        assert_eq!(got_json["definition"]["headers"]["Authorization"], "***");
        assert_eq!(
            got_json["definition"]["managed"]["env"]["MANAGED_SECRET"],
            "***"
        );
        assert_eq!(
            got_json["definition"]["managed"]["docker"]["extraArgs"][0],
            "--password=***"
        );

        // 2b. `zevan mcp discover --json` ALWAYS masks candidate secrets to `***`
        let discovered = run_cli(&args(&["--host", &host, "mcp", "discover", "--json"])).await;
        assert_eq!(discovered.exit_code, EXIT_OK);
        for secret in [
            "raw-discover-token-xyz",
            "discover-bearer-secret",
            "discover-arg-secret",
            "discover-pass-secret",
            "discover-qsecret",
        ] {
            assert!(
                !discovered.stdout.contains(secret),
                "CLI discover output leaked secret `{secret}`: {}",
                discovered.stdout
            );
        }
        let disc_json: Value = serde_json::from_str(&discovered.stdout).unwrap();
        assert_eq!(disc_json["candidates"][0]["env"]["GITHUB_TOKEN"], "***");
        assert_eq!(
            disc_json["candidates"][0]["headers"]["Authorization"],
            "***"
        );

        // 3. Destructive removals without `--yes` print impact and exit 3
        let rm_mcp = run_cli(&args(&[
            "--host", &host, "mcp", "remove", "github", "--json",
        ]))
        .await;
        assert_eq!(rm_mcp.exit_code, EXIT_CONFLICT);
        assert!(rm_mcp.stdout.contains("requiresConfirmation"));

        let rm_skill = run_cli(&args(&[
            "--host", &host, "skill", "remove", "my-skill", "--json",
        ]))
        .await;
        assert_eq!(rm_skill.exit_code, EXIT_CONFLICT);

        let rm_proj = run_cli(&args(&[
            "--host", &host, "project", "remove", "demo", "--json",
        ]))
        .await;
        assert_eq!(rm_proj.exit_code, EXIT_CONFLICT);
        let rm_proj_json: Value = serde_json::from_str(&rm_proj.stdout).unwrap();
        assert_eq!(rm_proj_json["detail"]["root"], "/tmp/demo");
        assert_eq!(rm_proj_json["detail"]["boundServices"], 1);

        let proj_get = run_cli(&args(&["--host", &host, "project", "get", "demo"])).await;
        assert_eq!(proj_get.exit_code, EXIT_OK);
        assert!(proj_get.stdout.contains("Project: demo (Demo Project)"));
        assert!(proj_get.stdout.contains("Root: /tmp/demo"));

        // With `--yes`, removal succeeds with exit 0
        let rm_ok = run_cli(&args(&[
            "--host", &host, "mcp", "remove", "github", "--yes", "--json",
        ]))
        .await;
        assert_eq!(rm_ok.exit_code, EXIT_OK);

        // 4. Unreachable gateway exits with code 4
        let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let unused_port = closed.local_addr().unwrap().port();
        drop(closed);
        let dead_host = format!("http://127.0.0.1:{unused_port}");
        let unreachable = run_cli(&args(&["--host", &dead_host, "status", "--json"])).await;
        assert_eq!(unreachable.exit_code, EXIT_UNREACHABLE);
        let unreachable_json: Value = serde_json::from_str(&unreachable.stdout).unwrap();
        assert_eq!(unreachable_json["code"], EXIT_UNREACHABLE);

        server.abort();
    }

    #[tokio::test]
    async fn internal_path_helpers_stay_hidden_from_help_and_guide() {
        for invocation in [
            args(&["--help"]),
            args(&["-h"]),
            args(&["help"]),
            args(&["guide"]),
            args(&["guide", "--json"]),
        ] {
            let out = run_cli(&invocation).await;
            assert_eq!(out.exit_code, EXIT_OK);
            assert!(
                !out.stdout.contains("__path-install"),
                "help/guide must not expose __path-install"
            );
            assert!(
                !out.stdout.contains("__path-uninstall"),
                "help/guide must not expose __path-uninstall"
            );
        }

        // Extra arguments to hidden helpers fail fast offline with EXIT_USAGE
        let bad_install = run_cli(&args(&["__path-install", "a", "b"])).await;
        assert_eq!(bad_install.exit_code, EXIT_USAGE);
        let bad_uninstall = run_cli(&args(&["__path-uninstall", "a", "b"])).await;
        assert_eq!(bad_uninstall.exit_code, EXIT_USAGE);
    }

    #[tokio::test]
    async fn skill_add_git_and_local_adopt_match_gateway_wire_contracts() {
        use std::sync::{Arc, Mutex};

        let captured_git_body: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
        let captured_adopt_body: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
        let git_cap = Arc::clone(&captured_git_body);
        let adopt_cap = Arc::clone(&captured_adopt_body);

        let app = Router::new()
            .route(
                "/api/v1/skills/inspect/git",
                post(move |Json(body): Json<Value>| {
                    let git_cap = Arc::clone(&git_cap);
                    async move {
                        *git_cap.lock().unwrap() = Some(body.clone());
                        assert!(body.get("source").and_then(Value::as_str).is_some());
                        assert!(body.get("url").is_none());
                        Json(json!({
                            "stagingId": "stg-1",
                            "sourceType": "git",
                            "sourceRef": body["source"],
                            "candidates": [
                                { "subpath": "skills/alpha", "dirName": "alpha" },
                                { "subpath": "skills/beta", "dirName": "beta" }
                            ]
                        }))
                    }
                }),
            )
            .route(
                "/api/v1/skills/import/commit",
                post(|| async {
                    Json(json!({
                        "skills": [
                            { "id": "alpha", "dirName": "alpha" },
                            { "id": "beta", "dirName": "beta" }
                        ]
                    }))
                }),
            )
            .route(
                "/api/v1/skills/scan",
                post(|| async {
                    Json(json!({
                        "groups": [{
                            "dirName": "local-demo",
                            "hasConflict": false,
                            "existingLibrarySkillIds": [],
                            "variants": [{
                                "contentHash": "abc",
                                "samplePath": "/tmp/zevan-cli-test/.claude/skills/local-demo",
                                "displayName": "Local Demo",
                                "description": "Demo",
                                "occurrences": [
                                    {
                                        "path": "/tmp/zevan-cli-test/.cursor/skills/local-demo-managed",
                                        "isManaged": true
                                    },
                                    {
                                        "path": "/tmp/zevan-cli-test/.claude/skills/local-demo",
                                        "isManaged": false
                                    }
                                ],
                                "diffsFromBaseline": [],
                                "warnings": []
                            }]
                        }]
                    }))
                }),
            )
            .route(
                "/api/v1/skills/adopt",
                post(move |Json(body): Json<Value>| {
                    let adopt_cap = Arc::clone(&adopt_cap);
                    async move {
                        *adopt_cap.lock().unwrap() = Some(body.clone());
                        assert!(body.get("actions").and_then(Value::as_array).is_some());
                        assert!(body.get("items").is_none());
                        Json(json!({
                            "adopted": [{ "id": "local-demo", "dirName": "local-demo" }]
                        }))
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let host = format!("http://{addr}");

        let added = run_cli(&args(&[
            "--host",
            &host,
            "skill",
            "add",
            "https://github.com/acme/skills.git",
        ]))
        .await;
        assert_eq!(added.exit_code, EXIT_OK, "{}", added.stderr);
        assert!(
            added.stdout.contains("Imported 2 skill(s)"),
            "{}",
            added.stdout
        );
        assert_eq!(
            *captured_git_body.lock().unwrap(),
            Some(json!({ "source": "https://github.com/acme/skills.git" }))
        );

        let adopted = run_cli(&args(&[
            "--host",
            &host,
            "skill",
            "local",
            "adopt",
            "local-demo",
        ]))
        .await;
        assert_eq!(adopted.exit_code, EXIT_OK, "{}", adopted.stderr);
        assert!(
            adopted.stdout.contains("Adopted 1 local skill(s)."),
            "{}",
            adopted.stdout
        );
        assert_eq!(
            *captured_adopt_body.lock().unwrap(),
            Some(json!({
                "actions": [{
                    "strategy": "pick_source",
                    "dirName": "local-demo",
                    "chosenPath": "/tmp/zevan-cli-test/.claude/skills/local-demo",
                    "syncOthers": false,
                    "replaceOriginalWithLink": false
                }]
            }))
        );

        server.abort();
    }
}
