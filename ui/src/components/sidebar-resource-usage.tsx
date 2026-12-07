import { CaretUp, Cpu, Moon } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Tooltip } from '@/components/motion/tooltip';
import { Button } from '@/components/ui/button';
import { OVERLAY_ENTER_TRANSITION, OVERLAY_EXIT_TRANSITION } from '@/components/ui/overlays';
import { UpstreamIcon } from '@/components/upstream-icon';
import { ZevanGlyph } from '@/components/zevan-glyph';
import {
  fetchRuntimeMemory,
  type OverviewResponse,
  type RuntimeMemoryResponse,
  sleepAllUpstreams,
  sleepUpstream,
  type UpstreamSummary,
} from '@/lib/api';
import {
  formatMemoryBytes,
  getErrorMessage,
  type MemoryUsageLevel,
  resolveMemoryUsageLevel,
} from '@/lib/format';
import { type Layer, openLayer, ownsEscape } from '@/lib/layers';
import { resolveProjectTagStyle } from '@/lib/palette';
import { useTheme } from '@/lib/theme';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export interface ResourceUsageChild {
  // 服务作用域
  scope: string;
  // 服务原始名称
  name: string;
  // 服务展示名称
  displayName: string;
  // 服务图标配置
  icon: string | null;
  // 所属项目名称
  projectName: string | null;
  // 所属项目色标
  projectColor: string | null;
  // 子进程 PID
  pid: number | null;
  // 托管容器名称
  containerName: string | null;
  // Compose 编排项目名
  composeProject: string | null;
  // 是否为 Docker Compose 多容器栈
  isCompose: boolean;
  // 子进程常驻内存字节数
  memoryBytes: number | null;
  // 是否处于唤醒过渡态
  starting: boolean;
}

export interface ResourceUsageSummary {
  // 网关主进程常驻内存字节数
  selfMemoryBytes: number | null;
  // 运行中或唤醒中的托管与 STDIO 子项
  children: ResourceUsageChild[];
  // 主进程与全部子项的合并总内存字节数
  totalMemoryBytes: number | null;
}

/** 筛选运行中托管或 STDIO 子进程并汇总总内存占用 */
export function buildResourceUsageSummary(
  overview: OverviewResponse | null,
  upstreams: UpstreamSummary[],
  liveMemory?: RuntimeMemoryResponse | null,
): ResourceUsageSummary {
  const projectMap = new Map<string, { name: string; color: string | null }>();
  for (const proj of overview?.projects || []) {
    projectMap.set(proj.id, { name: proj.name || proj.id, color: proj.color ?? null });
  }

  const liveServiceMemMap = new Map<string, number | null>();
  if (liveMemory) {
    for (const item of liveMemory.services) {
      liveServiceMemMap.set(`${item.scope}/${item.name}`, item.memoryBytes ?? null);
    }
  }

  const rawSelf = liveMemory ? liveMemory.selfMemoryBytes : overview?.selfMemoryBytes;
  const selfMemoryBytes =
    rawSelf != null && Number.isFinite(rawSelf) && rawSelf >= 0 ? rawSelf : null;

  const children: ResourceUsageChild[] = [];
  for (const u of upstreams) {
    if (!u.enabled) continue;
    const isStdio = u.transport === 'stdio';
    const isManaged = !isStdio && Boolean(u.managed || u.definition.managed?.enabled);
    if (!isStdio && !isManaged) continue;

    const state = u.lifecycle?.state;
    const isRunning =
      u.status === 'running' ||
      u.status === 'starting' ||
      state === 'running' ||
      state === 'starting';
    if (!isRunning) continue;

    const svcKey = `${u.scope}/${u.name}`;
    const rawMem = liveServiceMemMap.has(svcKey)
      ? liveServiceMemMap.get(svcKey)
      : u.lifecycle?.memoryBytes;
    const memoryBytes = rawMem != null && Number.isFinite(rawMem) && rawMem >= 0 ? rawMem : null;
    const projMeta = u.scope !== 'global' ? projectMap.get(u.scope) : undefined;
    const isCompose =
      isManaged &&
      u.definition.managed?.runtime === 'docker' &&
      u.definition.managed.docker?.mode === 'compose';
    const composeProject = isCompose
      ? (u.lifecycle?.composeProject ?? u.definition.managed?.docker?.composeProject ?? null)
      : null;

    children.push({
      scope: u.scope,
      name: u.name,
      displayName: u.title || u.name,
      icon: u.icon ?? u.definition.icon ?? null,
      projectName: u.scope !== 'global' ? projMeta?.name || u.scope : null,
      projectColor: u.scope !== 'global' ? (projMeta?.color ?? null) : null,
      pid: u.lifecycle?.pid ?? null,
      containerName: u.lifecycle?.containerName ?? null,
      composeProject,
      isCompose,
      memoryBytes,
      starting: u.status === 'starting' || state === 'starting',
    });
  }

  children.sort((a, b) => {
    if (a.memoryBytes != null && b.memoryBytes != null && a.memoryBytes !== b.memoryBytes) {
      return b.memoryBytes - a.memoryBytes;
    }
    if (a.memoryBytes != null && b.memoryBytes == null) return -1;
    if (a.memoryBytes == null && b.memoryBytes != null) return 1;
    const nameDiff = a.displayName.localeCompare(b.displayName, 'zh-CN');
    if (nameDiff !== 0) return nameDiff;
    return `${a.scope}/${a.name}`.localeCompare(`${b.scope}/${b.name}`);
  });

  const hasAnyMemory = selfMemoryBytes != null || children.some((c) => c.memoryBytes != null);
  const childTotal = children.reduce((acc, c) => acc + (c.memoryBytes ?? 0), 0);
  const totalMemoryBytes = hasAnyMemory ? (selfMemoryBytes ?? 0) + childTotal : null;

  return {
    selfMemoryBytes,
    children,
    totalMemoryBytes,
  };
}

interface SidebarResourceUsageProps {
  overview: OverviewResponse | null;
  upstreams: UpstreamSummary[];
  collapsed: boolean;
  onOpenUpstream: (scope: string, name: string) => void;
  onRefresh: () => void;
  onRefreshUsage?: () => void;
}

export const COLLAPSED_POPOVER_WIDTH_PX = 248;
export const POPOVER_REFRESH_INTERVAL_MS = 5000;
export const COLLAPSED_REFRESH_INTERVAL_MS = 15000;
const MIN_EXPANDED_POPOVER_WIDTH_PX = 180;
const POPOVER_GAP_PX = 8;
const VIEWPORT_PADDING_PX = 8;

export interface ResourcePopoverLayout {
  // 浮层左边缘像素坐标
  left: number;
  // 浮层底边缘像素坐标
  bottom: number;
  // 浮层宽度像素值
  width: number;
  // 动效缩放原点
  transformOrigin: string;
}

/** 按侧栏展开或收起态计算资源占用浮层位置与锁定宽度 */
export function computeResourcePopoverLayout(
  rect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width'>,
  viewport: { width: number; height: number },
  collapsed: boolean,
): ResourcePopoverLayout {
  const maxViewportWidth = Math.max(
    MIN_EXPANDED_POPOVER_WIDTH_PX,
    viewport.width - VIEWPORT_PADDING_PX * 2,
  );
  if (collapsed) {
    const width = Math.min(COLLAPSED_POPOVER_WIDTH_PX, maxViewportWidth);
    const maxLeft = Math.max(VIEWPORT_PADDING_PX, viewport.width - width - VIEWPORT_PADDING_PX);
    const left = Math.max(VIEWPORT_PADDING_PX, Math.min(rect.right + POPOVER_GAP_PX, maxLeft));
    const bottom = Math.max(VIEWPORT_PADDING_PX, viewport.height - rect.bottom);
    return { left, bottom, width, transformOrigin: 'bottom left' };
  }
  const width = Math.min(
    Math.max(MIN_EXPANDED_POPOVER_WIDTH_PX, Math.round(rect.width)),
    maxViewportWidth,
  );
  const maxLeft = Math.max(VIEWPORT_PADDING_PX, viewport.width - width - VIEWPORT_PADDING_PX);
  const left = Math.max(VIEWPORT_PADDING_PX, Math.min(rect.left, maxLeft));
  const bottom = Math.max(VIEWPORT_PADDING_PX, viewport.height - rect.top + POPOVER_GAP_PX);
  return { left, bottom, width, transformOrigin: 'bottom left' };
}

/** 返回内存占用档位对应的文字与圆点色阶类 */
export function getMemoryUsageToneClasses(level: MemoryUsageLevel): {
  textClass: string;
  dotClass: string;
} {
  switch (level) {
    case 'normal':
      return {
        textClass: 'text-emerald-600 dark:text-emerald-400',
        dotClass: 'bg-emerald-500',
      };
    case 'warn':
      return {
        textClass: 'text-amber-600 dark:text-amber-400',
        dotClass: 'bg-amber-500',
      };
    case 'high':
      return {
        textClass: 'text-rose-600 dark:text-rose-400',
        dotClass: 'bg-rose-500',
      };
    default:
      return {
        textClass: 'text-ink-3',
        dotClass: 'bg-ink-3/55',
      };
  }
}

/** 侧边栏底部全局进程内存汇总入口与明细浮层 */
export function SidebarResourceUsage({
  overview,
  upstreams,
  collapsed,
  onOpenUpstream,
  onRefresh,
  onRefreshUsage,
}: SidebarResourceUsageProps) {
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';
  const reduce = useReducedMotion();

  const [open, setOpen] = useState(false);
  const [liveMemory, setLiveMemory] = useState<RuntimeMemoryResponse | null>(null);
  const [sleepingKeys, setSleepingKeys] = useState<Record<string, boolean>>({});
  const [sleepingAll, setSleepingAll] = useState(false);
  const [anchorPos, setAnchorPos] = useState<ResourcePopoverLayout>({
    left: VIEWPORT_PADDING_PX,
    bottom: 56,
    width: 228,
    transformOrigin: 'bottom left',
  });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const pollingInFlightRef = useRef(false);
  const customUsageRefreshRef = useRef(onRefreshUsage);
  customUsageRefreshRef.current = onRefreshUsage;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 登录态清空或总览重置时清理实时内存快照，收起浮层保留最新读数
  useEffect(() => {
    if (!overview) {
      setLiveMemory(null);
    }
  }, [overview]);

  const pollRuntimeMemory = useCallback(() => {
    if (customUsageRefreshRef.current) {
      customUsageRefreshRef.current();
      return;
    }
    if (pollingInFlightRef.current) return;
    pollingInFlightRef.current = true;
    void fetchRuntimeMemory()
      .then((res) => {
        if (mountedRef.current) {
          setLiveMemory(res);
        }
      })
      .catch(() => {})
      .finally(() => {
        pollingInFlightRef.current = false;
      });
  }, []);

  const summary = useMemo(
    () => buildResourceUsageSummary(overview, upstreams, liveMemory),
    [overview, upstreams, liveMemory],
  );
  const runningCount = summary.children.length;
  const totalLabel =
    summary.totalMemoryBytes != null ? formatMemoryBytes(summary.totalMemoryBytes) : '—';
  const totalTone = getMemoryUsageToneClasses(
    resolveMemoryUsageLevel(summary.totalMemoryBytes, 'total'),
  );
  const selfTone = getMemoryUsageToneClasses(
    resolveMemoryUsageLevel(summary.selfMemoryBytes, 'process'),
  );

  const hasOverview = overview !== null;

  // 窗口可见且已认证时按展开 5s / 收起 15s 自动轮询轻量内存端点，切后台立即停表，回前台立刻拉取并恢复
  useEffect(() => {
    if (!hasOverview) return;
    const intervalMs = open ? POPOVER_REFRESH_INTERVAL_MS : COLLAPSED_REFRESH_INTERVAL_MS;
    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const startTimer = (immediate: boolean) => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        stopTimer();
        return;
      }
      if (timer !== null) return;
      if (immediate) {
        pollRuntimeMemory();
      }
      timer = setInterval(() => {
        pollRuntimeMemory();
      }, intervalMs);
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        stopTimer();
        return;
      }
      startTimer(true);
    };

    startTimer(open);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      stopTimer();
    };
  }, [hasOverview, open, pollRuntimeMemory]);

  const updatePopoverPosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    setAnchorPos(
      computeResourcePopoverLayout(
        rect,
        { width: window.innerWidth, height: window.innerHeight },
        collapsed,
      ),
    );
  }, [collapsed]);

  // 展开前同步对齐触发器宽度与坐标，避免首帧闪跳
  useLayoutEffect(() => {
    if (!open) return;
    updatePopoverPosition();
  }, [open, updatePopoverPosition]);

  // 打开浮层时接入全局层栈并监听外部点击、Escape 与尺寸变化
  useEffect(() => {
    if (!open) return;

    const layer: Layer = {
      contains: (target) =>
        Boolean(panelRef.current?.contains(target) || triggerRef.current?.contains(target)),
      escape: true,
    };
    const closeLayer = openLayer(layer);

    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ownsEscape(layer, e)) {
        e.preventDefault();
        setOpen(false);
      }
    };
    const onViewportChange = () => updatePopoverPosition();
    const ro =
      typeof ResizeObserver !== 'undefined' && triggerRef.current
        ? new ResizeObserver(onViewportChange)
        : null;
    if (ro && triggerRef.current) {
      ro.observe(triggerRef.current);
    }

    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      closeLayer();
      ro?.disconnect();
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, updatePopoverPosition]);

  const handleSleepOne = async (child: ResourceUsageChild) => {
    const key = `${child.scope}/${child.name}`;
    if (sleepingKeys[key] || sleepingAll) return;
    setSleepingKeys((prev) => ({ ...prev, [key]: true }));
    try {
      await sleepUpstream(child.scope, child.name);
      if (!mountedRef.current) return;
      appToast.success(`已休眠 ${child.displayName}`);
      onRefresh();
      pollRuntimeMemory();
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error(`休眠 ${child.displayName} 失败`, getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current) {
        setSleepingKeys((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    }
  };

  const handleSleepAll = async () => {
    if (sleepingAll || runningCount === 0) return;
    setSleepingAll(true);
    try {
      const res = await sleepAllUpstreams();
      if (!mountedRef.current) return;
      const totalSlept = res.sleptCount || 0;
      appToast.success(totalSlept > 0 ? `已休眠 ${totalSlept} 个运行中实例` : '暂无运行中实例');
      onRefresh();
      pollRuntimeMemory();
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error('全部休眠失败', getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current) {
        setSleepingAll(false);
      }
    }
  };

  const collapsedTooltip =
    summary.totalMemoryBytes != null
      ? runningCount > 0
        ? `资源占用 ${totalLabel} · ${runningCount} 子进程`
        : `资源占用 ${totalLabel}`
      : runningCount > 0
        ? `资源占用 · ${runningCount} 子进程`
        : '资源占用';

  const popoverNode =
    typeof document !== 'undefined'
      ? createPortal(
          <AnimatePresence>
            {open && (
              <motion.div
                key="sidebar-resource-usage-popover"
                ref={panelRef}
                role="dialog"
                aria-label="资源占用"
                initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.97, y: 4 }}
                animate={{
                  opacity: 1,
                  scale: 1,
                  y: 0,
                  transition: reduce ? { duration: 0 } : OVERLAY_ENTER_TRANSITION,
                }}
                exit={
                  reduce
                    ? { opacity: 0, transition: { duration: 0 } }
                    : { opacity: 0, scale: 0.97, y: 4, transition: OVERLAY_EXIT_TRANSITION }
                }
                style={{
                  left: `${anchorPos.left}px`,
                  bottom: `${anchorPos.bottom}px`,
                  width: `${anchorPos.width}px`,
                  transformOrigin: anchorPos.transformOrigin,
                }}
                className="fixed z-50 overflow-hidden rounded-[10px] border border-border-strong bg-popover text-popover-foreground shadow-[0_12px_32px_-8px_rgba(15,23,42,0.2)] dark:shadow-[0_14px_36px_-8px_rgba(0,0,0,0.62)]"
              >
                {/* 顶部标题与总计 */}
                <div className="flex items-center justify-between gap-2 border-b border-border px-2.5 py-2">
                  <span className="truncate text-[0.75rem] font-semibold text-foreground">
                    资源占用
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-[0.6875rem] tabular-nums text-ink-3">
                    <span>总计</span>
                    <span className={cn('font-mono font-semibold', totalTone.textClass)}>
                      {totalLabel}
                    </span>
                  </span>
                </div>

                {/* Zevan 本体主进程行 */}
                <div className="flex items-center justify-between gap-2 px-2.5 py-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="grid size-5.5 shrink-0 place-items-center rounded-[5px] bg-[linear-gradient(180deg,#27292e_0%,#111214_100%)] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.12)] dark:bg-none dark:bg-[#ffffff]">
                      <ZevanGlyph variant="adaptive" className="size-full" />
                    </div>
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-[0.75rem] font-semibold text-foreground">
                        Zevan
                      </span>
                      <span className="shrink-0 rounded-[4px] bg-secondary px-1 py-[1px] text-[0.625rem] font-medium text-ink-3">
                        本体
                      </span>
                    </div>
                  </div>
                  <span
                    className={cn(
                      'shrink-0 font-mono text-[0.71875rem] tabular-nums',
                      selfTone.textClass,
                    )}
                  >
                    {formatMemoryBytes(summary.selfMemoryBytes)}
                  </span>
                </div>

                {/* 运行中托管与 STDIO MCP 子项 */}
                <div className="border-t border-border p-1">
                  {runningCount === 0 ? (
                    <div className="px-2 py-2.5 text-center text-[0.71875rem] text-ink-3">
                      无运行中子进程
                    </div>
                  ) : (
                    <div className="max-h-[248px] space-y-0.5 overflow-y-auto">
                      {summary.children.map((child) => {
                        const key = `${child.scope}/${child.name}`;
                        const isBusy = Boolean(sleepingKeys[key]) || sleepingAll;
                        const childTone = getMemoryUsageToneClasses(
                          resolveMemoryUsageLevel(child.memoryBytes, 'process'),
                        );
                        const projStyle =
                          child.projectName != null
                            ? resolveProjectTagStyle(child.projectColor, isDark)
                            : null;
                        const subMeta = child.isCompose
                          ? child.composeProject
                            ? `Compose · ${child.composeProject}`
                            : 'Compose'
                          : child.containerName
                            ? `容器 ${child.containerName}`
                            : child.pid != null
                              ? `PID ${child.pid}`
                              : null;
                        const hasSecondaryMeta = Boolean(
                          (projStyle && child.projectName) || child.starting || subMeta,
                        );

                        return (
                          <div
                            key={key}
                            className="flex items-center justify-between gap-1.5 rounded-[6px] px-1.5 py-1.5 transition-colors hover:bg-surface-hover/70"
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setOpen(false);
                                onOpenUpstream(child.scope, child.name);
                              }}
                              className="flex min-w-0 flex-1 items-start gap-2 rounded-[5px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
                            >
                              <UpstreamIcon
                                icon={child.icon}
                                size="xs"
                                className="mt-0.5 size-5 shrink-0 rounded-[5px]"
                              />
                              <div className="min-w-0 flex-1">
                                <span className="block truncate text-[0.71875rem] leading-tight font-medium text-foreground">
                                  {child.displayName}
                                </span>
                                {hasSecondaryMeta && (
                                  <div className="mt-0.5 flex min-w-0 items-center gap-1">
                                    {projStyle && child.projectName && (
                                      <span
                                        className="inline-flex max-w-[72px] shrink-0 items-center gap-1 rounded-[4px] border px-1 py-0 text-[0.625rem] font-medium"
                                        style={{
                                          backgroundColor: projStyle.backgroundColor,
                                          borderColor: projStyle.borderColor,
                                          color: projStyle.color,
                                        }}
                                      >
                                        <span
                                          className="size-[4px] shrink-0 rounded-full"
                                          style={{ backgroundColor: projStyle.hex }}
                                        />
                                        <span className="truncate">{child.projectName}</span>
                                      </span>
                                    )}
                                    {child.starting && (
                                      <span className="shrink-0 text-[0.625rem] font-medium text-amber-700 dark:text-amber-300">
                                        启动中…
                                      </span>
                                    )}
                                    {subMeta && (
                                      <span className="min-w-0 truncate font-mono text-[0.625rem] text-ink-3">
                                        {subMeta}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                            </button>

                            <div className="flex shrink-0 items-center gap-1">
                              <span
                                className={cn(
                                  'font-mono text-[0.6875rem] tabular-nums',
                                  childTone.textClass,
                                )}
                              >
                                {formatMemoryBytes(child.memoryBytes)}
                              </span>
                              <Tooltip
                                content={
                                  sleepingKeys[key] ? '休眠中…' : `休眠 ${child.displayName}`
                                }
                                side="top"
                                sideOffset={5}
                              >
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  aria-label={`休眠 ${child.displayName}`}
                                  onClick={() => void handleSleepOne(child)}
                                  className="relative inline-flex size-6 shrink-0 items-center justify-center rounded-[5px] border border-border bg-card text-ink-2 transition-colors hover:border-border-strong hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:opacity-50 cursor-pointer after:content-[''] after:absolute after:-inset-1"
                                >
                                  <Moon className="size-3" />
                                </button>
                              </Tooltip>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* 底栏全部休眠操作 */}
                {runningCount > 0 && (
                  <div className="flex items-center justify-between gap-2 border-t border-border px-2.5 py-2">
                    <span className="truncate text-[0.6875rem] tabular-nums text-ink-3">
                      {runningCount} 运行中
                    </span>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={sleepingAll}
                      onClick={() => void handleSleepAll()}
                      className="h-6 shrink-0 rounded-[6px] px-2 text-[0.6875rem]"
                    >
                      <Moon className="size-3" />
                      <span>{sleepingAll ? '休眠中…' : '全部休眠'}</span>
                    </Button>
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )
      : null;

  return (
    <div className="shrink-0 border-t border-border/70 py-1.5" data-tauri-no-drag>
      {collapsed ? (
        <Tooltip content={collapsedTooltip} side="right" sideOffset={10} disabled={open}>
          <button
            ref={triggerRef}
            type="button"
            aria-label="资源占用"
            aria-expanded={open}
            aria-haspopup="dialog"
            onClick={() => setOpen((v) => !v)}
            className={cn(
              'relative grid h-8 w-full place-items-center rounded-[8px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35 cursor-pointer',
              open
                ? 'bg-sidebar-active text-foreground shadow-[var(--nav-shadow)]'
                : 'text-ink-2 hover:bg-sidebar-hover hover:text-foreground',
            )}
          >
            <Cpu weight={open ? 'fill' : 'regular'} className="size-4" />
            {(summary.totalMemoryBytes != null || runningCount > 0) && (
              <span
                aria-hidden="true"
                className={cn(
                  'absolute top-1.5 right-2.5 size-[6px] rounded-full ring-2 ring-frame',
                  totalTone.dotClass,
                )}
              />
            )}
          </button>
        </Tooltip>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => setOpen((v) => !v)}
          className={cn(
            'group flex h-8 w-full items-center justify-between gap-2 rounded-[8px] px-2 text-[0.75rem] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35 cursor-pointer',
            open
              ? 'bg-sidebar-active text-foreground shadow-[var(--nav-shadow)]'
              : 'text-ink-2 hover:bg-sidebar-hover hover:text-foreground',
          )}
        >
          <span className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className={cn('size-[6px] shrink-0 rounded-full', totalTone.dotClass)}
            />
            <span className="truncate font-medium">资源占用</span>
          </span>
          <span className="flex shrink-0 items-center gap-1">
            <span
              className={cn(
                'font-mono text-[0.71875rem] font-medium tabular-nums',
                totalTone.textClass,
              )}
            >
              {totalLabel}
            </span>
            <CaretUp
              weight="bold"
              className={cn(
                'size-2.5 shrink-0 text-ink-3 transition-transform',
                open && 'rotate-180',
              )}
            />
          </span>
        </button>
      )}
      {popoverNode}
    </div>
  );
}
