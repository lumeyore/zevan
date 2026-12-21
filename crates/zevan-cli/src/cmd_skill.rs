//! `zevan skill` subcommands: list, get, add, install, uninstall, note, tag, update, local scan/adopt, remove.

use serde_json::{Value, json};

use crate::{
    client::{CliError, CliResult, GatewayClient, encode_path_segment},
    cmd_mcp::{format_json, next_flag_val, require_arg},
};

/// Dispatches `zevan skill <subcommand> ...`.
pub(crate) async fn handle_skill(
    client: &GatewayClient,
    args: &[String],
    json_mode: bool,
) -> CliResult<String> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(CliError::usage(
            "missing skill subcommand (expected: list|get|add|install|uninstall|note|tag|update|local|remove)",
        ));
    };

    match sub.as_str() {
        "list" => cmd_list(client, json_mode).await,
        "get" => cmd_get(client, rest, json_mode).await,
        "add" => cmd_add(client, rest, json_mode).await,
        "install" => cmd_install(client, rest, json_mode).await,
        "uninstall" => cmd_uninstall(client, rest, json_mode).await,
        "note" => cmd_note(client, rest, json_mode).await,
        "tag" => cmd_tag(client, rest, json_mode).await,
        "update" => cmd_update(client, rest, json_mode).await,
        "local" => cmd_local(client, rest, json_mode).await,
        "remove" => cmd_remove(client, rest, json_mode).await,
        other => Err(CliError::usage(format!(
            "unknown skill subcommand `{other}`"
        ))),
    }
}

async fn cmd_list(client: &GatewayClient, json_mode: bool) -> CliResult<String> {
    let raw = client.get("/skills").await?;
    if json_mode {
        return format_json(&raw);
    }
    let skills = raw
        .get("skills")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if skills.is_empty() {
        return Ok("No skills in library.".to_string());
    }
    let mut lines = vec!["ID\tNAME\tINSTALLS\tSOURCE".to_string()];
    for s in skills {
        let id = s.get("id").and_then(Value::as_str).unwrap_or("-");
        let name = s.get("displayName").and_then(Value::as_str).unwrap_or(id);
        let installs = s
            .get("installs")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        let source = s.get("sourceType").and_then(Value::as_str).unwrap_or("-");
        lines.push(format!("{id}\t{name}\t{installs}\t{source}"));
    }
    Ok(lines.join("\n"))
}

async fn cmd_get(client: &GatewayClient, args: &[String], json_mode: bool) -> CliResult<String> {
    let id = require_arg(args, "skill id")?;
    let raw = client
        .get(&format!("/skills/{}", encode_path_segment(id)))
        .await?;
    if json_mode {
        return format_json(&raw);
    }
    let summary = raw.get("skill").unwrap_or(&raw);
    let name = summary
        .get("displayName")
        .and_then(Value::as_str)
        .unwrap_or(id);
    let desc = summary
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    let installs = summary
        .get("installs")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    Ok(format!(
        "Skill: {id} ({name})\nInstalls: {installs}\nDescription: {desc}"
    ))
}

async fn cmd_add(client: &GatewayClient, args: &[String], json_mode: bool) -> CliResult<String> {
    let source = require_arg(args, "local path or git url")?;
    let is_git = source.starts_with("http://")
        || source.starts_with("https://")
        || source.starts_with("git@");

    let inspection = if is_git {
        client
            .post("/skills/inspect/git", Some(json!({ "source": source })))
            .await?
    } else {
        client
            .post("/skills/inspect/local", Some(json!({ "path": source })))
            .await?
    };

    let staging_id = inspection
        .get("stagingId")
        .and_then(Value::as_str)
        .ok_or_else(|| CliError::usage("skill inspection did not return a stagingId"))?;
    let candidates = inspection
        .get("candidates")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if candidates.is_empty() {
        return Err(CliError::usage(format!(
            "no valid SKILL.md candidates found in `{source}`"
        )));
    }
    let selections: Vec<Value> = candidates
        .iter()
        .filter_map(|c| {
            let subpath = c.get("subpath").and_then(Value::as_str)?;
            Some(json!({ "subpath": subpath, "extraTags": [] }))
        })
        .collect();

    let committed = client
        .post(
            "/skills/import/commit",
            Some(json!({ "stagingId": staging_id, "selections": selections })),
        )
        .await?;
    if json_mode {
        return format_json(&committed);
    }
    let count = committed
        .get("skills")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    Ok(format!("Imported {count} skill(s) from `{source}`."))
}

async fn cmd_install(
    client: &GatewayClient,
    args: &[String],
    json_mode: bool,
) -> CliResult<String> {
    let id = require_arg(args, "skill id")?;
    let mut target_raw = "shared".to_string();
    let mut mode: Option<String> = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--target" => target_raw = next_flag_val(args, &mut i, "--target")?,
            "--mode" => mode = Some(next_flag_val(args, &mut i, "--mode")?),
            other => {
                return Err(CliError::usage(format!(
                    "unknown flag `{other}` for `skill install`"
                )));
            }
        }
        i += 1;
    }
    let (target_kind, target_id) = parse_skill_target(&target_raw);
    let mut payload = json!({
        "targetKind": target_kind,
        "targetId": target_id
    });
    if let Some(m) = mode
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert("mode".to_string(), Value::String(m));
    }
    let res = client
        .post(
            &format!("/skills/{}/install", encode_path_segment(id)),
            Some(payload),
        )
        .await?;
    if json_mode {
        return format_json(&res);
    }
    Ok(format!("Installed skill `{id}` to `{target_raw}`."))
}

async fn cmd_uninstall(
    client: &GatewayClient,
    args: &[String],
    json_mode: bool,
) -> CliResult<String> {
    let id = require_arg(args, "skill id")?;
    let mut target_raw = "shared".to_string();
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--target" => target_raw = next_flag_val(args, &mut i, "--target")?,
            other => {
                return Err(CliError::usage(format!(
                    "unknown flag `{other}` for `skill uninstall`"
                )));
            }
        }
        i += 1;
    }
    let (target_kind, target_id) = parse_skill_target(&target_raw);
    let res = client
        .post(
            &format!("/skills/{}/uninstall", encode_path_segment(id)),
            Some(json!({ "targetKind": target_kind, "targetId": target_id })),
        )
        .await?;
    if json_mode {
        return format_json(&res);
    }
    Ok(format!("Uninstalled skill `{id}` from `{target_raw}`."))
}

async fn cmd_note(client: &GatewayClient, args: &[String], json_mode: bool) -> CliResult<String> {
    if args.len() < 2 {
        return Err(CliError::usage("usage: zevan skill note <id> <text>"));
    }
    let id = &args[0];
    let note = args[1..].join(" ");
    let res = client
        .put(
            &format!("/skills/{}", encode_path_segment(id)),
            json!({ "variantNote": note }),
        )
        .await?;
    if json_mode {
        return format_json(&res);
    }
    Ok(format!("Updated note for skill `{id}`."))
}

async fn cmd_tag(client: &GatewayClient, args: &[String], json_mode: bool) -> CliResult<String> {
    if args.len() < 2 {
        return Err(CliError::usage("usage: zevan skill tag <id> <tag...>"));
    }
    let id = &args[0];
    let tags: Vec<String> = args[1..]
        .iter()
        .flat_map(|s| s.split(','))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    let res = client
        .put(
            &format!("/skills/{}/tags", encode_path_segment(id)),
            json!({ "tags": tags }),
        )
        .await?;
    if json_mode {
        return format_json(&res);
    }
    Ok(format!("Updated tags for skill `{id}`."))
}

async fn cmd_update(client: &GatewayClient, args: &[String], json_mode: bool) -> CliResult<String> {
    let id = require_arg(args, "skill id")?;
    let res = client
        .post(&format!("/skills/{}/update", encode_path_segment(id)), None)
        .await?;
    if json_mode {
        return format_json(&res);
    }
    Ok(format!("Updated skill `{id}` from upstream Git source."))
}

async fn cmd_local(client: &GatewayClient, args: &[String], json_mode: bool) -> CliResult<String> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(CliError::usage("usage: zevan skill local <scan|adopt>"));
    };
    match sub.as_str() {
        "scan" => {
            let res = client.post("/skills/scan", None).await?;
            if json_mode {
                return format_json(&res);
            }
            let groups = res
                .get("groups")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            Ok(format!("Scanned local skills: {groups} group(s) found."))
        }
        "adopt" => {
            let target = rest.first().map(String::as_str).unwrap_or("all");
            let scan = client.post("/skills/scan", None).await?;
            let groups = scan
                .get("groups")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut actions = Vec::new();
            for group in groups {
                let dir_name = group
                    .get("dirName")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if target != "all" && !dir_name.eq_ignore_ascii_case(target) {
                    continue;
                }
                let occurrences = group
                    .get("variants")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.get("occurrences").and_then(Value::as_array))
                    .flatten();
                let mut first_path: Option<&str> = None;
                let mut chosen_path: Option<&str> = None;
                for occ in occurrences {
                    let Some(path) = occ.get("path").and_then(Value::as_str) else {
                        continue;
                    };
                    if first_path.is_none() {
                        first_path = Some(path);
                    }
                    if occ.get("isManaged").and_then(Value::as_bool) != Some(true) {
                        chosen_path = Some(path);
                        break;
                    }
                }
                if let Some(path) = chosen_path.or(first_path) {
                    actions.push(json!({
                        "strategy": "pick_source",
                        "dirName": dir_name,
                        "chosenPath": path,
                        "syncOthers": false,
                        "replaceOriginalWithLink": false
                    }));
                }
            }
            if actions.is_empty() {
                return Err(CliError::usage(format!(
                    "no unmanaged local skills matched `{target}`"
                )));
            }
            let res = client
                .post("/skills/adopt", Some(json!({ "actions": actions })))
                .await?;
            if json_mode {
                return format_json(&res);
            }
            let count = res
                .get("adopted")
                .and_then(Value::as_array)
                .map_or(actions.len(), Vec::len);
            Ok(format!("Adopted {count} local skill(s)."))
        }
        other => Err(CliError::usage(format!(
            "unknown `skill local` subcommand `{other}` (expected scan|adopt)"
        ))),
    }
}

async fn cmd_remove(client: &GatewayClient, args: &[String], json_mode: bool) -> CliResult<String> {
    let mut id: Option<String> = None;
    let mut confirmed = false;
    for arg in args {
        match arg.as_str() {
            "--yes" | "-y" | "--force" => confirmed = true,
            other if other.starts_with('-') => {
                return Err(CliError::usage(format!(
                    "unknown flag `{other}` for `skill remove`"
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
    let id = id.ok_or_else(|| CliError::usage("`skill remove` requires a skill <id>"))?;
    let detail = client
        .get(&format!("/skills/{}", encode_path_segment(&id)))
        .await?;

    if !confirmed {
        let installs: Vec<&str> = detail
            .get("skill")
            .unwrap_or(&detail)
            .get("installs")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|i| i.get("targetName").and_then(Value::as_str))
            .collect();
        return Err(CliError::conflict(
            format!(
                "refusing to remove skill `{id}` without --yes (impact: {} active install(s): [{}])",
                installs.len(),
                installs.join(", ")
            ),
            Some(json!({
                "requiresConfirmation": true,
                "skillId": id,
                "installsCount": installs.len(),
                "targets": installs
            })),
        ));
    }

    let res = client
        .delete(&format!("/skills/{}", encode_path_segment(&id)))
        .await?;
    if json_mode {
        return format_json(&res);
    }
    Ok(format!("Removed skill `{id}`."))
}

fn parse_skill_target(raw: &str) -> (&'static str, String) {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("shared") || trimmed.eq_ignore_ascii_case("universal") {
        ("shared", "shared".to_string())
    } else if let Some(pid) = trimmed.strip_prefix("project:") {
        ("project", pid.trim().to_string())
    } else {
        ("client", trimmed.to_string())
    }
}
