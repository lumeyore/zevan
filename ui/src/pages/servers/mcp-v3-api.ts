import {
  apiRequest,
  type PatchUpstreamNoteResponse,
  type ProjectScope,
  patchUpstreamNote,
  sendJson,
  type UpstreamDetail,
  type UpstreamLifecycleActionResponse,
  type UpstreamSummary,
} from '@/lib/api';

export { type PatchUpstreamNoteResponse, patchUpstreamNote };

/** Upstream summary DTO including top-level lastError and display-only note */
export type UpstreamSummaryV3 = UpstreamSummary;

/** Upstream detail DTO including top-level lastError and display-only note */
export type UpstreamDetailV3 = UpstreamDetail;

/** Resolve trimmed display-only service note from summary or detail DTO */
export function resolveUpstreamNote(
  item: { note?: string | null; definition?: { note?: string | null } } | null | undefined,
): string {
  return (item?.note ?? item?.definition?.note ?? '').trim();
}

/** Upstream lifecycle response including top-level inline lastError */
export type UpstreamLifecycleResponseV3 = UpstreamLifecycleActionResponse;

/** Response payload for `GET /api/v1/servers/{id}/stderr` */
export interface ServerStderrResponse {
  serverId: string;
  lines: string[];
  lastError: string | null;
  updatedAt: number | null;
}

/** Supported batch actions for `POST /api/v1/upstreams/batch` */
export type BatchUpstreamsAction = 'enable' | 'disable' | 'sleep' | 'setScope';

/** Request payload for `POST /api/v1/upstreams/batch` */
export interface BatchUpstreamsPayload {
  ids: string[];
  action: BatchUpstreamsAction;
  projectScope?: ProjectScope;
}

/** Response payload for `POST /api/v1/upstreams/batch` */
export interface BatchUpstreamsResponse {
  ok: boolean;
  updated: string[];
  skipped: string[];
  revision?: string;
}

/** Fetch bounded redacted stderr ring buffer for a server */
export function fetchServerStderr(serverId: string): Promise<ServerStderrResponse> {
  return apiRequest<ServerStderrResponse>(`/servers/${encodeURIComponent(serverId)}/stderr`);
}

/** Execute atomic batch enable/disable/sleep/setScope on multiple MCP upstreams */
export function batchUpstreams(payload: BatchUpstreamsPayload): Promise<BatchUpstreamsResponse> {
  return sendJson<BatchUpstreamsResponse>('/upstreams/batch', 'POST', payload);
}

/** Extract concise single-line last error from Wave 1A DTO or lifecycle/failure fallback */
export function extractUpstreamLastError(
  item: Pick<UpstreamSummaryV3, 'lastError' | 'lifecycle'> & {
    failure?: { message?: string | null } | null;
  },
): string | null {
  const top = item.lastError?.trim();
  if (top) return top;
  const lc = item.lifecycle?.lastError?.trim();
  if (lc) return lc;
  const fail = item.failure?.message?.trim();
  if (fail) return fail;
  return null;
}
