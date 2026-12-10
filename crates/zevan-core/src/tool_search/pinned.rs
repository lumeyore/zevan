//! Pinned tool identifier canonicalization, scope resolution, and recommendation constants.

use std::collections::{BTreeSet, HashSet};

use serde::Deserialize;

use crate::{
    config::ConfigSnapshot,
    error::{ZevanError, ZevanResult},
};

/// Maximum total directly exposed tools target for frequency-based pin recommendations.
pub(crate) const MAX_EXPOSED_TOOLS: usize = 24;

/// Maximum number of tools automatically recommended for pinning in a single scope.
pub(crate) const MAX_RECOMMENDED_PINS: usize = 15;

/// Minimum 30-day call count required to pre-select a candidate as recommended.
pub(crate) const MIN_RECOMMENDED_CALLS_30D: u64 = 2;

/// Formats a canonical pinned tool identifier `<upstream>__<original_tool>`.
pub(crate) fn format_pinned_tool_id(upstream: &str, original_tool: &str) -> String {
    format!("{upstream}__{original_tool}")
}

/// Parses a pinned tool identifier in `<upstream>__<original_tool>` format.
pub(crate) fn parse_pinned_tool_id(raw: &str) -> Option<(&str, &str)> {
    let trimmed = raw.trim();
    let (upstream, tool) = trimmed.split_once("__")?;
    if upstream.is_empty()
        || tool.is_empty()
        || upstream.chars().any(char::is_whitespace)
        || tool.trim() != tool
    {
        return None;
    }
    Some((upstream, tool))
}

/// Trims, validates `<upstream>__<tool>` format, deduplicates, and lexicographically sorts pinned tools.
/// Silently drops malformed entries for tolerant config deserialization.
pub(crate) fn canonicalize_pinned_tools(items: &[String]) -> Vec<String> {
    let mut set = BTreeSet::new();
    for item in items {
        if let Some((upstream, tool)) = parse_pinned_tool_id(item) {
            set.insert(format_pinned_tool_id(upstream, tool));
        }
    }
    set.into_iter().collect()
}

/// Strictly validates `<upstream>__<tool>` format, trims, deduplicates, and sorts pinned tools.
pub(crate) fn validate_and_canonicalize_pinned_tools(items: &[String]) -> ZevanResult<Vec<String>> {
    let mut set = BTreeSet::new();
    for item in items {
        let Some((upstream, tool)) = parse_pinned_tool_id(item) else {
            return Err(ZevanError::Validation(format!(
                "invalid pinned tool ID `{}`; expected `<upstream>__<tool>`",
                item.trim()
            )));
        };
        set.insert(format_pinned_tool_id(upstream, tool));
    }
    Ok(set.into_iter().collect())
}

/// Serde deserializer that canonicalizes `pinnedTools` arrays on load.
pub(crate) fn deserialize_pinned_tools<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Vec::<String>::deserialize(deserializer)?;
    Ok(canonicalize_pinned_tools(&raw))
}

/// Removes all pinned tool entries belonging to `upstream` and returns whether any entry was removed.
pub(crate) fn remove_pinned_tools_for_upstream(pinned: &mut Vec<String>, upstream: &str) -> bool {
    let before = pinned.len();
    pinned.retain(|entry| parse_pinned_tool_id(entry).is_some_and(|(u, _)| u != upstream));
    pinned.len() != before
}

/// Returns whether `upstream` participates in global scope (`projectScope.mode == All`).
pub(crate) fn is_upstream_globally_scoped(snap: &ConfigSnapshot, upstream: &str) -> bool {
    snap.global
        .data
        .upstreams
        .get(upstream)
        .is_some_and(|def| def.project_scope.is_all())
}

/// Returns whether `upstream` is bound to `project_id` (`projectScope.contains_project`).
pub(crate) fn is_upstream_in_project(
    snap: &ConfigSnapshot,
    project_id: &str,
    upstream: &str,
) -> bool {
    snap.global
        .data
        .upstreams
        .get(upstream)
        .is_some_and(|def| def.project_scope.contains_project(project_id))
}

/// Filters global `pinnedTools` entries to upstreams currently assigned to global scope.
pub(crate) fn filter_global_pinned_tools(snap: &ConfigSnapshot, items: &[String]) -> Vec<String> {
    items
        .iter()
        .filter(|entry| {
            parse_pinned_tool_id(entry)
                .is_some_and(|(upstream, _)| is_upstream_globally_scoped(snap, upstream))
        })
        .cloned()
        .collect()
}

/// Filters project `pinnedTools` entries to upstreams currently bound to `project_id`.
pub(crate) fn filter_project_pinned_tools(
    snap: &ConfigSnapshot,
    project_id: &str,
    items: &[String],
) -> Vec<String> {
    items
        .iter()
        .filter(|entry| {
            parse_pinned_tool_id(entry)
                .is_some_and(|(upstream, _)| is_upstream_in_project(snap, project_id, upstream))
        })
        .cloned()
        .collect()
}

/// Returns the persisted pinned tool list for `project_id`, filtered to upstreams bound to that scope.
pub(crate) fn effective_scope_pinned_tools(
    snap: &ConfigSnapshot,
    project_id: Option<&str>,
) -> Vec<String> {
    match project_id {
        Some(pid) => snap
            .projects
            .get(pid)
            .map(|p| filter_project_pinned_tools(snap, pid, &p.data.pinned_tools))
            .unwrap_or_default(),
        None => filter_global_pinned_tools(snap, &snap.config.data.pinned_tools),
    }
}

/// Returns whether `<upstream>__<original_name>` is listed in global `AppConfig.pinned_tools`
/// and `upstream` participates in global scope.
pub(crate) fn is_tool_globally_pinned(
    snap: &ConfigSnapshot,
    upstream: &str,
    original_name: &str,
) -> bool {
    if snap.config.data.pinned_tools.is_empty() || !is_upstream_globally_scoped(snap, upstream) {
        return false;
    }
    let id = format_pinned_tool_id(upstream, original_name);
    snap.config.data.pinned_tools.iter().any(|p| p == &id)
}

/// Returns whether `<upstream>__<original_name>` is effectively pinned in `defined_in` (`"global"` or project ID).
pub(crate) fn is_tool_pinned_in_scope(
    snap: &ConfigSnapshot,
    defined_in: &str,
    upstream: &str,
    original_name: &str,
) -> bool {
    if is_tool_globally_pinned(snap, upstream, original_name) {
        return true;
    }
    if defined_in == "global" || !is_upstream_in_project(snap, defined_in, upstream) {
        return false;
    }
    let Some(pdoc) = snap.projects.get(defined_in) else {
        return false;
    };
    if pdoc.data.pinned_tools.is_empty() {
        return false;
    }
    let id = format_pinned_tool_id(upstream, original_name);
    pdoc.data.pinned_tools.iter().any(|p| p == &id)
}

/// Collects the effective pinned tool ID set for `defined_in` (`"global"` or a project ID).
pub(crate) fn build_effective_pinned_set<'a>(
    snap: &'a ConfigSnapshot,
    defined_in: &str,
) -> HashSet<&'a str> {
    let proj_pins = if defined_in == "global" {
        &[][..]
    } else {
        snap.projects
            .get(defined_in)
            .map(|p| p.data.pinned_tools.as_slice())
            .unwrap_or(&[])
    };
    let mut set = HashSet::with_capacity(snap.config.data.pinned_tools.len() + proj_pins.len());
    for entry in &snap.config.data.pinned_tools {
        if parse_pinned_tool_id(entry)
            .is_some_and(|(upstream, _)| is_upstream_globally_scoped(snap, upstream))
        {
            set.insert(entry.as_str());
        }
    }
    for entry in proj_pins {
        if parse_pinned_tool_id(entry)
            .is_some_and(|(upstream, _)| is_upstream_in_project(snap, defined_in, upstream))
        {
            set.insert(entry.as_str());
        }
    }
    set
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalize_and_validate_pinned_tools() {
        let raw = vec![
            " github__create_issue ".into(),
            "fs__read_file".into(),
            "github__create_issue".into(),
            "invalid_no_sep".into(),
            "__missing_up".into(),
            "missing_tool__".into(),
            "bad up__tool".into(),
            "github__nested__tool".into(),
        ];
        assert_eq!(
            canonicalize_pinned_tools(&raw),
            vec![
                "fs__read_file".to_string(),
                "github__create_issue".to_string(),
                "github__nested__tool".to_string(),
            ]
        );
        assert!(validate_and_canonicalize_pinned_tools(&raw).is_err());
        assert_eq!(
            validate_and_canonicalize_pinned_tools(&[
                " z__b ".into(),
                "a__x".into(),
                "z__b".into()
            ])
            .unwrap(),
            vec!["a__x".to_string(), "z__b".to_string()]
        );
    }

    #[test]
    fn remove_pinned_tools_for_upstream_only_drops_matching_service() {
        let mut pins = vec![
            "fs__read".into(),
            "github__create_issue".into(),
            "github__list_prs".into(),
            "github_enterprise__list".into(),
        ];
        assert!(remove_pinned_tools_for_upstream(&mut pins, "github"));
        assert_eq!(
            pins,
            vec![
                "fs__read".to_string(),
                "github_enterprise__list".to_string()
            ]
        );
        assert!(!remove_pinned_tools_for_upstream(&mut pins, "github"));
    }

    #[test]
    fn global_pin_scope_hygiene_excludes_non_global_and_preserves_disabled_global() {
        use indexmap::IndexMap;

        use crate::config::{
            AppConfig, GlobalManifest, ProjectManifest, ProjectScope, UpstreamDef, VersionedDoc,
        };

        let mut global = GlobalManifest::default();
        let mk_up = |scope: ProjectScope, enabled: bool| {
            let mut def = UpstreamDef::test_http("http://127.0.0.1:9999/mcp");
            def.project_scope = scope;
            def.enabled = enabled;
            def
        };
        global
            .upstreams
            .insert("glob_on".into(), mk_up(ProjectScope::all(), true));
        global
            .upstreams
            .insert("glob_off".into(), mk_up(ProjectScope::all(), false));
        global
            .upstreams
            .insert("dbx".into(), mk_up(ProjectScope::selected(["SDS"]), true));
        global
            .upstreams
            .insert("spare".into(), mk_up(ProjectScope::unassigned(), true));

        let mut cfg = AppConfig::generate_default();
        cfg.pinned_tools = vec![
            "dbx__query".into(),
            "glob_off__status".into(),
            "glob_on__search".into(),
            "spare__ping".into(),
        ];

        let mut projects = IndexMap::new();
        let sds = ProjectManifest {
            pinned_tools: vec!["dbx__insert".into()],
            ..Default::default()
        };
        projects.insert(
            "SDS".into(),
            VersionedDoc {
                data: sds,
                revision: "p1".into(),
            },
        );

        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: cfg,
                revision: "c1".into(),
            },
            global: VersionedDoc {
                data: global,
                revision: "g1".into(),
            },
            projects,
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        };

        assert_eq!(
            filter_global_pinned_tools(&snap, &snap.config.data.pinned_tools),
            vec![
                "glob_off__status".to_string(),
                "glob_on__search".to_string()
            ]
        );
        assert_eq!(
            effective_scope_pinned_tools(&snap, None),
            vec![
                "glob_off__status".to_string(),
                "glob_on__search".to_string()
            ]
        );
        assert_eq!(
            effective_scope_pinned_tools(&snap, Some("SDS")),
            vec!["dbx__insert".to_string()]
        );

        assert!(is_tool_globally_pinned(&snap, "glob_on", "search"));
        assert!(is_tool_globally_pinned(&snap, "glob_off", "status"));
        assert!(!is_tool_globally_pinned(&snap, "dbx", "query"));
        assert!(!is_tool_globally_pinned(&snap, "spare", "ping"));

        assert!(!is_tool_pinned_in_scope(&snap, "SDS", "dbx", "query"));
        assert!(is_tool_pinned_in_scope(&snap, "SDS", "dbx", "insert"));
        assert!(!is_tool_pinned_in_scope(&snap, "global", "dbx", "query"));
        assert!(!is_tool_pinned_in_scope(&snap, "global", "spare", "ping"));

        let global_set = build_effective_pinned_set(&snap, "global");
        assert!(global_set.contains("glob_on__search"));
        assert!(global_set.contains("glob_off__status"));
        assert!(!global_set.contains("dbx__query"));
        assert!(!global_set.contains("spare__ping"));

        let sds_set = build_effective_pinned_set(&snap, "SDS");
        assert!(sds_set.contains("dbx__insert"));
        assert!(!sds_set.contains("dbx__query"));
        assert!(!sds_set.contains("spare__ping"));
    }

    #[test]
    fn project_pin_scope_hygiene_keeps_bound_disabled_and_drops_unbound() {
        use indexmap::IndexMap;

        use crate::config::{
            AppConfig, GlobalManifest, ProjectManifest, ProjectScope, UpstreamDef, VersionedDoc,
        };

        let mut global = GlobalManifest::default();
        let mk_up = |scope: ProjectScope, enabled: bool| {
            let mut def = UpstreamDef::test_http("http://127.0.0.1:9999/mcp");
            def.project_scope = scope;
            def.enabled = enabled;
            def
        };
        global
            .upstreams
            .insert("glob".into(), mk_up(ProjectScope::all(), true));
        global.upstreams.insert(
            "dbx_on".into(),
            mk_up(ProjectScope::selected(["SDS"]), true),
        );
        global.upstreams.insert(
            "dbx_off".into(),
            mk_up(ProjectScope::selected(["SDS"]), false),
        );
        global.upstreams.insert(
            "other".into(),
            mk_up(ProjectScope::selected(["OTHER"]), true),
        );
        global
            .upstreams
            .insert("spare".into(), mk_up(ProjectScope::unassigned(), true));

        let mut projects = IndexMap::new();
        projects.insert(
            "SDS".into(),
            VersionedDoc {
                data: ProjectManifest {
                    pinned_tools: vec![
                        "dbx_off__d1".into(),
                        "dbx_on__q1".into(),
                        "ghost__x1".into(),
                        "glob__g1".into(),
                        "other__o1".into(),
                        "spare__s1".into(),
                    ],
                    ..Default::default()
                },
                revision: "p1".into(),
            },
        );

        let snap = ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "c1".into(),
            },
            global: VersionedDoc {
                data: global,
                revision: "g1".into(),
            },
            projects,
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        };

        assert_eq!(
            effective_scope_pinned_tools(&snap, Some("SDS")),
            vec!["dbx_off__d1".to_string(), "dbx_on__q1".to_string()]
        );
        assert!(is_tool_pinned_in_scope(&snap, "SDS", "dbx_on", "q1"));
        assert!(is_tool_pinned_in_scope(&snap, "SDS", "dbx_off", "d1"));
        assert!(!is_tool_pinned_in_scope(&snap, "SDS", "other", "o1"));
        assert!(!is_tool_pinned_in_scope(&snap, "SDS", "glob", "g1"));
        assert!(!is_tool_pinned_in_scope(&snap, "SDS", "spare", "s1"));

        let sds_set = build_effective_pinned_set(&snap, "SDS");
        assert!(sds_set.contains("dbx_on__q1"));
        assert!(sds_set.contains("dbx_off__d1"));
        assert!(!sds_set.contains("other__o1"));
        assert!(!sds_set.contains("glob__g1"));
        assert!(!sds_set.contains("spare__s1"));
        assert!(!sds_set.contains("ghost__x1"));
    }
}
