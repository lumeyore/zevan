//! `zevan status`, `zevan project`, `zevan client`, and `zevan guide` subcommands.

use serde_json::{Value, json};

use crate::{
    client::{CliError, CliResult, GatewayClient, encode_path_segment},
    cmd_mcp::{format_json, next_flag_val, require_arg},
};

const AI_CLI_GUIDE: &str = r#"Zevan CLI (`zevan`) — AI Agent Quick Reference

Safety Rules:
  1. Always pass `--json` when parsing output programmatically (pure JSON, zero ANSI).
  2. Never read or lock `~/.zevan/zevan.db`; `zevan` talks to the running local gateway over HTTP.
  3. `zevan mcp get <id>` always masks sensitive env vars, headers, and URL secrets as `***`.
  4. Destructive removals (`mcp remove`, `skill remove`, `project remove`) require `--yes`
     (without `--yes`, the CLI prints the impact summary and exits with code 3).

Exit Codes:
  0  Success
  2  Usage or validation error
  3  Conflict or missing `--yes` confirmation
  4  Local Zevan gateway is not running or unreachable

Commands:
  zevan status [--json]
  zevan mcp list|get|add|enable|disable|sleep|wake|reconnect|scope|clients|tools|discover|remove
  zevan skill list|get|add|install|uninstall|note|tag|update|local scan|local adopt|remove
  zevan project list|get|add|remove
  zevan client list|connect|disconnect
  zevan guide
"#;

/// Handles `zevan status`.
pub(crate) async fn handle_status(client: &GatewayClient, json_mode: bool) -> CliResult<String> {
    let health = client.get_public("/health").await?;
    let overview = client.get("/overview").await.ok();
    if json_mode {
        let mut combined = json!({ "health": health, "gatewayUrl": client.base_url() });
        if let Some(ov) = overview
            && let Some(obj) = combined.as_object_mut()
        {
            obj.insert("overview".to_string(), ov);
        }
        return format_json(&combined);
    }
    let version = health
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let listen = health
        .get("listen")
        .and_then(Value::as_str)
        .unwrap_or(client.base_url());
    let sessions = health
        .get("onlineSessions")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let instances = health
        .get("runningInstances")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    Ok(format!(
        "Zevan Gateway v{version} (online)\nListen: {listen}\nOnline Sessions: {sessions}\nRunning Instances: {instances}"
    ))
}

/// Handles `zevan guide`.
pub(crate) fn handle_guide(json_mode: bool) -> CliResult<String> {
    if json_mode {
        return format_json(&json!({
            "version": env!("CARGO_PKG_VERSION"),
            "exitCodes": { "0": "success", "2": "usage_or_validation", "3": "conflict_or_confirmation_required", "4": "gateway_unreachable" },
            "guide": AI_CLI_GUIDE
        }));
    }
    Ok(AI_CLI_GUIDE.trim_end().to_string())
}

/// Dispatches `zevan project <subcommand> ...`.
pub(crate) async fn handle_project(
    client: &GatewayClient,
    args: &[String],
    json_mode: bool,
) -> CliResult<String> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(CliError::usage(
            "missing project subcommand (expected: list|get|add|remove)",
        ));
    };
    match sub.as_str() {
        "list" => {
            let raw = client.get("/projects").await?;
            if json_mode {
                return format_json(&raw);
            }
            let items = raw
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if items.is_empty() {
                return Ok("No projects configured.".to_string());
            }
            let mut lines = vec!["ID\tNAME\tUPSTREAMS\tROOT".to_string()];
            for p in items {
                let id = p.get("id").and_then(Value::as_str).unwrap_or("-");
                let name = p.get("name").and_then(Value::as_str).unwrap_or(id);
                let upstreams = p.get("upstreamCount").and_then(Value::as_u64).unwrap_or(0);
                let root = p.get("root").and_then(Value::as_str).unwrap_or("-");
                lines.push(format!("{id}\t{name}\t{upstreams}\t{root}"));
            }
            Ok(lines.join("\n"))
        }
        "get" => {
            let id = require_arg(rest, "project id")?;
            let raw = client
                .get(&format!("/projects/{}", encode_path_segment(id)))
                .await?;
            if json_mode {
                return format_json(&raw);
            }
            let manifest = raw.get("manifest");
            let name = manifest
                .and_then(|m| m.get("name"))
                .and_then(Value::as_str)
                .unwrap_or(id);
            let root = manifest
                .and_then(|m| m.get("root"))
                .and_then(Value::as_str)
                .unwrap_or("-");
            Ok(format!("Project: {id} ({name})\nRoot: {root}"))
        }
        "add" => {
            let mut id: Option<String> = None;
            let mut root: Option<String> = None;
            let mut name: Option<String> = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--root" => root = Some(next_flag_val(rest, &mut i, "--root")?),
                    "--name" => name = Some(next_flag_val(rest, &mut i, "--name")?),
                    other if other.starts_with('-') => {
                        return Err(CliError::usage(format!(
                            "unknown flag `{other}` for `project add`"
                        )));
                    }
                    pos => {
                        if id.is_none() {
                            id = Some(pos.to_string());
                        } else {
                            return Err(CliError::usage(format!("unexpected argument `{pos}`")));
                        }
                    }
                }
                i += 1;
            }
            let id = id.ok_or_else(|| CliError::usage("`project add` requires <id>"))?;
            let root =
                root.ok_or_else(|| CliError::usage("`project add` requires --root <path>"))?;
            let display_name = name.unwrap_or_else(|| id.clone());
            let res = client
                .post(
                    "/projects",
                    Some(json!({ "id": id, "name": display_name, "root": root })),
                )
                .await?;
            if json_mode {
                return format_json(&res);
            }
            Ok(format!("Created project `{id}`."))
        }
        "remove" => {
            let mut id: Option<String> = None;
            let mut confirmed = false;
            for arg in rest {
                match arg.as_str() {
                    "--yes" | "-y" | "--force" => confirmed = true,
                    other if other.starts_with('-') => {
                        return Err(CliError::usage(format!(
                            "unknown flag `{other}` for `project remove`"
                        )));
                    }
                    pos => {
                        if id.is_none() {
                            id = Some(pos.to_string());
                        } else {
                            return Err(CliError::usage(format!("unexpected argument `{pos}`")));
                        }
                    }
                }
            }
            let id = id.ok_or_else(|| CliError::usage("`project remove` requires <id>"))?;
            let detail = client
                .get(&format!("/projects/{}", encode_path_segment(&id)))
                .await?;
            if !confirmed {
                let root = detail
                    .get("manifest")
                    .and_then(|m| m.get("root"))
                    .and_then(Value::as_str)
                    .unwrap_or("-");
                let services = detail
                    .get("services")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len);
                return Err(CliError::conflict(
                    format!(
                        "refusing to remove project `{id}` without --yes (impact: root={root}, boundServices={services})"
                    ),
                    Some(json!({
                        "requiresConfirmation": true,
                        "projectId": id,
                        "root": root,
                        "boundServices": services
                    })),
                ));
            }
            let rev = detail
                .get("revision")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let res = client
                .delete(&format!(
                    "/projects/{}?revision={}",
                    encode_path_segment(&id),
                    encode_path_segment(rev)
                ))
                .await?;
            if json_mode {
                return format_json(&res);
            }
            Ok(format!("Removed project `{id}`."))
        }
        other => Err(CliError::usage(format!(
            "unknown project subcommand `{other}`"
        ))),
    }
}

/// Dispatches `zevan client <subcommand> ...`.
pub(crate) async fn handle_client(
    client: &GatewayClient,
    args: &[String],
    json_mode: bool,
) -> CliResult<String> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(CliError::usage(
            "missing client subcommand (expected: list|connect|disconnect)",
        ));
    };
    match sub.as_str() {
        "list" => {
            let raw = client.get("/clients/status").await?;
            if json_mode {
                return format_json(&raw);
            }
            let items = raw
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut lines = vec!["CLIENT\tDETECTED\tCONNECTED\tCONFIG_PATH".to_string()];
            for c in items {
                let id = c.get("id").and_then(Value::as_str).unwrap_or("-");
                let detected = c.get("detected").and_then(Value::as_bool).unwrap_or(false);
                let connected = c.get("connected").and_then(Value::as_bool).unwrap_or(false);
                let path = c.get("configPath").and_then(Value::as_str).unwrap_or("-");
                lines.push(format!("{id}\t{detected}\t{connected}\t{path}"));
            }
            Ok(lines.join("\n"))
        }
        "connect" => {
            let target = require_arg(rest, "client id")?;
            let mut token_name: Option<String> = None;
            let mut i = 1;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--token" => token_name = Some(next_flag_val(rest, &mut i, "--token")?),
                    other => {
                        return Err(CliError::usage(format!(
                            "unknown flag `{other}` for `client connect`"
                        )));
                    }
                }
                i += 1;
            }
            let resolved_token = match token_name {
                Some(t) => t,
                None => resolve_default_entry_token_name(client).await?,
            };
            let res = client
                .post(
                    &format!("/clients/{}/apply", encode_path_segment(target)),
                    Some(json!({ "tokenName": resolved_token })),
                )
                .await?;
            if json_mode {
                return format_json(&res);
            }
            Ok(format!(
                "Connected client `{target}` using token `{resolved_token}`."
            ))
        }
        "disconnect" => {
            let target = require_arg(rest, "client id")?;
            let snaps = client
                .get(&format!(
                    "/clients/snapshots?client={}",
                    encode_path_segment(target)
                ))
                .await?;
            let latest_id = snaps
                .get("items")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(|s| s.get("id"))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    CliError::usage(format!(
                        "no pre-connect snapshot found for client `{target}`; remove the Zevan entry manually"
                    ))
                })?;
            let res = client
                .post(
                    &format!(
                        "/clients/snapshots/{}/restore",
                        encode_path_segment(latest_id)
                    ),
                    None,
                )
                .await?;
            if json_mode {
                return format_json(&res);
            }
            Ok(format!(
                "Disconnected client `{target}` by restoring snapshot `{latest_id}`."
            ))
        }
        other => Err(CliError::usage(format!(
            "unknown client subcommand `{other}`"
        ))),
    }
}

async fn resolve_default_entry_token_name(client: &GatewayClient) -> CliResult<String> {
    let tokens = client.get("/tokens").await?;
    let name = tokens
        .get("entryTokens")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|t| t.get("name"))
        .and_then(Value::as_str)
        .map(String::from)
        .ok_or_else(|| {
            CliError::usage("no entry token exists in Zevan; create one or specify --token <name>")
        })?;
    Ok(name)
}
