import {
  ArrowRight,
  ArrowsClockwise,
  CaretRight,
  Copy,
  Info,
  Lightning,
  PencilSimple,
  Plus,
  X,
  XCircle,
} from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { SectionErrorBoundary } from '@/components/error-boundary';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/motion/context-menu';
import { Tooltip } from '@/components/motion/tooltip';
import {
  OverviewCardLink,
  OverviewClientsCard,
  OverviewSectionCard,
} from '@/components/overview-clients-card';
import { ProjectRootInput } from '@/components/project-root-input';
import { RouteTopology } from '@/components/route-topology';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  getPopoverMotionProps,
} from '@/components/ui/overlays';
import { UpstreamIcon } from '@/components/upstream-icon';
import { UpstreamFailureTooltipContent } from '@/components/upstream-status-badge';
import { type NavTab, ZevanGlyph } from '@/components/zevan-glyph';
import {
  clearRejectedItem,
  createProject,
  type GatewayEvent,
  type OverviewResponse,
  recheckOfflineUpstreams,
  testUpstreamConnection,
  type UpstreamStatus,
  type UpstreamSummary,
} from '@/lib/api';
import {
  formatConnectionError,
  formatTime,
  formatTokensK,
  formatTokensTooltip,
  formatUpstreamEndpoint,
  getErrorMessage,
  getUpstreamStatusMeta,
  SERVICE_TOKEN_WARN_THRESHOLD,
} from '@/lib/format';
import {
  DEFAULT_ROUTE_COLOR_HEX,
  nextAvailableRouteColor,
  resolveProjectTagStyle,
} from '@/lib/palette';
import { useTheme } from '@/lib/theme';
import { appToast, copyWithToast, notifyRecheckOfflineResult } from '@/lib/toast';
import {
  countActiveOfflineRemoteUpstreams,
  filterActiveOverviewPending,
} from '@/lib/upstream-alerts';
import { groupUpstreamsByScope } from '@/lib/upstream-groups';
import {
  getHealthDotClass,
  isTrueOfflineUpstream,
  resolveUpstreamHealth,
} from '@/lib/upstream-health';
import { cn } from '@/lib/utils';

const DISMISSED_PENDING_STORAGE_KEY = 'zevan_overview_dismissed_pending';
const MAX_DISMISSED_PENDING_KEYS = 200;

const LazyUpstreamSheet = lazy(() =>
  import('@/components/upstream-sheet').then((m) => ({ default: m.UpstreamSheet })),
);
const LazyRouteColorPicker = lazy(() =>
  import('@/components/route-color-picker').then((m) => ({ default: m.RouteColorPicker })),
);
const LazyRouteColorPreviewTag = lazy(() =>
  import('@/components/route-color-picker').then((m) => ({ default: m.RouteColorPreviewTag })),
);

function getReloadErrorKey(err: string): string {
  return `reload:${err}`;
}

function getUnregisteredProjectKey(detail: string): string {
  return `unregistered:${detail}`;
}

function getFailedInstanceKey(scope: string, name: string): string {
  return `failed:${scope}:${name}`;
}

/** 读取已关闭的总览提醒集合，存储异常时返空集 */
function readDismissedPendingKeys(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(DISMISSED_PENDING_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((item): item is string => typeof item === 'string' && item.length > 0),
    );
  } catch {
    return new Set();
  }
}

/** 持久化已关闭的总览提醒标识，仅保留最近条目 */
function writeDismissedPendingKeys(keys: Set<string>): void {
  if (typeof window === 'undefined') return;
  try {
    const list = Array.from(keys).slice(-MAX_DISMISSED_PENDING_KEYS);
    window.localStorage.setItem(DISMISSED_PENDING_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // 隐私模式或存储受限时降级为内存态
  }
}

interface OverviewPageProps {
  data: OverviewResponse | null;
  upstreams: UpstreamSummary[];
  onRefresh: () => void;
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void;
  onNavigateTab: (tab: NavTab, projectId?: string) => void;
  onOpenUpstream: (scope: string, name: string) => void;
}

export function OverviewPage({
  data,
  upstreams,
  onRefresh,
  onSubscribeGatewayEvent,
  onNavigateTab,
  onOpenUpstream,
}: OverviewPageProps) {
  const reduce = useReducedMotion();
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';
  const [recheckingOffline, setRecheckingOffline] = useState(false);
  const [tokenPopoverOpen, setTokenPopoverOpen] = useState(false);
  const [showZeroTokenRows, setShowZeroTokenRows] = useState(false);
  const [ignoringProjectId, setIgnoringProjectId] = useState<string | null>(null);
  const [addSheetOpen, setAddSheetOpen] = useState(false);
  const [addSheetMounted, setAddSheetMounted] = useState(false);
  const tokenPopoverRef = useRef<HTMLDivElement | null>(null);

  const openAddSheet = () => {
    setAddSheetMounted(true);
    setAddSheetOpen(true);
  };

  const [regModalId, setRegModalId] = useState<string | null>(null);
  const [regName, setRegName] = useState('');
  const [regRoot, setRegRoot] = useState('');
  const [regRootError, setRegRootError] = useState<string | null>(null);
  const [regNote, setRegNote] = useState('');
  const [regColor, setRegColor] = useState<string>(DEFAULT_ROUTE_COLOR_HEX);
  const [regState, setRegState] = useState<ButtonState>('idle');

  const mountedRef = useRef(true);
  const regTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const registeringRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      registeringRef.current = false;
      if (regTimerRef.current) {
        clearTimeout(regTimerRef.current);
        regTimerRef.current = null;
      }
    };
  }, []);

  const [dismissedPendingKeys, setDismissedPendingKeys] = useState<Set<string>>(() =>
    readDismissedPendingKeys(),
  );

  // 点击外部或按 Escape 关闭上下文占用气泡
  useEffect(() => {
    if (!tokenPopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (tokenPopoverRef.current && !tokenPopoverRef.current.contains(target)) {
        setTokenPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setTokenPopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [tokenPopoverOpen]);

  // 异常上游恢复正常且非 standby 过渡态时
  // 从已忽略集合剔除旧键
  useEffect(() => {
    if (!data) return;
    const activeFailedKeys = new Set(
      (data.pending.failedInstances || []).map((f) => getFailedInstanceKey(f.scope, f.name)),
    );
    const transientRemoteStandbyKeys = new Set<string>();
    for (const s of data.servers || []) {
      if (
        s.enabled &&
        (s.transport === 'http' || s.transport === 'sse') &&
        s.status === 'standby'
      ) {
        transientRemoteStandbyKeys.add(getFailedInstanceKey(s.scope, s.rawName));
      }
    }
    for (const u of upstreams) {
      if (
        u.enabled &&
        (u.transport === 'http' || u.transport === 'sse') &&
        u.status === 'standby'
      ) {
        transientRemoteStandbyKeys.add(getFailedInstanceKey(u.scope, u.name));
      }
    }

    setDismissedPendingKeys((prev) => {
      if (prev.size === 0) return prev;
      let mutated = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (key.startsWith('failed:')) {
          if (activeFailedKeys.has(key) || transientRemoteStandbyKeys.has(key)) {
            next.add(key);
          } else {
            mutated = true;
          }
        } else if (!key.startsWith('unprobed:')) {
          next.add(key);
        } else {
          mutated = true;
        }
      }
      if (!mutated) return prev;
      writeDismissedPendingKeys(next);
      return next;
    });
  }, [data, upstreams]);

  const offlineRemoteCount = useMemo(() => {
    const source = upstreams.length > 0 ? upstreams : (data?.servers ?? []);
    return countActiveOfflineRemoteUpstreams(source, data?.activeProjectIds);
  }, [upstreams, data?.servers, data?.activeProjectIds]);

  const handleRecheckOffline = async () => {
    if (recheckingOffline) return;
    setRecheckingOffline(true);
    try {
      const res = await recheckOfflineUpstreams({ activeOnly: true });
      onRefresh();
      notifyRecheckOfflineResult(res);
    } catch (err: unknown) {
      appToast.error('重检离线服务失败', getErrorMessage(err));
    } finally {
      setRecheckingOffline(false);
    }
  };

  const handleDismissPending = (pendingKey: string) => {
    setDismissedPendingKeys((prev) => {
      if (prev.has(pendingKey)) return prev;
      const next = new Set(prev);
      next.add(pendingKey);
      writeDismissedPendingKeys(next);
      return next;
    });
  };

  const projectIds = useMemo(() => (data?.projects || []).map((p) => p.id), [data]);
  const projectMetaMap = useMemo(() => {
    const map = new Map<string, { name: string; color?: string | null }>();
    for (const p of data?.projects || []) {
      map.set(p.id, { name: p.name, color: p.color });
    }
    return map;
  }, [data?.projects]);

  const groupedUpstreams = useMemo(
    () => groupUpstreamsByScope(upstreams, 'all', projectMetaMap, projectIds),
    [upstreams, projectMetaMap, projectIds],
  );

  const activePending = useMemo(
    () => filterActiveOverviewPending(data?.pending, data?.activeProjectIds),
    [data?.pending, data?.activeProjectIds],
  );

  // 按稳定标识过滤已静音提醒，仅展示新异常
  const visibleReloadErrors = useMemo(
    () =>
      activePending.reloadErrors.filter((err) => !dismissedPendingKeys.has(getReloadErrorKey(err))),
    [activePending.reloadErrors, dismissedPendingKeys],
  );
  const visibleUnregisteredProjects = useMemo(
    () =>
      activePending.unregisteredProjects.filter(
        (item) => !dismissedPendingKeys.has(getUnregisteredProjectKey(item.detail)),
      ),
    [activePending.unregisteredProjects, dismissedPendingKeys],
  );
  const visibleFailedInstances = useMemo(
    () =>
      activePending.failedInstances.filter(
        (f) => !dismissedPendingKeys.has(getFailedInstanceKey(f.scope, f.name)),
      ),
    [activePending.failedInstances, dismissedPendingKeys],
  );
  const visiblePendingCount =
    activePending.compatibilityNotices.length +
    visibleReloadErrors.length +
    visibleUnregisteredProjects.length +
    visibleFailedInstances.length;

  // 缓存总览统计与按作用域分栏的上下文占用排行
  const overviewMetrics = useMemo(() => {
    const enabledUpstreams = upstreams.filter((u) => u.enabled);
    const totalExposedTools = enabledUpstreams.reduce((acc, u) => acc + u.exposedTools, 0);
    const enabledGlobalUpstreams = enabledUpstreams.filter((u) => u.scope === 'global');
    const enabledProjectUpstreams = enabledUpstreams.filter((u) => u.scope !== 'global');
    const globalEnabledTokens =
      data?.tokenSummary?.globalEnabledTokens ??
      enabledGlobalUpstreams.reduce((acc, u) => acc + (u.estimatedTokens ?? 0), 0);
    const projectEnabledTokens =
      data?.tokenSummary?.projectEnabledTokens ??
      enabledProjectUpstreams.reduce((acc, u) => acc + (u.estimatedTokens ?? 0), 0);
    const totalEnabledTokens =
      data?.tokenSummary?.totalEnabledTokens ?? globalEnabledTokens + projectEnabledTokens;

    const enabledGlobalRanked = enabledGlobalUpstreams
      .filter((u) => (u.estimatedTokens ?? 0) > 0)
      .sort((a, b) => (b.estimatedTokens ?? 0) - (a.estimatedTokens ?? 0));
    const enabledProjectRanked = enabledProjectUpstreams
      .filter((u) => (u.estimatedTokens ?? 0) > 0)
      .sort((a, b) => (b.estimatedTokens ?? 0) - (a.estimatedTokens ?? 0));
    const zeroTokenUpstreams = enabledUpstreams.filter((u) => (u.estimatedTokens ?? 0) <= 0);
    const maxGlobalTokens = Math.max(1, enabledGlobalRanked[0]?.estimatedTokens ?? 0);
    const maxProjectTokens = Math.max(1, enabledProjectRanked[0]?.estimatedTokens ?? 0);
    const offlineUpstreams = upstreams.filter((u) => isTrueOfflineUpstream(u));

    return {
      enabledUpstreams,
      enabledGlobalUpstreams,
      totalExposedTools,
      globalEnabledTokens,
      projectEnabledTokens,
      totalEnabledTokens,
      enabledGlobalRanked,
      enabledProjectRanked,
      zeroTokenUpstreams,
      maxGlobalTokens,
      maxProjectTokens,
      offlineUpstreams,
    };
  }, [upstreams, data?.tokenSummary]);

  if (!data) {
    return (
      <div className="space-y-4">
        <div className="h-[46px] animate-pulse rounded-[11px] border border-border bg-card-subtle" />
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.35fr_1fr]">
          <div className="h-56 animate-pulse rounded-[11px] border border-border bg-card-subtle" />
          <div className="h-56 animate-pulse rounded-[11px] border border-border bg-card-subtle" />
        </div>
      </div>
    );
  }

  const pending = data.pending;

  const handleQuickProbe = async (scope: string, name: string) => {
    try {
      const res = await testUpstreamConnection({ scope, name });
      if (!mountedRef.current) return;
      if (res.ok) {
        appToast.success(`${name} 探测通过`, `已缓存 ${res.tools.length} 项工具`);
        onRefresh();
      } else {
        appToast.error(`${name} 探测失败`, formatConnectionError(res.error).summary);
      }
    } catch (err: unknown) {
      if (mountedRef.current) appToast.error('探测请求异常', getErrorMessage(err));
    }
  };

  const handleQuickRegisterProject = async () => {
    if (!regModalId || registeringRef.current || regState === 'loading' || regState === 'success') {
      return;
    }
    if (!regRoot.trim()) {
      setRegRootError('请填写项目根目录路径');
      return;
    }
    if (regTimerRef.current) {
      clearTimeout(regTimerRef.current);
      regTimerRef.current = null;
    }
    registeringRef.current = true;
    setRegRootError(null);
    setRegState('loading');
    const targetId = regModalId;
    try {
      await createProject({
        id: targetId,
        name: regName.trim(),
        root: regRoot.trim(),
        note: regNote.trim() || null,
        color: regColor,
      });
      if (!mountedRef.current) return;
      setRegState('success');
      appToast.success(`已添加项目 ${targetId}`);
      regTimerRef.current = setTimeout(() => {
        regTimerRef.current = null;
        registeringRef.current = false;
        if (!mountedRef.current) return;
        setRegState('idle');
        setRegModalId(null);
        setRegNote('');
        onRefresh();
        onNavigateTab('projects', targetId);
      }, 450);
    } catch (err: unknown) {
      registeringRef.current = false;
      if (!mountedRef.current) return;
      setRegState('error');
      appToast.error('登记失败', getErrorMessage(err));
      regTimerRef.current = setTimeout(() => {
        regTimerRef.current = null;
        if (mountedRef.current) setRegState('idle');
      }, 1500);
    }
  };

  // 首次空态：0 上游居中展示并附 3 步指引条
  if (upstreams.length === 0) {
    return (
      <div className="flex flex-1 flex-col">
        {visiblePendingCount > 0 && <div className="mb-4">{renderPendingStrip()}</div>}

        <div className="flex flex-1 flex-col items-center justify-center">
          <div className="w-full max-w-[36rem] space-y-4">
            <div className="rounded-[16px] border border-border bg-card-subtle px-7 py-8 text-center">
              <div className="mx-auto mb-4 grid size-[3.25rem] place-items-center rounded-[12px] bg-[linear-gradient(180deg,#27292e_0%,#111214_100%)] shadow-[0_10px_24px_-6px_rgba(17,18,20,0.24),inset_0_0_0_1px_rgba(255,255,255,0.12),inset_0_1px_0_rgba(255,255,255,0.18)] dark:bg-none dark:bg-[#ffffff] dark:shadow-[0_8px_22px_-6px_rgba(0,0,0,0.45)]">
                <ZevanGlyph variant="adaptive" className="size-full" />
              </div>
              <h2 className="text-balance text-[1rem] font-semibold text-foreground">
                接入你的第一个 MCP 服务
              </h2>
              <p className="mx-auto mt-2 mb-5 text-pretty text-[0.8125rem] leading-relaxed text-ink-2">
                统一入口{' '}
                <button
                  type="button"
                  onClick={() => void copyWithToast(data.mcpBaseUrl, '已复制统一 MCP 网关地址')}
                  className="mx-0.5 inline-flex items-center rounded-[6px] border border-border bg-card px-2 py-0.5 font-mono text-[0.71875rem] text-foreground transition-colors hover:border-border-strong cursor-pointer"
                >
                  {data.mcpBaseUrl}
                </button>
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                <Button size="default" onClick={() => onNavigateTab('import')}>
                  扫描本机配置
                </Button>
                <Button size="default" variant="outline" onClick={openAddSheet}>
                  添加 MCP 服务
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {[
                { step: '01', title: '扫描配置', desc: '只读导入现有清单' },
                { step: '02', title: '按项目分配', desc: '项目独立隔离，专属入口互不干扰' },
                { step: '03', title: '统一接入', desc: '单一入口自动管理' },
              ].map((item) => (
                <div
                  key={item.step}
                  className="rounded-[11px] border border-border bg-card px-3.5 py-3 text-left"
                >
                  <div className="flex items-center gap-1.5">
                    <span className="inline-flex size-5 items-center justify-center rounded-[6px] bg-secondary text-[0.6875rem] font-semibold tabular-nums text-foreground">
                      {item.step}
                    </span>
                    <span className="text-[0.78125rem] font-semibold text-foreground">
                      {item.title}
                    </span>
                  </div>
                  <p className="mt-1 text-[0.71875rem] leading-snug text-ink-2">{item.desc}</p>
                </div>
              ))}
            </div>
          </div>
        </div>

        {renderAddSheet()}
        {renderRegisterDialog()}
      </div>
    );
  }

  const {
    enabledUpstreams,
    enabledGlobalUpstreams,
    totalExposedTools,
    globalEnabledTokens,
    projectEnabledTokens,
    enabledGlobalRanked,
    enabledProjectRanked,
    zeroTokenUpstreams,
    maxGlobalTokens,
    maxProjectTokens,
    offlineUpstreams,
  } = overviewMetrics;
  const onlineClientCount = (data.activeClients || []).filter((c) => c.online).length;
  const tokenSummaryTooltip =
    projectEnabledTokens > 0
      ? `全局约 ${formatTokensK(globalEnabledTokens)} · 项目按需 ${formatTokensK(projectEnabledTokens)}（估算值）`
      : `全局约 ${formatTokensK(globalEnabledTokens)}（估算值）`;

  return (
    <div className="space-y-4">
      {/* 顶部清爽单行总览栏 */}
      <section className="flex min-h-[44px] flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-[11px] border border-border bg-card-subtle px-3.5 py-1.5 lg:flex-nowrap">
        <div className="flex min-w-0 items-center gap-2.5">
          <h2 className="shrink-0 whitespace-nowrap text-[0.8125rem] font-semibold tabular-nums text-foreground">
            {enabledUpstreams.length} 服务已启用 · {totalExposedTools} 工具
          </h2>

          {/* 中性上下文占用入口与分栏对账明细浮层 */}
          <div ref={tokenPopoverRef} className="relative flex shrink-0 items-center">
            <button
              type="button"
              aria-expanded={tokenPopoverOpen}
              aria-haspopup="dialog"
              onClick={() => setTokenPopoverOpen((v) => !v)}
              title={tokenSummaryTooltip}
              className="inline-flex h-7 items-center gap-1 rounded-[8px] border border-border bg-card px-2.5 text-[0.71875rem] font-medium whitespace-nowrap text-foreground transition-colors hover:bg-surface-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer select-none"
            >
              <span className="font-mono tabular-nums">{formatTokensK(globalEnabledTokens)}</span>
              <Info className="size-3 shrink-0 text-ink-3" />
            </button>

            <AnimatePresence>
              {tokenPopoverOpen && (
                <motion.div
                  key="overview-token-popover"
                  role="dialog"
                  aria-label="当前上下文占用"
                  {...getPopoverMotionProps(reduce)}
                  className="absolute left-0 top-[calc(100%+6px)] z-40 w-[min(92vw,336px)] origin-top-left rounded-[10px] border border-border-strong bg-popover p-3.5 text-popover-foreground shadow-[0_12px_32px_-8px_rgba(15,23,42,0.22)] dark:shadow-[0_14px_36px_-8px_rgba(0,0,0,0.65)]"
                >
                  <div className="mb-2.5 flex items-center justify-between gap-2">
                    <span className="text-[0.78125rem] font-semibold text-foreground">
                      当前上下文占用
                    </span>
                    <button
                      type="button"
                      aria-label="关闭当前上下文占用"
                      onClick={() => setTokenPopoverOpen(false)}
                      className="relative inline-flex size-5 items-center justify-center rounded-[5px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-1.5"
                    >
                      <X className="size-3" />
                    </button>
                  </div>

                  {/* 段落一：全局常驻 */}
                  <div>
                    <div className="mb-1.5 flex items-center justify-between gap-2 text-[0.6875rem]">
                      <span className="font-medium text-ink-2">
                        全局常驻 ({enabledGlobalUpstreams.length})
                      </span>
                      <span
                        title={formatTokensTooltip(globalEnabledTokens, '全局常驻约')}
                        className="shrink-0 font-mono font-semibold tabular-nums text-foreground"
                      >
                        {formatTokensK(globalEnabledTokens)}
                      </span>
                    </div>

                    {enabledGlobalRanked.length === 0 ? (
                      <div className="py-2 text-center text-[0.71875rem] text-ink-3">暂无占用</div>
                    ) : (
                      <div className="max-h-[208px] space-y-1.5 overflow-y-auto pr-0.5">
                        {enabledGlobalRanked.map((u) => {
                          const tk = u.estimatedTokens ?? 0;
                          const pct = Math.min(100, Math.round((tk / maxGlobalTokens) * 100));
                          const isHigh = tk >= SERVICE_TOKEN_WARN_THRESHOLD;
                          const health = resolveUpstreamHealth(u);
                          return (
                            <button
                              key={`global/${u.name}`}
                              type="button"
                              onClick={() => {
                                setTokenPopoverOpen(false);
                                onOpenUpstream(u.scope, u.name);
                              }}
                              className="group flex w-full flex-col gap-1 rounded-[6px] px-1 py-0.5 text-left transition-colors hover:bg-surface-hover/70 cursor-pointer"
                            >
                              <div className="flex items-center justify-between gap-2 text-[0.75rem]">
                                <span className="inline-flex min-w-0 items-center gap-1.5">
                                  <span
                                    className={cn(
                                      'size-[6px] shrink-0 rounded-full',
                                      getHealthDotClass(health),
                                    )}
                                  />
                                  <span className="truncate font-medium text-foreground">
                                    {u.title || u.name}
                                  </span>
                                </span>
                                <span
                                  title={formatTokensTooltip(tk)}
                                  className={cn(
                                    'shrink-0 font-mono text-[0.71875rem] tabular-nums',
                                    isHigh
                                      ? 'font-medium text-amber-700 dark:text-amber-300'
                                      : 'text-ink-2',
                                  )}
                                >
                                  {formatTokensK(tk)}
                                </span>
                              </div>
                              <div className="h-[3px] w-full overflow-hidden rounded-[3px] bg-secondary">
                                <div
                                  className={cn(
                                    'h-full rounded-[3px]',
                                    isHigh ? 'bg-amber-500/85' : 'bg-foreground',
                                  )}
                                  style={{ width: `${Math.max(4, pct)}%` }}
                                />
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* 段落二：项目按需 */}
                  {enabledProjectRanked.length > 0 && (
                    <div className="mt-2.5 border-t border-border pt-2.5">
                      <div className="mb-1.5 flex items-center justify-between gap-2 text-[0.6875rem]">
                        <span className="font-medium text-ink-3">项目按需</span>
                        <span
                          title={formatTokensTooltip(projectEnabledTokens, '项目按需约')}
                          className="shrink-0 font-mono font-medium tabular-nums text-ink-2"
                        >
                          {formatTokensK(projectEnabledTokens)}
                        </span>
                      </div>
                      <div className="max-h-[136px] space-y-1.5 overflow-y-auto pr-0.5">
                        {enabledProjectRanked.map((u) => {
                          const tk = u.estimatedTokens ?? 0;
                          const pct = Math.min(100, Math.round((tk / maxProjectTokens) * 100));
                          const health = resolveUpstreamHealth(u);
                          const projMeta = projectMetaMap.get(u.scope);
                          const projTagStyle = resolveProjectTagStyle(projMeta?.color, isDark);
                          return (
                            <button
                              key={`${u.scope}/${u.name}`}
                              type="button"
                              onClick={() => {
                                setTokenPopoverOpen(false);
                                onOpenUpstream(u.scope, u.name);
                              }}
                              className="group flex w-full flex-col gap-1 rounded-[6px] px-1 py-0.5 text-left transition-colors hover:bg-surface-hover/70 cursor-pointer"
                            >
                              <div className="flex items-center justify-between gap-2 text-[0.75rem]">
                                <span className="inline-flex min-w-0 items-center gap-1.5">
                                  <span
                                    className={cn(
                                      'size-[6px] shrink-0 rounded-full',
                                      getHealthDotClass(health),
                                    )}
                                  />
                                  <span className="truncate font-normal text-ink-2 group-hover:text-foreground">
                                    {u.title || u.name}
                                  </span>
                                  <span
                                    className="inline-flex max-w-[84px] shrink-0 items-center gap-1 rounded-[4px] border px-1 py-0 text-[0.59375rem] font-medium"
                                    style={{
                                      backgroundColor: projTagStyle.backgroundColor,
                                      borderColor: projTagStyle.borderColor,
                                      color: projTagStyle.color,
                                    }}
                                  >
                                    <span
                                      className="size-[4px] shrink-0 rounded-full"
                                      style={{ backgroundColor: projTagStyle.hex }}
                                    />
                                    <span className="truncate">{projMeta?.name || u.scope}</span>
                                  </span>
                                </span>
                                <span
                                  title={formatTokensTooltip(tk)}
                                  className="shrink-0 font-mono text-[0.71875rem] tabular-nums text-ink-3"
                                >
                                  {formatTokensK(tk)}
                                </span>
                              </div>
                              <div className="h-[3px] w-full overflow-hidden rounded-[3px] bg-secondary">
                                <div
                                  className="h-full rounded-[3px] bg-ink-3/40"
                                  style={{ width: `${Math.max(4, pct)}%` }}
                                />
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {zeroTokenUpstreams.length > 0 && (
                    <div className="mt-2.5 border-t border-border pt-2">
                      <button
                        type="button"
                        onClick={() => setShowZeroTokenRows((v) => !v)}
                        className="inline-flex items-center gap-1 px-1 text-[0.6875rem] text-ink-3 transition-colors hover:text-foreground cursor-pointer"
                      >
                        <CaretRight
                          weight="bold"
                          className={cn(
                            'size-2.5 transition-transform',
                            showZeroTokenRows && 'rotate-90',
                          )}
                        />
                        <span>
                          {showZeroTokenRows
                            ? `收起其余 ${zeroTokenUpstreams.length} 项 (~0k)`
                            : `其余 ${zeroTokenUpstreams.length} 项 (~0k)`}
                        </span>
                      </button>
                      {showZeroTokenRows && (
                        <div className="mt-1 max-h-[120px] space-y-1 overflow-y-auto pl-2">
                          {zeroTokenUpstreams.map((u) => {
                            const health = resolveUpstreamHealth(u);
                            return (
                              <button
                                key={`zero-${u.scope}/${u.name}`}
                                type="button"
                                onClick={() => {
                                  setTokenPopoverOpen(false);
                                  onOpenUpstream(u.scope, u.name);
                                }}
                                className="flex w-full items-center justify-between gap-2 rounded-[5px] px-1.5 py-1 text-left text-[0.71875rem] text-ink-3 transition-colors hover:bg-surface-hover/70 hover:text-foreground cursor-pointer"
                              >
                                <span className="inline-flex min-w-0 items-center gap-1.5">
                                  <span
                                    className={cn(
                                      'size-[6px] shrink-0 rounded-full',
                                      getHealthDotClass(health),
                                    )}
                                  />
                                  <span className="truncate">{u.title || u.name}</span>
                                </span>
                                <span className="shrink-0 font-mono text-[0.6875rem]">
                                  {health === 'unprobed'
                                    ? '待连接'
                                    : health === 'offline'
                                      ? '离线'
                                      : '~0k'}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {(onlineClientCount > 0 || data.onlineSessions > 0) && (
            <>
              <span
                aria-hidden="true"
                className="hidden h-3.5 w-px shrink-0 bg-border xl:inline-block"
              />
              <span className="hidden shrink-0 whitespace-nowrap text-[0.75rem] tabular-nums text-ink-3 xl:inline">
                {onlineClientCount} 客户端 · {data.onlineSessions} 会话
              </span>
            </>
          )}

          {offlineUpstreams.length > 0 && (
            <button
              type="button"
              onClick={() => {
                const first = offlineUpstreams[0];
                if (first) onOpenUpstream(first.scope, first.name);
              }}
              className="inline-flex max-w-[220px] shrink-0 items-center gap-1 text-[0.75rem] font-medium tabular-nums text-[#ea580c] transition-opacity hover:opacity-80 dark:text-orange-400 cursor-pointer"
            >
              <span className="truncate">
                •{' '}
                {offlineUpstreams.length === 1
                  ? `${offlineUpstreams[0].title || offlineUpstreams[0].name} 离线`
                  : `${offlineUpstreams.length} 项离线`}{' '}
                ›
              </span>
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
          {(offlineRemoteCount > 0 || recheckingOffline) && (
            <Button
              size="xs"
              variant="outline"
              disabled={recheckingOffline}
              onClick={() => void handleRecheckOffline()}
            >
              <ArrowsClockwise className={cn('size-3', recheckingOffline && 'animate-spin')} />
              <span className="tabular-nums">
                {recheckingOffline ? '重检中…' : `重检离线 (${offlineRemoteCount})`}
              </span>
            </Button>
          )}
          <Button size="xs" onClick={openAddSheet}>
            <Plus weight="bold" className="size-3" />
            添加服务
          </Button>
        </div>
      </section>

      {/* 存在未关闭异常或未登记项目时显示待处理条 */}
      {visiblePendingCount > 0 && renderPendingStrip()}

      {/* 实时路由画布 */}
      <SectionErrorBoundary title="路由拓扑视图">
        <RouteTopology
          clients={data.activeClients || []}
          servers={data.servers || []}
          upstreams={upstreams}
          projects={data.projects || []}
          entryTokens={data.entryTokens || []}
          mcpBaseUrl={data.mcpBaseUrl}
          recentCall={data.recentCall}
          onRefresh={onRefresh}
          onSubscribeGatewayEvent={onSubscribeGatewayEvent}
          onNavigateTab={onNavigateTab}
          onOpenUpstream={onOpenUpstream}
        />
      </SectionErrorBoundary>

      {/* 非对称双栏桌面 Bento */}
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[1.35fr_1fr]">
        {/* 左栏：托管服务 */}
        <OverviewSectionCard
          title="托管服务"
          right={
            <span className="text-[0.75rem] tabular-nums text-ink-3">
              {enabledUpstreams.length} / {upstreams.length} 启用
            </span>
          }
        >
          <div>
            {groupedUpstreams.map((group, groupIndex) => (
              <div
                key={group.key}
                data-scope-group={group.scope}
                className={cn(groupIndex > 0 && 'border-t border-border/70')}
              >
                {group.showHeader && (
                  <div className="flex items-center justify-between gap-2 px-4 pt-2 pb-1 select-none">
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

                {group.items.map((u, itemIndex) => {
                  const key = `${u.scope}/${u.name}`;
                  const endpoint = formatUpstreamEndpoint({
                    transport: u.transport,
                    command: u.definition.command,
                    args: u.definition.args,
                    url: u.definition.url,
                  });
                  const failureItem = pending.failedInstances?.find(
                    (f) => f.scope === u.scope && f.name === u.name,
                  );
                  const health = resolveUpstreamHealth(u);
                  const effStatus: UpstreamStatus = u.enabled ? u.status : 'disabled';
                  const statusMeta = getUpstreamStatusMeta(effStatus, u.transport, u.managed);
                  const isOffline = health === 'offline';
                  const srvTokens = u.estimatedTokens ?? 0;
                  const errorTip = failureItem ? (
                    <UpstreamFailureTooltipContent failure={failureItem} />
                  ) : (
                    statusMeta.tip
                  );

                  return (
                    <ContextMenu key={key}>
                      <ContextMenuTrigger>
                        <div
                          onClick={() => onOpenUpstream(u.scope, u.name)}
                          className={cn(
                            'flex items-center justify-between gap-3 px-4 py-2 transition-colors hover:bg-card-subtle cursor-pointer',
                            itemIndex > 0 && 'border-t border-border/50',
                            !u.enabled && 'opacity-50',
                          )}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <UpstreamIcon
                              icon={u.icon ?? u.definition.icon}
                              size="xs"
                              className="size-6 rounded-[6px]"
                            />
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate text-[0.8125rem] font-normal leading-snug text-foreground">
                                {u.title || u.name}
                              </span>
                              <span
                                role="img"
                                title={statusMeta.label}
                                aria-label={statusMeta.label}
                                className={cn(
                                  'size-[6px] shrink-0 rounded-full',
                                  statusMeta.dotClass,
                                )}
                              />
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            {health === 'disabled' ? (
                              <span className="text-[0.71875rem] text-ink-3">已停用</span>
                            ) : health === 'unprobed' ? (
                              <span className="text-[0.71875rem] text-ink-3">待连接</span>
                            ) : isOffline ? (
                              <Tooltip content={errorTip} side="top" sideOffset={6}>
                                <span
                                  onClick={(e) => e.stopPropagation()}
                                  className="text-[0.71875rem] font-medium text-[#ea580c] dark:text-orange-400 cursor-help"
                                >
                                  离线
                                </span>
                              </Tooltip>
                            ) : (
                              <span
                                title={formatTokensTooltip(srvTokens)}
                                className="text-[0.71875rem] tabular-nums text-ink-3"
                              >
                                {u.exposedTools} 工具 ·{' '}
                                <span
                                  className={cn(
                                    'font-mono',
                                    u.enabled &&
                                      srvTokens >= SERVICE_TOKEN_WARN_THRESHOLD &&
                                      'font-medium text-amber-700 dark:text-amber-300',
                                  )}
                                >
                                  {formatTokensK(srvTokens)}
                                </span>
                              </span>
                            )}
                            <CaretRight className="size-3 text-ink-3/70" />
                          </div>
                        </div>
                      </ContextMenuTrigger>
                      <ContextMenuContent>
                        <ContextMenuLabel>{u.title || u.name}</ContextMenuLabel>
                        <ContextMenuItem onSelect={() => onOpenUpstream(u.scope, u.name)}>
                          <PencilSimple className="size-3.5" />
                          查看详情与工具列表
                        </ContextMenuItem>
                        <ContextMenuItem onSelect={() => void handleQuickProbe(u.scope, u.name)}>
                          <Lightning weight="regular" className="size-3.5" />
                          立即测试连接
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                        <ContextMenuItem
                          disabled={!endpoint}
                          onSelect={() => void copyWithToast(endpoint, '已复制服务连接端点')}
                        >
                          <Copy className="size-3.5" />
                          复制连接端点
                        </ContextMenuItem>
                      </ContextMenuContent>
                    </ContextMenu>
                  );
                })}
              </div>
            ))}
          </div>
        </OverviewSectionCard>

        {/* 右栏：项目管理与已接入客户端 */}
        <div className="space-y-4">
          <OverviewSectionCard
            title="项目管理"
            right={<OverviewCardLink label="管理" onClick={() => onNavigateTab('projects')} />}
          >
            <div className="divide-y divide-border">
              {data.projects.map((proj) => {
                const trimmedNote = proj.note?.trim() || '';
                const tagStyle = resolveProjectTagStyle(proj.color, isDark);
                const projExclusive = upstreams.filter((u) => u.scope === proj.id);
                const allExclusiveDisabled =
                  projExclusive.length > 0 && projExclusive.every((u) => !u.enabled);
                const projExclusiveTools = projExclusive.reduce(
                  (sum, u) => sum + (u.enabled ? u.exposedTools : 0),
                  0,
                );
                const hasUnprobedExclusive =
                  projExclusive.length > 0 &&
                  projExclusiveTools === 0 &&
                  projExclusive.some((u) => resolveUpstreamHealth(u) === 'unprobed');
                const showIdTag = proj.name.trim().toLowerCase() !== proj.id.trim().toLowerCase();
                const rightSummary =
                  projExclusive.length === 0
                    ? '0 服务'
                    : allExclusiveDisabled
                      ? `${projExclusive.length} 服务 · 已停用`
                      : hasUnprobedExclusive
                        ? `${projExclusive.length} 服务 · 待连接`
                        : `${projExclusive.length} 服务 · ${projExclusiveTools} 工具`;

                return (
                  <div
                    key={proj.id}
                    onClick={() => onNavigateTab('projects', proj.id)}
                    className="flex items-center justify-between gap-3 px-[15px] py-[11px] transition-colors hover:bg-card-subtle cursor-pointer"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className="size-2 shrink-0 rounded-full"
                          style={{ backgroundColor: tagStyle.hex }}
                        />
                        <span
                          className={cn(
                            'truncate text-[0.8125rem] font-normal text-foreground',
                            trimmedNote && 'shrink-0 max-w-[45%]',
                          )}
                        >
                          {proj.name}
                        </span>
                        {showIdTag && (
                          <span
                            className="shrink-0 rounded-[5px] border px-1.5 py-[1px] text-[0.65625rem] font-medium"
                            style={{
                              backgroundColor: tagStyle.backgroundColor,
                              borderColor: tagStyle.borderColor,
                              color: tagStyle.color,
                            }}
                          >
                            {proj.id}
                          </span>
                        )}
                        {trimmedNote && (
                          <>
                            <span className="shrink-0 text-[0.6875rem] text-ink-3/70">·</span>
                            <span
                              title={trimmedNote}
                              className="min-w-0 truncate text-[0.71875rem] text-ink-2"
                            >
                              {trimmedNote}
                            </span>
                          </>
                        )}
                      </div>
                      <div
                        title={proj.root}
                        className="mt-0.5 truncate font-mono text-[0.6875rem] text-ink-3"
                      >
                        {proj.root}
                      </div>
                    </div>
                    <span className="shrink-0 text-[0.71875rem] font-medium tabular-nums text-ink-2">
                      {rightSummary}
                    </span>
                  </div>
                );
              })}

              {data.projects.length === 0 && (
                <div className="flex items-center justify-between px-[15px] py-3.5 text-[0.75rem] text-ink-3">
                  <span>暂未添加独立项目</span>
                  <Button size="xs" variant="outline" onClick={() => onNavigateTab('projects')}>
                    添加项目
                  </Button>
                </div>
              )}
            </div>
          </OverviewSectionCard>

          <OverviewClientsCard
            entryTokens={data.entryTokens || []}
            activeClients={data.activeClients || []}
            onNavigateTokens={() => onNavigateTab('tokens')}
          />
        </div>
      </div>

      {renderAddSheet()}
      {renderRegisterDialog()}
    </div>
  );

  function renderDismissButton(pendingKey: string, tone: 'default' | 'destructive' = 'default') {
    return (
      <Tooltip content="关闭提醒" side="top" sideOffset={6}>
        <button
          type="button"
          aria-label="关闭提醒"
          onClick={() => handleDismissPending(pendingKey)}
          className={cn(
            'press inline-flex size-6.5 shrink-0 items-center justify-center rounded-[6px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
            tone === 'destructive'
              ? 'text-destructive/75 hover:bg-destructive/12 hover:text-destructive'
              : 'text-ink-3 hover:bg-surface-hover hover:text-foreground',
          )}
        >
          <X className="size-3.5" />
        </button>
      </Tooltip>
    );
  }

  function renderPendingStrip() {
    return (
      <section className="divide-y divide-border overflow-hidden rounded-[11px] border border-amber-500/25 bg-card">
        {activePending.compatibilityNotices.map((notice) => (
          <div
            key={`compat-${notice}`}
            className="flex items-center gap-2 bg-amber-500/8 px-4 py-2.5 text-[0.75rem] text-foreground"
          >
            <Badge variant="warning" dot className="shrink-0">
              只读保护
            </Badge>
            <span className="min-w-0 truncate">{notice}</span>
          </div>
        ))}

        {visibleReloadErrors.map((err) => (
          <div
            key={`re-${err}`}
            className="flex items-center justify-between gap-3 bg-destructive/5 px-4 py-2.5 text-[0.75rem] text-destructive"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <XCircle weight="fill" className="size-4 shrink-0" />
              <Tooltip
                content={
                  <div className="break-all font-mono text-[0.6875rem]">
                    配置热加载校验失败（已保留旧配置运行）：{err}
                  </div>
                }
                side="bottom"
                align="start"
                sideOffset={6}
              >
                <span className="min-w-0 truncate cursor-help">
                  配置热加载校验失败（已保留旧配置运行）：{err}
                </span>
              </Tooltip>
            </div>
            {renderDismissButton(getReloadErrorKey(err), 'destructive')}
          </div>
        ))}

        {visibleUnregisteredProjects.map((item) => (
          <div
            key={`up-${item.detail}`}
            className="flex items-center justify-between gap-3 px-4 py-2.5 text-[0.78125rem]"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Badge variant="warning" dot className="shrink-0">
                未登记项目
              </Badge>
              <span className="truncate font-semibold text-foreground">{item.detail}</span>
              <Badge variant="secondary" className="shrink-0 tabular-nums">
                {item.count} 次
              </Badge>
              <span className="shrink-0 text-[0.71875rem] tabular-nums text-ink-3">
                最近 {formatTime(item.lastTs)}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                size="xs"
                onClick={() => {
                  setRegModalId(item.detail);
                  setRegName('');
                  setRegRoot('');
                  setRegRootError(null);
                  setRegNote('');
                  setRegColor(nextAvailableRouteColor((data?.projects || []).map((p) => p.color)));
                }}
              >
                <Plus weight="bold" className="size-3" />
                一键添加
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={ignoringProjectId === item.detail}
                onClick={async () => {
                  if (ignoringProjectId) return;
                  setIgnoringProjectId(item.detail);
                  try {
                    await clearRejectedItem({
                      kind: 'unregistered_project',
                      detail: item.detail,
                    });
                    appToast.neutral(`已忽略未登记项目 ${item.detail}`);
                    onRefresh();
                  } catch (err: unknown) {
                    appToast.error('忽略未登记项目失败', getErrorMessage(err));
                  } finally {
                    setIgnoringProjectId(null);
                  }
                }}
              >
                忽略
              </Button>
              {renderDismissButton(getUnregisteredProjectKey(item.detail))}
            </div>
          </div>
        ))}

        {visibleFailedInstances.map((f) => {
          const statusKey: UpstreamStatus = f.kind === 'exited' ? 'exited' : 'failed';
          const matched = upstreams.find((u) => u.scope === f.scope && u.name === f.name);
          const transport = f.transport ?? matched?.transport;
          const failMeta = getUpstreamStatusMeta(statusKey, transport, matched?.managed);
          const failInfo = formatConnectionError(f.message);
          return (
            <div
              key={`fl-${f.scope}-${f.name}`}
              className="flex items-center justify-between gap-3 px-4 py-2.5 text-[0.78125rem]"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <Badge variant={failMeta.variant} dot className="shrink-0">
                  {failMeta.label}
                </Badge>
                <span className="shrink-0 font-semibold text-foreground">{f.name}</span>
                <Tooltip
                  content={<UpstreamFailureTooltipContent failure={f} />}
                  side="bottom"
                  align="start"
                  sideOffset={6}
                >
                  <span className="min-w-0 truncate font-mono text-[0.71875rem] text-ink-3 cursor-help">
                    {failInfo.summary}
                  </span>
                </Tooltip>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button variant="ghost" size="xs" onClick={() => onOpenUpstream(f.scope, f.name)}>
                  排查详情 <ArrowRight className="size-3" />
                </Button>
                {renderDismissButton(getFailedInstanceKey(f.scope, f.name))}
              </div>
            </div>
          );
        })}
      </section>
    );
  }

  function renderAddSheet() {
    if (!addSheetMounted && !addSheetOpen) return null;
    return (
      <Suspense fallback={null}>
        <LazyUpstreamSheet
          open={addSheetOpen}
          onOpenChange={setAddSheetOpen}
          detail={null}
          defaultScope="global"
          projects={projectIds}
          onSaved={onRefresh}
        />
      </Suspense>
    );
  }

  function renderRegisterDialog() {
    if (!regModalId) return null;
    const closeRegisterDialog = () => {
      if (regTimerRef.current) {
        clearTimeout(regTimerRef.current);
        regTimerRef.current = null;
      }
      registeringRef.current = false;
      setRegState('idle');
      setRegModalId(null);
    };
    return (
      <Dialog open onOpenChange={(o) => !o && closeRegisterDialog()}>
        <DialogContent className="w-[min(92vw,468px)] max-w-[468px] overflow-visible">
          <DialogHeader>
            <DialogTitle>添加项目 · {regModalId}</DialogTitle>
            <DialogDescription>
              保存至 <code className="font-mono">projects/{regModalId}.json</code>
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-1">
            <div className="space-y-1.5">
              <Label>显示名称</Label>
              <Input
                value={regName}
                onChange={(e) => setRegName(e.target.value)}
                placeholder={`选填，留空默认使用 ${regModalId || '项目 ID'}`}
              />
            </div>
            <div className="space-y-1.5">
              <Label required>项目根目录</Label>
              <ProjectRootInput
                value={regRoot}
                error={Boolean(regRootError)}
                onChange={(nextRoot) => {
                  setRegRoot(nextRoot);
                  if (regRootError) setRegRootError(null);
                }}
                placeholder="如 D:/Projects/my-app"
              />
              <FieldError message={regRootError} />
            </div>
            <div className="space-y-1.5">
              <Label>备注</Label>
              <Input
                value={regNote}
                onChange={(e) => setRegNote(e.target.value)}
                placeholder="选填，仅界面展示，不下发给 AI"
              />
            </div>
            <div className="space-y-1.5">
              <Suspense fallback={null}>
                <div className="flex items-center justify-between gap-2">
                  <Label>路由色标</Label>
                  <LazyRouteColorPreviewTag
                    color={regColor}
                    label={`项目 · ${regName.trim() || regModalId || '示例'}`}
                  />
                </div>
                <LazyRouteColorPicker value={regColor} onChange={setRegColor} />
              </Suspense>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={closeRegisterDialog}>
              取消
            </Button>
            <StatefulButton
              size="sm"
              state={regState}
              loadingText="添加中"
              successText="已添加"
              errorText="重试"
              onClick={() => void handleQuickRegisterProject()}
            >
              保存并进入项目
            </StatefulButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
}
