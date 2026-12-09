import {
  ArrowCounterClockwise,
  ArrowsClockwise,
  CaretLeft,
  CaretRight,
  MagnifyingGlass,
  Trash,
  X,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CallAuditInspector } from '@/components/call-audit-inspector';
import { ClientAvatar, PRESET_CLIENT_OPTIONS } from '@/components/client-icon';
import { REDACTED_MARKER } from '@/components/code-snippet';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { DesktopSwitch } from '@/components/desktop-switch';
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
import { Input } from '@/components/ui/input';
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
  formatCallCombinedToolName,
  formatCallTimeCompact,
  formatPayloadText,
  getCallStatusLabel,
  isBuiltinGatewayUpstream,
  isWriteReplayTool,
  normalizeClientQueryInput,
  normalizeUpstreamQueryInput,
  PAGE_SIZE_OPTIONS,
  resolveCallDurationClassName,
  resolveCallOriginalToolName,
  resolveCallUpstreamTarget,
  resolveDrilldownErrorStatus,
  STATUS_DOT_CLASSES,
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
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { clearPageCache, readPageCache, writePageCache } from '@/lib/page-cache';
import { resolveProjectColorHex, resolveProjectTagStyle } from '@/lib/palette';
import { useTheme } from '@/lib/theme';
import { appToast, useCopyFeedback } from '@/lib/toast';
import { cn } from '@/lib/utils';

const KEYBOARD_NAV_DEBOUNCE_MS = 90;
const KEYWORD_DEBOUNCE_MS = 260;
const CALLS_TH_CLS = 'truncate whitespace-nowrap py-2 font-semibold';

/** Render upstream name or localized built-in gateway badge. */
function renderCallUpstreamLabel(upstream: string | null | undefined, builtinLabel: string) {
  const clean = (upstream || '').trim();
  if (!clean) return <span className="text-[0.75rem] text-ink-3">—</span>;
  if (isBuiltinGatewayUpstream(clean)) {
    return (
      <span className="inline-flex max-w-full items-center truncate rounded-[6px] border border-indigo-500/25 bg-indigo-500/10 px-1.5 py-0.5 text-[0.6875rem] font-medium leading-none text-indigo-700 dark:border-indigo-400/25 dark:bg-indigo-500/15 dark:text-indigo-300 select-none">
        {builtinLabel}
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
  const { locale, t, plural } = useI18n();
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

  // Audit detail and in-place replay state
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

  // Fetch dropdown index data (fall back to fetching upstreams and projects only when not provided)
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
        setUpstreamsLoadError(
          getErrorMessage(upsOutcome.err, translate('calls.error.loadIndexFailed')),
        );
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
          appToast.error(translate('calls.error.queryFailed'), getErrorMessage(err));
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

  const projectOptions = useMemo<MultiFilterOption[]>(() => {
    const globalLabel = t('common.global');
    const opts: MultiFilterOption[] = [
      {
        value: GLOBAL_PROJECT_SENTINEL,
        label: globalLabel,
        keywords: ['global', globalLabel, '__global__'],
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
  }, [effectiveProjectList, isDark, t]);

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
          keywords: [u.title || '', u.scope, ...(u.projectScope?.projects ?? [])],
          mono: true,
        });
      }
    }
    const builtinLabel = t('common.builtinGateway');
    opts.push({
      value: 'zevan',
      label: `${builtinLabel} (zevan)`,
      keywords: ['zevan', 'builtin', builtinLabel],
    });
    return opts;
  }, [upstreamsList, t]);

  const loadCallDetailById = useCallback(async (callId: number, seq: number) => {
    try {
      const full = await getCallDetail(callId);
      if (!mountedRef.current || seq !== detailSeqRef.current) return;
      setDetail(full);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== detailSeqRef.current) return;
      setDetailError(getErrorMessage(err, translate('calls.error.loadDetailFailed')));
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

  // Support Up/Down arrow navigation across records with debounced detail fetches when not typing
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

  // Respond to drill-down filter from MCP tool failures by switching to error status and opening the first failure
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
      appToast.success(
        plural(res.deleted, {
          one: t('calls.toast.clearedOne'),
          other: t('calls.toast.clearedOther'),
        }),
      );
      setPage(1);
      await fetchCalls({ page: 1 });
      onCleared?.();
    } catch (err: unknown) {
      appToast.error(t('calls.error.clearFailed'), getErrorMessage(err));
    } finally {
      setClearing(false);
    }
  };

  const activeCall = detail ?? selectedSummary;
  const inspectorOpen = selectedSummary !== null;
  const isSplitInspectorActive = isWideScreen && inspectorOpen;

  const formattedRequest = useMemo(
    () => (detail?.requestJson ? formatPayloadText(detail.requestJson) : null),
    [detail?.requestJson],
  );
  const formattedResponse = useMemo(
    () => (detail?.responseJson ? formatPayloadText(detail.responseJson) : null),
    [detail?.responseJson],
  );

  const upstreamTarget = useMemo(
    () =>
      resolveCallUpstreamTarget(
        activeCall,
        upstreamsList,
        upstreamsLoaded,
        upstreamsLoadError,
        locale,
      ),
    [activeCall, upstreamsList, upstreamsLoaded, upstreamsLoadError, locale],
  );

  const replayValidation = useMemo(
    () => validateArgsJson(replayArgsText, locale),
    [replayArgsText, locale],
  );
  const replayHasRedacted = replayArgsText.includes(REDACTED_MARKER);
  const replayFormattedOutput = useMemo(
    () => (replayResult ? formatPlaygroundOutput(replayResult, locale) : ''),
    [replayResult, locale],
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
        appToast.success(t('calls.toast.replayDone', { duration: formatDuration(res.durationMs) }));
      }
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== replaySeqRef.current) return;
      setReplayResult({
        ok: false,
        isError: false,
        durationMs: 0,
        content: [],
        error: getErrorMessage(err, t('calls.error.replayFailed')),
      });
    } finally {
      if (mountedRef.current && seq === replaySeqRef.current) {
        setReplayRunning(false);
      }
    }
  };

  const renderAuditInspectorContent = (inDrawer: boolean) => {
    if (!activeCall) return null;
    return (
      <CallAuditInspector
        inDrawer={inDrawer}
        activeCall={activeCall}
        detail={detail}
        detailLoading={detailLoading}
        detailError={detailError}
        formattedRequest={formattedRequest}
        formattedResponse={formattedResponse}
        upstreamTarget={upstreamTarget}
        upstreamsLoaded={upstreamsLoaded}
        upstreamsLoadError={upstreamsLoadError}
        sessionCopied={sessionCopied}
        replayMode={replayMode}
        replayArgsText={replayArgsText}
        replayValidation={replayValidation}
        replayHasRedacted={replayHasRedacted}
        replayRunning={replayRunning}
        replayResult={replayResult}
        replayFormattedOutput={replayFormattedOutput}
        replayCopied={replayCopied}
        onClose={closeCallInspector}
        onEnterReplay={handleEnterReplay}
        onResetReplay={resetReplayState}
        onChangeReplayArgs={setReplayArgsText}
        onRequestReplay={handleRequestReplay}
        onReloadAuxMeta={() => void loadAuxMeta()}
        onCopySessionId={(id, notice) => void copySessionId(id, notice)}
        onCopyReplayResult={(text, notice) => void copyReplayResult(text, notice)}
        onOpenUpstream={onOpenUpstream}
      />
    );
  };

  return (
    <div className="space-y-4">
      {/* Top two-row filter bar */}
      <div className="rounded-[11px] border border-border bg-card-subtle">
        {/* Row 1: [Project] [Client] [Service] [Time Range] [Search] */}
        <div className="flex flex-wrap items-center gap-2 p-3">
          <MultiFilterCombobox
            variant="project"
            placeholder={t('calls.filter.projectPlaceholder')}
            ariaLabel={t('calls.filter.projectAria')}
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
            placeholder={t('calls.filter.clientPlaceholder')}
            ariaLabel={t('calls.filter.clientAria')}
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
            placeholder={t('calls.filter.upstreamPlaceholder')}
            ariaLabel={t('calls.filter.upstreamAria')}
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
            <SelectTrigger className="h-8 min-w-32 w-auto shrink-0 rounded-[7px] bg-card px-2.5 text-[0.75rem]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="3600">{t('calls.filter.range1h')}</SelectItem>
              <SelectItem value="86400">{t('calls.filter.range24h')}</SelectItem>
              <SelectItem value="604800">{t('calls.filter.range7d')}</SelectItem>
              <SelectItem value="2592000">{t('calls.filter.range30d')}</SelectItem>
              <SelectItem value="0">{t('calls.filter.rangeAll')}</SelectItem>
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
              placeholder={t('calls.filter.searchPlaceholder')}
              aria-label={t('calls.filter.searchAria')}
              className={cn('h-8 rounded-[7px] bg-card pl-8 text-[0.75rem]', keyword && 'pr-7')}
            />
            {keyword && (
              <button
                type="button"
                aria-label={t('calls.filter.clearSearchAria')}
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
              {t('calls.filter.reset')}
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-border px-3 py-2.5">
          <div
            role="tablist"
            aria-label={t('calls.filter.statusTabsAria')}
            className="inline-flex flex-wrap items-center gap-0.5 rounded-[7px] border border-border bg-card p-0.5 text-[0.75rem]"
          >
            {(
              [
                {
                  value: 'all',
                  label: t('calls.status.tabAll'),
                  count: statusCounts?.all,
                  danger: false,
                },
                {
                  value: 'ok',
                  label: t('calls.status.tabOk'),
                  count: statusCounts?.ok,
                  danger: false,
                },
                {
                  value: 'tool_error',
                  label: t('calls.status.toolError'),
                  count: statusCounts?.toolError,
                  danger: true,
                },
                {
                  value: 'failed',
                  label: t('calls.status.failed'),
                  count: statusCounts?.failed,
                  danger: true,
                },
                {
                  value: 'blocked',
                  label: t('calls.status.blocked'),
                  count: statusCounts?.blocked,
                  danger: false,
                },
                {
                  value: 'cancelled',
                  label: t('calls.status.cancelled'),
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
                ariaLabel={t('calls.filter.autoRefreshAria')}
              />
              <span className="text-[0.75rem] font-medium text-ink-2 select-none">
                {t('calls.filter.autoRefreshLabel')}
              </span>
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
                {t('calls.filter.refresh')}
              </Button>
            )}

            <span className="h-3.5 w-px bg-border" aria-hidden="true" />
            <span className="text-[0.71875rem] tabular-nums text-ink-3">
              {plural(total, {
                one: t('calls.filter.totalRecordsOne'),
                other: t('calls.filter.totalRecordsOther'),
              })}
            </span>
            <Button
              variant="destructive"
              size="sm"
              disabled={total === 0 || clearing}
              onClick={() => setClearDialogOpen(true)}
              className="h-7 rounded-[7px] px-2.5 text-[0.71875rem]"
            >
              <Trash className="size-3.5" />
              {t('calls.filter.clearLogs')}
            </Button>
          </div>
        </div>
      </div>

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
                !isSplitInspectorActive && 'min-w-[780px]',
              )}
            >
              <thead>
                <tr className="border-b border-border bg-card-subtle/70 text-[0.71875rem] font-semibold text-ink-3 select-none">
                  {(
                    [
                      [
                        t('calls.table.colTime'),
                        cn('pl-2.5 pr-2', isSplitInspectorActive ? 'w-[5rem]' : 'w-[9.5rem]'),
                      ],
                      [
                        t('calls.table.colProject'),
                        cn('px-2', isSplitInspectorActive ? 'w-[68px]' : 'w-[92px]'),
                      ],
                      [
                        isSplitInspectorActive
                          ? t('calls.table.colClientShort')
                          : t('calls.table.colClient'),
                        cn('px-2', isSplitInspectorActive ? 'w-[48px]' : 'w-[140px]'),
                      ],
                      ...(!isSplitInspectorActive
                        ? [[t('calls.table.colService'), 'w-[112px] px-2'] as const]
                        : []),
                      [
                        isSplitInspectorActive
                          ? t('calls.table.colServiceTool')
                          : t('calls.table.colTool'),
                        'px-2',
                      ],
                      [
                        t('calls.table.colDuration'),
                        cn('w-[84px] text-right', isSplitInspectorActive ? 'pl-2 pr-2.5' : 'px-2'),
                      ],
                      ...(!isSplitInspectorActive
                        ? ([
                            [t('calls.table.colStatus'), 'w-[132px] px-2'],
                            [t('calls.table.colError'), 'w-[16%] pl-2 pr-2.5'],
                          ] as const)
                        : []),
                    ] as const
                  ).map(([label, cls]) => (
                    <th key={label} title={label} className={cn(CALLS_TH_CLS, cls)}>
                      {label}
                    </th>
                  ))}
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
                      {loading ? t('calls.table.loading') : t('calls.table.empty')}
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
                    const statusLabel = getCallStatusLabel(c.status);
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
                          className="overflow-hidden truncate py-2 pl-2.5 pr-2 align-middle font-mono text-[0.71875rem] tabular-nums text-ink-2 whitespace-nowrap"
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
                                {t('common.global')}
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="px-2 py-2 align-middle">
                          <div className="min-w-0">
                            {c.agent ? (
                              isSplitInspectorActive ? (
                                <Tooltip
                                  content={t('calls.table.clientClickFilterTip', {
                                    agent: c.agent,
                                  })}
                                  side="top"
                                  sideOffset={6}
                                >
                                  <button
                                    type="button"
                                    aria-label={t('calls.table.clientAddFilterAria', {
                                      agent: c.agent,
                                    })}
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
                                  title={t('calls.table.clientAddFilterAria', { agent: c.agent })}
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
                              {renderCallUpstreamLabel(c.upstream, t('common.builtinGateway'))}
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
                              <Badge
                                variant={STATUS_VARIANTS[c.status] || 'secondary'}
                                dot
                                title={statusLabel}
                                className="max-w-full"
                              >
                                <span className="min-w-0 truncate">{statusLabel}</span>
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

          {/* Table footer pagination bar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-b-[11px] border-t border-border bg-card-subtle/60 px-3.5 py-2.5">
            <div className="flex items-center gap-2 text-[0.75rem] tabular-nums text-ink-3">
              {total > 0 ? (
                <span>
                  {t('calls.table.paginationSummary', {
                    total,
                    start: rangeStart,
                    end: rangeEnd,
                    page: safePage,
                    totalPages,
                  })}
                </span>
              ) : (
                <span>{t('calls.table.paginationEmpty')}</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={String(pageSize)}
                disabled={loading}
                onValueChange={handlePageSizeChange}
              >
                <SelectTrigger className="h-7 min-w-[104px] w-auto whitespace-nowrap rounded-[7px] border-border bg-card px-2 text-[0.75rem] tabular-nums">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="min-w-[7.5rem]">
                  {PAGE_SIZE_OPTIONS.map((size) => (
                    <SelectItem
                      key={size}
                      value={String(size)}
                      className="h-7 text-[0.75rem] tabular-nums"
                    >
                      {t('calls.table.perPage', { size })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <nav
                aria-label={t('calls.table.paginationAria')}
                className="flex shrink-0 flex-nowrap items-center gap-1"
              >
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={loading || safePage <= 1}
                  onClick={() => handlePageChange(safePage - 1)}
                  className="h-7 shrink-0 whitespace-nowrap rounded-[7px] border-border bg-card px-2 text-[0.75rem] text-ink-2 hover:text-foreground"
                >
                  <CaretLeft className="size-3.5" />
                  {t('calls.table.prevPage')}
                </Button>

                {paginationTokens.map((token) =>
                  typeof token === 'number' ? (
                    <button
                      key={token}
                      type="button"
                      disabled={loading}
                      aria-label={t('calls.table.pageAria', { page: token })}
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
                  className="h-7 shrink-0 whitespace-nowrap rounded-[7px] border-border bg-card px-2 text-[0.75rem] text-ink-2 hover:text-foreground"
                >
                  {t('calls.table.nextPage')}
                  <CaretRight className="size-3.5" />
                </Button>
              </nav>
            </div>
          </div>
        </section>

        {isSplitInspectorActive && activeCall && (
          <aside
            aria-label={t('calls.inspector.panelAria')}
            className="sticky top-0 min-w-0 rounded-[11px] border border-border-strong bg-card-subtle p-4"
          >
            {renderAuditInspectorContent(false)}
          </aside>
        )}
      </div>

      <AppDrawer
        open={!isWideScreen && inspectorOpen}
        onOpenChange={(open) => {
          if (!open) closeCallInspector();
        }}
        side="right"
        ariaLabel={t('calls.inspector.drawerAria')}
        labels={{ close: t('common.close') }}
        className="w-[min(520px,calc(100%-24px))]"
      >
        <div data-calls-inspector-drawer="" className="flex min-h-0 flex-1 flex-col">
          {renderAuditInspectorContent(true)}
        </div>
      </AppDrawer>

      <ConfirmDialog
        open={clearDialogOpen}
        onOpenChange={setClearDialogOpen}
        title={t('calls.confirm.clearTitle')}
        description={t('calls.confirm.clearDesc')}
        confirmText={t('calls.confirm.clearConfirm')}
        busyText={t('calls.confirm.clearBusy')}
        busy={clearing}
        onConfirm={handleConfirmClear}
      />

      <ConfirmDialog
        open={confirmWriteReplayOpen}
        onOpenChange={setConfirmWriteReplayOpen}
        title={t('calls.confirm.writeReplayTitle', {
          tool: activeCall ? formatCallCombinedToolName(activeCall.upstream, activeCall.tool) : '',
        })}
        description={t('calls.confirm.writeReplayDesc')}
        confirmText={t('calls.confirm.writeReplayConfirm')}
        destructive={false}
        busyText={t('calls.inspector.sending')}
        busy={replayRunning}
        onConfirm={async () => {
          setConfirmWriteReplayOpen(false);
          await handleExecuteReplay();
        }}
      />
    </div>
  );
}
