import { Plus } from '@phosphor-icons/react';
import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import type { ButtonState } from '@/components/motion/button/stateful';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { ServiceLogsPanel } from '@/components/service-logs-panel';
import { ToolOverrideDialog } from '@/components/tool-override-dialog';
import { ToolPlaygroundCard } from '@/components/tool-playground-dialog';
import { Button } from '@/components/ui/button';
import { UpstreamDetailHeader } from '@/components/upstream-detail-header';
import { IconPickerDialog, resolveUpstreamIconMeta } from '@/components/upstream-icon';
import {
  UpstreamConnectionBanner,
  UpstreamEndpointRuntimeBar,
  UpstreamInstancesList,
} from '@/components/upstream-runtime-panel';
import { type UpstreamSavedContext, UpstreamSheet } from '@/components/upstream-sheet';
import { UpstreamSidebarList } from '@/components/upstream-sidebar-list';
import {
  resolveToolAnnotationBadges,
  type ToolAnnotationBadge,
  UpstreamToolsPanel,
} from '@/components/upstream-tools-panel';
import {
  type LatestUpstreamMeta,
  resolveLiveServiceTokens,
  type UpstreamDetailCache,
  type UpstreamsListCache,
  useUpstreamToolAutosave,
  writeUpstreamDetailCache,
} from '@/components/use-upstream-tool-autosave';
import {
  cleanOrphanedOverrides,
  fetchUpstreamDetail,
  listProjects,
  listServiceOverrides,
  listUpstreams,
  type ProjectScope,
  type ProjectSummary,
  recheckOfflineUpstreams,
  restartUpstream,
  type ServiceOverridesListResponse,
  sleepUpstream,
  startUpstream,
  stopUpstreamInstance,
  type TestConnectionResult,
  testUpstreamConnection,
  type UpstreamDef,
  type UpstreamDetail,
  type UpstreamSummary,
  type UpstreamToolItem,
  updateUpstream,
} from '@/lib/api';
import {
  formatConnectionError,
  formatDuration,
  formatUpstreamEndpoint,
  getErrorMessage,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { readPageCache, writePageCache } from '@/lib/page-cache';
import { useTheme } from '@/lib/theme';
import { appToast, notifyRecheckOfflineResult, useCopyFeedback } from '@/lib/toast';
import { buildCheckedMapFromDetail } from '@/lib/tool-trim';
import {
  aggregateRecheckOfflineResults,
  filterUpstreamsList,
  groupUpstreamsByScope,
  matchesProjectScopeFilter,
  resolveBlockingSidebarFilters,
  summarizeScopedOfflineUpstreams,
  summarizeSidebarScopeCounts,
  toggleProjectFilterChip,
  UNBOUND_FILTER_CHIP,
  type UpstreamScopeGroup,
  type UpstreamScopeGroupMeta,
  type UpstreamSidebarTab,
} from '@/lib/upstream-groups';
import { resolveRuntimeStatusLabel } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';

export {
  groupUpstreamsByScope,
  resolveLiveServiceTokens,
  resolveRuntimeStatusLabel,
  resolveToolAnnotationBadges,
  type ToolAnnotationBadge,
  type UpstreamScopeGroup,
  type UpstreamScopeGroupMeta,
};

function findUpstream(list: UpstreamSummary[], scope: string, name: string) {
  return (
    list.find((u) => u.scope === scope && u.name === name) ?? list.find((u) => u.name === name)
  );
}

function omitKey<T>(prev: Record<string, T>, key: string): Record<string, T> {
  if (!(key in prev)) return prev;
  const next = { ...prev };
  delete next[key];
  return next;
}

interface UpstreamsPageProps {
  refreshTrigger: number;
  sharedUpstreams?: UpstreamSummary[];
  sharedProjects?: Array<Pick<ProjectSummary, 'id' | 'name' | 'color'>>;
  focusUpstream?: { scope: string; name: string } | null;
  onClearFocus?: () => void;
  onChanged?: () => void;
}

export function UpstreamsPage({
  refreshTrigger,
  sharedUpstreams,
  sharedProjects,
  focusUpstream,
  onClearFocus,
  onChanged,
}: UpstreamsPageProps) {
  const { locale, t, plural } = useI18n();
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';

  const cachedList = readPageCache<UpstreamsListCache>('upstreams:list');
  const initialItems = sharedUpstreams ?? cachedList?.items ?? [];
  const lastKey = readPageCache<string>('upstreams:lastKey');
  const initialKey = focusUpstream
    ? `${focusUpstream.scope}/${focusUpstream.name}`
    : initialItems.length > 0
      ? lastKey && initialItems.some((u) => `${u.scope}/${u.name}` === lastKey)
        ? lastKey
        : `${initialItems[0].scope}/${initialItems[0].name}`
      : null;
  const initialDetailEntry = initialKey
    ? readPageCache<UpstreamDetailCache>(`upstreams:detail:${initialKey}`)
    : undefined;

  const [items, setItems] = useState<UpstreamSummary[]>(initialItems);
  const [listLoaded, setListLoaded] = useState(
    sharedUpstreams !== undefined || cachedList !== undefined,
  );
  const [confirmDisableRunning, setConfirmDisableRunning] = useState(false);
  const [projectItems, setProjectItems] = useState<
    Array<Pick<ProjectSummary, 'id' | 'name' | 'color'>>
  >(sharedProjects ?? cachedList?.projects ?? []);
  const [scopeTab, setScopeTab] = useState<UpstreamSidebarTab>('all');
  const [selectedProjectChips, setSelectedProjectChips] = useState<string[]>([]);
  const [managedFilter, setManagedFilter] = useState<'all' | 'managed' | 'unmanaged'>('all');
  const [query, setQuery] = useState('');

  const [selectedKey, setSelectedKey] = useState<string | null>(initialKey);
  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<UpstreamDetail | null>(
    initialDetailEntry?.detail ?? null,
  );
  const [detailTab, setDetailTab] = useState<'tools' | 'instances' | 'logs'>('tools');

  const [toolSearch, setToolSearch] = useState('');
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [playgroundTool, setPlaygroundTool] = useState<UpstreamToolItem | null>(null);
  const [overrideTool, setOverrideTool] = useState<UpstreamToolItem | null>(null);
  const [serviceOverrides, setServiceOverrides] = useState<ServiceOverridesListResponse | null>(
    initialDetailEntry?.overrides ?? null,
  );
  const [confirmCleanOrphanedOpen, setConfirmCleanOrphanedOpen] = useState(false);
  const [cleaningOrphaned, setCleaningOrphaned] = useState(false);
  const [lifecycleBusyMap, setLifecycleBusyMap] = useState<
    Record<string, 'start' | 'sleep' | 'restart'>
  >({});
  const [stoppingInstanceKeys, setStoppingInstanceKeys] = useState<Record<string, boolean>>({});

  const [testBtnState, setTestBtnState] = useState<ButtonState>('idle');
  const [recheckingOffline, setRecheckingOffline] = useState(false);
  const [testOutcome, setTestOutcome] = useState<{
    key: string;
    result: TestConnectionResult;
  } | null>(null);
  const [togglingEnabled, setTogglingEnabled] = useState(false);
  const [endpointRevealed, setEndpointRevealed] = useState(false);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [savingIcon, setSavingIcon] = useState(false);
  const {
    copied: endpointCopied,
    copy: copyEndpoint,
    reset: resetEndpointCopied,
  } = useCopyFeedback();

  const mountedRef = useRef(true);
  const selectedKeyRef = useRef<string | null>(initialKey);
  const recheckingOfflineRef = useRef(false);
  const togglingEnabledRef = useRef(false);
  const savingProjectScopeRef = useRef(false);
  const savingVisibilityRef = useRef(false);
  const savingIconRef = useRef(false);
  const lifecycleBusyKeysRef = useRef<Set<string>>(new Set());
  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const testSeqRef = useRef(0);
  const editFetchSeqRef = useRef(0);
  const testBtnTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latestMetaByKeyRef = useRef<Map<string, LatestUpstreamMeta>>(new Map());
  const autoProbeTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const skipAutoReloadRef = useRef(0);
  const reloadDetailRef = useRef<(scope: string, name: string) => Promise<void>>(async () => {});
  const sharedUpstreamsRef = useRef(sharedUpstreams);
  sharedUpstreamsRef.current = sharedUpstreams;
  const sharedProjectsRef = useRef(sharedProjects);
  sharedProjectsRef.current = sharedProjects;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const onClearFocusRef = useRef(onClearFocus);
  onClearFocusRef.current = onClearFocus;

  const projects = useMemo(() => projectItems.map((p) => p.id), [projectItems]);
  const projectMetaMap = useMemo(
    () => new Map<string, UpstreamScopeGroupMeta>(projectItems.map((p) => [p.id, p])),
    [projectItems],
  );
  const sidebarFiltersRef = useRef({
    scopeTab,
    selectedProjectChips,
    managedFilter,
    query,
    projectMetaMap: projectMetaMap as ReadonlyMap<string, UpstreamScopeGroupMeta>,
  });
  sidebarFiltersRef.current = {
    scopeTab,
    selectedProjectChips,
    managedFilter,
    query,
    projectMetaMap,
  };

  const clearAutoProbeTimers = useCallback(() => {
    for (const timer of autoProbeTimersRef.current) {
      clearTimeout(timer);
    }
    autoProbeTimersRef.current = [];
  }, []);

  const selectKey = useCallback((nextKey: string | null) => {
    selectedKeyRef.current = nextKey;
    if (nextKey) writePageCache('upstreams:lastKey', nextKey);
    setSelectedKey(nextKey);
  }, []);

  const resetScopeFilter = useCallback(() => {
    setScopeTab('all');
    setSelectedProjectChips([]);
  }, []);

  const activeDetailKey = selectedDetail ? `${selectedDetail.scope}/${selectedDetail.name}` : '';

  useEffect(() => {
    void activeDetailKey;
    resetEndpointCopied();
    setEndpointRevealed(false);
    setTestOutcome(null);
    setExpandedTools({});
    setPlaygroundTool(null);
    setOverrideTool(null);
    setConfirmCleanOrphanedOpen(false);
  }, [activeDetailKey, resetEndpointCopied]);

  const handleCopyEndpoint = (endpoint: string, revealed: boolean) =>
    copyEndpoint(
      endpoint,
      t(revealed ? 'upstreams.page.copiedPlainEndpoint' : 'upstreams.page.copiedMaskedEndpoint'),
    );

  const [sheetOpen, setSheetOpen] = useState(false);
  const [editingDetail, setEditingDetail] = useState<UpstreamDetail | null>(null);

  const loadList = useCallback(async (forceFetchAll = false): Promise<UpstreamSummary[] | null> => {
    const seq = ++listSeqRef.current;
    try {
      const [upRes, projRes] = await Promise.all([
        !forceFetchAll && sharedUpstreamsRef.current !== undefined
          ? { items: sharedUpstreamsRef.current }
          : listUpstreams(),
        !forceFetchAll && sharedProjectsRef.current !== undefined
          ? { items: sharedProjectsRef.current }
          : listProjects(),
      ]);
      if (!mountedRef.current || seq !== listSeqRef.current) return null;
      const list = upRes.items || [];
      const projects = projRes.items || [];
      writePageCache('upstreams:list', { items: list, projects });
      setItems(list);
      setProjectItems(projects);
      setListLoaded(true);
      return list;
    } catch (err: unknown) {
      if (mountedRef.current && seq === listSeqRef.current) {
        setListLoaded(true);
        appToast.error(translate('upstreams.page.loadListFailed'), getErrorMessage(err));
      }
      return null;
    }
  }, []);

  const autosaveRefs = useMemo(
    () => ({
      mounted: mountedRef,
      selectedKey: selectedKeyRef,
      latestMeta: latestMetaByKeyRef,
      detailSeq: detailSeqRef,
      skipReload: skipAutoReloadRef,
      onChanged: onChangedRef,
      reloadDetail: reloadDetailRef,
    }),
    [],
  );

  const toolSave = useUpstreamToolAutosave(
    initialDetailEntry?.detail ?? null,
    selectedDetail,
    autosaveRefs,
    loadList,
    setItems,
    setSelectedDetail,
  );

  const loadDetail = useCallback(
    async (scope: string, name: string) => {
      const key = `${scope}/${name}`;
      if (selectedKeyRef.current !== key) return;
      const seq = ++detailSeqRef.current;
      try {
        const [detail, overridesRes] = await Promise.all([
          fetchUpstreamDetail(scope, name),
          listServiceOverrides(scope, name).catch(() => null),
        ]);
        if (!mountedRef.current || seq !== detailSeqRef.current || selectedKeyRef.current !== key) {
          return;
        }
        const serverMap = buildCheckedMapFromDetail(detail);
        latestMetaByKeyRef.current.set(key, {
          revision: detail.revision,
          definition: detail.definition,
          serverCheckedMap: serverMap,
        });
        writeUpstreamDetailCache(key, detail, overridesRes);
        setSelectedDetail(detail);
        setServiceOverrides(overridesRes);
        // Preserve latest optimistic toggle state while upstream still has unflushed changes
        if (!toolSave.hasLocalEdits(key)) {
          toolSave.setCheckedTools(serverMap);
        }
      } catch (err: unknown) {
        if (mountedRef.current && seq === detailSeqRef.current && selectedKeyRef.current === key) {
          appToast.error(translate('upstreams.page.loadDetailFailed'), getErrorMessage(err));
        }
      }
    },
    [toolSave.hasLocalEdits, toolSave.setCheckedTools],
  );
  reloadDetailRef.current = loadDetail;

  const refreshAfterMutation = useCallback(
    async (scope?: string, name?: string) => {
      skipAutoReloadRef.current = 0;
      if (onChangedRef.current) {
        onChangedRef.current();
        return;
      }
      await loadList(true);
      if (mountedRef.current && scope && name && selectedKeyRef.current === `${scope}/${name}`) {
        await loadDetail(scope, name);
      }
    },
    [loadDetail, loadList],
  );

  // Flush pending tool enablement edits before unmounting
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(testBtnTimerRef.current);
      clearAutoProbeTimers();
      toolSave.cleanup();
    };
  }, [toolSave.cleanup, clearAutoProbeTimers]);

  const scheduleAutoProbeSync = useCallback(
    (scope: string, name: string) => {
      clearAutoProbeTimers();
      for (const delayMs of [900, 2600]) {
        const timer = setTimeout(() => {
          if (!mountedRef.current) return;
          void refreshAfterMutation(scope, name);
        }, delayMs);
        autoProbeTimersRef.current.push(timer);
      }
    },
    [clearAutoProbeTimers, refreshAfterMutation],
  );

  useEffect(() => {
    void refreshTrigger;
    if (!focusUpstream && skipAutoReloadRef.current > 0) {
      skipAutoReloadRef.current -= 1;
      return;
    }
    void loadList().then((list) => {
      if (!list) return;
      if (focusUpstream) {
        void toolSave.flush();
        const matched = findUpstream(list, focusUpstream.scope, focusUpstream.name);
        const targetScope = matched?.scope ?? 'global';
        const targetName = matched?.name ?? focusUpstream.name;
        const k = `${targetScope}/${targetName}`;
        if (matched) {
          const reset = resolveBlockingSidebarFilters(matched, sidebarFiltersRef.current);
          if (reset.resetScope) resetScopeFilter();
          if (reset.resetManaged) setManagedFilter('all');
          if (reset.resetQuery) setQuery('');
        }
        setSelectedRowKey(null);
        selectKey(k);
        toolSave.resetSync();
        void loadDetail(targetScope, targetName);
        onClearFocusRef.current?.();
        return;
      }
      if (list.length === 0) {
        void toolSave.flush();
        selectKey(null);
        setSelectedDetail(null);
        return;
      }
      const curSelected = selectedKeyRef.current;
      const existing = curSelected && list.find((u) => `${u.scope}/${u.name}` === curSelected);
      const target = existing || list[0];
      const nextKey = `${target.scope}/${target.name}`;
      if (nextKey !== curSelected) {
        void toolSave.flush();
        toolSave.resetSync();
      }
      selectKey(nextKey);
      void loadDetail(target.scope, target.name);
    });
  }, [
    refreshTrigger,
    focusUpstream,
    toolSave.flush,
    loadDetail,
    loadList,
    resetScopeFilter,
    toolSave.resetSync,
    selectKey,
  ]);

  // Drop deleted project IDs from selected chip filters while keeping the unbound sentinel chip
  useEffect(() => {
    setSelectedProjectChips((prev) => {
      if (prev.length === 0) return prev;
      const validIds = new Set(projects);
      const next = prev.filter((chip) => chip === UNBOUND_FILTER_CHIP || validIds.has(chip));
      return next.length === prev.length ? prev : next;
    });
  }, [projects]);

  const filtered = useMemo(
    () =>
      filterUpstreamsList(items, {
        scopeTab,
        selectedProjectChips,
        managedFilter,
        query,
        projectMetaMap,
      }),
    [items, scopeTab, selectedProjectChips, managedFilter, query, projectMetaMap],
  );

  const groupedFiltered = useMemo(
    () =>
      groupUpstreamsByScope(filtered, scopeTab, projectMetaMap, projects, locale, {
        selectedProjectChips,
        includeEmptyGroups: !query.trim() && managedFilter === 'all',
      }),
    [
      filtered,
      scopeTab,
      projectMetaMap,
      projects,
      locale,
      selectedProjectChips,
      query,
      managedFilter,
    ],
  );

  const activeSummary = useMemo(() => {
    if (!filtered.length) return null;
    return filtered.find((u) => `${u.scope}/${u.name}` === selectedKey) || filtered[0];
  }, [filtered, selectedKey]);

  const activeSummaryScope = activeSummary?.scope;
  const activeSummaryName = activeSummary?.name;

  // Auto-select first filtered service when scope filter excludes the active selection
  useEffect(() => {
    if (!activeSummaryScope || !activeSummaryName) return;
    const activeKey = `${activeSummaryScope}/${activeSummaryName}`;
    if (selectedDetail && `${selectedDetail.scope}/${selectedDetail.name}` === activeKey) {
      return;
    }
    if (selectedKeyRef.current !== activeKey) {
      void toolSave.flush();
      selectKey(activeKey);
      toolSave.resetSync();
      void loadDetail(activeSummaryScope, activeSummaryName);
    }
  }, [
    activeSummaryScope,
    activeSummaryName,
    selectedDetail,
    toolSave.flush,
    loadDetail,
    toolSave.resetSync,
    selectKey,
  ]);

  const offlineScopeSummary = useMemo(
    () => summarizeScopedOfflineUpstreams(items, scopeTab, selectedProjectChips),
    [items, scopeTab, selectedProjectChips],
  );

  const runGuarded = async <R,>(
    busyRef: MutableRefObject<boolean>,
    errKey: Parameters<typeof t>[0],
    task: () => Promise<R>,
    setBusy?: (v: boolean) => void,
    rethrow = false,
  ): Promise<R | undefined> => {
    if (busyRef.current) return undefined;
    busyRef.current = true;
    setBusy?.(true);
    try {
      return await task();
    } catch (err: unknown) {
      if (mountedRef.current) appToast.error(t(errKey), getErrorMessage(err));
      if (rethrow) throw err;
      return undefined;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy?.(false);
    }
  };

  const handleRecheckOffline = async () => {
    const { recheckScopes, dedupedTargets } = offlineScopeSummary;
    if (recheckingOffline || (!recheckScopes.length && !dedupedTargets?.length)) return;
    await runGuarded(
      recheckingOfflineRef,
      'upstreams.page.recheckOfflineFailed',
      async () => {
        await toolSave.flush();
        if (!mountedRef.current) return;
        const results = dedupedTargets?.length
          ? await Promise.all(
              dedupedTargets.map(async ({ scope, name }) => {
                const res = await testUpstreamConnection({ scope, name });
                return { checked: 1, recovered: res.ok ? 1 : 0, stillFailed: res.ok ? 0 : 1 };
              }),
            )
          : await Promise.all(recheckScopes.map((sc) => recheckOfflineUpstreams(sc)));
        if (!mountedRef.current) return;
        await refreshAfterMutation(selectedDetail?.scope, selectedDetail?.name);
        notifyRecheckOfflineResult(aggregateRecheckOfflineResults(results));
      },
      setRecheckingOffline,
    );
  };

  const handleSelectItem = (u: UpstreamSummary, groupKey: string) => {
    const k = `${u.scope}/${u.name}`;
    setSelectedRowKey(`${groupKey}/${u.name}`);
    if (k !== selectedKey) {
      // Flush pending tool enablement edits for the previous upstream before switching
      void toolSave.flush();
      toolSave.resetSync();
    }
    selectKey(k);
    setToolSearch('');
    const cached = readPageCache<UpstreamDetailCache>(`upstreams:detail:${k}`);
    if (cached && !toolSave.hasLocalEdits(k)) {
      setSelectedDetail(cached.detail);
      setServiceOverrides(cached.overrides);
      toolSave.setCheckedTools(buildCheckedMapFromDetail(cached.detail));
    }
    void loadDetail(u.scope, u.name);
  };

  const handleOpenEditFromContextMenu = async (scope: string, name: string) => {
    const seq = ++editFetchSeqRef.current;
    try {
      await toolSave.flush();
      const d = await fetchUpstreamDetail(scope, name);
      if (!mountedRef.current || seq !== editFetchSeqRef.current) return;
      setEditingDetail(d);
      setSheetOpen(true);
    } catch (err: unknown) {
      if (mountedRef.current && seq === editFetchSeqRef.current) {
        appToast.error(t('upstreams.page.loadConfigFailed'), getErrorMessage(err));
      }
    }
  };

  const handleTest = async (scope: string, name: string) => {
    await toolSave.flush();
    const targetKey = `${scope}/${name}`;
    const isTargetSelected = selectedKeyRef.current === targetKey;
    const seq = isTargetSelected ? ++testSeqRef.current : testSeqRef.current;
    if (isTargetSelected) {
      clearTimeout(testBtnTimerRef.current);
      testBtnTimerRef.current = undefined;
      setTestBtnState('loading');
      setTestOutcome(null);
    }
    const isActiveTest = () => selectedKeyRef.current === targetKey && seq === testSeqRef.current;
    try {
      const res = await testUpstreamConnection({ scope, name });
      if (!mountedRef.current) return;
      const stillSelected = isActiveTest();
      if (stillSelected) {
        setTestOutcome({ key: targetKey, result: res });
        setTestBtnState(res.ok ? 'success' : 'error');
      }
      if (res.ok) {
        appToast.success(
          t('upstreams.page.testPassedTitle', {
            name,
            duration: formatDuration(res.durationMs),
          }),
          plural(
            res.tools.length,
            {
              one: t('upstreams.page.testPassedCachedOne'),
              other: t('upstreams.page.testPassedCachedOther'),
            },
            { count: res.tools.length },
          ),
        );
      } else {
        appToast.error(
          t('upstreams.page.testFailedTitle', { name }),
          formatConnectionError(res.error).summary,
        );
      }
      await refreshAfterMutation(scope, name);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      if (isActiveTest()) setTestBtnState('error');
      appToast.error(t('upstreams.page.testErrorToast'), getErrorMessage(err));
    } finally {
      if (mountedRef.current && isTargetSelected && seq === testSeqRef.current) {
        testBtnTimerRef.current = setTimeout(() => {
          testBtnTimerRef.current = undefined;
          if (mountedRef.current && seq === testSeqRef.current) {
            setTestBtnState('idle');
          }
        }, 1600);
      }
    }
  };

  const commitUpstreamDefUpdate = async (
    snapshotDetail: UpstreamDetail,
    buildDef: (base: UpstreamDef) => UpstreamDef,
  ) => {
    const key = `${snapshotDetail.scope}/${snapshotDetail.name}`;
    await toolSave.flush();
    if (!mountedRef.current || selectedKeyRef.current !== key) return null;
    const latestMeta = latestMetaByKeyRef.current.get(key);
    const effectiveRevision = latestMeta?.revision ?? snapshotDetail.revision;
    const effectiveDef = latestMeta?.definition ?? snapshotDetail.definition;
    const nextDefinition = buildDef(effectiveDef);
    const res = await updateUpstream(snapshotDetail.scope, snapshotDetail.name, {
      revision: effectiveRevision,
      definition: nextDefinition,
    });
    const nextRevision = res?.revision || effectiveRevision;
    latestMetaByKeyRef.current.set(key, {
      revision: nextRevision,
      definition: nextDefinition,
      serverCheckedMap: latestMeta?.serverCheckedMap ?? buildCheckedMapFromDetail(snapshotDetail),
    });
    return mountedRef.current ? { res, nextRevision, nextDefinition } : null;
  };

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    if (!selectedDetail) return;
    const snapshotDetail = selectedDetail;
    const { scope: targetScope, name: targetName } = snapshotDetail;
    await runGuarded(
      togglingEnabledRef,
      'upstreams.page.toggleFailed',
      async () => {
        const committed = await commitUpstreamDefUpdate(snapshotDetail, (base) => ({
          ...base,
          enabled: nextEnabled,
        }));
        if (!committed) return;
        const { res, nextDefinition } = committed;
        const isRemote = nextDefinition.transport === 'http' || nextDefinition.transport === 'sse';
        const autoProbing = res?.autoProbing ?? (nextEnabled && isRemote);
        appToast.toolMutationSuccess(
          t(
            autoProbing
              ? 'upstreams.page.enabledProbing'
              : nextEnabled
                ? 'upstreams.page.enabledToast'
                : 'upstreams.page.disabledToast',
          ),
        );
        await refreshAfterMutation(targetScope, targetName);
        if (autoProbing) scheduleAutoProbeSync(targetScope, targetName);
      },
      setTogglingEnabled,
    );
  };

  // Reset active scope filter when a newly saved projectScope no longer matches it
  const reconcileScopeFilterForSaved = (nextScope?: ProjectScope) => {
    const { scopeTab: curTab, selectedProjectChips: curChips } = sidebarFiltersRef.current;
    if (nextScope && !matchesProjectScopeFilter(nextScope, curTab, curChips)) {
      resetScopeFilter();
    }
    setSelectedRowKey(null);
  };

  // Save project scope rules for the selected service
  const handleSaveProjectScope = async (nextScope: ProjectScope): Promise<boolean> => {
    if (!selectedDetail) return false;
    const snapshotDetail = selectedDetail;
    const { scope: targetScope, name: targetName } = snapshotDetail;
    const targetDisplayName = snapshotDetail.definition.title || targetName;
    return (
      (await runGuarded(
        savingProjectScopeRef,
        'upstreamsForm.actions.saveFailedToast',
        async () => {
          const committed = await commitUpstreamDefUpdate(snapshotDetail, (base) => ({
            ...base,
            projectScope: nextScope,
          }));
          if (!committed) return false;
          reconcileScopeFilterForSaved(nextScope);
          const toastKey =
            nextScope.mode === 'all'
              ? 'upstreams.projectScope.savedGlobal'
              : nextScope.mode === 'unassigned'
                ? 'upstreams.projectScope.savedUnbound'
                : 'upstreams.projectScope.savedProjects';
          appToast.toolMutationSuccess(t(toastKey, { name: targetDisplayName }));
          await refreshAfterMutation(targetScope, targetName);
          if (committed.res?.autoProbing) scheduleAutoProbeSync(targetScope, targetName);
          return true;
        },
      )) ?? false
    );
  };

  // Save client visibility rules for the selected service
  const handleSaveVisibility = async (nextAgents: { only: string[] }) => {
    if (!selectedDetail) return;
    const snapshotDetail = selectedDetail;
    const { scope: targetScope, name: targetName } = snapshotDetail;
    await runGuarded(
      savingVisibilityRef,
      'upstreams.visibility.updateFailedToast',
      async () => {
        const committed = await commitUpstreamDefUpdate(snapshotDetail, (base) => ({
          ...base,
          agents: nextAgents,
        }));
        if (!committed) return;
        const summary =
          nextAgents.only.length > 0
            ? plural(
                nextAgents.only.length,
                {
                  one: t('upstreams.visibility.onlyCountOne'),
                  other: t('upstreams.visibility.onlyCountOther'),
                },
                { count: nextAgents.only.length },
              )
            : t('upstreams.visibility.restoredAll');
        appToast.toolMutationSuccess(t('upstreams.visibility.updatedToast'), summary);
        await refreshAfterMutation(targetScope, targetName);
      },
      undefined,
      true,
    );
  };

  // Persist service icon change from detail header
  const handleSaveIcon = async (nextIcon: string | undefined) => {
    if (!selectedDetail || savingIcon) return;
    const snapshotDetail = selectedDetail;
    const { scope: targetScope, name: targetName } = snapshotDetail;
    const key = `${targetScope}/${targetName}`;
    await runGuarded(
      savingIconRef,
      'upstreams.page.iconUpdateFailed',
      async () => {
        const committed = await commitUpstreamDefUpdate(snapshotDetail, (base) => {
          const def: UpstreamDef = { ...base, icon: nextIcon };
          if (!nextIcon) delete def.icon;
          return def;
        });
        if (!committed) return;
        const { nextRevision, nextDefinition } = committed;
        setItems((prev) =>
          prev.map((item) =>
            `${item.scope}/${item.name}` === key
              ? {
                  ...item,
                  icon: nextIcon ?? null,
                  definition: { ...item.definition, icon: nextIcon },
                }
              : item,
          ),
        );
        setSelectedDetail((prev) => {
          if (!prev || `${prev.scope}/${prev.name}` !== key) return prev;
          const nextDetail: UpstreamDetail = {
            ...prev,
            revision: nextRevision,
            definition: nextDefinition,
            redactedDefinition: { ...prev.redactedDefinition, icon: nextIcon },
          };
          writeUpstreamDetailCache(key, nextDetail);
          return nextDetail;
        });
        setIconPickerOpen(false);
        const meta = resolveUpstreamIconMeta(nextIcon);
        appToast.success(
          nextIcon
            ? t('upstreams.page.iconUpdated', { name: targetName, icon: meta.name })
            : t('upstreams.page.iconReset', { name: targetName }),
        );
        skipAutoReloadRef.current += 1;
        onChanged?.();
      },
      setSavingIcon,
    );
  };

  const stopInstance = async (key: string) => {
    if (stoppingInstanceKeys[key]) return;
    setStoppingInstanceKeys((prev) => ({ ...prev, [key]: true }));
    try {
      await stopUpstreamInstance({ key });
      if (!mountedRef.current) return;
      appToast.success(t('upstreams.page.stoppedInstance', { key }));
      await refreshAfterMutation(selectedDetail?.scope, selectedDetail?.name);
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error(t('upstreams.page.stopInstanceFailed'), getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current) setStoppingInstanceKeys((prev) => omitKey(prev, key));
    }
  };

  const handleLifecycleAction = async (action: 'start' | 'sleep' | 'restart') => {
    if (!selectedDetail) return;
    const { scope: targetScope, name: targetName } = selectedDetail;
    const targetDisplayName = selectedDetail.definition.title || targetName;
    const serviceBusyKey = `${targetScope}::${targetName}`;
    if (lifecycleBusyKeysRef.current.has(serviceBusyKey)) return;

    lifecycleBusyKeysRef.current.add(serviceBusyKey);
    setLifecycleBusyMap((prev) => ({ ...prev, [serviceBusyKey]: action }));
    const cfg =
      action === 'start'
        ? ([startUpstream, 'upstreams.page.startedService', 'upstreams.page.startFailed'] as const)
        : action === 'sleep'
          ? ([sleepUpstream, 'upstreams.page.sleptService', 'upstreams.page.sleepFailed'] as const)
          : ([
              restartUpstream,
              'upstreams.page.restartedService',
              'upstreams.page.restartFailed',
            ] as const);
    try {
      await toolSave.flush();
      if (!mountedRef.current) return;
      await cfg[0](targetScope, targetName);
      appToast.success(t(cfg[1], { name: targetDisplayName }));
      if (!mountedRef.current) return;
      await refreshAfterMutation(targetScope, targetName);
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error(t(cfg[2]), getErrorMessage(err));
      }
    } finally {
      lifecycleBusyKeysRef.current.delete(serviceBusyKey);
      if (mountedRef.current) setLifecycleBusyMap((prev) => omitKey(prev, serviceBusyKey));
    }
  };

  const cleaningOrphanedRef = useRef(false);

  const handleCleanOrphanedOverrides = async () => {
    if (!selectedDetail || cleaningOrphaned) return;
    const { scope: targetScope, name: targetName } = selectedDetail;
    await runGuarded(
      cleaningOrphanedRef,
      'upstreams.page.cleanOrphanedFailed',
      async () => {
        const res = await cleanOrphanedOverrides(
          targetScope,
          targetName,
          serviceOverrides?.revision,
        );
        if (!mountedRef.current) return;
        setConfirmCleanOrphanedOpen(false);
        appToast.success(
          plural(
            res.removed,
            {
              one: t('upstreams.page.cleanedOrphanedOne'),
              other: t('upstreams.page.cleanedOrphanedOther'),
            },
            { count: res.removed },
          ),
        );
        if (onChanged) {
          onChanged();
        } else if (selectedKeyRef.current === `${targetScope}/${targetName}`) {
          await loadDetail(targetScope, targetName);
        }
      },
      setCleaningOrphaned,
    );
  };

  const toggleToolExpanded = useCallback((toolName: string) => {
    setExpandedTools((prev) => ({ ...prev, [toolName]: !prev[toolName] }));
  }, []);

  const totalToolsCount = selectedDetail?.tools.length ?? 0;
  const enabledToolsCount = useMemo(
    () =>
      (selectedDetail?.tools ?? []).filter((t) => Boolean(toolSave.checkedTools[t.originalName]))
        .length,
    [selectedDetail?.tools, toolSave.checkedTools],
  );

  // Use backend exposed token count when local tool switches match persisted state
  const liveServiceTokens = useMemo(
    () => resolveLiveServiceTokens(selectedDetail, toolSave.checkedTools),
    [selectedDetail, toolSave.checkedTools],
  );

  const currentLifecycleBusy = selectedDetail
    ? (lifecycleBusyMap[`${selectedDetail.scope}::${selectedDetail.name}`] ?? null)
    : null;

  const scopeCounts = useMemo(() => summarizeSidebarScopeCounts(items), [items]);
  const maskedEndpoint = selectedDetail
    ? formatUpstreamEndpoint(selectedDetail.redactedDefinition)
    : '';
  const plainEndpoint = selectedDetail ? formatUpstreamEndpoint(selectedDetail.definition) : '';
  const defaultDrawerProjectId =
    scopeTab === 'project' &&
    selectedProjectChips.length === 1 &&
    selectedProjectChips[0] !== UNBOUND_FILTER_CHIP
      ? selectedProjectChips[0]
      : undefined;

  const isSelectedRunning = Boolean(
    selectedDetail &&
      (selectedDetail.instances.length > 0 ||
        selectedDetail.status === 'running' ||
        selectedDetail.status === 'starting'),
  );
  const openNewSheet = () => {
    setEditingDetail(null);
    setSheetOpen(true);
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
      {/* Full-bleed integrated master-detail split layout separated by a 1px vertical divider */}
      {!listLoaded ? (
        <div
          aria-busy="true"
          className="flex flex-1 items-center justify-center text-[0.75rem] text-ink-3"
        >
          {t('upstreams.page.loadingList')}
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <div className="w-full max-w-[26rem] rounded-[12px] border border-border bg-card-subtle px-7 py-9 text-center">
            <h3 className="text-[0.9375rem] font-semibold text-foreground">
              {t('upstreams.page.emptyTitle')}
            </h3>
            <p className="mt-1.5 mb-5 text-pretty text-[0.78125rem] text-ink-2">
              {t('upstreams.page.emptyDesc')}
            </p>
            <Button size="sm" onClick={openNewSheet}>
              <Plus weight="bold" className="size-3.5" />
              {t('upstreams.page.addService')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <UpstreamSidebarList
            items={items}
            filtered={filtered}
            groupedFiltered={groupedFiltered}
            activeSummary={activeSummary}
            selectedRowKey={selectedRowKey}
            projects={projectItems}
            scopeTab={scopeTab}
            selectedProjectChips={selectedProjectChips}
            managedFilter={managedFilter}
            managedUpstreamCount={scopeCounts.managedCount}
            globalUpstreamCount={scopeCounts.globalCount}
            projectUpstreamCount={scopeCounts.projectCount}
            unboundUpstreamCount={scopeCounts.unboundCount}
            query={query}
            offlineScopeSummary={offlineScopeSummary}
            recheckingOffline={recheckingOffline}
            onScopeTabChange={(next) => {
              setScopeTab(next);
              setSelectedRowKey(null);
            }}
            onToggleProjectChip={(chip) => {
              setSelectedProjectChips((prev) => toggleProjectFilterChip(prev, chip));
              setSelectedRowKey(null);
            }}
            onClearProjectChips={() => {
              setSelectedProjectChips([]);
              setSelectedRowKey(null);
            }}
            onManagedFilterChange={setManagedFilter}
            onQueryChange={setQuery}
            onResetFilters={() => {
              resetScopeFilter();
              setManagedFilter('all');
              setQuery('');
              setSelectedRowKey(null);
            }}
            onAddService={openNewSheet}
            onRecheckOffline={() => void handleRecheckOffline()}
            onSelectItem={handleSelectItem}
            onEditItem={(scope, name) => void handleOpenEditFromContextMenu(scope, name)}
            onTestItem={(scope, name) => void handleTest(scope, name)}
          />

          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-card">
            <div
              className={cn(
                'min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-6 py-5 md:px-7 md:py-5',
                playgroundTool && 'pb-80',
              )}
            >
              {filtered.length === 0 ? (
                <div className="flex h-64 items-center justify-center rounded-[10px] border border-border bg-card-subtle/40 text-[0.78125rem] text-ink-3">
                  {t('upstreams.page.noMatchingDetail')}
                </div>
              ) : selectedDetail ? (
                <div className="@container flex min-w-0 flex-col gap-4">
                  <UpstreamDetailHeader
                    detail={selectedDetail}
                    projectItems={projectItems}
                    isDark={isDark}
                    liveServiceTokens={liveServiceTokens}
                    savingIcon={savingIcon}
                    testBtnState={testBtnState}
                    togglingEnabled={togglingEnabled}
                    onOpenIconPicker={() => setIconPickerOpen(true)}
                    onSaveProjectScope={handleSaveProjectScope}
                    onSaveVisibility={handleSaveVisibility}
                    onTest={() => void handleTest(selectedDetail.scope, selectedDetail.name)}
                    onEdit={async () => {
                      const snapshotDetail = selectedDetail;
                      const key = activeDetailKey;
                      await toolSave.flush();
                      if (!mountedRef.current || selectedKeyRef.current !== key) return;
                      const latestMeta = latestMetaByKeyRef.current.get(key);
                      setEditingDetail(
                        latestMeta
                          ? {
                              ...snapshotDetail,
                              revision: latestMeta.revision,
                              definition: latestMeta.definition,
                            }
                          : snapshotDetail,
                      );
                      setSheetOpen(true);
                    }}
                    onToggleEnabled={(checked) => {
                      if (!checked && isSelectedRunning) {
                        setConfirmDisableRunning(true);
                        return;
                      }
                      void handleToggleEnabled(checked);
                    }}
                  />

                  <UpstreamConnectionBanner detail={selectedDetail} testOutcome={testOutcome} />

                  <UpstreamEndpointRuntimeBar
                    detail={selectedDetail}
                    maskedEndpoint={maskedEndpoint}
                    plainEndpoint={plainEndpoint}
                    endpointRevealed={endpointRevealed}
                    endpointCopied={endpointCopied}
                    currentLifecycleBusy={currentLifecycleBusy}
                    onToggleReveal={() => {
                      setEndpointRevealed((prev) => !prev);
                      resetEndpointCopied();
                    }}
                    onCopyEndpoint={(ep, rev) => void handleCopyEndpoint(ep, rev)}
                    onLifecycleAction={(action) => void handleLifecycleAction(action)}
                  />

                  <Tabs
                    value={detailTab}
                    onValueChange={(v) => setDetailTab(v as 'tools' | 'instances' | 'logs')}
                    variant="underline"
                  >
                    <TabsList className="w-full gap-3">
                      <TabsTrigger
                        value="tools"
                        className="min-h-0 py-2 text-[0.78125rem] tabular-nums"
                      >
                        {t('upstreams.page.tabTools', {
                          summary:
                            totalToolsCount === 0 ? '0' : `${enabledToolsCount}/${totalToolsCount}`,
                        })}
                      </TabsTrigger>
                      <TabsTrigger
                        value="instances"
                        className="min-h-0 py-2 text-[0.78125rem] tabular-nums"
                      >
                        {t('upstreams.page.tabInstances', {
                          count: selectedDetail.instances.length,
                        })}
                      </TabsTrigger>
                      <TabsTrigger value="logs" className="min-h-0 py-2 text-[0.78125rem]">
                        {t('upstreams.page.tabLogs')}
                      </TabsTrigger>
                    </TabsList>

                    <TabsContent value="tools" className="mt-3">
                      <UpstreamToolsPanel
                        detail={selectedDetail}
                        checkedTools={toolSave.checkedTools}
                        expandedTools={expandedTools}
                        toolSearch={toolSearch}
                        toolSyncState={toolSave.syncState}
                        hasPendingToolSave={toolSave.hasPending}
                        serviceOverrides={serviceOverrides}
                        testingToolName={playgroundTool?.originalName ?? null}
                        onToolSearchChange={setToolSearch}
                        onToggleExpand={toggleToolExpanded}
                        onOpenOverride={setOverrideTool}
                        onOpenPlayground={setPlaygroundTool}
                        onToggleTool={toolSave.toggleTool}
                        onBulkToggleTools={toolSave.bulkToggle}
                        onDisableTools={toolSave.disableTools}
                        onRequestCleanOrphaned={() => setConfirmCleanOrphanedOpen(true)}
                        onTestConnection={() =>
                          void handleTest(selectedDetail.scope, selectedDetail.name)
                        }
                        onPinnedChanged={() =>
                          void refreshAfterMutation(selectedDetail.scope, selectedDetail.name)
                        }
                      />
                    </TabsContent>

                    <TabsContent value="instances" className="mt-3">
                      <UpstreamInstancesList
                        instances={selectedDetail.instances}
                        sleepPolicy={selectedDetail.definition.sleepPolicy}
                        idleSleepSec={selectedDetail.definition.idleSleepSec}
                        dockerMode={selectedDetail.definition.managed?.docker?.mode}
                        active={detailTab === 'instances'}
                        stoppingInstanceKeys={stoppingInstanceKeys}
                        onStopInstance={(k) => void stopInstance(k)}
                      />
                    </TabsContent>

                    <TabsContent value="logs" className="mt-3">
                      <ServiceLogsPanel
                        scope={selectedDetail.scope}
                        name={selectedDetail.name}
                        active={detailTab === 'logs'}
                        isRunning={isSelectedRunning}
                      />
                    </TabsContent>
                  </Tabs>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="h-14 animate-pulse rounded-[8px] bg-card-subtle" />
                  <div className="h-44 animate-pulse rounded-[10px] bg-card-subtle" />
                </div>
              )}
            </div>

            {selectedDetail && filtered.length > 0 && (
              <ToolPlaygroundCard
                open={playgroundTool !== null}
                onOpenChange={(open) => {
                  if (!open) setPlaygroundTool(null);
                }}
                scope={selectedDetail.scope}
                upstreamName={selectedDetail.name}
                upstreamTitle={selectedDetail.definition.title}
                upstreamDisabled={selectedDetail.definition.enabled === false}
                tool={playgroundTool}
                isToolAllowed={
                  playgroundTool
                    ? Boolean(toolSave.checkedTools[playgroundTool.originalName])
                    : true
                }
                onAfterRun={() =>
                  void refreshAfterMutation(selectedDetail.scope, selectedDetail.name)
                }
              />
            )}
          </div>
        </div>
      )}

      <UpstreamSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        detail={editingDetail}
        defaultProjectId={defaultDrawerProjectId}
        projects={projectItems}
        onSaved={(saved: UpstreamSavedContext | undefined) => {
          const targetScope = saved?.scope ?? editingDetail?.scope ?? 'global';
          const targetName = saved?.name ?? editingDetail?.name;
          if (targetScope && targetName) {
            reconcileScopeFilterForSaved(saved?.projectScope);
            selectKey(`${targetScope}/${targetName}`);
            if (saved?.autoProbing) {
              scheduleAutoProbeSync(targetScope, targetName);
            }
          }
          if (onChanged) {
            onChanged();
          } else {
            void loadList(true).then((list) => {
              if (!list) return;
              const matched =
                targetScope && targetName ? findUpstream(list, targetScope, targetName) : list[0];
              if (matched) {
                selectKey(`${matched.scope}/${matched.name}`);
                void loadDetail(matched.scope, matched.name);
              } else {
                selectKey(null);
                setSelectedDetail(null);
              }
            });
          }
        }}
      />

      {selectedDetail && (
        <IconPickerDialog
          open={iconPickerOpen}
          onOpenChange={setIconPickerOpen}
          serviceName={selectedDetail.name}
          value={selectedDetail.definition.icon}
          saving={savingIcon}
          onSave={handleSaveIcon}
        />
      )}

      {selectedDetail && (
        <ToolOverrideDialog
          open={overrideTool !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setOverrideTool(null);
          }}
          scope={selectedDetail.scope}
          upstreamName={selectedDetail.name}
          tool={overrideTool}
          onSaved={() => void refreshAfterMutation(selectedDetail.scope, selectedDetail.name)}
        />
      )}

      <ConfirmDialog
        open={confirmCleanOrphanedOpen}
        onOpenChange={setConfirmCleanOrphanedOpen}
        title={t('upstreams.page.confirmCleanTitle')}
        description={plural(
          serviceOverrides?.orphanedCount ?? 0,
          {
            one: t('upstreams.page.confirmCleanDescOne'),
            other: t('upstreams.page.confirmCleanDescOther'),
          },
          {
            name: selectedDetail?.name || '',
            count: serviceOverrides?.orphanedCount ?? 0,
          },
        )}
        confirmText={t('upstreams.page.confirmCleanBtn')}
        busyText={t('upstreams.page.cleaningBtn')}
        busy={cleaningOrphaned}
        onConfirm={handleCleanOrphanedOverrides}
      />

      <ConfirmDialog
        open={confirmDisableRunning}
        onOpenChange={setConfirmDisableRunning}
        title={t('upstreams.page.confirmDisableTitle', {
          name: selectedDetail?.definition.title || selectedDetail?.name || '',
        })}
        description={t('upstreams.page.confirmDisableDesc')}
        confirmText={t('upstreams.tools.confirmDisableBtn')}
        busyText={t('upstreams.page.disablingBtn')}
        busy={togglingEnabled}
        onConfirm={async () => {
          setConfirmDisableRunning(false);
          await handleToggleEnabled(false);
        }}
      />
    </div>
  );
}
