import type { ResolvedLanguage, UpstreamSummary } from '@/lib/api';
import { translateForLocale } from '@/lib/locale-store';
import { resolveProjectColorHex } from '@/lib/palette';

export interface UpstreamScopeGroupMeta {
  // Project display name
  name?: string;
  // Project route color tag
  color?: string | null;
}

export interface UpstreamScopeGroup {
  // Unique group key
  key: string;
  // Group scope identifier
  scope: string;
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

/** Group services lightly according to the active scope filter */
export function groupUpstreamsByScope(
  list: UpstreamSummary[],
  scopeFilter: string,
  projectMetaMap: ReadonlyMap<string, UpstreamScopeGroupMeta>,
  projectOrder: readonly string[] = [],
  locale?: ResolvedLanguage,
): UpstreamScopeGroup[] {
  if (list.length === 0) {
    return [];
  }

  // Omit redundant group headers when filtering globally or on a single project
  if (scopeFilter !== 'all' && scopeFilter !== 'project') {
    const isProject = scopeFilter !== 'global';
    const meta = isProject ? projectMetaMap.get(scopeFilter) : undefined;
    return [
      {
        key: scopeFilter,
        scope: scopeFilter,
        label: isProject
          ? meta?.name || scopeFilter
          : translateForLocale('common.global', undefined, locale),
        isProject,
        colorHex: isProject ? resolveProjectColorHex(meta?.color) : undefined,
        showHeader: false,
        items: list,
      },
    ];
  }

  const buckets = new Map<string, UpstreamSummary[]>();
  for (const item of list) {
    const bucket = buckets.get(item.scope);
    if (bucket) {
      bucket.push(item);
    } else {
      buckets.set(item.scope, [item]);
    }
  }

  const orderedScopes: string[] = [];
  if (scopeFilter === 'all' && buckets.has('global')) {
    orderedScopes.push('global');
  }
  for (const projId of projectOrder) {
    if (projId !== 'global' && buckets.has(projId) && !orderedScopes.includes(projId)) {
      orderedScopes.push(projId);
    }
  }
  for (const scope of buckets.keys()) {
    if (scope === 'global' && scopeFilter === 'project') continue;
    if (!orderedScopes.includes(scope)) {
      orderedScopes.push(scope);
    }
  }

  return orderedScopes.map((scope) => {
    const isProject = scope !== 'global';
    const meta = isProject ? projectMetaMap.get(scope) : undefined;
    return {
      key: scope,
      scope,
      label: isProject
        ? meta?.name || scope
        : translateForLocale('common.global', undefined, locale),
      isProject,
      colorHex: isProject ? resolveProjectColorHex(meta?.color) : undefined,
      showHeader: true,
      items: buckets.get(scope) || [],
    };
  });
}
