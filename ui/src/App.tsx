import {
  ArrowCounterClockwise,
  ArrowsClockwise,
  Copy,
  Desktop,
  DownloadSimple,
  FolderSimple,
  GearSix,
  Key,
  LinkSimpleHorizontal,
  ListBullets,
  MagnifyingGlass,
  Moon,
  SidebarSimple,
  SquaresFour,
  Sun,
} from '@phosphor-icons/react';
import { MotionConfig, useReducedMotion } from 'motion/react';
import type React from 'react';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { SectionErrorBoundary } from '@/components/error-boundary';
import { InfoTooltip } from '@/components/info-tooltip';
import type { CommandItem } from '@/components/motion/command-palette';
import { Tooltip, TooltipProvider } from '@/components/motion/tooltip';
import {
  DEFAULT_GATEWAY_URL,
  SIDEBAR_COLLAPSED_WIDTH_PX,
  SIDEBAR_EXPANDED_WIDTH_PX,
  SidebarBrandHeader,
} from '@/components/sidebar-brand-header';
import { type NavGroupItem, SidebarNavButton } from '@/components/sidebar-nav-button';
import { SidebarResourceUsage } from '@/components/sidebar-resource-usage';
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
import type { NavTab } from '@/components/zevan-glyph';
import {
  fetchOverview as fetchOverviewApi,
  type GatewayEvent,
  getAdminToken,
  getSettings,
  listUpstreams,
  type OverviewResponse,
  recheckOfflineUpstreams,
  setAdminToken,
  subscribeGatewayEvents,
  UnauthorizedError,
  type UpstreamSummary,
} from '@/lib/api';
import { updateCacheProtectionState } from '@/lib/cache-protection';
import { formatTokensK, getErrorMessage } from '@/lib/format';
import {
  isImeComposingEvent,
  resolveGlobalShortcutAction,
  shouldToggleCommandPalette,
} from '@/lib/keyboard-guards';
import {
  checkAppUpdate,
  getCachedAppUpdateCheck,
  hasAutoCheckedAppUpdate,
  isTauriDesktop,
  markAutoCheckedAppUpdate,
  subscribeAppUpdateCheck,
  toggleMaximizeDesktopWindow,
} from '@/lib/tauri';
import { type ThemeMode, useTheme } from '@/lib/theme';
import {
  appToast,
  copyWithToast,
  notifyRecheckOfflineResult,
  ToastHost,
  useCopyFeedback,
} from '@/lib/toast';
import { countActiveOverviewPending } from '@/lib/upstream-alerts';
import { isTrueOfflineUpstream, resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';
import {
  callsEntry,
  commandPaletteEntry,
  importEntry,
  preloadCommandPalette,
  preloadTab,
  projectsEntry,
  scheduleIdleTabPreload,
  settingsEntry,
  tokensEntry,
  upstreamsEntry,
} from '@/pages/lazy-tabs';
import { OverviewPage } from '@/pages/overview-page';
import { version as PACKAGE_VERSION } from '../package.json';

const SIDEBAR_STORAGE_KEY = 'zevan_sidebar_collapsed';
const SIDEBAR_EXPANDED_WIDTH = `${SIDEBAR_EXPANDED_WIDTH_PX}px`;
const SIDEBAR_COLLAPSED_WIDTH = `${SIDEBAR_COLLAPSED_WIDTH_PX}px`;
const HEADER_HEIGHT = '2.75rem';

const NEXT_THEME_MODE: Record<ThemeMode, ThemeMode> = {
  system: 'light',
  light: 'dark',
  dark: 'system',
};

const THEME_MODE_LABELS: Record<ThemeMode, string> = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
};

const PRIMARY_SHORTCUT_TABS: readonly NavTab[] = [
  'overview',
  'upstreams',
  'projects',
  'tokens',
  'import',
  'calls',
];

const IS_MAC_PLATFORM =
  typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || '');
const MOD_KEY_LABEL = IS_MAC_PLATFORM ? '⌘' : 'Ctrl+';

const LOCAL_MUTATION_SSE_COLLAPSE_MS = 500;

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
  const [sidebarTransitionEnabled, setSidebarTransitionEnabled] = useState(false);
  const [viewTransitionEnabled, setViewTransitionEnabled] = useState(false);
  const [tab, setTab] = useState<NavTab>('overview');
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [focusUpstream, setFocusUpstream] = useState<{ scope: string; name: string } | null>(null);
  const [settingsDirtyCount, setSettingsDirtyCount] = useState(0);
  const [pendingNavAfterDirty, setPendingNavAfterDirty] = useState<{
    tab: NavTab;
    projectId?: string;
    upstream?: { scope: string; name: string };
  } | null>(null);

  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [upstreamsIndex, setUpstreamsIndex] = useState<UpstreamSummary[]>([]);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [dataVersion, setDataVersion] = useState(0);
  const [updateInfo, setUpdateInfo] = useState(() => getCachedAppUpdateCheck());

  // 记录最新总览拉取序号与最近一次本地写操作时间用于折叠同源 SSE 补刷
  const fetchSeqRef = useRef(0);
  const lastLocalRefreshAtRef = useRef(0);
  // 共享全局事件流订阅列表
  const gatewayListenersRef = useRef<Set<(ev: GatewayEvent) => void>>(new Set());
  const statusRefreshTimerRef = useRef<number | null>(null);
  const mainScrollRef = useRef<HTMLDivElement | null>(null);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [tokenDialogOpen, setTokenDialogOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [authReason, setAuthReason] = useState<string | null>(null);
  const { copied: gatewayCopied, copy: copyGatewayUrl } = useCopyFeedback();

  // 切换侧边栏收起展开态
  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarTransitionEnabled(true);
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

  const viewKey = tab === 'projects' ? `projects-${selectedProjectId || 'list'}` : tab;

  // 首屏稳定后在空闲时段静默预加载其余子页面分包
  useEffect(() => scheduleIdleTabPreload(), []);

  // 切换主视图后重置滚动容器位置
  useEffect(() => {
    void viewKey;
    if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0;
  }, [viewKey]);

  const handleSelectProject = useCallback((projectId: string | null) => {
    setViewTransitionEnabled(true);
    setSelectedProjectId(projectId);
  }, []);

  const applyNavigation = useCallback(
    (target: { tab: NavTab; projectId?: string; upstream?: { scope: string; name: string } }) => {
      preloadTab(target.tab);
      setViewTransitionEnabled(true);
      if (target.upstream) setFocusUpstream(target.upstream);
      setTab(target.tab);
      setSelectedProjectId(target.tab === 'projects' ? (target.projectId ?? null) : null);
    },
    [],
  );

  const navigateTab = useCallback(
    (next: NavTab, projectId?: string) => {
      preloadTab(next);
      if (tab === 'settings' && next !== 'settings' && settingsDirtyCount > 0) {
        setPendingNavAfterDirty({ tab: next, projectId });
        return;
      }
      applyNavigation({ tab: next, projectId });
    },
    [tab, settingsDirtyCount, applyNavigation],
  );

  const isAuthenticated = Boolean(overview);

  // 绑定命令面板 (Ctrl+K)、侧边栏折叠 (Ctrl+B) 与一级视图快捷键 (Ctrl+1~6)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        !paletteOpen &&
        shouldToggleCommandPalette(e, {
          shortcut: 'k',
          open: false,
          disabled: !isAuthenticated || tokenDialogOpen,
        })
      ) {
        e.preventDefault();
        preloadCommandPalette();
        setPaletteOpen(true);
        return;
      }
      const action = resolveGlobalShortcutAction(e, {
        paletteOpen,
        tokenDialogOpen,
        authenticated: isAuthenticated,
      });
      if (!action) return;
      if (action.type === 'toggle-sidebar') {
        e.preventDefault();
        toggleSidebarCollapsed();
        return;
      }
      const targetTab = PRIMARY_SHORTCUT_TABS[action.index];
      if (targetTab) {
        e.preventDefault();
        navigateTab(targetTab);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleSidebarCollapsed, navigateTab, paletteOpen, tokenDialogOpen, isAuthenticated]);

  const fetchOverview = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    try {
      const [ov, ups] = await Promise.all([
        fetchOverviewApi(),
        listUpstreams().catch(() => ({ items: [] as UpstreamSummary[] })),
      ]);
      if (seq !== fetchSeqRef.current) return;
      setOverview(ov);
      updateCacheProtectionState(ov);
      setUpstreamsIndex(ups.items || []);
      setDataVersion((v) => v + 1);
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

  const triggerGlobalRefresh = useCallback((source: 'local' | 'sse' = 'local') => {
    if (source === 'local') {
      lastLocalRefreshAtRef.current = Date.now();
      if (statusRefreshTimerRef.current !== null) {
        window.clearTimeout(statusRefreshTimerRef.current);
        statusRefreshTimerRef.current = null;
      }
    }
    setRefreshSeq((n) => n + 1);
  }, []);

  const triggerLocalRefresh = useCallback(() => {
    triggerGlobalRefresh('local');
  }, [triggerGlobalRefresh]);

  const subscribeGatewayEvent = useCallback((listener: (ev: GatewayEvent) => void) => {
    gatewayListenersRef.current.add(listener);
    return () => {
      gatewayListenersRef.current.delete(listener);
    };
  }, []);

  // 订阅桌面端应用更新结果以点亮底栏版本微点
  useEffect(() => {
    return subscribeAppUpdateCheck((res) => {
      setUpdateInfo(res);
    });
  }, []);

  // 启动时按配置静默检查桌面端更新
  useEffect(() => {
    if (!isAuthenticated || !inTauri || hasAutoCheckedAppUpdate()) return;
    let cancelled = false;
    void getSettings()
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
    const scheduleStatusRefresh = (force = false) => {
      if (!force && Date.now() - lastLocalRefreshAtRef.current < LOCAL_MUTATION_SSE_COLLAPSE_MS)
        return;
      if (statusRefreshTimerRef.current !== null) return;
      statusRefreshTimerRef.current = window.setTimeout(() => {
        statusRefreshTimerRef.current = null;
        if (!force && Date.now() - lastLocalRefreshAtRef.current < LOCAL_MUTATION_SSE_COLLAPSE_MS)
          return;
        triggerGlobalRefresh('sse');
      }, 220);
    };

    const unsubscribe = subscribeGatewayEvents(
      (ev) => {
        if (ev.type === 'sessions_sync_changed') updateCacheProtectionState(ev);
        if (
          ev.type === 'resync_required' ||
          ev.type === 'upstream_status_changed' ||
          ev.type === 'upstream_waking' ||
          ev.type === 'tool_overrides_changed' ||
          ev.type === 'sessions_sync_changed'
        ) {
          scheduleStatusRefresh(ev.type === 'resync_required');
        }
        gatewayListenersRef.current.forEach((listener) => {
          listener(ev);
        });
      },
      (connected) => {
        if (connected) {
          if (hasConnectedOnce) {
            triggerGlobalRefresh('sse');
          } else {
            hasConnectedOnce = true;
          }
        }
      },
    );

    return () => {
      if (statusRefreshTimerRef.current !== null) {
        window.clearTimeout(statusRefreshTimerRef.current);
        statusRefreshTimerRef.current = null;
      }
      unsubscribe();
    };
  }, [isAuthenticated, triggerGlobalRefresh]);

  const openUpstreamDetail = useCallback(
    (scope: string, name: string) => {
      preloadTab('upstreams');
      if (tab === 'settings' && settingsDirtyCount > 0) {
        setPendingNavAfterDirty({ tab: 'upstreams', upstream: { scope, name } });
        return;
      }
      applyNavigation({ tab: 'upstreams', upstream: { scope, name } });
    },
    [tab, settingsDirtyCount, applyNavigation],
  );

  const handleRecheckOfflineFromPalette = useCallback(async () => {
    try {
      const res = await recheckOfflineUpstreams();
      triggerGlobalRefresh();
      notifyRecheckOfflineResult(res);
    } catch (err: unknown) {
      appToast.error('重检离线服务失败', getErrorMessage(err));
    }
  }, [triggerGlobalRefresh]);

  const gatewayUrl =
    overview?.mcpBaseUrl ||
    (overview?.listen ? `http://${overview.listen}/gateway` : DEFAULT_GATEWAY_URL);

  const pendingTotal = countActiveOverviewPending(overview?.pending, overview?.activeProjectIds);

  // 仅当存在真正离线的已启用服务时点亮 MCP 服务 6px 微点
  const upstreamAlertCount = useMemo(
    () => upstreamsIndex.filter((u) => isTrueOfflineUpstream(u)).length,
    [upstreamsIndex],
  );
  const hasUpstreamAlert = upstreamAlertCount > 0;

  // 计算各项目专属服务数量用于侧栏项目快捷入口
  const projectExclusiveCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const u of upstreamsIndex) {
      if (u.scope === 'global') continue;
      map.set(u.scope, (map.get(u.scope) ?? 0) + 1);
    }
    return map;
  }, [upstreamsIndex]);

  const workbenchItems: NavGroupItem[] = [
    {
      key: 'overview',
      title: '总览',
      icon: SquaresFour,
      shortcutIndex: 1,
      count: pendingTotal > 0 ? pendingTotal : undefined,
    },
    {
      key: 'upstreams',
      title: 'MCP 服务',
      icon: LinkSimpleHorizontal,
      strokeOnly: true,
      shortcutIndex: 2,
      count: upstreamsIndex.length > 0 ? upstreamsIndex.length : undefined,
      amberDot: hasUpstreamAlert,
      amberDotTip: `${upstreamAlertCount} 项离线或异常`,
    },
    {
      key: 'projects',
      title: '项目管理',
      icon: FolderSimple,
      shortcutIndex: 3,
      count: overview && overview.projects.length > 0 ? overview.projects.length : undefined,
    },
  ];

  const opsItems: NavGroupItem[] = [
    {
      key: 'tokens',
      title: '客户端接入',
      icon: Key,
      shortcutIndex: 4,
      count:
        overview?.entryTokenCount && overview.entryTokenCount > 0
          ? overview.entryTokenCount
          : undefined,
    },
    { key: 'import', title: '配置导入', icon: DownloadSimple, shortcutIndex: 5 },
    { key: 'calls', title: '调用日志', icon: ListBullets, shortcutIndex: 6 },
  ];

  const pageTitles: Record<NavTab, string> = {
    overview: '总览',
    upstreams: 'MCP 服务',
    projects: selectedProjectId ? `项目管理 · ${selectedProjectId}` : '项目管理',
    tokens: '客户端接入',
    import: '配置导入',
    calls: '调用日志',
    settings: '设置',
  };

  const commandItems = useMemo<CommandItem[]>(() => {
    if (!paletteOpen) return [];
    const items: CommandItem[] = [
      {
        id: 'nav-overview',
        label: '前往：总览',
        group: '视图导航',
        icon: SquaresFour,
        hint: `${MOD_KEY_LABEL}1`,
        keywords: ['overview', '总览', '首页'],
        onSelect: () => navigateTab('overview'),
      },
      {
        id: 'nav-upstreams',
        label: '前往：MCP 服务',
        group: '视图导航',
        icon: LinkSimpleHorizontal,
        hint: `${MOD_KEY_LABEL}2`,
        keywords: ['upstreams', 'services', '上游', 'mcp'],
        onSelect: () => navigateTab('upstreams'),
      },
      {
        id: 'nav-projects',
        label: '前往：项目管理',
        group: '视图导航',
        icon: FolderSimple,
        hint: `${MOD_KEY_LABEL}3`,
        keywords: ['projects', '项目', '项目管理', '工具预览'],
        onSelect: () => navigateTab('projects'),
      },
      {
        id: 'nav-tokens',
        label: '前往：客户端接入',
        group: '视图导航',
        icon: Key,
        hint: `${MOD_KEY_LABEL}4`,
        keywords: ['tokens', 'token', 'bearer', '令牌', '访问', '客户端接入', 'clients'],
        onSelect: () => navigateTab('tokens'),
      },
      {
        id: 'nav-import',
        label: '前往：配置导入',
        group: '视图导航',
        icon: DownloadSimple,
        hint: `${MOD_KEY_LABEL}5`,
        keywords: ['import', '导入', '扫描', 'claude', 'codex'],
        onSelect: () => navigateTab('import'),
      },
      {
        id: 'nav-calls',
        label: '前往：调用日志',
        group: '视图导航',
        icon: ListBullets,
        hint: `${MOD_KEY_LABEL}6`,
        keywords: ['calls', '日志', '调用'],
        onSelect: () => navigateTab('calls'),
      },
      {
        id: 'nav-settings',
        label: '前往：设置',
        group: '视图导航',
        icon: GearSix,
        keywords: ['settings', '设置', '令牌', 'token', '端口'],
        onSelect: () => navigateTab('settings'),
      },
    ];

    for (const p of overview?.projects || []) {
      const exclusiveCount = projectExclusiveCounts.get(p.id) ?? 0;
      items.push({
        id: `proj-${p.id}`,
        label: `${p.name} (${p.id})`,
        group: '项目直达',
        icon: FolderSimple,
        badge: (
          <span className="text-[0.6875rem] tabular-nums text-ink-3">
            {exclusiveCount} 专属服务
          </span>
        ),
        keywords: [p.id, p.name, p.root, p.note || ''],
        onSelect: () => navigateTab('projects', p.id),
      });
    }

    for (const u of upstreamsIndex) {
      const uHealth = resolveUpstreamHealth(u);
      const uStatText =
        uHealth === 'disabled'
          ? '已停用'
          : uHealth === 'unprobed'
            ? '待连接'
            : `${u.exposedTools} 工具 · ${formatTokensK(u.estimatedTokens ?? 0)}`;
      items.push({
        id: `up-${u.scope}-${u.name}`,
        label: u.title || u.name,
        group: 'MCP 服务',
        icon: LinkSimpleHorizontal,
        badge: (
          <span className="font-mono text-[0.6875rem] tabular-nums text-ink-3">
            {u.scope === 'global' ? '全局' : u.scope} · {uStatText}
          </span>
        ),
        keywords: [
          u.name,
          u.scope,
          u.title || '',
          u.definition.description || u.description || '',
          u.transport,
          u.managed ? '托管 managed' : '',
        ],
        onSelect: () => openUpstreamDetail(u.scope, u.name),
      });
    }

    items.push(
      {
        id: 'act-recheck-offline',
        label: '重检离线服务',
        group: '快捷操作',
        icon: ArrowCounterClockwise,
        keywords: ['recheck', 'offline', '重检', '离线', '探测'],
        onSelect: () => void handleRecheckOfflineFromPalette(),
      },
      {
        id: 'act-refresh',
        label: '刷新网关状态',
        group: '快捷操作',
        icon: ArrowsClockwise,
        hint: 'Reload',
        keywords: ['refresh', '刷新'],
        onSelect: () => triggerGlobalRefresh(),
      },
      {
        id: 'act-copy-entry',
        label: '复制网关地址',
        group: '快捷操作',
        icon: Copy,
        badge: (
          <span className="max-w-[260px] truncate font-mono text-[0.6875rem] text-ink-3">
            {gatewayUrl}
          </span>
        ),
        keywords: ['复制', '网关', '地址', 'gateway', 'url', 'copy', 'mcp', '入口'],
        onSelect: () => {
          void copyWithToast(gatewayUrl, '已复制网关地址');
        },
      },
      {
        id: 'act-toggle-sidebar',
        label: sidebarCollapsed ? '展开左侧菜单栏' : '收起左侧菜单栏',
        group: '快捷操作',
        icon: SidebarSimple,
        hint: `${MOD_KEY_LABEL}B`,
        keywords: ['sidebar', '侧栏', '收起', '展开'],
        onSelect: () => toggleSidebarCollapsed(),
      },
      {
        id: 'theme-system',
        label: '外观主题：跟随系统',
        group: '外观主题',
        icon: Desktop,
        keywords: ['theme', 'system', '主题', '系统'],
        onSelect: () => setMode('system'),
      },
      {
        id: 'theme-light',
        label: '外观主题：浅色',
        group: '外观主题',
        icon: Sun,
        keywords: ['theme', 'light', '浅色', '亮色'],
        onSelect: () => setMode('light'),
      },
      {
        id: 'theme-dark',
        label: '外观主题：深色',
        group: '外观主题',
        icon: Moon,
        keywords: ['theme', 'dark', '深色', '暗色'],
        onSelect: () => setMode('dark'),
      },
    );

    return items;
  }, [
    paletteOpen,
    overview,
    upstreamsIndex,
    projectExclusiveCounts,
    gatewayUrl,
    sidebarCollapsed,
    navigateTab,
    triggerGlobalRefresh,
    setMode,
    openUpstreamDetail,
    toggleSidebarCollapsed,
    handleRecheckOfflineFromPalette,
  ]);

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

  const preloadSettings = () => preloadTab('settings');
  const ThemeCycleIcon = mode === 'light' ? Sun : mode === 'dark' ? Moon : Desktop;
  const hasAppUpdate = Boolean(updateInfo?.hasUpdate);

  const sidebarLabelTransition = cn(
    'transition-[opacity,transform]',
    reduce
      ? 'duration-0 delay-0'
      : sidebarCollapsed
        ? 'duration-[90ms] delay-0 ease-out'
        : 'duration-[140ms] delay-[35ms] ease-out',
    sidebarCollapsed ? 'pointer-events-none -translate-x-1 opacity-0' : 'translate-x-0 opacity-100',
  );

  const sidebarCollapsedDotTransition = cn(
    'pointer-events-none transition-[opacity,transform]',
    reduce
      ? 'duration-0 delay-0'
      : sidebarCollapsed
        ? 'duration-[130ms] delay-[40ms] ease-out'
        : 'duration-[80ms] delay-0 ease-out',
    sidebarCollapsed ? 'scale-100 opacity-100' : 'scale-50 opacity-0',
  );

  return (
    <MotionConfig reducedMotion="user">
      <TooltipProvider delay={180} closeDelay={0} skipDelay={250}>
        {/* 贴边无缝双面板 */}
        <div
          data-tauri-drag-region
          className="relative flex h-dvh w-full gap-0 overflow-hidden bg-frame p-0 text-foreground"
        >
          {/* 左侧效率工作台侧栏（展开 244px / 收起 56px） */}
          <aside
            data-tauri-drag-region
            className={cn(
              'flex w-[var(--zv-sidebar-width)] shrink-0 flex-col overflow-hidden px-[8px] py-2.5 select-none',
              sidebarTransitionEnabled &&
                !reduce &&
                'transition-[width] duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)]',
            )}
          >
            {/* 左侧栏顶部无框单行品牌头与可点击复制的状态徽章 */}
            <SidebarBrandHeader
              collapsed={sidebarCollapsed}
              connected={Boolean(overview)}
              gatewayUrl={gatewayUrl}
              copied={gatewayCopied}
              collapsedDotClassName={sidebarCollapsedDotTransition}
              onCopyGatewayUrl={() => void copyGatewayUrl(gatewayUrl, '已复制网关地址')}
              onDoubleClick={handleHeaderDoubleClick}
            />

            {/* 顶部全局命令面板搜索框 (Ctrl+K) */}
            <div className="mb-2.5 shrink-0" data-tauri-no-drag>
              <Tooltip
                content={`快速跳转 (${IS_MAC_PLATFORM ? '⌘K' : 'Ctrl K'})`}
                side="right"
                sideOffset={10}
                disabled={!sidebarCollapsed}
              >
                <button
                  type="button"
                  aria-label={sidebarCollapsed ? '快速跳转' : undefined}
                  onPointerDown={preloadCommandPalette}
                  onMouseEnter={preloadCommandPalette}
                  onFocus={preloadCommandPalette}
                  onClick={() => setPaletteOpen(true)}
                  className="flex h-[32px] w-full items-center gap-[9px] overflow-hidden rounded-[8px] border border-black/[0.09] bg-white/[0.72] pl-[calc(0.75rem-1px)] pr-2 text-[0.75rem] font-medium text-ink-2 shadow-[0_1px_2px_rgba(0,0,0,0.025)] transition-colors hover:border-black/[0.15] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 dark:border-white/[0.1] dark:bg-white/[0.045] dark:shadow-none dark:hover:border-white/[0.16] cursor-pointer"
                >
                  <MagnifyingGlass className="size-4 shrink-0 text-ink-3" />
                  <span
                    aria-hidden={sidebarCollapsed}
                    className={cn(
                      'flex min-w-[136px] flex-1 items-center justify-between gap-2 whitespace-nowrap text-ink-3',
                      sidebarLabelTransition,
                    )}
                  >
                    <span>快速跳转…</span>
                    <kbd className="rounded-[5px] border border-border bg-card px-1.5 py-[1px] font-mono text-[0.625rem] font-medium text-ink-3">
                      {IS_MAC_PLATFORM ? '⌘K' : 'Ctrl K'}
                    </kbd>
                  </span>
                </button>
              </Tooltip>
            </div>

            {/* 双轻分组纯净导航区（工作台 + 接入与观测） */}
            <nav
              className="flex flex-1 flex-col gap-0.5 overflow-x-hidden overflow-y-auto pb-2"
              data-tauri-no-drag
            >
              {/* 工作台分组 */}
              {!sidebarCollapsed && (
                <div className="px-2.5 pt-0.5 pb-1 text-[0.65625rem] font-semibold tracking-wide text-ink-3/85">
                  工作台
                </div>
              )}
              <div className="flex flex-col gap-[2px]">
                {workbenchItems.map((item) => (
                  <SidebarNavButton
                    key={item.key}
                    item={item}
                    active={tab === item.key}
                    sidebarCollapsed={sidebarCollapsed}
                    reduce={Boolean(reduce)}
                    modKeyLabel={MOD_KEY_LABEL}
                    sidebarLabelTransition={sidebarLabelTransition}
                    sidebarCollapsedDotTransition={sidebarCollapsedDotTransition}
                    onSelect={navigateTab}
                    onPreload={preloadTab}
                  />
                ))}
              </div>

              {/* 接入与观测分组 */}
              {sidebarCollapsed ? (
                <div className="my-1.5 h-px w-full bg-border/75" />
              ) : (
                <div className="mt-3 px-2.5 pt-0.5 pb-1 text-[0.65625rem] font-semibold tracking-wide text-ink-3/85">
                  接入与观测
                </div>
              )}
              <div className="flex flex-col gap-[2px]">
                {opsItems.map((item) => (
                  <SidebarNavButton
                    key={item.key}
                    item={item}
                    active={tab === item.key}
                    sidebarCollapsed={sidebarCollapsed}
                    reduce={Boolean(reduce)}
                    modKeyLabel={MOD_KEY_LABEL}
                    sidebarLabelTransition={sidebarLabelTransition}
                    sidebarCollapsedDotTransition={sidebarCollapsedDotTransition}
                    onSelect={navigateTab}
                    onPreload={preloadTab}
                  />
                ))}
              </div>
            </nav>

            {/* 左侧底栏上方常驻全局资源占用汇总入口与明细浮层 */}
            <SidebarResourceUsage
              overview={overview}
              upstreams={upstreamsIndex}
              collapsed={sidebarCollapsed}
              onOpenUpstream={openUpstreamDetail}
              onRefresh={triggerLocalRefresh}
            />

            {/* 单行极简底栏：设置 + 版本号(更新微点) + 单颗循环主题按钮 */}
            <div className="shrink-0 border-t border-border pt-2" data-tauri-no-drag>
              {sidebarCollapsed ? (
                <div className="flex flex-col items-center gap-1">
                  <Tooltip
                    content={
                      hasAppUpdate
                        ? `设置 · 有新版本 v${updateInfo?.latestVersion}`
                        : `设置 · v${PACKAGE_VERSION}`
                    }
                    side="right"
                    sideOffset={10}
                  >
                    <button
                      type="button"
                      aria-label="设置"
                      onPointerDown={preloadSettings}
                      onMouseEnter={preloadSettings}
                      onFocus={preloadSettings}
                      onClick={() => navigateTab('settings')}
                      className={cn(
                        'relative grid h-8 w-full place-items-center rounded-[8px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35 cursor-pointer',
                        tab === 'settings'
                          ? 'bg-sidebar-active text-foreground shadow-[var(--nav-shadow)]'
                          : 'text-ink-2 hover:bg-sidebar-hover hover:text-foreground',
                      )}
                    >
                      <GearSix
                        weight={tab === 'settings' ? 'fill' : 'regular'}
                        className="size-4"
                      />
                      {hasAppUpdate && (
                        <span
                          aria-hidden="true"
                          className="absolute top-1.5 right-2.5 size-[6px] rounded-full bg-amber-500 ring-2 ring-frame"
                        />
                      )}
                    </button>
                  </Tooltip>

                  <Tooltip
                    content={`主题：${THEME_MODE_LABELS[mode]}（点击切换）`}
                    side="right"
                    sideOffset={10}
                  >
                    <button
                      type="button"
                      aria-label={`切换外观主题，当前为${THEME_MODE_LABELS[mode]}`}
                      onClick={handleCycleTheme}
                      className="grid h-8 w-full place-items-center rounded-[8px] text-ink-2 transition-colors hover:bg-sidebar-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35 cursor-pointer"
                    >
                      <ThemeCycleIcon weight="regular" className="size-4" />
                    </button>
                  </Tooltip>

                  {!inTauri && (
                    <Tooltip content="配置管理令牌" side="right" sideOffset={10}>
                      <button
                        type="button"
                        aria-label="配置管理令牌"
                        onClick={() => {
                          setTokenInput(getAdminToken());
                          setAuthReason(null);
                          setTokenDialogOpen(true);
                        }}
                        className="grid h-8 w-full place-items-center rounded-[8px] text-ink-3 transition-colors hover:bg-sidebar-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35 cursor-pointer"
                      >
                        <Key className="size-4" />
                      </button>
                    </Tooltip>
                  )}
                </div>
              ) : (
                <div className="flex h-8 items-center justify-between gap-1">
                  <button
                    type="button"
                    onPointerDown={preloadSettings}
                    onMouseEnter={preloadSettings}
                    onFocus={preloadSettings}
                    onClick={() => navigateTab('settings')}
                    className={cn(
                      'press inline-flex h-8 items-center gap-1.5 rounded-[8px] px-2 text-[0.78125rem] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
                      tab === 'settings'
                        ? 'bg-sidebar-active font-semibold text-foreground shadow-[var(--nav-shadow)]'
                        : 'font-medium text-ink-2 hover:bg-sidebar-hover hover:text-foreground',
                    )}
                  >
                    <GearSix
                      weight={tab === 'settings' ? 'fill' : 'regular'}
                      className="size-4 shrink-0"
                    />
                    <span>设置</span>
                  </button>

                  <div className="flex items-center gap-1">
                    <Tooltip
                      content={
                        hasAppUpdate
                          ? `发现新版本 v${updateInfo?.latestVersion}，前往设置更新`
                          : `Zevan v${PACKAGE_VERSION}`
                      }
                      side="top"
                      sideOffset={6}
                    >
                      <button
                        type="button"
                        onPointerDown={preloadSettings}
                        onMouseEnter={preloadSettings}
                        onFocus={preloadSettings}
                        onClick={() => navigateTab('settings')}
                        className="relative inline-flex h-7 items-center rounded-[6px] px-1.5 font-mono text-[0.65625rem] text-ink-3 transition-colors hover:bg-sidebar-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
                      >
                        <span>v{PACKAGE_VERSION}</span>
                        {hasAppUpdate && (
                          <span
                            aria-hidden="true"
                            className="absolute top-1 right-0.5 size-[6px] rounded-full bg-amber-500"
                          />
                        )}
                      </button>
                    </Tooltip>

                    {!inTauri && (
                      <Tooltip content="配置管理令牌" side="top" sideOffset={6}>
                        <button
                          type="button"
                          aria-label="配置管理令牌"
                          onClick={() => {
                            setTokenInput(getAdminToken());
                            setAuthReason(null);
                            setTokenDialogOpen(true);
                          }}
                          className="grid size-7 place-items-center rounded-[7px] text-ink-3 transition-colors hover:bg-sidebar-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
                        >
                          <Key className="size-3.5" />
                        </button>
                      </Tooltip>
                    )}

                    <Tooltip
                      content={`主题：${THEME_MODE_LABELS[mode]}（点击切换）`}
                      side="top"
                      sideOffset={6}
                    >
                      <button
                        type="button"
                        aria-label={`切换外观主题，当前为${THEME_MODE_LABELS[mode]}`}
                        onClick={handleCycleTheme}
                        className="grid size-7 place-items-center rounded-[7px] text-ink-2 transition-colors hover:bg-sidebar-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
                      >
                        <ThemeCycleIcon weight="regular" className="size-4" />
                      </button>
                    </Tooltip>
                  </div>
                </div>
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
                  content={
                    sidebarCollapsed
                      ? `展开侧边栏 (${MOD_KEY_LABEL}B)`
                      : `收起侧边栏 (${MOD_KEY_LABEL}B)`
                  }
                  side="bottom"
                  sideOffset={6}
                >
                  <button
                    type="button"
                    data-tauri-no-drag
                    aria-label={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
                    aria-pressed={sidebarCollapsed}
                    onClick={toggleSidebarCollapsed}
                    className="relative grid size-7 shrink-0 place-items-center rounded-[7px] text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-0.5"
                  >
                    <SidebarSimple className="size-4" weight="regular" />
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
                    ariaLabel="项目管理用途说明"
                    side="bottom"
                    noDrag
                    content="按目录隔离项目专属 MCP；默认 /gateway 自动切换，?project=<id> 强隔离加载。"
                  />
                )}
              </div>

              <div className="flex h-full shrink-0 items-center gap-2">
                <WindowControls closeToTray={overview?.closeToTray !== false} />
              </div>
            </header>

            {/* 主画布非滚动视口层：承载滚动内容与随画布同步伸缩的抽屉遮罩宿主 */}
            <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
              {/* 主画布滚动容器 */}
              <div
                ref={mainScrollRef}
                className={cn(
                  'relative min-h-0 flex-1',
                  tab === 'upstreams' || (tab === 'projects' && selectedProjectId)
                    ? 'h-full overflow-hidden p-0'
                    : 'overflow-y-auto px-[1.375rem] pt-[1.25rem]',
                )}
              >
                <div
                  key={viewKey}
                  data-page-view={viewKey}
                  className={cn(
                    'flex min-h-full min-w-0 flex-col',
                    viewTransitionEnabled && !reduce && 'zv-page-enter',
                    tab === 'upstreams' || (tab === 'projects' && selectedProjectId)
                      ? 'h-full pb-0'
                      : 'pb-[22px]',
                  )}
                >
                  <SectionErrorBoundary title={pageTitles[tab]} resetKey={viewKey}>
                    {tab === 'overview' && (
                      <OverviewPage
                        data={overview}
                        upstreams={upstreamsIndex}
                        onRefresh={triggerLocalRefresh}
                        onSubscribeGatewayEvent={subscribeGatewayEvent}
                        onNavigateTab={navigateTab}
                        onOpenUpstream={openUpstreamDetail}
                      />
                    )}
                    {tab !== 'overview' && (
                      <Suspense
                        fallback={
                          <div
                            aria-busy="true"
                            className="flex min-h-[240px] flex-1 items-center justify-center text-[0.75rem] text-ink-3"
                          >
                            加载视图…
                          </div>
                        }
                      >
                        {tab === 'upstreams' &&
                          upstreamsEntry.render({
                            refreshTrigger: dataVersion,
                            sharedUpstreams: overview ? upstreamsIndex : undefined,
                            sharedProjects: overview?.projects,
                            focusUpstream,
                            onClearFocus: () => setFocusUpstream(null),
                            onChanged: triggerLocalRefresh,
                          })}
                        {tab === 'projects' &&
                          projectsEntry.render({
                            selectedProjectId,
                            onSelectProject: handleSelectProject,
                            refreshTrigger: dataVersion,
                            onSubscribeGatewayEvent: subscribeGatewayEvent,
                            onOpenUpstream: openUpstreamDetail,
                            onChanged: triggerLocalRefresh,
                          })}
                        {tab === 'tokens' &&
                          tokensEntry.render({
                            refreshTrigger: dataVersion,
                            overview,
                            upstreams: upstreamsIndex,
                            onSaved: triggerLocalRefresh,
                          })}
                        {tab === 'import' &&
                          importEntry.render({
                            onImported: () => {
                              triggerLocalRefresh();
                              navigateTab('upstreams');
                            },
                          })}
                        {tab === 'calls' &&
                          callsEntry.render({
                            refreshTrigger: dataVersion,
                            projects: overview?.projects,
                            sharedUpstreams: overview ? upstreamsIndex : undefined,
                            onCleared: triggerLocalRefresh,
                            onOpenUpstream: openUpstreamDetail,
                          })}
                        {tab === 'settings' &&
                          settingsEntry.render({
                            refreshTrigger: dataVersion,
                            onSaved: triggerLocalRefresh,
                            onDirtyChange: setSettingsDirtyCount,
                          })}
                      </Suspense>
                    )}
                  </SectionErrorBoundary>
                </div>
              </div>

              {/* 抽屉遮罩挂载锚点 */}
              <div
                id={APP_MAIN_OVERLAY_HOST_ID}
                className="pointer-events-none absolute inset-0 z-50 overflow-hidden"
              />
            </div>
          </main>

          {/* 全局 Ctrl+K 快捷命令面板仅打开时挂载 */}
          {paletteOpen && (
            <Suspense fallback={null}>
              {commandPaletteEntry.render({
                open: paletteOpen,
                onOpenChange: setPaletteOpen,
                disabled: !isAuthenticated || tokenDialogOpen,
                items: commandItems,
                recent: 'zevan-cmd-recent',
                placeholder: '搜索页面、MCP 服务、项目或快捷操作…',
                emptyMessage: '未找到匹配的命令或资源',
                labels: {
                  close: '关闭命令面板',
                  dialog: '全局命令面板',
                  list: '命令列表',
                  results: '结果',
                  navigate: '选择',
                  select: '打开',
                  dismiss: '关闭',
                  recent: '最近使用',
                  clearRecent: '清空最近记录',
                },
              })}
            </Suspense>
          )}

          {/* 设置页未保存修改离开确认 */}
          <ConfirmDialog
            open={pendingNavAfterDirty !== null}
            onOpenChange={(open) => {
              if (!open) setPendingNavAfterDirty(null);
            }}
            title={`基础运行有 ${settingsDirtyCount} 项未保存修改`}
            description="离开设置页将放弃当前未保存的草稿，确认继续切换页面？"
            confirmText="放弃并离开"
            cancelText="留在当前页"
            onConfirm={() => {
              if (!pendingNavAfterDirty) return;
              const target = pendingNavAfterDirty;
              setPendingNavAfterDirty(null);
              setSettingsDirtyCount(0);
              applyNavigation(target);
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
                    if (
                      isImeComposingEvent({
                        isComposing: e.nativeEvent.isComposing,
                        keyCode: e.keyCode,
                      })
                    ) {
                      return;
                    }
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
