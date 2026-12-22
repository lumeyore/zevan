import type {
  OverviewClientItem,
  OverviewResponse,
  OverviewServerItem,
  ProjectSummary,
  RemoteBackupConfig,
  UpstreamSummary,
} from '@/lib/api';

type LifecycleStateView = UpstreamSummary['lifecycle'];

export function makeLifecycle(overrides: Partial<LifecycleStateView> = {}): LifecycleStateView {
  return {
    state: 'stopped',
    managed: false,
    sleepPolicy: 'on_demand',
    idleSleepSec: 600,
    pid: null,
    containerName: null,
    memoryBytes: null,
    lastActiveAt: null,
    startedAt: null,
    restartCount: 0,
    lastError: null,
    ...overrides,
  };
}

export function makeUpstreamSummary(overrides: Partial<UpstreamSummary> = {}): UpstreamSummary {
  const scope = overrides.scope ?? 'global';
  const name = overrides.name ?? 'demo';
  const transport = overrides.transport ?? 'stdio';
  const projectScope =
    overrides.projectScope ??
    (scope !== 'global'
      ? { mode: 'selected' as const, projects: [scope] }
      : { mode: 'all' as const, projects: [] });
  return {
    serviceId: `${scope}/${name}`,
    scope,
    name,
    title: name,
    description: null,
    icon: null,
    transport,
    share: 'global',
    enabled: true,
    managed: false,
    sleepPolicy: 'on_demand',
    idleSleepSec: 600,
    status: 'unprobed',
    health: 'unprobed',
    lifecycle: makeLifecycle(),
    exposedTools: 0,
    totalTools: 0,
    estimatedTokens: 0,
    originalEstimatedTokens: 0,
    runningInstances: 0,
    calls7d: 0,
    failed7d: 0,
    agents: {},
    projectScope,
    definition:
      transport === 'stdio'
        ? { transport: 'stdio', command: 'npx', enabled: overrides.enabled ?? true }
        : { transport, url: 'http://127.0.0.1:9000/mcp', enabled: overrides.enabled ?? true },
    ...overrides,
  };
}

export function makeProjectSummary(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  const id = overrides.id ?? 'alpha';
  const name = overrides.name ?? 'Alpha Studio';
  return {
    id,
    name,
    rawName: name,
    root: `D:/Workspaces/${id}`,
    rootExists: true,
    note: null,
    color: '#2CAF42',
    revision: `rev-${id}`,
    entryUrl: `http://127.0.0.1:18765/gateway?project=${id}`,
    upstreamCount: 0,
    projectUpstreamCount: 0,
    serviceNames: [],
    onlineSessions: 0,
    ...overrides,
  };
}

export function makeOverviewClient(
  overrides: Partial<OverviewClientItem> = {},
): OverviewClientItem {
  return {
    id: 'cli-1',
    name: 'Claude Code',
    clientKind: 'claude-code',
    tokenId: 'default',
    color: '#10b981',
    scopes: [{ scope: 'global', label: '全局', projectId: null }],
    status: 'online',
    online: true,
    lastLatencyMs: null,
    lastSeenAt: 1700000000,
    accessibleServerKeys: [],
    ...overrides,
  };
}

export function makeOverviewServer(
  overrides: Partial<OverviewServerItem> = {},
): OverviewServerItem {
  const status = overrides.status ?? 'ready';
  const scope = overrides.scope ?? 'global';
  const id = overrides.id ?? 'cua-driver';
  const projectScope =
    overrides.projectScope ??
    (scope !== 'global'
      ? { mode: 'selected' as const, projects: [scope] }
      : { mode: 'all' as const, projects: [] });
  return {
    id,
    scopedId: `${scope}/${id}`,
    scope,
    projectId: scope === 'global' ? null : scope,
    projectName: null,
    projectColor: null,
    name: id,
    rawName: id,
    icon: null,
    transport: 'stdio',
    enabled: true,
    managed: false,
    sleepPolicy: 'on_demand',
    projectScope,
    toolCount: 42,
    estimatedTokens: 0,
    lastTool: null,
    lastLatencyMs: status === 'running' ? 68 : null,
    status,
    health: status === 'running' ? 'running' : 'ready',
    lifecycle: makeLifecycle({ state: status === 'running' ? 'running' : 'stopped' }),
    ...overrides,
  };
}

export function makeEmptyOverview(overrides: Partial<OverviewResponse> = {}): OverviewResponse {
  return {
    listen: '127.0.0.1:18765',
    mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
    closeToTray: true,
    freezeSessionTools: false,
    frozenPendingSessions: 0,
    onDemandToolDiscovery: false,
    selfMemoryBytes: null,
    entryTokenCount: 0,
    entryTokens: [],
    activeClients: [],
    activeProjectIds: [],
    servers: [],
    tokenSummary: { globalEnabledTokens: 0, projectEnabledTokens: 0, totalEnabledTokens: 0 },
    recentCall: null,
    global: { upstreamCount: 0, defaultToolCount: 0, toolsByAgent: {} },
    projects: [],
    onlineSessions: 0,
    runningInstances: 0,
    callsToday: { total: 0, failed: 0 },
    callsLast7Days: { total: 0, failed: 0 },
    pending: {
      unprobedUpstreams: [],
      failedInstances: [],
      unregisteredProjects: [],
      unmappedClientInfos: [],
      reloadErrors: [],
      compatibilityNotices: [],
    },
    ...overrides,
  };
}

export function makeRemoteBackupConfig(
  overrides: Partial<RemoteBackupConfig> = {},
): RemoteBackupConfig {
  return {
    enabled: false,
    provider: 'webdav',
    schedule: 'off',
    autoSyncEnabled: false,
    autoSyncDebounceMinutes: 5,
    scheduleEnabled: false,
    scheduleKind: 'daily',
    scheduleTime: '02:00',
    scheduleWeekday: 7,
    scheduleIntervalHours: 12,
    keepCount: 10,
    includeSkills: false,
    maxUploadMb: 128,
    skipSkillOverMb: null,
    encrypt: false,
    redactSecrets: true,
    webdav: { url: '', username: '', basePath: '' },
    s3: { endpoint: '', region: '', bucket: '', prefix: '', accessKeyId: '', pathStyle: false },
    github: { owner: '', repo: '', branch: 'main', path: '' },
    lastBackupAt: null,
    lastBackupError: null,
    ...overrides,
  };
}
