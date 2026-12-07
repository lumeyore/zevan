import {
  ArrowsClockwise,
  CaretDown,
  CheckCircle,
  Copy,
  Lightning,
  MagnifyingGlass,
  PencilSimple,
  Plus,
  WarningCircle,
} from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/motion/context-menu';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { ServiceLogsPanel } from '@/components/service-logs-panel';
import { ToolOverrideDialog } from '@/components/tool-override-dialog';
import { ToolPlaygroundCard } from '@/components/tool-playground-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { getPopoverMotionProps } from '@/components/ui/overlays';
import {
  IconPickerDialog,
  resolveUpstreamIconMeta,
  UpstreamIcon,
  UpstreamIconButton,
} from '@/components/upstream-icon';
import {
  UpstreamEndpointRuntimeBar,
  UpstreamInstancesList,
} from '@/components/upstream-runtime-panel';
import { type UpstreamSavedContext, UpstreamSheet } from '@/components/upstream-sheet';
import { UpstreamStatusBadge, UpstreamVisibilityBadge } from '@/components/upstream-status-badge';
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
import { readPageCache, writePageCache } from '@/lib/page-cache';
import { resolveProjectColorHex, resolveProjectTagStyle } from '@/lib/palette';
import { useTheme } from '@/lib/theme';
import { appToast, copyWithToast, notifyRecheckOfflineResult, useCopyFeedback } from '@/lib/toast';
import {
  groupUpstreamsByScope,
  type UpstreamScopeGroup,
  type UpstreamScopeGroupMeta,
} from '@/lib/upstream-groups';
import {
  aggregateRecheckOfflineResults,
  getUpstreamStatusMeta,
  resolveRuntimeStatusLabel,
  resolveUpstreamHealth,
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
 * 匹配工具名 `*` 通配规则，对齐 `naming::wildcard_match`
 */
function wildcardMatch(pattern: string, text: string): boolean {
  if (pattern === '*') return true;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(text);
}

/**
 * 根据工具启用映射生成后端 `tools.allow` 与 `tools.deny` 过滤规则
 * - 全启用输出空 `allow` 与 `deny`，保持默认全放行
 * - 全停用置 `deny` 为 `['*']`，不回退全暴露
 * - 部分启用写 `allow` 并移除命中启用项的 `deny` 规则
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
  const reduce = useReducedMotion();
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
  const [managedMenuOpen, setManagedMenuOpen] = useState(false);
  const [query, setQuery] = useState('');

  const [selectedKey, setSelectedKey] = useState<string | null>(() => initialKey);
  const [selectedDetail, setSelectedDetail] = useState<UpstreamDetail | null>(
    () => initialDetailEntry?.detail ?? null,
  );
  const [detailTab, setDetailTab] = useState<'tools' | 'instances' | 'logs'>('tools');
  const managedMenuRef = useRef<HTMLDivElement | null>(null);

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

  // 工具开关自动保存控制：绑定快照并串行落盘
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

  // 点击外部或按 Escape 关闭左侧托管来源筛选菜单
  useEffect(() => {
    if (!managedMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (managedMenuRef.current && !managedMenuRef.current.contains(e.target as Node)) {
        setManagedMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setManagedMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [managedMenuOpen]);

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
    await copyEndpoint(endpoint, revealed ? '已复制明文端点' : '已复制脱敏端点');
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
        appToast.error('加载服务列表失败', getErrorMessage(err));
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
      // 上游仍有未落盘开关变更时保留最新乐观状态
      const hasLocalEdits =
        pendingToolSaveRef.current?.key === key || inFlightToolKeyRef.current === key;
      if (!hasLocalEdits) {
        setCheckedTools(serverMap);
      }
    } catch (err: unknown) {
      if (mountedRef.current && seq === detailSeqRef.current && selectedKeyRef.current === key) {
        appToast.error('加载服务详情失败', getErrorMessage(err));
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
   * 立即刷出尚未落盘的工具启用状态修改
   * - 用快照绑定的 `scope`、`name` 与 `revision` 写回原上游
   * - 串行 Promise 链提交并在排队期合并同上游修改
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
      // 合并排队期间同一上游新增的待保存修改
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
                appToast.toolMutationSuccess('工具启用状态已保存');
              }
              clearTimeout(toolSavedBannerTimerRef.current);
              toolSavedBannerTimerRef.current = setTimeout(() => {
                if (mountedRef.current) setToolSyncState('idle');
              }, 1600);
            }
          }
          // 刷新总览与侧栏统计，跳过本页冗余重载
          skipAutoReloadRef.current += 1;
          onChangedRef.current?.();
        }
      } catch (err: unknown) {
        appToast.error('保存工具启用状态失败', getErrorMessage(err));
        if (mountedRef.current && selectedKeyRef.current === job.key) {
          // 无更新待发修改时回滚本地开关并同步服务端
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

  // 组件卸载前刷出未落盘的工具启用状态变更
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
    () => groupUpstreamsByScope(filtered, scopeFilter, projectMetaMap, projects),
    [filtered, scopeFilter, projectMetaMap, projects],
  );

  const activeSummary = useMemo(() => {
    if (!filtered.length) return null;
    return filtered.find((u) => `${u.scope}/${u.name}` === selectedKey) || filtered[0];
  }, [filtered, selectedKey]);

  const activeSummaryScope = activeSummary?.scope;
  const activeSummaryName = activeSummary?.name;

  // 作用域筛选切换导致当前选中项不在筛选结果时自动对齐首项详情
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
      if (mountedRef.current) appToast.error('重检离线服务失败', getErrorMessage(err));
    } finally {
      recheckingOfflineRef.current = false;
      if (mountedRef.current) setRecheckingOffline(false);
    }
  };

  const handleSelectItem = (u: UpstreamSummary) => {
    const k = `${u.scope}/${u.name}`;
    if (k !== selectedKey) {
      // 切换上游前刷出原上游未落盘的工具启用状态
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
        appToast.error('加载服务配置失败', getErrorMessage(err));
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
          `${name} 握手通过 (${formatDuration(res.durationMs)})`,
          `已缓存 ${res.tools.length} 项工具`,
        );
      } else {
        if (stillSelected) setTestBtnState('error');
        appToast.error(`${name} 连接失败`, formatConnectionError(res.error).summary);
      }
      await refreshAfterMutation(scope, name);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      if (selectedKeyRef.current === targetKey && seq === testSeqRef.current) {
        setTestBtnState('error');
      }
      appToast.error('测试连接异常', getErrorMessage(err));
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
        appToast.toolMutationSuccess('已启用该服务，正在后台探测工具目录…');
      } else {
        appToast.toolMutationSuccess(nextEnabled ? '已启用该服务' : '已停用该服务');
      }
      await refreshAfterMutation(targetScope, targetName);
      if (autoProbing) {
        scheduleAutoProbeSync(targetScope, targetName);
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('切换启停失败', getErrorMessage(err));
      }
    } finally {
      togglingEnabledRef.current = false;
      if (mountedRef.current) {
        setTogglingEnabled(false);
      }
    }
  };

  // 保存服务客户端可见性规则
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
          ? `仅 ${nextAgents.only.length} 端可见`
          : '已恢复对全部客户端可见';
      appToast.toolMutationSuccess('已更新客户端可见性', summary);
      await refreshAfterMutation(targetScope, targetName);
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('更新客户端可见性失败', getErrorMessage(err));
      }
      throw err;
    } finally {
      savingVisibilityRef.current = false;
    }
  };

  // 持久化更新详情头部服务图标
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
          ? `已将 ${targetName} 图标更新为「${meta.name}」`
          : `已将 ${targetName} 恢复为默认图标`,
      );
      skipAutoReloadRef.current += 1;
      onChanged?.();
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('更新服务图标失败', getErrorMessage(err));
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

      // 状态与落盘一致且无在途请求时跳过保存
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
      appToast.success(`已停止实例 ${key}`);
      await refreshAfterMutation(selectedDetail?.scope, selectedDetail?.name);
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('停止实例失败', getErrorMessage(err));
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
        appToast.success(`已启动 ${targetDisplayName}`);
      } else if (action === 'sleep') {
        await sleepUpstream(targetScope, targetName);
        appToast.success(`已休眠 ${targetDisplayName}`);
      } else {
        await restartUpstream(targetScope, targetName);
        appToast.success(`已重启 ${targetDisplayName}`);
      }
      if (!mountedRef.current) return;
      await refreshAfterMutation(targetScope, targetName);
    } catch (err: unknown) {
      if (mountedRef.current) {
        const label = action === 'start' ? '启动' : action === 'sleep' ? '休眠' : '重启';
        appToast.error(`${label}服务失败`, getErrorMessage(err));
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
      appToast.success(`已清理 ${res.removed} 条失效自定义配置`);
      if (onChanged) {
        onChanged();
      } else if (selectedKeyRef.current === key) {
        await loadDetail(targetScope, targetName);
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('清理失效自定义失败', getErrorMessage(err));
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

  // 实时累加当前有效暴露工具的 Token 估算值（项目服务扣除 projectDisabled 工具）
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
      {/* 满铺一体化左右主从分栏，仅以 1px 竖线分隔 */}
      {!listLoaded ? (
        <div
          aria-busy="true"
          className="flex flex-1 items-center justify-center text-[0.75rem] text-ink-3"
        >
          加载服务列表…
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <div className="w-full max-w-[26rem] rounded-[12px] border border-border bg-card-subtle px-7 py-9 text-center">
            <h3 className="text-[0.9375rem] font-semibold text-foreground">暂无 MCP 服务</h3>
            <p className="mt-1.5 mb-5 text-pretty text-[0.78125rem] text-ink-2">
              支持 STDIO、HTTP 与 SSE 服务。
            </p>
            <Button
              size="sm"
              onClick={() => {
                setEditingDetail(null);
                setSheetOpen(true);
              }}
            >
              <Plus weight="bold" className="size-3.5" />
              添加 MCP 服务
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* 左侧满铺服务列表栏：顶部筛选 + 中间独立滚动 + 底部状态汇总 */}
          <aside className="flex w-full shrink-0 flex-col border-b border-border bg-card-subtle/35 md:w-[17rem] md:border-r md:border-b-0">
            <div className="shrink-0 space-y-2 border-b border-border px-3 py-2.5 select-none">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5 text-[0.78125rem]">
                  <span className="font-semibold text-foreground">托管服务</span>
                  <span className="inline-flex items-center rounded-[6px] border border-border bg-card px-1.5 py-[1px] text-[0.6875rem] font-medium tabular-nums text-ink-2">
                    {filtered.length}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {/* REQ-012 极简托管来源筛选入口，零额外纵向占位 */}
                  <div ref={managedMenuRef} className="relative">
                    <button
                      type="button"
                      aria-expanded={managedMenuOpen}
                      aria-haspopup="menu"
                      onClick={() => setManagedMenuOpen((v) => !v)}
                      className={cn(
                        'inline-flex h-6.5 items-center gap-1 rounded-[7px] border px-2 text-[0.6875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer select-none',
                        managedFilter !== 'all'
                          ? 'border-border-strong bg-card text-foreground'
                          : 'border-border bg-card/80 text-ink-2 hover:border-border-strong hover:text-foreground',
                      )}
                    >
                      <span>
                        {managedFilter === 'managed'
                          ? '已托管'
                          : managedFilter === 'unmanaged'
                            ? '未托管'
                            : '全部来源'}
                      </span>
                      <CaretDown
                        weight="bold"
                        className={cn(
                          'size-2.5 text-ink-3 transition-transform',
                          managedMenuOpen && 'rotate-180',
                        )}
                      />
                    </button>
                    <AnimatePresence>
                      {managedMenuOpen && (
                        <motion.div
                          key="managed-filter-menu"
                          role="menu"
                          aria-label="托管来源筛选"
                          {...getPopoverMotionProps(reduce)}
                          className="absolute right-0 top-[calc(100%+4px)] z-40 w-[132px] origin-top-right rounded-[10px] border border-border-strong bg-popover p-1 text-popover-foreground shadow-[0_10px_28px_-8px_rgba(15,23,42,0.2)] dark:shadow-[0_12px_32px_-8px_rgba(0,0,0,0.65)]"
                        >
                          {(
                            [
                              { value: 'all', label: '全部来源', count: items.length },
                              { value: 'managed', label: '已托管', count: managedUpstreamCount },
                              {
                                value: 'unmanaged',
                                label: '未托管',
                                count: items.length - managedUpstreamCount,
                              },
                            ] as const
                          ).map((opt) => {
                            const active = managedFilter === opt.value;
                            return (
                              <button
                                key={opt.value}
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setManagedFilter(opt.value);
                                  setManagedMenuOpen(false);
                                }}
                                className={cn(
                                  'flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-[0.71875rem] transition-colors focus-visible:outline-none focus-visible:bg-surface-hover cursor-pointer',
                                  active
                                    ? 'bg-card-subtle font-semibold text-foreground'
                                    : 'text-ink-2 hover:bg-surface-hover hover:text-foreground',
                                )}
                              >
                                <span>{opt.label}</span>
                                <span className="tabular-nums text-ink-3">{opt.count}</span>
                              </button>
                            );
                          })}
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                  <Button
                    size="xs"
                    onClick={() => {
                      setEditingDetail(null);
                      setSheetOpen(true);
                    }}
                    className="h-6.5 shrink-0 rounded-[7px] px-2 text-[0.71875rem]"
                  >
                    <Plus weight="bold" className="size-3" />
                    添加
                  </Button>
                </div>
              </div>

              <div className="relative">
                <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索服务名称或命令..."
                  className="h-7.5 w-full rounded-[7px] bg-card pl-8 text-[0.75rem]"
                />
              </div>

              <div
                role="tablist"
                aria-label="左侧服务作用域筛选"
                className="grid grid-cols-3 gap-0.5 rounded-[8px] border border-border bg-card p-0.5 text-[0.71875rem]"
              >
                {(
                  [
                    ['all', '全部', items.length, scopeFilter === 'all'],
                    ['global', '全局', globalUpstreamCount, scopeFilter === 'global'],
                    ['project', '项目', projectUpstreamCount, isProjectScopeActive],
                  ] as const
                ).map(([value, label, count, active]) => (
                  <button
                    key={value}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setScopeFilter(value)}
                    className={cn(
                      'rounded-[6px] py-1 text-center transition-colors cursor-pointer tabular-nums',
                      active
                        ? 'bg-card-subtle font-semibold text-foreground shadow-[var(--nav-shadow)]'
                        : 'font-medium text-ink-2 hover:text-foreground',
                    )}
                  >
                    {label} ({count})
                  </button>
                ))}
              </div>

              {isProjectScopeActive && projectScopes.length > 1 && (
                <div className="flex flex-wrap items-center gap-1 pt-0.5">
                  <button
                    type="button"
                    onClick={() => setScopeFilter('project')}
                    className={cn(
                      'rounded-[6px] border px-1.5 py-0.5 text-[0.6875rem] transition-colors cursor-pointer',
                      scopeFilter === 'project'
                        ? 'border-border-strong bg-card font-semibold text-foreground'
                        : 'border-transparent text-ink-2 hover:bg-card/70 hover:text-foreground',
                    )}
                  >
                    全部项目
                  </button>
                  {projectScopes.map((sc) => (
                    <button
                      key={sc}
                      type="button"
                      onClick={() => setScopeFilter(sc)}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-[6px] border px-1.5 py-0.5 text-[0.6875rem] transition-colors cursor-pointer',
                        scopeFilter === sc
                          ? 'border-border-strong bg-card font-semibold text-foreground'
                          : 'border-transparent text-ink-2 hover:bg-card/70 hover:text-foreground',
                      )}
                    >
                      <span
                        className="size-1.5 shrink-0 rounded-full"
                        style={{
                          backgroundColor: resolveProjectColorHex(projectMetaMap.get(sc)?.color),
                        }}
                      />
                      <span className="max-w-[7rem] truncate">
                        {projectMetaMap.get(sc)?.name || sc}
                      </span>
                    </button>
                  ))}
                </div>
              )}

              {/* 内嵌小圆角离线轻提醒条：与左侧离线状态点严格 1:1 对应 */}
              {(offlineScopeSummary.offlineCount > 0 || recheckingOffline) && (
                <div className="flex h-[30px] items-center justify-between gap-2 rounded-[7px] border border-orange-500/30 bg-orange-500/[0.08] pr-1.5 pl-2.5 text-[0.71875rem] dark:border-orange-400/25 dark:bg-orange-400/[0.10]">
                  <span className="inline-flex min-w-0 items-center gap-1.5 truncate font-medium tabular-nums text-[#ea580c] dark:text-orange-300">
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 rounded-full bg-[#ea580c]"
                    />
                    <span className="truncate">{offlineScopeSummary.offlineCount} 项离线</span>
                  </span>
                  {(offlineScopeSummary.recheckableRemoteCount > 0 || recheckingOffline) && (
                    <button
                      type="button"
                      disabled={recheckingOffline}
                      onClick={() => void handleRecheckOffline()}
                      className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[5px] border border-orange-500/35 bg-card px-2 text-[0.6875rem] font-medium text-[#ea580c] transition-colors hover:bg-surface-hover disabled:opacity-50 dark:border-orange-400/35 dark:text-orange-200 cursor-pointer"
                    >
                      <ArrowsClockwise
                        className={cn('size-3', recheckingOffline && 'animate-spin')}
                      />
                      <span>{recheckingOffline ? '重检中…' : '重检'}</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-1 flex-col gap-2 overflow-y-auto px-1.5 pt-2 pb-3.5">
              {filtered.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-8 text-center text-[0.75rem] text-ink-3">
                  <span>当前筛选条件下暂无服务</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      setScopeFilter('all');
                      setManagedFilter('all');
                      setQuery('');
                    }}
                    className="rounded-[6px]"
                  >
                    重置筛选
                  </Button>
                </div>
              ) : (
                groupedFiltered.map((group, groupIndex) => (
                  <div
                    key={group.key}
                    data-scope-group={group.scope}
                    className={cn(
                      'flex flex-col gap-0.5',
                      group.showHeader && groupIndex > 0 && 'border-t border-border/70 pt-2',
                    )}
                  >
                    {group.showHeader && (
                      <div className="flex items-center justify-between gap-2 px-2 pt-0.5 pb-1 select-none">
                        <span
                          className={cn(
                            'inline-flex min-w-0 items-center gap-1.5 text-[0.6875rem] font-semibold',
                            group.isProject ? 'text-ink-2' : 'text-ink-3',
                          )}
                        >
                          {group.isProject && (
                            <span
                              aria-hidden="true"
                              className="size-1.5 shrink-0 rounded-full"
                              style={{ backgroundColor: group.colorHex }}
                            />
                          )}
                          <span className="truncate">{group.label}</span>
                        </span>
                        <span className="shrink-0 text-[0.6875rem] tabular-nums text-ink-3">
                          {group.items.length}
                        </span>
                      </div>
                    )}

                    {group.items.map((u) => {
                      const key = `${u.scope}/${u.name}`;
                      const isSelected = Boolean(
                        activeSummary && `${activeSummary.scope}/${activeSummary.name}` === key,
                      );
                      const endpoint = formatUpstreamEndpoint({
                        transport: u.transport,
                        command: u.definition.command,
                        args: u.definition.args,
                        url: u.definition.url,
                      });
                      const health = resolveUpstreamHealth(u);
                      const statusMeta = getUpstreamStatusMeta(
                        u.enabled ? u.status : 'disabled',
                        u.transport,
                        u.managed,
                      );

                      return (
                        <ContextMenu key={key}>
                          <ContextMenuTrigger>
                            <button
                              type="button"
                              aria-current={isSelected ? 'true' : undefined}
                              onClick={() => handleSelectItem(u)}
                              className={cn(
                                'relative flex w-full items-center gap-2.5 rounded-[8px] px-2.5 py-2 text-left transition-colors cursor-pointer',
                                isSelected
                                  ? 'bg-[#ECEEF2] dark:bg-[#242730]'
                                  : 'hover:bg-surface-hover/70 dark:hover:bg-white/[0.045]',
                              )}
                            >
                              <span className="shrink-0">
                                <UpstreamIcon
                                  icon={u.icon ?? u.definition.icon}
                                  size="sm"
                                  className={
                                    isSelected
                                      ? 'border-border-strong bg-card text-foreground dark:bg-white/[0.08]'
                                      : undefined
                                  }
                                />
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5">
                                  <span className="truncate text-[0.78125rem] font-semibold text-foreground">
                                    {u.title || u.name}
                                  </span>
                                  {Boolean(u.managed || u.definition.managed?.enabled) && (
                                    <span className="shrink-0 rounded-[4px] border border-border bg-card-subtle px-1 py-0 text-[0.59375rem] font-medium text-ink-2">
                                      托管
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 flex items-center justify-between gap-1.5">
                                  {health === 'disabled' ? (
                                    <span className="truncate text-[0.6875rem] text-ink-3">
                                      已停用
                                    </span>
                                  ) : health === 'unprobed' ? (
                                    <span className="truncate text-[0.6875rem] text-ink-3">
                                      待连接
                                    </span>
                                  ) : (
                                    <span
                                      title={formatTokensTooltip(u.estimatedTokens ?? 0)}
                                      className="truncate text-[0.6875rem] tabular-nums text-ink-3"
                                    >
                                      {u.exposedTools} 工具 ·{' '}
                                      <span
                                        className={cn(
                                          u.enabled &&
                                            (u.estimatedTokens ?? 0) >=
                                              SERVICE_TOKEN_WARN_THRESHOLD &&
                                            'font-medium text-amber-700 dark:text-amber-300',
                                        )}
                                      >
                                        {formatTokensK(u.estimatedTokens ?? 0)}
                                      </span>
                                    </span>
                                  )}
                                  <UpstreamVisibilityBadge
                                    agents={u.agents ?? u.definition?.agents}
                                    compact
                                    selected={isSelected}
                                  />
                                </div>
                              </div>
                              <span
                                role="img"
                                title={statusMeta.label}
                                aria-label={statusMeta.label}
                                className={cn(
                                  'size-[7px] shrink-0 rounded-full',
                                  statusMeta.dotClass,
                                )}
                              />
                            </button>
                          </ContextMenuTrigger>
                          <ContextMenuContent>
                            <ContextMenuLabel>{u.title || u.name}</ContextMenuLabel>
                            <ContextMenuItem
                              onSelect={() => void handleOpenEditFromContextMenu(u.scope, u.name)}
                            >
                              <PencilSimple className="size-3.5" />
                              编辑配置
                            </ContextMenuItem>
                            <ContextMenuItem onSelect={() => void handleTest(u.scope, u.name)}>
                              <Lightning weight="regular" className="size-3.5" />
                              测试连接
                            </ContextMenuItem>
                            <ContextMenuSeparator />
                            <ContextMenuItem
                              disabled={!endpoint}
                              onSelect={() => void copyWithToast(endpoint, '已复制脱敏端点')}
                            >
                              <Copy className="size-3.5" />
                              复制端点
                            </ContextMenuItem>
                          </ContextMenuContent>
                        </ContextMenu>
                      );
                    })}
                  </div>
                ))
              )}
            </div>

            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-card-subtle/60 px-3 py-2 text-[0.71875rem] tabular-nums text-ink-3">
              <span>运行 {healthSummary.running}</span>
              <span>就绪 {healthSummary.ready}</span>
              <span
                className={cn(
                  healthSummary.offline > 0 && 'font-medium text-[#ea580c] dark:text-orange-400',
                )}
              >
                离线 {healthSummary.offline}
              </span>
            </div>
          </aside>

          {/* 右侧详情单一滚动区与右下角悬浮试运行卡 */}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-card">
            <div
              className={cn(
                'min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-6 py-5 md:px-7 md:py-5',
                playgroundTool && 'pb-80',
              )}
            >
              {filtered.length === 0 ? (
                <div className="flex h-64 items-center justify-center rounded-[10px] border border-border bg-card-subtle/40 text-[0.78125rem] text-ink-3">
                  当前筛选范围内无匹配服务
                </div>
              ) : selectedDetail ? (
                <div className="@container flex min-w-0 flex-col gap-4">
                  {/* 详情头部与可选用途说明 */}
                  <div className="min-w-0 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <UpstreamIconButton
                          icon={selectedDetail.definition.icon}
                          size="lg"
                          disabled={savingIcon}
                          ariaLabel={`更换 ${selectedDetail.name} 图标`}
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
                                全局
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
                                ariaLabel="服务上下文估算说明"
                                side="bottom"
                                content={formatTokensTooltip(liveServiceTokens, '当前已启用工具约')}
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
                          loadingText="测试中"
                          successText="连接通过"
                          errorText="连接失败"
                          icon={<Lightning weight="regular" className="size-3.5" />}
                          onClick={() => void handleTest(selectedDetail.scope, selectedDetail.name)}
                        >
                          测试连接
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
                          编辑配置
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
                          ariaLabel="切换服务启用状态"
                        />
                      </div>
                    </div>

                    {selectedDetail.definition.description?.trim() && (
                      <p className="text-[0.75rem] leading-relaxed text-ink-2 break-words [overflow-wrap:anywhere]">
                        {selectedDetail.definition.description.trim()}
                      </p>
                    )}
                  </div>

                  {/* 连接状态提示条，合并失败态与本次测试结果 */}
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
                              连接通过 ·{' '}
                              <span
                                title={formatDurationExactMs(activeOutcome.durationMs)}
                                className="tabular-nums"
                              >
                                {formatDuration(activeOutcome.durationMs)}
                              </span>{' '}
                              · {activeOutcome.tools.length} 项工具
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

                  {/* 内嵌功能页签：工具列表 / 运行实例 / 运行日志 */}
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
                        工具列表 (
                        {totalToolsCount === 0 ? '0' : `${enabledToolsCount}/${totalToolsCount}`})
                      </TabsTrigger>
                      <TabsTrigger
                        value="instances"
                        className="min-h-0 py-2 text-[0.78125rem] tabular-nums"
                      >
                        运行中实例 ({selectedDetail.instances.length})
                      </TabsTrigger>
                      <TabsTrigger value="logs" className="min-h-0 py-2 text-[0.78125rem]">
                        运行日志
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

            {/* 右下角非阻塞单工具试运行悬浮卡片 */}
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

      {/* 右侧抽屉：新建或编辑服务配置 */}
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

      {/* 详情页直接更换服务图标弹窗 */}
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

      {/* 单工具自定义居中轻弹窗 */}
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

      {/* 清理失效自定义二次确认 */}
      <ConfirmDialog
        open={confirmCleanOrphanedOpen}
        onOpenChange={setConfirmCleanOrphanedOpen}
        title="确认清理失效自定义"
        description={`将移除 ${selectedDetail?.name || ''} 中 ${serviceOverrides?.orphanedCount ?? 0} 条对应上游工具已不存在的自定义配置。`}
        confirmText="确认清理"
        busyText="清理中…"
        busy={cleaningOrphaned}
        onConfirm={handleCleanOrphanedOverrides}
      />

      {/* 停用运行中服务二次确认 */}
      <ConfirmDialog
        open={confirmDisableRunning}
        onOpenChange={setConfirmDisableRunning}
        title={`停用运行中的服务「${selectedDetail?.definition.title || selectedDetail?.name || ''}」`}
        description="停用将中止当前运行实例并从接入客户端的工具列表中移除该服务。"
        confirmText="确认停用"
        busyText="停用中…"
        busy={togglingEnabled}
        onConfirm={async () => {
          setConfirmDisableRunning(false);
          await handleToggleEnabled(false);
        }}
      />
    </div>
  );
}
