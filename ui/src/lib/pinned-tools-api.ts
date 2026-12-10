import { apiRequest, sendJson } from '@/lib/api';
import type {
  PinCandidateItem,
  PinRecommendationsResponse,
  UpdatePinnedToolsRequest,
  UpdatePinnedToolsResponse,
} from '@/lib/generated';
import { clearPageCache } from '@/lib/page-cache';

export type {
  PinCandidateItem,
  PinRecommendationsResponse,
  UpdatePinnedToolsRequest,
  UpdatePinnedToolsResponse,
};
export type UpdatePinnedToolsPayload = UpdatePinnedToolsRequest;

/** Fetch frequency-based pinned tool recommendations for global or a single project scope */
export function fetchPinRecommendations(
  project?: string | null,
): Promise<PinRecommendationsResponse> {
  const qs = project ? `?project=${encodeURIComponent(project)}` : '';
  return apiRequest<PinRecommendationsResponse>(`/pinned-tools/recommendations${qs}`);
}

/** Replace pinned tool IDs for global or project scope and invalidate stale upstream caches */
export async function updatePinnedTools(
  payload: UpdatePinnedToolsPayload,
): Promise<UpdatePinnedToolsResponse> {
  const res = await sendJson<UpdatePinnedToolsResponse>('/pinned-tools', 'PUT', payload);
  clearPageCache('upstreams:detail:');
  clearPageCache('upstreams:list');
  if (!payload.project) {
    clearPageCache('settings:data');
  }
  return res;
}

/** Build canonical pinned tool identifier `<upstream>__<original_name>` */
export function formatPinToolId(upstream: string, originalName: string): string {
  return `${upstream}__${originalName}`;
}

/** Check whether a tool carries always-load metadata excluded from on-demand folding */
export function isToolAlwaysLoad(tool: { alwaysLoad?: boolean }): boolean {
  return Boolean(tool.alwaysLoad);
}

/** Toggle a single tool ID inside an ordered pinned-tools list */
export function togglePinnedToolList(
  current: readonly string[],
  toolId: string,
  nextPinned: boolean,
): string[] {
  const filtered = current.filter((id) => id !== toolId);
  return nextPinned ? [...filtered, toolId] : filtered;
}
