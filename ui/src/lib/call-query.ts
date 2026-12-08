import { translate } from '@/lib/locale-store';

export const GLOBAL_PROJECT_SENTINEL = '__global__';

export interface CallListQuery {
  project?: string | string[];
  client?: string | string[];
  agent?: string | string[];
  upstream?: string | string[];
  status?: string;
  keyword?: string;
  since?: number;
  until?: number;
  page?: number;
  pageSize?: number;
}

/** Normalize a project filter value to the backend sentinel when targeting global scope. */
export function normalizeCallProjectQueryValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (
    trimmed === GLOBAL_PROJECT_SENTINEL ||
    lower === 'global' ||
    trimmed === '全局' ||
    lower === translate('common.global').toLowerCase()
  ) {
    return GLOBAL_PROJECT_SENTINEL;
  }
  return trimmed;
}

/** Append deduplicated single or multi-value query parameters */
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

/** Build query parameters for call log listing */
export function buildCallListSearchParams(query: CallListQuery = {}): URLSearchParams {
  const qs = new URLSearchParams();
  appendMultiQueryParam(qs, 'project', query.project, normalizeCallProjectQueryValue);
  appendMultiQueryParam(qs, 'client', query.client ?? query.agent);
  appendMultiQueryParam(qs, 'upstream', query.upstream);
  if (query.status && query.status !== 'all') qs.set('status', query.status);
  if (query.keyword?.trim()) qs.set('keyword', query.keyword.trim());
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
