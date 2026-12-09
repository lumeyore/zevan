import type {
  OverviewResponse,
  ProjectScope,
  TransportKind,
  UpstreamHealth,
  UpstreamStatus,
} from '@/lib/api';
import { resolveUpstreamProjectScope } from '@/lib/project-scope';
import { isTrueOfflineRemoteUpstream, isTrueOfflineUpstream } from '@/lib/upstream-health';

/** Normalize the set of active project IDs */
export function buildActiveProjectIdSet(activeProjectIds?: readonly string[] | null): Set<string> {
  const set = new Set<string>();
  for (const id of activeProjectIds ?? []) {
    const normalized = id.trim().toLowerCase();
    if (normalized) {
      set.add(normalized);
    }
  }
  return set;
}

/** Check whether a scope falls within active alert coverage */
export function isInActiveAlertScope(
  scope: string,
  activeProjectIds: ReadonlySet<string>,
): boolean {
  const normalized = scope.trim().toLowerCase();
  return normalized === 'global' || activeProjectIds.has(normalized);
}

/** Check whether a ProjectScope falls within active alert coverage, excluding unassigned services */
export function isProjectScopeInActiveAlertScope(
  projectScope: ProjectScope,
  activeProjectIds: ReadonlySet<string>,
  instanceScope?: string,
): boolean {
  if (projectScope.mode === 'unassigned') return false;
  if (projectScope.mode === 'all') return true;
  const normalizedScope = instanceScope?.trim().toLowerCase();
  if (normalizedScope && normalizedScope !== 'global') {
    return (
      activeProjectIds.has(normalizedScope) &&
      projectScope.projects.some((pid) => pid.trim().toLowerCase() === normalizedScope)
    );
  }
  return projectScope.projects.some((pid) => activeProjectIds.has(pid.trim().toLowerCase()));
}

function buildUpstreamScopeMap(
  upstreams?: ReadonlyArray<{ name: string; projectScope?: ProjectScope | null }> | null,
): Map<string, ProjectScope> {
  const map = new Map<string, ProjectScope>();
  for (const item of upstreams ?? []) {
    if (item.projectScope) {
      map.set(item.name, item.projectScope);
    }
  }
  return map;
}

/** Filter pending overview items to active scopes */
export function filterActiveOverviewPending(
  pending?: OverviewResponse['pending'] | null,
  activeProjectIds?: readonly string[] | null,
  upstreams?: ReadonlyArray<{ name: string; projectScope?: ProjectScope | null }> | null,
) {
  const activeSet = buildActiveProjectIdSet(activeProjectIds);
  const scopeByName = buildUpstreamScopeMap(upstreams);
  const isEntryActive = (entry: { scope: string; name: string }): boolean => {
    const ps = scopeByName.get(entry.name);
    if (ps) {
      return isProjectScopeInActiveAlertScope(ps, activeSet, entry.scope);
    }
    return isInActiveAlertScope(entry.scope, activeSet);
  };
  return {
    unprobedUpstreams: (pending?.unprobedUpstreams ?? []).filter(isEntryActive),
    failedInstances: (pending?.failedInstances ?? []).filter(isEntryActive),
    unregisteredProjects: pending?.unregisteredProjects ?? [],
    reloadErrors: pending?.reloadErrors ?? [],
    compatibilityNotices: pending?.compatibilityNotices ?? [],
  };
}

/** Count genuine fault alerts in active scopes, excluding on-demand pending services */
export function countActiveOverviewPending(
  pending?: OverviewResponse['pending'] | null,
  activeProjectIds?: readonly string[] | null,
  upstreams?: ReadonlyArray<{ name: string; projectScope?: ProjectScope | null }> | null,
): number {
  if (!pending) return 0;
  const filtered = filterActiveOverviewPending(pending, activeProjectIds, upstreams);
  return (
    filtered.failedInstances.length +
    filtered.unregisteredProjects.length +
    filtered.reloadErrors.length +
    filtered.compatibilityNotices.length
  );
}

/** Count genuinely offline non-unassigned services for the sidebar alert indicator */
export function countActiveOfflineUpstreams(
  items: ReadonlyArray<{
    projectScope?: ProjectScope | null;
    enabled?: boolean;
    managed?: boolean;
    status?: UpstreamStatus | string | null;
    health?: UpstreamHealth | string | null;
  }>,
): number {
  return items.filter(
    (item) =>
      resolveUpstreamProjectScope(item).mode !== 'unassigned' && isTrueOfflineUpstream(item),
  ).length;
}

/** Count genuinely offline remote services in active scopes */
export function countActiveOfflineRemoteUpstreams(
  items: ReadonlyArray<{
    scope: string;
    projectScope?: ProjectScope | null;
    enabled?: boolean;
    managed?: boolean;
    transport: TransportKind;
    status: UpstreamStatus;
    health?: UpstreamHealth | null;
  }>,
  activeProjectIds?: readonly string[] | null,
): number {
  const activeSet = buildActiveProjectIdSet(activeProjectIds);
  return items.filter((item) => {
    const inActiveScope = item.projectScope
      ? isProjectScopeInActiveAlertScope(item.projectScope, activeSet, item.scope)
      : isInActiveAlertScope(item.scope, activeSet);
    return inActiveScope && isTrueOfflineRemoteUpstream(item);
  }).length;
}
