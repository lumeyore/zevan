import {
  Desktop,
  DownloadSimple,
  FolderSimple,
  GearSix,
  Key,
  ListBullets,
  MagnifyingGlass,
  Moon as PhosphorMoon,
  Sun as PhosphorSun,
  PlugsConnected,
  SidebarSimple,
  SquaresFour,
} from '@phosphor-icons/react';
import {
  FolderKanban,
  Import,
  KeyRound,
  LayoutGrid,
  ListFilter,
  Copy as LucideCopy,
  Monitor,
  Moon,
  Plug,
  RefreshCw,
  Settings,
  Sun,
} from 'lucide-react';
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from 'motion/react';
import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { InfoTooltip } from '@/components/info-tooltip';
import { type CommandItem, CommandPalette } from '@/components/motion/command-palette';
import { Tooltip, TooltipProvider } from '@/components/motion/tooltip';
import { ThemeSegmented } from '@/components/theme-segmented';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import {
  APP_MAIN_OVERLAY_HOST_ID,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { WindowControls } from '@/components/window-controls';
import { type NavTab, ZevanGlyph } from '@/components/zevan-glyph';
import {
  apiRequest,
  type GatewayEvent,
  getAdminToken,
  type OverviewResponse,
  type SettingsResponse,
  setAdminToken,
  subscribeGatewayEvents,
  UnauthorizedError,
  type UpstreamSummary,
} from '@/lib/api';
import {
  checkAppUpdate,
  hasAutoCheckedAppUpdate,
  isTauriDesktop,
  markAutoCheckedAppUpdate,
  toggleMaximizeDesktopWindow,
} from '@/lib/tauri';
import { type ThemeMode, useTheme } from '@/lib/theme';
import { copyWithToast, ToastHost } from '@/lib/toast';
import { countActiveOverviewPending } from '@/lib/upstream-alerts';
import { cn } from '@/lib/utils';
import { CallsPage } from '@/pages/calls-page';
import { ImportPage } from '@/pages/import-page';
import { OverviewPage } from '@/pages/overview-page';
import { ProjectsPage } from '@/pages/projects-page';
import { SettingsPage } from '@/pages/settings-page';
import { TokensPage } from '@/pages/tokens-page';
import { UpstreamsPage } from '@/pages/upstreams-page';

const SIDEBAR_STORAGE_KEY = 'zevan_sidebar_collapsed';
const SIDEBAR_EXPANDED_WIDTH = '12.75rem';
const SIDEBAR_COLLAPSED_WIDTH = '3.5rem';
const HEADER_HEIGHT = '2.75rem';

const NEXT_THEME_MODE: Record<ThemeMode, ThemeMode> = {
  light: 'dark',
  dark: 'system',
  system: 'light',
};

const THEME_MODE_LABELS: Record<ThemeMode, string> = {
  light: '亮色',
  dark: '暗色',
  system: '跟随系统',
};

export function App() {
  const { mode, setMode } = useTheme();
  const reduce = useReducedMotion();
  const inTauri = isTauriDesktop();

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [tab, setTab] = useState<NavTab>('overview');
  const [hoveredTab, setHoveredTab] = useState<NavTab | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [focusUpstream, setFocusUpstream] = useState<{ scope: string; name: string } | null>(null);

  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [upstreamsIndex, setUpstreamsIndex] = useState<UpstreamSummary[]>([]);
  const [refreshSeq, setRefreshSeq] = useState(0);
  // 记录最新总览拉取序号
  const fetchSeqRef = useRef(0);
  // 共享全局事件流订阅列表
  const gatewayListenersRef = useRef<Set<(ev: GatewayEvent) => void>>(new Set());
  const probeRefreshTimerRef = useRef<number | null>(null);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [tokenDialogOpen, setTokenDialogOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [authReason, setAuthReason] = useState<string | null>(null);

  // 切换侧边栏收起展开态
  const toggleSidebarCollapsed = useCallback(() => {
    setHoveredTab(null);
    setSidebarCollapsed((prev) => !prev);
  }, []);

  // 同步侧栏宽度、顶栏高度变量与本地持久化状态
  useEffect(() => {
    document.documentElement.style.setProperty(
      '--zv-sidebar-width',
      sidebarCollapsed ? SIDEBAR_COLLAPSED_WIDTH : SIDEBAR_EXPANDED_WIDTH,
    );
    document.documentElement.style.setProperty('--zv-header-height', HEADER_HEIGHT);
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, sidebarCollapsed ? '1' : '0');
    } catch {}
  }, [sidebarCollapsed]);

  // 绑定侧边栏折叠快捷键
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== 'b') return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      toggleSidebarCollapsed();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleSidebarCollapsed]);

  const fetchOverview = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    try {
      const [ov, ups] = await Promise.all([
        apiRequest<OverviewResponse>('/overview'),
        apiRequest<{ items: UpstreamSummary[] }>('/upstreams').catch(() => ({ items: [] })),
      ]);
      if (seq !== fetchSeqRef.current) return;
      setOverview(ov);
      setUpstreamsIndex(ups.items || []);
      setAuthReason(null);
    } catch (err: unknown) {
      if (seq !== fetchSeqRef.current) return;
      if (err instanceof UnauthorizedError && !inTauri) {
        setTokenInput(getAdminToken());
        setAuthReason('需要有效的管理令牌方可访问网关控制面');
        setTokenDialogOpen(true);
      }
    }
  }, [inTauri]);

  useEffect(() => {
    void refreshSeq;
    void fetchOverview();
  }, [fetchOverview, refreshSeq]);

  const triggerGlobalRefresh = useCallback(() => {
    setRefreshSeq((n) => n + 1);
  }, []);

  const subscribeGatewayEvent = useCallback((listener: (ev: GatewayEvent) => void) => {
    gatewayListenersRef.current.add(listener);
    return () => {
      gatewayListenersRef.current.delete(listener);
    };
  }, []);

  const isAuthenticated = Boolean(overview);

  // 启动时按配置静默检查桌面端更新
  useEffect(() => {
    if (!isAuthenticated || !inTauri || hasAutoCheckedAppUpdate()) return;
    let cancelled = false;
    void apiRequest<SettingsResponse>('/settings')
      .then((res) => {
        if (cancelled) return;
        const autoEnabled = res.config.autoCheckUpdates;
        if (!autoEnabled || hasAutoCheckedAppUpdate()) return;
        markAutoCheckedAppUpdate();
        void checkAppUpdate().catch(() => {});
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, inTauri]);

  useEffect(() => {
    if (!isAuthenticated) return;
    let hasConnectedOnce = false;
    const scheduleStatusRefresh = () => {
      if (probeRefreshTimerRef.current !== null) return;
      probeRefreshTimerRef.current = window.setTimeout(() => {
        probeRefreshTimerRef.current = null;
        triggerGlobalRefresh();
      }, 250);
    };

    const unsubscribe = subscribeGatewayEvents(
      (ev) => {
        if (ev.type === 'upstream_status_changed') {
          scheduleStatusRefresh();
        }
        gatewayListenersRef.current.forEach((listener) => {
          listener(ev);
        });
      },
      (connected) => {
        if (connected) {
          if (hasConnectedOnce) {
            triggerGlobalRefresh();
          } else {
            hasConnectedOnce = true;
          }
        }
      },
    );

    return () => {
      if (probeRefreshTimerRef.current !== null) {
        window.clearTimeout(probeRefreshTimerRef.current);
        probeRefreshTimerRef.current = null;
      }
      unsubscribe();
    };
  }, [isAuthenticated, triggerGlobalRefresh]);

  const navigateTab = useCallback((next: NavTab, projectId?: string) => {
    setTab(next);
    if (next === 'projects') {
      setSelectedProjectId(projectId ?? null);
    } else {
      setSelectedProjectId(null);
    }
  }, []);

  const openUpstreamDetail = useCallback((scope: string, name: string) => {
    setFocusUpstream({ scope, name });
    setTab('upstreams');
    setSelectedProjectId(null);
  }, []);

  const pendingTotal = countActiveOverviewPending(overview?.pending, overview?.activeProjectIds);

  const navItems: Array<{
    key: NavTab;
    title: string;
    icon: React.ElementType;
    count?: number;
    warn?: boolean;
  }> = [
    {
      key: 'overview',
      title: '总览',
      icon: SquaresFour,
      count: pendingTotal > 0 ? pendingTotal : undefined,
      warn: pendingTotal > 0,
    },
    {
      key: 'upstreams',
      title: 'MCP 服务',
      icon: PlugsConnected,
      count: upstreamsIndex.length > 0 ? upstreamsIndex.length : undefined,
    },
    {
      key: 'projects',
      title: '项目视图',
      icon: FolderSimple,
      count: overview && overview.projects.length > 0 ? overview.projects.length : undefined,
    },
    {
      key: 'tokens',
      title: '访问令牌',
      icon: Key,
      count:
        overview?.entryTokenCount && overview.entryTokenCount > 0
          ? overview.entryTokenCount
          : undefined,
    },
    { key: 'import', title: '配置导入', icon: DownloadSimple },
    { key: 'calls', title: '调用日志', icon: ListBullets },
    { key: 'settings', title: '设置', icon: GearSix },
  ];

  const pageTitles: Record<NavTab, string> = {
    overview: '总览',
    upstreams: 'MCP 服务',
    projects: selectedProjectId ? `项目视图 · ${selectedProjectId}` : '项目视图',
    tokens: '访问令牌',
    import: '配置导入',
    calls: '调用日志',
    settings: '设置',
  };

  const commandItems = useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = [
      {
        id: 'nav-overview',
        label: '前往：总览',
        group: '视图导航',
        icon: LayoutGrid,
        keywords: ['overview', '总览', '首页'],
        onSelect: () => navigateTab('overview'),
      },
      {
        id: 'nav-upstreams',
        label: '前往：MCP 服务',
        group: '视图导航',
        icon: Plug,
        keywords: ['upstreams', 'services', '上游', 'mcp'],
        onSelect: () => navigateTab('upstreams'),
      },
      {
        id: 'nav-projects',
        label: '前往：项目视图',
        group: '视图导航',
        icon: FolderKanban,
        keywords: ['projects', '项目', '工具预览'],
        onSelect: () => navigateTab('projects'),
      },
      {
        id: 'nav-tokens',
        label: '前往：访问令牌',
        group: '视图导航',
        icon: KeyRound,
        keywords: ['tokens', 'token', 'bearer', '令牌', '访问'],
        onSelect: () => navigateTab('tokens'),
      },
      {
        id: 'nav-import',
        label: '前往：配置导入',
        group: '视图导航',
        icon: Import,
        keywords: ['import', '导入', '扫描', 'claude', 'codex'],
        onSelect: () => navigateTab('import'),
      },
      {
        id: 'nav-calls',
        label: '前往：调用日志',
        group: '视图导航',
        icon: ListFilter,
        keywords: ['calls', '日志', '调用'],
        onSelect: () => navigateTab('calls'),
      },
      {
        id: 'nav-settings',
        label: '前往：设置',
        group: '视图导航',
        icon: Settings,
        keywords: ['settings', '设置', '令牌', 'token', '端口'],
        onSelect: () => navigateTab('settings'),
      },
      {
        id: 'act-refresh',
        label: '刷新网关状态',
        group: '快捷操作',
        icon: RefreshCw,
        hint: 'Reload',
        keywords: ['refresh', '刷新'],
        onSelect: () => triggerGlobalRefresh(),
      },
      {
        id: 'act-copy-entry',
        label: '复制统一 MCP 网关地址',
        group: '快捷操作',
        icon: LucideCopy,
        keywords: ['copy', 'url', 'mcp', '入口'],
        onSelect: () => {
          if (overview?.mcpBaseUrl) {
            void copyWithToast(overview.mcpBaseUrl, '已复制统一 MCP 网关地址');
          }
        },
      },
      {
        id: 'theme-system',
        label: '外观主题：跟随系统',
        group: '外观主题',
        icon: Monitor,
        keywords: ['theme', 'system', '主题', '系统'],
        onSelect: () => setMode('system'),
      },
      {
        id: 'theme-light',
        label: '外观主题：亮色',
        group: '外观主题',
        icon: Sun,
        keywords: ['theme', 'light', '亮色'],
        onSelect: () => setMode('light'),
      },
      {
        id: 'theme-dark',
        label: '外观主题：暗色',
        group: '外观主题',
        icon: Moon,
        keywords: ['theme', 'dark', '暗色'],
        onSelect: () => setMode('dark'),
      },
    ];

    for (const p of overview?.projects || []) {
      items.push({
        id: `proj-${p.id}`,
        label: `${p.name} (${p.id})`,
        group: '项目直达',
        icon: FolderKanban,
        badge: (
          <span className="text-[0.6875rem] tabular-nums text-ink-3">{p.upstreamCount} 服务</span>
        ),
        keywords: [p.id, p.name, p.root, p.note || ''],
        onSelect: () => navigateTab('projects', p.id),
      });
    }

    for (const u of upstreamsIndex) {
      items.push({
        id: `up-${u.scope}-${u.name}`,
        label: u.title || u.name,
        group: 'MCP 服务',
        icon: Plug,
        badge: (
          <span className="text-[0.6875rem] tabular-nums text-ink-3">
            {u.scope === 'global' ? '全局' : u.scope} · {u.exposedTools} 工具
          </span>
        ),
        keywords: [
          u.name,
          u.scope,
          u.title || '',
          u.definition.description || u.description || '',
          u.transport,
        ],
        onSelect: () => openUpstreamDetail(u.scope, u.name),
      });
    }

    return items;
  }, [overview, upstreamsIndex, navigateTab, triggerGlobalRefresh, setMode, openUpstreamDetail]);

  const handleHeaderDoubleClick = (e: React.MouseEvent<HTMLElement>) => {
    if (!inTauri) return;
    if ((e.target as HTMLElement).closest('button, input, [data-tauri-no-drag]')) return;
    void toggleMaximizeDesktopWindow();
  };

  const handleCycleTheme = (event: React.MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX || rect.left + rect.width / 2;
    const y = event.clientY || rect.top + rect.height / 2;
    setMode(NEXT_THEME_MODE[mode], { x, y });
  };

  const CollapsedThemeIcon =
    mode === 'light' ? PhosphorSun : mode === 'dark' ? PhosphorMoon : Desktop;

  const sidebarLabelTransition = cn(
    'transition-[opacity,transform]',
    reduce
      ? 'duration-0 delay-0'
      : sidebarCollapsed
        ? 'duration-[110ms] delay-0 ease-out'
        : 'duration-[150ms] delay-[65ms] ease-out',
    sidebarCollapsed
      ? 'pointer-events-none -translate-x-1.5 opacity-0'
      : 'translate-x-0 opacity-100',
  );

  const sidebarCollapsedDotTransition = cn(
    'pointer-events-none transition-[opacity,transform]',
    reduce
      ? 'duration-0 delay-0'
      : sidebarCollapsed
        ? 'duration-[150ms] delay-[80ms] ease-out'
        : 'duration-[100ms] delay-0 ease-out',
    sidebarCollapsed ? 'scale-100 opacity-100' : 'scale-50 opacity-0',
  );

  const themeExpandedClass = cn(
    'absolute inset-y-0 left-0 w-full min-w-[11.75rem] transition-opacity',
    reduce
      ? 'duration-0 delay-0'
      : sidebarCollapsed
        ? 'duration-[100ms] delay-0 ease-out'
        : 'duration-[150ms] delay-[75ms] ease-out',
    sidebarCollapsed ? 'pointer-events-none opacity-0' : 'opacity-100',
  );

  const themeCompactClass = cn(
    'absolute inset-y-0 left-0 h-[34px] w-10 transition-opacity',
    reduce
      ? 'duration-0 delay-0'
      : sidebarCollapsed
        ? 'duration-[150ms] delay-[85ms] ease-out'
        : 'duration-[100ms] delay-0 ease-out',
    sidebarCollapsed ? 'opacity-100' : 'pointer-events-none opacity-0',
  );

  return (
    <MotionConfig reducedMotion="user">
      <TooltipProvider delay={180} closeDelay={0} skipDelay={250}>
        {/* 贴边无缝双面板 */}
        <div
          data-tauri-drag-region
          className="relative flex h-dvh w-full gap-0 overflow-hidden bg-frame p-0 text-foreground"
        >
          {/* 左侧可折叠通透侧栏 */}
          <aside
            data-tauri-drag-region
            className={cn(
              'flex w-[var(--zv-sidebar-width)] shrink-0 flex-col overflow-hidden px-2 py-2.5 select-none will-change-[width] transition-[width]',
              reduce ? 'duration-0' : 'duration-[240ms] ease-[cubic-bezier(0.2,0,0,1)]',
            )}
          >
            {/* 顶部品牌标识与运行状态 */}
            <div
              data-tauri-drag-region
              onDoubleClick={handleHeaderDoubleClick}
              className="mb-2.5 shrink-0 border-b border-border pb-2.5"
            >
              <div
                data-tauri-drag-region
                className={cn(
                  'flex h-[2.75rem] w-full items-center gap-[9px] overflow-hidden rounded-[10px] border pl-[calc(0.375rem-1px)] pr-2.5 transition-[background-color,border-color,box-shadow]',
                  reduce ? 'duration-0' : 'duration-[200ms] ease-[cubic-bezier(0.2,0,0,1)]',
                  sidebarCollapsed
                    ? 'border-transparent bg-transparent shadow-none'
                    : 'border-border bg-card/75 shadow-[0_1px_2px_rgba(15,23,42,0.03)] dark:bg-white/[0.035] dark:shadow-none',
                )}
              >
                <Tooltip
                  content={
                    overview ? `Zevan · 运行中 (${overview.listen})` : 'Zevan · 正在连接本地网关'
                  }
                  side="right"
                  sideOffset={10}
                  disabled={!sidebarCollapsed}
                >
                  <div
                    data-tauri-drag-region
                    className="relative grid size-7 shrink-0 place-items-center rounded-[7px] bg-[linear-gradient(180deg,#27292e_0%,#111214_100%)] shadow-[0_2px_6px_rgba(17,18,20,0.18),inset_0_0_0_1px_rgba(255,255,255,0.12),inset_0_1px_0_rgba(255,255,255,0.18)] dark:bg-none dark:bg-[#ffffff] dark:shadow-[0_2px_8px_rgba(0,0,0,0.34)]"
                  >
                    <ZevanGlyph variant="adaptive" className="size-full" />
                    <span
                      aria-hidden="true"
                      className={cn(
                        'absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-status ring-2 ring-frame',
                        sidebarCollapsedDotTransition,
                      )}
                    />
                  </div>
                </Tooltip>

                <div
                  data-tauri-drag-region
                  aria-hidden={sidebarCollapsed}
                  className={cn(
                    'flex min-w-[126px] flex-1 flex-col justify-center whitespace-nowrap',
                    sidebarLabelTransition,
                  )}
                >
                  <div data-tauri-drag-region className="flex items-center justify-between gap-1.5">
                    <span className="truncate text-[0.84375rem] leading-[1.15] font-semibold text-foreground">
                      Zevan
                    </span>
                    <Tooltip
                      content={overview ? `监听于 ${overview.listen}` : '正在连接本地网关'}
                      side="bottom"
                      sideOffset={6}
                      disabled={sidebarCollapsed}
                    >
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-[6px] bg-status-soft px-1.5 py-[2px] text-[0.65625rem] leading-none font-medium text-status-ink">
                        <span className="size-1.5 rounded-full bg-status shadow-[0_0_0_3px_var(--status-soft)]" />
                        {overview ? '运行中' : '连接中'}
                      </span>
                    </Tooltip>
                  </div>
                  <p
                    data-tauri-drag-region
                    className="mt-[2px] truncate text-[0.65625rem] leading-[1.15] text-ink-3"
                  >
                    告别多端重复配置
                  </p>
                </div>
              </div>
            </div>

            {/* 侧边栏导航滚动区 */}
            <nav
              className="flex flex-1 flex-col gap-[3px] overflow-x-hidden overflow-y-auto pb-3"
              data-tauri-no-drag
              onMouseLeave={() => setHoveredTab(null)}
            >
              {navItems.map((item) => {
                const active = tab === item.key;
                const hovered = hoveredTab === item.key;
                const IconComp = item.icon;
                const tipText =
                  item.count !== undefined ? `${item.title} (${item.count})` : item.title;

                return (
                  <Tooltip
                    key={item.key}
                    content={tipText}
                    side="right"
                    sideOffset={10}
                    disabled={!sidebarCollapsed}
                  >
                    <button
                      type="button"
                      aria-label={sidebarCollapsed ? item.title : undefined}
                      onClick={() => navigateTab(item.key)}
                      onMouseEnter={() => setHoveredTab(item.key)}
                      onFocus={() => setHoveredTab(item.key)}
                      onBlur={() => setHoveredTab((cur) => (cur === item.key ? null : cur))}
                      className={cn(
                        'press group relative flex h-9 w-full shrink-0 items-center gap-[9px] overflow-hidden rounded-[9px] pl-3 pr-2.5 text-[0.8125rem] transition-colors cursor-pointer',
                        active
                          ? 'font-semibold text-foreground'
                          : 'font-medium text-ink-2 hover:text-foreground',
                      )}
                    >
                      <AnimatePresence>
                        {hovered && (
                          <motion.span
                            layoutId="sidebar-hover-pill"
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
                            className="pointer-events-none absolute inset-0 z-0 rounded-[9px] bg-sidebar-hover"
                          />
                        )}
                      </AnimatePresence>

                      {active && (
                        <motion.span
                          layoutId="zevan-nav-active"
                          transition={
                            reduce
                              ? { duration: 0 }
                              : { type: 'spring', stiffness: 580, damping: 42, mass: 0.5 }
                          }
                          className="pointer-events-none absolute inset-0 z-10 rounded-[9px] bg-sidebar-active shadow-[var(--nav-shadow)]"
                        />
                      )}

                      <IconComp
                        weight={active ? 'fill' : 'regular'}
                        className={cn(
                          'relative z-20 size-4 shrink-0 transition-opacity',
                          active
                            ? 'opacity-100 text-foreground'
                            : 'opacity-72 group-hover:opacity-100',
                        )}
                      />

                      <span
                        aria-hidden={sidebarCollapsed}
                        className={cn(
                          'relative z-20 flex min-w-[120px] flex-1 items-center justify-between gap-2 whitespace-nowrap',
                          sidebarLabelTransition,
                        )}
                      >
                        <span className="truncate">{item.title}</span>
                        {item.count !== undefined && (
                          <span
                            className={cn(
                              'inline-flex h-[1.125rem] shrink-0 items-center justify-end rounded-[6px] px-1.5 text-[0.71875rem] leading-none font-medium tabular-nums',
                              item.warn
                                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                : 'text-ink-3',
                            )}
                          >
                            {item.count}
                          </span>
                        )}
                      </span>

                      {item.warn && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'absolute top-1.5 left-[1.625rem] z-30 size-[6px] rounded-full bg-amber-500 ring-2 ring-frame',
                            sidebarCollapsedDotTransition,
                          )}
                        />
                      )}
                    </button>
                  </Tooltip>
                );
              })}
            </nav>

            {/* 侧栏底部：快速跳转与主题切换 */}
            <div className="shrink-0 space-y-2 border-t border-border pt-2.5" data-tauri-no-drag>
              <Tooltip
                content="快速跳转 (Ctrl K)"
                side="right"
                sideOffset={10}
                disabled={!sidebarCollapsed}
              >
                <button
                  type="button"
                  aria-label={sidebarCollapsed ? '快速跳转' : undefined}
                  onClick={() => setPaletteOpen(true)}
                  className="flex h-[34px] w-full items-center gap-[9px] overflow-hidden rounded-[8px] border border-border bg-card-subtle pl-[calc(0.75rem-1px)] pr-2.5 text-[0.75rem] font-medium text-ink-2 transition-colors hover:border-border-strong hover:text-foreground cursor-pointer"
                >
                  <MagnifyingGlass className="size-4 shrink-0" />
                  <span
                    aria-hidden={sidebarCollapsed}
                    className={cn(
                      'flex min-w-[120px] flex-1 items-center justify-between gap-2 whitespace-nowrap text-ink-3',
                      sidebarLabelTransition,
                    )}
                  >
                    <span>快速跳转…</span>
                    <kbd className="rounded-[5px] border border-border bg-card px-1.5 py-[1px] text-[0.65625rem] font-medium text-ink-2">
                      Ctrl K
                    </kbd>
                  </span>
                </button>
              </Tooltip>

              {/* 主题切换恒定高度交叉淡出槽位 */}
              <div className="relative h-[34px] w-full overflow-hidden">
                <div
                  aria-hidden={sidebarCollapsed}
                  inert={sidebarCollapsed}
                  className={themeExpandedClass}
                >
                  <ThemeSegmented layoutId="zevan-sidebar-theme" className="h-[34px] w-full" />
                </div>

                <div
                  aria-hidden={!sidebarCollapsed}
                  inert={!sidebarCollapsed}
                  className={themeCompactClass}
                >
                  <Tooltip
                    content={`切换主题（当前：${THEME_MODE_LABELS[mode]}）`}
                    side="right"
                    sideOffset={10}
                    disabled={!sidebarCollapsed}
                  >
                    <button
                      type="button"
                      tabIndex={sidebarCollapsed ? 0 : -1}
                      aria-label={`切换外观主题，当前为${THEME_MODE_LABELS[mode]}`}
                      onClick={handleCycleTheme}
                      className="grid h-[34px] w-10 place-items-center rounded-[8px] border border-border bg-card-subtle text-ink-2 transition-colors hover:border-border-strong hover:text-foreground cursor-pointer"
                    >
                      <CollapsedThemeIcon weight="regular" className="size-4" />
                    </button>
                  </Tooltip>
                </div>
              </div>

              {!inTauri && (
                <Tooltip
                  content="配置管理令牌"
                  side="right"
                  sideOffset={10}
                  disabled={!sidebarCollapsed}
                >
                  <button
                    type="button"
                    aria-label={sidebarCollapsed ? '配置管理令牌' : undefined}
                    onClick={() => {
                      setTokenInput(getAdminToken());
                      setAuthReason(null);
                      setTokenDialogOpen(true);
                    }}
                    className="flex h-8 w-full items-center gap-[9px] overflow-hidden rounded-[7px] pl-3 pr-2.5 text-[0.71875rem] font-medium text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                  >
                    <Key className="size-4 shrink-0" />
                    <span
                      aria-hidden={sidebarCollapsed}
                      className={cn(
                        'min-w-[120px] whitespace-nowrap text-left',
                        sidebarLabelTransition,
                      )}
                    >
                      配置管理令牌
                    </span>
                  </button>
                </Tooltip>
              )}
            </div>
          </aside>

          {/* 右侧主画布 */}
          <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-l-[14px] border-l border-border bg-card shadow-[-1px_0_12px_rgba(0,0,0,0.035)] dark:shadow-none">
            {/* 44px 融合顶栏 */}
            <header
              data-tauri-drag-region
              onDoubleClick={handleHeaderDoubleClick}
              className={cn(
                'flex h-[var(--zv-header-height)] shrink-0 items-center justify-between border-b border-border pl-3.5 select-none',
                inTauri ? 'pr-0' : 'pr-[18px]',
              )}
            >
              <div data-tauri-drag-region className="flex min-w-0 items-center gap-2">
                <Tooltip
                  content={sidebarCollapsed ? '展开侧边栏 (Ctrl+B)' : '收起侧边栏 (Ctrl+B)'}
                  side="bottom"
                  sideOffset={6}
                >
                  <button
                    type="button"
                    data-tauri-no-drag
                    aria-label={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
                    aria-pressed={sidebarCollapsed}
                    onClick={toggleSidebarCollapsed}
                    className="grid size-7 shrink-0 place-items-center rounded-[7px] text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                  >
                    <SidebarSimple
                      className="size-4"
                      weight={sidebarCollapsed ? 'regular' : 'duotone'}
                    />
                  </button>
                </Tooltip>

                <h1
                  data-tauri-drag-region
                  className="truncate text-[0.84375rem] font-semibold text-foreground"
                >
                  {pageTitles[tab]}
                </h1>
                {tab === 'projects' && (
                  <InfoTooltip
                    ariaLabel="项目视图用途说明"
                    side="bottom"
                    noDrag
                    content="按项目目录隔离专属 MCP 服务与工具开关；接入默认 /gateway 可按目录自动切换项目，或使用 ?project=<id> 仅加载该项目专属工具。"
                  />
                )}
              </div>

              <WindowControls closeToTray={overview?.closeToTray !== false} />
            </header>

            {/* 主画布非滚动视口层：承载滚动内容与随画布同步伸缩的抽屉遮罩宿主 */}
            <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
              {/* 主画布滚动容器 */}
              <div
                className={cn(
                  'relative min-h-0 flex-1 overflow-y-auto px-[1.375rem] pt-[1.25rem]',
                  tab === 'upstreams' && 'md:overflow-hidden md:pb-[1.25rem]',
                )}
              >
                <AnimatePresence mode="wait" initial={false}>
                  <motion.div
                    key={tab === 'projects' ? `projects-${selectedProjectId || 'list'}` : tab}
                    initial={reduce ? { opacity: 0 } : { opacity: 0, y: 5 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={reduce ? { opacity: 0 } : { opacity: 0, y: -3 }}
                    transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                    className={cn(
                      'flex min-h-full min-w-0 flex-col pb-[22px]',
                      tab === 'upstreams' && 'md:h-full md:pb-0',
                    )}
                  >
                    {tab === 'overview' && (
                      <OverviewPage
                        data={overview}
                        upstreams={upstreamsIndex}
                        onRefresh={triggerGlobalRefresh}
                        onSubscribeGatewayEvent={subscribeGatewayEvent}
                        onNavigateTab={navigateTab}
                        onOpenUpstream={openUpstreamDetail}
                      />
                    )}
                    {tab === 'upstreams' && (
                      <UpstreamsPage
                        refreshTrigger={refreshSeq}
                        focusUpstream={focusUpstream}
                        onClearFocus={() => setFocusUpstream(null)}
                        onChanged={triggerGlobalRefresh}
                      />
                    )}
                    {tab === 'projects' && (
                      <ProjectsPage
                        selectedProjectId={selectedProjectId}
                        onSelectProject={setSelectedProjectId}
                        refreshTrigger={refreshSeq}
                        onSubscribeGatewayEvent={subscribeGatewayEvent}
                        onChanged={triggerGlobalRefresh}
                      />
                    )}
                    {tab === 'tokens' && (
                      <TokensPage refreshTrigger={refreshSeq} onSaved={triggerGlobalRefresh} />
                    )}
                    {tab === 'import' && (
                      <ImportPage
                        onImported={() => {
                          triggerGlobalRefresh();
                          navigateTab('upstreams');
                        }}
                      />
                    )}
                    {tab === 'calls' && (
                      <CallsPage
                        refreshTrigger={refreshSeq}
                        projects={overview?.projects}
                        onCleared={triggerGlobalRefresh}
                        onOpenUpstream={openUpstreamDetail}
                      />
                    )}
                    {tab === 'settings' && (
                      <SettingsPage
                        refreshTrigger={refreshSeq}
                        onSaved={triggerGlobalRefresh}
                        onNavigateTokens={() => navigateTab('tokens')}
                      />
                    )}
                  </motion.div>
                </AnimatePresence>
              </div>

              {/* 抽屉遮罩挂载锚点 */}
              <div
                id={APP_MAIN_OVERLAY_HOST_ID}
                className="pointer-events-none absolute inset-0 z-50 overflow-hidden"
              />
            </div>
          </main>

          {/* 全局 Ctrl+K 快捷命令面板 */}
          <CommandPalette
            open={paletteOpen}
            onOpenChange={setPaletteOpen}
            items={commandItems}
            recent="zevan-cmd-recent"
            placeholder="搜索页面、MCP 服务、项目或快捷操作…"
            emptyMessage="未找到匹配的命令或资源"
            labels={{
              close: '关闭命令面板',
              dialog: '全局命令面板',
              list: '命令列表',
              results: '结果',
              navigate: '选择',
              select: '执行',
              dismiss: '关闭',
              recent: '最近使用',
              clearRecent: '清空',
            }}
          />

          {/* 管理令牌配置弹窗 */}
          <Dialog open={tokenDialogOpen} onOpenChange={setTokenDialogOpen}>
            <DialogContent className="max-w-md">
              <DialogHeader>
                <DialogTitle>管理面板认证令牌</DialogTitle>
                <DialogDescription>
                  {authReason || '请输入 ~/.zevan/config.json 中的 Admin Token。'}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5 py-1">
                <Label>Admin Token</Label>
                <Input
                  type="password"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      setAdminToken(tokenInput);
                      setTokenDialogOpen(false);
                      triggerGlobalRefresh();
                    }
                  }}
                  placeholder="zv_adm_..."
                  className="font-mono"
                />
              </div>
              <DialogFooter>
                <Button variant="outline" size="sm" onClick={() => setTokenDialogOpen(false)}>
                  关闭
                </Button>
                <Button
                  size="sm"
                  onClick={() => {
                    setAdminToken(tokenInput);
                    setTokenDialogOpen(false);
                    triggerGlobalRefresh();
                  }}
                >
                  保存并连接
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          {/* 右下角堆叠通知 */}
          <ToastHost />
        </div>
      </TooltipProvider>
    </MotionConfig>
  );
}
