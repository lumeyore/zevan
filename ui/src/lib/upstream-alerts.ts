import type { OverviewResponse, TransportKind, UpstreamHealth, UpstreamStatus } from '@/lib/api';
import { isTrueOfflineRemoteUpstream } from '@/lib/upstream-health';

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

/** Filter pending overview items to active scopes */
export function filterActiveOverviewPending(
  pending?: OverviewResponse['pending'] | null,
  activeProjectIds?: readonly string[] | null,
) {
  const activeSet = buildActiveProjectIdSet(activeProjectIds);
  return {
    unprobedUpstreams: (pending?.unprobedUpstreams ?? []).filter((u) =>
      isInActiveAlertScope(u.scope, activeSet),
    ),
    failedInstances: (pending?.failedInstances ?? []).filter((f) =>
      isInActiveAlertScope(f.scope, activeSet),
    ),
    unregisteredProjects: pending?.unregisteredProjects ?? [],
    reloadErrors: pending?.reloadErrors ?? [],
    compatibilityNotices: pending?.compatibilityNotices ?? [],
  };
}

/** Count genuine fault alerts in active scopes, excluding on-demand pending services */
export function countActiveOverviewPending(
  pending?: OverviewResponse['pending'] | null,
  activeProjectIds?: readonly string[] | null,
): number {
  if (!pending) return 0;
  const filtered = filterActiveOverviewPending(pending, activeProjectIds);
  return (
    filtered.failedInstances.length +
    filtered.unregisteredProjects.length +
    filtered.reloadErrors.length +
    filtered.compatibilityNotices.length
  );
}

/** Count genuinely offline remote services in active scopes */
export function countActiveOfflineRemoteUpstreams(
  items: ReadonlyArray<{
    scope: string;
    enabled?: boolean;
    managed?: boolean;
    transport: TransportKind;
    status: UpstreamStatus;
    health?: UpstreamHealth | null;
  }>,
  activeProjectIds?: readonly string[] | null,
): number {
  const activeSet = buildActiveProjectIdSet(activeProjectIds);
  return items.filter(
    (item) => isInActiveAlertScope(item.scope, activeSet) && isTrueOfflineRemoteUpstream(item),
  ).length;
}
