import { CheckCircle, Lightning, PencilSimple, Plus, WarningCircle } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { ServiceLogsPanel } from '@/components/service-logs-panel';
import { ToolOverrideDialog } from '@/components/tool-override-dialog';
import { ToolPlaygroundCard } from '@/components/tool-playground-dialog';
import { Button } from '@/components/ui/button';
import {
  IconPickerDialog,
  resolveUpstreamIconMeta,
  UpstreamIconButton,
} from '@/components/upstream-icon';
import {
  UpstreamEndpointRuntimeBar,
  UpstreamInstancesList,
} from '@/components/upstream-runtime-panel';
import { type UpstreamSavedContext, UpstreamSheet } from '@/components/upstream-sheet';
import { UpstreamSidebarList } from '@/components/upstream-sidebar-list';
import { UpstreamStatusBadge } from '@/components/upstream-status-badge';
import {
  resolveToolAnnotationBadges,
  type ToolAnnotationBadge,
  UpstreamToolsPanel,
} from '@/components/upstream-tools-panel';
import { UpstreamVisibilityPopover } from '@/components/upstream-visibility-editor';
import {
  cleanOrphanedOverrides,
  fetchUpstreamDetail,
  listProjects,
  listServiceOverrides,
  listUpstreams,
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
import { isFreezeSessionToolsEnabled } from '@/lib/cache-protection';
import {
  formatConnectionError,
  formatDuration,
  formatDurationExactMs,
  formatTime,
  formatTokensK,
  formatTokensTooltip,
  formatUpstreamEndpoint,
  getErrorMessage,
  SERVICE_TOKEN_WARN_THRESHOLD,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { readPageCache, writePageCache } from '@/lib/page-cache';
import { resolveProjectTagStyle } from '@/lib/palette';
import { useTheme } from '@/lib/theme';
import { appToast, notifyRecheckOfflineResult, useCopyFeedback } from '@/lib/toast';
import {
  groupUpstreamsByScope,
  type UpstreamScopeGroup,
  type UpstreamScopeGroupMeta,
} from '@/lib/upstream-groups';
import {
  aggregateRecheckOfflineResults,
  resolveRuntimeStatusLabel,
  summarizeScopedOfflineUpstreams,
  summarizeUpstreamHealthCounts,
} from '@/lib/upstream-health';
import { cn } from '@/lib/utils';

const TOOL_SAVE_DEBOUNCE_MS = 300;

export {
  groupUpstreamsByScope,
  resolveRuntimeStatusLabel,
  resolveToolAnnotationBadges,
  type ToolAnnotationBadge,
  type UpstreamScopeGroup,
  type UpstreamScopeGroupMeta,
};

interface PendingToolSave {
  key: string;
  scope: string;
  name: string;
  revision: string;
  baseDefinition: UpstreamDef;
  allToolNames: string[];
  toolMetricsByName: Record<string, { estimatedTokens: number; projectDisabled: boolean }>;
  serverCheckedMap: Record<string, boolean>;
  targetCheckedMap: Record<string, boolean>;
}

interface LatestUpstreamMeta {
  revision: string;
  definition: UpstreamDef;
  serverCheckedMap: Record<string, boolean>;
}

/**
 * Match tool name `*` wildcard patterns aligned with `naming::wildcard_match`
 */
function wildcardMatch(pattern: string, text: string): boolean {
  if (pattern === '*') return true;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(text);
}

/**
 * Build backend `tools.allow` and `tools.deny` filter rules from tool enablement map
 * - All enabled: emit empty `allow` and `deny` to preserve default allow-all
 * - All disabled: set `deny` to `['*']` instead of falling back to expose-all
 * - Partial enablement: populate `allow` and strip matching entries from `deny`
 */
function buildToolFilterRules(
  allToolNames: string[],
  checkedMap: Record<string, boolean>,
  existingDeny: string[] = [],
): { allow: string[]; deny: string[] } {
  const allowedList = allToolNames.filter((toolName) => Boolean(checkedMap[toolName]));
  if (allToolNames.length === 0) {
    return { allow: [], deny: existingDeny };
  }
  if (allowedList.length === 0) {
    return { allow: [], deny: ['*'] };
  }
  if (allowedList.length === allToolNames.length) {
    return { allow: [], deny: [] };
  }
  const filteredDeny = existingDeny.filter(
    (pat) => !allowedList.some((toolName) => wildcardMatch(pat, toolName)),
  );
  return { allow: allowedList, deny: filteredDeny };
}

function areToolMapsEqual(
  allToolNames: string[],
  a: Record<string, boolean>,
  b: Record<string, boolean>,
): boolean {
  for (const name of allToolNames) {
    if (Boolean(a[name]) !== Boolean(b[name])) return false;
  }
  return true;
}

function buildCheckedMapFromDetail(detail: UpstreamDetail): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (const t of detail.tools || []) {
    map[t.originalName] = t.allowed;
  }
  return map;
}

interface UpstreamDetailCache {
  detail: UpstreamDetail;
  overrides: ServiceOverridesListResponse | null;
}

interface UpstreamsListCache {
  items: UpstreamSummary[];
  projects: Array<Pick<ProjectSummary, 'id' | 'name' | 'color'>>;
}

function writeUpstreamDetailCache(
  key: string,
  detail: UpstreamDetail,
  overrides?: ServiceOverridesListResponse | null,
): void {
  const nextOverrides =
    overrides !== undefined
      ? overrides
      : (readPageCache<UpstreamDetailCache>(`upstreams:detail:${key}`)?.overrides ?? null);
  writePageCache<UpstreamDetailCache>(`upstreams:detail:${key}`, {
    detail,
    overrides: nextOverrides,
  });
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

  const [items, setItems] = useState<UpstreamSummary[]>(() => initialItems);
  const [listLoaded, setListLoaded] = useState(
    () => sharedUpstreams !== undefined || cachedList !== undefined,
  );
  const [confirmDisableRunning, setConfirmDisableRunning] = useState(false);
  const [projectItems, setProjectItems] = useState<
    Array<Pick<ProjectSummary, 'id' | 'name' | 'color'>>
  >(() => sharedProjects ?? cachedList?.projects ?? []);
  const [scopeFilter, setScopeFilter] = useState<string>('all');
  const [managedFilter, setManagedFilter] = useState<'all' | 'managed' | 'unmanaged'>('all');
  const [query, setQuery] = useState('');

  const [selectedKey, setSelectedKey] = useState<string | null>(() => initialKey);
  const [selectedDetail, setSelectedDetail] = useState<UpstreamDetail | null>(
    () => initialDetailEntry?.detail ?? null,
  );
  const [detailTab, setDetailTab] = useState<'tools' | 'instances' | 'logs'>('tools');

  const [checkedTools, setCheckedTools] = useState<Record<string, boolean>>(() =>
    initialDetailEntry ? buildCheckedMapFromDetail(initialDetailEntry.detail) : {},
  );
  const [toolSearch, setToolSearch] = useState('');
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [playgroundTool, setPlaygroundTool] = useState<UpstreamToolItem | null>(null);
  const [overrideTool, setOverrideTool] = useState<UpstreamToolItem | null>(null);
  const [serviceOverrides, setServiceOverrides] = useState<ServiceOverridesListResponse | null>(
    () => initialDetailEntry?.overrides ?? null,
  );
  const [confirmCleanOrphanedOpen, setConfirmCleanOrphanedOpen] = useState(false);
  const [cleaningOrphaned, setCleaningOrphaned] = useState(false);
  const [lifecycleBusyMap, setLifecycleBusyMap] = useState<
    Record<string, 'start' | 'sleep' | 'restart'>
  >({});
  const [stoppingInstanceKeys, setStoppingInstanceKeys] = useState<Record<string, boolean>>({});
  const [toolSyncState, setToolSyncState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [hasPendingToolSave, setHasPendingToolSave] = useState(false);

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

  // Auto-save controller for tool toggles: binds snapshots and flushes serially
  const mountedRef = useRef(true);
  const selectedKeyRef = useRef<string | null>(initialKey);
  const recheckingOfflineRef = useRef(false);
  const togglingEnabledRef = useRef(false);
  const savingVisibilityRef = useRef(false);
  const savingIconRef = useRef(false);
  const lifecycleBusyKeysRef = useRef<Set<string>>(new Set());
  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const testSeqRef = useRef(0);
  const editFetchSeqRef = useRef(0);
  const testBtnTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingToolSaveRef = useRef<PendingToolSave | null>(null);
  const toolDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const toolSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const inFlightToolKeyRef = useRef<string | null>(null);
  const latestMetaByKeyRef = useRef<Map<string, LatestUpstreamMeta>>(new Map());
  const toolSavedBannerTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const autoProbeTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const skipAutoReloadRef = useRef(0);
  const sharedUpstreamsRef = useRef(sharedUpstreams);
  sharedUpstreamsRef.current = sharedUpstreams;
  const sharedProjectsRef = useRef(sharedProjects);
  sharedProjectsRef.current = sharedProjects;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const onClearFocusRef = useRef(onClearFocus);
  onClearFocusRef.current = onClearFocus;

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

  useEffect(() => {
    void selectedDetail?.scope;
    void selectedDetail?.name;
    resetEndpointCopied();
    setEndpointRevealed(false);
    setTestOutcome(null);
    setExpandedTools({});
    setPlaygroundTool(null);
    setOverrideTool(null);
    setConfirmCleanOrphanedOpen(false);
  }, [selectedDetail?.scope, selectedDetail?.name, resetEndpointCopied]);

  const handleCopyEndpoint = async (endpoint: string, revealed: boolean) => {
    await copyEndpoint(
      endpoint,
      revealed ? t('upstreams.page.copiedPlainEndpoint') : t('upstreams.page.copiedMaskedEndpoint'),
    );
  };

  const [sheetOpen, setSheetOpen] = useState(false);
  const [editingDetail, setEditingDetail] = useState<UpstreamDetail | null>(null);

  const loadList = useCallback(async (forceFetchAll = false): Promise<UpstreamSummary[] | null> => {
    const seq = ++listSeqRef.current;
    const reuseUpstreams = !forceFetchAll && sharedUpstreamsRef.current !== undefined;
    const reuseProjects = !forceFetchAll && sharedProjectsRef.current !== undefined;
    try {
      const [upRes, projRes] = await Promise.all([
        reuseUpstreams
          ? Promise.resolve({ items: sharedUpstreamsRef.current ?? [] })
          : listUpstreams(),
        reuseProjects
          ? Promise.resolve({ items: sharedProjectsRef.current ?? [] })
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

  const loadDetail = useCallback(async (scope: string, name: string) => {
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
      const hasLocalEdits =
        pendingToolSaveRef.current?.key === key || inFlightToolKeyRef.current === key;
      if (!hasLocalEdits) {
        setCheckedTools(serverMap);
      }
    } catch (err: unknown) {
      if (mountedRef.current && seq === detailSeqRef.current && selectedKeyRef.current === key) {
        appToast.error(translate('upstreams.page.loadDetailFailed'), getErrorMessage(err));
      }
    }
  }, []);

  const refreshAfterMutation = useCallback(
    async (scope?: string, name?: string) => {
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

  /**
   * Flush pending tool enablement changes to disk immediately
   * - Writes back to the original upstream using snapshot-bound `scope`, `name`, and `revision`
   * - Serializes via Promise chain and coalesces queued edits for the same upstream
   */
  const flushPendingToolSave = useCallback((): Promise<void> => {
    clearTimeout(toolDebounceTimerRef.current);
    toolDebounceTimerRef.current = undefined;

    const job = pendingToolSaveRef.current;
    if (!job) {
      if (mountedRef.current) setHasPendingToolSave(false);
      return toolSaveChainRef.current;
    }
    pendingToolSaveRef.current = null;
    if (mountedRef.current) setHasPendingToolSave(false);

    const run = async () => {
      let targetMap = job.targetCheckedMap;
      // Merge additional pending edits queued for the same upstream while flushing
      if (pendingToolSaveRef.current?.key === job.key) {
        clearTimeout(toolDebounceTimerRef.current);
        toolDebounceTimerRef.current = undefined;
        targetMap = pendingToolSaveRef.current.targetCheckedMap;
        pendingToolSaveRef.current = null;
        if (mountedRef.current) setHasPendingToolSave(false);
      }

      const latestMeta = latestMetaByKeyRef.current.get(job.key);
      const effectiveRevision = latestMeta?.revision ?? job.revision;
      const effectiveDef = latestMeta?.definition ?? job.baseDefinition;
      const effectiveServerMap = latestMeta?.serverCheckedMap ?? job.serverCheckedMap;

      if (areToolMapsEqual(job.allToolNames, effectiveServerMap, targetMap)) {
        return;
      }

      const nextTools = buildToolFilterRules(
        job.allToolNames,
        targetMap,
        effectiveDef.tools?.deny || [],
      );
      const nextDefinition: UpstreamDef = {
        ...effectiveDef,
        tools: nextTools,
      };
      const effectiveEnabledNames = job.allToolNames.filter(
        (n) => Boolean(targetMap[n]) && !job.toolMetricsByName[n]?.projectDisabled,
      );
      const enabledCount = effectiveEnabledNames.length;
      const nextEstimatedTokens = effectiveEnabledNames.reduce(
        (sum, n) => sum + (job.toolMetricsByName[n]?.estimatedTokens ?? 0),
        0,
      );

      inFlightToolKeyRef.current = job.key;
      if (mountedRef.current && selectedKeyRef.current === job.key) {
        clearTimeout(toolSavedBannerTimerRef.current);
        setToolSyncState('saving');
      }

      try {
        const res = await updateUpstream(job.scope, job.name, {
          revision: effectiveRevision,
          definition: nextDefinition,
        });
        const nextRevision = res?.revision || effectiveRevision;
        latestMetaByKeyRef.current.set(job.key, {
          revision: nextRevision,
          definition: nextDefinition,
          serverCheckedMap: targetMap,
        });

        if (mountedRef.current) {
          setItems((prev) =>
            prev.map((item) =>
              `${item.scope}/${item.name}` === job.key
                ? {
                    ...item,
                    exposedTools: enabledCount,
                    estimatedTokens: nextEstimatedTokens,
                    definition: { ...item.definition, tools: nextTools },
                  }
                : item,
            ),
          );
          setSelectedDetail((prev) => {
            if (!prev || `${prev.scope}/${prev.name}` !== job.key) return prev;
            const nextDetail: UpstreamDetail = {
              ...prev,
              revision: nextRevision,
              estimatedTokens: nextEstimatedTokens,
              definition: nextDefinition,
              redactedDefinition: { ...prev.redactedDefinition, tools: nextTools },
              tools: prev.tools.map((t) => ({
                ...t,
                allowed: Boolean(targetMap[t.originalName]),
              })),
            };
            writeUpstreamDetailCache(job.key, nextDetail);
            return nextDetail;
          });
          if (selectedKeyRef.current === job.key) {
            if (pendingToolSaveRef.current?.key === job.key) {
              setToolSyncState('saving');
            } else {
              setToolSyncState('saved');
              if (isFreezeSessionToolsEnabled()) {
                appToast.toolMutationSuccess(translate('upstreams.page.toolsSavedToast'));
              }
              clearTimeout(toolSavedBannerTimerRef.current);
              toolSavedBannerTimerRef.current = setTimeout(() => {
                if (mountedRef.current) setToolSyncState('idle');
              }, 1600);
            }
          }
          // Refresh overview and sidebar stats without reloading this page
          skipAutoReloadRef.current += 1;
          onChangedRef.current?.();
        }
      } catch (err: unknown) {
        appToast.error(translate('upstreams.page.toolsSaveFailed'), getErrorMessage(err));
        if (mountedRef.current && selectedKeyRef.current === job.key) {
          // Roll back local toggles and resync with server when no newer pending edits exist
          if (pendingToolSaveRef.current?.key !== job.key) {
            setCheckedTools(effectiveServerMap);
            setToolSyncState('idle');
            void loadDetail(job.scope, job.name);
          }
        }
      } finally {
        if (inFlightToolKeyRef.current === job.key) {
          inFlightToolKeyRef.current = null;
        }
        if (mountedRef.current) {
          setHasPendingToolSave(Boolean(pendingToolSaveRef.current));
        }
      }
    };

    toolSaveChainRef.current = toolSaveChainRef.current.then(run, run);
    return toolSaveChainRef.current;
  }, [loadDetail]);

  // Flush pending tool enablement edits before unmounting
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(toolSavedBannerTimerRef.current);
      clearTimeout(testBtnTimerRef.current);
      clearAutoProbeTimers();
      void flushPendingToolSave();
    };
  }, [flushPendingToolSave, clearAutoProbeTimers]);

  const scheduleAutoProbeSync = useCallback(
    (scope: string, name: string) => {
      clearAutoProbeTimers();
      const targetKey = `${scope}/${name}`;
      for (const delayMs of [900, 2600]) {
        const timer = setTimeout(() => {
          if (!mountedRef.current) return;
          if (onChangedRef.current) {
            onChangedRef.current();
          } else {
            void loadList(true);
            if (selectedKeyRef.current === targetKey) {
              void loadDetail(scope, name);
            }
          }
        }, delayMs);
        autoProbeTimersRef.current.push(timer);
      }
    },
    [clearAutoProbeTimers, loadDetail, loadList],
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
        void flushPendingToolSave();
        const k = `${focusUpstream.scope}/${focusUpstream.name}`;
        selectKey(k);
        setToolSyncState('idle');
        void loadDetail(focusUpstream.scope, focusUpstream.name);
        onClearFocusRef.current?.();
        return;
      }
      if (list.length === 0) {
        void flushPendingToolSave();
        selectKey(null);
        setSelectedDetail(null);
        return;
      }
      const curSelected = selectedKeyRef.current;
      const existing = curSelected && list.find((u) => `${u.scope}/${u.name}` === curSelected);
      const target = existing || list[0];
      const nextKey = `${target.scope}/${target.name}`;
      if (nextKey !== curSelected) {
        void flushPendingToolSave();
        setToolSyncState('idle');
      }
      selectKey(nextKey);
      void loadDetail(target.scope, target.name);
    });
  }, [refreshTrigger, focusUpstream, flushPendingToolSave, loadDetail, loadList, selectKey]);

  const projects = useMemo(() => projectItems.map((p) => p.id), [projectItems]);
  const projectMetaMap = useMemo(() => {
    const map = new Map<string, UpstreamScopeGroupMeta>();
    for (const p of projectItems) {
      map.set(p.id, { name: p.name, color: p.color });
    }
    return map;
  }, [projectItems]);

  const scopes = useMemo(() => {
    const set = new Set<string>(['global']);
    for (const p of projects) set.add(p);
    for (const u of items) set.add(u.scope);
    return Array.from(set);
  }, [projects, items]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((u) => {
      if (scopeFilter === 'global' && u.scope !== 'global') return false;
      if (scopeFilter === 'project' && u.scope === 'global') return false;
      if (
        scopeFilter !== 'all' &&
        scopeFilter !== 'global' &&
        scopeFilter !== 'project' &&
        u.scope !== scopeFilter
      ) {
        return false;
      }
      const isManaged = Boolean(u.managed || u.definition.managed?.enabled);
      if (managedFilter === 'managed' && !isManaged) return false;
      if (managedFilter === 'unmanaged' && isManaged) return false;
      if (!q) return true;
      const endpoint = formatUpstreamEndpoint({
        transport: u.transport,
        command: u.definition.command,
        args: u.definition.args,
        url: u.definition.url,
      });
      return (
        u.name.toLowerCase().includes(q) ||
        (u.title || '').toLowerCase().includes(q) ||
        (u.definition.description || u.description || '').toLowerCase().includes(q) ||
        u.scope.toLowerCase().includes(q) ||
        endpoint.toLowerCase().includes(q)
      );
    });
  }, [items, scopeFilter, managedFilter, query]);

  const groupedFiltered = useMemo(
    () => groupUpstreamsByScope(filtered, scopeFilter, projectMetaMap, projects, locale),
    [filtered, scopeFilter, projectMetaMap, projects, locale],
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
      void flushPendingToolSave();
      selectKey(activeKey);
      setToolSyncState('idle');
      void loadDetail(activeSummaryScope, activeSummaryName);
    }
  }, [
    activeSummaryScope,
    activeSummaryName,
    selectedDetail,
    flushPendingToolSave,
    loadDetail,
    selectKey,
  ]);

  const offlineScopeSummary = useMemo(
    () => summarizeScopedOfflineUpstreams(items, scopeFilter),
    [items, scopeFilter],
  );
  const healthSummary = useMemo(() => summarizeUpstreamHealthCounts(items), [items]);

  const handleRecheckOffline = async () => {
    const targetScopes = offlineScopeSummary.recheckScopes;
    if (recheckingOfflineRef.current || recheckingOffline || targetScopes.length === 0) return;
    recheckingOfflineRef.current = true;
    setRecheckingOffline(true);
    try {
      await flushPendingToolSave();
      if (!mountedRef.current) return;
      const results = await Promise.all(targetScopes.map((sc) => recheckOfflineUpstreams(sc)));
      if (!mountedRef.current) return;
      await refreshAfterMutation(selectedDetail?.scope, selectedDetail?.name);
      notifyRecheckOfflineResult(aggregateRecheckOfflineResults(results));
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error(t('upstreams.page.recheckOfflineFailed'), getErrorMessage(err));
      }
    } finally {
      recheckingOfflineRef.current = false;
      if (mountedRef.current) setRecheckingOffline(false);
    }
  };

  const handleSelectItem = (u: UpstreamSummary) => {
    const k = `${u.scope}/${u.name}`;
    if (k !== selectedKey) {
      // Flush pending tool enablement edits for the previous upstream before switching
      void flushPendingToolSave();
      clearTimeout(toolSavedBannerTimerRef.current);
      setToolSyncState('idle');
    }
    selectKey(k);
    setToolSearch('');
    const cached = readPageCache<UpstreamDetailCache>(`upstreams:detail:${k}`);
    if (cached && pendingToolSaveRef.current?.key !== k && inFlightToolKeyRef.current !== k) {
      setSelectedDetail(cached.detail);
      setServiceOverrides(cached.overrides);
      setCheckedTools(buildCheckedMapFromDetail(cached.detail));
    }
    void loadDetail(u.scope, u.name);
  };

  const handleOpenEditFromContextMenu = async (scope: string, name: string) => {
    const seq = ++editFetchSeqRef.current;
    try {
      await flushPendingToolSave();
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
    await flushPendingToolSave();
    const targetKey = `${scope}/${name}`;
    const isTargetSelected = selectedKeyRef.current === targetKey;
    const seq = isTargetSelected ? ++testSeqRef.current : testSeqRef.current;
    if (isTargetSelected) {
      clearTimeout(testBtnTimerRef.current);
      testBtnTimerRef.current = undefined;
      setTestBtnState('loading');
      setTestOutcome(null);
    }
    try {
      const res = await testUpstreamConnection({ scope, name });
      if (!mountedRef.current) return;
      const stillSelected = selectedKeyRef.current === targetKey && seq === testSeqRef.current;
      if (stillSelected) {
        setTestOutcome({ key: targetKey, result: res });
      }
      if (res.ok) {
        if (stillSelected) setTestBtnState('success');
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
        if (stillSelected) setTestBtnState('error');
        appToast.error(
          t('upstreams.page.testFailedTitle', { name }),
          formatConnectionError(res.error).summary,
        );
      }
      await refreshAfterMutation(scope, name);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      if (selectedKeyRef.current === targetKey && seq === testSeqRef.current) {
        setTestBtnState('error');
      }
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
    return { res, nextRevision, nextDefinition };
  };

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    if (!selectedDetail || togglingEnabledRef.current) return;
    const snapshotDetail = selectedDetail;
    const targetScope = snapshotDetail.scope;
    const targetName = snapshotDetail.name;
    const key = `${targetScope}/${targetName}`;
    togglingEnabledRef.current = true;
    setTogglingEnabled(true);
    try {
      await flushPendingToolSave();
      if (!mountedRef.current || selectedKeyRef.current !== key) return;
      const { res, nextDefinition } = await commitUpstreamDefUpdate(snapshotDetail, (base) => ({
        ...base,
        enabled: nextEnabled,
      }));
      if (!mountedRef.current) return;
      const isRemote = nextDefinition.transport === 'http' || nextDefinition.transport === 'sse';
      const autoProbing = res?.autoProbing ?? (nextEnabled && isRemote);
      if (autoProbing) {
        appToast.toolMutationSuccess(t('upstreams.page.enabledProbing'));
      } else {
        appToast.toolMutationSuccess(
          nextEnabled ? t('upstreams.page.enabledToast') : t('upstreams.page.disabledToast'),
        );
      }
      await refreshAfterMutation(targetScope, targetName);
      if (autoProbing) {
        scheduleAutoProbeSync(targetScope, targetName);
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error(t('upstreams.page.toggleFailed'), getErrorMessage(err));
      }
    } finally {
      togglingEnabledRef.current = false;
      if (mountedRef.current) {
        setTogglingEnabled(false);
      }
    }
  };

  // Save client visibility rules for the selected service
  const handleSaveVisibility = async (nextAgents: { only: string[] }) => {
    if (!selectedDetail || savingVisibilityRef.current) return;
    const snapshotDetail = selectedDetail;
    const targetScope = snapshotDetail.scope;
    const targetName = snapshotDetail.name;
    const key = `${targetScope}/${targetName}`;
    savingVisibilityRef.current = true;
    try {
      await flushPendingToolSave();
      if (!mountedRef.current || selectedKeyRef.current !== key) return;
      await commitUpstreamDefUpdate(snapshotDetail, (base) => ({ ...base, agents: nextAgents }));
      if (!mountedRef.current) return;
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
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error(t('upstreams.visibility.updateFailedToast'), getErrorMessage(err));
      }
      throw err;
    } finally {
      savingVisibilityRef.current = false;
    }
  };

  // Persist service icon change from detail header
  const handleSaveIcon = async (nextIcon: string | undefined) => {
    if (!selectedDetail || savingIconRef.current || savingIcon) return;
    const snapshotDetail = selectedDetail;
    const targetScope = snapshotDetail.scope;
    const targetName = snapshotDetail.name;
    const key = `${targetScope}/${targetName}`;
    savingIconRef.current = true;
    setSavingIcon(true);
    try {
      await flushPendingToolSave();
      if (!mountedRef.current || selectedKeyRef.current !== key) return;
      const { nextRevision, nextDefinition } = await commitUpstreamDefUpdate(
        snapshotDetail,
        (base) => {
          const def: UpstreamDef = { ...base, icon: nextIcon };
          if (!nextIcon) delete def.icon;
          return def;
        },
      );
      if (!mountedRef.current) return;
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
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error(t('upstreams.page.iconUpdateFailed'), getErrorMessage(err));
      }
    } finally {
      savingIconRef.current = false;
      if (mountedRef.current) {
        setSavingIcon(false);
      }
    }
  };

  const scheduleToolSave = useCallback(
    (nextMap: Record<string, boolean>, immediate: boolean) => {
      if (!selectedDetail) return;
      const allToolNames = (selectedDetail.tools || []).map((t) => t.originalName);
      if (allToolNames.length === 0) return;

      const key = `${selectedDetail.scope}/${selectedDetail.name}`;
      const latestMeta = latestMetaByKeyRef.current.get(key);
      const serverCheckedMap =
        pendingToolSaveRef.current?.key === key
          ? pendingToolSaveRef.current.serverCheckedMap
          : (latestMeta?.serverCheckedMap ?? buildCheckedMapFromDetail(selectedDetail));

      clearTimeout(toolDebounceTimerRef.current);
      toolDebounceTimerRef.current = undefined;

      // Skip saving when state matches persisted config and no request is in flight
      if (
        inFlightToolKeyRef.current !== key &&
        areToolMapsEqual(allToolNames, serverCheckedMap, nextMap)
      ) {
        pendingToolSaveRef.current = null;
        setHasPendingToolSave(false);
        setToolSyncState('idle');
        return;
      }

      const toolMetricsByName: Record<
        string,
        { estimatedTokens: number; projectDisabled: boolean }
      > = {};
      for (const t of selectedDetail.tools || []) {
        toolMetricsByName[t.originalName] = {
          estimatedTokens: t.estimatedTokens ?? 0,
          projectDisabled: Boolean(t.projectDisabled),
        };
      }

      pendingToolSaveRef.current = {
        key,
        scope: selectedDetail.scope,
        name: selectedDetail.name,
        revision: latestMeta?.revision ?? selectedDetail.revision,
        baseDefinition: latestMeta?.definition ?? selectedDetail.definition,
        allToolNames,
        toolMetricsByName,
        serverCheckedMap,
        targetCheckedMap: nextMap,
      };
      setHasPendingToolSave(true);

      if (immediate) {
        void flushPendingToolSave();
        return;
      }

      toolDebounceTimerRef.current = setTimeout(() => {
        toolDebounceTimerRef.current = undefined;
        void flushPendingToolSave();
      }, TOOL_SAVE_DEBOUNCE_MS);
    },
    [selectedDetail, flushPendingToolSave],
  );

  const handleToggleSingleTool = useCallback(
    (toolName: string, nextChecked: boolean) => {
      setCheckedTools((prev) => {
        const nextMap = { ...prev, [toolName]: nextChecked };
        scheduleToolSave(nextMap, false);
        return nextMap;
      });
    },
    [scheduleToolSave],
  );

  const handleBulkToggleTools = (enableAll: boolean) => {
    if (!selectedDetail || selectedDetail.tools.length === 0) return;
    const allToolNames = selectedDetail.tools.map((t) => t.originalName);
    const nextMap: Record<string, boolean> = {};
    for (const name of allToolNames) {
      nextMap[name] = enableAll;
    }
    const key = `${selectedDetail.scope}/${selectedDetail.name}`;
    const hasPendingForCurrent =
      pendingToolSaveRef.current?.key === key || inFlightToolKeyRef.current === key;
    if (areToolMapsEqual(allToolNames, checkedTools, nextMap) && !hasPendingForCurrent) {
      return;
    }
    setCheckedTools(nextMap);
    scheduleToolSave(nextMap, true);
  };

  const handleDisableSpecificTools = (toolNames: string[]) => {
    if (!selectedDetail || toolNames.length === 0) return;
    const disableSet = new Set(toolNames);
    const nextMap: Record<string, boolean> = { ...checkedTools };
    for (const t of selectedDetail.tools) {
      if (disableSet.has(t.originalName)) {
        nextMap[t.originalName] = false;
      }
    }
    setCheckedTools(nextMap);
    scheduleToolSave(nextMap, true);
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
      if (mountedRef.current) {
        setStoppingInstanceKeys((prev) => {
          if (!prev[key]) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    }
  };

  const handleLifecycleAction = async (action: 'start' | 'sleep' | 'restart') => {
    if (!selectedDetail) return;
    const targetScope = selectedDetail.scope;
    const targetName = selectedDetail.name;
    const targetDisplayName = selectedDetail.definition.title || targetName;
    const serviceBusyKey = `${targetScope}::${targetName}`;
    if (lifecycleBusyKeysRef.current.has(serviceBusyKey)) return;

    lifecycleBusyKeysRef.current.add(serviceBusyKey);
    setLifecycleBusyMap((prev) => ({ ...prev, [serviceBusyKey]: action }));
    try {
      await flushPendingToolSave();
      if (!mountedRef.current) return;
      if (action === 'start') {
        await startUpstream(targetScope, targetName);
        appToast.success(t('upstreams.page.startedService', { name: targetDisplayName }));
      } else if (action === 'sleep') {
        await sleepUpstream(targetScope, targetName);
        appToast.success(t('upstreams.page.sleptService', { name: targetDisplayName }));
      } else {
        await restartUpstream(targetScope, targetName);
        appToast.success(t('upstreams.page.restartedService', { name: targetDisplayName }));
      }
      if (!mountedRef.current) return;
      await refreshAfterMutation(targetScope, targetName);
    } catch (err: unknown) {
      if (mountedRef.current) {
        const failTitle =
          action === 'start'
            ? t('upstreams.page.startFailed')
            : action === 'sleep'
              ? t('upstreams.page.sleepFailed')
              : t('upstreams.page.restartFailed');
        appToast.error(failTitle, getErrorMessage(err));
      }
    } finally {
      lifecycleBusyKeysRef.current.delete(serviceBusyKey);
      if (mountedRef.current) {
        setLifecycleBusyMap((prev) => {
          if (!(serviceBusyKey in prev)) return prev;
          const next = { ...prev };
          delete next[serviceBusyKey];
          return next;
        });
      }
    }
  };

  const handleCleanOrphanedOverrides = async () => {
    if (!selectedDetail || cleaningOrphaned) return;
    const targetScope = selectedDetail.scope;
    const targetName = selectedDetail.name;
    const key = `${targetScope}/${targetName}`;
    setCleaningOrphaned(true);
    try {
      const res = await cleanOrphanedOverrides(targetScope, targetName, serviceOverrides?.revision);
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
      } else if (selectedKeyRef.current === key) {
        await loadDetail(targetScope, targetName);
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error(t('upstreams.page.cleanOrphanedFailed'), getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current) {
        setCleaningOrphaned(false);
      }
    }
  };

  const toggleToolExpanded = useCallback((toolName: string) => {
    setExpandedTools((prev) => ({ ...prev, [toolName]: !prev[toolName] }));
  }, []);

  const totalToolsCount = selectedDetail?.tools.length ?? 0;
  const enabledToolsCount = useMemo(() => {
    if (!selectedDetail?.tools.length) return 0;
    return selectedDetail.tools.filter((t) => Boolean(checkedTools[t.originalName])).length;
  }, [selectedDetail?.tools, checkedTools]);

  // Sum estimated tokens of currently exposed tools live (deducting projectDisabled tools for project services)
  const liveServiceTokens = useMemo(() => {
    if (!selectedDetail) return 0;
    if (!selectedDetail.tools.length) {
      return selectedDetail.estimatedTokens ?? 0;
    }
    return selectedDetail.tools.reduce((sum, t) => {
      if (!checkedTools[t.originalName] || t.projectDisabled) return sum;
      return sum + (t.estimatedTokens ?? 0);
    }, 0);
  }, [selectedDetail, checkedTools]);

  const currentLifecycleBusy = selectedDetail
    ? (lifecycleBusyMap[`${selectedDetail.scope}::${selectedDetail.name}`] ?? null)
    : null;

  const managedUpstreamCount = useMemo(
    () => items.filter((u) => Boolean(u.managed || u.definition.managed?.enabled)).length,
    [items],
  );

  const maskedEndpoint = selectedDetail
    ? formatUpstreamEndpoint(selectedDetail.redactedDefinition)
    : '';
  const plainEndpoint = selectedDetail ? formatUpstreamEndpoint(selectedDetail.definition) : '';
  const isProjectScopeActive =
    scopeFilter === 'project' || (scopeFilter !== 'all' && scopeFilter !== 'global');
  const projectUpstreamCount = useMemo(
    () => items.filter((u) => u.scope !== 'global').length,
    [items],
  );
  const globalUpstreamCount = items.length - projectUpstreamCount;

  const projectScopes = useMemo(() => scopes.filter((sc) => sc !== 'global'), [scopes]);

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
            <Button
              size="sm"
              onClick={() => {
                setEditingDetail(null);
                setSheetOpen(true);
              }}
            >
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
            projectScopes={projectScopes}
            projectMetaMap={projectMetaMap}
            scopeFilter={scopeFilter}
            isProjectScopeActive={isProjectScopeActive}
            managedFilter={managedFilter}
            managedUpstreamCount={managedUpstreamCount}
            globalUpstreamCount={globalUpstreamCount}
            projectUpstreamCount={projectUpstreamCount}
            query={query}
            offlineScopeSummary={offlineScopeSummary}
            recheckingOffline={recheckingOffline}
            healthSummary={healthSummary}
            onScopeFilterChange={setScopeFilter}
            onManagedFilterChange={setManagedFilter}
            onQueryChange={setQuery}
            onAddService={() => {
              setEditingDetail(null);
              setSheetOpen(true);
            }}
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
                  <div className="min-w-0 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <UpstreamIconButton
                          icon={selectedDetail.definition.icon}
                          size="lg"
                          disabled={savingIcon}
                          ariaLabel={t('upstreams.page.changeIconAria', {
                            name: selectedDetail.name,
                          })}
                          onClick={() => setIconPickerOpen(true)}
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h2 className="truncate text-[0.9375rem] font-semibold text-foreground">
                              {selectedDetail.definition.title || selectedDetail.name}
                            </h2>
                            <UpstreamStatusBadge
                              status={selectedDetail.status}
                              transport={selectedDetail.definition.transport}
                              managed={Boolean(selectedDetail.definition.managed?.enabled)}
                              failure={selectedDetail.failure}
                              side="bottom"
                            />
                          </div>
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            <span className="inline-flex h-6 items-center rounded-[6px] border border-border bg-card px-2 font-mono text-[0.6875rem] font-medium text-ink-2">
                              {selectedDetail.definition.transport.toUpperCase()}
                            </span>
                            {selectedDetail.scope === 'global' ? (
                              <span className="inline-flex h-6 items-center rounded-[6px] border border-border bg-card px-2 text-[0.6875rem] font-medium text-ink-2">
                                {t('common.global')}
                              </span>
                            ) : (
                              (() => {
                                const tagStyle = resolveProjectTagStyle(
                                  projectMetaMap.get(selectedDetail.scope)?.color,
                                  isDark,
                                );
                                const projLabel =
                                  projectMetaMap.get(selectedDetail.scope)?.name ||
                                  selectedDetail.scope;
                                return (
                                  <span
                                    className="inline-flex h-6 items-center gap-1.5 rounded-[6px] border px-2 text-[0.6875rem] font-medium"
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
                                    <span>{projLabel}</span>
                                  </span>
                                );
                              })()
                            )}
                            <UpstreamVisibilityPopover
                              upstreamKey={`${selectedDetail.scope}/${selectedDetail.name}`}
                              agents={selectedDetail.definition.agents}
                              isDark={isDark}
                              onSave={handleSaveVisibility}
                            />
                            <span className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-border bg-card px-2 font-mono text-[0.6875rem] font-medium tabular-nums text-ink-2">
                              <span
                                className={cn(
                                  selectedDetail.definition.enabled !== false &&
                                    liveServiceTokens >= SERVICE_TOKEN_WARN_THRESHOLD &&
                                    'text-amber-700 dark:text-amber-300',
                                )}
                              >
                                {formatTokensK(liveServiceTokens)}
                              </span>
                              <InfoTooltip
                                ariaLabel={t('upstreams.page.contextTooltipAria')}
                                side="bottom"
                                content={formatTokensTooltip(
                                  liveServiceTokens,
                                  t('upstreams.page.contextTooltipPrefix'),
                                )}
                              />
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <StatefulButton
                          variant="outline"
                          size="sm"
                          state={testBtnState}
                          loadingText={t('upstreams.page.testingBtn')}
                          successText={t('upstreams.page.connectedBtn')}
                          errorText={t('upstreams.page.failedBtn')}
                          icon={<Lightning weight="regular" className="size-3.5" />}
                          onClick={() => void handleTest(selectedDetail.scope, selectedDetail.name)}
                        >
                          {t('upstreams.tools.testConnection')}
                        </StatefulButton>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={async () => {
                            const snapshotDetail = selectedDetail;
                            const key = `${snapshotDetail.scope}/${snapshotDetail.name}`;
                            await flushPendingToolSave();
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
                        >
                          <PencilSimple className="size-3.5" />
                          {t('upstreams.page.editConfig')}
                        </Button>
                        <DesktopSwitch
                          checked={selectedDetail.definition.enabled !== false}
                          disabled={togglingEnabled}
                          onCheckedChange={(checked) => {
                            const isCurrentlyRunning =
                              selectedDetail.instances.length > 0 ||
                              selectedDetail.status === 'running' ||
                              selectedDetail.status === 'starting';
                            if (!checked && isCurrentlyRunning) {
                              setConfirmDisableRunning(true);
                              return;
                            }
                            void handleToggleEnabled(checked);
                          }}
                          ariaLabel={t('upstreams.page.toggleEnabledAria')}
                        />
                      </div>
                    </div>

                    {selectedDetail.definition.description?.trim() && (
                      <p className="text-[0.75rem] leading-relaxed text-ink-2 break-words [overflow-wrap:anywhere]">
                        {selectedDetail.definition.description.trim()}
                      </p>
                    )}
                  </div>

                  {(() => {
                    const currentKey = `${selectedDetail.scope}/${selectedDetail.name}`;
                    const activeOutcome =
                      testOutcome?.key === currentKey ? testOutcome.result : null;

                    if (activeOutcome?.ok) {
                      return (
                        <div className="min-w-0 max-w-full overflow-hidden rounded-[9px] border border-emerald-500/25 bg-emerald-500/8 px-3 py-2 text-[0.75rem] text-emerald-800 dark:text-emerald-200">
                          <div className="flex min-w-0 items-start gap-2">
                            <CheckCircle
                              weight="fill"
                              className="mt-0.5 size-4 shrink-0 text-emerald-500"
                            />
                            <div className="min-w-0 flex-1 font-medium break-words [overflow-wrap:anywhere]">
                              {t('upstreams.page.bannerConnected')}
                              <span
                                title={formatDurationExactMs(activeOutcome.durationMs)}
                                className="tabular-nums"
                              >
                                {formatDuration(activeOutcome.durationMs)}
                              </span>
                              {plural(
                                activeOutcome.tools.length,
                                {
                                  one: t('upstreams.page.bannerToolsOne'),
                                  other: t('upstreams.page.bannerToolsOther'),
                                },
                                { count: activeOutcome.tools.length },
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    }

                    const rawError =
                      activeOutcome && !activeOutcome.ok
                        ? activeOutcome.error || selectedDetail.failure?.message
                        : selectedDetail.failure?.message;
                    if (!rawError && !(activeOutcome && !activeOutcome.ok)) {
                      return null;
                    }

                    const failInfo = formatConnectionError(rawError);
                    const metaParts: string[] = [];
                    if (selectedDetail.failure?.ts) {
                      metaParts.push(formatTime(selectedDetail.failure.ts));
                    }
                    if (activeOutcome && !activeOutcome.ok) {
                      metaParts.push(formatDuration(activeOutcome.durationMs));
                    }

                    return (
                      <div className="min-w-0 max-w-full overflow-hidden rounded-[9px] border border-red-500/25 bg-red-500/8 px-3 py-2 text-[0.75rem] text-red-700 dark:text-red-300">
                        <div className="flex min-w-0 items-start gap-2">
                          <WarningCircle weight="fill" className="mt-0.5 size-4 shrink-0" />
                          <div className="min-w-0 flex-1">
                            <div
                              title={
                                activeOutcome && !activeOutcome.ok
                                  ? formatDurationExactMs(activeOutcome.durationMs)
                                  : undefined
                              }
                              className="font-medium tabular-nums break-words [overflow-wrap:anywhere]"
                            >
                              {failInfo.summary}
                              {metaParts.length > 0 ? ` · ${metaParts.join(' · ')}` : ''}
                            </div>
                            {failInfo.detail && (
                              <div className="mt-1 max-h-24 overflow-y-auto overflow-x-hidden pb-2 font-mono text-[0.6875rem] leading-relaxed break-all [overflow-wrap:anywhere] whitespace-pre-wrap opacity-90">
                                {failInfo.detail}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })()}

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
                        tools={selectedDetail.tools}
                        catalogFetchedAt={selectedDetail.catalogFetchedAt}
                        checkedTools={checkedTools}
                        expandedTools={expandedTools}
                        toolSearch={toolSearch}
                        toolSyncState={toolSyncState}
                        hasPendingToolSave={hasPendingToolSave}
                        serviceOverrides={serviceOverrides}
                        testingToolName={playgroundTool?.originalName ?? null}
                        serviceDisabled={selectedDetail.definition.enabled === false}
                        onToolSearchChange={setToolSearch}
                        onToggleExpand={toggleToolExpanded}
                        onOpenOverride={setOverrideTool}
                        onOpenPlayground={setPlaygroundTool}
                        onToggleTool={handleToggleSingleTool}
                        onBulkToggleTools={handleBulkToggleTools}
                        onDisableTools={handleDisableSpecificTools}
                        onRequestCleanOrphaned={() => setConfirmCleanOrphanedOpen(true)}
                        onTestConnection={() =>
                          void handleTest(selectedDetail.scope, selectedDetail.name)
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
                        isRunning={
                          selectedDetail.status === 'running' ||
                          selectedDetail.status === 'starting' ||
                          selectedDetail.instances.length > 0
                        }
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

            {/* Bottom-right non-blocking single-tool playground card */}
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
                  playgroundTool ? Boolean(checkedTools[playgroundTool.originalName]) : true
                }
                onAfterRun={() => {
                  if (onChanged) {
                    onChanged();
                  } else {
                    void loadList(true);
                    if (
                      selectedKeyRef.current === `${selectedDetail.scope}/${selectedDetail.name}`
                    ) {
                      void loadDetail(selectedDetail.scope, selectedDetail.name);
                    }
                  }
                }}
              />
            )}
          </div>
        </div>
      )}

      {/* Right drawer: create or edit service config */}
      <UpstreamSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        detail={editingDetail}
        defaultScope={
          scopeFilter === 'all' || scopeFilter === 'global'
            ? 'global'
            : scopeFilter === 'project'
              ? projects[0] || 'global'
              : scopeFilter
        }
        projects={projects}
        onSaved={(saved: UpstreamSavedContext | undefined) => {
          const targetScope = saved?.scope ?? editingDetail?.scope;
          const targetName = saved?.name ?? editingDetail?.name;
          if (targetScope && targetName) {
            if (
              (scopeFilter === 'global' && targetScope !== 'global') ||
              (scopeFilter === 'project' && targetScope === 'global') ||
              (scopeFilter !== 'all' &&
                scopeFilter !== 'global' &&
                scopeFilter !== 'project' &&
                scopeFilter !== targetScope)
            ) {
              setScopeFilter('all');
            }
            const nextKey = `${targetScope}/${targetName}`;
            setSelectedKey(nextKey);
            selectedKeyRef.current = nextKey;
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
                targetScope && targetName
                  ? list.find((u) => u.scope === targetScope && u.name === targetName)
                  : list[0];
              if (matched) {
                const nextKey = `${matched.scope}/${matched.name}`;
                setSelectedKey(nextKey);
                selectedKeyRef.current = nextKey;
                void loadDetail(matched.scope, matched.name);
              } else {
                setSelectedKey(null);
                selectedKeyRef.current = null;
                setSelectedDetail(null);
              }
            });
          }
        }}
      />

      {/* Inline service icon picker dialog on detail page */}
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

      {/* Centered single-tool customization dialog */}
      {selectedDetail && (
        <ToolOverrideDialog
          open={overrideTool !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setOverrideTool(null);
          }}
          scope={selectedDetail.scope}
          upstreamName={selectedDetail.name}
          tool={overrideTool}
          onSaved={() => {
            if (onChanged) {
              onChanged();
            } else {
              void loadList(true);
              if (selectedKeyRef.current === `${selectedDetail.scope}/${selectedDetail.name}`) {
                void loadDetail(selectedDetail.scope, selectedDetail.name);
              }
            }
          }}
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
