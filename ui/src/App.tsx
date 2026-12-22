import { SidebarSimple } from '@phosphor-icons/react';
import { MotionConfig, useReducedMotion } from 'motion/react';
import type React from 'react';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BackToTopButton } from '@/components/back-to-top-button';
import { SectionErrorBoundary } from '@/components/error-boundary';
import { SidebarNav, type SidebarNavGroup } from '@/components/layout/SidebarNav';
import { Tooltip, TooltipProvider } from '@/components/motion/tooltip';
import type { SettingsSectionId } from '@/components/settings/settings-nav';
import {
  DEFAULT_GATEWAY_URL,
  SIDEBAR_COLLAPSED_WIDTH_PX,
  SIDEBAR_EXPANDED_WIDTH_PX,
  SidebarBrandHeader,
} from '@/components/sidebar-brand-header';
import { SidebarFooter } from '@/components/sidebar-footer';
import {
  type NavGroupItem,
  resolveSidebarTransitionClasses,
} from '@/components/sidebar-nav-button';
import {
  SidebarClientsIcon,
  SidebarLogsIcon,
  SidebarMcpIcon,
  SidebarOverviewIcon,
  SidebarProjectsIcon,
  SidebarSearchIcon,
  SidebarSkillsIcon,
} from '@/components/sidebar-nav-icons';
import { SidebarResourceUsage } from '@/components/sidebar-resource-usage';
import { APP_MAIN_OVERLAY_HOST_ID } from '@/components/ui/overlays';
import { WindowControls } from '@/components/window-controls';
import type { NavTab } from '@/components/zevan-glyph';
import {
  fetchOverview as fetchOverviewApi,
  getSettings,
  listUpstreams,
  type OverviewResponse,
  recheckOfflineUpstreams,
  UnauthorizedError,
  type UpstreamSummary,
} from '@/lib/api';
import { updateCacheProtectionState } from '@/lib/cache-protection';
import { getErrorMessage } from '@/lib/format';
import { LocaleProvider, useI18n } from '@/lib/i18n';
import {
  type DirtyNavSource,
  MOD_KEY_LABEL,
  QUICK_JUMP_KEY,
  resolveDirtyNavDialog,
  resolveDirtyNavSource,
  resolveGlobalShortcutAction,
  shouldToggleCommandPalette,
} from '@/lib/keyboard-guards';
import { isResolvedLanguage, isUiLanguage } from '@/lib/locale-core';
import { getLocalIntentEpoch, translate } from '@/lib/locale-store';
import { clearPageCache } from '@/lib/page-cache';
import type { ProjectDetailTab } from '@/lib/project-helpers';
import { countProjectBoundServices } from '@/lib/project-scope';
import { SkillBatchJobProvider, useOptionalSkillBatchJobs } from '@/lib/skill-batch-jobs';
import {
  checkAppUpdate,
  getCachedAppUpdateCheck,
  hasAutoCheckedAppUpdate,
  isTauriDesktop,
  markAutoCheckedAppUpdate,
  subscribeAppUpdateCheck,
  toggleMaximizeDesktopWindow,
} from '@/lib/tauri';
import { useTheme } from '@/lib/theme';
import { appToast, notifyRecheckOfflineResult, ToastHost, useCopyFeedback } from '@/lib/toast';
import { countActiveOfflineUpstreams, countActiveOverviewPending } from '@/lib/upstream-alerts';
import { useGatewayEvents } from '@/lib/use-gateway-events';
import { cn } from '@/lib/utils';
import {
  adminTokenDialogEntry,
  callsEntry,
  commandPaletteEntry,
  confirmDialogEntry,
  infoTooltipEntry,
  type NavTarget,
  preloadCommandPalette,
  preloadTab,
  projectsEntry,
  scheduleIdleTabPreload,
  settingsEntry,
  skillBatchJobCardEntry,
  skillsEntry,
  tokensEntry,
  upstreamsEntry,
} from '@/pages/lazy-tabs';
import { OverviewPage } from '@/pages/overview-page';
import { useSkillsCount } from '@/pages/skills/use-skills-count';
import type { SkillsNavigationRequest } from '@/pages/skills-page';
import type { McpSubTab } from '@/pages/upstreams-page';
import { version as PACKAGE_VERSION } from '../package.json';

const SIDEBAR_STORAGE_KEY = 'zevan_sidebar_collapsed';
const SIDEBAR_EXPANDED_WIDTH = `${SIDEBAR_EXPANDED_WIDTH_PX}px`;
const SIDEBAR_COLLAPSED_WIDTH = `${SIDEBAR_COLLAPSED_WIDTH_PX}px`;
const HEADER_HEIGHT = '44px';

const NEXT_THEME_MODE = { system: 'light', light: 'dark', dark: 'system' } as const;
const PRIMARY_SHORTCUT_TABS: readonly NavTab[] = [
  'overview',
  'upstreams',
  'skills',
  'projects',
  'tokens',
  'calls',
];
const FOCUS_RING_CLS = 'zv-focus-ring';
let nextSkillsNavNonce = 0;
let nextUpstreamsNavNonce = 0;

/** Defers loading the lazy SkillBatchJobCard chunk until at least one batch job is visible. */
function SkillBatchJobCardHost() {
  const ctx = useOptionalSkillBatchJobs();
  if (!ctx?.visibleJob) return null;
  return <Suspense fallback={null}>{skillBatchJobCardEntry.render({})}</Suspense>;
}

export function App() {
  const onPersistError = useCallback((err: unknown) => {
    appToast.error(translate('settings.language.saveFailedToast'), getErrorMessage(err));
  }, []);
  return (
    <LocaleProvider onPersistError={onPersistError}>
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
  const [projectDetailTab, setProjectDetailTab] = useState<ProjectDetailTab | undefined>(undefined);
  const [skillsNavReq, setSkillsNavReq] = useState<SkillsNavigationRequest | null>(null);
  const [skillsResetSignal, setSkillsResetSignal] = useState(0);
  const [skillsForceRefreshSeq, setSkillsForceRefreshSeq] = useState(0);
  const [projectsResetSignal, setProjectsResetSignal] = useState(0);
  const [focusUpstream, setFocusUpstream] = useState<{ scope: string; name: string } | null>(null);
  const [upstreamsSubTabReq, setUpstreamsSubTabReq] = useState<{
    tab: McpSubTab;
    nonce: number;
  } | null>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId | undefined>(undefined);
  const [settingsDirtyCount, setSettingsDirtyCount] = useState(0);
  const skillsDirtyRef = useRef(false);
  const [pendingNavAfterDirty, setPendingNavAfterDirty] = useState<{
    target: NavTarget;
    source: DirtyNavSource;
  } | null>(null);

  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [upstreamsIndex, setUpstreamsIndex] = useState<UpstreamSummary[]>([]);

  const [dataVersion, setDataVersion] = useState(0);
  const [updateInfo, setUpdateInfo] = useState(() => getCachedAppUpdateCheck());
  const fetchSeqRef = useRef(0);
  const mainScrollRef = useRef<HTMLDivElement | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [tokenDialogOpen, setTokenDialogOpen] = useState(false);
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

  const [initialCallId, setInitialCallId] = useState<number | null | undefined>();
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
    setProjectDetailTab(undefined);
    setSelectedProjectId(projectId);
  }, []);

  const applyNavigation = useCallback(
    (target: NavTarget) => {
      preloadTab(target.tab);
      setViewTransitionEnabled(true);
      if (target.upstream) setFocusUpstream(target.upstream);
      else if (target.upstreamsSubTab) setFocusUpstream(null);
      if (target.tab === 'upstreams' && target.upstreamsSubTab) {
        setUpstreamsSubTabReq({ tab: target.upstreamsSubTab, nonce: ++nextUpstreamsNavNonce });
      } else if (target.tab !== 'upstreams' || target.upstream) {
        setUpstreamsSubTabReq(null);
      }
      if (target.tab === 'skills' && !target.skills && tab === 'skills') {
        setSkillsResetSignal((n) => n + 1);
      }
      if (target.tab === 'projects' && !target.projectId && tab === 'projects') {
        setProjectsResetSignal((n) => n + 1);
      }
      setSkillsNavReq(
        target.tab === 'skills' && target.skills
          ? { ...target.skills, nonce: ++nextSkillsNavNonce }
          : null,
      );
      setInitialCallId(target.tab === 'calls' ? target.callId : undefined);
      setSettingsSection(target.tab === 'settings' ? target.settingsSection : undefined);
      setProjectDetailTab(target.tab === 'projects' ? target.projectTab : undefined);
      setSelectedProjectId(target.tab === 'projects' ? (target.projectId ?? null) : null);
      setTab(target.tab);
    },
    [tab],
  );

  const handleSkillsDirtyChange = useCallback((dirty: boolean) => {
    skillsDirtyRef.current = dirty;
  }, []);

  const requestNavigate = useCallback(
    (target: NavTarget) => {
      const normalized: NavTarget =
        target.tab === 'import'
          ? { ...target, tab: 'upstreams', upstreamsSubTab: 'discovered' }
          : target;
      preloadTab(normalized.tab);
      const source = resolveDirtyNavSource({
        currentTab: tab,
        nextTab: normalized.tab,
        hasSkillsSubTarget: Boolean(normalized.skills),
        resetSkills: tab === 'skills' && normalized.tab === 'skills' && !normalized.skills,
        settingsDirtyCount,
        skillsDirty: skillsDirtyRef.current,
      });
      if (source) return void setPendingNavAfterDirty({ target: normalized, source });
      applyNavigation(normalized);
    },
    [tab, settingsDirtyCount, applyNavigation],
  );

  const navigateTab = useCallback(
    (next: NavTab, projectId?: string, extra?: Omit<NavTarget, 'tab' | 'projectId'>) =>
      requestNavigate({ tab: next, projectId, ...extra }),
    [requestNavigate],
  );

  const openProjectTab = useCallback(
    (pid: string, projectTab: ProjectDetailTab) => navigateTab('projects', pid, { projectTab }),
    [navigateTab],
  );
  const openSkillsSubTab = (subTab: 'library' | 'local') =>
    navigateTab('skills', undefined, { skills: { subTab } });
  const openProjectSkill = (skills: Pick<SkillsNavigationRequest, 'skillId' | 'externalPreview'>) =>
    navigateTab('skills', undefined, {
      skills: {
        ...skills,
        returnProjectId: selectedProjectId,
        returnProjectName: overview?.projects.find((p) => p.id === selectedProjectId)?.name ?? null,
      },
    });
  const isAuthenticated = Boolean(overview);
  const {
    count: skillsCount,
    observer,
    refreshCount,
    adjustCount,
  } = useSkillsCount(isAuthenticated);
  const {
    streamReady,
    refreshSeq,
    projectSkillVersion,
    triggerGlobalRefresh,
    subscribeGatewayEvent,
    publishSkillChange,
  } = useGatewayEvents(isAuthenticated, refreshCount);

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
        setAuthReason(translate('shell.tokenDialog.authRequired'));
        setTokenDialogOpen(true);
      }
    }
  }, [inTauri]);

  useEffect(() => {
    void refreshSeq;
    void fetchOverview();
  }, [fetchOverview, refreshSeq]);

  const triggerLocalRefresh = useCallback(
    () => triggerGlobalRefresh('local'),
    [triggerGlobalRefresh],
  );
  const handlePaletteRefresh = useCallback(() => {
    clearPageCache('skills:');
    triggerGlobalRefresh();
    refreshCount();
    if (tab === 'skills') setSkillsForceRefreshSeq((n) => n + 1);
  }, [refreshCount, tab, triggerGlobalRefresh]);
  // Subscribe to desktop updater results to light up the footer version dot
  useEffect(() => subscribeAppUpdateCheck(setUpdateInfo), []);

  // Sync authoritative language and runtime thresholds from config.json on startup and trigger silent desktop update check.
  useEffect(() => {
    if (!isAuthenticated) return;
    let cancelled = false;
    const intentEpoch = getLocalIntentEpoch();
    void getSettings()
      .then((res) => {
        if (cancelled) return;
        updateCacheProtectionState(res);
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

  const openUpstreamDetail = useCallback(
    (scope: string, name: string) =>
      requestNavigate({ tab: 'upstreams', upstream: { scope, name } }),
    [requestNavigate],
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

  const pendingTotal = countActiveOverviewPending(
    overview?.pending,
    overview?.activeProjectIds,
    upstreamsIndex,
  );
  // Light up the 6px MCP services dot only when an active (non-unassigned) enabled service is offline
  const upstreamAlertCount = useMemo(
    () => countActiveOfflineUpstreams(upstreamsIndex),
    [upstreamsIndex],
  );
  const hasUpstreamAlert = upstreamAlertCount > 0;

  // Count project-bound services for command palette project badges
  const projectExclusiveCounts = useMemo(
    () => countProjectBoundServices(upstreamsIndex),
    [upstreamsIndex],
  );

  const posCount = (n?: number) => (n && n > 0 ? n : undefined);
  const navLabels = {
    overview: t('nav.overview'),
    upstreams: t('nav.upstreams'),
    skills: t('nav.skills'),
    projects: t('nav.projects'),
    tokens: t('nav.tokens'),
    import: t('nav.import'),
    calls: t('nav.calls'),
    settings: t('nav.settings'),
  };

  const overviewItem: NavGroupItem = {
    key: 'overview',
    title: navLabels.overview,
    icon: SidebarOverviewIcon,
    shortcutIndex: 1,
    count: posCount(pendingTotal),
  };

  const manageItems: NavGroupItem[] = [
    {
      key: 'upstreams',
      title: navLabels.upstreams,
      icon: SidebarMcpIcon,
      shortcutIndex: 2,
      count: posCount(upstreamsIndex.length),
      amberDot: hasUpstreamAlert,
      amberDotTip: t('nav.upstreamAlertTip', { count: upstreamAlertCount }),
    },
    {
      key: 'skills',
      title: navLabels.skills,
      icon: SidebarSkillsIcon,
      shortcutIndex: 3,
      count: posCount(skillsCount),
    },
    {
      key: 'projects',
      title: navLabels.projects,
      icon: SidebarProjectsIcon,
      shortcutIndex: 4,
      count: posCount(overview?.projects.length),
    },
  ];

  const connectItems: NavGroupItem[] = [
    {
      key: 'tokens',
      title: navLabels.tokens,
      icon: SidebarClientsIcon,
      shortcutIndex: 5,
      count: posCount(overview?.entryTokenCount),
    },
    { key: 'calls', title: navLabels.calls, icon: SidebarLogsIcon, shortcutIndex: 6 },
  ];

  const pageTitles: Record<NavTab, string> = {
    ...navLabels,
    projects: selectedProjectId
      ? t('nav.projectsWithId', { projectId: selectedProjectId })
      : navLabels.projects,
  };

  const handleHeaderDoubleClick = (e: React.MouseEvent<HTMLElement>) => {
    if (!inTauri) return;
    if ((e.target as HTMLElement).closest('button, input, [data-tauri-no-drag]')) return;
    void toggleMaximizeDesktopWindow();
  };

  const handleCycleTheme = (event: React.MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setMode(NEXT_THEME_MODE[mode], {
      x: event.clientX || rect.left + rect.width / 2,
      y: event.clientY || rect.top + rect.height / 2,
    });
  };
  const hasAppUpdate = Boolean(updateInfo?.hasUpdate);
  const { sidebarLabelTransition, sidebarCollapsedDotTransition } = resolveSidebarTransitionClasses(
    sidebarCollapsed,
    Boolean(reduce),
  );
  const navGroups: SidebarNavGroup[] = [
    { id: 'primary', items: [overviewItem] },
    { id: 'manage', label: t('nav.group.manage'), items: manageItems },
    { id: 'connect', label: t('nav.group.connect'), items: connectItems },
  ];

  const hasAttachedSubHeader =
    tab === 'overview' ||
    tab === 'upstreams' ||
    tab === 'skills' ||
    tab === 'settings' ||
    (tab === 'projects' && selectedProjectId !== null);

  return (
    <MotionConfig reducedMotion="user">
      <SkillBatchJobProvider onSkillCountDelta={adjustCount} onBatchSettled={publishSkillChange}>
        <TooltipProvider delay={180} closeDelay={0} skipDelay={250}>
          {/* Flat opaque neutral gray shell with 28px top drag bar and borderless 9px sheet */}
          <div
            data-tauri-drag-region
            className="zv-shell relative flex h-dvh w-full flex-col gap-0 overflow-hidden p-0 text-foreground"
          >
            {/* Minimal 28px top drag bar hosting only right-aligned desktop WindowControls */}
            <div
              data-tauri-drag-region
              data-desktop-titlebar="true"
              onDoubleClick={handleHeaderDoubleClick}
              className="flex h-[var(--zv-titlebar-height,28px)] shrink-0 items-center justify-end pr-0 select-none"
            >
              <div className="flex h-full shrink-0 items-center">
                <WindowControls closeToTray={overview?.closeToTray !== false} />
              </div>
            </div>

            <div className="flex min-h-0 flex-1 overflow-hidden">
              {/* Left workbench sidebar (216px expanded / 56px collapsed) */}
              <aside
                data-tauri-drag-region
                className={cn(
                  'flex w-[var(--zv-sidebar-width)] shrink-0 flex-col overflow-hidden px-[8px] pt-0 pb-2.5 select-none',
                  sidebarTransitionEnabled &&
                    !reduce &&
                    'transition-[width] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)]',
                )}
              >
                {/* 44px brand row aligned horizontally with the right 44px panel header */}
                <SidebarBrandHeader
                  collapsed={sidebarCollapsed}
                  connected={Boolean(overview) && streamReady}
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
                    content={t('nav.quickJump', { shortcut: QUICK_JUMP_KEY })}
                    side="right"
                    sideOffset={10}
                    disabled={!sidebarCollapsed}
                  >
                    <button
                      type="button"
                      data-sidebar-search-btn="true"
                      aria-label={sidebarCollapsed ? t('nav.quickJumpAria') : undefined}
                      onPointerDown={preloadCommandPalette}
                      onMouseEnter={preloadCommandPalette}
                      onFocus={preloadCommandPalette}
                      onClick={() => setPaletteOpen(true)}
                      className={cn(
                        'zv-sidebar-search flex items-center overflow-hidden rounded-lg text-[13px] font-medium text-ink-2 transition-colors hover:text-foreground cursor-pointer',
                        sidebarCollapsed
                          ? 'mx-auto size-[36px] justify-center gap-0 px-0'
                          : 'h-[32px] w-full gap-[9px] pl-[calc(0.75rem-1px)] pr-2',
                        FOCUS_RING_CLS,
                      )}
                    >
                      <SidebarSearchIcon
                        className={cn(
                          'shrink-0 text-[#52525b] dark:text-[#a1a1aa]',
                          sidebarCollapsed ? 'size-[19px]' : 'size-[16px]',
                        )}
                      />
                      {!sidebarCollapsed ? (
                        <span
                          className={cn(
                            'flex min-w-0 flex-1 items-center justify-between gap-2 whitespace-nowrap text-ink-3',
                            sidebarLabelTransition,
                          )}
                        >
                          <span className="min-w-0 truncate">{t('nav.quickJumpPlaceholder')}</span>
                          <kbd className="shrink-0 rounded-[5px] border border-border bg-card px-1.5 py-[1px] font-mono text-[11.5px] font-medium text-ink-3">
                            {QUICK_JUMP_KEY}
                          </kbd>
                        </span>
                      ) : null}
                    </button>
                  </Tooltip>
                </div>

                {/* Sidebar navigation with standalone overview, Manage/Connect groups, and gliding pills */}
                <SidebarNav
                  groups={navGroups}
                  activeTab={tab}
                  sidebarCollapsed={sidebarCollapsed}
                  reduce={Boolean(reduce)}
                  modKeyLabel={MOD_KEY_LABEL}
                  sidebarLabelTransition={sidebarLabelTransition}
                  sidebarCollapsedDotTransition={sidebarCollapsedDotTransition}
                  onSelect={navigateTab}
                  onPreload={preloadTab}
                />

                {/* Persistent resource usage summary trigger and popover above sidebar footer */}
                <SidebarResourceUsage
                  overview={overview}
                  upstreams={upstreamsIndex}
                  collapsed={sidebarCollapsed}
                  onOpenUpstream={openUpstreamDetail}
                  onRefresh={triggerLocalRefresh}
                />

                {/* Single-row footer bar: Settings + version badge + theme cycle button */}
                <SidebarFooter
                  collapsed={sidebarCollapsed}
                  inTauri={inTauri}
                  settingsActive={tab === 'settings'}
                  packageVersion={PACKAGE_VERSION}
                  hasAppUpdate={hasAppUpdate}
                  latestVersion={updateInfo?.latestVersion ?? undefined}
                  mode={mode}
                  onOpenSettings={() => navigateTab('settings')}
                  onPreloadSettings={() => preloadTab('settings')}
                  onOpenTokenDialog={() => {
                    setAuthReason(null);
                    setTokenDialogOpen(true);
                  }}
                  onCycleTheme={handleCycleTheme}
                />
              </aside>

              {/* Scheme C borderless shadowless 9px workspace panel with 4px right/bottom acrylic margin */}
              <div
                data-workspace-tray="true"
                className="flex min-w-0 flex-1 overflow-hidden bg-transparent pt-0 pr-1 pb-1 pl-0"
              >
                <main
                  data-workspace-sheet="true"
                  className="relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-[9px] border-0 bg-[var(--zv-canvas)] shadow-none"
                >
                  {/* 44px integrated content header; omit bottom hairline when a sub-header attaches below */}
                  <header
                    data-tauri-drag-region
                    data-header-seam={hasAttachedSubHeader ? 'attached' : 'divided'}
                    onDoubleClick={handleHeaderDoubleClick}
                    className={cn(
                      'flex h-[var(--zv-header-height)] shrink-0 items-center justify-between bg-[var(--zv-header-bg)] pr-[18px] pl-3.5 select-none',
                      hasAttachedSubHeader
                        ? 'border-b-0'
                        : 'border-b border-[var(--zv-header-border)]',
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
                          className={cn(
                            "relative grid size-7 shrink-0 place-items-center rounded-[7px] text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer after:content-[''] after:absolute after:-inset-0.5",
                            FOCUS_RING_CLS,
                          )}
                        >
                          <SidebarSimple className="size-4" weight="regular" />
                        </button>
                      </Tooltip>

                      <h1
                        data-tauri-drag-region
                        className="truncate text-[14px] font-semibold tracking-[-0.01em] text-foreground"
                      >
                        {pageTitles[tab]}
                      </h1>
                      {tab === 'projects' && (
                        <Suspense fallback={null}>
                          {infoTooltipEntry.render({
                            ariaLabel: t('nav.projectsTooltipAria'),
                            side: 'bottom',
                            noDrag: true,
                            content: t('nav.projectsTooltip'),
                          })}
                        </Suspense>
                      )}
                    </div>
                  </header>

                  {/* Non-scrolling viewport layer hosting scrollable content and synced drawer backdrop */}
                  <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--zv-canvas)]">
                    {/* Main canvas scroll container */}
                    <div
                      ref={mainScrollRef}
                      data-main-canvas="true"
                      className="zv-canvas-surface relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--zv-canvas)] p-0"
                    >
                      <div
                        key={viewKey}
                        data-page-view={viewKey}
                        className={cn(
                          'flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
                          viewTransitionEnabled && !reduce && 'zv-page-enter',
                        )}
                      >
                        <SectionErrorBoundary title={pageTitles[tab]} resetKey={viewKey}>
                          {tab === 'overview' && (
                            <OverviewPage
                              streamReady={streamReady}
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
                                  subTabRequest: upstreamsSubTabReq,
                                  onClearFocus: () => setFocusUpstream(null),
                                  onChanged: triggerLocalRefresh,
                                })}
                              {tab === 'skills' &&
                                skillsEntry.render({
                                  onSubscribeGatewayEvent: subscribeGatewayEvent,
                                  countObserver: observer,
                                  navigationRequest: skillsNavReq,
                                  resetSignal: skillsResetSignal,
                                  forceRefreshTrigger: skillsForceRefreshSeq,
                                  availableProjects: overview?.projects,
                                  onChanged: refreshCount,
                                  onDirtyChange: handleSkillsDirtyChange,
                                  onBackToProject: (pid) => openProjectTab(pid, 'skills'),
                                })}
                              {tab === 'projects' &&
                                projectsEntry.render({
                                  streamReady,
                                  selectedProjectId,
                                  initialDetailTab: projectDetailTab,
                                  onSelectProject: handleSelectProject,
                                  onSelectProjectWithTab: openProjectTab,
                                  resetSignal: projectsResetSignal,
                                  projectSkillVersion,
                                  refreshTrigger: dataVersion,
                                  onSubscribeGatewayEvent: subscribeGatewayEvent,
                                  onOpenUpstream: openUpstreamDetail,
                                  onOpenLibrarySkill: (skillId) => openProjectSkill({ skillId }),
                                  onOpenExternalSkillPreview: (externalPreview) =>
                                    openProjectSkill({ externalPreview }),
                                  onOpenSkillsSettings: () =>
                                    requestNavigate({ tab: 'settings', settingsSection: 'skills' }),
                                  onChanged: triggerLocalRefresh,
                                })}
                              {tab === 'tokens' &&
                                tokensEntry.render({
                                  refreshTrigger: dataVersion,
                                  streamReady,
                                  onSubscribeGatewayEvent: subscribeGatewayEvent,
                                  onSaved: triggerLocalRefresh,
                                })}
                              {tab === 'calls' &&
                                callsEntry.render({
                                  initialCallId,
                                  refreshTrigger: dataVersion,
                                  projects: overview?.projects,
                                  sharedUpstreams: overview ? upstreamsIndex : undefined,
                                  onCleared: triggerLocalRefresh,
                                  onOpenUpstream: openUpstreamDetail,
                                })}
                              {tab === 'settings' &&
                                settingsEntry.render({
                                  refreshTrigger: dataVersion,
                                  initialSection: settingsSection,
                                  onSaved: triggerLocalRefresh,
                                  onDirtyChange: setSettingsDirtyCount,
                                })}
                            </Suspense>
                          )}
                        </SectionErrorBoundary>
                      </div>
                    </div>

                    <BackToTopButton scopeRef={mainScrollRef} resetKey={viewKey} />

                    {/* Drawer backdrop portal anchor */}
                    <div
                      id={APP_MAIN_OVERLAY_HOST_ID}
                      className="pointer-events-none absolute inset-0 z-50 overflow-hidden"
                    />
                  </div>
                </main>
              </div>
            </div>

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
                  onOpenSkillsView: openSkillsSubTab,
                  onOpenUpstreamDetail: openUpstreamDetail,
                  onRecheckOffline: () => void handleRecheckOfflineFromPalette(),
                  onRefresh: handlePaletteRefresh,
                  onToggleSidebar: toggleSidebarCollapsed,
                  onSetTheme: setMode,
                })}
              </Suspense>
            )}

            {/* Unsaved page changes navigation confirmation */}
            {pendingNavAfterDirty !== null && (
              <Suspense fallback={null}>
                {confirmDialogEntry.render({
                  open: true,
                  onOpenChange: (open) => !open && setPendingNavAfterDirty(null),
                  ...resolveDirtyNavDialog({
                    source: pendingNavAfterDirty.source,
                    settingsDirtyCount,
                    t,
                    plural,
                  }),
                  onConfirm: () => {
                    const pending = pendingNavAfterDirty;
                    setPendingNavAfterDirty(null);
                    if (pending.source === 'skills') skillsDirtyRef.current = false;
                    else setSettingsDirtyCount(0);
                    applyNavigation(pending.target);
                  },
                })}
              </Suspense>
            )}

            {/* Admin token authentication dialog */}
            {tokenDialogOpen ? (
              <Suspense fallback={null}>
                {adminTokenDialogEntry.render({
                  open: tokenDialogOpen,
                  onOpenChange: setTokenDialogOpen,
                  authReason,
                  onConnected: () => triggerGlobalRefresh(),
                })}
              </Suspense>
            ) : null}

            {/* Bottom-center stacked toasts & lazily mounted background skill batch job card */}
            <SkillBatchJobCardHost />
            <ToastHost />
          </div>
        </TooltipProvider>
      </SkillBatchJobProvider>
    </MotionConfig>
  );
}
