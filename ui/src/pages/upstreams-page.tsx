import {
  ArrowsClockwise,
  CaretRight,
  Check,
  CheckCircle,
  Copy,
  Eye,
  EyeSlash,
  Lightning,
  MagnifyingGlass,
  PencilSimple,
  Play,
  Plus,
  Stop,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DesktopSwitch } from '@/components/desktop-switch';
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
import { Tooltip } from '@/components/motion/tooltip';
import { parseToolSchemaParams, ToolPlaygroundCard } from '@/components/tool-playground-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  IconPickerDialog,
  resolveUpstreamIconMeta,
  UpstreamIcon,
  UpstreamIconButton,
} from '@/components/upstream-icon';
import { type UpstreamSavedContext, UpstreamSheet } from '@/components/upstream-sheet';
import { UpstreamStatusBadge, UpstreamVisibilityBadge } from '@/components/upstream-status-badge';
import { UpstreamVisibilityPopover } from '@/components/upstream-visibility-editor';
import {
  apiRequest,
  type InstanceInfo,
  type ProjectSummary,
  recheckOfflineUpstreams,
  type TestConnectionResult,
  type ToolAnnotations,
  type UpstreamDef,
  type UpstreamDetail,
  type UpstreamSummary,
  type UpstreamToolItem,
} from '@/lib/api';
import {
  formatConnectionError,
  formatDuration,
  formatDurationExactMs,
  formatShareScope,
  formatTime,
  formatUpstreamEndpoint,
  getErrorMessage,
  getUpstreamStatusMeta,
  isOfflineRemoteUpstream,
} from '@/lib/format';
import { resolveProjectColorHex, resolveProjectTagStyle } from '@/lib/palette';
import { useTheme } from '@/lib/theme';
import { appToast, copyWithToast, notifyRecheckOfflineResult, useCopyFeedback } from '@/lib/toast';
import {
  groupUpstreamsByScope,
  type UpstreamScopeGroup,
  type UpstreamScopeGroupMeta,
} from '@/lib/upstream-groups';
import { cn } from '@/lib/utils';

const TOOL_SAVE_DEBOUNCE_MS = 300;

export interface ToolAnnotationBadge {
  // 标签键名
  key: 'modify' | 'readonly';
  // 标签文案
  label: '修改' | '只读';
  // 悬停说明
  title: string;
  // 标签样式类
  className: string;
}

const TOOL_MODIFY_BADGE: ToolAnnotationBadge = {
  key: 'modify',
  label: '修改',
  title: '可能修改外部数据或状态',
  className:
    'inline-flex shrink-0 items-center rounded-[5px] border border-amber-500/25 bg-amber-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium leading-tight text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300 select-none',
};

const TOOL_READONLY_BADGE: ToolAnnotationBadge = {
  key: 'readonly',
  label: '只读',
  title: '仅读取数据，不修改外部状态',
  className:
    'inline-flex shrink-0 items-center rounded-[5px] border border-border bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium leading-tight text-ink-2 select-none',
};

/**
 * 解析工具注解为行内展示标签
 */
export function resolveToolAnnotationBadges(
  annotations?: ToolAnnotations | null,
): ToolAnnotationBadge[] {
  if (!annotations) return [];
  const badges: ToolAnnotationBadge[] = [];
  if (annotations.destructiveHint === true) {
    badges.push(TOOL_MODIFY_BADGE);
  }
  if (annotations.readOnlyHint === true) {
    badges.push(TOOL_READONLY_BADGE);
  }
  return badges;
}

export { groupUpstreamsByScope, type UpstreamScopeGroup, type UpstreamScopeGroupMeta };

interface PendingToolSave {
  key: string;
  scope: string;
  name: string;
  revision: string;
  baseDefinition: UpstreamDef;
  allToolNames: string[];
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

interface UpstreamsPageProps {
  refreshTrigger: number;
  focusUpstream?: { scope: string; name: string } | null;
  onClearFocus?: () => void;
  onChanged?: () => void;
}

export function UpstreamsPage({
  refreshTrigger,
  focusUpstream,
  onClearFocus,
  onChanged,
}: UpstreamsPageProps) {
  const reduce = useReducedMotion();
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';

  const [items, setItems] = useState<UpstreamSummary[]>([]);
  const [instances, setInstances] = useState<InstanceInfo[]>([]);
  const [projectItems, setProjectItems] = useState<ProjectSummary[]>([]);
  const [scopeFilter, setScopeFilter] = useState<string>('all');
  const [query, setQuery] = useState('');

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<UpstreamDetail | null>(null);
  const [detailTab, setDetailTab] = useState<'tools' | 'instances'>('tools');

  const [checkedTools, setCheckedTools] = useState<Record<string, boolean>>({});
  const [toolSearch, setToolSearch] = useState('');
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [playgroundTool, setPlaygroundTool] = useState<UpstreamToolItem | null>(null);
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
  const selectedKeyRef = useRef<string | null>(null);
  const recheckingOfflineRef = useRef(false);
  const togglingEnabledRef = useRef(false);
  const savingVisibilityRef = useRef(false);
  const savingIconRef = useRef(false);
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
    setSelectedKey(nextKey);
  }, []);

  useEffect(() => {
    selectedKeyRef.current = selectedKey;
  }, [selectedKey]);

  useEffect(() => {
    void selectedDetail?.scope;
    void selectedDetail?.name;
    resetEndpointCopied();
    setEndpointRevealed(false);
    setTestOutcome(null);
    setExpandedTools({});
    setPlaygroundTool(null);
  }, [selectedDetail?.scope, selectedDetail?.name, resetEndpointCopied]);

  const handleCopyEndpoint = async (endpoint: string, revealed: boolean) => {
    await copyEndpoint(endpoint, revealed ? '已复制明文端点' : '已复制脱敏端点');
  };

  const [sheetOpen, setSheetOpen] = useState(false);
  const [editingDetail, setEditingDetail] = useState<UpstreamDetail | null>(null);

  const loadList = useCallback(async (): Promise<UpstreamSummary[] | null> => {
    const seq = ++listSeqRef.current;
    try {
      const [upRes, instRes, projRes] = await Promise.all([
        apiRequest<{ items: UpstreamSummary[] }>('/upstreams'),
        apiRequest<{ items: InstanceInfo[] }>('/instances'),
        apiRequest<{ items: ProjectSummary[] }>('/projects'),
      ]);
      if (!mountedRef.current || seq !== listSeqRef.current) return null;
      const list = upRes.items || [];
      setItems(list);
      setInstances(instRes.items || []);
      setProjectItems(projRes.items || []);
      return list;
    } catch (err: unknown) {
      if (mountedRef.current && seq === listSeqRef.current) {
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
      const detail = await apiRequest<UpstreamDetail>(
        `/upstreams/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`,
      );
      if (!mountedRef.current || seq !== detailSeqRef.current || selectedKeyRef.current !== key) {
        return;
      }
      const serverMap = buildCheckedMapFromDetail(detail);
      latestMetaByKeyRef.current.set(key, {
        revision: detail.revision,
        definition: detail.definition,
        serverCheckedMap: serverMap,
      });
      setSelectedDetail(detail);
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
      const enabledCount = job.allToolNames.filter((n) => Boolean(targetMap[n])).length;

      inFlightToolKeyRef.current = job.key;
      if (mountedRef.current && selectedKeyRef.current === job.key) {
        clearTimeout(toolSavedBannerTimerRef.current);
        setToolSyncState('saving');
      }

      try {
        const res = await apiRequest<{ ok: boolean; revision: string }>(
          `/upstreams/${encodeURIComponent(job.scope)}/${encodeURIComponent(job.name)}`,
          {
            method: 'PUT',
            body: JSON.stringify({
              revision: effectiveRevision,
              definition: nextDefinition,
            }),
          },
        );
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
                    definition: { ...item.definition, tools: nextTools },
                  }
                : item,
            ),
          );
          setSelectedDetail((prev) => {
            if (!prev || `${prev.scope}/${prev.name}` !== job.key) return prev;
            return {
              ...prev,
              revision: nextRevision,
              definition: nextDefinition,
              redactedDefinition: { ...prev.redactedDefinition, tools: nextTools },
              tools: prev.tools.map((t) => ({
                ...t,
                allowed: Boolean(targetMap[t.originalName]),
              })),
            };
          });
          if (selectedKeyRef.current === job.key) {
            if (pendingToolSaveRef.current?.key === job.key) {
              setToolSyncState('saving');
            } else {
              setToolSyncState('saved');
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
          void loadList();
          if (selectedKeyRef.current === targetKey) {
            void loadDetail(scope, name);
          }
          onChangedRef.current?.();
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
  const projectColorMap = useMemo(() => {
    const map = new Map<string, string | null | undefined>();
    for (const p of projectItems) {
      map.set(p.id, p.color);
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
  }, [items, scopeFilter, query]);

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

  const offlineRemoteCount = useMemo(
    () =>
      items.filter((u) => {
        if (!isOfflineRemoteUpstream(u)) return false;
        if (scopeFilter === 'all') return true;
        if (scopeFilter === 'global') return u.scope === 'global';
        if (scopeFilter === 'project') return u.scope !== 'global';
        return u.scope === scopeFilter;
      }).length,
    [items, scopeFilter],
  );

  const handleRecheckOffline = async () => {
    if (recheckingOfflineRef.current || recheckingOffline) return;
    recheckingOfflineRef.current = true;
    setRecheckingOffline(true);
    try {
      await flushPendingToolSave();
      if (!mountedRef.current) return;
      const targetScope =
        scopeFilter === 'all' || scopeFilter === 'project' ? undefined : scopeFilter;
      const res = await recheckOfflineUpstreams(targetScope);
      await loadList();
      if (!mountedRef.current) return;
      if (
        selectedDetail &&
        selectedKeyRef.current === `${selectedDetail.scope}/${selectedDetail.name}`
      ) {
        await loadDetail(selectedDetail.scope, selectedDetail.name);
      }
      if (!mountedRef.current) return;
      onChanged?.();
      notifyRecheckOfflineResult(res);
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('重检离线服务失败', getErrorMessage(err));
      }
    } finally {
      recheckingOfflineRef.current = false;
      if (mountedRef.current) {
        setRecheckingOffline(false);
      }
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
    void loadDetail(u.scope, u.name);
  };

  const handleOpenEditFromContextMenu = async (scope: string, name: string) => {
    const seq = ++editFetchSeqRef.current;
    try {
      await flushPendingToolSave();
      const d = await apiRequest<UpstreamDetail>(
        `/upstreams/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`,
      );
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
      const res = await apiRequest<TestConnectionResult>('/upstreams/test', {
        method: 'POST',
        body: JSON.stringify({ scope, name }),
      });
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
      await loadList();
      if (!mountedRef.current) return;
      if (selectedKeyRef.current === targetKey) {
        await loadDetail(scope, name);
      }
      if (mountedRef.current) {
        onChanged?.();
      }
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
      const latestMeta = latestMetaByKeyRef.current.get(key);
      const effectiveRevision = latestMeta?.revision ?? snapshotDetail.revision;
      const effectiveDef = latestMeta?.definition ?? snapshotDetail.definition;
      const nextDefinition: UpstreamDef = {
        ...effectiveDef,
        enabled: nextEnabled,
      };
      const res = await apiRequest<{ ok?: boolean; revision?: string; autoProbing?: boolean }>(
        `/upstreams/${encodeURIComponent(targetScope)}/${encodeURIComponent(targetName)}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            revision: effectiveRevision,
            definition: nextDefinition,
          }),
        },
      );
      if (!mountedRef.current) return;
      const nextRevision = res?.revision || effectiveRevision;
      latestMetaByKeyRef.current.set(key, {
        revision: nextRevision,
        definition: nextDefinition,
        serverCheckedMap: latestMeta?.serverCheckedMap ?? buildCheckedMapFromDetail(snapshotDetail),
      });
      const isRemote = effectiveDef.transport === 'http' || effectiveDef.transport === 'sse';
      const autoProbing = res?.autoProbing ?? (nextEnabled && isRemote);
      if (autoProbing) {
        appToast.success('已启用该服务，正在后台探测工具目录…');
      } else {
        appToast.success(nextEnabled ? '已启用该服务' : '已停用该服务');
      }
      await loadList();
      if (!mountedRef.current) return;
      if (selectedKeyRef.current === key) {
        await loadDetail(targetScope, targetName);
      }
      if (!mountedRef.current) return;
      onChanged?.();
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
      const latestMeta = latestMetaByKeyRef.current.get(key);
      const effectiveRevision = latestMeta?.revision ?? snapshotDetail.revision;
      const effectiveDef = latestMeta?.definition ?? snapshotDetail.definition;
      const nextDefinition: UpstreamDef = {
        ...effectiveDef,
        agents: nextAgents,
      };
      const res = await apiRequest<{ ok?: boolean; revision?: string }>(
        `/upstreams/${encodeURIComponent(targetScope)}/${encodeURIComponent(targetName)}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            revision: effectiveRevision,
            definition: nextDefinition,
          }),
        },
      );
      if (!mountedRef.current) return;
      const nextRevision = res?.revision || effectiveRevision;
      latestMetaByKeyRef.current.set(key, {
        revision: nextRevision,
        definition: nextDefinition,
        serverCheckedMap: latestMeta?.serverCheckedMap ?? buildCheckedMapFromDetail(snapshotDetail),
      });
      const summary =
        nextAgents.only.length > 0
          ? `仅 ${nextAgents.only.length} 端可见`
          : '已恢复对全部客户端可见';
      appToast.success('已更新客户端可见性', summary);
      await loadList();
      if (!mountedRef.current) return;
      if (selectedKeyRef.current === key) {
        await loadDetail(targetScope, targetName);
      }
      if (mountedRef.current) {
        onChanged?.();
      }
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
      const latestMeta = latestMetaByKeyRef.current.get(key);
      const effectiveRevision = latestMeta?.revision ?? snapshotDetail.revision;
      const effectiveDef = latestMeta?.definition ?? snapshotDetail.definition;
      const nextDefinition: UpstreamDef = {
        ...effectiveDef,
        icon: nextIcon,
      };
      if (!nextIcon) {
        delete nextDefinition.icon;
      }

      const res = await apiRequest<{ ok?: boolean; revision?: string }>(
        `/upstreams/${encodeURIComponent(targetScope)}/${encodeURIComponent(targetName)}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            revision: effectiveRevision,
            definition: nextDefinition,
          }),
        },
      );
      if (!mountedRef.current) return;
      const nextRevision = res?.revision || effectiveRevision;
      latestMetaByKeyRef.current.set(key, {
        revision: nextRevision,
        definition: nextDefinition,
        serverCheckedMap: latestMeta?.serverCheckedMap ?? buildCheckedMapFromDetail(snapshotDetail),
      });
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
      setSelectedDetail((prev) =>
        prev && `${prev.scope}/${prev.name}` === key
          ? {
              ...prev,
              revision: nextRevision,
              definition: nextDefinition,
              redactedDefinition: { ...prev.redactedDefinition, icon: nextIcon },
            }
          : prev,
      );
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

  const scheduleToolSave = (nextMap: Record<string, boolean>, immediate: boolean) => {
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

    pendingToolSaveRef.current = {
      key,
      scope: selectedDetail.scope,
      name: selectedDetail.name,
      revision: latestMeta?.revision ?? selectedDetail.revision,
      baseDefinition: latestMeta?.definition ?? selectedDetail.definition,
      allToolNames,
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
  };

  const handleToggleSingleTool = (toolName: string, nextChecked: boolean) => {
    if (!selectedDetail) return;
    const nextMap = { ...checkedTools, [toolName]: nextChecked };
    setCheckedTools(nextMap);
    scheduleToolSave(nextMap, false);
  };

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

  const stopInstance = async (key: string) => {
    try {
      await apiRequest('/instances/stop', {
        method: 'POST',
        body: JSON.stringify({ key }),
      });
      if (!mountedRef.current) return;
      appToast.success(`已停止实例 ${key}`);
      await loadList();
      if (!mountedRef.current) return;
      if (
        selectedDetail &&
        selectedKeyRef.current === `${selectedDetail.scope}/${selectedDetail.name}`
      ) {
        await loadDetail(selectedDetail.scope, selectedDetail.name);
      }
      if (mountedRef.current) {
        onChanged?.();
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('停止实例失败', getErrorMessage(err));
      }
    }
  };

  const toggleToolExpanded = (toolName: string) => {
    setExpandedTools((prev) => ({ ...prev, [toolName]: !prev[toolName] }));
  };

  const filteredTools = useMemo(() => {
    const list = selectedDetail?.tools || [];
    const q = toolSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (t) =>
        t.originalName.toLowerCase().includes(q) || (t.description || '').toLowerCase().includes(q),
    );
  }, [selectedDetail, toolSearch]);

  const totalToolsCount = selectedDetail?.tools.length ?? 0;
  const enabledToolsCount = useMemo(() => {
    if (!selectedDetail?.tools.length) return 0;
    return selectedDetail.tools.filter((t) => Boolean(checkedTools[t.originalName])).length;
  }, [selectedDetail?.tools, checkedTools]);

  const maskedEndpoint = selectedDetail
    ? formatUpstreamEndpoint(selectedDetail.redactedDefinition)
    : '';
  const plainEndpoint = selectedDetail ? formatUpstreamEndpoint(selectedDetail.definition) : '';
  const currentEndpoint = endpointRevealed ? plainEndpoint : maskedEndpoint;
  const isProjectScopeActive =
    scopeFilter === 'project' || (scopeFilter !== 'all' && scopeFilter !== 'global');
  const projectUpstreamCount = useMemo(
    () => items.filter((u) => u.scope !== 'global').length,
    [items],
  );
  const globalUpstreamCount = items.length - projectUpstreamCount;

  const projectScopes = useMemo(() => scopes.filter((sc) => sc !== 'global'), [scopes]);

  return (
    <div className="flex h-full min-w-0 flex-col">
      {/* Master-Detail 左右主从分栏（顶部齐平，控件收口至左栏顶部） */}
      {items.length === 0 ? (
        <div className="flex flex-1 items-center justify-center">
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
        <div className="grid min-h-0 flex-1 grid-cols-1 items-stretch gap-4 md:grid-cols-[16.25rem_minmax(0,1fr)]">
          {/* 左侧独立边框服务列表栏（标题行 + 搜索 + 分段筛选 + 按需离线重检轻提示条） */}
          <div className="flex min-h-0 flex-col overflow-hidden rounded-[11px] border border-border bg-card-subtle/60">
            <div className="shrink-0 space-y-2 border-b border-border px-2.5 py-2.5 select-none">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5 text-[0.78125rem]">
                  <span className="font-semibold text-foreground">托管服务</span>
                  <span className="inline-flex items-center rounded-[6px] border border-border bg-card px-1.5 py-[1px] text-[0.6875rem] font-medium tabular-nums text-ink-2">
                    {filtered.length}
                  </span>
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
                <button
                  type="button"
                  role="tab"
                  aria-selected={scopeFilter === 'all'}
                  onClick={() => setScopeFilter('all')}
                  className={cn(
                    'rounded-[6px] py-1 text-center transition-colors cursor-pointer tabular-nums',
                    scopeFilter === 'all'
                      ? 'bg-card-subtle font-semibold text-foreground shadow-[var(--nav-shadow)]'
                      : 'font-medium text-ink-2 hover:text-foreground',
                  )}
                >
                  全部 ({items.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={scopeFilter === 'global'}
                  onClick={() => setScopeFilter('global')}
                  className={cn(
                    'rounded-[6px] py-1 text-center transition-colors cursor-pointer tabular-nums',
                    scopeFilter === 'global'
                      ? 'bg-card-subtle font-semibold text-foreground shadow-[var(--nav-shadow)]'
                      : 'font-medium text-ink-2 hover:text-foreground',
                  )}
                >
                  全局 ({globalUpstreamCount})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={isProjectScopeActive}
                  onClick={() => setScopeFilter('project')}
                  className={cn(
                    'rounded-[6px] py-1 text-center transition-colors cursor-pointer tabular-nums',
                    isProjectScopeActive
                      ? 'bg-card-subtle font-semibold text-foreground shadow-[var(--nav-shadow)]'
                      : 'font-medium text-ink-2 hover:text-foreground',
                  )}
                >
                  项目 ({projectUpstreamCount})
                </button>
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
                          backgroundColor: resolveProjectColorHex(projectColorMap.get(sc)),
                        }}
                      />
                      <span className="max-w-[7rem] truncate">
                        {projectMetaMap.get(sc)?.name || sc}
                      </span>
                    </button>
                  ))}
                </div>
              )}

              {/* 内嵌小圆角离线轻提醒条：全部在线时完全隐藏不占位 */}
              {(offlineRemoteCount > 0 || recheckingOffline) && (
                <div className="flex h-[30px] items-center justify-between gap-2 rounded-[7px] border border-amber-500/30 bg-amber-500/[0.08] pr-1.5 pl-2.5 text-[0.71875rem] dark:border-amber-400/25 dark:bg-amber-400/[0.10]">
                  <span className="inline-flex min-w-0 items-center gap-1.5 truncate font-medium tabular-nums text-amber-800 dark:text-amber-300">
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 rounded-full bg-amber-500"
                    />
                    <span className="truncate">{offlineRemoteCount} 项离线</span>
                  </span>
                  <button
                    type="button"
                    disabled={recheckingOffline}
                    onClick={() => void handleRecheckOffline()}
                    className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[5px] border border-amber-500/35 bg-card px-2 text-[0.6875rem] font-medium text-amber-900 transition-colors hover:bg-surface-hover disabled:opacity-50 dark:border-amber-400/35 dark:text-amber-200 cursor-pointer"
                  >
                    <ArrowsClockwise
                      className={cn('size-3', recheckingOffline && 'animate-spin')}
                    />
                    <span>{recheckingOffline ? '重检中…' : '重检'}</span>
                  </button>
                </div>
              )}
            </div>

            <div
              className="flex flex-1 flex-col gap-2 overflow-y-auto px-1.5 pt-2 pb-3.5"
              onMouseLeave={() => setHoveredKey(null)}
            >
              {filtered.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-8 text-center text-[0.75rem] text-ink-3">
                  <span>当前筛选条件下暂无服务</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      setScopeFilter('all');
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
                      const isHovered = hoveredKey === key;
                      const endpoint = formatUpstreamEndpoint({
                        transport: u.transport,
                        command: u.definition.command,
                        args: u.definition.args,
                        url: u.definition.url,
                      });
                      const dotMeta = getUpstreamStatusMeta(
                        u.enabled ? u.status : 'disabled',
                        u.transport,
                      );

                      return (
                        <ContextMenu key={key}>
                          <ContextMenuTrigger>
                            <button
                              type="button"
                              aria-current={isSelected ? 'true' : undefined}
                              onClick={() => handleSelectItem(u)}
                              onMouseEnter={() => setHoveredKey(key)}
                              onFocus={() => setHoveredKey(key)}
                              onBlur={() => setHoveredKey((cur) => (cur === key ? null : cur))}
                              className="relative flex w-full items-center gap-2.5 rounded-[8px] px-2.5 py-2 text-left transition-colors cursor-pointer"
                            >
                              <AnimatePresence>
                                {isHovered && !isSelected && (
                                  <motion.span
                                    layoutId="upstreams-hover-pill"
                                    initial={{ opacity: 0 }}
                                    animate={{ opacity: 1 }}
                                    exit={{ opacity: 0 }}
                                    transition={
                                      reduce
                                        ? { duration: 0 }
                                        : {
                                            layout: {
                                              type: 'spring',
                                              stiffness: 650,
                                              damping: 46,
                                              mass: 0.4,
                                            },
                                            opacity: { duration: 0.11, ease: 'easeOut' },
                                          }
                                    }
                                    className="pointer-events-none absolute inset-0 z-0 rounded-[8px] bg-surface-hover/70 dark:bg-white/[0.045]"
                                  />
                                )}
                              </AnimatePresence>

                              {isSelected && (
                                <motion.span
                                  layoutId="upstreams-active-pill"
                                  transition={
                                    reduce
                                      ? { duration: 0 }
                                      : { type: 'spring', stiffness: 580, damping: 42, mass: 0.5 }
                                  }
                                  className="pointer-events-none absolute inset-0 z-10 overflow-hidden rounded-[8px] border border-border-strong bg-card shadow-[0_1px_2px_rgba(15,23,42,0.05)] dark:border-white/[0.16] dark:bg-white/[0.08] dark:shadow-none"
                                >
                                  <span
                                    aria-hidden="true"
                                    className="absolute inset-y-0 left-0 w-[2.5px] bg-primary"
                                  />
                                </motion.span>
                              )}

                              <span className="relative z-20 shrink-0">
                                <UpstreamIcon
                                  icon={u.icon ?? u.definition.icon}
                                  size="sm"
                                  className={
                                    isSelected
                                      ? 'border-border-strong bg-card-subtle text-foreground dark:bg-white/[0.06]'
                                      : undefined
                                  }
                                />
                              </span>
                              <div className="relative z-20 min-w-0 flex-1">
                                <div className="truncate text-[0.78125rem] font-semibold text-foreground">
                                  {u.title || u.name}
                                </div>
                                <div className="mt-0.5 flex items-center justify-between gap-1.5">
                                  <span className="truncate text-[0.6875rem] tabular-nums text-ink-3">
                                    {u.exposedTools} 工具
                                  </span>
                                  <UpstreamVisibilityBadge
                                    agents={u.agents ?? u.definition?.agents}
                                    compact
                                    selected={isSelected}
                                  />
                                </div>
                              </div>
                              <span
                                role="img"
                                title={dotMeta.label}
                                aria-label={dotMeta.label}
                                className={cn(
                                  'relative z-20 size-[7px] shrink-0 rounded-full',
                                  dotMeta.dotClass,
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

            {instances.length > 0 && (
              <div className="shrink-0 border-t border-border bg-card-subtle/80 px-3 py-2 text-[0.71875rem] tabular-nums text-ink-3">
                活跃实例 <span className="font-semibold text-foreground">{instances.length}</span>
              </div>
            )}
          </div>

          {/* 右侧详情滚动区与右下角悬浮试运行卡 */}
          <div className="relative flex min-h-0 min-w-0 flex-col">
            <div
              className={cn(
                'min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-4',
                playgroundTool && 'pb-80',
              )}
            >
              <AnimatePresence mode="wait" initial={false}>
                {filtered.length === 0 ? (
                  <div className="flex h-64 items-center justify-center rounded-[11px] border border-border bg-card-subtle text-[0.78125rem] text-ink-3">
                    当前筛选范围内无匹配服务
                  </div>
                ) : selectedDetail ? (
                  <motion.div
                    key={`${selectedDetail.scope}/${selectedDetail.name}`}
                    initial={reduce ? { opacity: 0 } : { opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={reduce ? { opacity: 0 } : { opacity: 0, y: -2 }}
                    transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
                    className="@container flex min-w-0 flex-col gap-4 rounded-[11px] border border-border bg-card-subtle p-[18px]"
                  >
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
                                    projectColorMap.get(selectedDetail.scope),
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
                            onClick={() =>
                              void handleTest(selectedDetail.scope, selectedDetail.name)
                            }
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
                            onCheckedChange={(checked) => void handleToggleEnabled(checked)}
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

                    {/* 连接端点与实例策略双卡，等高自适应布局 */}
                    <div className="grid min-w-0 grid-cols-1 gap-2.5 @[30rem]:grid-cols-[minmax(0,1fr)_auto]">
                      <div className="flex min-w-0 flex-col overflow-hidden rounded-[9px] border border-border bg-card px-3.5 py-2.5">
                        <div className="mb-1.5 text-[0.6875rem] font-medium leading-none text-ink-3">
                          连接端点
                        </div>
                        {currentEndpoint ? (
                          <div className="group/ep flex h-9 w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-[7px] border border-border bg-card-subtle px-2.5 transition-colors hover:border-border-strong">
                            <Tooltip
                              content={
                                <span className="block max-w-[460px] break-all whitespace-normal font-mono text-[0.71875rem]">
                                  {currentEndpoint}
                                </span>
                              }
                              side="bottom"
                              sideOffset={6}
                            >
                              <code className="block min-w-0 flex-1 truncate font-mono text-[0.75rem] font-medium text-foreground select-text">
                                {currentEndpoint}
                              </code>
                            </Tooltip>
                            <Tooltip
                              content={endpointRevealed ? '隐藏凭据明文' : '显示完整明文端点'}
                              side="top"
                              sideOffset={6}
                            >
                              <button
                                type="button"
                                aria-label={endpointRevealed ? '隐藏明文端点' : '显示明文端点'}
                                onClick={() => {
                                  setEndpointRevealed((prev) => !prev);
                                  resetEndpointCopied();
                                }}
                                className="inline-flex size-6 shrink-0 items-center justify-center rounded-[6px] text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                              >
                                {endpointRevealed ? (
                                  <EyeSlash className="size-3.5" />
                                ) : (
                                  <Eye className="size-3.5" />
                                )}
                              </button>
                            </Tooltip>
                            <button
                              type="button"
                              onClick={() =>
                                void handleCopyEndpoint(currentEndpoint, endpointRevealed)
                              }
                              className={cn(
                                'inline-flex h-6 shrink-0 items-center gap-1 rounded-[6px] border px-2 text-[0.6875rem] font-medium transition-colors cursor-pointer',
                                endpointCopied
                                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                                  : 'border-border bg-card text-ink-2 group-hover/ep:border-border-strong hover:text-foreground',
                              )}
                            >
                              {endpointCopied ? (
                                <Check weight="bold" className="size-3" />
                              ) : (
                                <Copy className="size-3" />
                              )}
                              <span>{endpointCopied ? '已复制' : '复制'}</span>
                            </button>
                          </div>
                        ) : (
                          <div className="flex h-9 items-center rounded-[7px] border border-border bg-card-subtle/60 px-2.5 font-mono text-[0.75rem] text-ink-3">
                            —
                          </div>
                        )}
                      </div>

                      <div className="flex min-w-0 flex-col rounded-[9px] border border-border bg-card px-3.5 py-2.5">
                        <div className="mb-1.5 text-[0.6875rem] font-medium leading-none text-ink-3">
                          实例策略
                        </div>
                        <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1.5 rounded-[7px] border border-border/80 bg-card-subtle/60 px-2.5 py-1">
                          <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                            <span className="text-[0.6875rem] text-ink-3">
                              {selectedDetail.definition.transport === 'stdio'
                                ? '复用策略'
                                : '连接方式'}
                            </span>
                            <span className="inline-flex h-6 items-center rounded-[6px] border border-border bg-card px-2 text-[0.71875rem] font-medium text-foreground">
                              {selectedDetail.definition.transport === 'stdio'
                                ? formatShareScope(selectedDetail.definition.share)
                                : selectedDetail.definition.transport === 'sse'
                                  ? 'SSE 长连'
                                  : 'HTTP 直连'}
                            </span>
                          </div>
                          <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border" />
                          <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                            <span className="text-[0.6875rem] text-ink-3">超时时间</span>
                            <span className="font-mono text-[0.75rem] font-medium tabular-nums text-foreground">
                              {selectedDetail.definition.startupTimeoutSec ?? 3000}s
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* 内嵌功能页签：工具列表 / 运行实例 */}
                    <Tabs
                      value={detailTab}
                      onValueChange={(v) => setDetailTab(v as 'tools' | 'instances')}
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
                      </TabsList>

                      <TabsContent value="tools" className="mt-3 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <div className="relative">
                              <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-2 size-4 text-ink-3" />
                              <Input
                                value={toolSearch}
                                onChange={(e) => setToolSearch(e.target.value)}
                                placeholder="搜索工具名或描述…"
                                aria-label="搜索工具"
                                className={cn('w-60 bg-card pl-8', toolSearch && 'pr-7')}
                              />
                              {toolSearch && (
                                <button
                                  type="button"
                                  aria-label="清空工具搜索"
                                  onClick={() => setToolSearch('')}
                                  className="absolute right-1.5 top-1.5 inline-flex size-5 items-center justify-center rounded-[5px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                                >
                                  <X className="size-3.5" />
                                </button>
                              )}
                            </div>
                            {toolSearch.trim() !== '' && totalToolsCount > 0 && (
                              <span className="rounded-[6px] border border-border bg-card px-2 py-0.5 text-[0.6875rem] tabular-nums text-ink-2">
                                匹配 {filteredTools.length} / {totalToolsCount}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            {toolSyncState === 'saving' && (
                              <span className="inline-flex items-center gap-1 rounded-[6px] border border-border bg-card px-2 py-0.5 text-[0.6875rem] font-medium text-ink-2">
                                <ArrowsClockwise className="size-3 animate-spin" />
                                同步中…
                              </span>
                            )}
                            {toolSyncState === 'saved' && (
                              <span className="inline-flex items-center gap-1 rounded-[6px] bg-status-soft px-2 py-0.5 text-[0.6875rem] font-medium text-status-ink">
                                <Check weight="bold" className="size-3" />
                                已自动保存
                              </span>
                            )}
                            <Button
                              variant="outline"
                              size="xs"
                              disabled={
                                totalToolsCount === 0 ||
                                (enabledToolsCount === totalToolsCount && !hasPendingToolSave)
                              }
                              onClick={() => handleBulkToggleTools(true)}
                              className="rounded-md"
                            >
                              全部启用
                            </Button>
                            <Button
                              variant="outline"
                              size="xs"
                              disabled={
                                totalToolsCount === 0 ||
                                (enabledToolsCount === 0 && !hasPendingToolSave)
                              }
                              onClick={() => handleBulkToggleTools(false)}
                              className="rounded-md"
                            >
                              全部停用
                            </Button>
                          </div>
                        </div>

                        <div className="overflow-hidden rounded-[9px] border border-border bg-card">
                          {filteredTools.length === 0 ? (
                            selectedDetail.tools.length === 0 ? (
                              <div className="py-8 text-center text-[0.75rem] text-ink-3">
                                暂无工具，请先测试连接同步工具列表
                              </div>
                            ) : (
                              <div className="flex flex-col items-center justify-center gap-2.5 py-8 text-center">
                                <div className="text-[0.75rem] text-ink-3">
                                  未找到与「{toolSearch.trim()}」匹配的工具
                                </div>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="xs"
                                  onClick={() => setToolSearch('')}
                                  className="rounded-[6px]"
                                >
                                  清空搜索
                                </Button>
                              </div>
                            )
                          ) : (
                            <div className="max-h-[420px] divide-y divide-border overflow-y-auto pb-3">
                              {filteredTools.map((t) => {
                                const isEnabled = Boolean(checkedTools[t.originalName]);
                                const isExpanded = Boolean(expandedTools[t.originalName]);
                                const isTesting = playgroundTool?.originalName === t.originalName;
                                const serviceDisabled = selectedDetail.definition.enabled === false;
                                const schemaParams = isExpanded
                                  ? parseToolSchemaParams(t.inputSchema)
                                  : [];
                                const testBtn = (
                                  <Button
                                    type="button"
                                    variant={isTesting ? 'default' : 'outline'}
                                    size="xs"
                                    disabled={serviceDisabled}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setPlaygroundTool(t);
                                    }}
                                    className="h-6 rounded-[6px] px-2 text-[0.71875rem]"
                                  >
                                    <Play weight="fill" className="size-2.5" />
                                    测试
                                  </Button>
                                );

                                return (
                                  <div
                                    key={t.originalName}
                                    className={cn(
                                      'transition-colors',
                                      isTesting
                                        ? 'bg-indigo-500/[0.06] dark:bg-indigo-400/[0.08]'
                                        : !isEnabled && 'bg-card-subtle/40',
                                    )}
                                  >
                                    <div
                                      role="button"
                                      tabIndex={0}
                                      aria-expanded={isExpanded}
                                      onClick={() => toggleToolExpanded(t.originalName)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' || e.key === ' ') {
                                          e.preventDefault();
                                          toggleToolExpanded(t.originalName);
                                        }
                                      }}
                                      className="flex items-center justify-between gap-4 px-3.5 py-2.5 transition-colors hover:bg-card-subtle/70 focus-visible:outline-none focus-visible:bg-card-subtle cursor-pointer"
                                    >
                                      <div
                                        className={cn(
                                          'flex min-w-0 flex-1 items-start gap-2 transition-opacity',
                                          !isEnabled && 'opacity-50',
                                        )}
                                      >
                                        <CaretRight
                                          weight="bold"
                                          className={cn(
                                            'mt-[3px] size-3 shrink-0 text-ink-3 transition-transform duration-150',
                                            isExpanded && 'rotate-90 text-foreground',
                                          )}
                                        />
                                        <div className="min-w-0 flex-1">
                                          <div className="flex flex-wrap items-center gap-1.5">
                                            <span className="truncate font-mono text-[0.75rem] font-semibold text-foreground">
                                              {t.originalName}
                                            </span>
                                            {resolveToolAnnotationBadges(t.annotations).map(
                                              (badge) => (
                                                <span
                                                  key={badge.key}
                                                  title={badge.title}
                                                  className={badge.className}
                                                >
                                                  {badge.label}
                                                </span>
                                              ),
                                            )}
                                          </div>
                                          {t.description && (
                                            <div className="mt-0.5 line-clamp-1 text-[0.71875rem] text-ink-3">
                                              {t.description}
                                            </div>
                                          )}
                                        </div>
                                      </div>
                                      <div
                                        className="flex shrink-0 items-center gap-2.5"
                                        onClick={(e) => e.stopPropagation()}
                                        onKeyDown={(e) => e.stopPropagation()}
                                      >
                                        <span
                                          className={cn(
                                            'text-[0.6875rem] tabular-nums text-ink-3 transition-opacity',
                                            !isEnabled && 'opacity-60',
                                          )}
                                        >
                                          7d 调用 {t.calls7d}
                                          {t.failed7d > 0 && (
                                            <>
                                              {' · '}
                                              <strong className="font-semibold text-destructive">
                                                {t.failed7d} 失败
                                              </strong>
                                            </>
                                          )}
                                        </span>
                                        {serviceDisabled ? (
                                          <Tooltip
                                            content="当前服务已停用，请先启用服务后再试运行工具"
                                            side="top"
                                            sideOffset={6}
                                          >
                                            <span className="inline-flex">{testBtn}</span>
                                          </Tooltip>
                                        ) : (
                                          testBtn
                                        )}
                                        <DesktopSwitch
                                          checked={isEnabled}
                                          onCheckedChange={(checked) =>
                                            handleToggleSingleTool(t.originalName, checked)
                                          }
                                          ariaLabel={`切换工具 ${t.originalName} 启用状态`}
                                        />
                                      </div>
                                    </div>

                                    {isExpanded && (
                                      <div className="space-y-2.5 border-t border-border/60 bg-card-subtle/55 px-3.5 py-3 pl-8">
                                        {t.description?.trim() && (
                                          <p className="text-[0.71875rem] leading-relaxed text-ink-2 whitespace-pre-wrap break-words">
                                            {t.description.trim()}
                                          </p>
                                        )}

                                        <div className="space-y-1.5">
                                          <div className="flex items-center justify-between gap-2">
                                            <span className="text-[0.6875rem] font-medium text-ink-3">
                                              入参 Schema
                                            </span>
                                            {schemaParams.length > 0 && (
                                              <span className="text-[0.6875rem] tabular-nums text-ink-3">
                                                {schemaParams.length} 项参数
                                              </span>
                                            )}
                                          </div>

                                          {schemaParams.length === 0 ? (
                                            <div className="rounded-[6px] border border-dashed border-border bg-card/70 px-2.5 py-2 text-[0.71875rem] text-ink-3">
                                              无入参
                                            </div>
                                          ) : (
                                            <div className="divide-y divide-border/70 rounded-[7px] border border-border bg-card">
                                              {schemaParams.map((param) => (
                                                <div key={param.name} className="px-2.5 py-2">
                                                  <div className="flex flex-wrap items-center gap-1.5">
                                                    <code className="font-mono text-[0.71875rem] font-semibold text-foreground">
                                                      {param.name}
                                                    </code>
                                                    <span className="inline-flex items-center rounded-[5px] border border-border bg-card-subtle px-1.5 py-[1px] font-mono text-[0.65625rem] text-ink-2">
                                                      {param.typeLabel}
                                                    </span>
                                                    {param.required && (
                                                      <span className="inline-flex items-center rounded-[5px] border border-amber-500/30 bg-amber-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium text-amber-800 dark:text-amber-300">
                                                        必填
                                                      </span>
                                                    )}
                                                    {param.defaultText !== undefined && (
                                                      <span className="inline-flex items-center rounded-[5px] border border-border bg-secondary/70 px-1.5 py-[1px] font-mono text-[0.65625rem] text-ink-2">
                                                        默认: {param.defaultText}
                                                      </span>
                                                    )}
                                                    {param.enumText && (
                                                      <span className="inline-flex items-center rounded-[5px] border border-border bg-secondary/70 px-1.5 py-[1px] font-mono text-[0.65625rem] text-ink-2">
                                                        可选: {param.enumText}
                                                      </span>
                                                    )}
                                                  </div>
                                                  {param.description && (
                                                    <div className="mt-1 text-[0.71875rem] leading-relaxed text-ink-3 break-words">
                                                      {param.description}
                                                    </div>
                                                  )}
                                                </div>
                                              ))}
                                            </div>
                                          )}
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </TabsContent>

                      <TabsContent value="instances" className="mt-3">
                        <div className="overflow-hidden rounded-[9px] border border-border bg-card">
                          {selectedDetail.instances.length === 0 ? (
                            <div className="py-8 text-center text-[0.75rem] text-ink-3">
                              暂无运行中实例
                            </div>
                          ) : (
                            <div className="divide-y divide-border">
                              {selectedDetail.instances.map((inst) => (
                                <div
                                  key={inst.key}
                                  className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-[0.75rem]"
                                >
                                  <div className="min-w-0">
                                    <div className="truncate font-mono font-medium text-foreground">
                                      {inst.key}
                                    </div>
                                    <div className="mt-0.5 text-[0.6875rem] tabular-nums text-ink-3">
                                      PID {inst.pid ?? '—'} · 最近活跃 {formatTime(inst.lastUsedAt)}
                                    </div>
                                  </div>
                                  <Button
                                    variant="destructive"
                                    size="xs"
                                    onClick={() => void stopInstance(inst.key)}
                                  >
                                    <Stop weight="fill" className="size-3" />
                                    停止
                                  </Button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </TabsContent>
                    </Tabs>
                  </motion.div>
                ) : (
                  <div className="h-64 animate-pulse rounded-[11px] border border-border bg-card-subtle" />
                )}
              </AnimatePresence>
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
                  void loadList();
                  if (selectedKeyRef.current === `${selectedDetail.scope}/${selectedDetail.name}`) {
                    void loadDetail(selectedDetail.scope, selectedDetail.name);
                  }
                  onChanged?.();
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
          void loadList().then((list) => {
            if (!list) return;
            const targetScope = saved?.scope ?? editingDetail?.scope;
            const targetName = saved?.name ?? editingDetail?.name;
            if (targetScope && targetName) {
              const found = list.find((u) => u.scope === targetScope && u.name === targetName);
              if (found) {
                if (
                  (scopeFilter === 'global' && found.scope !== 'global') ||
                  (scopeFilter === 'project' && found.scope === 'global') ||
                  (scopeFilter !== 'all' &&
                    scopeFilter !== 'global' &&
                    scopeFilter !== 'project' &&
                    scopeFilter !== found.scope)
                ) {
                  setScopeFilter('all');
                }
                const nextKey = `${found.scope}/${found.name}`;
                setSelectedKey(nextKey);
                selectedKeyRef.current = nextKey;
                void loadDetail(found.scope, found.name);
                if (saved?.autoProbing) {
                  scheduleAutoProbeSync(found.scope, found.name);
                }
                return;
              }
            }
            if (list[0]) {
              const fallbackKey = `${list[0].scope}/${list[0].name}`;
              setSelectedKey(fallbackKey);
              selectedKeyRef.current = fallbackKey;
              void loadDetail(list[0].scope, list[0].name);
            } else {
              setSelectedKey(null);
              selectedKeyRef.current = null;
              setSelectedDetail(null);
            }
          });
          onChanged?.();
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
    </div>
  );
}
