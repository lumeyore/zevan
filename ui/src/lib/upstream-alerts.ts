import type { OverviewResponse, TransportKind, UpstreamHealth, UpstreamStatus } from '@/lib/api';
import { isTrueOfflineRemoteUpstream } from '@/lib/upstream-health';

/** 归一化活跃项目 ID 集合 */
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

/** 判断作用域是否在告警范围 */
export function isInActiveAlertScope(
  scope: string,
  activeProjectIds: ReadonlySet<string>,
): boolean {
  const normalized = scope.trim().toLowerCase();
  return normalized === 'global' || activeProjectIds.has(normalized);
}

/** 过滤总览待处理项至活跃作用域 */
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

/** 统计活跃作用域内的真实异常告警数（不含待连接按需服务） */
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

/** 统计活跃作用域内真实离线远程服务数 */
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
