import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CallAuditInspector } from '@/components/call-audit-inspector';
import { ClearCallsConfirmDialog } from '@/components/clear-calls-confirm-dialog';
import { PRESET_CLIENT_OPTIONS } from '@/components/client-icon';
import { ConfirmDialog } from '@/components/confirm-dialog';
import type { MultiFilterOption } from '@/components/multi-filter-combobox';
import { AppDrawer } from '@/components/ui/overlays';
import {
  type CallRecord,
  type CallStatusCounts,
  clearCallLogs,
  fetchTokens,
  GLOBAL_PROJECT_SENTINEL,
  listCalls,
  listProjects,
  listUpstreams,
  type OverviewResponse,
  type ProjectSummary,
  type TokensResponse,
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
  normalizeClientQueryInput,
  resolveDrilldownErrorStatus,
} from '@/lib/call-helpers';
import { EASE_OUT } from '@/lib/ease';
import { getErrorMessage, normalizeVisibilityClientId } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { clearPageCache, readPageCache, writePageCache } from '@/lib/page-cache';
import { resolveProjectColorHex, resolveProjectTagStyle } from '@/lib/palette';
import { useTheme } from '@/lib/theme';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { CallsFilterToolbar } from '@/pages/calls/calls-filter-toolbar';
import { CallsTableCard } from '@/pages/calls/calls-table-card';
import { useCallAuditInspector } from '@/pages/calls/use-call-audit-inspector';

const KEYWORD_DEBOUNCE_MS = 260;
const INSPECTOR_ENTER_TRANSITION = { duration: 0.18, ease: EASE_OUT } as const;
const INSPECTOR_EXIT_TRANSITION = { duration: 0.13, ease: EASE_OUT } as const;
const ZERO_TRANSITION = { duration: 0 } as const;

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
  /** undefined: ordinary log navigation; null: the linked call has no saved identity. */
  initialCallId?: number | null;
  onClearInitialFilter?: () => void;
  onCleared?: () => void;
  onOpenUpstream?: (scope: string, name: string) => void;
}

/** Full-bleed Call Logs audit view with borderless single-row tag/icon toolbar, table, and split inspector */
export function CallsPage({
  refreshTrigger,
  projects,
  sharedUpstreams,
  initialFilter,
  initialCallId,
  onClearInitialFilter,
  onCleared,
  onOpenUpstream,
}: CallsPageProps) {
  const { resolved } = useTheme();
  const { t, plural } = useI18n();
  const reduce = useReducedMotion();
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
  const [keyword, setKeyword] = useState('');

  const [status, setStatus] = useState('all');
  const [rangeSec, setRangeSec] = useState(DEFAULT_RANGE_SEC);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [loading, setLoading] = useState(() => !initialCache);
  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  const inspector = useCallAuditInspector({
    items,
    upstreamsList,
    upstreamsLoaded,
    upstreamsLoadError,
  });
  const { syncSelectedSummary, selectCallRecord, closeCallInspector, openLinkedCall } = inspector;

  const hadLinkedCallRef = useRef(false);
  useEffect(() => {
    if (initialCallId !== undefined) {
      hadLinkedCallRef.current = true;
      openLinkedCall(initialCallId);
    } else if (hadLinkedCallRef.current) {
      hadLinkedCallRef.current = false;
      closeCallInspector();
    }
  }, [initialCallId, openLinkedCall, closeCallInspector]);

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
  const metaSeqRef = useRef(0);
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
          syncSelectedSummary(nextItems);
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
    [syncSelectedSummary],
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

  const handleConfirmClear = async (options?: { resetUsageStats?: boolean }) => {
    if (clearing) return;
    setClearing(true);
    try {
      const res = await clearCallLogs(options);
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

  const isSplitInspectorActive = isWideScreen && inspector.inspectorOpen;
  const showSplitInspector = isSplitInspectorActive && Boolean(inspector.activeCall);
  const showSplitInspectorRef = useRef(showSplitInspector);
  showSplitInspectorRef.current = showSplitInspector;
  const [holdSplitColumns, setHoldSplitColumns] = useState(showSplitInspector);

  useEffect(() => {
    if (showSplitInspector) {
      setHoldSplitColumns(true);
    } else if (reduce) {
      setHoldSplitColumns(false);
    }
  }, [reduce, showSplitInspector]);

  const hasSplitColumns = showSplitInspector || holdSplitColumns;

  const renderAuditInspectorContent = (inDrawer: boolean) => {
    if (!inspector.activeCall) return null;
    return (
      <CallAuditInspector
        inDrawer={inDrawer}
        activeCall={inspector.activeCall}
        detail={inspector.detail}
        detailLoading={inspector.detailLoading}
        detailError={inspector.detailError}
        formattedRequest={inspector.formattedRequest}
        formattedResponse={inspector.formattedResponse}
        upstreamTarget={inspector.upstreamTarget}
        upstreamsLoaded={upstreamsLoaded}
        upstreamsLoadError={upstreamsLoadError}
        sessionCopied={inspector.sessionCopied}
        replayMode={inspector.replayMode}
        replayArgsText={inspector.replayArgsText}
        replayValidation={inspector.replayValidation}
        replayHasRedacted={inspector.replayHasRedacted}
        replayRunning={inspector.replayRunning}
        replayResult={inspector.replayResult}
        replayFormattedOutput={inspector.replayFormattedOutput}
        replayCopied={inspector.replayCopied}
        onClose={closeCallInspector}
        onEnterReplay={inspector.handleEnterReplay}
        onResetReplay={inspector.resetReplayState}
        onChangeReplayArgs={inspector.setReplayArgsText}
        onRequestReplay={inspector.handleRequestReplay}
        onReloadAuxMeta={() => void loadAuxMeta()}
        onCopySessionId={(id, notice) => void inspector.copySessionId(id, notice)}
        onCopyReplayResult={(text, notice) => void inspector.copyReplayResult(text, notice)}
        onOpenUpstream={onOpenUpstream}
      />
    );
  };

  return (
    <div
      data-calls-layout="full-bleed"
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--zv-canvas)]"
    >
      <div
        data-calls-scrollport="true"
        className="zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)] p-0"
      >
        <CallsFilterToolbar
          selectedProjects={selectedProjects}
          selectedClients={selectedClients}
          selectedUpstreams={selectedUpstreams}
          projectOptions={projectOptions}
          clientOptions={clientOptions}
          upstreamOptions={upstreamOptions}
          keyword={keyword}
          status={status}
          statusCounts={statusCounts}
          rangeSec={rangeSec}
          autoRefresh={autoRefresh}
          loading={loading}
          total={total}
          clearing={clearing}
          hasActiveFilters={hasActiveFilters}
          onProjectsChange={(next) => {
            setSelectedProjects(next);
            setPage(1);
            void fetchCalls({ projects: next, page: 1 });
          }}
          onClientsChange={(next) => {
            setSelectedClients(next);
            setPage(1);
            void fetchCalls({ clients: next, page: 1 });
          }}
          onUpstreamsChange={(next) => {
            setSelectedUpstreams(next);
            setPage(1);
            void fetchCalls({ upstreams: next, page: 1 });
          }}
          onKeywordChange={handleKeywordChange}
          onKeywordSubmit={() => {
            clearTimeout(keywordDebounceTimerRef.current);
            setPage(1);
            void fetchCalls({ keyword, page: 1 });
          }}
          onClearKeyword={() => {
            clearTimeout(keywordDebounceTimerRef.current);
            setKeyword('');
            setPage(1);
            void fetchCalls({ keyword: '', page: 1 });
          }}
          onStatusChange={(nextStatus) => {
            setStatus(nextStatus);
            setPage(1);
            void fetchCalls({ status: nextStatus, page: 1 });
          }}
          onRangeChange={(nextRange) => {
            setRangeSec(nextRange);
            setPage(1);
            void fetchCalls({ rangeSec: nextRange, page: 1 });
          }}
          onResetFilters={handleResetFilters}
          onAutoRefreshChange={(checked) => {
            setAutoRefresh(checked);
            if (checked) void fetchCalls();
          }}
          onManualRefresh={() => void fetchCalls()}
          onOpenClearDialog={() => setClearDialogOpen(true)}
        />

        <div className="px-5 pt-2 pb-6">
          {inspector.linkedCallNotice && (
            <p role="status" className="mb-2 text-[0.75rem] text-ink-3">
              {t(
                inspector.linkedCallNotice === 'missing'
                  ? 'calls.error.linkedCallMissing'
                  : inspector.linkedCallNotice === 'opening'
                    ? 'calls.table.loading'
                    : 'calls.error.loadDetailFailed',
              )}
            </p>
          )}
          <div
            className={cn(
              'grid grid-cols-1 items-start gap-3',
              hasSplitColumns &&
                'min-[1024px]:grid-cols-[minmax(0,1fr)_396px] min-[1280px]:grid-cols-[minmax(0,1fr)_416px]',
            )}
          >
            <CallsTableCard
              items={items}
              loading={loading}
              total={total}
              safePage={safePage}
              totalPages={totalPages}
              pageSize={pageSize}
              rangeStart={rangeStart}
              rangeEnd={rangeEnd}
              paginationTokens={paginationTokens}
              selectedCallId={inspector.selectedSummary?.id ?? null}
              isSplitInspectorActive={isSplitInspectorActive}
              isDark={isDark}
              hasActiveFilters={hasActiveFilters}
              projectColorMap={projectColorMap}
              onSelectRecord={(record) => selectCallRecord(record, false)}
              onQuickAddClientFilter={handleQuickAddClientFilter}
              onResetFilters={handleResetFilters}
              onPageChange={handlePageChange}
              onPageSizeChange={handlePageSizeChange}
            />

            <AnimatePresence
              onExitComplete={() => {
                if (!showSplitInspectorRef.current) setHoldSplitColumns(false);
              }}
            >
              {showSplitInspector ? (
                <motion.aside
                  key="calls-split-inspector"
                  data-calls-inspector-aside="true"
                  aria-label={t('calls.inspector.panelAria')}
                  initial={reduce ? { opacity: 0 } : { opacity: 0, x: 14 }}
                  animate={{
                    opacity: 1,
                    x: 0,
                    transition: reduce ? ZERO_TRANSITION : INSPECTOR_ENTER_TRANSITION,
                  }}
                  exit={
                    reduce
                      ? { opacity: 0, transition: ZERO_TRANSITION }
                      : { opacity: 0, x: 10, transition: INSPECTOR_EXIT_TRANSITION }
                  }
                  className="zv-panel sticky top-2 min-w-0 overflow-hidden rounded-[10px] px-5 py-4"
                >
                  <div data-calls-inspector-body="true" className="min-w-0 overflow-hidden">
                    {renderAuditInspectorContent(false)}
                  </div>
                </motion.aside>
              ) : null}
            </AnimatePresence>
          </div>
        </div>
      </div>

      <AppDrawer
        open={!isWideScreen && inspector.inspectorOpen}
        onOpenChange={(open) => {
          if (!open) closeCallInspector();
        }}
        side="right"
        ariaLabel={t('calls.inspector.drawerAria')}
        labels={{ close: t('common.close') }}
        className="w-[min(520px,calc(100%-24px))]"
      >
        <div
          data-calls-inspector-drawer=""
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          {renderAuditInspectorContent(true)}
        </div>
      </AppDrawer>

      <ClearCallsConfirmDialog
        open={clearDialogOpen}
        onOpenChange={setClearDialogOpen}
        busy={clearing}
        onConfirm={handleConfirmClear}
      />

      <ConfirmDialog
        open={inspector.confirmWriteReplayOpen}
        onOpenChange={inspector.setConfirmWriteReplayOpen}
        title={t('calls.confirm.writeReplayTitle', {
          tool: inspector.activeCall
            ? formatCallCombinedToolName(inspector.activeCall.upstream, inspector.activeCall.tool)
            : '',
        })}
        description={t('calls.confirm.writeReplayDesc')}
        confirmText={t('calls.confirm.writeReplayConfirm')}
        destructive={false}
        busyText={t('calls.inspector.sending')}
        busy={inspector.replayRunning}
        onConfirm={async () => {
          inspector.setConfirmWriteReplayOpen(false);
          await inspector.handleExecuteReplay();
        }}
      />
    </div>
  );
}
