import type {
  CallRecord,
  CallStatusCounts,
  ResolvedLanguage,
  ToolAnnotations,
  UpstreamSummary,
} from '@/lib/api';
import { findPresetClient } from '@/lib/format';
import { getActiveLocale, translate, translateForLocale } from '@/lib/locale-store';

export const BUILTIN_GATEWAY_UPSTREAM = 'zevan';

/** Check whether an upstream identifier refers to the built-in gateway marker. */
export function isBuiltinGatewayUpstream(upstream?: string | null): boolean {
  return (upstream || '').trim().toLowerCase() === BUILTIN_GATEWAY_UPSTREAM;
}

export const STATUS_VARIANTS: Record<
  string,
  'success' | 'danger' | 'warning' | 'blocked' | 'secondary'
> = {
  ok: 'success',
  tool_error: 'danger',
  failed: 'danger',
  cancelled: 'warning',
  blocked: 'blocked',
};

/** Resolve localized status label for a call record status. */
export function getCallStatusLabel(status: string): string {
  switch (status) {
    case 'ok':
      return '200 OK';
    case 'tool_error':
      return translate('calls.status.toolError');
    case 'failed':
      return translate('calls.status.failed');
    case 'blocked':
      return translate('calls.status.blocked');
    case 'cancelled':
      return translate('calls.status.cancelled');
    default:
      return status;
  }
}

export const STATUS_LABELS: Record<string, string> = {
  ok: '200 OK',
  get tool_error() {
    return translate('calls.status.toolError');
  },
  get failed() {
    return translate('calls.status.failed');
  },
  get blocked() {
    return translate('calls.status.blocked');
  },
  get cancelled() {
    return translate('calls.status.cancelled');
  },
};

export const STATUS_DOT_CLASSES: Record<string, string> = {
  ok: 'bg-[#19c5b1]',
  tool_error: 'bg-destructive',
  failed: 'bg-destructive',
  cancelled: 'bg-amber-500',
  blocked: 'bg-indigo-500',
};

export const STATUS_TEXT_CLASSES: Record<string, string> = {
  ok: 'text-status-ink',
  tool_error: 'text-destructive',
  failed: 'text-destructive',
  cancelled: 'text-amber-700 dark:text-amber-300',
  blocked: 'text-indigo-700 dark:text-indigo-300',
};

export const DEFAULT_RANGE_SEC = '604800';
export const DEFAULT_PAGE_SIZE = 20;
export const PAGE_SIZE_OPTIONS = [10, 20, 50] as const;

export interface CallFilterState {
  projects: string[];
  clients: string[];
  upstreams: string[];
  keyword: string;
  status: string;
  rangeSec: string;
}

export interface CallQueryState extends CallFilterState {
  page: number;
  pageSize: number;
}

export interface CallsCacheEntry {
  items: CallRecord[];
  statusCounts: CallStatusCounts | null;
  total: number;
  page: number;
  pageSize: number;
}

/** Build cache key for call log queries with identical filters */
export function buildCallsCacheKey(q: CallQueryState): string {
  return `calls:${JSON.stringify([q.projects, q.clients, q.upstreams, q.keyword.trim(), q.status, q.rangeSec, q.page, q.pageSize])}`;
}

export const DEFAULT_CALLS_CACHE_KEY = buildCallsCacheKey({
  projects: [],
  clients: [],
  upstreams: [],
  keyword: '',
  status: 'all',
  rangeSec: DEFAULT_RANGE_SEC,
  page: 1,
  pageSize: DEFAULT_PAGE_SIZE,
});

export type PaginationToken = number | 'ellipsis-left' | 'ellipsis-right';

export interface CallUpstreamTargetResolution {
  canReplay: boolean;
  canOpenUpstream: boolean;
  scope: string;
  disabledReason?: string;
}

/** Resolve text style class for the duration column in call logs */
export function resolveCallDurationClassName(status: string): string {
  return status === 'ok'
    ? 'font-normal text-emerald-500 dark:text-emerald-400'
    : 'font-normal text-ink-2';
}

/** Format compact 24-hour HH:mm:ss timestamp for split-pane call rows. */
export function formatCallTimeCompact(ts?: number | null, locale?: ResolvedLanguage): string {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleTimeString(locale ?? getActiveLocale(), {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
}

/** Determine whether replaying a tool requires write-operation confirmation */
export function isWriteReplayTool(toolName: string, annotations?: ToolAnnotations | null): boolean {
  if (annotations?.destructiveHint === true) return true;
  if (annotations?.readOnlyHint === true) return false;
  return /(?:^|[_-])(create|update|delete|remove|write|set|put|post|patch|exec|run|send|apply|clear|stop|restart|kill|drop|insert|edit|modify|save|sync|import|publish|revoke|disable|enable)(?:$|[_-])/i.test(
    toolName.trim(),
  );
}

/** Return raw upstream tool name for playground execution */
export function resolveCallOriginalToolName(_upstream: string, tool: string): string {
  return tool.trim();
}

/** Format full service/tool display name for split view and audit header */
export function formatCallCombinedToolName(upstream: string, tool: string): string {
  const cleanUp = (upstream || '').trim();
  const cleanTool = (tool || '').trim();
  if (!cleanUp || cleanUp === 'zevan') return cleanTool;
  if (cleanTool.startsWith(`${cleanUp}__`)) return cleanTool;
  return `${cleanUp}__${cleanTool}`;
}

/** Resolve managed service scope and replay availability for a call record */
export function resolveCallUpstreamTarget(
  call: { project: string; upstream: string } | null | undefined,
  upstreams: UpstreamSummary[],
  upstreamsLoaded = true,
  upstreamsLoadError?: string | null,
  locale?: ResolvedLanguage,
): CallUpstreamTargetResolution {
  if (!call) {
    return { canReplay: false, canOpenUpstream: false, scope: 'global' };
  }
  const cleanUp = (call.upstream || '').trim();
  if (!cleanUp || cleanUp === 'zevan') {
    return {
      canReplay: false,
      canOpenUpstream: false,
      scope: 'global',
      disabledReason: translateForLocale('calls.target.builtinDisabled', undefined, locale),
    };
  }
  const preferredScope = call.project.trim() || 'global';
  if (!upstreamsLoaded) {
    return {
      canReplay: false,
      canOpenUpstream: false,
      scope: preferredScope,
      disabledReason: upstreamsLoadError
        ? translateForLocale('calls.target.indexLoadFailed', undefined, locale)
        : translateForLocale('calls.target.indexLoading', undefined, locale),
    };
  }
  const exactMatch = upstreams.find((u) => u.scope === preferredScope && u.name === cleanUp);
  const globalFallback =
    !exactMatch && preferredScope !== 'global'
      ? upstreams.find((u) => u.scope === 'global' && u.name === cleanUp)
      : undefined;
  const matched = exactMatch ?? globalFallback;
  if (!matched) {
    return {
      canReplay: false,
      canOpenUpstream: false,
      scope: preferredScope,
      disabledReason: translateForLocale('calls.target.upstreamDeleted', { name: cleanUp }, locale),
    };
  }
  const resolvedScope =
    preferredScope !== 'global' &&
    matched.scope === 'global' &&
    matched.projectScope?.mode === 'selected' &&
    matched.projectScope.projects.includes(preferredScope)
      ? preferredScope
      : matched.scope;
  if (!matched.enabled) {
    return {
      canReplay: false,
      canOpenUpstream: true,
      scope: resolvedScope,
      disabledReason: translateForLocale(
        'calls.target.upstreamDisabled',
        { name: cleanUp },
        locale,
      ),
    };
  }
  return { canReplay: true, canOpenUpstream: true, scope: resolvedScope };
}

/** Generate up to 7 pagination slots with ellipsis collapsing for large page counts */
export function buildPaginationTokens(currentPage: number, totalPages: number): PaginationToken[] {
  if (totalPages <= 1) return [1];
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, index) => index + 1);
  if (currentPage <= 4) return [1, 2, 3, 4, 5, 'ellipsis-right', totalPages];
  if (currentPage >= totalPages - 3) {
    return [
      1,
      'ellipsis-left',
      totalPages - 4,
      totalPages - 3,
      totalPages - 2,
      totalPages - 1,
      totalPages,
    ];
  }
  return [
    1,
    'ellipsis-left',
    currentPage - 1,
    currentPage,
    currentPage + 1,
    'ellipsis-right',
    totalPages,
  ];
}

const CALLS_INSPECTOR_DRAWER_ATTR = 'data-calls-inspector-drawer';
const CALLS_INSPECTOR_DRAWER_SELECTOR = `[${CALLS_INSPECTOR_DRAWER_ATTR}]`;

/** Check whether the focused element should intercept Up/Down arrow navigation */
export function shouldBlockCallListArrowNavigation(active: HTMLElement | null): boolean {
  if (!active) return false;
  const tag = active.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable) {
    return true;
  }
  if (active.closest('[role="listbox"]')) return true;
  const inModal = active.closest('[role="dialog"], [role="alertdialog"]');
  if (!inModal) return false;
  const isInspectorDrawer =
    inModal.hasAttribute(CALLS_INSPECTOR_DRAWER_ATTR) ||
    Boolean(inModal.querySelector(CALLS_INSPECTOR_DRAWER_SELECTOR));
  return !isInspectorDrawer;
}

/** Format call request or response payload text as indented JSON */
export function formatPayloadText(raw: string): { text: string; language: string } {
  try {
    return { text: JSON.stringify(JSON.parse(raw), null, 2), language: 'json' };
  } catch {
    return { text: raw, language: 'text' };
  }
}

/** Format payload byte size into human-readable units */
export function formatBytesSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/** Normalize free-text client input to a preset key or raw name */
export function normalizeClientQueryInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const preset = findPresetClient(trimmed);
  return preset ? preset.id : trimmed;
}

/** Normalize free-text upstream filter input using stable protocol markers. */
export function normalizeUpstreamQueryInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.toLowerCase() === BUILTIN_GATEWAY_UPSTREAM) return BUILTIN_GATEWAY_UPSTREAM;
  return trimmed;
}

const DRILLDOWN_ERROR_STATUSES = ['tool_error', 'failed', 'blocked'] as const;

/** Resolve initial failure status tab when drilling down from tool failure counts */
export function resolveDrilldownErrorStatus(
  items: ReadonlyArray<Pick<CallRecord, 'status'>>,
  statusCounts?: CallStatusCounts | null,
): string | null {
  for (const item of items) {
    if ((DRILLDOWN_ERROR_STATUSES as readonly string[]).includes(item.status)) {
      return item.status;
    }
  }
  if (!statusCounts) return null;
  if (statusCounts.toolError > 0) return 'tool_error';
  if (statusCounts.failed > 0) return 'failed';
  if (statusCounts.blocked > 0) return 'blocked';
  return null;
}
