import {
  ArrowCounterClockwise,
  ArrowLeft,
  ArrowSquareOut,
  ArrowsClockwise,
  CaretLeft,
  CaretRight,
  Check,
  Code,
  Copy,
  MagnifyingGlass,
  Play,
  Trash,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ClientAvatar, findPresetClient, PRESET_CLIENT_OPTIONS } from '@/components/client-icon';
import { REDACTED_MARKER, splitRedactedSegments } from '@/components/code-snippet';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import { CopyButton } from '@/components/motion/copy-button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { Tooltip } from '@/components/motion/tooltip';
import { MultiFilterCombobox, type MultiFilterOption } from '@/components/multi-filter-combobox';
import { formatPlaygroundOutput, validateArgsJson } from '@/components/tool-playground-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { AppDrawer } from '@/components/ui/overlays';
import {
  type AppConfig,
  apiRequest,
  type CallDetailRecord,
  type CallRecord,
  type CallUpstreamToolResult,
  callUpstreamTool,
  clearCallLogs,
  GLOBAL_PROJECT_SENTINEL,
  getCallDetail,
  getSettings,
  listCalls,
  normalizeCallProjectQueryValue,
  type OverviewResponse,
  type ProjectSummary,
  type TokensResponse,
  type UpstreamSummary,
  updateSettings,
} from '@/lib/api';
import {
  formatDuration,
  formatDurationExactMs,
  formatTime,
  getErrorMessage,
  normalizeVisibilityClientId,
} from '@/lib/format';
import { resolveProjectColorHex, resolveProjectTagStyle } from '@/lib/palette';
import { useTheme } from '@/lib/theme';
import { appToast, useCopyFeedback } from '@/lib/toast';
import { cn } from '@/lib/utils';

const STATUS_VARIANTS: Record<string, 'success' | 'danger' | 'warning' | 'blocked' | 'secondary'> =
  {
    ok: 'success',
    tool_error: 'danger',
    failed: 'danger',
    cancelled: 'warning',
    blocked: 'blocked',
  };

const STATUS_LABELS: Record<string, string> = {
  ok: '200 OK',
  tool_error: '工具错误',
  failed: '调用失败',
  blocked: '已拦截',
  cancelled: '已取消',
};

const STATUS_DOT_CLASSES: Record<string, string> = {
  ok: 'bg-status',
  tool_error: 'bg-destructive',
  failed: 'bg-destructive',
  cancelled: 'bg-amber-500',
  blocked: 'bg-indigo-500',
};

const STATUS_TEXT_CLASSES: Record<string, string> = {
  ok: 'text-status-ink',
  tool_error: 'text-destructive',
  failed: 'text-destructive',
  cancelled: 'text-amber-700 dark:text-amber-300',
  blocked: 'text-indigo-700 dark:text-indigo-300',
};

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

const DEFAULT_RANGE_SEC = '604800';
export const DEFAULT_PAGE_SIZE = 10;
export const PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;
const KEYBOARD_NAV_DEBOUNCE_MS = 90;

interface CallFilterState {
  projects: string[];
  clients: string[];
  upstreams: string[];
  status: string;
  rangeSec: string;
}

interface CallQueryState extends CallFilterState {
  page: number;
  pageSize: number;
}

type PaginationToken = number | 'ellipsis-left' | 'ellipsis-right';

export interface CallUpstreamTargetResolution {
  // 是否允许原地重新请求
  canReplay: boolean;
  // 是否允许跳转服务详情
  canOpenUpstream: boolean;
  // 目标服务所属作用域
  scope: string;
  // 禁用提示文案
  disabledReason?: string;
}

/** 返回传给上游试运行接口的原始工具名 */
export function resolveCallOriginalToolName(_upstream: string, tool: string): string {
  return tool.trim();
}

/** 格式化分栏模式与审计头部展示的服务工具全名 */
export function formatCallCombinedToolName(upstream: string, tool: string): string {
  const cleanUp = (upstream || '').trim();
  const cleanTool = (tool || '').trim();
  if (!cleanUp || cleanUp === 'zevan') {
    return cleanTool;
  }
  if (cleanTool.startsWith(`${cleanUp}__`)) {
    return cleanTool;
  }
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

  return {
    canReplay: true,
    canOpenUpstream: true,
    scope: matched.scope,
  };
}

/** 渲染服务列名称与网关内置标签 */
function renderCallUpstreamLabel(upstream?: string | null) {
  const clean = (upstream || '').trim();
  if (!clean) {
    return <span className="text-[0.75rem] text-ink-3">—</span>;
  }
  if (clean === 'zevan') {
    return (
      <span className="inline-flex items-center rounded-[6px] border border-indigo-500/25 bg-indigo-500/10 px-1.5 py-0.5 text-[0.6875rem] font-medium leading-none text-indigo-700 dark:border-indigo-400/25 dark:bg-indigo-500/15 dark:text-indigo-300 select-none">
        网关内置
      </span>
    );
  }
  return <span className="truncate font-medium text-foreground">{clean}</span>;
}

/** 生成最多 7 槽位页码，页数多时折叠省略号 */
export function buildPaginationTokens(currentPage: number, totalPages: number): PaginationToken[] {
  if (totalPages <= 1) return [1];
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, index) => index + 1);
  }
  if (currentPage <= 4) {
    return [1, 2, 3, 4, 5, 'ellipsis-right', totalPages];
  }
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
  if (active.closest('[role="listbox"]')) {
    return true;
  }
  const inModal = active.closest('[role="dialog"], [role="alertdialog"]');
  if (!inModal) return false;
  const isInspectorDrawer =
    inModal.hasAttribute(CALLS_INSPECTOR_DRAWER_ATTR) ||
    Boolean(inModal.querySelector(CALLS_INSPECTOR_DRAWER_SELECTOR));
  return !isInspectorDrawer;
}

function formatPayloadText(raw: string): { text: string; language: string } {
  try {
    const parsed = JSON.parse(raw);
    return { text: JSON.stringify(parsed, null, 2), language: 'json' };
  } catch {
    return { text: raw, language: 'text' };
  }
}

function formatBytesSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/** 归一化客户端自由输入为标准预设标识或原始名称 */
function normalizeClientQueryInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const preset = findPresetClient(trimmed);
  return preset ? preset.id : trimmed;
}

/** 归一化服务自由输入 */
function normalizeUpstreamQueryInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed === '网关内置' || trimmed === '网关内置 (zevan)') {
    return 'zevan';
  }
  return trimmed;
}

export interface CallsPageProps {
  refreshTrigger: number;
  projects?: OverviewResponse['projects'];
  onCleared?: () => void;
  onOpenUpstream?: (scope: string, name: string) => void;
}

export function CallsPage({ refreshTrigger, projects, onCleared, onOpenUpstream }: CallsPageProps) {
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';

  const [isWideScreen, setIsWideScreen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 1024px)').matches : true,
  );

  const [fallbackProjects, setFallbackProjects] = useState<ProjectSummary[]>([]);
  const [upstreamsList, setUpstreamsList] = useState<UpstreamSummary[]>([]);
  const [upstreamsLoaded, setUpstreamsLoaded] = useState(false);
  const [upstreamsLoadError, setUpstreamsLoadError] = useState<string | null>(null);
  const [registeredTokens, setRegisteredTokens] = useState<TokensResponse['entryTokens']>([]);

  const [items, setItems] = useState<CallRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);

  const [selectedProjects, setSelectedProjects] = useState<string[]>([]);
  const [selectedClients, setSelectedClients] = useState<string[]>([]);
  const [selectedUpstreams, setSelectedUpstreams] = useState<string[]>([]);
  const [projectDraft, setProjectDraft] = useState('');
  const [clientDraft, setClientDraft] = useState('');
  const [upstreamDraft, setUpstreamDraft] = useState('');

  const [status, setStatus] = useState('all');
  const [rangeSec, setRangeSec] = useState(DEFAULT_RANGE_SEC);
  const [loading, setLoading] = useState(false);
  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  // 载荷记录开关状态
  const [recordCallPayloads, setRecordCallPayloads] = useState<boolean | null>(null);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [savingRecordPayloads, setSavingRecordPayloads] = useState(false);

  // 审计详情与原地重新请求状态
  const [selectedSummary, setSelectedSummary] = useState<CallRecord | null>(null);
  const [detail, setDetail] = useState<CallDetailRecord | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [replayMode, setReplayMode] = useState(false);
  const [replayArgsText, setReplayArgsText] = useState('{}');
  const [replayRunning, setReplayRunning] = useState(false);
  const [replayResult, setReplayResult] = useState<CallUpstreamToolResult | null>(null);
  const {
    copied: replayCopied,
    copy: copyReplayResult,
    reset: resetReplayCopied,
  } = useCopyFeedback();
  const {
    copied: sessionCopied,
    copy: copySessionId,
    reset: resetSessionCopied,
  } = useCopyFeedback();

  const queryRef = useRef<CallQueryState>({
    projects: selectedProjects,
    clients: selectedClients,
    upstreams: selectedUpstreams,
    status,
    rangeSec,
    page,
    pageSize,
  });
  queryRef.current = {
    projects: selectedProjects,
    clients: selectedClients,
    upstreams: selectedUpstreams,
    status,
    rangeSec,
    page,
    pageSize,
  };

  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const replaySeqRef = useRef(0);
  const settingsSeqRef = useRef(0);
  const metaSeqRef = useRef(0);
  const navDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const savingRecordPayloadsRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(navDebounceTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = (ev: MediaQueryListEvent) => setIsWideScreen(ev.matches);
    setIsWideScreen(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // 拉取下拉多选辅助索引数据（上游列表、令牌客户端与回退项目列表）
  const loadAuxMeta = useCallback(async () => {
    const seq = ++metaSeqRef.current;
    const [upsOutcome, tokRes, projRes] = await Promise.all([
      apiRequest<{ items: UpstreamSummary[] }>('/upstreams')
        .then((res) => ({ ok: true as const, res }))
        .catch((err: unknown) => ({ ok: false as const, err })),
      apiRequest<TokensResponse>('/tokens').catch(() => null),
      projects === undefined
        ? apiRequest<{ items: ProjectSummary[] }>('/projects').catch(() => null)
        : Promise.resolve(null),
    ]);
    if (!mountedRef.current || seq !== metaSeqRef.current) return;
    if (upsOutcome.ok) {
      setUpstreamsList(upsOutcome.res.items || []);
      setUpstreamsLoaded(true);
      setUpstreamsLoadError(null);
    } else {
      setUpstreamsLoadError(getErrorMessage(upsOutcome.err, '加载服务索引失败'));
    }
    if (tokRes) {
      setRegisteredTokens(tokRes.entryTokens || []);
    }
    if (projRes) {
      setFallbackProjects(projRes.items || []);
    }
  }, [projects]);

  useEffect(() => {
    void refreshTrigger;
    void loadAuxMeta();
  }, [loadAuxMeta, refreshTrigger]);

  const fetchRecordPayloadSetting = useCallback(async () => {
    if (savingRecordPayloadsRef.current) return;
    const seq = ++settingsSeqRef.current;
    setSettingsLoading(true);
    try {
      const res = await getSettings();
      if (!mountedRef.current || seq !== settingsSeqRef.current) return;
      setRecordCallPayloads(res.config.recordCallPayloads);
      setSettingsError(null);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== settingsSeqRef.current) return;
      setSettingsError(getErrorMessage(err, '读取日志参数记录配置失败'));
    } finally {
      if (mountedRef.current && seq === settingsSeqRef.current) {
        setSettingsLoading(false);
      }
    }
  }, []);

  const handleToggleRecordPayloads = async (next: boolean) => {
    if (savingRecordPayloadsRef.current || recordCallPayloads === null) return;
    const prev = recordCallPayloads;
    savingRecordPayloadsRef.current = true;
    const toggleSeq = ++settingsSeqRef.current;
    setSavingRecordPayloads(true);
    setRecordCallPayloads(next);
    try {
      const latest = await getSettings();
      const nextConfig: AppConfig = {
        ...latest.config,
        recordCallPayloads: next,
      };
      await updateSettings({
        revision: latest.revision,
        config: nextConfig,
      });
      if (mountedRef.current && toggleSeq === settingsSeqRef.current) {
        setRecordCallPayloads(next);
        setSettingsError(null);
      }
      appToast.success(
        next ? '已开启记录调用入参/出参' : '已关闭记录调用入参/出参',
        next
          ? '后续调用将自动脱敏并记录入参与出参（单条上限 32 KB）'
          : '后续调用仅记录基础元信息，不再保存入参与出参载荷',
      );
    } catch (err: unknown) {
      if (mountedRef.current && toggleSeq === settingsSeqRef.current) {
        setRecordCallPayloads(prev);
      }
      appToast.error('更新日志参数记录开关失败', getErrorMessage(err));
    } finally {
      savingRecordPayloadsRef.current = false;
      if (mountedRef.current) {
        setSavingRecordPayloads(false);
      }
    }
  };

  const fetchCalls = useCallback(async (overrides?: Partial<CallQueryState>) => {
    const seq = ++listSeqRef.current;
    const prevPage = queryRef.current.page;
    const prevPageSize = queryRef.current.pageSize;
    const effective: CallQueryState = {
      ...queryRef.current,
      ...overrides,
    };
    setLoading(true);
    try {
      const sec = Number(effective.rangeSec);
      const since =
        Number.isFinite(sec) && sec > 0 ? Math.floor(Date.now() / 1000) - sec : undefined;

      const res = await listCalls({
        project: effective.projects,
        client: effective.clients,
        upstream: effective.upstreams,
        status: effective.status,
        since,
        page: effective.page,
        pageSize: effective.pageSize,
      });
      if (!mountedRef.current || seq !== listSeqRef.current) return;
      const nextTotal =
        typeof res.total === 'number' && Number.isFinite(res.total) ? Math.max(0, res.total) : 0;
      const nextPage =
        typeof res.page === 'number' && Number.isFinite(res.page) && res.page >= 1
          ? Math.floor(res.page)
          : 1;
      const nextPageSize =
        typeof res.pageSize === 'number' && Number.isFinite(res.pageSize) && res.pageSize >= 1
          ? Math.floor(res.pageSize)
          : effective.pageSize;

      const nextItems = res.items || [];
      setItems(nextItems);
      setTotal(nextTotal);
      setPage(nextPage);
      setPageSize(nextPageSize);
      setSelectedSummary((cur) => {
        if (!cur) return null;
        const hit = nextItems.find((item) => item.id === cur.id);
        return hit ?? cur;
      });
    } catch (err: unknown) {
      if (mountedRef.current && seq === listSeqRef.current) {
        setPage(prevPage);
        setPageSize(prevPageSize);
        appToast.error('查询调用日志失败', getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current && seq === listSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void refreshTrigger;
    void fetchCalls();
  }, [fetchCalls, refreshTrigger]);

  useEffect(() => {
    void refreshTrigger;
    void fetchRecordPayloadSetting();
  }, [fetchRecordPayloadSetting, refreshTrigger]);

  const effectiveProjectList = projects ?? fallbackProjects;
  const projectColorMap = useMemo(() => {
    const map = new Map<string, string | null | undefined>();
    for (const p of effectiveProjectList) {
      map.set(p.id, p.color);
    }
    return map;
  }, [effectiveProjectList]);

  // 组装三个多选组合框候选列表
  const projectOptions = useMemo<MultiFilterOption[]>(() => {
    const opts: MultiFilterOption[] = [
      {
        value: GLOBAL_PROJECT_SENTINEL,
        label: '全局',
        keywords: ['global', '全局', '__global__'],
      },
    ];
    for (const p of effectiveProjectList) {
      const hex = resolveProjectColorHex(p.color);
      opts.push({
        value: p.id,
        label: p.id,
        keywords: [p.name, p.id],
        colorHex: hex,
        tagStyle: resolveProjectTagStyle(p.color, isDark),
        mono: true,
      });
    }
    return opts;
  }, [effectiveProjectList, isDark]);

  const clientOptions = useMemo<MultiFilterOption[]>(() => {
    const opts: MultiFilterOption[] = PRESET_CLIENT_OPTIONS.map((preset) => ({
      value: preset.id,
      label: preset.name,
      keywords: preset.aliases,
    }));
    const seen = new Set(opts.map((o) => o.value));
    for (const tok of registeredTokens) {
      const norm = normalizeVisibilityClientId(tok.clientKind || tok.agent || tok.name);
      if (norm && norm !== 'default' && norm !== 'unknown' && !seen.has(norm)) {
        seen.add(norm);
        opts.push({
          value: norm,
          label: tok.name || norm,
          keywords: [tok.name, norm],
        });
      }
    }
    return opts;
  }, [registeredTokens]);

  const upstreamOptions = useMemo<MultiFilterOption[]>(() => {
    const seen = new Set<string>();
    const opts: MultiFilterOption[] = [];
    for (const u of upstreamsList) {
      if (!seen.has(u.name)) {
        seen.add(u.name);
        opts.push({
          value: u.name,
          label: u.name,
          keywords: [u.title || '', u.scope],
          mono: true,
        });
      }
    }
    opts.push({
      value: 'zevan',
      label: '网关内置 (zevan)',
      keywords: ['zevan', 'builtin', '网关内置', '内置'],
    });
    return opts;
  }, [upstreamsList]);

  const loadCallDetailById = useCallback(async (callId: number, seq: number) => {
    try {
      const full = await getCallDetail(callId);
      if (!mountedRef.current || seq !== detailSeqRef.current) return;
      setDetail(full);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== detailSeqRef.current) return;
      setDetailError(getErrorMessage(err, '加载调用详情失败'));
    } finally {
      if (mountedRef.current && seq === detailSeqRef.current) {
        setDetailLoading(false);
      }
    }
  }, []);

  const selectCallRecord = useCallback(
    (record: CallRecord, debounced = false) => {
      clearTimeout(navDebounceTimerRef.current);
      const seq = ++detailSeqRef.current;
      replaySeqRef.current += 1;
      setSelectedSummary(record);
      setReplayMode(false);
      setReplayRunning(false);
      setReplayResult(null);
      resetReplayCopied();
      resetSessionCopied();
      setDetail(null);
      setDetailError(null);
      setDetailLoading(true);

      if (debounced) {
        navDebounceTimerRef.current = setTimeout(() => {
          void loadCallDetailById(record.id, seq);
        }, KEYBOARD_NAV_DEBOUNCE_MS);
      } else {
        void loadCallDetailById(record.id, seq);
      }
    },
    [loadCallDetailById, resetReplayCopied, resetSessionCopied],
  );

  const closeCallInspector = useCallback(() => {
    clearTimeout(navDebounceTimerRef.current);
    detailSeqRef.current += 1;
    replaySeqRef.current += 1;
    setSelectedSummary(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
    setReplayMode(false);
    setReplayRunning(false);
    setReplayResult(null);
    resetReplayCopied();
    resetSessionCopied();
  }, [resetReplayCopied, resetSessionCopied]);

  // 非输入态支持上下方向键连续切换记录并防抖拉取详情
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      if (items.length === 0) return;

      const active = document.activeElement as HTMLElement | null;
      if (shouldBlockCallListArrowNavigation(active)) {
        return;
      }

      e.preventDefault();
      const curIdx = selectedSummary ? items.findIndex((x) => x.id === selectedSummary.id) : -1;
      const nextIdx =
        curIdx === -1
          ? 0
          : Math.max(0, Math.min(items.length - 1, curIdx + (e.key === 'ArrowDown' ? 1 : -1)));
      const target = items[nextIdx];
      if (target && target.id !== selectedSummary?.id) {
        selectCallRecord(target, true);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [items, selectedSummary, selectCallRecord]);

  const hasActiveFilters =
    selectedProjects.length > 0 ||
    selectedClients.length > 0 ||
    selectedUpstreams.length > 0 ||
    projectDraft.trim() !== '' ||
    clientDraft.trim() !== '' ||
    upstreamDraft.trim() !== '' ||
    status !== 'all' ||
    rangeSec !== DEFAULT_RANGE_SEC;

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const paginationTokens = useMemo(
    () => buildPaginationTokens(safePage, totalPages),
    [safePage, totalPages],
  );
  const rangeStart = total === 0 ? 0 : (safePage - 1) * pageSize + 1;
  const rangeEnd =
    total === 0
      ? 0
      : items.length > 0
        ? Math.min(total, rangeStart + items.length - 1)
        : Math.min(total, safePage * pageSize);

  const handleSearchClick = () => {
    let nextProjects = selectedProjects;
    let nextClients = selectedClients;
    let nextUpstreams = selectedUpstreams;

    if (projectDraft.trim()) {
      const pVal = normalizeCallProjectQueryValue(projectDraft);
      if (pVal && !nextProjects.includes(pVal)) nextProjects = [...nextProjects, pVal];
      setProjectDraft('');
      setSelectedProjects(nextProjects);
    }
    if (clientDraft.trim()) {
      const cVal = normalizeClientQueryInput(clientDraft);
      if (cVal && !nextClients.includes(cVal)) nextClients = [...nextClients, cVal];
      setClientDraft('');
      setSelectedClients(nextClients);
    }
    if (upstreamDraft.trim()) {
      const uVal = normalizeUpstreamQueryInput(upstreamDraft);
      if (uVal && !nextUpstreams.includes(uVal)) nextUpstreams = [...nextUpstreams, uVal];
      setUpstreamDraft('');
      setSelectedUpstreams(nextUpstreams);
    }

    setPage(1);
    void fetchCalls({
      projects: nextProjects,
      clients: nextClients,
      upstreams: nextUpstreams,
      page: 1,
    });
  };

  const handleResetFilters = () => {
    setSelectedProjects([]);
    setSelectedClients([]);
    setSelectedUpstreams([]);
    setProjectDraft('');
    setClientDraft('');
    setUpstreamDraft('');
    setStatus('all');
    setRangeSec(DEFAULT_RANGE_SEC);
    setPage(1);
    void fetchCalls({
      projects: [],
      clients: [],
      upstreams: [],
      status: 'all',
      rangeSec: DEFAULT_RANGE_SEC,
      page: 1,
    });
  };

  const handlePageChange = (nextPage: number) => {
    const target = Math.min(Math.max(1, nextPage), totalPages);
    if (target === safePage || loading) return;
    setPage(target);
    void fetchCalls({ page: target });
  };

  const handlePageSizeChange = (nextValue: string) => {
    const nextSize = Number(nextValue);
    if (!Number.isFinite(nextSize) || nextSize <= 0 || nextSize === pageSize) return;
    setPageSize(nextSize);
    setPage(1);
    void fetchCalls({ page: 1, pageSize: nextSize });
  };

  const handleConfirmClear = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      const res = await clearCallLogs();
      setClearDialogOpen(false);
      closeCallInspector();
      appToast.success(`已清除 ${res.deleted} 条调用日志`);
      setPage(1);
      await fetchCalls({ page: 1 });
      onCleared?.();
    } catch (err: unknown) {
      appToast.error('清除日志失败', getErrorMessage(err));
    } finally {
      setClearing(false);
    }
  };

  const activeCall = detail ?? selectedSummary;
  const inspectorOpen = selectedSummary !== null;
  const isSplitInspectorActive = isWideScreen && inspectorOpen;

  const formattedRequest = useMemo(() => {
    if (!detail?.requestJson) return null;
    return formatPayloadText(detail.requestJson);
  }, [detail?.requestJson]);

  const formattedResponse = useMemo(() => {
    if (!detail?.responseJson) return null;
    return formatPayloadText(detail.responseJson);
  }, [detail?.responseJson]);

  const upstreamTarget = useMemo(() => {
    if (!activeCall) {
      return {
        canReplay: false,
        canOpenUpstream: false,
        scope: 'global',
      };
    }
    return resolveCallUpstreamTarget(
      activeCall,
      upstreamsList,
      upstreamsLoaded,
      upstreamsLoadError,
    );
  }, [activeCall, upstreamsList, upstreamsLoaded, upstreamsLoadError]);

  const replayValidation = useMemo(() => validateArgsJson(replayArgsText), [replayArgsText]);
  const replayHasRedacted = useMemo(
    () => replayArgsText.includes(REDACTED_MARKER),
    [replayArgsText],
  );
  const replayFormattedOutput = useMemo(
    () => (replayResult ? formatPlaygroundOutput(replayResult) : ''),
    [replayResult],
  );

  const handleEnterReplay = () => {
    if (!activeCall || !upstreamTarget.canReplay) return;
    const initialJson =
      formattedRequest?.language === 'json'
        ? formattedRequest.text
        : detail?.requestJson?.trim() || '{}';
    setReplayArgsText(initialJson);
    setReplayResult(null);
    resetReplayCopied();
    setReplayMode(true);
  };

  const handleExecuteReplay = async () => {
    if (!activeCall || !upstreamTarget.canReplay || replayRunning || !replayValidation.valid) {
      return;
    }
    const seq = ++replaySeqRef.current;
    setReplayRunning(true);
    resetReplayCopied();
    try {
      const toolName = resolveCallOriginalToolName(activeCall.upstream, activeCall.tool);
      const res = await callUpstreamTool(upstreamTarget.scope, activeCall.upstream, {
        toolName,
        arguments: replayValidation.value,
      });
      if (!mountedRef.current || seq !== replaySeqRef.current) return;
      setReplayResult(res);
      if (res.ok) {
        appToast.success(`原地重新请求完成 (${formatDuration(res.durationMs)})`);
      }
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== replaySeqRef.current) return;
      setReplayResult({
        ok: false,
        isError: false,
        durationMs: 0,
        content: [],
        error: getErrorMessage(err, '重新请求执行失败'),
      });
    } finally {
      if (mountedRef.current && seq === replaySeqRef.current) {
        setReplayRunning(false);
      }
    }
  };

  const renderPayloadCard = (opts: {
    title: string;
    bytes?: number | null;
    truncated?: boolean;
    payload: { text: string; language: string } | null;
    emptyText: string;
    copyNotice: string;
    maxHeightClassName: string;
    loadingHeightClassName: string;
  }) => {
    const segments = opts.payload ? splitRedactedSegments(opts.payload.text) : null;
    return (
      <div className="min-w-0 overflow-hidden rounded-[9px] border border-border bg-card">
        <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border/80 px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-[0.75rem] font-semibold text-foreground">{opts.title}</span>
            {opts.bytes != null && (
              <span className="font-mono text-[0.6875rem] tabular-nums text-ink-3">
                {formatBytesSize(opts.bytes)}
              </span>
            )}
            {opts.truncated && (
              <span className="rounded-[5px] border border-amber-500/30 bg-amber-500/12 px-1.5 py-[1px] text-[0.65625rem] font-medium leading-none text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/14 dark:text-amber-300">
                已截断
              </span>
            )}
          </div>
          {opts.payload && !detailLoading && (
            <CopyButton
              value={opts.payload.text}
              showLabel
              labels={{ copy: '复制', copied: '已复制' }}
              onCopy={() => appToast.success(opts.copyNotice)}
              className="h-6 rounded-[6px] border-border px-1.5 text-[0.6875rem]"
            />
          )}
        </div>

        {detailLoading ? (
          <div className="p-3">
            <div
              className={cn(
                'animate-pulse rounded-[6px] bg-card-subtle',
                opts.loadingHeightClassName,
              )}
            />
          </div>
        ) : opts.payload ? (
          <pre
            className={cn(
              'w-full overflow-y-auto px-3 py-2.5 font-mono text-[0.71875rem] leading-relaxed whitespace-pre-wrap break-all text-foreground/90 select-text',
              opts.maxHeightClassName,
            )}
          >
            {segments?.map((seg, idx) =>
              seg.redacted ? (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: 静态顺序切片渲染
                  key={`redact-${idx}`}
                  className="inline-block rounded-[4px] border border-amber-500/35 bg-amber-500/12 px-1 py-[0.5px] font-semibold text-amber-700 dark:border-amber-400/35 dark:bg-amber-400/14 dark:text-amber-300"
                >
                  {seg.text}
                </span>
              ) : (
                // biome-ignore lint/suspicious/noArrayIndexKey: 静态顺序切片渲染
                <span key={`txt-${idx}`}>{seg.text}</span>
              ),
            )}
          </pre>
        ) : (
          <div className="px-3 py-4 text-center text-[0.71875rem] text-ink-3">{opts.emptyText}</div>
        )}
      </div>
    );
  };

  const renderAuditInspectorContent = (inDrawer: boolean) => {
    if (!activeCall) return null;

    const combinedTitle = formatCallCombinedToolName(activeCall.upstream, activeCall.tool);
    const statusDotClass = STATUS_DOT_CLASSES[activeCall.status] || 'bg-ink-3';
    const statusTextClass = STATUS_TEXT_CLASSES[activeCall.status] || 'text-ink-2';
    const statusLabel = STATUS_LABELS[activeCall.status] || activeCall.status;
    const scopeLabel = activeCall.project || '全局';
    const replayBtnNode = (
      <Button
        type="button"
        variant={replayMode ? 'default' : 'outline'}
        size="xs"
        disabled={!upstreamTarget.canReplay || detailLoading}
        onClick={handleEnterReplay}
        className="h-6.5 rounded-[6px] px-2 text-[0.71875rem]"
      >
        <ArrowCounterClockwise className="size-3" />
        重新请求
      </Button>
    );

    const viewServiceBtnNode = (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        disabled={!upstreamTarget.canOpenUpstream || !onOpenUpstream}
        onClick={() => {
          if (onOpenUpstream && upstreamTarget.canOpenUpstream) {
            onOpenUpstream(upstreamTarget.scope, activeCall.upstream);
          }
        }}
        className="h-6.5 rounded-[6px] px-2 text-[0.71875rem] text-ink-2 hover:text-foreground"
      >
        <span>查看服务</span>
        <ArrowSquareOut className="size-3" />
      </Button>
    );

    return (
      <div className={cn('flex min-h-0 flex-col', inDrawer ? 'h-full' : 'gap-3')}>
        {/* 审计面板头部：第 1 行完整工具名 + 第 2 行简洁元信息 + 操作栏 */}
        <div className={cn('space-y-2 border-b border-border', inDrawer ? 'px-5 py-3.5' : 'pb-3')}>
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-start gap-2 pt-0.5">
              <span
                aria-hidden="true"
                className={cn('mt-[5px] size-2 shrink-0 rounded-full', statusDotClass)}
              />
              <h2 className="min-w-0 flex-1 break-all font-mono text-[0.84375rem] leading-snug font-semibold text-foreground select-text">
                {combinedTitle}
              </h2>
            </div>

            <button
              type="button"
              aria-label="收起回到全宽表"
              title="收起回到全宽表"
              onClick={closeCallInspector}
              className="inline-flex size-6.5 shrink-0 items-center justify-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
            >
              <X className="size-3.5" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.71875rem] leading-snug text-ink-3">
            <span className={cn('font-medium', statusTextClass)}>{statusLabel}</span>
            <span aria-hidden="true">·</span>
            <span
              title={formatDurationExactMs(activeCall.durationMs)}
              className={cn('font-mono tabular-nums font-medium', statusTextClass)}
            >
              {formatDuration(activeCall.durationMs)}
            </span>
            <span aria-hidden="true">·</span>
            <span className="text-ink-2">{activeCall.agent || '未知客户端'}</span>
            <span aria-hidden="true">·</span>
            <span className={cn('text-ink-2', activeCall.project && 'font-mono')}>
              {scopeLabel}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">{formatTime(activeCall.ts)}</span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
            <div className="flex items-center gap-1.5">
              {upstreamTarget.disabledReason ? (
                <Tooltip content={upstreamTarget.disabledReason} side="bottom" sideOffset={6}>
                  <span className="inline-flex">{replayBtnNode}</span>
                </Tooltip>
              ) : (
                replayBtnNode
              )}

              {!upstreamTarget.canOpenUpstream && upstreamTarget.disabledReason ? (
                <Tooltip content={upstreamTarget.disabledReason} side="bottom" sideOffset={6}>
                  <span className="inline-flex">{viewServiceBtnNode}</span>
                </Tooltip>
              ) : (
                viewServiceBtnNode
              )}

              {!upstreamsLoaded && upstreamsLoadError && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => void loadAuxMeta()}
                  className="h-6.5 rounded-[6px] px-2 text-[0.71875rem]"
                >
                  <ArrowsClockwise className="size-3" />
                  重试加载服务索引
                </Button>
              )}
            </div>

            {activeCall.sessionId && (
              <button
                type="button"
                onClick={() => void copySessionId(activeCall.sessionId, '已复制会话 ID')}
                className={cn(
                  'inline-flex h-6 items-center gap-1 rounded-[6px] px-1.5 text-[0.6875rem] font-medium transition-colors cursor-pointer',
                  sessionCopied
                    ? 'text-emerald-700 dark:text-emerald-300'
                    : 'text-ink-3 hover:bg-surface-hover hover:text-foreground',
                )}
              >
                {sessionCopied ? (
                  <Check weight="bold" className="size-3" />
                ) : (
                  <Copy className="size-3" />
                )}
                <span>{sessionCopied ? '已复制' : '复制会话 ID'}</span>
              </button>
            )}
          </div>
        </div>

        {/* 主体区域：切换快照审计只读态与原地重新请求态 */}
        <div
          data-drawer-no-drag={inDrawer ? true : undefined}
          className={cn(
            'space-y-3',
            inDrawer ? 'flex-1 overflow-y-auto px-5 pt-4 pb-6' : 'min-w-0',
          )}
        >
          {replayMode ? (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Badge variant="info" className="rounded-[6px]">
                  原地重新请求 · 管理端独立通道
                </Badge>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setReplayMode(false)}
                  className="h-6 rounded-[6px] px-2 text-[0.6875rem] text-ink-2 hover:text-foreground"
                >
                  <ArrowLeft className="size-3" />
                  返回快照详情
                </Button>
              </div>

              {replayHasRedacted && (
                <div className="flex items-start gap-2 rounded-[7px] border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[0.71875rem] text-amber-800 dark:border-amber-400/35 dark:bg-amber-400/14 dark:text-amber-300">
                  <WarningCircle weight="fill" className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    入参含 <code className="font-mono font-semibold">[REDACTED]</code>{' '}
                    脱敏占位，请先补填真实值后再发起请求。
                  </span>
                </div>
              )}

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-[0.71875rem]">
                  <span className="font-medium text-ink-2">
                    请求入参 JSON（目标：
                    {upstreamTarget.scope === 'global' ? '全局' : upstreamTarget.scope} /{' '}
                    <code className="font-mono">{activeCall.upstream}</code>）
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={replayRunning || !replayValidation.valid}
                    onClick={() => {
                      if (replayValidation.valid) {
                        setReplayArgsText(JSON.stringify(replayValidation.value, null, 2));
                      }
                    }}
                    className="h-6 rounded-[6px] px-1.5 text-[0.65625rem]"
                  >
                    <Code className="size-3" />
                    格式化
                  </Button>
                </div>

                <Textarea
                  aria-label="原地重新请求入参 JSON"
                  value={replayArgsText}
                  onChange={(e) => setReplayArgsText(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                      e.preventDefault();
                      void handleExecuteReplay();
                    }
                  }}
                  rows={5}
                  spellCheck={false}
                  className={cn(
                    'min-h-[6.5rem] max-h-48 resize-y rounded-[8px] bg-card font-mono text-[0.75rem] leading-relaxed',
                    !replayValidation.valid && 'border-destructive/60',
                  )}
                />

                {!replayValidation.valid && (
                  <div className="inline-flex items-center gap-1 text-[0.6875rem] text-destructive">
                    <WarningCircle weight="fill" className="size-3.5 shrink-0" />
                    <span>{replayValidation.error}</span>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[0.6875rem] tabular-nums text-ink-3">
                  {replayRunning
                    ? '正在经由管理端隔离通道调用…'
                    : replayResult
                      ? `${replayResult.ok ? '✓ 重新请求完成' : '× 重新请求返回错误'} · ${formatDuration(replayResult.durationMs)}`
                      : '按 Ctrl + Enter 快捷发送'}
                </span>
                <Button
                  type="button"
                  size="sm"
                  disabled={replayRunning || !replayValidation.valid}
                  onClick={() => void handleExecuteReplay()}
                  className="h-7 rounded-[7px] px-3 text-[0.75rem]"
                >
                  {replayRunning ? (
                    <ArrowsClockwise className="size-3.5 animate-spin" />
                  ) : (
                    <Play weight="fill" className="size-3" />
                  )}
                  <span>{replayRunning ? '请求中…' : '发起重新请求'}</span>
                </Button>
              </div>

              {replayResult && (
                <div className="space-y-1.5 pt-1">
                  <div className="flex items-center justify-between gap-2 text-[0.6875rem] text-ink-2">
                    <span className="font-semibold">重新请求响应结果</span>
                    <button
                      type="button"
                      onClick={() =>
                        void copyReplayResult(replayFormattedOutput, '已复制重新请求结果')
                      }
                      className={cn(
                        'inline-flex h-5.5 items-center gap-1 rounded-[5px] border px-1.5 text-[0.65625rem] font-medium transition-colors cursor-pointer',
                        replayCopied
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          : 'border-border bg-card text-ink-2 hover:text-foreground',
                      )}
                    >
                      {replayCopied ? (
                        <Check weight="bold" className="size-3" />
                      ) : (
                        <Copy className="size-3" />
                      )}
                      <span>{replayCopied ? '已复制' : '复制 JSON'}</span>
                    </button>
                  </div>
                  <pre
                    className={cn(
                      'max-h-60 w-full overflow-auto rounded-[8px] border px-3 py-2.5 font-mono text-[0.71875rem] leading-relaxed whitespace-pre-wrap break-all select-text',
                      replayResult.ok
                        ? 'border-emerald-500/35 bg-card text-emerald-800 dark:border-emerald-400/38 dark:text-emerald-300'
                        : replayResult.isError
                          ? 'border-amber-500/35 bg-amber-500/8 text-amber-900 dark:text-amber-200'
                          : 'border-red-500/35 bg-red-500/8 text-red-700 dark:text-red-300',
                    )}
                  >
                    {replayFormattedOutput}
                  </pre>
                </div>
              )}
            </div>
          ) : (
            <>
              {detailError && (
                <div className="flex items-start gap-2 rounded-[8px] border border-destructive/30 bg-destructive/6 px-3 py-2 text-[0.71875rem] text-destructive">
                  <WarningCircle className="mt-0.5 size-3.5 shrink-0" />
                  <span>{detailError}</span>
                </div>
              )}

              {activeCall.error && (
                <div className="rounded-[8px] border border-red-500/25 bg-red-500/8 px-3 py-2 text-[0.71875rem] leading-relaxed text-red-700 dark:text-red-300 break-words">
                  <strong className="font-semibold">拦截 / 错误：</strong>
                  <span className="font-mono">{activeCall.error}</span>
                </div>
              )}

              {renderPayloadCard({
                title: '请求入参',
                bytes: detail?.requestBytes,
                truncated: detail?.requestTruncated,
                payload: formattedRequest,
                emptyText: '该记录未采集入参',
                copyNotice: '已复制请求入参',
                maxHeightClassName: 'max-h-56',
                loadingHeightClassName: 'h-16',
              })}

              {renderPayloadCard({
                title: '响应结果',
                bytes: detail?.responseBytes,
                truncated: detail?.responseTruncated,
                payload: formattedResponse,
                emptyText: activeCall.error ? '本次调用未返回结构化结果' : '该记录未采集出参',
                copyNotice: '已复制响应结果',
                maxHeightClassName: 'max-h-64',
                loadingHeightClassName: 'h-20',
              })}
            </>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* 顶部两行对调过滤面板 */}
      <div className="rounded-[11px] border border-border bg-card-subtle">
        {/* 第一行：[项目] [客户端] [服务] [时间范围] [放大镜 · 搜索] */}
        <div className="flex flex-wrap items-center gap-2 p-3">
          <MultiFilterCombobox
            variant="project"
            placeholder="项目"
            ariaLabel="按项目多选筛选"
            values={selectedProjects}
            options={projectOptions}
            draftValue={projectDraft}
            onDraftChange={setProjectDraft}
            isDark={isDark}
            normalizeFreeInput={normalizeCallProjectQueryValue}
            onChange={(next) => {
              setSelectedProjects(next);
              setPage(1);
              void fetchCalls({ projects: next, page: 1 });
            }}
          />

          <MultiFilterCombobox
            variant="client"
            placeholder="客户端"
            ariaLabel="按客户端多选筛选"
            values={selectedClients}
            options={clientOptions}
            draftValue={clientDraft}
            onDraftChange={setClientDraft}
            isDark={isDark}
            normalizeFreeInput={normalizeClientQueryInput}
            onChange={(next) => {
              setSelectedClients(next);
              setPage(1);
              void fetchCalls({ clients: next, page: 1 });
            }}
          />

          <MultiFilterCombobox
            variant="upstream"
            placeholder="服务"
            ariaLabel="按服务多选筛选"
            values={selectedUpstreams}
            options={upstreamOptions}
            draftValue={upstreamDraft}
            onDraftChange={setUpstreamDraft}
            isDark={isDark}
            normalizeFreeInput={normalizeUpstreamQueryInput}
            onChange={(next) => {
              setSelectedUpstreams(next);
              setPage(1);
              void fetchCalls({ upstreams: next, page: 1 });
            }}
          />

          <Select
            value={rangeSec}
            onValueChange={(nextRange) => {
              setRangeSec(nextRange);
              setPage(1);
              void fetchCalls({ rangeSec: nextRange, page: 1 });
            }}
          >
            <SelectTrigger className="h-8 w-32 shrink-0 rounded-[7px] bg-card px-2.5 text-[0.75rem]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="3600">最近 1 小时</SelectItem>
              <SelectItem value="86400">最近 24 小时</SelectItem>
              <SelectItem value="604800">最近 7 天</SelectItem>
              <SelectItem value="2592000">最近 30 天</SelectItem>
              <SelectItem value="0">全部时间</SelectItem>
            </SelectContent>
          </Select>

          <Button
            size="sm"
            disabled={loading}
            onClick={handleSearchClick}
            className="h-8 shrink-0 rounded-[7px] px-3 text-[0.75rem]"
          >
            <MagnifyingGlass className={cn('size-3.5', loading && 'opacity-60')} />
            搜索
          </Button>

          {hasActiveFilters && (
            <Button
              variant="ghost"
              size="sm"
              disabled={loading}
              onClick={handleResetFilters}
              className="h-8 shrink-0 rounded-[7px] px-2.5 text-[0.75rem] text-ink-2 hover:text-foreground"
            >
              <ArrowCounterClockwise className="size-3.5" />
              重置
            </Button>
          )}
        </div>

        {/* 第二行：状态分段器 + 右侧脱敏载荷开关与清除日志 */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-border px-3 py-2.5">
          <Tabs
            value={status}
            onValueChange={(nextStatus) => {
              setStatus(nextStatus);
              setPage(1);
              void fetchCalls({ status: nextStatus, page: 1 });
            }}
            variant="segment"
          >
            <TabsList className="rounded-[7px] border border-border bg-card p-0.5">
              <TabsTrigger value="all" className="px-2.5 py-1 text-[0.75rem]">
                全部
              </TabsTrigger>
              <TabsTrigger value="ok" className="px-2.5 py-1 text-[0.75rem]">
                成功
              </TabsTrigger>
              <TabsTrigger value="tool_error" className="px-2.5 py-1 text-[0.75rem]">
                工具错误
              </TabsTrigger>
              <TabsTrigger value="failed" className="px-2.5 py-1 text-[0.75rem]">
                调用失败
              </TabsTrigger>
              <TabsTrigger value="blocked" className="px-2.5 py-1 text-[0.75rem]">
                已拦截
              </TabsTrigger>
              <TabsTrigger value="cancelled" className="px-2.5 py-1 text-[0.75rem]">
                已取消
              </TabsTrigger>
            </TabsList>
          </Tabs>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5">
              {recordCallPayloads === null ? (
                <span
                  aria-hidden="true"
                  className="mx-[6px] my-[3.5px] inline-block h-[20px] w-[34px] shrink-0 animate-pulse rounded-[6px] bg-secondary"
                />
              ) : (
                <DesktopSwitch
                  checked={recordCallPayloads}
                  disabled={savingRecordPayloads}
                  onCheckedChange={(checked) => void handleToggleRecordPayloads(checked)}
                  ariaLabel="记录调用入参/出参（自动脱敏）"
                />
              )}
              <span className="text-[0.75rem] font-medium text-foreground select-none">
                记录调用入参/出参（自动脱敏）
              </span>
              <InfoTooltip
                ariaLabel="记录调用入参/出参说明"
                side="bottom"
                content="开启后自动脱敏并记录每次工具调用的请求入参与返回结果（单条上限 32 KB）；关闭后仅记录基础元数据，不影响历史已记录内容。"
              />
              {settingsError && recordCallPayloads === null && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={settingsLoading}
                  onClick={() => void fetchRecordPayloadSetting()}
                  className="h-6 rounded-[6px] px-1.5 text-[0.6875rem] text-destructive"
                >
                  重试读取
                </Button>
              )}
            </div>

            <span className="h-3.5 w-px bg-border" aria-hidden="true" />
            <span className="text-[0.71875rem] tabular-nums text-ink-3">共 {total} 条</span>
            <Button
              variant="destructive"
              size="sm"
              disabled={total === 0 || clearing}
              onClick={() => setClearDialogOpen(true)}
              className="h-7 rounded-[7px] px-2.5 text-[0.71875rem]"
            >
              <Trash className="size-3.5" />
              清除日志
            </Button>
          </div>
        </div>
      </div>

      {/* 宽屏默认全宽 8 列表 -> 点击行展开无遮罩右栏极简审计面板 */}
      <div
        className={cn(
          'grid grid-cols-1 items-start gap-3',
          isSplitInspectorActive &&
            'lg:grid-cols-[minmax(0,1fr)_396px] xl:grid-cols-[minmax(0,1fr)_416px]',
        )}
      >
        <section className="min-w-0 rounded-[11px] border border-border bg-card">
          <div className={cn('rounded-t-[11px]', !isSplitInspectorActive && 'overflow-x-auto')}>
            <table
              className={cn(
                'w-full table-fixed border-collapse text-left',
                !isSplitInspectorActive && 'min-w-[680px]',
              )}
            >
              <thead>
                <tr className="border-b border-border bg-card-subtle/70 text-[0.71875rem] font-semibold text-ink-3 select-none">
                  <th
                    className={cn(
                      'py-2 pl-2.5 pr-2 font-semibold',
                      isSplitInspectorActive ? 'w-[68px]' : 'w-[122px]',
                    )}
                  >
                    时间
                  </th>
                  <th
                    className={cn(
                      'px-2 py-2 font-semibold',
                      isSplitInspectorActive ? 'w-[64px]' : 'w-[86px]',
                    )}
                  >
                    项目
                  </th>
                  <th
                    className={cn(
                      'px-2 py-2 font-semibold',
                      isSplitInspectorActive ? 'w-[96px]' : 'w-[138px]',
                    )}
                  >
                    客户端
                  </th>
                  {!isSplitInspectorActive && (
                    <th className="w-[104px] px-2 py-2 font-semibold">服务</th>
                  )}
                  <th className="px-2 py-2 font-semibold">
                    {isSplitInspectorActive ? '服务 / 工具名' : '工具名'}
                  </th>
                  <th
                    className={cn(
                      'py-2 font-semibold text-right',
                      isSplitInspectorActive ? 'w-[82px] pl-2 pr-2.5' : 'w-[74px] px-2',
                    )}
                  >
                    耗时
                  </th>
                  {!isSplitInspectorActive && (
                    <>
                      <th className="w-[88px] px-2 py-2 font-semibold">状态</th>
                      <th className="w-[16%] py-2 pl-2 pr-2.5 font-semibold">错误摘要</th>
                    </>
                  )}
                </tr>
              </thead>

              <tbody
                className={cn(
                  'divide-y divide-border transition-opacity',
                  loading && items.length > 0 && 'opacity-65',
                )}
              >
                {items.length === 0 ? (
                  <tr>
                    <td
                      colSpan={isSplitInspectorActive ? 5 : 8}
                      className="py-12 text-center text-[0.78125rem] text-ink-3"
                    >
                      {loading ? '加载调用记录中…' : '暂无匹配的调用记录'}
                    </td>
                  </tr>
                ) : (
                  items.map((c) => {
                    const isSelected = selectedSummary?.id === c.id;
                    const toolLabel = isSplitInspectorActive
                      ? formatCallCombinedToolName(c.upstream, c.tool)
                      : c.tool;
                    const fullTimeText = formatTime(c.ts);
                    const dotClass = STATUS_DOT_CLASSES[c.status] || 'bg-ink-3';
                    const statusLabel = STATUS_LABELS[c.status] || c.status;
                    const exactMs = formatDurationExactMs(c.durationMs);
                    const durationTitle = isSplitInspectorActive
                      ? exactMs
                        ? `${statusLabel} · ${exactMs}`
                        : statusLabel
                      : exactMs;

                    return (
                      <tr
                        key={c.id}
                        tabIndex={0}
                        onClick={() => selectCallRecord(c, false)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            selectCallRecord(c, false);
                          }
                        }}
                        className={cn(
                          'text-[0.78125rem] transition-colors cursor-pointer outline-none',
                          isSelected
                            ? 'bg-indigo-500/[0.08] dark:bg-indigo-400/[0.12]'
                            : 'hover:bg-card-subtle/70 focus-visible:bg-card-subtle',
                        )}
                      >
                        <td
                          title={fullTimeText}
                          className="py-2 pl-2.5 pr-2 align-middle font-mono text-[0.71875rem] tabular-nums text-ink-2 whitespace-nowrap"
                        >
                          {isSplitInspectorActive ? formatCallTimeCompact(c.ts) : fullTimeText}
                        </td>

                        <td className="px-2 py-2 align-middle">
                          <div className="min-w-0">
                            {c.project ? (
                              (() => {
                                const tagStyle = resolveProjectTagStyle(
                                  projectColorMap.get(c.project),
                                  isDark,
                                );
                                return (
                                  <span
                                    title={c.project}
                                    className="inline-flex max-w-full items-center gap-1 rounded-[5px] border px-1.5 py-[1px] text-[0.6875rem] font-medium"
                                    style={{
                                      backgroundColor: tagStyle.backgroundColor,
                                      borderColor: tagStyle.borderColor,
                                      color: tagStyle.color,
                                    }}
                                  >
                                    <span
                                      className="size-1.5 shrink-0 rounded-full"
                                      style={{ backgroundColor: tagStyle.hex }}
                                    />
                                    <span className="truncate">{c.project}</span>
                                  </span>
                                );
                              })()
                            ) : (
                              <span className="inline-block max-w-full truncate rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.6875rem] font-medium text-ink-2">
                                全局
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="px-2 py-2 align-middle">
                          <div className="min-w-0">
                            {c.agent ? (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  const norm = normalizeClientQueryInput(c.clientKind || c.agent);
                                  if (!selectedClients.includes(norm)) {
                                    const next = [...selectedClients, norm];
                                    setSelectedClients(next);
                                    setPage(1);
                                    void fetchCalls({ clients: next, page: 1 });
                                  }
                                }}
                                className="inline-flex max-w-full items-center gap-1 rounded-[6px] bg-secondary/80 py-[2px] pr-1.5 pl-[3px] text-[0.6875rem] font-medium text-foreground transition-colors hover:bg-secondary cursor-pointer"
                                title={`添加客户端 ${c.agent} 筛选`}
                              >
                                <ClientAvatar
                                  name={c.agent}
                                  clientKind={c.clientKind}
                                  isDark={isDark}
                                  size="xs"
                                />
                                <span className="truncate">{c.agent}</span>
                              </button>
                            ) : (
                              <span className="text-[0.75rem] text-ink-3">—</span>
                            )}
                          </div>
                        </td>

                        {!isSplitInspectorActive && (
                          <td className="px-2 py-2 align-middle">
                            <div className="flex min-w-0 items-center">
                              {renderCallUpstreamLabel(c.upstream)}
                            </div>
                          </td>
                        )}

                        <td className="px-2 py-2 align-middle">
                          <div
                            title={toolLabel}
                            className={cn(
                              'truncate font-mono text-[0.71875rem]',
                              c.status === 'blocked' ? 'text-ink-3' : 'text-foreground/95',
                            )}
                          >
                            {toolLabel}
                          </div>
                        </td>

                        <td
                          title={durationTitle}
                          className={cn(
                            'py-2 align-middle text-right font-mono text-[0.71875rem] tabular-nums whitespace-nowrap',
                            isSplitInspectorActive ? 'pl-2 pr-2.5' : 'px-2',
                            resolveCallDurationClassName(c.status),
                          )}
                        >
                          {isSplitInspectorActive ? (
                            <span className="inline-flex items-center justify-end gap-1.5">
                              <span
                                aria-hidden="true"
                                className={cn('size-[6px] shrink-0 rounded-full', dotClass)}
                              />
                              <span>{formatDuration(c.durationMs)}</span>
                            </span>
                          ) : (
                            formatDuration(c.durationMs)
                          )}
                        </td>

                        {!isSplitInspectorActive && (
                          <>
                            <td className="px-2 py-2 align-middle">
                              <Badge variant={STATUS_VARIANTS[c.status] || 'secondary'} dot>
                                {statusLabel}
                              </Badge>
                            </td>
                            <td className="py-2 pl-2 pr-2.5 align-middle">
                              <div
                                title={c.error || undefined}
                                className="truncate font-mono text-[0.71875rem] text-ink-3"
                              >
                                {c.error || '—'}
                              </div>
                            </td>
                          </>
                        )}
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* 表格底部分页栏 */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-b-[11px] border-t border-border bg-card-subtle/60 px-3.5 py-2.5">
            <div className="flex items-center gap-2 text-[0.75rem] tabular-nums text-ink-3">
              {total > 0 ? (
                <span>
                  共 <strong className="font-medium text-foreground">{total}</strong> 条 · 当前{' '}
                  {rangeStart}–{rangeEnd} · 第 {safePage} / {totalPages} 页
                </span>
              ) : (
                <span>共 0 条 · 第 1 / 1 页</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={String(pageSize)}
                disabled={loading}
                onValueChange={handlePageSizeChange}
              >
                <SelectTrigger className="h-7 w-[104px] rounded-[7px] border-border bg-card px-2 text-[0.75rem] tabular-nums">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="min-w-[6.5rem]">
                  {PAGE_SIZE_OPTIONS.map((size) => (
                    <SelectItem
                      key={size}
                      value={String(size)}
                      className="h-7 text-[0.75rem] tabular-nums"
                    >
                      {`${size} 条/页`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <nav
                aria-label="调用日志分页"
                className="flex shrink-0 flex-nowrap items-center gap-1"
              >
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={loading || safePage <= 1}
                  onClick={() => handlePageChange(safePage - 1)}
                  className="h-7 rounded-[7px] border-border bg-card px-2 text-[0.75rem] text-ink-2 hover:text-foreground"
                >
                  <CaretLeft className="size-3.5" />
                  上一页
                </Button>

                {paginationTokens.map((token) =>
                  typeof token === 'number' ? (
                    <button
                      key={token}
                      type="button"
                      disabled={loading}
                      aria-label={`第 ${token} 页`}
                      aria-current={token === safePage ? 'page' : undefined}
                      onClick={() => handlePageChange(token)}
                      className={cn(
                        'press inline-flex h-7 min-w-7 items-center justify-center rounded-[7px] border px-1.5 text-[0.75rem] tabular-nums transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-45',
                        token === safePage
                          ? 'border-transparent bg-primary font-medium text-primary-foreground'
                          : 'border-border bg-card text-ink-2 hover:bg-surface-hover hover:text-foreground',
                      )}
                    >
                      {token}
                    </button>
                  ) : (
                    <span
                      key={token}
                      aria-hidden="true"
                      className="inline-flex h-7 min-w-6 items-center justify-center px-1 text-[0.75rem] text-ink-3 select-none"
                    >
                      …
                    </span>
                  ),
                )}

                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={loading || safePage >= totalPages}
                  onClick={() => handlePageChange(safePage + 1)}
                  className="h-7 rounded-[7px] border-border bg-card px-2 text-[0.75rem] text-ink-2 hover:text-foreground"
                >
                  下一页
                  <CaretRight className="size-3.5" />
                </Button>
              </nav>
            </div>
          </div>
        </section>

        {/* 宽屏右侧无遮罩审计分栏 */}
        {isSplitInspectorActive && activeCall && (
          <aside
            aria-label="调用审计详情面板"
            className="sticky top-0 min-w-0 rounded-[11px] border border-border-strong bg-card-subtle p-4"
          >
            {renderAuditInspectorContent(false)}
          </aside>
        )}
      </div>

      {/* 窄屏自动回退抽屉 */}
      <AppDrawer
        open={!isWideScreen && inspectorOpen}
        onOpenChange={(open) => {
          if (!open) closeCallInspector();
        }}
        side="right"
        ariaLabel="调用详情"
        labels={{ close: '关闭' }}
        className="w-[min(520px,calc(100%-24px))]"
      >
        <div data-calls-inspector-drawer="" className="flex min-h-0 flex-1 flex-col">
          {renderAuditInspectorContent(true)}
        </div>
      </AppDrawer>

      {/* 清除调用日志二次确认弹窗 */}
      <ConfirmDialog
        open={clearDialogOpen}
        onOpenChange={setClearDialogOpen}
        title="确认清除全部调用日志"
        description="将清空全部历史调用日志，此操作不可恢复，不影响现有 MCP 配置与连接。"
        confirmText="确认清除"
        busyText="清除中…"
        busy={clearing}
        onConfirm={handleConfirmClear}
      />
    </div>
  );
}
