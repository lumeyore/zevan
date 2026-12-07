import type { CallRecord, CallStatusCounts, ToolAnnotations, UpstreamSummary } from '@/lib/api';
import { findPresetClient } from '@/lib/format';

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

export const STATUS_LABELS: Record<string, string> = {
  ok: '200 OK',
  tool_error: '工具错误',
  failed: '调用失败',
  blocked: '已拦截',
  cancelled: '已取消',
};

export const STATUS_DOT_CLASSES: Record<string, string> = {
  ok: 'bg-status',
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

/** 构造同筛选条件调用记录缓存键 */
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

/** 解析调用日志表格耗时列的文字样式类名 */
export function resolveCallDurationClassName(status: string): string {
  return status === 'ok'
    ? 'font-normal text-emerald-500 dark:text-emerald-400'
    : 'font-normal text-ink-2';
}

/** 格式化分栏模式紧凑时分秒时间文本 */
export function formatCallTimeCompact(ts?: number | null): string {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

/** 判断重放工具是否属于需要二次确认的写操作 */
export function isWriteReplayTool(toolName: string, annotations?: ToolAnnotations | null): boolean {
  if (annotations?.destructiveHint === true) return true;
  if (annotations?.readOnlyHint === true) return false;
  return /(?:^|[_-])(create|update|delete|remove|write|set|put|post|patch|exec|run|send|apply|clear|stop|restart|kill|drop|insert|edit|modify|save|sync|import|publish|revoke|disable|enable)(?:$|[_-])/i.test(
    toolName.trim(),
  );
}

/** 返回传给上游试运行接口的原始工具名 */
export function resolveCallOriginalToolName(_upstream: string, tool: string): string {
  return tool.trim();
}

/** 格式化分栏模式与审计头部展示的服务工具全名 */
export function formatCallCombinedToolName(upstream: string, tool: string): string {
  const cleanUp = (upstream || '').trim();
  const cleanTool = (tool || '').trim();
  if (!cleanUp || cleanUp === 'zevan') return cleanTool;
  if (cleanTool.startsWith(`${cleanUp}__`)) return cleanTool;
  return `${cleanUp}__${cleanTool}`;
}

/** 解析调用记录对应的当前托管服务作用域与重放可用性 */
export function resolveCallUpstreamTarget(
  call: { project: string; upstream: string },
  upstreams: UpstreamSummary[],
  upstreamsLoaded = true,
  upstreamsLoadError?: string | null,
): CallUpstreamTargetResolution {
  const cleanUp = (call.upstream || '').trim();
  if (!cleanUp || cleanUp === 'zevan') {
    return {
      canReplay: false,
      canOpenUpstream: false,
      scope: 'global',
      disabledReason: '网关内置元工具不支持试运行重放或服务详情跳转',
    };
  }
  const preferredScope = call.project.trim() || 'global';
  if (!upstreamsLoaded) {
    return {
      canReplay: false,
      canOpenUpstream: false,
      scope: preferredScope,
      disabledReason: upstreamsLoadError
        ? '服务索引加载失败，请重试加载后再重新请求或查看服务'
        : '正在加载服务索引，请稍候',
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
      disabledReason: `服务 ${cleanUp} 已删除或不在当前托管列表中`,
    };
  }
  if (!matched.enabled) {
    return {
      canReplay: false,
      canOpenUpstream: true,
      scope: matched.scope,
      disabledReason: `服务 ${cleanUp} 当前已停用，请先启用服务后再重新请求`,
    };
  }
  return { canReplay: true, canOpenUpstream: true, scope: matched.scope };
}

/** 生成最多 7 槽位页码，页数多时折叠省略号 */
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

/** 判断焦点元素是否拦截日志上下方向键切换 */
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

/** 格式化调用入参或出参文本为缩进 JSON */
export function formatPayloadText(raw: string): { text: string; language: string } {
  try {
    return { text: JSON.stringify(JSON.parse(raw), null, 2), language: 'json' };
  } catch {
    return { text: raw, language: 'text' };
  }
}

/** 格式化载荷字节大小为可读单位 */
export function formatBytesSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/** 归一化客户端自由输入为标准预设标识或原始名称 */
export function normalizeClientQueryInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const preset = findPresetClient(trimmed);
  return preset ? preset.id : trimmed;
}

/** 归一化服务自由输入 */
export function normalizeUpstreamQueryInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed === '网关内置' || trimmed === '网关内置 (zevan)') return 'zevan';
  return trimmed;
}

const DRILLDOWN_ERROR_STATUSES = ['tool_error', 'failed', 'blocked'] as const;

/** 解析从工具失败钻取调用日志时应优先激活的异常状态标签 */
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
