import {
  ArrowCounterClockwise,
  ArrowLeft,
  ArrowSquareOut,
  ArrowsClockwise,
  CaretLeft,
  CaretRight,
  Code,
  MagnifyingGlass,
  Play,
  Trash,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ClientAvatar, PRESET_CLIENT_OPTIONS } from '@/components/client-icon';
import { REDACTED_MARKER, splitRedactedSegments } from '@/components/code-snippet';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { DesktopSwitch } from '@/components/desktop-switch';
import { CopyButton } from '@/components/motion/copy-button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Tooltip } from '@/components/motion/tooltip';
import { MultiFilterCombobox, type MultiFilterOption } from '@/components/multi-filter-combobox';
import { formatPlaygroundOutput, validateArgsJson } from '@/components/tool-playground-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { AppDrawer } from '@/components/ui/overlays';
import {
  type CallDetailRecord,
  type CallRecord,
  type CallStatusCounts,
  type CallUpstreamToolResult,
  callUpstreamTool,
  clearCallLogs,
  fetchTokens,
  fetchUpstreamDetail,
  GLOBAL_PROJECT_SENTINEL,
  getCallDetail,
  listCalls,
  listProjects,
  listUpstreams,
  normalizeCallProjectQueryValue,
  type OverviewResponse,
  type ProjectSummary,
  type TokensResponse,
  type ToolAnnotations,
  type UpstreamSummary,
} from '@/lib/api';
import {
  buildCallsCacheKey,
  buildPaginationTokens,
  type CallQueryState,
  type CallsCacheEntry,
  DEFAULT_CALLS_CACHE_KEY,
  DEFAULT_PAGE_SIZE,
  DEFAULT_RANGE_SEC,
  formatBytesSize,
  formatCallCombinedToolName,
  formatCallTimeCompact,
  formatPayloadText,
  isWriteReplayTool,
  normalizeClientQueryInput,
  normalizeUpstreamQueryInput,
  PAGE_SIZE_OPTIONS,
  resolveCallDurationClassName,
  resolveCallOriginalToolName,
  resolveCallUpstreamTarget,
  resolveDrilldownErrorStatus,
  STATUS_DOT_CLASSES,
  STATUS_LABELS,
  STATUS_TEXT_CLASSES,
  STATUS_VARIANTS,
  shouldBlockCallListArrowNavigation,
} from '@/lib/call-helpers';
import {
  formatDuration,
  formatDurationExactMs,
  formatTime,
  getErrorMessage,
  normalizeVisibilityClientId,
} from '@/lib/format';
import { clearPageCache, readPageCache, writePageCache } from '@/lib/page-cache';
import { resolveProjectColorHex, resolveProjectTagStyle } from '@/lib/palette';
import { useTheme } from '@/lib/theme';
import { appToast, useCopyFeedback } from '@/lib/toast';
import { cn } from '@/lib/utils';

const KEYBOARD_NAV_DEBOUNCE_MS = 90;
const KEYWORD_DEBOUNCE_MS = 260;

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

export interface CallsInitialFilter {
  seq: number;
  upstream: string;
  keyword?: string;
  status?: string;
  preferErrorStatus?: boolean;
  autoExpandFirstError?: boolean;
}

export interface CallsPageProps {
  refreshTrigger: number;
  projects?: OverviewResponse['projects'];
  sharedUpstreams?: UpstreamSummary[];
  initialFilter?: CallsInitialFilter | null;
  onClearInitialFilter?: () => void;
  onCleared?: () => void;
  onOpenUpstream?: (scope: string, name: string) => void;
}

export function CallsPage({
  refreshTrigger,
  projects,
  sharedUpstreams,
  initialFilter,
  onClearInitialFilter,
  onCleared,
  onOpenUpstream,
}: CallsPageProps) {
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';

  const [isWideScreen, setIsWideScreen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 1024px)').matches : true,
  );

  const initialCache = !initialFilter
    ? readPageCache<CallsCacheEntry>(DEFAULT_CALLS_CACHE_KEY)
    : undefined;
  const [fallbackProjects, setFallbackProjects] = useState<ProjectSummary[]>([]);
  const [fallbackUpstreams, setFallbackUpstreams] = useState<UpstreamSummary[]>([]);
  const [fallbackUpstreamsLoaded, setFallbackUpstreamsLoaded] = useState(false);
  const [upstreamsLoadError, setUpstreamsLoadError] = useState<string | null>(null);
  const [registeredTokens, setRegisteredTokens] = useState<TokensResponse['entryTokens']>(
    () => readPageCache<TokensResponse>('tokens:data')?.entryTokens ?? [],
  );
  const upstreamsList = sharedUpstreams ?? fallbackUpstreams;
  const upstreamsLoaded = sharedUpstreams !== undefined || fallbackUpstreamsLoaded;

  const [items, setItems] = useState<CallRecord[]>(() => initialCache?.items ?? []);
  const [statusCounts, setStatusCounts] = useState<CallStatusCounts | null>(
    () => initialCache?.statusCounts ?? null,
  );
  const [total, setTotal] = useState(() => initialCache?.total ?? 0);
  const [page, setPage] = useState(() => initialCache?.page ?? 1);
  const [pageSize, setPageSize] = useState<number>(
    () => initialCache?.pageSize ?? DEFAULT_PAGE_SIZE,
  );

  const [selectedProjects, setSelectedProjects] = useState<string[]>([]);
  const [selectedClients, setSelectedClients] = useState<string[]>([]);
  const [selectedUpstreams, setSelectedUpstreams] = useState<string[]>([]);
  const [projectDraft, setProjectDraft] = useState('');
  const [clientDraft, setClientDraft] = useState('');
  const [upstreamDraft, setUpstreamDraft] = useState('');
  const [keyword, setKeyword] = useState('');

  const [status, setStatus] = useState('all');
  const [rangeSec, setRangeSec] = useState(DEFAULT_RANGE_SEC);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [loading, setLoading] = useState(() => !initialCache);
  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  // 审计详情与原地重新请求状态
  const [selectedSummary, setSelectedSummary] = useState<CallRecord | null>(null);
  const [detail, setDetail] = useState<CallDetailRecord | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [replayMode, setReplayMode] = useState(false);
  const [replayArgsText, setReplayArgsText] = useState('{}');
  const [replayRunning, setReplayRunning] = useState(false);
  const [replayResult, setReplayResult] = useState<CallUpstreamToolResult | null>(null);
  const [replayToolAnnotations, setReplayToolAnnotations] = useState<ToolAnnotations | null>(null);
  const [confirmWriteReplayOpen, setConfirmWriteReplayOpen] = useState(false);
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

  const currentQuery: CallQueryState = {
    projects: selectedProjects,
    clients: selectedClients,
    upstreams: selectedUpstreams,
    keyword,
    status,
    rangeSec,
    page,
    pageSize,
  };
  const queryRef = useRef<CallQueryState>(currentQuery);
  queryRef.current = currentQuery;

  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const replaySeqRef = useRef(0);
  const replayMetaSeqRef = useRef(0);
  const metaSeqRef = useRef(0);
  const navDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const keywordDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastInitialFilterSeqRef = useRef<number | null>(null);
  const hasFetchedOnceRef = useRef(false);
  const hasInitialCacheRef = useRef(Boolean(initialCache));
  const autoRefreshRef = useRef(autoRefresh);
  autoRefreshRef.current = autoRefresh;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      detailSeqRef.current += 1;
      replaySeqRef.current += 1;
      replayMetaSeqRef.current += 1;
      clearTimeout(navDebounceTimerRef.current);
      clearTimeout(keywordDebounceTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = (ev: MediaQueryListEvent) => setIsWideScreen(ev.matches);
    setIsWideScreen(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // 拉取下拉多选辅助索引数据（仅未透传共享索引时回退拉取上游与项目列表）
  const loadAuxMeta = useCallback(async () => {
    const seq = ++metaSeqRef.current;
    const [upsOutcome, tokRes, projRes] = await Promise.all([
      sharedUpstreams === undefined
        ? listUpstreams()
            .then((res) => ({ ok: true as const, res }))
            .catch((err: unknown) => ({ ok: false as const, err }))
        : Promise.resolve(null),
      fetchTokens().catch(() => null),
      projects === undefined ? listProjects().catch(() => null) : Promise.resolve(null),
    ]);
    if (!mountedRef.current || seq !== metaSeqRef.current) return;
    if (upsOutcome !== null) {
      if (upsOutcome.ok) {
        setFallbackUpstreams(upsOutcome.res.items || []);
        setFallbackUpstreamsLoaded(true);
        setUpstreamsLoadError(null);
      } else {
        setUpstreamsLoadError(getErrorMessage(upsOutcome.err, '加载服务索引失败'));
      }
    }
    if (tokRes) {
      setRegisteredTokens(tokRes.entryTokens || []);
    }
    if (projRes) {
      setFallbackProjects(projRes.items || []);
    }
  }, [projects, sharedUpstreams]);

  useEffect(() => {
    void refreshTrigger;
    void loadAuxMeta();
  }, [loadAuxMeta, refreshTrigger]);

  const fetchCalls = useCallback(
    async (
      overrides?: Partial<CallQueryState>,
      options?: { autoExpandFirstError?: boolean; silent?: boolean },
    ): Promise<{ items: CallRecord[]; statusCounts: CallStatusCounts | null }> => {
      const seq = ++listSeqRef.current;
      const prevPage = queryRef.current.page;
      const prevPageSize = queryRef.current.pageSize;
      const effective: CallQueryState = {
        ...queryRef.current,
        ...overrides,
      };
      if (!options?.silent) setLoading(true);
      try {
        const sec = Number(effective.rangeSec);
        const since =
          Number.isFinite(sec) && sec > 0 ? Math.floor(Date.now() / 1000) - sec : undefined;

        const res = await listCalls({
          project: effective.projects,
          client: effective.clients,
          upstream: effective.upstreams,
          keyword: effective.keyword,
          status: effective.status,
          since,
          page: effective.page,
          pageSize: effective.pageSize,
        });
        if (!mountedRef.current || seq !== listSeqRef.current) {
          return { items: [], statusCounts: null };
        }
        const nextTotal = Number.isFinite(res.total) ? Math.max(0, res.total) : 0;
        const nextPage = Number.isFinite(res.page) && res.page >= 1 ? Math.floor(res.page) : 1;
        const nextPageSize =
          Number.isFinite(res.pageSize) && res.pageSize >= 1
            ? Math.floor(res.pageSize)
            : effective.pageSize;

        const nextItems = res.items || [];
        const nextStatusCounts = res.statusCounts ?? null;
        writePageCache<CallsCacheEntry>(
          buildCallsCacheKey({ ...effective, page: nextPage, pageSize: nextPageSize }),
          {
            items: nextItems,
            statusCounts: nextStatusCounts,
            total: nextTotal,
            page: nextPage,
            pageSize: nextPageSize,
          },
        );
        setItems(nextItems);
        setStatusCounts(nextStatusCounts);
        setTotal(nextTotal);
        setPage(nextPage);
        setPageSize(nextPageSize);
        if (!options?.autoExpandFirstError) {
          setSelectedSummary((cur) => {
            if (!cur) return null;
            const hit = nextItems.find((item) => item.id === cur.id);
            return hit ?? cur;
          });
        }
        return { items: nextItems, statusCounts: nextStatusCounts };
      } catch (err: unknown) {
        if (mountedRef.current && seq === listSeqRef.current) {
          setPage(prevPage);
          setPageSize(prevPageSize);
          appToast.error('查询调用日志失败', getErrorMessage(err));
        }
        return { items: [], statusCounts: null };
      } finally {
        if (mountedRef.current && seq === listSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    void refreshTrigger;
    const isRevalidate = hasFetchedOnceRef.current;
    if (isRevalidate && !autoRefreshRef.current) return;
    hasFetchedOnceRef.current = true;
    void fetchCalls(undefined, { silent: isRevalidate || hasInitialCacheRef.current });
  }, [fetchCalls, refreshTrigger]);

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

  const resetReplayState = useCallback(() => {
    replaySeqRef.current += 1;
    replayMetaSeqRef.current += 1;
    setReplayMode(false);
    setReplayRunning(false);
    setReplayResult(null);
    setReplayToolAnnotations(null);
    setConfirmWriteReplayOpen(false);
    resetReplayCopied();
  }, [resetReplayCopied]);

  const selectCallRecord = useCallback(
    (record: CallRecord, debounced = false) => {
      clearTimeout(navDebounceTimerRef.current);
      const seq = ++detailSeqRef.current;
      setSelectedSummary(record);
      resetReplayState();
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
    [loadCallDetailById, resetReplayState, resetSessionCopied],
  );

  const closeCallInspector = useCallback(() => {
    clearTimeout(navDebounceTimerRef.current);
    detailSeqRef.current += 1;
    setSelectedSummary(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
    resetReplayState();
    resetSessionCopied();
  }, [resetReplayState, resetSessionCopied]);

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

  // 响应从 MCP 工具失败数直达的筛选，自动切至失败状态并展开首条报错
  useEffect(() => {
    if (!initialFilter || initialFilter.seq === lastInitialFilterSeqRef.current) return;
    lastInitialFilterSeqRef.current = initialFilter.seq;
    const nextUpstreams = initialFilter.upstream ? [initialFilter.upstream] : [];
    const nextKeyword = initialFilter.keyword?.trim() ?? '';
    const explicitStatus = initialFilter.status?.trim() || '';
    const initialStatus = explicitStatus || 'all';
    const baseQuery: Partial<CallQueryState> = {
      projects: [],
      clients: [],
      upstreams: nextUpstreams,
      keyword: nextKeyword,
      rangeSec: DEFAULT_RANGE_SEC,
      page: 1,
    };
    setSelectedProjects([]);
    setSelectedClients([]);
    setSelectedUpstreams(nextUpstreams);
    setProjectDraft('');
    setClientDraft('');
    setUpstreamDraft('');
    setKeyword(nextKeyword);
    setStatus(initialStatus);
    setRangeSec(DEFAULT_RANGE_SEC);
    setPage(1);
    onClearInitialFilter?.();

    const expandFirst = Boolean(initialFilter.autoExpandFirstError);
    const shouldFocusErrorTab = !explicitStatus && Boolean(initialFilter.preferErrorStatus);
    void fetchCalls(
      { ...baseQuery, status: initialStatus },
      { autoExpandFirstError: expandFirst },
    ).then(async (firstResult) => {
      if (!mountedRef.current) return;
      let finalItems = firstResult.items;
      if (shouldFocusErrorTab) {
        const targetErrStatus = resolveDrilldownErrorStatus(
          firstResult.items,
          firstResult.statusCounts,
        );
        if (targetErrStatus) {
          setStatus(targetErrStatus);
          const focused = await fetchCalls(
            { ...baseQuery, status: targetErrStatus },
            { autoExpandFirstError: expandFirst },
          );
          if (!mountedRef.current) return;
          finalItems = focused.items;
        }
      }
      if (!expandFirst || finalItems.length === 0) return;
      const firstError =
        finalItems.find(
          (item) =>
            item.status === 'tool_error' || item.status === 'failed' || item.status === 'blocked',
        ) ?? finalItems[0];
      if (firstError) selectCallRecord(firstError, false);
    });
  }, [initialFilter, onClearInitialFilter, fetchCalls, selectCallRecord]);

  const hasActiveFilters =
    selectedProjects.length > 0 ||
    selectedClients.length > 0 ||
    selectedUpstreams.length > 0 ||
    keyword.trim() !== '' ||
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

  const handleKeywordChange = (nextKeyword: string) => {
    setKeyword(nextKeyword);
    clearTimeout(keywordDebounceTimerRef.current);
    keywordDebounceTimerRef.current = setTimeout(() => {
      setPage(1);
      void fetchCalls({ keyword: nextKeyword, page: 1 });
    }, KEYWORD_DEBOUNCE_MS);
  };

  const handleResetFilters = () => {
    clearTimeout(keywordDebounceTimerRef.current);
    setSelectedProjects([]);
    setSelectedClients([]);
    setSelectedUpstreams([]);
    setProjectDraft('');
    setClientDraft('');
    setUpstreamDraft('');
    setKeyword('');
    setStatus('all');
    setRangeSec(DEFAULT_RANGE_SEC);
    setPage(1);
    void fetchCalls({
      projects: [],
      clients: [],
      upstreams: [],
      keyword: '',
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

  const handleQuickAddClientFilter = (e: React.MouseEvent, rawClient: string) => {
    e.stopPropagation();
    const norm = normalizeClientQueryInput(rawClient);
    if (selectedClients.includes(norm)) return;
    const next = [...selectedClients, norm];
    setSelectedClients(next);
    setPage(1);
    void fetchCalls({ clients: next, page: 1 });
  };

  const handleConfirmClear = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      const res = await clearCallLogs();
      clearPageCache('calls:');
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
    setReplayToolAnnotations(null);
    resetReplayCopied();
    setReplayMode(true);
    const metaSeq = ++replayMetaSeqRef.current;
    const targetToolName = resolveCallOriginalToolName(activeCall.upstream, activeCall.tool);
    void fetchUpstreamDetail(upstreamTarget.scope, activeCall.upstream)
      .then((upDetail) => {
        if (!mountedRef.current || metaSeq !== replayMetaSeqRef.current) return;
        const matchedTool = upDetail.tools?.find((t) => t.originalName === targetToolName);
        setReplayToolAnnotations(matchedTool?.annotations ?? null);
      })
      .catch(() => {
        if (!mountedRef.current || metaSeq !== replayMetaSeqRef.current) return;
        setReplayToolAnnotations(null);
      });
  };

  const handleRequestReplay = () => {
    if (!activeCall || !upstreamTarget.canReplay || replayRunning || !replayValidation.valid) {
      return;
    }
    const toolName = resolveCallOriginalToolName(activeCall.upstream, activeCall.tool);
    if (isWriteReplayTool(toolName, replayToolAnnotations)) {
      setConfirmWriteReplayOpen(true);
      return;
    }
    void handleExecuteReplay();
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
              className="relative inline-flex size-6.5 shrink-0 items-center justify-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-1"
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
                  'inline-flex h-6 items-center gap-1 rounded-[6px] px-1.5 text-[0.6875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
                  sessionCopied
                    ? 'text-emerald-700 dark:text-emerald-300'
                    : 'text-ink-3 hover:bg-surface-hover hover:text-foreground',
                )}
              >
                <CopyStateIcon copied={sessionCopied} className="size-3" />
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
                  onClick={resetReplayState}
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
                      handleRequestReplay();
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
                  onClick={handleRequestReplay}
                  className="h-7 rounded-[7px] px-3 text-[0.75rem]"
                >
                  {replayRunning ? (
                    <ArrowsClockwise className="size-3.5 animate-spin" />
                  ) : (
                    <Play weight="fill" className="size-3 translate-x-[0.5px]" />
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
                        'inline-flex h-5.5 items-center gap-1 rounded-[5px] border px-1.5 text-[0.65625rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
                        replayCopied
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          : 'border-border bg-card text-ink-2 hover:text-foreground',
                      )}
                    >
                      <CopyStateIcon copied={replayCopied} className="size-3" />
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

          <div className="relative min-w-[11rem] flex-1 max-w-[18rem]">
            <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-2 size-4 text-ink-3" />
            <Input
              value={keyword}
              onChange={(e) => handleKeywordChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  clearTimeout(keywordDebounceTimerRef.current);
                  setPage(1);
                  void fetchCalls({ keyword, page: 1 });
                }
              }}
              placeholder="搜索工具、服务或报错…"
              aria-label="搜索调用日志"
              className={cn('h-8 rounded-[7px] bg-card pl-8 text-[0.75rem]', keyword && 'pr-7')}
            />
            {keyword && (
              <button
                type="button"
                aria-label="清空日志搜索"
                onClick={() => {
                  clearTimeout(keywordDebounceTimerRef.current);
                  setKeyword('');
                  setPage(1);
                  void fetchCalls({ keyword: '', page: 1 });
                }}
                className="absolute right-1.5 top-1.5 inline-flex size-5 items-center justify-center rounded-[5px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-1.5"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>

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

        {/* 第二行：带计数状态分段器 + 右侧自动刷新与清除日志 */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-border px-3 py-2.5">
          <div
            role="tablist"
            aria-label="调用状态筛选"
            className="inline-flex flex-wrap items-center gap-0.5 rounded-[7px] border border-border bg-card p-0.5 text-[0.75rem]"
          >
            {(
              [
                { value: 'all', label: '全部', count: statusCounts?.all, danger: false },
                { value: 'ok', label: '成功', count: statusCounts?.ok, danger: false },
                {
                  value: 'tool_error',
                  label: '工具错误',
                  count: statusCounts?.toolError,
                  danger: true,
                },
                { value: 'failed', label: '调用失败', count: statusCounts?.failed, danger: true },
                {
                  value: 'blocked',
                  label: '已拦截',
                  count: statusCounts?.blocked,
                  danger: false,
                },
                {
                  value: 'cancelled',
                  label: '已取消',
                  count: statusCounts?.cancelled,
                  danger: false,
                },
              ] as const
            ).map((tab) => {
              const active = status === tab.value;
              return (
                <button
                  key={tab.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setStatus(tab.value);
                    setPage(1);
                    void fetchCalls({ status: tab.value, page: 1 });
                  }}
                  className={cn(
                    'inline-flex items-center rounded-[5px] border px-2.5 py-1 tabular-nums transition-colors cursor-pointer select-none',
                    active
                      ? 'border-border/70 bg-card-subtle font-semibold text-foreground shadow-[var(--nav-shadow)] dark:border-white/[0.12] dark:bg-[#242730] dark:text-[#f4f5f7]'
                      : 'border-transparent text-ink-2 hover:text-foreground',
                  )}
                >
                  <span>{tab.label}</span>
                  {tab.count != null && tab.count > 0 && (
                    <span
                      className={cn(
                        'ml-1 text-[0.6875rem]',
                        tab.danger ? 'font-semibold text-destructive' : 'text-ink-3',
                      )}
                    >
                      {tab.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5">
              <DesktopSwitch
                checked={autoRefresh}
                onCheckedChange={(checked) => {
                  setAutoRefresh(checked);
                  if (checked) void fetchCalls();
                }}
                ariaLabel="切换调用日志自动刷新"
              />
              <span className="text-[0.75rem] font-medium text-ink-2 select-none">自动刷新</span>
            </div>
            {!autoRefresh && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={loading}
                onClick={() => void fetchCalls()}
                className="h-7 rounded-[7px] px-2 text-[0.71875rem]"
              >
                <ArrowsClockwise className={cn('size-3', loading && 'animate-spin')} />
                刷新
              </Button>
            )}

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
                      isSplitInspectorActive ? 'w-[44px]' : 'w-[138px]',
                    )}
                  >
                    {isSplitInspectorActive ? '端' : '客户端'}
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
                              isSplitInspectorActive ? (
                                <Tooltip
                                  content={`${c.agent}（点击按客户端筛选）`}
                                  side="top"
                                  sideOffset={6}
                                >
                                  <button
                                    type="button"
                                    aria-label={`添加客户端 ${c.agent} 筛选`}
                                    onClick={(e) =>
                                      handleQuickAddClientFilter(e, c.clientKind || c.agent || '')
                                    }
                                    className="inline-flex size-6 items-center justify-center rounded-[6px] bg-secondary/80 transition-colors hover:bg-secondary cursor-pointer"
                                  >
                                    <ClientAvatar
                                      name={c.agent}
                                      clientKind={c.clientKind}
                                      isDark={isDark}
                                      size="xs"
                                    />
                                  </button>
                                </Tooltip>
                              ) : (
                                <button
                                  type="button"
                                  onClick={(e) =>
                                    handleQuickAddClientFilter(e, c.clientKind || c.agent || '')
                                  }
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
                              )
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
                        'press inline-flex h-7 min-w-7 items-center justify-center rounded-[7px] border px-1.5 text-[0.75rem] tabular-nums cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-45',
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

      {/* 写操作原地重新请求二次确认 */}
      <ConfirmDialog
        open={confirmWriteReplayOpen}
        onOpenChange={setConfirmWriteReplayOpen}
        title={`重新执行工具「${activeCall ? formatCallCombinedToolName(activeCall.upstream, activeCall.tool) : ''}」`}
        description="该工具可能修改外部数据或状态，确认使用当前入参发起真实调用？"
        confirmText="确认发起"
        destructive={false}
        busyText="请求中…"
        busy={replayRunning}
        onConfirm={async () => {
          setConfirmWriteReplayOpen(false);
          await handleExecuteReplay();
        }}
      />
    </div>
  );
}
