//! `zevan mcp` subcommands: list, get (masked), add, lifecycle, scope, clients, tools, discover, remove.

use std::{fs, io::Read};

use serde_json::{Map, Value, json};

use crate::client::{
    CliError, CliResult, GatewayClient, encode_path_segment, sanitize_mcp_detail,
    sanitize_mcp_discover, sanitize_mcp_list,
};

/// Dispatches `zevan mcp <subcommand> ...`.
pub(crate) async fn handle_mcp(
    client: &GatewayClient,
    args: &[String],
    json_mode: bool,
) -> CliResult<String> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(CliError::usage(
            "missing mcp subcommand (expected: list|get|add|enable|disable|sleep|wake|reconnect|scope|clients|tools|discover|remove)",
        ));
    };

    match sub.as_str() {
        "list" => cmd_list(client, json_mode).await,
        "get" => cmd_get(client, rest, json_mode).await,
        "add" => cmd_add(client, rest, json_mode).await,
        "enable" => cmd_toggle_enabled(client, rest, true, json_mode).await,
        "disable" => cmd_toggle_enabled(client, rest, false, json_mode).await,
        "sleep" => cmd_lifecycle(client, rest, "sleep", json_mode).await,
        "wake" => cmd_lifecycle(client, rest, "start", json_mode).await,
        "reconnect" => cmd_lifecycle(client, rest, "restart", json_mode).await,
        "scope" => cmd_scope(client, rest, json_mode).await,
        "clients" => cmd_clients(client, rest, json_mode).await,
        "tools" => cmd_tools(client, rest, json_mode).await,
        "discover" => cmd_discover(client, rest, json_mode).await,
        "remove" => cmd_remove(client, rest, json_mode).await,
        other => Err(CliError::usage(format!("unknown mcp subcommand `{other}`"))),
    }
}

async fn cmd_list(client: &GatewayClient, json_mode: bool) -> CliResult<String> {
    let raw = client.get("/upstreams").await?;
    let masked = sanitize_mcp_list(&raw);
    if json_mode {
        return format_json(&masked);
    }
    let items = masked
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if items.is_empty() {
        return Ok("No MCP servers configured.".to_string());
    }
    let mut lines = Vec::with_capacity(items.len() + 1);
    lines.push("NAME\tTRANSPORT\tSTATUS\tENABLED\tTOOLS\tSCOPE".to_string());
    for item in items {
        let name = item.get("name").and_then(Value::as_str).unwrap_or("-");
        let transport = item.get("transport").and_then(Value::as_str).unwrap_or("-");
        let status = item.get("status").and_then(Value::as_str).unwrap_or("-");
        let enabled = item
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let tools = item
            .get("exposedTools")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let scope = format_project_scope(item.get("projectScope"));
        lines.push(format!(
            "{name}\t{transport}\t{status}\t{enabled}\t{tools}\t{scope}"
        ));
    }
    Ok(lines.join("\n"))
}

async fn cmd_get(client: &GatewayClient, args: &[String], json_mode: bool) -> CliResult<String> {
    let id = require_arg(args, "server id")?;
    let raw = client
        .get(&format!("/upstreams/global/{}", encode_path_segment(id)))
        .await?;
    let safe = sanitize_mcp_detail(&raw);
    if json_mode {
        return format_json(&safe);
    }
    let name = safe.get("name").and_then(Value::as_str).unwrap_or(id);
    let status = safe.get("status").and_then(Value::as_str).unwrap_or("-");
    let health = safe.get("health").and_then(Value::as_str).unwrap_or("-");
    let scope = format_project_scope(safe.get("projectScope"));
    let tools_len = safe
        .get("tools")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let def_pretty = serde_json::to_string_pretty(safe.get("definition").unwrap_or(&Value::Null))
        .unwrap_or_default();
    let mut out = format!(
        "Server: {name}\nStatus: {status} ({health})\nScope: {scope}\nTools: {tools_len}\n"
    );
    if let Some(err) = safe.get("lastError").and_then(Value::as_str) {
        out.push_str(&format!("Last Error: {err}\n"));
    }
    out.push_str(&format!("Definition (secrets masked):\n{def_pretty}"));
    Ok(out)
}

async fn cmd_add(client: &GatewayClient, args: &[String], json_mode: bool) -> CliResult<String> {
    let mut id: Option<String> = None;
    let mut cmd: Option<String> = None;
    let mut cmd_args: Vec<String> = Vec::new();
    let mut env_map = Map::new();
    let mut url_val: Option<String> = None;
    let mut transport_override: Option<String> = None;
    let mut headers_map = Map::new();
    let mut from_json: Option<String> = None;
    let mut scope_raw: Option<String> = None;
    let mut run_test = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--cmd" => {
                cmd = Some(next_flag_val(args, &mut i, "--cmd")?);
            }
            "--arg" => {
                cmd_args.push(next_flag_val(args, &mut i, "--arg")?);
            }
            "--env" => {
                let pair = next_flag_val(args, &mut i, "--env")?;
                let (k, v) = parse_kv(&pair, "--env")?;
                env_map.insert(k, Value::String(v));
            }
            "--url" => {
                url_val = Some(next_flag_val(args, &mut i, "--url")?);
            }
            "--transport" => {
                transport_override = Some(next_flag_val(args, &mut i, "--transport")?);
            }
            "--header" => {
                let pair = next_flag_val(args, &mut i, "--header")?;
                let (k, v) = parse_kv(&pair, "--header")?;
                headers_map.insert(k, Value::String(v));
            }
            "--from-json" => {
                from_json = Some(next_flag_val(args, &mut i, "--from-json")?);
            }
            "--scope" => {
                scope_raw = Some(next_flag_val(args, &mut i, "--scope")?);
            }
            "--test" => {
                run_test = true;
            }
            other if other.starts_with('-') => {
                return Err(CliError::usage(format!(
                    "unknown flag `{other}` for `mcp add`"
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

    let mut def = if let Some(ref src) = from_json {
        let raw_text = if src == "-" {
            let mut buf = String::new();
            std::io::stdin()
                .read_to_string(&mut buf)
                .map_err(|e| CliError::usage(format!("failed to read stdin JSON: {e}")))?;
            buf
        } else {
            fs::read_to_string(src)
                .map_err(|e| CliError::usage(format!("failed to read `{src}`: {e}")))?
        };
        let parsed: Value = serde_json::from_str(&raw_text)
            .map_err(|e| CliError::usage(format!("invalid JSON in `{src}`: {e}")))?;
        if let Some(nested) = parsed.get("definition") {
            if id.is_none() {
                id = parsed.get("name").and_then(Value::as_str).map(String::from);
            }
            nested.clone()
        } else {
            parsed
        }
    } else if let Some(command) = cmd {
        json!({
            "transport": "stdio",
            "command": command,
            "args": cmd_args,
            "env": Value::Object(env_map),
            "enabled": true
        })
    } else if let Some(url) = url_val {
        let tr = transport_override.unwrap_or_else(|| "http".to_string());
        json!({
            "transport": tr,
            "url": url,
            "headers": Value::Object(headers_map),
            "enabled": true
        })
    } else {
        return Err(CliError::usage(
            "`mcp add` requires --cmd, --url, or --from-json",
        ));
    };

    let name = id.ok_or_else(|| CliError::usage("`mcp add` requires a server <id>"))?;
    if let Some(ref raw_scope) = scope_raw {
        let parsed_scope = parse_scope_spec(raw_scope)?;
        if let Some(obj) = def.as_object_mut() {
            obj.insert("projectScope".to_string(), parsed_scope);
        }
    }

    let test_res = if run_test {
        let tested = client
            .post(
                "/upstreams/test",
                Some(json!({ "scope": "global", "name": name, "definition": def })),
            )
            .await?;
        let ok = tested.get("ok").and_then(Value::as_bool).unwrap_or(false);
        if !ok {
            let err = tested
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("connection test failed");
            return Err(CliError::usage(format!(
                "pre-add connection test failed for `{name}`: {err}"
            )));
        }
        Some(tested)
    } else {
        None
    };

    let created = client
        .post(
            "/upstreams",
            Some(json!({ "scope": "global", "name": name, "definition": def })),
        )
        .await?;

    if json_mode {
        let out = if let Some(t) = test_res {
            json!({ "created": created, "test": t })
        } else {
            created
        };
        return format_json(&out);
    }
    Ok(format!("Added MCP server `{name}`."))
}

async fn cmd_toggle_enabled(
    client: &GatewayClient,
    args: &[String],
    enable: bool,
    json_mode: bool,
) -> CliResult<String> {
    let id = require_arg(args, "server id")?;
    let action = if enable { "enable" } else { "disable" };
    let res = client
        .post(
            "/upstreams/batch",
            Some(json!({ "ids": [id], "action": action })),
        )
        .await?;
    if json_mode {
        return format_json(&res);
    }
    let verb = if enable { "Enabled" } else { "Disabled" };
    Ok(format!("{verb} MCP server `{id}`."))
}

async fn cmd_lifecycle(
    client: &GatewayClient,
    args: &[String],
    endpoint: &str,
    json_mode: bool,
) -> CliResult<String> {
    let id = require_arg(args, "server id")?;
    let res = client
        .post(
            &format!("/upstreams/global/{}/{endpoint}", encode_path_segment(id)),
            None,
        )
        .await?;
    if json_mode {
        return format_json(&res);
    }
    let status = res.get("status").and_then(Value::as_str).unwrap_or("ok");
    Ok(format!("Server `{id}` -> {status}"))
}

async fn cmd_scope(client: &GatewayClient, args: &[String], json_mode: bool) -> CliResult<String> {
    if args.len() < 2 {
        return Err(CliError::usage(
            "usage: zevan mcp scope <id> <global|project:<pid>|projects:<p1,p2>|unassigned>",
        ));
    }
    let id = &args[0];
    let scope = parse_scope_spec(&args[1])?;
    let res = client
        .post(
            "/upstreams/batch",
            Some(json!({ "ids": [id], "action": "setScope", "projectScope": scope })),
        )
        .await?;
    if json_mode {
        return format_json(&res);
    }
    Ok(format!("Updated scope for `{id}` to `{}`.", args[1]))
}

async fn cmd_clients(
    client: &GatewayClient,
    args: &[String],
    json_mode: bool,
) -> CliResult<String> {
    let id = require_arg(args, "server id")?;
    let detail = client
        .get(&format!("/upstreams/global/{}", encode_path_segment(id)))
        .await?;
    if args.len() == 1 {
        let agents = detail
            .get("whereUsed")
            .and_then(|w| w.get("visibleAgents"))
            .cloned()
            .unwrap_or(Value::Array(Vec::new()));
        if json_mode {
            return format_json(&json!({ "serverId": id, "visibleAgents": agents }));
        }
        let list: Vec<&str> = agents
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        return Ok(format!("Visible clients for `{id}`: {}", list.join(", ")));
    }

    let mut only: Vec<String> = Vec::new();
    let mut exclude: Vec<String> = Vec::new();
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--only" => {
                let raw = next_flag_val(args, &mut i, "--only")?;
                only = split_csv(&raw);
            }
            "--exclude" => {
                let raw = next_flag_val(args, &mut i, "--exclude")?;
                exclude = split_csv(&raw);
            }
            "--all" => {
                only.clear();
                exclude.clear();
            }
            other => {
                return Err(CliError::usage(format!(
                    "unknown flag `{other}` for `mcp clients`"
                )));
            }
        }
        i += 1;
    }

    let revision = detail
        .get("revision")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let mut def = detail
        .get("definition")
        .cloned()
        .ok_or_else(|| CliError::usage("gateway response missing definition"))?;
    if let Some(obj) = def.as_object_mut() {
        obj.insert(
            "agents".to_string(),
            json!({ "only": only, "exclude": exclude }),
        );
    }
    let res = client
        .put(
            &format!("/upstreams/global/{}", encode_path_segment(id)),
            json!({ "revision": revision, "definition": def }),
        )
        .await?;
    if json_mode {
        return format_json(&res);
    }
    Ok(format!("Updated client visibility for `{id}`."))
}

async fn cmd_tools(client: &GatewayClient, args: &[String], json_mode: bool) -> CliResult<String> {
    let id = require_arg(args, "server id")?;
    let detail = client
        .get(&format!("/upstreams/global/{}", encode_path_segment(id)))
        .await?;
    let tools = detail
        .get("tools")
        .cloned()
        .unwrap_or(Value::Array(Vec::new()));
    if json_mode {
        return format_json(&json!({ "serverId": id, "tools": tools }));
    }
    let arr = tools.as_array().cloned().unwrap_or_default();
    if arr.is_empty() {
        return Ok(format!("No cached tools for `{id}`."));
    }
    let mut lines = vec!["TOOL\tALLOWED\tTOKENS\tCALLS_7D".to_string()];
    for t in arr {
        let name = t.get("originalName").and_then(Value::as_str).unwrap_or("-");
        let allowed = t.get("allowed").and_then(Value::as_bool).unwrap_or(true);
        let tokens = t
            .get("estimatedTokens")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let calls = t.get("calls7d").and_then(Value::as_u64).unwrap_or(0);
        lines.push(format!("{name}\t{allowed}\t{tokens}\t{calls}"));
    }
    Ok(lines.join("\n"))
}

async fn cmd_discover(
    client: &GatewayClient,
    args: &[String],
    json_mode: bool,
) -> CliResult<String> {
    let mut project_roots = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--project-root" => {
                project_roots.push(next_flag_val(args, &mut i, "--project-root")?);
            }
            other => {
                return Err(CliError::usage(format!(
                    "unknown flag `{other}` for `mcp discover`"
                )));
            }
        }
        i += 1;
    }
    let res = client
        .post(
            "/import/scan",
            Some(json!({ "includeUserFiles": true, "projectRoots": project_roots })),
        )
        .await?;
    let safe = sanitize_mcp_discover(&res);
    if json_mode {
        return format_json(&safe);
    }
    let count = safe
        .get("candidates")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    Ok(format!("Discovered {count} local MCP server candidate(s)."))
}

async fn cmd_remove(client: &GatewayClient, args: &[String], json_mode: bool) -> CliResult<String> {
    let mut id: Option<String> = None;
    let mut confirmed = false;
    for arg in args {
        match arg.as_str() {
            "--yes" | "-y" | "--force" => confirmed = true,
            other if other.starts_with('-') => {
                return Err(CliError::usage(format!(
                    "unknown flag `{other}` for `mcp remove`"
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
    let id = id.ok_or_else(|| CliError::usage("`mcp remove` requires a server <id>"))?;
    let detail = client
        .get(&format!("/upstreams/global/{}", encode_path_segment(&id)))
        .await?;

    if !confirmed {
        let tools_count = detail
            .get("tools")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        let running = detail
            .get("instances")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        let scope = format_project_scope(detail.get("projectScope"));
        return Err(CliError::conflict(
            format!(
                "refusing to remove MCP server `{id}` without --yes (impact: scope={scope}, tools={tools_count}, runningInstances={running})"
            ),
            Some(json!({
                "requiresConfirmation": true,
                "serverId": id,
                "scope": scope,
                "toolsCount": tools_count,
                "runningInstances": running
            })),
        ));
    }

    let rev = detail
        .get("revision")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let res = client
        .delete(&format!(
            "/upstreams/global/{}?revision={}",
            encode_path_segment(&id),
            encode_path_segment(rev)
        ))
        .await?;
    if json_mode {
        return format_json(&res);
    }
    Ok(format!("Removed MCP server `{id}`."))
}

pub(crate) fn parse_scope_spec(raw: &str) -> CliResult<Value> {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("global") || trimmed.eq_ignore_ascii_case("all") {
        return Ok(json!({ "mode": "all", "projects": [] }));
    }
    if trimmed.eq_ignore_ascii_case("unassigned") {
        return Ok(json!({ "mode": "unassigned", "projects": [] }));
    }
    if let Some(pid) = trimmed.strip_prefix("project:") {
        let clean = pid.trim();
        if clean.is_empty() {
            return Err(CliError::usage(
                "project:<id> requires a non-empty project ID",
            ));
        }
        return Ok(json!({ "mode": "selected", "projects": [clean] }));
    }
    if let Some(pids) = trimmed.strip_prefix("projects:") {
        let list = split_csv(pids);
        if list.is_empty() {
            return Err(CliError::usage(
                "projects:<id1,id2> requires at least one project ID",
            ));
        }
        return Ok(json!({ "mode": "selected", "projects": list }));
    }
    Err(CliError::usage(format!(
        "invalid scope `{raw}`; expected global, unassigned, project:<id>, or projects:<a,b>"
    )))
}

fn format_project_scope(val: Option<&Value>) -> String {
    let Some(obj) = val.and_then(Value::as_object) else {
        return "global".to_string();
    };
    let mode = obj.get("mode").and_then(Value::as_str).unwrap_or("all");
    match mode {
        "all" => "global".to_string(),
        "unassigned" => "unassigned".to_string(),
        "selected" => {
            let projects: Vec<&str> = obj
                .get("projects")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            format!("projects:{}", projects.join(","))
        }
        other => other.to_string(),
    }
}

pub(crate) fn require_arg<'a>(args: &'a [String], label: &str) -> CliResult<&'a str> {
    args.first()
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| CliError::usage(format!("missing required argument <{label}>")))
}

pub(crate) fn next_flag_val(args: &[String], idx: &mut usize, flag: &str) -> CliResult<String> {
    *idx += 1;
    args.get(*idx)
        .cloned()
        .ok_or_else(|| CliError::usage(format!("flag `{flag}` requires a value")))
}

fn parse_kv(raw: &str, flag: &str) -> CliResult<(String, String)> {
    let Some((k, v)) = raw.split_once('=') else {
        return Err(CliError::usage(format!(
            "flag `{flag}` expects KEY=VALUE, got `{raw}`"
        )));
    };
    let key = k.trim();
    if key.is_empty() {
        return Err(CliError::usage(format!("flag `{flag}` has empty key")));
    }
    Ok((key.to_string(), v.to_string()))
}

fn split_csv(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

pub(crate) fn format_json(val: &Value) -> CliResult<String> {
    serde_json::to_string_pretty(val)
        .map_err(|e| CliError::usage(format!("failed to serialize JSON output: {e}")))
}
