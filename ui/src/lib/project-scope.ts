import type { ProjectScope, ProjectScopeMode, UpstreamSummary } from '@/lib/api';

/** Resolve a normalized ProjectScope from an upstream summary, detail, or definition */
export function resolveUpstreamProjectScope(item: {
  projectScope?: ProjectScope | null;
  definition?: { projectScope?: ProjectScope | null } | null;
}): ProjectScope {
  const raw = item.projectScope ?? item.definition?.projectScope;
  if (!raw) {
    return { mode: 'all', projects: [] };
  }
  if (raw.mode === 'unassigned') {
    return { mode: 'unassigned', projects: [] };
  }
  if (raw.mode === 'selected') {
    const deduped: string[] = [];
    for (const pid of raw.projects || []) {
      const clean = pid.trim();
      if (clean && !deduped.includes(clean)) {
        deduped.push(clean);
      }
    }
    return { mode: 'selected', projects: deduped };
  }
  return { mode: 'all', projects: [] };
}

/** Resolve effective ProjectScopeMode with legacy non-global scope fallback */
export function resolveUpstreamScopeMode(
  item: Pick<UpstreamSummary, 'scope' | 'projectScope'>,
): ProjectScopeMode {
  return item.projectScope ? item.projectScope.mode : item.scope === 'global' ? 'all' : 'selected';
}

/** Resolve bound project IDs for an upstream with legacy scope fallback */
export function resolveUpstreamBoundProjects(
  item: Pick<UpstreamSummary, 'scope' | 'projectScope'>,
): readonly string[] {
  if (item.projectScope) {
    return item.projectScope.mode === 'selected' ? item.projectScope.projects : [];
  }
  return item.scope !== 'global' ? [item.scope] : [];
}

/** Count bound services per project ID under unified single-track projectScope */
export function countProjectBoundServices(
  items: readonly Pick<UpstreamSummary, 'scope' | 'projectScope'>[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    for (const pid of resolveUpstreamBoundProjects(item)) {
      counts.set(pid, (counts.get(pid) ?? 0) + 1);
    }
  }
  return counts;
}
