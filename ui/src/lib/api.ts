import { resetCacheProtectionState } from '@/lib/cache-protection';
import {
  buildCallListSearchParams,
  type CallListQuery,
  GLOBAL_PROJECT_SENTINEL,
  normalizeCallProjectQueryValue,
} from '@/lib/call-query';
import type * as G from '@/lib/generated';
import { translate } from '@/lib/locale-store';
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

/** Extract `#token=<admin-token>` from URL hash into sessionStorage and clear hash */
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
  constructor(message = translate('common.adminTokenInvalid')) {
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

/** Send request with admin token and retry once on 401 */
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

/** Internal admin JSON request channel without exposing raw path access */
export async function apiRequest<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const resp = await fetchWithAdminAuth(`/api/v1${path}`, (token) => {
    const headers = new Headers(init.headers || {});
    if (token) headers.set('Authorization', `Bearer ${token}`);
    if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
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
    const fallback = translate('common.requestFailedHttp', { status: resp.status });
    throw new ApiError(msg || fallback, resp.status, code, reqId);
  }
  return data as T;
}

/** Send write request with a JSON payload */
export function sendJson<T>(
  path: string,
  method: 'POST' | 'PUT' | 'PATCH',
  payload?: unknown,
): Promise<T> {
  return apiRequest<T>(path, {
    method,
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
}

/** Send DELETE request with optional revision query parameter */
function deleteWithRevision<T>(path: string, revision?: string): Promise<T> {
  const qs = revision ? `?revision=${encodeURIComponent(revision)}` : '';
  return apiRequest<T>(`${path}${qs}`, { method: 'DELETE' });
}

/** Build URL-encoded upstream endpoint path */
function upstreamPath(scope: string, name: string, suffix = ''): string {
  return `/upstreams/${encodeURIComponent(scope)}/${encodeURIComponent(name)}${suffix}`;
}

/** Build URL-encoded project endpoint path */
function projectPath(projectId: string, suffix = ''): string {
  return `/projects/${encodeURIComponent(projectId)}${suffix}`;
}

/** Build URL-encoded single-tool override endpoint path */
function toolOverridePath(scope: string, name: string, toolName: string, suffix = ''): string {
  return `${upstreamPath(scope, name, '/tools')}/${encodeURIComponent(toolName)}/overrides${suffix}`;
}

/** Fetch gateway overview snapshot */
export function fetchOverview(): Promise<G.OverviewResponse> {
  return apiRequest<G.OverviewResponse>('/overview');
}

/** Fetch lightweight live memory usage for gateway process and running upstreams */
export function fetchRuntimeMemory(): Promise<G.RuntimeMemoryResponse> {
  return apiRequest<G.RuntimeMemoryResponse>('/runtime/memory');
}

/** Fetch access token management list */
export function fetchTokens(): Promise<G.TokensResponse> {
  return apiRequest<G.TokensResponse>('/tokens');
}

/** Create an entry token */
export function createEntryToken(
  payload: G.CreateEntryTokenPayload,
): Promise<G.CreateEntryTokenResponse> {
  return sendJson<G.CreateEntryTokenResponse>('/tokens/entry', 'POST', payload);
}

/** Update entry token attributes */
export function updateEntryToken(
  entryId: string,
  payload: G.UpdateEntryTokenPayload,
): Promise<G.UpdateEntryTokenResponse> {
  return sendJson(`/tokens/entry/${encodeURIComponent(entryId)}`, 'PATCH', payload);
}

/** Delete an entry token */
export function deleteEntryToken(
  entryId: string,
  revision?: string,
): Promise<G.DeleteEntryTokenResponse> {
  return deleteWithRevision(`/tokens/entry/${encodeURIComponent(entryId)}`, revision);
}

/** Rotate admin token or a specified entry token */
export function rotateToken(payload: G.RotateTokenPayload): Promise<G.RotateTokenResponse> {
  return sendJson<G.RotateTokenResponse>('/settings/rotate-token', 'POST', payload);
}

/** Read global runtime settings and current config revision */
export function getSettings(): Promise<G.SettingsResponse> {
  return apiRequest<G.SettingsResponse>('/settings');
}

/** Update global runtime settings and trigger backend hot reload */
export function updateSettings(payload: G.UpdateSettingsPayload): Promise<G.UpdateSettingsResult> {
  return sendJson<G.UpdateSettingsResult>('/settings', 'PUT', payload);
}

/** Toggle system autostart and return actual registration state */
export function updateAutostart(enabled: boolean): Promise<G.UpdateAutostartResponse> {
  return sendJson<G.UpdateAutostartResponse>('/settings/autostart', 'PUT', { enabled });
}

/** Fetch one-click setup detection status for all preset clients */
export function fetchClientsStatus(): Promise<G.ClientsStatusResponse> {
  return apiRequest<G.ClientsStatusResponse>('/clients/status');
}

/** Run read-only preflight check for a client's gateway setup config */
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

/** Apply one-click gateway setup config for a specified client */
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

/** List client config backup snapshots */
export function fetchClientSnapshots(client?: string): Promise<G.ClientSnapshotsListResponse> {
  const qs = client ? `?client=${encodeURIComponent(client)}` : '';
  return apiRequest<G.ClientSnapshotsListResponse>(`/clients/snapshots${qs}`);
}

/** Read single snapshot contents and diff against current disk file */
export function fetchClientSnapshotContent(
  snapshotId: string,
  includeSecrets = false,
): Promise<SnapshotContentResponse> {
  const qs = includeSecrets ? '?includeSecrets=true' : '';
  return apiRequest<SnapshotContentResponse>(
    `/clients/snapshots/${encodeURIComponent(snapshotId)}/content${qs}`,
  );
}

/** Delete a single client config snapshot */
export function deleteClientSnapshot(snapshotId: string): Promise<G.DeleteSnapshotsResult> {
  return deleteWithRevision(`/clients/snapshots/${encodeURIComponent(snapshotId)}`);
}

/** Clear all or client-scoped config snapshots */
export function clearClientSnapshots(client?: string): Promise<G.DeleteSnapshotsResult> {
  const qs = client ? `?client=${encodeURIComponent(client)}` : '';
  return deleteWithRevision(`/clients/snapshots${qs}`);
}

/** Roll back client config using a snapshot ID */
export function restoreClientSnapshot(snapshotId: string): Promise<G.RestoreSnapshotResult> {
  return sendJson<G.RestoreSnapshotResult>(
    `/clients/snapshots/${encodeURIComponent(snapshotId)}/restore`,
    'POST',
  );
}

/** List summaries of all upstream services */
export function listUpstreams(clientId?: string): Promise<G.UpstreamsListResponse> {
  const qs = clientId ? `?clientId=${encodeURIComponent(clientId)}` : '';
  return apiRequest<G.UpstreamsListResponse>(`/upstreams${qs}`);
}

/** Fetch details for a single upstream service */
export function fetchUpstreamDetail(
  scope: string,
  name: string,
  clientId?: string,
): Promise<G.UpstreamDetail> {
  const qs = clientId ? `?clientId=${encodeURIComponent(clientId)}` : '';
  return apiRequest<G.UpstreamDetail>(upstreamPath(scope, name, qs));
}

/** Create an upstream service definition */
export function createUpstream(payload: G.UpsertUpstreamPayload): Promise<G.SaveUpstreamResponse> {
  return sendJson<G.SaveUpstreamResponse>('/upstreams', 'POST', payload);
}

/** Update an upstream service definition */
export function updateUpstream(
  scope: string,
  name: string,
  payload: G.UpsertUpstreamPayload,
): Promise<G.SaveUpstreamResponse> {
  return sendJson<G.SaveUpstreamResponse>(upstreamPath(scope, name), 'PUT', payload);
}

/** Delete an upstream service definition */
export function deleteUpstream(
  scope: string,
  name: string,
  revision?: string,
): Promise<G.DeleteUpstreamResponse> {
  return deleteWithRevision<G.DeleteUpstreamResponse>(upstreamPath(scope, name), revision);
}

/** Test upstream connectivity and refresh tool catalog */
export function testUpstreamConnection(
  payload: G.TestUpstreamPayload,
): Promise<G.TestConnectionResult> {
  return sendJson<G.TestConnectionResult>('/upstreams/test', 'POST', payload);
}

/** Stop a specified running upstream instance */
export function stopUpstreamInstance(payload: G.StopInstancePayload): Promise<G.OkResponse> {
  return sendJson<G.OkResponse>('/instances/stop', 'POST', payload);
}

/** List registered projects */
export function listProjects(): Promise<G.ProjectsListResponse> {
  return apiRequest<G.ProjectsListResponse>('/projects');
}

/** Create a project manifest */
export function createProject(payload: G.CreateProjectPayload): Promise<G.ProjectMutationResponse> {
  return sendJson<G.ProjectMutationResponse>('/projects', 'POST', payload);
}

/** Fetch details for a single project */
export function fetchProjectDetail(projectId: string): Promise<G.ProjectDetail> {
  return apiRequest<G.ProjectDetail>(projectPath(projectId));
}

/** Update or rename a project configuration */
export function updateProject(
  projectId: string,
  payload: G.UpdateProjectPayload,
): Promise<G.ProjectMutationResponse> {
  return sendJson(projectPath(projectId), 'PUT', payload);
}

/** Atomically update non-global MCP services bound to a project */
export function updateProjectServices(
  projectId: string,
  payload: G.UpdateProjectServicesPayload,
): Promise<G.UpdateProjectServicesResponse> {
  return sendJson(projectPath(projectId, '/services'), 'PUT', payload);
}

/** Delete a project manifest */
export function deleteProject(projectId: string, revision?: string): Promise<G.OkResponse> {
  return deleteWithRevision<G.OkResponse>(projectPath(projectId), revision);
}

/** Preview tools exposed by a project for a given client */
export function previewProjectTools(projectId: string, agent?: string): Promise<G.ViewPreview> {
  const qs = agent ? `?agent=${encodeURIComponent(agent)}` : '';
  return apiRequest<G.ViewPreview>(projectPath(projectId, `/preview${qs}`));
}

/** Manually push and sync tool lists for frozen live sessions */
export function syncSessionTools(): Promise<G.SyncSessionToolsResponse> {
  return sendJson<G.SyncSessionToolsResponse>('/sessions/sync-tools', 'POST');
}

/** Dismiss a single blocked-call alert */
export function clearRejectedItem(payload: G.ClearRejectedPayload): Promise<G.OkResponse> {
  return sendJson<G.OkResponse>('/rejected/clear', 'POST', payload);
}

/** Scan local MCP configs from installed clients */
export function scanLocalConfigs(payload: G.ImportScanPayload = {}): Promise<G.ScanResult> {
  return sendJson<G.ScanResult>('/import/scan', 'POST', payload);
}

/** Apply selected local import candidates */
export function applyImportCandidates(
  payload: G.ImportApplyPayload,
): Promise<G.ImportApplyResponse> {
  return sendJson<G.ImportApplyResponse>('/import/apply', 'POST', payload);
}

/** Fetch paginated redacted call logs and filtered total count */
export function listCalls(query: CallListQuery = {}): Promise<G.CallListResponse> {
  const suffix = buildCallListSearchParams(query).toString();
  return apiRequest<G.CallListResponse>(suffix ? `/calls?${suffix}` : '/calls');
}

/** Clear SQLite `calls` table; pass `resetUsageStats` to also reset 30-day tool frequency stats */
export function clearCallLogs(opts?: { resetUsageStats?: boolean }): Promise<G.ClearCallsResult> {
  const qs = opts?.resetUsageStats ? '?resetUsageStats=true' : '';
  return apiRequest<G.ClearCallsResult>(`/calls${qs}`, { method: 'DELETE' });
}

/** Fetch single call log detail and redacted truncated payload by ID */
export function getCallDetail(id: number): Promise<G.CallDetailRecord> {
  return apiRequest<G.CallDetailRecord>(`/calls/${id}`);
}

/** Manually recheck offline remote services */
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

/** Run a single-tool playground call on an upstream, bypassing tool allowlists */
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

/** Export gateway configuration backup bundle */
export function exportBackup(redact = true): Promise<G.BackupBundle> {
  return apiRequest<G.BackupBundle>(`/backup/export?redact=${redact ? 'true' : 'false'}`);
}

/** Preview configuration bundle import diff */
export function previewBackup(
  backup: unknown,
  mode: G.BackupMode = 'merge',
): Promise<G.BackupPreviewResult> {
  return sendJson<G.BackupPreviewResult>('/backup/preview', 'POST', { backup, mode });
}

/** Apply configuration bundle import to disk */
export function importBackup(
  backup: unknown,
  mode: G.BackupMode = 'merge',
): Promise<G.BackupImportResult> {
  return sendJson<G.BackupImportResult>('/backup/import', 'POST', { backup, mode });
}

/** Preflight managed runtime environment and read-only command preview */
export function preflightManagedUpstream(
  payload: G.ManagedPreflightPayload,
): Promise<G.ManagedPreflightResult> {
  return sendJson<G.ManagedPreflightResult>('/upstreams/managed/preflight', 'POST', payload);
}

/** Preview backend redaction for an unsaved upstream config draft */
export function previewRedactedUpstream(
  definition: G.UpstreamDef,
): Promise<G.RedactUpstreamPreviewResponse> {
  return sendJson<G.RedactUpstreamPreviewResponse>('/upstreams/redact-preview', 'POST', {
    definition,
  });
}

/** Manually start or wake a specified upstream service */
export function startUpstream(
  scope: string,
  name: string,
): Promise<G.UpstreamLifecycleActionResponse> {
  return sendJson(upstreamPath(scope, name, '/start'), 'POST');
}

/** Manually put a specified upstream service to sleep */
export function sleepUpstream(
  scope: string,
  name: string,
): Promise<G.UpstreamLifecycleActionResponse> {
  return sendJson(upstreamPath(scope, name, '/sleep'), 'POST');
}

/** Manually restart a specified upstream service */
export function restartUpstream(
  scope: string,
  name: string,
): Promise<G.UpstreamLifecycleActionResponse> {
  return sendJson(upstreamPath(scope, name, '/restart'), 'POST');
}

/** Put all running STDIO and managed services to sleep */
export function sleepAllUpstreams(includeAlwaysOn = true): Promise<G.SleepAllUpstreamsResponse> {
  return sendJson('/upstreams/sleep-all', 'POST', { includeAlwaysOn });
}

/** Query ring-buffer runtime logs for a specified service */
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

/** Clear in-memory and on-disk runtime logs for a specified service */
export function clearUpstreamLogs(
  scope: string,
  name: string,
): Promise<G.ClearUpstreamLogsResponse> {
  return apiRequest(upstreamPath(scope, name, '/logs'), { method: 'DELETE' });
}

/** List all tool overrides and orphan count for a service */
export function listServiceOverrides(
  scope: string,
  name: string,
): Promise<G.ServiceOverridesListResponse> {
  return apiRequest<G.ServiceOverridesListResponse>(upstreamPath(scope, name, '/overrides'));
}

/** Clean up all stale orphaned tool overrides for a service */
export function cleanOrphanedOverrides(
  scope: string,
  name: string,
  revision?: string,
): Promise<G.RemovedOverridesResponse> {
  return deleteWithRevision(upstreamPath(scope, name, '/overrides/orphaned'), revision);
}

/** Query override records and effective preview for a single tool */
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

/** Save a scoped override configuration for a single tool */
export function upsertToolOverride(
  scope: string,
  name: string,
  toolName: string,
  payload: G.UpsertToolOverridePayload,
): Promise<G.UpsertToolOverrideResponse> {
  return sendJson(toolOverridePath(scope, name, toolName), 'PUT', payload);
}

/** Delete scoped or all override records for a tool */
export function deleteToolOverride(
  scope: string,
  name: string,
  toolName: string,
  query?: { revision?: string; scopeType?: G.OverrideScopeType; scopeId?: string | null },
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

/** Estimate token delta and naming conflicts for tool overrides in real time */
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

/** Obtain active admin token with desktop auto-fetch and single-flight deduplication */
export async function resolveAdminToken(): Promise<string> {
  const cached = getAdminToken();
  if (cached || !isTauriDesktop()) return cached;
  if (inFlightAdminTokenResolve) return inFlightAdminTokenResolve;
  const req = fetchDesktopAdminToken()
    .then((desktopToken) => {
      if (desktopToken) {
        setAdminToken(desktopToken);
        return desktopToken;
      }
      return getAdminToken();
    })
    .finally(() => {
      if (inFlightAdminTokenResolve === req) inFlightAdminTokenResolve = null;
    });
  inFlightAdminTokenResolve = req;
  return req;
}

/** Subscribe to `/api/v1/events` SSE stream via fetch and ReadableStream with admin token */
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
          if (tk) headers.set('Authorization', `Bearer ${tk}`);
          return { method: 'GET', headers, signal: controller.signal, cache: 'no-store' };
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
              if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
            }
            if (dataLines.length > 0) {
              try {
                const parsed = JSON.parse(dataLines.join('\n')) as G.GatewayEvent;
                if (parsed && typeof parsed.type === 'string') onEvent(parsed);
              } catch {
                // Ignore non-JSON heartbeats or malformed frames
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
