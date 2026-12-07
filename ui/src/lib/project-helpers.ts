import type {
  OverviewClientItem,
  OverviewResponse,
  ProjectDetail,
  TokensResponse,
  TransportKind,
  UpstreamStatus,
  UpstreamSummary,
  ViewPreview,
} from '@/lib/api';
import {
  formatTokensK,
  formatVisibilityClientLabel,
  normalizeVisibilityClientId,
  resolveTokenVisibilityId,
} from '@/lib/format';
import { DEFAULT_ROUTE_COLOR_HEX } from '@/lib/palette';
import {
  isTrueOfflineRemoteUpstream,
  resolveUpstreamHealth,
  type UpstreamHealthState,
} from '@/lib/upstream-health';

export interface ProjectCanvasServerItem {
  // 上游配置名
  rawName: string;
  // 展示名称
  name: string;
  // 图标标识
  icon?: string | null;
  // 传输协议
  transport: TransportKind;
  managed?: boolean;
  // 启用状态
  enabled: boolean;
  // 暴露工具数
  toolCount: number;
  // 示例工具名
  sampleTool: string | null;
  // 最近调用耗时毫秒
  lastLatencyMs: number | null;
  // 运行状态
  status: UpstreamStatus;
}

export type ProjectDetailTab = 'services' | 'route' | 'tools';

/** 生成项目列表卡片专属服务 Chip 的简洁状态文案 */
export function formatProjectServiceChipStatus(
  upstream: Pick<UpstreamSummary, 'enabled' | 'status' | 'health' | 'exposedTools'>,
): string {
  const health = resolveUpstreamHealth(upstream);
  if (health === 'disabled') return '已停用';
  if (health === 'unprobed') return '待连接';
  if (health === 'offline') return '离线';
  return `${upstream.exposedTools} 工具`;
}

export interface ProjectExclusiveServiceSnapshot {
  // 上游配置名
  name: string;
  // 是否启用
  enabled: boolean;
  // 五态健康状态
  health: UpstreamHealthState;
  // 已暴露工具数
  toolCount: number;
  // 估算 Token 开销
  estimatedTokens: number;
}

export interface ProjectExclusiveServicesSummary {
  // 工具行左侧汇总文案
  text: string;
  // 已启用且待连接服务名列表
  unprobedNames: string[];
  // 已启用服务总数
  enabledCount: number;
  // 已停用服务总数
  disabledCount: number;
  // 运行或就绪服务总数
  readyCount: number;
  // 离线服务总数
  offlineCount: number;
  // 已启用服务工具总数
  totalTools: number;
  // 已启用服务 Token 总数
  totalTokens: number;
}

/** 汇总项目专属服务的五态计数、工具量与待连接服务列表 */
export function summarizeProjectExclusiveServices(
  items: readonly ProjectExclusiveServiceSnapshot[],
): ProjectExclusiveServicesSummary {
  const unprobedNames: string[] = [];
  let enabledCount = 0;
  let disabledCount = 0;
  let runningCount = 0;
  let readyCount = 0;
  let offlineCount = 0;
  let totalTools = 0;
  let totalTokens = 0;

  for (const item of items) {
    if (!item.enabled || item.health === 'disabled') {
      disabledCount += 1;
      continue;
    }
    enabledCount += 1;
    if (item.health === 'unprobed') {
      unprobedNames.push(item.name);
      continue;
    }
    if (item.health === 'offline') {
      offlineCount += 1;
      continue;
    }
    if (item.health === 'running') {
      runningCount += 1;
    } else {
      readyCount += 1;
    }
    totalTools += item.toolCount;
    totalTokens += item.estimatedTokens;
  }

  const activeCount = runningCount + readyCount;
  const parts: string[] = [];
  if (runningCount > 0) {
    parts.push(`${runningCount} 项运行中`);
  }
  if (readyCount > 0) {
    parts.push(`${readyCount} 项已就绪`);
  }
  if (activeCount > 0) {
    parts.push(`${totalTools} 工具`);
    parts.push(formatTokensK(totalTokens));
  }
  if (unprobedNames.length > 0) {
    parts.push(`${unprobedNames.length} 项待连接`);
  }
  if (offlineCount > 0) {
    parts.push(`${offlineCount} 项离线`);
  }
  if (disabledCount > 0) {
    parts.push(`${disabledCount} 项已停用`);
  }

  return {
    text: parts.length > 0 ? parts.join(' · ') : '暂无专属服务',
    unprobedNames,
    enabledCount,
    disabledCount,
    readyCount: activeCount,
    offlineCount,
    totalTools,
    totalTokens,
  };
}

/** 生成详情页「暴露工具」Tab 标题，避免存在待连接服务时出现突兀 0/0 */
export function formatProjectToolsTabLabel(params: {
  totalTools: number;
  enabledTools: number;
  unprobedCount: number;
}): string {
  if (params.totalTools === 0) {
    return params.unprobedCount > 0 ? '暴露工具 · 待连接' : '暴露工具 (0)';
  }
  if (params.enabledTools === params.totalTools) {
    return `暴露工具 (${params.totalTools})`;
  }
  return `暴露工具 (${params.enabledTools}/${params.totalTools})`;
}

export interface GroupedPreviewToolSet {
  upstream: string;
  definedIn: string;
  icon: string | null;
  tools: ViewPreview['tools'];
  enabledCount: number;
  totalCount: number;
  enabledTokens: number;
}

/** 判断预览工具在项目禁用列表中是否处于启用态 */
export function isProjectToolEnabled(
  tool: Pick<
    ViewPreview['tools'][number],
    'toolKey' | 'upstream' | 'originalName' | 'exposedName' | 'effectiveName'
  >,
  disabledTools: readonly string[],
): boolean {
  const toolKey = tool.toolKey || `${tool.upstream}::${tool.originalName}`;
  return (
    !disabledTools.includes(toolKey) &&
    !disabledTools.includes(tool.exposedName) &&
    (!tool.effectiveName || !disabledTools.includes(tool.effectiveName))
  );
}

/** 构造工具预览客户端视角选项 */
export function buildPreviewAgentOptions(
  registeredTokens: TokensResponse['entryTokens'],
  detail: ProjectDetail | null,
): Array<{ value: string; label: string }> {
  const seen = new Set<string>();
  const options: Array<{ value: string; label: string }> = [];

  for (const tok of registeredTokens) {
    if (tok.id === 'default') continue;
    const visId = resolveTokenVisibilityId(tok);
    if (!visId || seen.has(visId)) continue;
    seen.add(visId);
    const baseLabel = formatVisibilityClientLabel(visId);
    const cleanName = tok.name.trim();
    const label =
      cleanName && cleanName.toLowerCase() !== baseLabel.toLowerCase()
        ? `${cleanName} (${baseLabel})`
        : baseLabel;
    options.push({ value: visId, label });
  }

  const referencedIds: string[] = [];
  for (const udef of Object.values(detail?.manifest.upstreams || {})) {
    for (const raw of udef.agents?.only || []) {
      referencedIds.push(raw);
    }
  }
  for (const sess of detail?.onlineSessions || []) {
    if (sess.clientKind) referencedIds.push(sess.clientKind);
    else if (sess.agent) referencedIds.push(sess.agent);
  }

  for (const raw of referencedIds) {
    const clean = normalizeVisibilityClientId(raw);
    if (!clean || clean === 'default' || clean === 'unknown' || seen.has(clean)) continue;
    seen.add(clean);
    options.push({ value: clean, label: formatVisibilityClientLabel(clean) });
  }

  return options;
}

/** 按上游分组过滤并统计项目预览工具 */
export function groupPreviewTools(params: {
  preview: ViewPreview | null;
  previewSearch: string;
  disabledTools: readonly string[];
  detail: ProjectDetail | null;
  allUpstreamIconMap: Record<string, string | null>;
  projectId: string;
}): GroupedPreviewToolSet[] {
  const { preview, previewSearch, disabledTools, detail, allUpstreamIconMap, projectId } = params;
  const list = preview?.tools || [];
  const q = previewSearch.trim().toLowerCase();
  const map = new Map<string, GroupedPreviewToolSet>();

  for (const t of list) {
    const toolKey = t.toolKey || `${t.upstream}::${t.originalName}`;
    const isEnabled = isProjectToolEnabled(t, disabledTools);
    let grp = map.get(t.upstream);
    if (!grp) {
      const resolvedIcon =
        (t.definedIn === projectId ? detail?.manifest.upstreams?.[t.upstream]?.icon : undefined) ??
        allUpstreamIconMap[`${t.definedIn}/${t.upstream}`] ??
        allUpstreamIconMap[`global/${t.upstream}`] ??
        null;
      grp = {
        upstream: t.upstream,
        definedIn: t.definedIn,
        icon: resolvedIcon,
        tools: [],
        enabledCount: 0,
        totalCount: 0,
        enabledTokens: 0,
      };
      map.set(t.upstream, grp);
    }
    grp.totalCount += 1;
    if (isEnabled) {
      grp.enabledCount += 1;
      grp.enabledTokens += t.estimatedTokens ?? 0;
    }

    const displayDescription = t.effectiveDescription ?? t.description ?? '';
    const matches =
      !q ||
      t.originalName.toLowerCase().includes(q) ||
      t.exposedName.toLowerCase().includes(q) ||
      (t.effectiveName || '').toLowerCase().includes(q) ||
      t.upstream.toLowerCase().includes(q) ||
      displayDescription.toLowerCase().includes(q);
    if (matches) {
      grp.tools.push({ ...t, toolKey, enabled: isEnabled });
    }
  }

  return Array.from(map.values()).filter((g) => g.tools.length > 0);
}

/** 合并总览活跃客户端与项目会话绑定关系 */
export function mergeProjectOnlineClients(
  overviewSnapshot: OverviewResponse | null,
  detail: ProjectDetail | null,
  projectId: string,
): { mergedOnlineClients: OverviewClientItem[]; boundClientIds: Set<string> } {
  const online = (overviewSnapshot?.activeClients || []).filter((c) => c.online);
  const byId = new Map<string, OverviewClientItem>();
  for (const cli of online) {
    byId.set(cli.id, cli);
  }
  const bound = new Set<string>();
  for (const cli of online) {
    if (cli.scopes.some((sc) => sc.scope === projectId || sc.projectId === projectId)) {
      bound.add(cli.id);
    }
  }
  for (const sess of detail?.onlineSessions || []) {
    const rawToken = sess.tokenName?.trim() || '';
    const isNamedToken = Boolean(rawToken && rawToken.toLowerCase() !== 'default');
    const tokenLower = rawToken.toLowerCase();
    const agentLower = sess.agent?.trim().toLowerCase() || '';
    const clientNameLower = sess.clientName?.trim().toLowerCase() || '';
    const baseName =
      (isNamedToken ? rawToken : '') ||
      sess.clientName?.trim() ||
      sess.agent?.trim() ||
      'MCP Client';
    const matched = online.find((c) => {
      const cId = c.id.toLowerCase();
      const cName = c.name.toLowerCase();
      const cToken = c.tokenId?.trim().toLowerCase() || '';
      if (isNamedToken) {
        return cToken === tokenLower || cId === tokenLower || cName === tokenLower;
      }
      return (
        (agentLower !== '' && (cId === agentLower || cName === agentLower)) ||
        (clientNameLower !== '' && (cId === clientNameLower || cName === clientNameLower))
      );
    });
    if (matched) {
      bound.add(matched.id);
    } else {
      const syntheticId = `session-${sess.id}`;
      if (!byId.has(syntheticId)) {
        byId.set(syntheticId, {
          id: syntheticId,
          name: baseName,
          clientKind: sess.clientKind ?? sess.agent,
          tokenId: sess.tokenName ?? null,
          color: detail?.manifest.color || DEFAULT_ROUTE_COLOR_HEX,
          scopes: [{ scope: projectId, label: detail?.manifest.name || projectId, projectId }],
          status: 'online',
          online: true,
          lastSeenAt: sess.lastActiveTs,
          accessibleServerKeys: [],
        });
      }
      bound.add(syntheticId);
    }
  }
  return {
    mergedOnlineClients: Array.from(byId.values()),
    boundClientIds: bound,
  };
}

/** 构造项目路由画布所需的上游服务项列表 */
export function buildProjectCanvasServers(params: {
  detail: ProjectDetail | null;
  overviewSnapshot: OverviewResponse | null;
  preview: ViewPreview | null;
  upstreamStatusMap: Record<string, UpstreamSummary>;
  projectId: string;
}): ProjectCanvasServerItem[] {
  const { detail, overviewSnapshot, preview, upstreamStatusMap, projectId } = params;
  if (!detail) return [];
  const overviewServerMap = new Map(
    (overviewSnapshot?.servers || [])
      .filter((s) => s.scope === projectId)
      .map((s) => [s.rawName || s.id, s]),
  );
  const previewToolByUpstream = new Map<string, string>();
  for (const t of preview?.tools || []) {
    if (t.definedIn === projectId && !previewToolByUpstream.has(t.upstream)) {
      previewToolByUpstream.set(t.upstream, t.originalName);
    }
  }
  return Object.entries(detail.manifest.upstreams || {}).map(([uname, udef]) => {
    const ovSrv = overviewServerMap.get(uname);
    const summary = upstreamStatusMap[uname];
    return {
      rawName: uname,
      name: udef.title || uname,
      icon: udef.icon ?? summary?.icon ?? ovSrv?.icon ?? null,
      transport: udef.transport,
      managed: Boolean(summary?.managed || udef.managed?.enabled),
      enabled: udef.enabled !== false,
      toolCount: summary?.exposedTools ?? ovSrv?.toolCount ?? 0,
      sampleTool: ovSrv?.lastTool ?? previewToolByUpstream.get(uname) ?? null,
      lastLatencyMs: ovSrv?.lastLatencyMs ?? null,
      status:
        summary?.status ?? ovSrv?.status ?? (udef.enabled === false ? 'disabled' : 'unprobed'),
    };
  });
}

/** 汇总项目专属服务状态快照 */
export function buildExclusiveServicesSummary(params: {
  detail: ProjectDetail | null;
  upstreamStatusMap: Record<string, UpstreamSummary>;
  overviewSnapshot: OverviewResponse | null;
  projectId: string;
}): ProjectExclusiveServicesSummary {
  const { detail, upstreamStatusMap, overviewSnapshot, projectId } = params;
  if (!detail) return summarizeProjectExclusiveServices([]);
  const snapshots: ProjectExclusiveServiceSnapshot[] = Object.entries(
    detail.manifest.upstreams || {},
  ).map(([uname, udef]) => {
    const summary = upstreamStatusMap[uname];
    const overviewServer = overviewSnapshot?.servers?.find(
      (s) => s.scope === projectId && (s.rawName || s.id) === uname,
    );
    const isEnabled = udef.enabled !== false;
    const runtimeStatus: UpstreamStatus = summary?.status ?? (isEnabled ? 'unprobed' : 'disabled');
    const health = resolveUpstreamHealth({
      enabled: isEnabled,
      status: runtimeStatus,
      health: summary?.health,
    });
    return {
      name: uname,
      enabled: isEnabled,
      health,
      toolCount: summary?.exposedTools ?? overviewServer?.toolCount ?? 0,
      estimatedTokens: summary?.estimatedTokens ?? overviewServer?.estimatedTokens ?? 0,
    };
  });
  return summarizeProjectExclusiveServices(snapshots);
}

/** 统计项目内处于离线态的非托管远程上游数量 */
export function countOfflineProjectRemotes(
  detail: ProjectDetail | null,
  upstreamStatusMap: Record<string, UpstreamSummary>,
): number {
  if (!detail) return 0;
  let count = 0;
  for (const [uname, udef] of Object.entries(detail.manifest.upstreams || {})) {
    const summary = upstreamStatusMap[uname];
    const runtimeStatus: UpstreamStatus =
      summary?.status ?? (udef.enabled === false ? 'disabled' : 'unprobed');
    if (
      isTrueOfflineRemoteUpstream({
        enabled: udef.enabled,
        managed: Boolean(summary?.managed || udef.managed?.enabled),
        transport: udef.transport,
        status: runtimeStatus,
        health: summary?.health,
      })
    ) {
      count += 1;
    }
  }
  return count;
}
