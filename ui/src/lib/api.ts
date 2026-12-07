import { resetCacheProtectionState } from '@/lib/cache-protection';
import {
  buildCallListSearchParams,
  type CallListQuery,
  GLOBAL_PROJECT_SENTINEL,
  normalizeCallProjectQueryValue,
} from '@/lib/call-query';
import type * as G from '@/lib/generated';
import { clearPageCache } from '@/lib/page-cache';
import { fetchDesktopAdminToken, isTauriDesktop } from '@/lib/tauri';

export type * from '@/lib/generated';
export {
  buildCallListSearchParams,
  type CallListQuery,
  GLOBAL_PROJECT_SENTINEL,
  normalizeCallProjectQueryValue,
};

export type PlaygroundContentBlock = G.CallUpstreamToolResult['content'][number];
export type SnapshotContentResponse = G.SnapshotContentView;
export type EntryTokenItem = G.EntryTokenDetail;

const TOKEN_STORAGE_KEY = 'zevan_admin_token';

/** 从 URL `#token=<管理令牌>` 提取令牌写入 sessionStorage 并清除 hash */
export function bootstrapTokenFromHash(): void {
  const hash = window.location.hash || '';
  if (hash.startsWith('#token=')) {
    const token = decodeURIComponent(hash.slice('#token='.length)).trim();
    if (token) setAdminToken(token);
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
}

export function getAdminToken(): string {
  return sessionStorage.getItem(TOKEN_STORAGE_KEY) || '';
}

export function setAdminToken(token: string): void {
  const next = token.trim();
  if (next !== getAdminToken()) clearPageCache();
  sessionStorage.setItem(TOKEN_STORAGE_KEY, next);
}

export function clearAdminToken(): void {
  sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  clearPageCache();
  resetCacheProtectionState();
}

export class UnauthorizedError extends Error {
  constructor(message = '管理令牌缺失或无效') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export class ApiError extends Error {
  status: number;
  code?: G.ErrorCode | string;
  requestId?: string;

  constructor(message: string, status: number, code?: G.ErrorCode | string, requestId?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

/** 带管理令牌发请求并重试401 */
async function fetchWithAdminAuth(
  url: string,
  buildInit: (token: string) => RequestInit,
): Promise<Response> {
  let token = await resolveAdminToken();
  let resp = await fetch(url, buildInit(token));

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

/** 内部管理面 JSON 请求通道，不对外暴露裸路径入口 */
async function apiRequest<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const resp = await fetchWithAdminAuth(`/api/v1${path}`, (token) => {
    const headers = new Headers(init.headers || {});
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return { ...init, headers };
  });

  if (resp.status === 401) {
    clearPageCache();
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
    const obj =
      typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : null;
    const msg = typeof obj?.error === 'string' ? obj.error : undefined;
    const code = typeof obj?.code === 'string' ? obj.code : undefined;
    const reqId =
      typeof obj?.requestId === 'string'
        ? obj.requestId
        : (resp.headers.get('X-Zevan-Request-Id') ?? undefined);
    throw new ApiError(msg || `请求失败 (HTTP ${resp.status})`, resp.status, code, reqId);
  }
  return data as T;
}

/** 发送带 JSON 载荷的写请求 */
function sendJson<T>(
  path: string,
  method: 'POST' | 'PUT' | 'PATCH',
  payload?: unknown,
): Promise<T> {
  return apiRequest<T>(path, {
    method,
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
}

/** 发送带可选 revision 查询参数的删除请求 */
function deleteWithRevision<T>(path: string, revision?: string): Promise<T> {
  const qs = revision ? `?revision=${encodeURIComponent(revision)}` : '';
  return apiRequest<T>(`${path}${qs}`, { method: 'DELETE' });
}

/** 构造编码后的上游服务路径 */
function upstreamPath(scope: string, name: string, suffix = ''): string {
  return `/upstreams/${encodeURIComponent(scope)}/${encodeURIComponent(name)}${suffix}`;
}

/** 构造编码后的单工具覆写路径 */
function toolOverridePath(scope: string, name: string, toolName: string, suffix = ''): string {
  return `${upstreamPath(scope, name, '/tools')}/${encodeURIComponent(toolName)}/overrides${suffix}`;
}

/** 查询网关总览快照 */
export function fetchOverview(): Promise<G.OverviewResponse> {
  return apiRequest<G.OverviewResponse>('/overview');
}

/** 轻量查询网关主进程与运行中上游的实时内存占用 */
export function fetchRuntimeMemory(): Promise<G.RuntimeMemoryResponse> {
  return apiRequest<G.RuntimeMemoryResponse>('/runtime/memory');
}

/** 查询访问令牌管理列表 */
export function fetchTokens(): Promise<G.TokensResponse> {
  return apiRequest<G.TokensResponse>('/tokens');
}

/** 创建入口令牌 */
export function createEntryToken(
  payload: G.CreateEntryTokenPayload,
): Promise<G.CreateEntryTokenResponse> {
  return sendJson<G.CreateEntryTokenResponse>('/tokens/entry', 'POST', payload);
}

/** 更新入口令牌属性 */
export function updateEntryToken(
  entryId: string,
  payload: G.UpdateEntryTokenPayload,
): Promise<G.UpdateEntryTokenResponse> {
  return sendJson(`/tokens/entry/${encodeURIComponent(entryId)}`, 'PATCH', payload);
}

/** 删除入口令牌 */
export function deleteEntryToken(
  entryId: string,
  revision?: string,
): Promise<G.DeleteEntryTokenResponse> {
  return deleteWithRevision(`/tokens/entry/${encodeURIComponent(entryId)}`, revision);
}

/** 轮换管理令牌或指定入口令牌 */
export function rotateToken(payload: G.RotateTokenPayload): Promise<G.RotateTokenResponse> {
  return sendJson<G.RotateTokenResponse>('/settings/rotate-token', 'POST', payload);
}

/** 读取全局运行设置与当前配置版本号 */
export function getSettings(): Promise<G.SettingsResponse> {
  return apiRequest<G.SettingsResponse>('/settings');
}

/** 更新全局运行设置并触发后端热重载 */
export function updateSettings(payload: G.UpdateSettingsPayload): Promise<G.UpdateSettingsResult> {
  return sendJson<G.UpdateSettingsResult>('/settings', 'PUT', payload);
}

/** 切换系统开机自启开关并返回真实注册状态 */
export function updateAutostart(enabled: boolean): Promise<G.UpdateAutostartResponse> {
  return sendJson<G.UpdateAutostartResponse>('/settings/autostart', 'PUT', { enabled });
}

/** 获取全部预设客户端一键接入探测状态 */
export function fetchClientsStatus(): Promise<G.ClientsStatusResponse> {
  return apiRequest<G.ClientsStatusResponse>('/clients/status');
}

/** 只读预检指定客户端网关接入配置 */
export function previewClientSetup(
  client: string,
  payload: G.ApplyClientPayload,
): Promise<G.PreviewClientResult> {
  return sendJson<G.PreviewClientResult>(
    `/clients/${encodeURIComponent(client)}/preview`,
    'POST',
    payload,
  );
}

/** 一键写入指定客户端网关接入配置 */
export function applyClientSetup(
  client: string,
  payload: G.ApplyClientPayload,
): Promise<G.ApplyClientResult> {
  return sendJson<G.ApplyClientResult>(
    `/clients/${encodeURIComponent(client)}/apply`,
    'POST',
    payload,
  );
}

/** 查询客户端配置备份快照列表 */
export function fetchClientSnapshots(client?: string): Promise<G.ClientSnapshotsListResponse> {
  const qs = client ? `?client=${encodeURIComponent(client)}` : '';
  return apiRequest<G.ClientSnapshotsListResponse>(`/clients/snapshots${qs}`);
}

/** 读取单条快照内容与当前磁盘对比数据 */
export function fetchClientSnapshotContent(
  snapshotId: string,
  includeSecrets = false,
): Promise<SnapshotContentResponse> {
  const qs = includeSecrets ? '?includeSecrets=true' : '';
  return apiRequest<SnapshotContentResponse>(
    `/clients/snapshots/${encodeURIComponent(snapshotId)}/content${qs}`,
  );
}

/** 删除单条客户端配置快照 */
export function deleteClientSnapshot(snapshotId: string): Promise<G.DeleteSnapshotsResult> {
  return deleteWithRevision(`/clients/snapshots/${encodeURIComponent(snapshotId)}`);
}

/** 清空全部或指定客户端配置快照 */
export function clearClientSnapshots(client?: string): Promise<G.DeleteSnapshotsResult> {
  const qs = client ? `?client=${encodeURIComponent(client)}` : '';
  return deleteWithRevision(`/clients/snapshots${qs}`);
}

/** 按快照标识执行客户端配置回退 */
export function restoreClientSnapshot(snapshotId: string): Promise<G.RestoreSnapshotResult> {
  return sendJson<G.RestoreSnapshotResult>(
    `/clients/snapshots/${encodeURIComponent(snapshotId)}/restore`,
    'POST',
  );
}

/** 查询全部上游服务摘要列表 */
export function listUpstreams(clientId?: string): Promise<G.UpstreamsListResponse> {
  const qs = clientId ? `?clientId=${encodeURIComponent(clientId)}` : '';
  return apiRequest<G.UpstreamsListResponse>(`/upstreams${qs}`);
}

/** 查询单个上游服务详情 */
export function fetchUpstreamDetail(
  scope: string,
  name: string,
  clientId?: string,
): Promise<G.UpstreamDetail> {
  const qs = clientId ? `?clientId=${encodeURIComponent(clientId)}` : '';
  return apiRequest<G.UpstreamDetail>(upstreamPath(scope, name, qs));
}

/** 创建上游服务定义 */
export function createUpstream(payload: G.UpsertUpstreamPayload): Promise<G.SaveUpstreamResponse> {
  return sendJson<G.SaveUpstreamResponse>('/upstreams', 'POST', payload);
}

/** 更新上游服务定义 */
export function updateUpstream(
  scope: string,
  name: string,
  payload: G.UpsertUpstreamPayload,
): Promise<G.SaveUpstreamResponse> {
  return sendJson<G.SaveUpstreamResponse>(upstreamPath(scope, name), 'PUT', payload);
}

/** 删除上游服务定义 */
export function deleteUpstream(
  scope: string,
  name: string,
  revision?: string,
): Promise<G.DeleteUpstreamResponse> {
  return deleteWithRevision<G.DeleteUpstreamResponse>(upstreamPath(scope, name), revision);
}

/** 测试上游服务连通性并刷新工具目录 */
export function testUpstreamConnection(
  payload: G.TestUpstreamPayload,
): Promise<G.TestConnectionResult> {
  return sendJson<G.TestConnectionResult>('/upstreams/test', 'POST', payload);
}

/** 停止指定运行中的上游实例 */
export function stopUpstreamInstance(payload: G.StopInstancePayload): Promise<G.OkResponse> {
  return sendJson<G.OkResponse>('/instances/stop', 'POST', payload);
}

/** 查询已登记项目列表 */
export function listProjects(): Promise<G.ProjectsListResponse> {
  return apiRequest<G.ProjectsListResponse>('/projects');
}

/** 创建项目配置清单 */
export function createProject(payload: G.CreateProjectPayload): Promise<G.ProjectMutationResponse> {
  return sendJson<G.ProjectMutationResponse>('/projects', 'POST', payload);
}

/** 查询单个项目详情 */
export function fetchProjectDetail(projectId: string): Promise<G.ProjectDetail> {
  return apiRequest<G.ProjectDetail>(`/projects/${encodeURIComponent(projectId)}`);
}

/** 更新或重命名项目配置 */
export function updateProject(
  projectId: string,
  payload: G.UpdateProjectPayload,
): Promise<G.ProjectMutationResponse> {
  return sendJson(`/projects/${encodeURIComponent(projectId)}`, 'PUT', payload);
}

/** 删除项目配置清单 */
export function deleteProject(projectId: string, revision?: string): Promise<G.OkResponse> {
  return deleteWithRevision<G.OkResponse>(`/projects/${encodeURIComponent(projectId)}`, revision);
}

/** 预览项目面向指定客户端的暴露工具视图 */
export function previewProjectTools(projectId: string, agent?: string): Promise<G.ViewPreview> {
  const qs = agent ? `?agent=${encodeURIComponent(agent)}` : '';
  return apiRequest<G.ViewPreview>(`/projects/${encodeURIComponent(projectId)}/preview${qs}`);
}

/** 手动推送并同步冻结中的在线会话工具列表 */
export function syncSessionTools(): Promise<G.SyncSessionToolsResponse> {
  return sendJson<G.SyncSessionToolsResponse>('/sessions/sync-tools', 'POST');
}

/** 清除单条拦截提示记录 */
export function clearRejectedItem(payload: G.ClearRejectedPayload): Promise<G.OkResponse> {
  return sendJson<G.OkResponse>('/rejected/clear', 'POST', payload);
}

/** 扫描本机已有客户端 MCP 配置 */
export function scanLocalConfigs(payload: G.ImportScanPayload = {}): Promise<G.ScanResult> {
  return sendJson<G.ScanResult>('/import/scan', 'POST', payload);
}

/** 应用选中的本机导入候选 */
export function applyImportCandidates(
  payload: G.ImportApplyPayload,
): Promise<G.ImportApplyResponse> {
  return sendJson<G.ImportApplyResponse>('/import/apply', 'POST', payload);
}

/** 分页查询脱敏调用日志列表及筛选总数 */
export function listCalls(query: CallListQuery = {}): Promise<G.CallListResponse> {
  const suffix = buildCallListSearchParams(query).toString();
  return apiRequest<G.CallListResponse>(suffix ? `/calls?${suffix}` : '/calls');
}

/** 清空 SQLite `calls` 表，不影响配置与连接 */
export function clearCallLogs(): Promise<G.ClearCallsResult> {
  return apiRequest<G.ClearCallsResult>('/calls', { method: 'DELETE' });
}

/** 按 ID 拉取单条调用日志详情及脱敏截断载荷 */
export function getCallDetail(id: number): Promise<G.CallDetailRecord> {
  return apiRequest<G.CallDetailRecord>(`/calls/${id}`);
}

/** 手动重检离线远程服务 */
export function recheckOfflineUpstreams(
  scopeOrOptions?: string | G.RecheckOfflinePayload,
): Promise<G.RecheckOfflineResult> {
  const opts: G.RecheckOfflinePayload =
    typeof scopeOrOptions === 'string' ? { scope: scopeOrOptions } : (scopeOrOptions ?? {});
  const cleanScope = opts.scope?.trim();
  const payload: G.RecheckOfflinePayload = {};
  if (cleanScope && cleanScope !== 'all') payload.scope = cleanScope;
  if (opts.activeOnly) payload.activeOnly = true;
  return sendJson<G.RecheckOfflineResult>('/upstreams/recheck-offline', 'POST', payload);
}

/** 向指定上游发起单工具试运行，豁免工具白名单 */
export function callUpstreamTool(
  scope: string,
  name: string,
  payload: G.CallUpstreamToolPayload,
): Promise<G.CallUpstreamToolResult> {
  return sendJson<G.CallUpstreamToolResult>(
    upstreamPath(scope, name, '/tools/call'),
    'POST',
    payload,
  );
}

/** 导出网关配置包 */
export function exportBackup(redact = true): Promise<G.BackupBundle> {
  return apiRequest<G.BackupBundle>(`/backup/export?redact=${redact ? 'true' : 'false'}`);
}

/** 预检配置包导入差异 */
export function previewBackup(
  backup: unknown,
  mode: G.BackupMode = 'merge',
): Promise<G.BackupPreviewResult> {
  return sendJson<G.BackupPreviewResult>('/backup/preview', 'POST', { backup, mode });
}

/** 执行配置包导入落盘 */
export function importBackup(
  backup: unknown,
  mode: G.BackupMode = 'merge',
): Promise<G.BackupImportResult> {
  return sendJson<G.BackupImportResult>('/backup/import', 'POST', { backup, mode });
}

/** 预检托管运行环境与只读命令预览 */
export function preflightManagedUpstream(
  payload: G.ManagedPreflightPayload,
): Promise<G.ManagedPreflightResult> {
  return sendJson<G.ManagedPreflightResult>('/upstreams/managed/preflight', 'POST', payload);
}

/** 预览未保存上游配置草稿的后端脱敏结果 */
export function previewRedactedUpstream(
  definition: G.UpstreamDef,
): Promise<G.RedactUpstreamPreviewResponse> {
  return sendJson<G.RedactUpstreamPreviewResponse>('/upstreams/redact-preview', 'POST', {
    definition,
  });
}

/** 手动启动或唤醒指定上游服务 */
export function startUpstream(
  scope: string,
  name: string,
): Promise<G.UpstreamLifecycleActionResponse> {
  return sendJson(upstreamPath(scope, name, '/start'), 'POST');
}

/** 手动休眠指定上游服务 */
export function sleepUpstream(
  scope: string,
  name: string,
): Promise<G.UpstreamLifecycleActionResponse> {
  return sendJson(upstreamPath(scope, name, '/sleep'), 'POST');
}

/** 手动重启指定上游服务 */
export function restartUpstream(
  scope: string,
  name: string,
): Promise<G.UpstreamLifecycleActionResponse> {
  return sendJson(upstreamPath(scope, name, '/restart'), 'POST');
}

/** 一键休眠全部运行中的 STDIO 与托管服务 */
export function sleepAllUpstreams(includeAlwaysOn = true): Promise<G.SleepAllUpstreamsResponse> {
  return sendJson('/upstreams/sleep-all', 'POST', { includeAlwaysOn });
}

/** 查询指定服务的运行日志环形缓冲 */
export function fetchUpstreamLogs(
  scope: string,
  name: string,
  options?: { lines?: number; stream?: G.LogStreamKind | 'all'; keyword?: string },
): Promise<G.UpstreamLogsResponse> {
  const qs = new URLSearchParams();
  if (options?.lines) qs.set('lines', String(options.lines));
  if (options?.stream && options.stream !== 'all') qs.set('stream', options.stream);
  if (options?.keyword?.trim()) qs.set('keyword', options.keyword.trim());
  const suffix = qs.toString();
  return apiRequest<G.UpstreamLogsResponse>(
    upstreamPath(scope, name, `/logs${suffix ? `?${suffix}` : ''}`),
  );
}

/** 清空指定服务的内存与磁盘运行日志 */
export function clearUpstreamLogs(
  scope: string,
  name: string,
): Promise<G.ClearUpstreamLogsResponse> {
  return apiRequest(upstreamPath(scope, name, '/logs'), { method: 'DELETE' });
}

/** 查询服务下全部工具覆写与孤立数量 */
export function listServiceOverrides(
  scope: string,
  name: string,
): Promise<G.ServiceOverridesListResponse> {
  return apiRequest<G.ServiceOverridesListResponse>(upstreamPath(scope, name, '/overrides'));
}

/** 清理服务下全部失效孤立的工具覆写 */
export function cleanOrphanedOverrides(
  scope: string,
  name: string,
  revision?: string,
): Promise<G.RemovedOverridesResponse> {
  return deleteWithRevision(upstreamPath(scope, name, '/overrides/orphaned'), revision);
}

/** 查询单个工具的覆写记录与生效预览 */
export function fetchToolOverrides(
  scope: string,
  name: string,
  toolName: string,
  context?: { clientId?: string },
): Promise<G.ToolOverridesDetailResponse> {
  const qs = new URLSearchParams();
  if (context?.clientId) qs.set('clientId', context.clientId);
  const suffix = qs.toString();
  return apiRequest<G.ToolOverridesDetailResponse>(
    toolOverridePath(scope, name, toolName, suffix ? `?${suffix}` : ''),
  );
}

/** 保存单条工具作用域覆写配置 */
export function upsertToolOverride(
  scope: string,
  name: string,
  toolName: string,
  payload: G.UpsertToolOverridePayload,
): Promise<G.UpsertToolOverrideResponse> {
  return sendJson(toolOverridePath(scope, name, toolName), 'PUT', payload);
}

/** 删除指定作用域或全部工具覆写记录 */
export function deleteToolOverride(
  scope: string,
  name: string,
  toolName: string,
  query?: {
    revision?: string;
    scopeType?: G.OverrideScopeType;
    scopeId?: string | null;
  },
): Promise<G.RemovedOverridesResponse> {
  const qs = new URLSearchParams();
  if (query?.revision) qs.set('revision', query.revision);
  if (query?.scopeType) qs.set('scopeType', query.scopeType);
  if (query?.scopeId) qs.set('scopeId', query.scopeId);
  const suffix = qs.toString();
  return apiRequest(toolOverridePath(scope, name, toolName, suffix ? `?${suffix}` : ''), {
    method: 'DELETE',
  });
}

/** 实时预估工具覆写的 Token 变化与命名冲突 */
export function previewToolOverride(
  scope: string,
  name: string,
  toolName: string,
  payload: G.PreviewToolOverridePayload,
): Promise<G.PreviewToolOverrideResponse> {
  return sendJson<G.PreviewToolOverrideResponse>(
    toolOverridePath(scope, name, toolName, '/preview'),
    'POST',
    payload,
  );
}

let inFlightAdminTokenResolve: Promise<string> | null = null;

/** 获取当前有效管理令牌，支持桌面端自动拉取与并发单飞去重 */
export async function resolveAdminToken(): Promise<string> {
  const cached = getAdminToken();
  if (cached || !isTauriDesktop()) {
    return cached;
  }
  if (inFlightAdminTokenResolve) {
    return inFlightAdminTokenResolve;
  }
  const req = fetchDesktopAdminToken()
    .then((desktopToken) => {
      if (desktopToken) {
        setAdminToken(desktopToken);
        return desktopToken;
      }
      return getAdminToken();
    })
    .finally(() => {
      if (inFlightAdminTokenResolve === req) {
        inFlightAdminTokenResolve = null;
      }
    });
  inFlightAdminTokenResolve = req;
  return req;
}

/** 通过 fetch 与 ReadableStream 携带管理令牌订阅 `/api/v1/events` SSE 事件流 */
export function subscribeGatewayEvents(
  onEvent: (event: G.GatewayEvent) => void,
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
          if (resp.status === 401) clearPageCache();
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
                const parsed = JSON.parse(dataLines.join('\n')) as G.GatewayEvent;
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
