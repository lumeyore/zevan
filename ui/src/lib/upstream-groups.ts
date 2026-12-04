import type { UpstreamSummary } from '@/lib/api';
import { resolveProjectColorHex } from '@/lib/palette';

export interface UpstreamScopeGroupMeta {
  // 项目展示名称
  name?: string;
  // 项目路由色标
  color?: string | null;
}

export interface UpstreamScopeGroup {
  // 分组唯一键
  key: string;
  // 分组作用域标识
  scope: string;
  // 分组标题文本
  label: string;
  // 是否为项目分组
  isProject: boolean;
  // 项目色标十六进制值
  colorHex?: string;
  // 是否渲染分组头
  showHeader: boolean;
  // 分组下的服务列表
  items: UpstreamSummary[];
}

/** 按当前作用域筛选条件将服务列表轻分组 */
export function groupUpstreamsByScope(
  list: UpstreamSummary[],
  scopeFilter: string,
  projectMetaMap: ReadonlyMap<string, UpstreamScopeGroupMeta>,
  projectOrder: readonly string[] = [],
): UpstreamScopeGroup[] {
  if (list.length === 0) {
    return [];
  }

  // 全局筛选或指定单个项目时不叠加多余分组头
  if (scopeFilter !== 'all' && scopeFilter !== 'project') {
    const isProject = scopeFilter !== 'global';
    const meta = isProject ? projectMetaMap.get(scopeFilter) : undefined;
    return [
      {
        key: scopeFilter,
        scope: scopeFilter,
        label: isProject ? meta?.name || scopeFilter : '全局',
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
      label: isProject ? meta?.name || scope : '全局',
      isProject,
      colorHex: isProject ? resolveProjectColorHex(meta?.color) : undefined,
      showHeader: true,
      items: buckets.get(scope) || [],
    };
  });
}
