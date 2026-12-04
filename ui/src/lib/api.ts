import { fetchDesktopAdminToken, isTauriDesktop } from '@/lib/tauri';

const TOKEN_STORAGE_KEY = 'zevan_admin_token';

export type TransportKind = 'stdio' | 'http' | 'sse';
export type ShareScope = 'global' | 'project' | 'session';
export type UpstreamStatus =
  | 'running'
  | 'ready'
  | 'standby'
  | 'unprobed'
  | 'failed'
  | 'exited'
  | 'disabled';

export interface UpstreamDef {
  title?: string;
  description?: string;
  icon?: string;
  transport: TransportKind;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  share?: ShareScope;
  tools?: { allow?: string[]; deny?: string[] };
  agents?: { only?: string[] };
  startupTimeoutSec?: number;
  enabled?: boolean;
}

export interface OverviewClientScope {
  scope: string;
  label: string;
  projectId?: string | null;
}

export interface OverviewClientItem {
  id: string;
  name: string;
  clientKind?: string | null;
  tokenId?: string | null;
  tokenSuffix?: string | null;
  color: string;
  scopes: OverviewClientScope[];
  status: 'online' | 'recent' | 'idle';
  online: boolean;
  lastSeenAt?: number | null;
  lastTool?: string | null;
  lastLatencyMs?: number | null;
  accessibleServerKeys: string[];
}

export interface OverviewServerItem {
  id: string;
  scopedId?: string;
  scope: string;
  projectId?: string | null;
  projectName?: string | null;
  projectColor?: string | null;
  name: string;
  rawName: string;
  icon?: string | null;
  transport: TransportKind;
  enabled: boolean;
  toolCount: number;
  lastTool?: string | null;
  lastLatencyMs?: number | null;
  status: UpstreamStatus;
}

export interface OverviewEntryTokenSummary {
  id: string;
  name: string;
  suffix: string;
  color: string;
  agent?: string | null;
  clientKind?: string | null;
  isDefault: boolean;
  online: boolean;
}

export interface RecentCallSummary {
  clientId: string;
  clientName: string;
  clientKind?: string | null;
  serverId: string;
  toolName: string;
  durationMs: number;
  ok: boolean;
  ts: number;
  projectId?: string | null;
}

export interface OverviewResponse {
  listen: string;
  mcpBaseUrl: string;
  closeToTray?: boolean;
  entryTokenCount?: number;
  entryTokens?: OverviewEntryTokenSummary[];
  activeClients?: OverviewClientItem[];
  activeProjectIds?: string[];
  servers?: OverviewServerItem[];
  recentCall?: RecentCallSummary | null;
  global: {
    upstreamCount: number;
    defaultToolCount: number;
    toolsByAgent: Record<string, number>;
  };
  projects: Array<{
    id: string;
    name: string;
    root: string;
    description?: string | null;
    note?: string | null;
    color?: string | null;
    upstreamCount: number;
    toolCount?: number;
    toolsByAgent: Record<string, number>;
    onlineSessions: number;
  }>;
  onlineSessions: number;
  runningInstances: number;
  callsToday: { total: number; failed: number };
  callsLast7Days: { total: number; failed: number };
  pending: {
    unprobedUpstreams: Array<{ scope: string; name: string }>;
    failedInstances: Array<{
      scope: string;
      name: string;
      transport?: TransportKind;
      kind: string;
      ts: number;
      message: string;
    }>;
    unregisteredProjects: Array<{ kind: string; detail: string; count: number; lastTs: number }>;
    unmappedClientInfos: string[];
    reloadErrors: string[];
  };
}

export interface UpstreamSummary {
  scope: string;
  name: string;
  title?: string;
  description?: string | null;
  icon?: string | null;
  transport: TransportKind;
  share: ShareScope;
  enabled: boolean;
  status: UpstreamStatus;
  exposedTools: number;
  totalTools: number;
  runningInstances: number;
  calls7d: number;
  failed7d: number;
  agents?: { only?: string[] };
  definition: UpstreamDef;
}

export interface InstanceInfo {
  key: string;
  upstream: string;
  share: ShareScope;
  definedIn: string;
  transport: TransportKind;
  pid?: number | null;
  startedAt: number;
  lastUsedAt: number;
  ownerSession?: string | null;
  running: boolean;
}

export interface ToolAnnotations {
  // 只读工具标记
  readOnlyHint?: boolean;
  // 可能修改状态标记
  destructiveHint?: boolean;
  // 幂等执行标记
  idempotentHint?: boolean;
  // 开放外部环境标记
  openWorldHint?: boolean;
}

export interface UpstreamToolItem {
  originalName: string;
  exposedName: string;
  description?: string | null;
  inputSchema?: Record<string, unknown> | null;
  annotations?: ToolAnnotations | null;
  allowed: boolean;
  calls7d: number;
  failed7d: number;
}

export interface UpstreamDetail {
  scope: string;
  name: string;
  icon?: string | null;
  revision: string;
  status: UpstreamStatus;
  failure?: { kind: string; ts: number; message: string; stderrTail: string[] } | null;
  definition: UpstreamDef;
  redactedDefinition: UpstreamDef;
  catalogFetchedAt?: number | null;
  instructions?: string | null;
  instances: InstanceInfo[];
  tools: UpstreamToolItem[];
  whereUsed: {
    scope: string;
    configuredProjects: string[];
    visibleAgents: string[];
    actualCalls7d: Array<{
      project: string;
      agent: string;
      upstream: string;
      total: number;
      failed: number;
    }>;
  };
  recentErrors: CallRecord[];
}

export interface ProjectSummary {
  id: string;
  name: string;
  rawName?: string;
  root: string;
  description?: string | null;
  note?: string | null;
  color?: string | null;
  revision: string;
  upstreamCount: number;
  projectUpstreamCount: number;
  onlineSessions: number;
  entryUrl: string;
}

export interface ActiveSession {
  id: string;
  project?: string | null;
  autoMode?: boolean;
  agent: string;
  tokenName?: string | null;
  clientKind?: string | null;
  clientName: string;
  clientVersion: string;
  startedAt: number;
  lastActiveTs: number;
  hasOpenedStream: boolean;
  activeStreams: number;
  visibleTools: number;
  ownedInstances: string[];
}

export interface ProjectDetail {
  id: string;
  revision: string;
  entryUrl: string;
  manifest: {
    name: string;
    root: string;
    description?: string | null;
    note?: string | null;
    color?: string | null;
    disabledTools?: string[];
    upstreams: Record<string, UpstreamDef>;
  };
  onlineSessions: ActiveSession[];
  recentCall?: RecentCallSummary | null;
  callStats7d: Array<{
    project: string;
    agent: string;
    upstream: string;
    total: number;
    failed: number;
  }>;
  knownAgents: string[];
}

export interface ViewPreview {
  project?: string | null;
  agent: string;
  totalTools: number;
  instructions?: string | null;
  tools: Array<{
    exposedName: string;
    toolKey?: string;
    upstream: string;
    originalName: string;
    definedIn: string;
    description?: string | null;
    annotations?: ToolAnnotations | null;
    enabled?: boolean;
  }>;
}

export interface CallRecord {
  id: number;
  ts: number;
  sessionId: string;
  project: string;
  agent: string;
  clientKind?: string | null;
  upstream: string;
  tool: string;
  durationMs: number;
  status: string;
  error?: string | null;
}

export interface CallDetailRecord extends CallRecord {
  requestJson?: string | null;
  responseJson?: string | null;
  requestBytes?: number | null;
  responseBytes?: number | null;
  requestTruncated: boolean;
  responseTruncated: boolean;
}

export const GLOBAL_PROJECT_SENTINEL = '__global__';

export interface CallListQuery {
  project?: string | string[];
  client?: string | string[];
  agent?: string | string[];
  upstream?: string | string[];
  status?: string;
  since?: number;
  until?: number;
  page?: number;
  pageSize?: number;
}

export interface CallListResponse {
  items: CallRecord[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface ClearCallsResult {
  ok?: boolean;
  deleted: number;
}

export interface ImportCandidate {
  rawName: string;
  suggestedName: string;
  title?: string | null;
  suggestedScope: string;
  projectRoot?: string | null;
  sourceLabel: string;
  sourcePath: string;
  sourceModifiedAt?: number | null;
  transport: TransportKind;
  command?: string | null;
  args: string[];
  env: Record<string, string>;
  cwd?: string | null;
  url?: string | null;
  headers: Record<string, string>;
  suggestedShare: ShareScope;
  startupTimeoutSec?: number | null;
  enabled: boolean;
  fingerprint: string;
  warnings: string[];
}

export interface ScanResult {
  files: Array<{
    sourceKind: string;
    scopeHint: string;
    path: string;
    exists: boolean;
    entryCount: number;
    error?: string | null;
  }>;
  candidates: ImportCandidate[];
  conflicts: Array<{
    suggestedScope: string;
    suggestedName: string;
    hasDifference: boolean;
    sources: Array<{
      sourceLabel: string;
      sourcePath: string;
      sourceModifiedAt?: number | null;
      fingerprint: string;
      endpointSummary: string;
    }>;
  }>;
}

export interface EntryTokenItem {
  id?: string;
  name: string;
  token: string;
  suffix?: string;
  agent?: string | null;
  clientKind?: string | null;
  color?: string | null;
}

export interface UpdateEntryTokenResponse {
  ok: boolean;
  revision?: string;
  item?: {
    id: string;
    name: string;
    suffix: string;
    agent?: string | null;
    clientKind?: string | null;
    color?: string | null;
  };
}

export interface TokensResponse {
  revision: string;
  listen: string;
  mcpBaseUrl: string;
  adminToken: string;
  entryTokens: Array<{
    id: string;
    name: string;
    token: string;
    suffix: string;
    agent?: string | null;
    clientKind?: string | null;
    color: string;
  }>;
}

export interface ClientPathState {
  // 目标配置文件路径
  path: string;
  // 文件是否存在
  fileExists: boolean;
  // 是否已接入 Zevan
  zevanConfigured: boolean;
  // 可归档同名旧服务
  reusableOldMcps: string[];
}

export interface ClientSetupStatus {
  // 规范客户端标识
  client: string;
  // 是否支持一键写入
  supported: boolean;
  // 默认配置路径
  defaultPath?: string | null;
  // 白名单候选路径列表
  candidatePaths: string[];
  // 默认路径是否存在
  fileExists: boolean;
  // 是否已接入 Zevan
  zevanConfigured: boolean;
  // 可归档同名旧服务
  reusableOldMcps: string[];
  // 各候选路径探测明细
  pathStates: ClientPathState[];
}

export interface ClientsStatusResponse {
  // 网关统一入口地址
  mcpBaseUrl: string;
  // 客户端接入状态列表
  items: ClientSetupStatus[];
}

export type SnapshotKind = 'apply' | 'pre_restore';

export interface ClientConfigSnapshot {
  // 快照唯一标识
  id: string;
  // 规范客户端标识
  client: string;
  // 目标配置文件路径
  targetPath: string;
  // 相对备份文件路径
  backupFile?: string | null;
  // 写入前文件是否存在
  existedBefore: boolean;
  // 写入前内容哈希
  sha256Before?: string | null;
  // 创建时间戳毫秒
  createdAt: number;
  // 已归档旧服务列表
  archivedUpstreams: string[];
  // 写入服务键名
  serverKey: string;
  // 快照生成来源
  kind: SnapshotKind;
  // 是否与当前磁盘一致
  matchesCurrent?: boolean;
}

export interface SnapshotContentResponse {
  // 快照唯一标识
  id: string;
  // 规范客户端标识
  client: string;
  // 目标配置文件路径
  targetPath: string;
  // 快照生成来源
  kind: SnapshotKind;
  // 写入前文件是否存在
  existedBefore: boolean;
  // 是否与当前磁盘一致
  matchesCurrent: boolean;
  // 创建时间戳毫秒
  createdAt: number;
  // 已归档旧服务列表
  archivedUpstreams: string[];
  // 快照备份文本内容
  snapshotContent?: string | null;
  // 当前磁盘文本内容
  currentContent?: string | null;
  // 首次创建回退预期文本
  restoredPreviewContent?: string | null;
  // 快照原始字节数
  snapshotBytes: number;
  // 当前磁盘原始字节数
  currentBytes: number;
  // 是否发生长度截断
  truncated: boolean;
  // 是否包含二进制内容
  binary: boolean;
}

export interface DeleteSnapshotsResult {
  // 执行是否成功
  ok?: boolean;
  // 已删除快照数量
  deletedCount: number;
  // 单条删除快照标识
  id?: string | null;
}

export interface ApplyClientPayload {
  // 入口令牌标识
  tokenId?: string;
  // 入口令牌名称
  tokenName?: string;
  // 目标配置文件路径
  targetPath?: string;
  // 勾选归档旧服务
  archiveUpstreams?: string[];
}

export interface ApplyClientResult {
  // 执行是否成功
  ok: boolean;
  // 规范客户端标识
  client: string;
  // 实际写入路径
  targetPath: string;
  // 写入前快照记录
  snapshot?: ClientConfigSnapshot | null;
  // 是否已接入 Zevan
  zevanConfigured: boolean;
  // 本次归档旧服务
  archivedUpstreams: string[];
  // 配置无变化时跳过写入
  unchanged?: boolean;
}

export interface PreviewClientResult {
  // 执行是否成功
  ok: boolean;
  // 规范客户端标识
  client: string;
  // 目标配置文件路径
  targetPath: string;
  // 目标文件是否存在
  fileExists: boolean;
  // 是否已接入 Zevan
  zevanConfigured: boolean;
  // 磁盘配置是否已是最新
  upToDate: boolean;
  // 当前文件可归档旧服务
  reusableOldMcps: string[];
}

export interface RestoreSnapshotResult {
  // 执行是否成功
  ok: boolean;
  // 已恢复快照标识
  restoredId: string;
  // 规范客户端标识
  client: string;
  // 目标配置文件路径
  targetPath: string;
  // 是否删除了新建文件
  removedFile: boolean;
  // 恢复前安全快照标识
  preRestoreSnapshotId?: string | null;
  // 是否原本一致跳过
  alreadyMatched?: boolean;
  // 是否复用已有保护快照
  reusedExistingBackup?: boolean;
  // 是否新写入保护快照
  backupCreated?: boolean;
}

/** 获取全部预设客户端一键接入探测状态 */
export function fetchClientsStatus(): Promise<ClientsStatusResponse> {
  return apiRequest<ClientsStatusResponse>('/clients/status');
}

/** 只读预检指定客户端网关接入配置 */
export function previewClientSetup(
  client: string,
  payload: ApplyClientPayload,
): Promise<PreviewClientResult> {
  return apiRequest<PreviewClientResult>(`/clients/${encodeURIComponent(client)}/preview`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/** 一键写入指定客户端网关接入配置 */
export function applyClientSetup(
  client: string,
  payload: ApplyClientPayload,
): Promise<ApplyClientResult> {
  return apiRequest<ApplyClientResult>(`/clients/${encodeURIComponent(client)}/apply`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/** 查询客户端配置备份快照列表 */
export function fetchClientSnapshots(client?: string): Promise<{ items: ClientConfigSnapshot[] }> {
  const qs = client ? `?client=${encodeURIComponent(client)}` : '';
  return apiRequest<{ items: ClientConfigSnapshot[] }>(`/clients/snapshots${qs}`);
}

/** 读取单条快照内容与当前磁盘对比数据 */
export function fetchClientSnapshotContent(snapshotId: string): Promise<SnapshotContentResponse> {
  return apiRequest<SnapshotContentResponse>(
    `/clients/snapshots/${encodeURIComponent(snapshotId)}/content`,
  );
}

/** 删除单条客户端配置快照 */
export function deleteClientSnapshot(snapshotId: string): Promise<DeleteSnapshotsResult> {
  return apiRequest<DeleteSnapshotsResult>(`/clients/snapshots/${encodeURIComponent(snapshotId)}`, {
    method: 'DELETE',
  });
}

/** 清空全部或指定客户端配置快照 */
export function clearClientSnapshots(client?: string): Promise<DeleteSnapshotsResult> {
  const qs = client ? `?client=${encodeURIComponent(client)}` : '';
  return apiRequest<DeleteSnapshotsResult>(`/clients/snapshots${qs}`, {
    method: 'DELETE',
  });
}

/** 按快照标识执行客户端配置回退 */
export function restoreClientSnapshot(snapshotId: string): Promise<RestoreSnapshotResult> {
  return apiRequest<RestoreSnapshotResult>(
    `/clients/snapshots/${encodeURIComponent(snapshotId)}/restore`,
    { method: 'POST' },
  );
}

export type GatewayEvent =
  | {
      type: 'session_connected';
      sessionId: string;
      clientId: string;
      clientName: string;
      tokenId?: string | null;
      projectId?: string | null;
      ts: number;
    }
  | {
      type: 'session_disconnected';
      sessionId: string;
      clientId: string;
      clientName: string;
      tokenId?: string | null;
      projectId?: string | null;
      reason: string;
      ts: number;
    }
  | {
      type: 'call_started';
      callId: string;
      clientId: string;
      clientName: string;
      tokenId?: string | null;
      serverId: string;
      toolName: string;
      projectId?: string | null;
      ts: number;
    }
  | {
      type: 'call_finished';
      callId: string;
      clientId: string;
      clientName: string;
      serverId: string;
      toolName: string;
      ok: boolean;
      durationMs: number;
      ts: number;
    }
  | {
      type: 'call_blocked';
      clientId: string;
      clientName: string;
      tokenId?: string | null;
      serverId?: string | null;
      toolName: string;
      reason: string;
      ts: number;
    }
  | {
      type: 'upstream_status_changed';
      scope: string;
      name: string;
      status: UpstreamStatus;
      ts: number;
    };

export interface AppConfig {
  listen: string;
  adminToken: string;
  entryTokens: EntryTokenItem[];
  agents: Record<string, { clientNames: string[] }>;
  toolNameBudget: number;
  idleStopMinutes: number;
  sessionIdleMinutes: number;
  callLogRetentionDays: number;
  recordCallPayloads: boolean;
  closeToTray: boolean;
  // 启动时自动检查更新开关
  autoCheckUpdates: boolean;
}

export interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  reason?: string | null;
}

export interface SettingsResponse {
  revision: string;
  dataDir: string;
  // 当前服务端版本号
  version?: string;
  // 官方开源仓库地址
  repositoryUrl?: string;
  config: AppConfig;
  seenClientNames: string[];
  autostart?: AutostartStatus;
}

export interface TestConnectionResult {
  ok: boolean;
  durationMs: number;
  serverInfo?: { name: string; version: string } | null;
  instructions?: string | null;
  tools: Array<{ name: string; description?: string }>;
  stderrTail: string[];
  error?: string | null;
}

export interface RecheckOfflineResult {
  checked: number;
  recovered: number;
  stillFailed: number;
}

export interface PlaygroundContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  description?: string;
  resource?: {
    uri?: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  };
  [key: string]: unknown;
}

export interface CallUpstreamToolPayload {
  toolName: string;
  arguments: Record<string, unknown>;
}

export interface CallUpstreamToolResult {
  ok: boolean;
  isError: boolean;
  durationMs: number;
  content: PlaygroundContentBlock[];
  structuredContent?: unknown;
  error?: string | null;
}

export type BackupMode = 'merge' | 'overwrite';

export interface BackupBundle {
  // 配置包版本号
  schemaVersion: number;
  // 导出时间文本
  exportedAt: string;
  // 敏感字段脱敏标记
  redacted: boolean;
  // 全局上游配置清单
  global: {
    upstreams: Record<string, UpstreamDef>;
  };
  // 项目配置映射表
  projects: Record<
    string,
    {
      name: string;
      root: string;
      description?: string | null;
      note?: string | null;
      color?: string | null;
      disabledTools?: string[];
      upstreams: Record<string, UpstreamDef>;
    }
  >;
}

export interface BackupDiffBucket {
  // 新增名称列表
  added: string[];
  // 覆盖名称列表
  overwritten: string[];
  // 跳过名称列表
  skipped: string[];
}

export interface BackupPreviewResult {
  // 导入合并模式
  mode: BackupMode;
  // 全局服务差异
  global: BackupDiffBucket;
  // 项目配置差异
  projects: BackupDiffBucket;
  // 项目专属服务差异
  projectUpstreams: BackupDiffBucket;
  // 脱敏占位符总数
  redactedFieldCount: number;
  // 风险提示列表
  warnings: string[];
}

export interface BackupImportResult {
  // 执行成功标记
  ok: boolean;
  // 导入合并模式
  mode: BackupMode;
  // 快照备份相对目录
  backupDir: string;
  // 全局服务变更
  global: BackupDiffBucket;
  // 项目配置变更
  projects: BackupDiffBucket;
  // 项目专属服务变更
  projectUpstreams: BackupDiffBucket;
  // 触发异步探测数量
  probedCount: number;
}

/**
 * 从 URL `#token=<管理令牌>` 提取令牌写入 sessionStorage 并立即清除 URL hash 片段
 */
export function bootstrapTokenFromHash(): void {
  const hash = window.location.hash || '';
  if (hash.startsWith('#token=')) {
    const token = decodeURIComponent(hash.slice('#token='.length)).trim();
    if (token) {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    }
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
}

export function getAdminToken(): string {
  return sessionStorage.getItem(TOKEN_STORAGE_KEY) || '';
}

export function setAdminToken(token: string): void {
  sessionStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
}

export class UnauthorizedError extends Error {
  constructor(message = '管理令牌缺失或无效') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

/** 带管理令牌发请求并重试401 */
async function fetchWithAdminAuth(
  url: string,
  buildInit: (token: string) => RequestInit,
): Promise<Response> {
  // 读取当前管理令牌
  let token = await resolveAdminToken();
  let resp = await fetch(url, buildInit(token));

  // 桌面端令牌失效时刷新重试
  if (resp.status === 401 && isTauriDesktop()) {
    const refreshedToken = await fetchDesktopAdminToken();
    if (refreshedToken && refreshedToken !== token) {
      setAdminToken(refreshedToken);
      token = refreshedToken;
      resp = await fetch(url, buildInit(token));
    }
  }
  return resp;
}

/** 发起管理面 JSON 请求 */
export async function apiRequest<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const resp = await fetchWithAdminAuth(`/api/v1${path}`, (token) => {
    const headers = new Headers(init.headers || {});
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return {
      ...init,
      headers,
    };
  });

  if (resp.status === 401) {
    throw new UnauthorizedError();
  }

  const text = await resp.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }

  if (!resp.ok) {
    const errMsg =
      typeof data === 'object' && data !== null && 'error' in data && typeof data.error === 'string'
        ? data.error
        : undefined;
    throw new Error(errMsg || `请求失败 (HTTP ${resp.status})`);
  }
  return data as T;
}

export interface UpdateSettingsResult {
  ok: boolean;
  revision: string;
  restartRequired: boolean;
}

/**
 * 读取全局运行设置与当前配置版本号
 */
export function getSettings(): Promise<SettingsResponse> {
  return apiRequest<SettingsResponse>('/settings');
}

/**
 * 更新全局运行设置并触发后端热重载
 */
export function updateSettings(payload: {
  revision?: string;
  config: AppConfig;
}): Promise<UpdateSettingsResult> {
  return apiRequest<UpdateSettingsResult>('/settings', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

/** 归一化项目筛选值为后端契约标识 */
export function normalizeCallProjectQueryValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (
    trimmed === GLOBAL_PROJECT_SENTINEL ||
    trimmed === '全局' ||
    trimmed.toLowerCase() === 'global'
  ) {
    return GLOBAL_PROJECT_SENTINEL;
  }
  return trimmed;
}

/** 追加去重后的单值或多值查询参数 */
function appendMultiQueryParam(
  qs: URLSearchParams,
  key: string,
  raw: string | string[] | undefined,
  transform?: (val: string) => string,
): void {
  if (raw === undefined) return;
  const values = Array.isArray(raw) ? raw : [raw];
  const seen = new Set<string>();
  for (const item of values) {
    const clean = item.trim();
    if (!clean) continue;
    const mapped = transform ? transform(clean) : clean;
    if (!mapped || seen.has(mapped)) continue;
    seen.add(mapped);
    qs.append(key, mapped);
  }
}

/** 构建调用日志列表查询参数 */
export function buildCallListSearchParams(query: CallListQuery = {}): URLSearchParams {
  const qs = new URLSearchParams();
  appendMultiQueryParam(qs, 'project', query.project, normalizeCallProjectQueryValue);
  appendMultiQueryParam(qs, 'client', query.client ?? query.agent);
  appendMultiQueryParam(qs, 'upstream', query.upstream);
  if (query.status && query.status !== 'all') qs.set('status', query.status);
  if (typeof query.since === 'number' && Number.isFinite(query.since)) {
    qs.set('since', String(query.since));
  }
  if (typeof query.until === 'number' && Number.isFinite(query.until)) {
    qs.set('until', String(query.until));
  }
  if (typeof query.page === 'number' && Number.isFinite(query.page)) {
    qs.set('page', String(Math.max(1, Math.floor(query.page))));
  }
  if (typeof query.pageSize === 'number' && Number.isFinite(query.pageSize)) {
    qs.set('pageSize', String(Math.max(1, Math.floor(query.pageSize))));
  }
  return qs;
}

/**
 * 分页查询脱敏调用日志列表及筛选总数
 */
export function listCalls(query: CallListQuery = {}): Promise<CallListResponse> {
  const suffix = buildCallListSearchParams(query).toString();
  return apiRequest<CallListResponse>(suffix ? `/calls?${suffix}` : '/calls');
}

/**
 * 清空 SQLite `calls` 表，不影响配置与连接
 */
export function clearCallLogs(): Promise<ClearCallsResult> {
  return apiRequest<ClearCallsResult>('/calls', { method: 'DELETE' });
}

/**
 * 切换系统开机自启开关并返回真实注册状态
 */
export function updateAutostart(enabled: boolean): Promise<{ ok: boolean } & AutostartStatus> {
  return apiRequest<{ ok: boolean } & AutostartStatus>('/settings/autostart', {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
  });
}

/**
 * 按 ID 拉取单条调用日志详情及脱敏截断载荷
 */
export function getCallDetail(id: number): Promise<CallDetailRecord> {
  return apiRequest<CallDetailRecord>(`/calls/${id}`);
}

export interface RecheckOfflineOptions {
  /** 指定重检作用域 */
  scope?: string;
  /** 仅重检全局与活跃项目 */
  activeOnly?: boolean;
}

/** 手动重检离线远程服务 */
export function recheckOfflineUpstreams(
  scopeOrOptions?: string | RecheckOfflineOptions,
): Promise<RecheckOfflineResult> {
  const opts: RecheckOfflineOptions =
    typeof scopeOrOptions === 'string' ? { scope: scopeOrOptions } : (scopeOrOptions ?? {});
  const cleanScope = opts.scope?.trim();
  const payload: Record<string, unknown> = {};
  if (cleanScope && cleanScope !== 'all') {
    payload.scope = cleanScope;
  }
  if (opts.activeOnly) {
    payload.activeOnly = true;
  }
  return apiRequest<RecheckOfflineResult>('/upstreams/recheck-offline', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * 向指定上游发起单工具试运行，豁免工具白名单
 */
export function callUpstreamTool(
  scope: string,
  name: string,
  payload: CallUpstreamToolPayload,
): Promise<CallUpstreamToolResult> {
  return apiRequest<CallUpstreamToolResult>(
    `/upstreams/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/tools/call`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
}

/** 导出网关配置包 */
export function exportBackup(redact = true): Promise<BackupBundle> {
  return apiRequest<BackupBundle>(`/backup/export?redact=${redact ? 'true' : 'false'}`);
}

/** 预检配置包导入差异 */
export function previewBackup(
  backup: unknown,
  mode: BackupMode = 'merge',
): Promise<BackupPreviewResult> {
  return apiRequest<BackupPreviewResult>('/backup/preview', {
    method: 'POST',
    body: JSON.stringify({ backup, mode }),
  });
}

/** 执行配置包导入落盘 */
export function importBackup(
  backup: unknown,
  mode: BackupMode = 'merge',
): Promise<BackupImportResult> {
  return apiRequest<BackupImportResult>('/backup/import', {
    method: 'POST',
    body: JSON.stringify({ backup, mode }),
  });
}

/**
 * 获取当前有效管理令牌，支持桌面端自动拉取
 */
export async function resolveAdminToken(): Promise<string> {
  let token = getAdminToken();
  if (!token && isTauriDesktop()) {
    const desktopToken = await fetchDesktopAdminToken();
    if (desktopToken) {
      setAdminToken(desktopToken);
      token = desktopToken;
    }
  }
  return token;
}

/**
 * 通过 `fetch` 与 `ReadableStream` 携带 `Authorization: Bearer` 订阅 `/api/v1/events` SSE 事件流
 * 管理令牌仅走请求头，支持退避重连与 AbortController 清理
 */
export function subscribeGatewayEvents(
  onEvent: (event: GatewayEvent) => void,
  onStatus?: (connected: boolean) => void,
): () => void {
  const controller = new AbortController();
  let stopped = false;
  let retryDelay = 1000;

  const connectLoop = async () => {
    while (!stopped && !controller.signal.aborted) {
      try {
        const resp = await fetchWithAdminAuth('/api/v1/events', (tk) => {
          const headers = new Headers({ Accept: 'text/event-stream' });
          if (tk) {
            headers.set('Authorization', `Bearer ${tk}`);
          }
          return {
            method: 'GET',
            headers,
            signal: controller.signal,
            cache: 'no-store',
          };
        });

        if (!resp.ok || !resp.body) {
          onStatus?.(false);
          throw new Error(`SSE HTTP ${resp.status}`);
        }

        retryDelay = 1000;
        onStatus?.(true);

        const reader = resp.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';

        while (!stopped && !controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

          let boundary = buffer.indexOf('\n\n');
          while (boundary !== -1) {
            const rawFrame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const dataLines: string[] = [];
            for (const line of rawFrame.split('\n')) {
              if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
              }
            }
            if (dataLines.length > 0) {
              try {
                const parsed = JSON.parse(dataLines.join('\n')) as GatewayEvent;
                if (parsed && typeof parsed.type === 'string') {
                  onEvent(parsed);
                }
              } catch {
                // 忽略非 JSON 心跳或无效帧
              }
            }
            boundary = buffer.indexOf('\n\n');
          }
        }
      } catch {
        if (stopped || controller.signal.aborted) break;
      }

      onStatus?.(false);
      if (stopped || controller.signal.aborted) break;
      await new Promise((resolve) => {
        const timer = window.setTimeout(resolve, retryDelay);
        controller.signal.addEventListener(
          'abort',
          () => {
            window.clearTimeout(timer);
            resolve(undefined);
          },
          { once: true },
        );
      });
      retryDelay = Math.min(retryDelay * 1.6, 10000);
    }
  };

  void connectLoop();

  return () => {
    stopped = true;
    controller.abort();
    onStatus?.(false);
  };
}
