//! Management-only snapshot of current connections and retained agent calls.

use super::{
    dto::{AgentActivity, ClientActivityResponse, ClientPresence},
    overview::collect_overview_clients,
    run_store_read,
};
use crate::{
    config::AppConfig,
    error::ZevanResult,
    mcp_auth::resolve_client_identity,
    state::{GatewayState, SessionKind},
};
use axum::{Json, extract::State};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

/// Limits untrusted self-reports to short application identifiers.
fn source_name(cfg: &AppConfig, raw: &str) -> Option<String> {
    let name = raw.trim();
    let lowered = name.to_ascii_lowercase();
    if name.is_empty()
        || name.len() > 48
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" ._-".contains(&b))
        || ["zv_", "sk-", "ghp_", "github_pat_", "bearer ", "basic "]
            .iter()
            .any(|prefix| lowered.starts_with(prefix))
        || name.contains(cfg.admin_token.expose())
        || cfg
            .entry_tokens
            .iter()
            .any(|t| name.contains(t.token.expose()))
    {
        return None;
    }
    Some(name.to_owned())
}

/// Restricts unbound labels that can originate from untrusted client information.
fn protect_unbound_label(cfg: &AppConfig, entry: Option<&str>, agent: &mut String) {
    if entry.is_none_or(|name| name.eq_ignore_ascii_case("default"))
        && source_name(cfg, agent).is_none()
    {
        *agent = "default".into();
    }
}

/// Returns live observations separately from agent-wide audit outcomes.
pub(super) async fn get_activity(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<Json<ClientActivityResponse>> {
    let snap = state.current_snapshot();
    let cfg = &snap.config.data;
    let entries: Vec<_> = cfg
        .entry_tokens
        .iter()
        .filter(|t| !t.name.trim().eq_ignore_ascii_case("default"))
        .map(|t| {
            (
                t.name.clone(),
                resolve_client_identity(Some(&t.name), t.agent.as_deref(), None),
            )
        })
        .collect();
    let agents = entries
        .iter()
        .map(|(_, a)| a.to_ascii_lowercase())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let calls =
        run_store_read(&state.store, move |store| store.latest_agent_calls(&agents)).await?;
    let history = entries
        .into_iter()
        .map(|(entry, agent)| {
            let call = calls.get(&agent.to_ascii_lowercase());
            AgentActivity {
                entry,
                agent,
                last_call_at: call.map(|c| c.ts),
                result: call.map(|c| c.status.clone()),
                source: call
                    .and_then(|c| c.source.as_deref())
                    .and_then(|s| source_name(cfg, s)),
            }
        })
        .collect();
    let (sessions, mut streams) = state.confirmed_activity();
    let mut live = Vec::new();
    let mut confirmed = Vec::new();
    let mut paired = HashMap::new();
    for (mut s, kind) in sessions {
        paired.insert(s.id.clone(), live.len());
        live.push(ClientPresence {
            entry: s.token_name.clone(),
            project: s.project.clone(),
            source: source_name(cfg, &s.client_name),
            stateful: kind == SessionKind::Stateful,
            subscription: kind == SessionKind::Subscription,
            stream: s.active_streams > 0,
            last_active_ts: s.last_active_ts,
        });
        protect_unbound_label(cfg, s.token_name.as_deref(), &mut s.agent);
        confirmed.push(s);
    }
    for st in &mut streams {
        protect_unbound_label(cfg, st.token_name.as_deref(), &mut st.agent);
        if let Some(&idx) = st.session_id.as_ref().and_then(|id| paired.get(id))
            && live[idx].entry == st.token_name
        {
            live[idx].stream = true;
            continue;
        }
        live.push(ClientPresence {
            entry: st.token_name.clone(),
            project: st.project.clone(),
            source: None,
            stateful: false,
            subscription: false,
            stream: true,
            last_active_ts: st.last_active_ts,
        });
    }
    live.sort_by(|a, b| {
        (&a.entry, &a.project, &a.source, a.last_active_ts).cmp(&(
            &b.entry,
            &b.project,
            &b.source,
            b.last_active_ts,
        ))
    });
    let (mut clients, _) =
        collect_overview_clients(&snap, &confirmed, &streams, &[], &[], &HashMap::new(), None);
    for client in &mut clients {
        client.token_suffix = None;
    }
    Ok(Json(ClientActivityResponse {
        clients,
        live,
        history,
    }))
}
