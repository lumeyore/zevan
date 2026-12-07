//! MCP 工具目标解析与最新配置快照实时安全校验

use indexmap::IndexMap;

use crate::{
    config::{ConfigSnapshot, UpstreamDef},
    naming::{
        SessionView, ToolTarget, build_auto_session_view, format_exposed_tool_name,
        is_project_tool_disabled, is_tool_allowed, is_visible_to_agent,
    },
    store::ZevanStore,
};

/// 按完整名、后缀别名与未改名原名分级查找路由目标
fn resolve_tool_in_mapping(
    mapping: &IndexMap<String, ToolTarget>,
    raw_tool: &str,
) -> Result<Option<ToolTarget>, String> {
    if let Some(exact) = mapping.get(raw_tool) {
        return Ok(Some(exact.clone()));
    }

    let suffix_matches: Vec<(&String, &ToolTarget)> = mapping
        .iter()
        .filter(|(exposed, t)| {
            t.effective_suffix == raw_tool
                || t.alias_suffix.as_deref() == Some(raw_tool)
                || exposed
                    .split_once("__")
                    .is_some_and(|(_, suffix)| suffix == raw_tool)
        })
        .collect();
    let resolved_matches = if !suffix_matches.is_empty() {
        suffix_matches
    } else {
        mapping
            .iter()
            .filter(|(_, t)| t.alias_suffix.is_none() && t.original_name == raw_tool)
            .collect()
    };

    if resolved_matches.len() > 1 {
        let candidates: Vec<&str> = resolved_matches
            .iter()
            .map(|(name, _)| name.as_str())
            .collect();
        return Err(format!(
            "工具名 `{raw_tool}` 存在歧义，请使用完整对外工具名：{}",
            candidates.join(", ")
        ));
    }

    Ok(resolved_matches.into_iter().next().map(|(_, t)| t.clone()))
}

/// 解析 `zevan__call_tool` 目标，会话冻结或延迟刷新时回退最新配置视图
pub(crate) fn resolve_auto_call_target(
    snap: &ConfigSnapshot,
    store: &ZevanStore,
    view: &SessionView,
    project_opt: Option<&str>,
    visibility_agent: &str,
    raw_tool: &str,
) -> Result<Option<ToolTarget>, String> {
    if let Some(found) = resolve_tool_in_mapping(&view.mapping, raw_tool)? {
        return Ok(Some(found));
    }
    let fresh = build_auto_session_view(snap, store, project_opt, visibility_agent);
    resolve_tool_in_mapping(&fresh.mapping, raw_tool)
}

/// 按最新配置快照复检工具所属服务启停、客户端可见性与工具禁用状态
pub(crate) fn validate_tool_target_in_snapshot<'a>(
    snap: &'a ConfigSnapshot,
    target: &ToolTarget,
    visibility_agent: &str,
) -> Result<&'a UpstreamDef, String> {
    let Some((def, _)) = snap.find_upstream(&target.defined_in, &target.upstream) else {
        return Err(format!("上游服务 `{}` 已删除，无法调用", target.upstream));
    };
    if !def.enabled {
        return Err(format!("上游服务 `{}` 已停用，无法调用", target.upstream));
    }
    if !is_visible_to_agent(&def.agents, visibility_agent) {
        return Err(format!("当前客户端无权访问上游服务 `{}`", target.upstream));
    }
    if !is_tool_allowed(&def.tools, &target.original_name) {
        return Err(format!(
            "工具 `{}` 已在服务 `{}` 中禁用",
            target.original_name, target.upstream
        ));
    }
    if target.defined_in != "global" {
        let pid = target.defined_in.as_str();
        let budget = snap.config.data.tool_name_budget;
        let orig_exposed =
            format_exposed_tool_name(&target.upstream, &target.original_name, budget);
        let eff_exposed =
            format_exposed_tool_name(&target.upstream, &target.effective_suffix, budget);
        if snap.projects.get(pid).is_some_and(|pdoc| {
            is_project_tool_disabled(
                &pdoc.data.disabled_tools,
                &target.upstream,
                &target.original_name,
                &orig_exposed,
            ) || is_project_tool_disabled(
                &pdoc.data.disabled_tools,
                &target.upstream,
                &target.original_name,
                &eff_exposed,
            )
        }) {
            return Err(format!(
                "工具 `{}` 已在项目 `{pid}` 中禁用",
                target.original_name
            ));
        }
    }
    Ok(def)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AppConfig, GlobalManifest, ProjectManifest, VersionedDoc};

    #[test]
    fn validate_tool_target_only_applies_project_disabled_tools_to_project_upstreams() {
        let mut global_ups = IndexMap::new();
        global_ups.insert("g-svc".into(), UpstreamDef::default());
        let mut proj_ups = IndexMap::new();
        proj_ups.insert("p-svc".into(), UpstreamDef::default());
        let mut projects = IndexMap::new();
        projects.insert(
            "alpha".into(),
            VersionedDoc {
                data: ProjectManifest {
                    name: "Alpha".into(),
                    root: "D:/Projects/alpha".into(),
                    disabled_tools: vec!["g-svc::ping".into(), "p-svc::secret".into()],
                    upstreams: proj_ups,
                    ..Default::default()
                },
                revision: "r1".into(),
            },
        );
        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "rc".into(),
            },
            global: VersionedDoc {
                data: GlobalManifest {
                    upstreams: global_ups,
                    ..Default::default()
                },
                revision: "rg".into(),
            },
            projects,
            reload_errors: vec![],
            derived_cache: Default::default(),
        };
        let global_target = ToolTarget {
            defined_in: "global".into(),
            upstream: "g-svc".into(),
            original_name: "ping".into(),
            effective_suffix: "ping".into(),
            alias_suffix: None,
        };
        assert!(validate_tool_target_in_snapshot(&snap, &global_target, "claude-code").is_ok());

        let project_target = ToolTarget {
            defined_in: "alpha".into(),
            upstream: "p-svc".into(),
            original_name: "secret".into(),
            effective_suffix: "secret".into(),
            alias_suffix: None,
        };
        let err =
            validate_tool_target_in_snapshot(&snap, &project_target, "claude-code").unwrap_err();
        assert!(err.contains("已在项目 `alpha` 中禁用"), "got: {err}");
    }
}
