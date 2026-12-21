import type { ProjectSummary, UpstreamSummary } from '@/lib/api';
import { formatProjectServiceChipStatus } from '@/lib/project-helpers';
import {
  getHealthDotClass,
  resolveUpstreamHealth,
  type UpstreamHealthState,
} from '@/lib/upstream-health';

export type ProjectsViewMode = 'card' | 'list';

export const PROJECTS_VIEW_MODE_STORAGE_KEY = 'zevan_projects_view_mode';

/** Read persisted Projects browse view mode, defaulting to card */
export function loadProjectsViewModePref(): ProjectsViewMode {
  try {
    const raw = localStorage.getItem(PROJECTS_VIEW_MODE_STORAGE_KEY);
    return raw === 'list' ? 'list' : 'card';
  } catch {
    return 'card';
  }
}

/** Persist Projects browse view mode preference */
export function saveProjectsViewModePref(mode: ProjectsViewMode): void {
  try {
    localStorage.setItem(PROJECTS_VIEW_MODE_STORAGE_KEY, mode);
  } catch {}
}

/** Filter projects by name, id, root path, or note */
export function filterProjectsByQuery(
  projects: readonly ProjectSummary[],
  query: string,
): ProjectSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...projects];
  return projects.filter(
    (p) =>
      p.name.toLowerCase().includes(q) ||
      p.id.toLowerCase().includes(q) ||
      p.root.toLowerCase().includes(q) ||
      (p.note?.toLowerCase().includes(q) ?? false),
  );
}

/** Summarize bound services into a multi-line tooltip with names and statuses */
export function buildBoundServicesTooltip(services: readonly UpstreamSummary[]): string {
  return services
    .map((svc) => `${svc.title || svc.name} · ${formatProjectServiceChipStatus(svc)}`)
    .join('\n');
}

/** Resolve aggregate health dot class across a project's bound MCP services */
export function resolveProjectAggregateHealthDotClass(
  services: readonly UpstreamSummary[],
): string {
  if (services.length === 0) return 'bg-zinc-300 dark:bg-zinc-600';
  const states: UpstreamHealthState[] = services.map((svc) => resolveUpstreamHealth(svc));
  if (states.includes('offline')) return getHealthDotClass('offline');
  if (states.includes('running')) return getHealthDotClass('running');
  if (states.includes('ready')) return getHealthDotClass('ready');
  if (states.includes('unprobed')) return getHealthDotClass('unprobed');
  return getHealthDotClass('disabled');
}
