import {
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
import { getErrorMessage } from '@/lib/format';
import { LocaleProvider, useI18n } from '@/lib/i18n';
import {
  isImeComposingEvent,
  resolveGlobalShortcutAction,
  shouldToggleCommandPalette,
} from '@/lib/keyboard-guards';
import { isResolvedLanguage, isUiLanguage } from '@/lib/locale-core';
import { getLocalIntentEpoch, hasPendingLocalLanguageWrite, translate } from '@/lib/locale-store';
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
import { appToast, notifyRecheckOfflineResult, ToastHost, useCopyFeedback } from '@/lib/toast';
import { countActiveOverviewPending } from '@/lib/upstream-alerts';
import { isTrueOfflineUpstream } from '@/lib/upstream-health';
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
  const handleLocalePersistError = useCallback((err: unknown) => {
    appToast.error(translate('settings.language.saveFailedToast'), getErrorMessage(err));
  }, []);

  return (
    <LocaleProvider onPersistError={handleLocalePersistError}>
      <AppShell />
    </LocaleProvider>
  );
}

function AppShell() {
  const { mode, setMode } = useTheme();
  const { syncFromServer, t, plural } = useI18n();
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

  // Track latest overview fetch sequence and last local write timestamp to coalesce redundant SSE refreshes
  const fetchSeqRef = useRef(0);
  const lastLocalRefreshAtRef = useRef(0);
  // Shared global event stream subscribers
  const gatewayListenersRef = useRef<Set<(ev: GatewayEvent) => void>>(new Set());
  const statusRefreshTimerRef = useRef<number | null>(null);
  const mainScrollRef = useRef<HTMLDivElement | null>(null);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [tokenDialogOpen, setTokenDialogOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [authReason, setAuthReason] = useState<string | null>(null);
  const { copied: gatewayCopied, copy: copyGatewayUrl } = useCopyFeedback();

  // Toggle sidebar collapsed state
  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarTransitionEnabled(true);
    setSidebarCollapsed((prev) => !prev);
  }, []);

  // Sync sidebar width, titlebar height CSS variables, and persisted state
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

  // Silently preload remaining tab chunks during idle time after initial render settles
  useEffect(() => scheduleIdleTabPreload(), []);

  // Reset main scroll container position when switching primary views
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

  // Bind command palette (Ctrl+K), sidebar toggle (Ctrl+B), and primary tab shortcuts (Ctrl+1~6)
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
        setAuthReason(translate('shell.tokenDialog.authRequired'));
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

  // Subscribe to desktop updater results to light up the footer version dot
  useEffect(() => {
    return subscribeAppUpdateCheck((res) => {
      setUpdateInfo(res);
    });
  }, []);

  // Sync authoritative language from config.json on startup and trigger silent desktop update check.
  useEffect(() => {
    if (!isAuthenticated) return;
    let cancelled = false;
    const intentEpoch = getLocalIntentEpoch();
    void getSettings()
      .then((res) => {
        if (cancelled) return;
        if (
          getLocalIntentEpoch() === intentEpoch &&
          isUiLanguage(res.config?.language) &&
          isResolvedLanguage(res.resolvedLanguage)
        ) {
          void syncFromServer(res.config.language, res.resolvedLanguage);
        }
        if (inTauri && res.config?.autoCheckUpdates && !hasAutoCheckedAppUpdate()) {
          markAutoCheckedAppUpdate();
          void checkAppUpdate().catch(() => {});
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, inTauri, syncFromServer]);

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
        if (ev.type === 'locale_changed') {
          if (!hasPendingLocalLanguageWrite())
            void syncFromServer(ev.language, ev.resolvedLanguage);
          scheduleStatusRefresh(false);
        } else if (
          ev.type === 'resync_required' ||
          ev.type === 'upstream_status_changed' ||
          ev.type === 'upstream_waking' ||
          ev.type === 'tool_overrides_changed' ||
          ev.type === 'sessions_sync_changed'
        ) {
          scheduleStatusRefresh(ev.type === 'resync_required');
        }
        for (const listener of gatewayListenersRef.current) listener(ev);
      },
      (connected) => {
        if (!connected) return;
        if (hasConnectedOnce) triggerGlobalRefresh('sse');
        else hasConnectedOnce = true;
      },
    );

    return () => {
      if (statusRefreshTimerRef.current !== null) {
        window.clearTimeout(statusRefreshTimerRef.current);
        statusRefreshTimerRef.current = null;
      }
      unsubscribe();
    };
  }, [isAuthenticated, triggerGlobalRefresh, syncFromServer]);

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
      appToast.error(t('palette.action.recheckOfflineFailed'), getErrorMessage(err));
    }
  }, [triggerGlobalRefresh, t]);

  const gatewayUrl =
    overview?.mcpBaseUrl ||
    (overview?.listen ? `http://${overview.listen}/gateway` : DEFAULT_GATEWAY_URL);

  const pendingTotal = countActiveOverviewPending(overview?.pending, overview?.activeProjectIds);

  // Light up the 6px MCP services dot only when an enabled service is genuinely offline
  const upstreamAlertCount = useMemo(
    () => upstreamsIndex.filter((u) => isTrueOfflineUpstream(u)).length,
    [upstreamsIndex],
  );
  const hasUpstreamAlert = upstreamAlertCount > 0;

  // Count project-scoped services for sidebar project shortcuts
  const projectExclusiveCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const u of upstreamsIndex) {
      if (u.scope === 'global') continue;
      map.set(u.scope, (map.get(u.scope) ?? 0) + 1);
    }
    return map;
  }, [upstreamsIndex]);

  const themeModeLabel =
    mode === 'light' ? t('theme.light') : mode === 'dark' ? t('theme.dark') : t('theme.system');

  const workbenchItems: NavGroupItem[] = [
    {
      key: 'overview',
      title: t('nav.overview'),
      icon: SquaresFour,
      shortcutIndex: 1,
      count: pendingTotal > 0 ? pendingTotal : undefined,
    },
    {
      key: 'upstreams',
      title: t('nav.upstreams'),
      icon: LinkSimpleHorizontal,
      strokeOnly: true,
      shortcutIndex: 2,
      count: upstreamsIndex.length > 0 ? upstreamsIndex.length : undefined,
      amberDot: hasUpstreamAlert,
      amberDotTip: t('nav.upstreamAlertTip', { count: upstreamAlertCount }),
    },
    {
      key: 'projects',
      title: t('nav.projects'),
      icon: FolderSimple,
      shortcutIndex: 3,
      count: overview && overview.projects.length > 0 ? overview.projects.length : undefined,
    },
  ];

  const opsItems: NavGroupItem[] = [
    {
      key: 'tokens',
      title: t('nav.tokens'),
      icon: Key,
      shortcutIndex: 4,
      count:
        overview?.entryTokenCount && overview.entryTokenCount > 0
          ? overview.entryTokenCount
          : undefined,
    },
    { key: 'import', title: t('nav.import'), icon: DownloadSimple, shortcutIndex: 5 },
    { key: 'calls', title: t('nav.calls'), icon: ListBullets, shortcutIndex: 6 },
  ];

  const pageTitles: Record<NavTab, string> = {
    overview: t('nav.overview'),
    upstreams: t('nav.upstreams'),
    projects: selectedProjectId
      ? t('nav.projectsWithId', { projectId: selectedProjectId })
      : t('nav.projects'),
    tokens: t('nav.tokens'),
    import: t('nav.import'),
    calls: t('nav.calls'),
    settings: t('nav.settings'),
  };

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
        {/* Edge-to-edge split pane layout */}
        <div
          data-tauri-drag-region
          className="relative flex h-dvh w-full gap-0 overflow-hidden bg-frame p-0 text-foreground"
        >
          {/* Left workbench sidebar (244px expanded / 56px collapsed) */}
          <aside
            data-tauri-drag-region
            className={cn(
              'flex w-[var(--zv-sidebar-width)] shrink-0 flex-col overflow-hidden px-[8px] py-2.5 select-none',
              sidebarTransitionEnabled &&
                !reduce &&
                'transition-[width] duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)]',
            )}
          >
            {/* Frameless single-row brand header with click-to-copy status badge */}
            <SidebarBrandHeader
              collapsed={sidebarCollapsed}
              connected={Boolean(overview)}
              gatewayUrl={gatewayUrl}
              copied={gatewayCopied}
              collapsedDotClassName={sidebarCollapsedDotTransition}
              onCopyGatewayUrl={() =>
                void copyGatewayUrl(gatewayUrl, t('shell.brand.copiedGatewayUrl'))
              }
              onDoubleClick={handleHeaderDoubleClick}
            />

            {/* Global Ctrl+K command palette trigger */}
            <div className="mb-2.5 shrink-0" data-tauri-no-drag>
              <Tooltip
                content={t('nav.quickJump', { shortcut: IS_MAC_PLATFORM ? '⌘K' : 'Ctrl K' })}
                side="right"
                sideOffset={10}
                disabled={!sidebarCollapsed}
              >
                <button
                  type="button"
                  aria-label={sidebarCollapsed ? t('nav.quickJumpAria') : undefined}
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
                      'flex min-w-0 flex-1 items-center justify-between gap-2 whitespace-nowrap text-ink-3',
                      sidebarLabelTransition,
                    )}
                  >
                    <span className="min-w-0 truncate">{t('nav.quickJumpPlaceholder')}</span>
                    <kbd className="shrink-0 rounded-[5px] border border-border bg-card px-1.5 py-[1px] font-mono text-[0.625rem] font-medium text-ink-3">
                      {IS_MAC_PLATFORM ? '⌘K' : 'Ctrl K'}
                    </kbd>
                  </span>
                </button>
              </Tooltip>
            </div>

            {/* Dual-group sidebar navigation */}
            <nav
              className="flex flex-1 flex-col gap-0.5 overflow-x-hidden overflow-y-auto pb-2"
              data-tauri-no-drag
            >
              {!sidebarCollapsed && (
                <div className="truncate px-2.5 pt-0.5 pb-1 text-[0.65625rem] font-semibold tracking-wide text-ink-3/85">
                  {t('nav.group.workbench')}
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

              {sidebarCollapsed ? (
                <div className="my-1.5 h-px w-full bg-border/75" />
              ) : (
                <div className="mt-3 truncate px-2.5 pt-0.5 pb-1 text-[0.65625rem] font-semibold tracking-wide text-ink-3/85">
                  {t('nav.group.ops')}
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

            {/* Persistent resource usage summary trigger and popover above sidebar footer */}
            <SidebarResourceUsage
              overview={overview}
              upstreams={upstreamsIndex}
              collapsed={sidebarCollapsed}
              onOpenUpstream={openUpstreamDetail}
              onRefresh={triggerLocalRefresh}
            />

            {/* Single-row footer bar: Settings + version badge + theme cycle button */}
            <div className="shrink-0 border-t border-border pt-2" data-tauri-no-drag>
              {sidebarCollapsed ? (
                <div className="flex flex-col items-center gap-1">
                  <Tooltip
                    content={
                      hasAppUpdate
                        ? t('nav.settingsWithUpdate', { version: updateInfo?.latestVersion ?? '' })
                        : t('nav.settingsWithVersion', { version: PACKAGE_VERSION })
                    }
                    side="right"
                    sideOffset={10}
                  >
                    <button
                      type="button"
                      aria-label={t('nav.settings')}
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
                    content={t('theme.cycleTooltip', { label: themeModeLabel })}
                    side="right"
                    sideOffset={10}
                  >
                    <button
                      type="button"
                      aria-label={t('theme.cycleAria', { label: themeModeLabel })}
                      onClick={handleCycleTheme}
                      className="grid h-8 w-full place-items-center rounded-[8px] text-ink-2 transition-colors hover:bg-sidebar-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35 cursor-pointer"
                    >
                      <ThemeCycleIcon weight="regular" className="size-4" />
                    </button>
                  </Tooltip>

                  {!inTauri && (
                    <Tooltip content={t('nav.adminTokenConfig')} side="right" sideOffset={10}>
                      <button
                        type="button"
                        aria-label={t('nav.adminTokenConfig')}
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
                <div className="flex h-8 min-w-0 items-center justify-between gap-1">
                  <Tooltip content={t('nav.settings')} side="top" sideOffset={6}>
                    <button
                      type="button"
                      title={t('nav.settings')}
                      onPointerDown={preloadSettings}
                      onMouseEnter={preloadSettings}
                      onFocus={preloadSettings}
                      onClick={() => navigateTab('settings')}
                      className={cn(
                        'press inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 overflow-hidden rounded-[8px] px-2 text-[0.78125rem] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
                        tab === 'settings'
                          ? 'bg-sidebar-active font-semibold text-foreground shadow-[var(--nav-shadow)]'
                          : 'font-medium text-ink-2 hover:bg-sidebar-hover hover:text-foreground',
                      )}
                    >
                      <GearSix
                        weight={tab === 'settings' ? 'fill' : 'regular'}
                        className="size-4 shrink-0"
                      />
                      <span className="min-w-0 truncate">{t('nav.settings')}</span>
                    </button>
                  </Tooltip>

                  <div className="flex shrink-0 items-center gap-1">
                    <Tooltip
                      content={
                        hasAppUpdate
                          ? t('nav.versionUpdateTip', {
                              version: updateInfo?.latestVersion ?? '',
                            })
                          : t('nav.versionTooltip', { version: PACKAGE_VERSION })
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
                        className="relative inline-flex h-7 shrink-0 items-center rounded-[6px] px-1.5 font-mono text-[0.65625rem] text-ink-3 transition-colors hover:bg-sidebar-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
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
                      <Tooltip content={t('nav.adminTokenConfig')} side="top" sideOffset={6}>
                        <button
                          type="button"
                          aria-label={t('nav.adminTokenConfig')}
                          onClick={() => {
                            setTokenInput(getAdminToken());
                            setAuthReason(null);
                            setTokenDialogOpen(true);
                          }}
                          className="grid size-7 shrink-0 place-items-center rounded-[7px] text-ink-3 transition-colors hover:bg-sidebar-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
                        >
                          <Key className="size-3.5" />
                        </button>
                      </Tooltip>
                    )}

                    <Tooltip
                      content={t('theme.cycleTooltip', { label: themeModeLabel })}
                      side="top"
                      sideOffset={6}
                    >
                      <button
                        type="button"
                        aria-label={t('theme.cycleAria', { label: themeModeLabel })}
                        onClick={handleCycleTheme}
                        className="grid size-7 shrink-0 place-items-center rounded-[7px] text-ink-2 transition-colors hover:bg-sidebar-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
                      >
                        <ThemeCycleIcon weight="regular" className="size-4" />
                      </button>
                    </Tooltip>
                  </div>
                </div>
              )}
            </div>
          </aside>

          {/* Right main canvas */}
          <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-l-[14px] border-l border-border bg-card shadow-[-1px_0_12px_rgba(0,0,0,0.035)] dark:shadow-none">
            {/* 44px integrated titlebar */}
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
                      ? t('nav.sidebarExpandShortcut', { shortcut: `${MOD_KEY_LABEL}B` })
                      : t('nav.sidebarCollapseShortcut', { shortcut: `${MOD_KEY_LABEL}B` })
                  }
                  side="bottom"
                  sideOffset={6}
                >
                  <button
                    type="button"
                    data-tauri-no-drag
                    aria-label={
                      sidebarCollapsed ? t('nav.sidebarExpand') : t('nav.sidebarCollapse')
                    }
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
                    ariaLabel={t('nav.projectsTooltipAria')}
                    side="bottom"
                    noDrag
                    content={t('nav.projectsTooltip')}
                  />
                )}
              </div>

              <div className="flex h-full shrink-0 items-center gap-2">
                <WindowControls closeToTray={overview?.closeToTray !== false} />
              </div>
            </header>

            {/* Non-scrolling viewport layer hosting scrollable content and synced drawer backdrop */}
            <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
              {/* Main canvas scroll container */}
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
                            {t('common.loadingView')}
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

              {/* Drawer backdrop portal anchor */}
              <div
                id={APP_MAIN_OVERLAY_HOST_ID}
                className="pointer-events-none absolute inset-0 z-50 overflow-hidden"
              />
            </div>
          </main>

          {/* Global Ctrl+K command palette mounted lazily on open */}
          {paletteOpen && (
            <Suspense fallback={null}>
              {commandPaletteEntry.render({
                open: paletteOpen,
                onOpenChange: setPaletteOpen,
                disabled: !isAuthenticated || tokenDialogOpen,
                overview,
                upstreamsIndex,
                projectExclusiveCounts,
                gatewayUrl,
                sidebarCollapsed,
                modKeyLabel: MOD_KEY_LABEL,
                onNavigateTab: navigateTab,
                onOpenUpstreamDetail: openUpstreamDetail,
                onRecheckOffline: () => void handleRecheckOfflineFromPalette(),
                onRefresh: () => triggerGlobalRefresh(),
                onToggleSidebar: toggleSidebarCollapsed,
                onSetTheme: setMode,
              })}
            </Suspense>
          )}

          {/* Unsaved runtime settings navigation confirmation */}
          <ConfirmDialog
            open={pendingNavAfterDirty !== null}
            onOpenChange={(open) => {
              if (!open) setPendingNavAfterDirty(null);
            }}
            title={plural(settingsDirtyCount, {
              one: t('shell.dirtyNav.titleOne'),
              other: t('shell.dirtyNav.title', { count: settingsDirtyCount }),
            })}
            description={t('shell.dirtyNav.description')}
            confirmText={t('shell.dirtyNav.confirm')}
            cancelText={t('shell.dirtyNav.cancel')}
            onConfirm={() => {
              if (!pendingNavAfterDirty) return;
              const target = pendingNavAfterDirty;
              setPendingNavAfterDirty(null);
              setSettingsDirtyCount(0);
              applyNavigation(target);
            }}
          />

          {/* Admin token authentication dialog */}
          <Dialog open={tokenDialogOpen} onOpenChange={setTokenDialogOpen}>
            <DialogContent className="max-w-md">
              <DialogHeader>
                <DialogTitle>{t('shell.tokenDialog.title')}</DialogTitle>
                <DialogDescription>
                  {authReason || t('shell.tokenDialog.defaultDesc')}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5 py-1">
                <Label>{t('shell.tokenDialog.tokenLabel')}</Label>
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
                  {t('common.close')}
                </Button>
                <Button
                  size="sm"
                  onClick={() => {
                    setAdminToken(tokenInput);
                    setTokenDialogOpen(false);
                    triggerGlobalRefresh();
                  }}
                >
                  {t('shell.tokenDialog.saveAndConnect')}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          {/* Bottom-right stacked toasts */}
          <ToastHost />
        </div>
      </TooltipProvider>
    </MotionConfig>
  );
}
