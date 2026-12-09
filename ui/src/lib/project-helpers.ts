import type {
  OverviewClientItem,
  OverviewResponse,
  ProjectDetail,
  ProjectScope,
  ProjectServiceSummary,
  ResolvedLanguage,
  TokensResponse,
  TransportKind,
  UpstreamStatus,
  UpstreamSummary,
  ViewPreview,
} from '@/lib/api';
import {
  formatDuration,
  formatTokensK,
  formatVisibilityClientLabel,
  normalizeVisibilityClientId,
  resolveTokenVisibilityId,
} from '@/lib/format';
import { formatPlural, translate, translateForLocale } from '@/lib/locale-store';
import { DEFAULT_ROUTE_COLOR_HEX } from '@/lib/palette';
import {
  getUpstreamStatusMeta,
  isTrueOfflineRemoteUpstream,
  resolveUpstreamHealth,
  type UpstreamHealthState,
} from '@/lib/upstream-health';

export interface ProjectCanvasServerItem {
  // Upstream config name
  rawName: string;
  // Display name
  name: string;
  // Icon identifier
  icon?: string | null;
  // Transport protocol
  transport: TransportKind;
  managed?: boolean;
  // Enabled state
  enabled: boolean;
  // Exposed tool count
  toolCount: number;
  // Sample tool name
  sampleTool: string | null;
  // Latest call duration in ms
  lastLatencyMs: number | null;
  // Runtime status
  status: UpstreamStatus;
}

export type ProjectDetailTab = 'services' | 'route' | 'tools';

/** Check whether an upstream summary is bound to a specific project */
export function isUpstreamBoundToProject(
  upstream: Pick<UpstreamSummary, 'scope'> & { projectScope?: ProjectScope | null },
  projectId: string,
): boolean {
  if (upstream.projectScope) {
    return (
      upstream.projectScope.mode === 'selected' &&
      upstream.projectScope.projects.includes(projectId)
    );
  }
  return upstream.scope === projectId;
}

/** Count bound services preserved on project deletion and how many will become unassigned */
export function summarizeProjectDeleteImpact(
  services: ReadonlyArray<{ projectScope?: ProjectScope | null }>,
  projectId: string,
): { bound: number; willUnbind: number } {
  let bound = 0;
  let willUnbind = 0;
  for (const svc of services) {
    const scope = svc.projectScope;
    if (!scope) {
      bound += 1;
      willUnbind += 1;
      continue;
    }
    if (scope.mode !== 'selected' || !scope.projects.includes(projectId)) continue;
    bound += 1;
    if (scope.projects.length <= 1) {
      willUnbind += 1;
    }
  }
  return { bound, willUnbind };
}

/** Resolve bound services from ProjectDetail, falling back to manifest upstreams if needed */
export function resolveDetailBoundServices(
  detail: ProjectDetail | null,
  projectId: string,
): ProjectServiceSummary[] {
  if (!detail) return [];
  if (detail.services && detail.services.length > 0) {
    return detail.services;
  }
  return Object.entries(detail.manifest.upstreams || {}).map(([name, udef]) => ({
    name,
    title: udef.title ?? null,
    description: udef.description ?? null,
    icon: udef.icon ?? null,
    transport: udef.transport,
    enabled: udef.enabled !== false,
    projectScope: udef.projectScope ?? { mode: 'selected', projects: [projectId] },
    exposedTools: 0,
    totalTools: 0,
    status: udef.enabled === false ? 'disabled' : 'unprobed',
    health: udef.enabled === false ? 'disabled' : 'unprobed',
  }));
}

/** Format concise status label for a project card's dedicated service chip. */
export function formatProjectServiceChipStatus(
  upstream: Pick<UpstreamSummary, 'enabled' | 'status' | 'health' | 'exposedTools'>,
): string {
  const health = resolveUpstreamHealth(upstream);
  if (health === 'disabled') return translate('status.disabled');
  if (health === 'unprobed') return translate('status.unprobed');
  if (health === 'offline') return translate('status.offline');
  return formatPlural(upstream.exposedTools, {
    one: translate('projects.services.toolCountOne'),
    other: translate('projects.services.toolCountOther'),
  });
}

/** Format single-line status label for a right-column service node on the project route canvas. */
export function formatProjectCanvasServerStatus(srv: ProjectCanvasServerItem): string {
  const health = resolveUpstreamHealth(srv);
  if (health === 'disabled') return translate('status.disabled');
  if (health === 'unprobed') return translate('status.unprobed');
  if (health === 'offline') return translate('status.offline');
  const statusMeta = getUpstreamStatusMeta(srv.status, srv.transport, srv.managed);
  const toolsText = formatPlural(srv.toolCount, {
    one: translate('projects.services.toolCountOne'),
    other: translate('projects.services.toolCountOther'),
  });
  return `${toolsText} · ${srv.lastLatencyMs != null ? formatDuration(srv.lastLatencyMs) : statusMeta.label}`;
}

export interface ProjectExclusiveServiceSnapshot {
  // Upstream config name
  name: string;
  // Whether enabled
  enabled: boolean;
  // Five-state health status
  health: UpstreamHealthState;
  // Exposed tool count
  toolCount: number;
  // Estimated token overhead
  estimatedTokens: number;
}

export interface ProjectExclusiveServicesSummary {
  // Left summary label for tool row
  text: string;
  // Names of enabled services awaiting connection
  unprobedNames: string[];
  // Total enabled service count
  enabledCount: number;
  // Total disabled service count
  disabledCount: number;
  // Total running or ready service count
  readyCount: number;
  // Total offline service count
  offlineCount: number;
  // Total tools across enabled services
  totalTools: number;
  // Total estimated tokens across enabled services
  totalTokens: number;
}

/** Aggregate five-state counts, tool totals, and pending service names for project-scoped services */
export function summarizeProjectExclusiveServices(
  items: readonly ProjectExclusiveServiceSnapshot[],
  locale?: ResolvedLanguage,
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
    parts.push(
      formatPlural(
        runningCount,
        {
          one: translateForLocale('projects.services.summaryRunningOne', undefined, locale),
          other: translateForLocale('projects.services.summaryRunningOther', undefined, locale),
        },
        undefined,
        locale,
      ),
    );
  }
  if (readyCount > 0) {
    parts.push(
      formatPlural(
        readyCount,
        {
          one: translateForLocale('projects.services.summaryReadyOne', undefined, locale),
          other: translateForLocale('projects.services.summaryReadyOther', undefined, locale),
        },
        undefined,
        locale,
      ),
    );
  }
  if (activeCount > 0) {
    parts.push(
      formatPlural(
        totalTools,
        {
          one: translateForLocale('projects.services.toolCountOne', undefined, locale),
          other: translateForLocale('projects.services.toolCountOther', undefined, locale),
        },
        undefined,
        locale,
      ),
    );
    parts.push(formatTokensK(totalTokens));
  }
  if (unprobedNames.length > 0) {
    parts.push(
      formatPlural(
        unprobedNames.length,
        {
          one: translateForLocale('projects.services.summaryUnprobedOne', undefined, locale),
          other: translateForLocale('projects.services.summaryUnprobedOther', undefined, locale),
        },
        undefined,
        locale,
      ),
    );
  }
  if (offlineCount > 0) {
    parts.push(
      formatPlural(
        offlineCount,
        {
          one: translateForLocale('projects.services.summaryOfflineOne', undefined, locale),
          other: translateForLocale('projects.services.summaryOfflineOther', undefined, locale),
        },
        undefined,
        locale,
      ),
    );
  }
  if (disabledCount > 0) {
    parts.push(
      formatPlural(
        disabledCount,
        {
          one: translateForLocale('projects.services.summaryDisabledOne', undefined, locale),
          other: translateForLocale('projects.services.summaryDisabledOther', undefined, locale),
        },
        undefined,
        locale,
      ),
    );
  }

  return {
    text:
      parts.length > 0
        ? parts.join(' · ')
        : translateForLocale('projects.services.summaryEmpty', undefined, locale),
    unprobedNames,
    enabledCount,
    disabledCount,
    readyCount: activeCount,
    offlineCount,
    totalTools,
    totalTokens,
  };
}

/** Format the exposed tools tab title for the project detail view. */
export function formatProjectToolsTabLabel(params: {
  totalTools: number;
  enabledTools: number;
  unprobedCount: number;
}): string {
  if (params.totalTools === 0) {
    return params.unprobedCount > 0
      ? translate('projects.detail.tabToolsUnprobed')
      : translate('projects.detail.tabToolsCount', { count: 0 });
  }
  if (params.enabledTools === params.totalTools) {
    return translate('projects.detail.tabToolsCount', { count: params.totalTools });
  }
  return translate('projects.detail.tabToolsRatio', {
    enabled: params.enabledTools,
    total: params.totalTools,
  });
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

/** Check whether a preview tool is enabled against the project disabled list */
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

/** Build client-perspective selector options for tool preview */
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

/** Filter and summarize project preview tools grouped by upstream */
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
      const boundSvc = detail?.services?.find((svc) => svc.name === t.upstream);
      const resolvedIcon =
        boundSvc?.icon ??
        (t.definedIn === projectId ? detail?.manifest.upstreams?.[t.upstream]?.icon : undefined) ??
        allUpstreamIconMap[`global/${t.upstream}`] ??
        allUpstreamIconMap[`${t.definedIn}/${t.upstream}`] ??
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

/** Merge active overview clients with project session bindings */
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

/** Build upstream service item list for the project route canvas */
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
      .filter((s) => s.scope === projectId || s.projectId === projectId)
      .map((s) => [s.rawName || s.id, s]),
  );
  const previewToolByUpstream = new Map<string, string>();
  for (const t of preview?.tools || []) {
    if (t.definedIn === projectId && !previewToolByUpstream.has(t.upstream)) {
      previewToolByUpstream.set(t.upstream, t.originalName);
    }
  }
  const boundServices = resolveDetailBoundServices(detail, projectId);
  return boundServices.map((svc) => {
    const uname = svc.name;
    const udef = detail.manifest.upstreams?.[uname];
    const ovSrv = overviewServerMap.get(uname);
    const summary = upstreamStatusMap[uname];
    return {
      rawName: uname,
      name: svc.title || udef?.title || uname,
      icon: svc.icon ?? udef?.icon ?? summary?.icon ?? ovSrv?.icon ?? null,
      transport: svc.transport,
      managed: Boolean(summary?.managed || udef?.managed?.enabled || ovSrv?.managed),
      enabled: svc.enabled,
      toolCount: summary?.exposedTools ?? ovSrv?.toolCount ?? svc.exposedTools,
      sampleTool: ovSrv?.lastTool ?? previewToolByUpstream.get(uname) ?? null,
      lastLatencyMs: ovSrv?.lastLatencyMs ?? null,
      status: summary?.status ?? ovSrv?.status ?? svc.status,
    };
  });
}

/** Aggregate status snapshot for project-scoped services */
export function buildExclusiveServicesSummary(params: {
  detail: ProjectDetail | null;
  upstreamStatusMap: Record<string, UpstreamSummary>;
  overviewSnapshot: OverviewResponse | null;
  projectId: string;
  locale?: ResolvedLanguage;
}): ProjectExclusiveServicesSummary {
  const { detail, upstreamStatusMap, overviewSnapshot, projectId, locale } = params;
  if (!detail) return summarizeProjectExclusiveServices([], locale);
  const boundServices = resolveDetailBoundServices(detail, projectId);
  const snapshots: ProjectExclusiveServiceSnapshot[] = boundServices.map((svc) => {
    const uname = svc.name;
    const summary = upstreamStatusMap[uname];
    const overviewServer = overviewSnapshot?.servers?.find(
      (s) => (s.scope === projectId || s.projectId === projectId) && (s.rawName || s.id) === uname,
    );
    const isEnabled = svc.enabled;
    const runtimeStatus: UpstreamStatus = summary?.status ?? svc.status;
    const health = resolveUpstreamHealth({
      enabled: isEnabled,
      status: runtimeStatus,
      health: summary?.health ?? svc.health,
    });
    return {
      name: uname,
      enabled: isEnabled,
      health,
      toolCount: summary?.exposedTools ?? overviewServer?.toolCount ?? svc.exposedTools,
      estimatedTokens: summary?.estimatedTokens ?? overviewServer?.estimatedTokens ?? 0,
    };
  });
  return summarizeProjectExclusiveServices(snapshots, locale);
}

/** Count offline unmanaged remote upstreams within a project */
export function countOfflineProjectRemotes(
  detail: ProjectDetail | null,
  upstreamStatusMap: Record<string, UpstreamSummary>,
): number {
  if (!detail) return 0;
  let count = 0;
  const boundServices = resolveDetailBoundServices(detail, detail.id);
  for (const svc of boundServices) {
    const uname = svc.name;
    const udef = detail.manifest.upstreams?.[uname];
    const summary = upstreamStatusMap[uname];
    const runtimeStatus: UpstreamStatus = summary?.status ?? svc.status;
    if (
      isTrueOfflineRemoteUpstream({
        enabled: svc.enabled,
        managed: Boolean(summary?.managed || udef?.managed?.enabled),
        transport: svc.transport,
        status: runtimeStatus,
        health: summary?.health ?? svc.health,
      })
    ) {
      count += 1;
    }
  }
  return count;
}
