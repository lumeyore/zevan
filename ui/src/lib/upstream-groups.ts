import type { ProjectScope, ResolvedLanguage, UpstreamSummary } from '@/lib/api';
import { formatUpstreamEndpoint } from '@/lib/format';
import { translateForLocale } from '@/lib/locale-store';
import { resolveProjectColorHex } from '@/lib/palette';
import { countProjectBoundServices, resolveUpstreamProjectScope } from '@/lib/project-scope';
import {
  isTrueOfflineRemoteUpstream,
  isTrueOfflineUpstream,
  type UpstreamHealthLike,
} from '@/lib/upstream-health';

export { countProjectBoundServices, resolveUpstreamProjectScope };

export type UpstreamSidebarTab = 'all' | 'global' | 'project';

export const UNBOUND_FILTER_CHIP = '__unassigned__';

export interface UpstreamScopeGroupMeta {
  // Project display name
  name?: string;
  // Project route color tag
  color?: string | null;
}

export type UpstreamGroupKind = 'global' | 'selected' | 'unassigned' | 'project';

export interface UpstreamScopeGroup {
  // Unique group key
  key: string;
  // Group scope identifier
  scope: string;
  // Semantic bucket kind
  kind: UpstreamGroupKind;
  // Group header title
  label: string;
  // Whether this is a project group
  isProject: boolean;
  // Project accent hex color
  colorHex?: string;
  // Whether to render the group header
  showHeader: boolean;
  // Services belonging to this group
  items: UpstreamSummary[];
}

export interface GroupUpstreamsOptions {
  // Selected project IDs and/or UNBOUND_FILTER_CHIP under the Project tab (empty = all projects)
  selectedProjectChips?: readonly string[];
  // Retain empty selected/registered project groups so the sidebar can show an empty-group placeholder
  includeEmptyGroups?: boolean;
}

/** Toggle a chip in the Project tab multi-select bar; clearing the last chip returns to All Projects ([]) */
export function toggleProjectFilterChip(selectedChips: readonly string[], chip: string): string[] {
  if (selectedChips.includes(chip)) {
    return selectedChips.filter((item) => item !== chip);
  }
  return [...selectedChips, chip];
}

/** Check whether a ProjectScope matches the active sidebar tab and multi-select project chips */
export function matchesProjectScopeFilter(
  scope: ProjectScope,
  tab: UpstreamSidebarTab,
  selectedProjectChips: readonly string[] = [],
): boolean {
  if (tab === 'all') {
    return true;
  }
  if (tab === 'global') {
    return scope.mode === 'all';
  }
  if (selectedProjectChips.length === 0) {
    return scope.mode === 'selected' || scope.mode === 'unassigned';
  }
  if (scope.mode === 'unassigned') {
    return selectedProjectChips.includes(UNBOUND_FILTER_CHIP);
  }
  if (scope.mode === 'selected') {
    return scope.projects.some((pid) => selectedProjectChips.includes(pid));
  }
  return false;
}

/** Check whether a service belongs to the active sidebar tab and multi-select project chip filter */
export function matchesUpstreamSidebarFilter(
  item: UpstreamSummary,
  tab: UpstreamSidebarTab,
  selectedProjectChips: readonly string[] = [],
): boolean {
  return matchesProjectScopeFilter(resolveUpstreamProjectScope(item), tab, selectedProjectChips);
}

export interface SidebarScopeCounts {
  globalCount: number;
  projectCount: number;
  unboundCount: number;
  managedCount: number;
}

/** Compute sidebar tab and source counts in a single pass */
export function summarizeSidebarScopeCounts(items: readonly UpstreamSummary[]): SidebarScopeCounts {
  let globalCount = 0;
  let unboundCount = 0;
  let managedCount = 0;
  for (const item of items) {
    const mode = resolveUpstreamProjectScope(item).mode;
    if (mode === 'all') globalCount += 1;
    else if (mode === 'unassigned') unboundCount += 1;
    if (item.managed || item.definition.managed?.enabled) managedCount += 1;
  }
  return {
    globalCount,
    projectCount: items.length - globalCount,
    unboundCount,
    managedCount,
  };
}

/** Filter services by sidebar tab, project chips, managed mode, and search query */
export function filterUpstreamsList(
  items: readonly UpstreamSummary[],
  params: {
    scopeTab: UpstreamSidebarTab;
    selectedProjectChips: readonly string[];
    managedFilter: 'all' | 'managed' | 'unmanaged';
    query: string;
    projectMetaMap: ReadonlyMap<string, UpstreamScopeGroupMeta>;
  },
): UpstreamSummary[] {
  const { scopeTab, selectedProjectChips, managedFilter, query, projectMetaMap } = params;
  const q = query.trim().toLowerCase();
  return items.filter((u) => {
    if (!matchesUpstreamSidebarFilter(u, scopeTab, selectedProjectChips)) {
      return false;
    }
    const isManaged = Boolean(u.managed || u.definition.managed?.enabled);
    if (managedFilter === 'managed' && !isManaged) return false;
    if (managedFilter === 'unmanaged' && isManaged) return false;
    if (!q) return true;
    const endpoint = formatUpstreamEndpoint({
      transport: u.transport,
      command: u.definition.command,
      args: u.definition.args,
      url: u.definition.url,
    });
    const boundProjects = resolveUpstreamProjectScope(u).projects;
    const matchesBoundProject = boundProjects.some((pid) => {
      const label = (projectMetaMap.get(pid)?.name || pid).toLowerCase();
      return pid.toLowerCase().includes(q) || label.includes(q);
    });
    return (
      u.name.toLowerCase().includes(q) ||
      (u.title || '').toLowerCase().includes(q) ||
      (u.definition.description || u.description || '').toLowerCase().includes(q) ||
      matchesBoundProject ||
      endpoint.toLowerCase().includes(q)
    );
  });
}

export interface UpstreamFilterReset {
  resetScope: boolean;
  resetManaged: boolean;
  resetQuery: boolean;
}

/** Determine which active sidebar filters hide a target service so focus navigation clears only blocking filters */
export function resolveBlockingSidebarFilters(
  item: UpstreamSummary,
  filters: {
    scopeTab: UpstreamSidebarTab;
    selectedProjectChips: readonly string[];
    managedFilter: 'all' | 'managed' | 'unmanaged';
    query: string;
    projectMetaMap: ReadonlyMap<string, UpstreamScopeGroupMeta>;
  },
): UpstreamFilterReset {
  const resetScope = !matchesUpstreamSidebarFilter(
    item,
    filters.scopeTab,
    filters.selectedProjectChips,
  );
  const isManaged = Boolean(item.managed || item.definition.managed?.enabled);
  const resetManaged =
    (filters.managedFilter === 'managed' && !isManaged) ||
    (filters.managedFilter === 'unmanaged' && isManaged);
  const resetQuery =
    filters.query.trim().length > 0 &&
    filterUpstreamsList([item], {
      scopeTab: 'all',
      selectedProjectChips: [],
      managedFilter: 'all',
      query: filters.query,
      projectMetaMap: filters.projectMetaMap,
    }).length === 0;
  return { resetScope, resetManaged, resetQuery };
}

/** Group services cleanly according to the active single-track sidebar tab and project chips */
export function groupUpstreamsByScope(
  list: UpstreamSummary[],
  scopeFilter: string,
  projectMetaMap: ReadonlyMap<string, UpstreamScopeGroupMeta>,
  projectOrder: readonly string[] = [],
  locale?: ResolvedLanguage,
  options?: GroupUpstreamsOptions,
): UpstreamScopeGroup[] {
  if (scopeFilter === 'global') {
    const globalItems = list.filter((item) => resolveUpstreamProjectScope(item).mode === 'all');
    if (globalItems.length === 0) {
      return [];
    }
    return [
      {
        key: 'global',
        scope: 'global',
        kind: 'global',
        label: translateForLocale('common.global', undefined, locale),
        isProject: false,
        showHeader: false,
        items: globalItems,
      },
    ];
  }

  if (scopeFilter === 'all') {
    if (list.length === 0) {
      return [];
    }
    const globalItems: UpstreamSummary[] = [];
    const selectedItems: UpstreamSummary[] = [];
    const unassignedItems: UpstreamSummary[] = [];
    for (const item of list) {
      const mode = resolveUpstreamProjectScope(item).mode;
      if (mode === 'all') {
        globalItems.push(item);
      } else if (mode === 'selected') {
        selectedItems.push(item);
      } else {
        unassignedItems.push(item);
      }
    }

    const groups: UpstreamScopeGroup[] = [];
    if (globalItems.length > 0) {
      groups.push({
        key: 'global',
        scope: 'global',
        kind: 'global',
        label: translateForLocale('common.global', undefined, locale),
        isProject: false,
        showHeader: true,
        items: globalItems,
      });
    }
    if (selectedItems.length > 0) {
      groups.push({
        key: 'selected',
        scope: 'selected',
        kind: 'selected',
        label: translateForLocale('upstreams.sidebar.groupSelected', undefined, locale),
        isProject: false,
        showHeader: true,
        items: selectedItems,
      });
    }
    if (unassignedItems.length > 0) {
      groups.push({
        key: 'unassigned',
        scope: 'unassigned',
        kind: 'unassigned',
        label: translateForLocale('upstreams.sidebar.groupUnbound', undefined, locale),
        isProject: false,
        showHeader: true,
        items: unassignedItems,
      });
    }
    return groups;
  }

  const selectedChips =
    scopeFilter === 'project' ? (options?.selectedProjectChips ?? []) : [scopeFilter];
  const includeEmpty = Boolean(options?.includeEmptyGroups);

  const projectBuckets = new Map<string, UpstreamSummary[]>();
  const unassignedItems: UpstreamSummary[] = [];

  for (const item of list) {
    const ps = resolveUpstreamProjectScope(item);
    if (ps.mode === 'unassigned') {
      unassignedItems.push(item);
      continue;
    }
    if (ps.mode !== 'selected') {
      continue;
    }
    for (const pid of ps.projects) {
      const bucket = projectBuckets.get(pid);
      if (bucket) {
        bucket.push(item);
      } else {
        projectBuckets.set(pid, [item]);
      }
    }
  }

  const orderedProjectIds: string[] = [];
  const showUnboundGroup =
    selectedChips.length === 0
      ? unassignedItems.length > 0
      : selectedChips.includes(UNBOUND_FILTER_CHIP);

  if (selectedChips.length === 0) {
    for (const pid of projectOrder) {
      if (!orderedProjectIds.includes(pid)) {
        orderedProjectIds.push(pid);
      }
    }
    for (const pid of projectBuckets.keys()) {
      if (!orderedProjectIds.includes(pid)) {
        orderedProjectIds.push(pid);
      }
    }
  } else {
    const selectedSet = new Set(selectedChips.filter((c) => c !== UNBOUND_FILTER_CHIP));
    for (const pid of projectOrder) {
      if (selectedSet.has(pid) && !orderedProjectIds.includes(pid)) {
        orderedProjectIds.push(pid);
      }
    }
    for (const pid of selectedSet) {
      if (!orderedProjectIds.includes(pid)) {
        orderedProjectIds.push(pid);
      }
    }
  }

  const groups: UpstreamScopeGroup[] = [];
  for (const pid of orderedProjectIds) {
    const groupItems = projectBuckets.get(pid) ?? [];
    if (groupItems.length === 0 && !includeEmpty) {
      continue;
    }
    const meta = projectMetaMap.get(pid);
    groups.push({
      key: pid,
      scope: pid,
      kind: 'project',
      label: meta?.name || pid,
      isProject: true,
      colorHex: resolveProjectColorHex(meta?.color),
      showHeader: true,
      items: groupItems,
    });
  }

  if (showUnboundGroup && (unassignedItems.length > 0 || includeEmpty)) {
    groups.push({
      key: UNBOUND_FILTER_CHIP,
      scope: 'unassigned',
      kind: 'unassigned',
      label: translateForLocale('upstreams.sidebar.groupUnbound', undefined, locale),
      isProject: false,
      showHeader: true,
      items: unassignedItems,
    });
  }

  return groups;
}

export interface ScopedOfflineRecheckTarget {
  // Scope identifier used to probe the service
  scope: string;
  // Service name
  name: string;
}

export interface ScopedOfflineSummary {
  // Total offline services within the filtered scope
  offlineCount: number;
  // Recheckable offline unmanaged remote services within the filtered scope
  recheckableRemoteCount: number;
  // Minimal target scopes to recheck; undefined means all scopes
  recheckScopes: Array<string | undefined>;
  // Deduplicated per-service targets when multiple selected scopes share an offline remote
  dedupedTargets?: ScopedOfflineRecheckTarget[];
}

/** Compute minimal covering project scopes and detect shared-service overlap across chosen scopes */
function resolveMinimalProjectRecheckPlan(
  recheckableItems: ReadonlyArray<{ scope: string; name?: string; projects: string[] }>,
): { recheckScopes: string[]; dedupedTargets?: ScopedOfflineRecheckTarget[] } {
  const candidates: string[] = [];
  for (const item of recheckableItems) {
    for (const pid of item.projects) {
      if (!candidates.includes(pid)) {
        candidates.push(pid);
      }
    }
  }

  const uncovered = new Set<number>();
  for (let i = 0; i < recheckableItems.length; i += 1) {
    if (recheckableItems[i].projects.length > 0) {
      uncovered.add(i);
    }
  }

  const chosenScopes: string[] = [];
  while (uncovered.size > 0) {
    let bestScope: string | null = null;
    let bestCoverCount = 0;
    for (const pid of candidates) {
      if (chosenScopes.includes(pid)) continue;
      let coverCount = 0;
      for (const idx of uncovered) {
        if (recheckableItems[idx].projects.includes(pid)) {
          coverCount += 1;
        }
      }
      if (coverCount > bestCoverCount) {
        bestCoverCount = coverCount;
        bestScope = pid;
      }
    }
    if (!bestScope) break;
    chosenScopes.push(bestScope);
    for (const idx of Array.from(uncovered)) {
      if (recheckableItems[idx].projects.includes(bestScope)) {
        uncovered.delete(idx);
      }
    }
  }

  const chosenSet = new Set(chosenScopes);
  const hasOverlap =
    chosenScopes.length > 1 &&
    recheckableItems.some((item) => item.projects.filter((pid) => chosenSet.has(pid)).length > 1);
  if (!hasOverlap) {
    return { recheckScopes: chosenScopes };
  }

  const seen = new Set<string>();
  const dedupedTargets: ScopedOfflineRecheckTarget[] = [];
  for (const item of recheckableItems) {
    if (!item.name) continue;
    const dedupKey = `${item.scope}/${item.name}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const targetScope = item.projects.find((pid) => chosenSet.has(pid)) ?? item.scope;
    dedupedTargets.push({ scope: targetScope, name: item.name });
  }
  return dedupedTargets.length > 0
    ? { recheckScopes: chosenScopes, dedupedTargets }
    : { recheckScopes: chosenScopes };
}

/** Summarize offline totals, recheckable remotes, and target recheck scopes for a scope filter */
export function summarizeScopedOfflineUpstreams(
  items: ReadonlyArray<
    UpstreamHealthLike & { scope: string; name?: string; projectScope?: ProjectScope }
  >,
  scopeFilter: string,
  selectedProjectChips: readonly string[] = [],
): ScopedOfflineSummary {
  let offlineCount = 0;
  let recheckableRemoteCount = 0;
  const recheckableProjectItems: Array<{ scope: string; name?: string; projects: string[] }> = [];

  for (const item of items) {
    const ps = item.projectScope;
    let inScope = false;
    let matchedProjects: string[] = [];

    if (ps) {
      if (scopeFilter === 'all') {
        inScope = true;
      } else if (scopeFilter === 'global') {
        inScope = ps.mode === 'all';
      } else if (scopeFilter === 'project') {
        if (selectedProjectChips.length === 0) {
          inScope = ps.mode === 'selected' || ps.mode === 'unassigned';
          if (ps.mode === 'selected') {
            matchedProjects = ps.projects;
          }
        } else if (ps.mode === 'unassigned') {
          inScope = selectedProjectChips.includes(UNBOUND_FILTER_CHIP);
        } else if (ps.mode === 'selected') {
          matchedProjects = ps.projects.filter((pid) => selectedProjectChips.includes(pid));
          inScope = matchedProjects.length > 0;
        }
      } else {
        inScope = ps.mode === 'selected' && ps.projects.includes(scopeFilter);
        if (inScope) {
          matchedProjects = [scopeFilter];
        }
      }
    } else {
      inScope =
        scopeFilter === 'all'
          ? true
          : scopeFilter === 'global'
            ? item.scope === 'global'
            : scopeFilter === 'project'
              ? item.scope !== 'global'
              : item.scope === scopeFilter;
      if (inScope && item.scope !== 'global') {
        matchedProjects = [item.scope];
      }
    }

    if (!inScope) continue;
    if (isTrueOfflineUpstream(item)) {
      offlineCount += 1;
    }
    const isUnassigned = ps?.mode === 'unassigned';
    if (!isUnassigned && isTrueOfflineRemoteUpstream(item)) {
      recheckableRemoteCount += 1;
      const validProjects = matchedProjects.filter((pid) => pid !== 'global');
      recheckableProjectItems.push({
        scope: item.scope,
        name: item.name,
        projects: validProjects,
      });
    }
  }

  if (recheckableRemoteCount === 0) {
    return { offlineCount, recheckableRemoteCount, recheckScopes: [] };
  }
  if (scopeFilter === 'all') {
    return { offlineCount, recheckableRemoteCount, recheckScopes: [undefined] };
  }
  if (scopeFilter !== 'project') {
    return { offlineCount, recheckableRemoteCount, recheckScopes: [scopeFilter] };
  }

  const plan = resolveMinimalProjectRecheckPlan(recheckableProjectItems);
  return {
    offlineCount,
    recheckableRemoteCount,
    recheckScopes: plan.recheckScopes,
    ...(plan.dedupedTargets ? { dedupedTargets: plan.dedupedTargets } : {}),
  };
}

/** Merge results returned from multiple scoped remote rechecks */
export function aggregateRecheckOfflineResults<
  T extends { checked: number; recovered: number; stillFailed: number },
>(results: readonly T[]): { checked: number; recovered: number; stillFailed: number } {
  return results.reduce(
    (acc, item) => ({
      checked: acc.checked + item.checked,
      recovered: acc.recovered + item.recovered,
      stillFailed: acc.stillFailed + item.stillFailed,
    }),
    { checked: 0, recovered: 0, stillFailed: 0 },
  );
}
