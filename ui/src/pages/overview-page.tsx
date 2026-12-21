import { ArrowsClockwise, Copy } from '@phosphor-icons/react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { SchemeCTabIndicator } from '@/components/motion/tab-motion';
import { OverviewActionablePrompts } from '@/components/overview/overview-actionable-prompts';
import { OverviewCallsPanel } from '@/components/overview/overview-calls-panel';
import { OverviewContextCapacityCard } from '@/components/overview/overview-context-capacity-card';
import { OverviewLeaderboardCard } from '@/components/overview/overview-leaderboard-card';
import { OverviewTelemetryStrip } from '@/components/overview/overview-telemetry-strip';
import { OverviewClientsCard } from '@/components/overview-clients-card';
import { Button } from '@/components/ui/button';
import { type NavTab, ZevanGlyph } from '@/components/zevan-glyph';
import {
  clearRejectedItem,
  type GatewayEvent,
  type OverviewResponse,
  recheckOfflineUpstreams,
  testUpstreamConnection,
  type UpstreamSummary,
} from '@/lib/api';
import { formatConnectionError, getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import {
  getFailedInstanceKey,
  getReloadErrorKey,
  getUnregisteredProjectKey,
  readDismissedPendingKeys,
  writeDismissedPendingKeys,
} from '@/lib/overview-dismissals';
import { type OverviewStatsRange, useOverviewTelemetry } from '@/lib/overview-stats-api';
import { DEFAULT_ROUTE_COLOR_HEX, nextAvailableRouteColor } from '@/lib/palette';
import { resolveUpstreamScopeMode } from '@/lib/project-scope';
import { useTheme } from '@/lib/theme';
import { appToast, copyWithToast, notifyRecheckOfflineResult } from '@/lib/toast';
import {
  countActiveOfflineRemoteUpstreams,
  filterActiveOverviewPending,
} from '@/lib/upstream-alerts';
import { isTrueOfflineUpstream } from '@/lib/upstream-health';
import { useClientActivity } from '@/lib/use-client-activity';
import { cn } from '@/lib/utils';
import { useOverviewV3Text } from '@/locales/v3/overview-stats';
import type { NavTarget } from '@/pages/lazy-tabs';
import { OverviewPendingStrip } from '@/pages/overview/overview-pending-strip';
import { OverviewRoutingView } from '@/pages/overview/overview-routing-view';

const LazyUpstreamSheet = lazy(() =>
  import('@/components/upstream-sheet').then((m) => ({ default: m.UpstreamSheet })),
);
const LazyOverviewRegisterProjectDialog = lazy(() =>
  import('@/components/overview-register-project-dialog').then((m) => ({
    default: m.OverviewRegisterProjectDialog,
  })),
);

export type OverviewMainTab = 'route' | 'stats';

interface OverviewPageProps {
  streamReady?: boolean;
  data: OverviewResponse | null;
  upstreams: UpstreamSummary[];
  initialTab?: OverviewMainTab;
  onRefresh: () => void;
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void;
  onNavigateTab: (tab: NavTab, projectId?: string, options?: Pick<NavTarget, 'callId'>) => void;
  onOpenUpstream: (scope: string, name: string) => void;
}

/** Gateway overview combining Live Routing and Call Stats tabs */
export function OverviewPage({
  streamReady = true,
  data,
  upstreams,
  initialTab = 'route',
  onRefresh,
  onSubscribeGatewayEvent,
  onNavigateTab,
  onOpenUpstream,
}: OverviewPageProps) {
  const activity = useClientActivity(
    onSubscribeGatewayEvent,
    streamReady,
    data ? JSON.stringify(data.entryTokens.map((e) => [e.id, e.agent])) : '',
  );
  const { resolved } = useTheme();
  const { locale, t, plural } = useI18n();
  const { t3 } = useOverviewV3Text(locale);

  const [activeTab, setActiveTab] = useState<OverviewMainTab>(initialTab);
  const [statsRange, setStatsRange] = useState<OverviewStatsRange>('24h');

  const telemetry = useOverviewTelemetry(
    statsRange,
    Boolean(data && upstreams.length > 0),
    onSubscribeGatewayEvent,
  );

  const formatToolCount = (count: number) =>
    plural(count, {
      one: t('overview.topology.toolsCountOne'),
      other: t('overview.topology.toolsCountOther', { count }),
    });
  const formatServiceCount = (count: number) =>
    plural(count, {
      one: t('overview.topology.groupServicesCountOne'),
      other: t('overview.topology.groupServicesCountOther', { count }),
    });
  const formatUnboundCount = (count: number) =>
    plural(count, {
      one: t('overview.summary.unboundCountOne'),
      other: t('overview.summary.unboundCountOther'),
    });

  const isDark = resolved === 'dark';
  const [recheckingOffline, setRecheckingOffline] = useState(false);
  const [ignoringProjectId, setIgnoringProjectId] = useState<string | null>(null);
  const [addSheetOpen, setAddSheetOpen] = useState(false);
  const [addSheetMounted, setAddSheetMounted] = useState(false);
  const [regModalId, setRegModalId] = useState<string | null>(null);
  const [regColor, setRegColor] = useState<string>(DEFAULT_ROUTE_COLOR_HEX);
  const mountedRef = useRef(true);

  const openAddSheet = () => {
    setAddSheetMounted(true);
    setAddSheetOpen(true);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [dismissedPendingKeys, setDismissedPendingKeys] = useState<Set<string>>(() =>
    readDismissedPendingKeys(),
  );

  // Remove recovered upstream keys from dismissed set when not in standby transition
  useEffect(() => {
    if (!data) return;
    const activeFailedKeys = new Set(
      (data.pending.failedInstances || []).map((f) => getFailedInstanceKey(f.scope, f.name)),
    );
    const isRemoteStandby = (item: { enabled: boolean; transport: string; status: string }) =>
      item.enabled &&
      (item.transport === 'http' || item.transport === 'sse') &&
      item.status === 'standby';
    const transientRemoteStandbyKeys = new Set<string>([
      ...(data.servers || [])
        .filter(isRemoteStandby)
        .map((s) => getFailedInstanceKey(s.scope, s.rawName)),
      ...upstreams.filter(isRemoteStandby).map((u) => getFailedInstanceKey(u.scope, u.name)),
    ]);

    setDismissedPendingKeys((prev) => {
      if (prev.size === 0) return prev;
      let mutated = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (key.startsWith('failed:')) {
          if (activeFailedKeys.has(key) || transientRemoteStandbyKeys.has(key)) next.add(key);
          else mutated = true;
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
    const activeSource =
      upstreams.length > 0
        ? upstreams.filter((u) => resolveUpstreamScopeMode(u) !== 'unassigned')
        : (data?.servers ?? []).filter((s) => s.projectScope?.mode !== 'unassigned');
    return countActiveOfflineRemoteUpstreams(activeSource, data?.activeProjectIds);
  }, [upstreams, data?.servers, data?.activeProjectIds]);

  const handleRecheckOffline = async () => {
    if (recheckingOffline) return;
    setRecheckingOffline(true);
    try {
      const res = await recheckOfflineUpstreams({ activeOnly: true });
      onRefresh();
      notifyRecheckOfflineResult(res);
    } catch (err: unknown) {
      appToast.error(t('overview.page.recheckFailed'), getErrorMessage(err));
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

  const handleIgnoreProject = async (projectId: string) => {
    if (ignoringProjectId) return;
    setIgnoringProjectId(projectId);
    try {
      await clearRejectedItem({ kind: 'unregistered_project', detail: projectId });
      appToast.neutral(t('overview.page.ignoredProjectToast', { id: projectId }));
      onRefresh();
    } catch (err: unknown) {
      appToast.error(t('overview.page.ignoreProjectFailed'), getErrorMessage(err));
    } finally {
      setIgnoringProjectId(null);
    }
  };

  const projectOptions = useMemo(
    () => (data?.projects || []).map((p) => ({ id: p.id, name: p.name, color: p.color })),
    [data?.projects],
  );
  const projectMetaMap = useMemo(() => {
    const map = new Map<string, { name: string; color?: string | null }>();
    for (const p of data?.projects || []) {
      map.set(p.id, { name: p.name, color: p.color });
    }
    return map;
  }, [data?.projects]);

  const activePending = useMemo(
    () => filterActiveOverviewPending(data?.pending, data?.activeProjectIds, upstreams),
    [data?.pending, data?.activeProjectIds, upstreams],
  );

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

  const overviewMetrics = useMemo(() => {
    const enabledGlobalUpstreams = upstreams.filter(
      (u) => u.enabled && resolveUpstreamScopeMode(u) === 'all',
    );
    const enabledProjectUpstreams = upstreams.filter(
      (u) => u.enabled && resolveUpstreamScopeMode(u) === 'selected',
    );
    const unboundUpstreams = upstreams.filter((u) => resolveUpstreamScopeMode(u) === 'unassigned');
    const activeEnabledUpstreams = [...enabledGlobalUpstreams, ...enabledProjectUpstreams];
    const totalExposedTools = activeEnabledUpstreams.reduce((acc, u) => acc + u.exposedTools, 0);
    const globalEnabledTokens =
      data?.tokenSummary?.globalEnabledTokens ??
      enabledGlobalUpstreams.reduce((acc, u) => acc + (u.estimatedTokens ?? 0), 0);
    const projectEnabledTokens =
      data?.tokenSummary?.projectEnabledTokens ??
      enabledProjectUpstreams.reduce((acc, u) => acc + (u.estimatedTokens ?? 0), 0);

    const enabledGlobalRanked = enabledGlobalUpstreams
      .filter((u) => (u.estimatedTokens ?? 0) > 0)
      .sort((a, b) => (b.estimatedTokens ?? 0) - (a.estimatedTokens ?? 0));
    const enabledProjectRanked = enabledProjectUpstreams
      .filter((u) => (u.estimatedTokens ?? 0) > 0)
      .sort((a, b) => (b.estimatedTokens ?? 0) - (a.estimatedTokens ?? 0));
    const zeroTokenUpstreams = activeEnabledUpstreams.filter((u) => (u.estimatedTokens ?? 0) <= 0);
    const maxGlobalTokens = Math.max(1, enabledGlobalRanked[0]?.estimatedTokens ?? 0);
    const maxProjectTokens = Math.max(1, enabledProjectRanked[0]?.estimatedTokens ?? 0);
    const offlineUpstreams = upstreams.filter(
      (u) => resolveUpstreamScopeMode(u) !== 'unassigned' && isTrueOfflineUpstream(u),
    );

    return {
      activeEnabledUpstreams,
      enabledGlobalUpstreams,
      enabledProjectUpstreams,
      unboundUpstreams,
      totalExposedTools,
      globalEnabledTokens,
      projectEnabledTokens,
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
      <div
        data-overview-layout="top-tabs"
        className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--zv-canvas)]"
      >
        <div className="flex h-[44px] shrink-0 items-center border-b border-[var(--zv-header-border)] bg-[var(--zv-header-bg)] px-5">
          <div className="h-4 w-40 animate-pulse rounded-[5px] bg-card-subtle" />
        </div>
        <div className="zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)] px-5 py-4 pb-6">
          <div className="space-y-4">
            <div className="zv-surface-card h-[74px] animate-pulse rounded-[12px]" />
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.35fr_1fr]">
              <div className="zv-surface-card h-56 animate-pulse rounded-[12px]" />
              <div className="zv-surface-card h-56 animate-pulse rounded-[12px]" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  const handleQuickProbe = async (scope: string, name: string) => {
    try {
      const res = await testUpstreamConnection({ scope, name });
      if (!mountedRef.current) return;
      if (res.ok) {
        appToast.success(
          t('overview.page.probeSuccessTitle', { name }),
          t('overview.page.probeSuccessDesc', { count: res.tools.length }),
        );
        onRefresh();
      } else {
        appToast.error(
          t('overview.page.probeFailedTitle', { name }),
          formatConnectionError(res.error).summary,
        );
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error(t('overview.page.probeErrorTitle'), getErrorMessage(err));
      }
    }
  };

  const pendingStripElement =
    visiblePendingCount > 0 ? (
      <OverviewPendingStrip
        compatibilityNotices={activePending.compatibilityNotices}
        reloadErrors={visibleReloadErrors}
        unregisteredProjects={visibleUnregisteredProjects}
        failedInstances={visibleFailedInstances}
        upstreams={upstreams}
        ignoringProjectId={ignoringProjectId}
        onDismissPending={handleDismissPending}
        onOpenRegisterProject={(projectId) => {
          setRegModalId(projectId);
          setRegColor(nextAvailableRouteColor((data?.projects || []).map((p) => p.color)));
        }}
        onIgnoreProject={handleIgnoreProject}
        onOpenUpstream={onOpenUpstream}
      />
    ) : null;

  if (upstreams.length === 0) {
    return (
      <div
        data-overview-layout="empty"
        className="zv-canvas-surface flex h-full min-h-0 flex-1 flex-col overflow-y-auto border-t border-[var(--zv-header-border)] bg-[var(--zv-canvas)] px-5 py-4 pb-6"
      >
        {pendingStripElement && <div className="mb-4">{pendingStripElement}</div>}

        <div className="flex flex-1 flex-col items-center justify-center">
          <div className="w-full max-w-[36rem] space-y-4">
            <div className="zv-surface-card rounded-[10px] px-7 py-8 text-center">
              <div className="mx-auto mb-4 grid size-[3.25rem] place-items-center">
                <ZevanGlyph variant="adaptive" size={52} className="size-full" />
              </div>
              <h2 className="text-balance text-[1rem] font-semibold text-foreground">
                {t('overview.page.emptyTitle')}
              </h2>
              <p className="mx-auto mt-2 mb-5 text-pretty text-[0.8125rem] leading-relaxed text-ink-2">
                {t('overview.page.emptyUnifiedEntry')}{' '}
                <button
                  type="button"
                  onClick={() =>
                    void copyWithToast(data.mcpBaseUrl, t('overview.page.copiedUnifiedUrl'))
                  }
                  className="mx-0.5 inline-flex items-center rounded-[6px] border border-border bg-card px-2 py-0.5 font-mono text-[0.71875rem] text-foreground transition-colors hover:border-border-strong cursor-pointer"
                >
                  {data.mcpBaseUrl}
                </button>
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                <Button size="default" onClick={() => onNavigateTab('import')}>
                  {t('overview.page.scanLocalConfig')}
                </Button>
                <Button size="default" variant="outline" onClick={openAddSheet}>
                  {t('overview.page.addMcpService')}
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {(
                [
                  ['01', 'overview.page.step1Title', 'overview.page.step1Desc'],
                  ['02', 'overview.page.step2Title', 'overview.page.step2Desc'],
                  ['03', 'overview.page.step3Title', 'overview.page.step3Desc'],
                ] as const
              ).map(([step, titleKey, descKey]) => (
                <div key={step} className="zv-surface-card rounded-[10px] px-3.5 py-3 text-left">
                  <div className="flex items-center gap-1.5">
                    <span className="inline-flex size-5 items-center justify-center rounded-[6px] bg-secondary text-[0.6875rem] font-semibold tabular-nums text-foreground">
                      {step}
                    </span>
                    <span className="text-[0.78125rem] font-semibold text-foreground">
                      {t(titleKey)}
                    </span>
                  </div>
                  <p className="mt-1 text-[0.71875rem] leading-snug text-ink-2">{t(descKey)}</p>
                </div>
              ))}
            </div>
          </div>
        </div>

        {data.entryTokens.some((e) => !e.isDefault) && (
          <OverviewClientsCard
            entryTokens={data.entryTokens}
            activity={activity}
            onNavigateTokens={() => onNavigateTab('tokens')}
          />
        )}
        {renderAddSheet()}
        {renderRegisterDialog()}
      </div>
    );
  }

  const {
    activeEnabledUpstreams,
    enabledGlobalUpstreams,
    enabledProjectUpstreams,
    unboundUpstreams,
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

  const idleServers = telemetry.stats?.idleServers ?? [];
  const hasActionablePrompts =
    (telemetry.skillSummary?.unimportedCount ?? 0) > 0 ||
    (telemetry.skillSummary?.updatableCount ?? 0) > 0 ||
    idleServers.some((srv) => srv.estimatedTokens > 0);

  return (
    <div
      data-overview-layout="top-tabs"
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--zv-canvas)]"
    >
      <header
        data-overview-tab-bar="true"
        className="flex h-[44px] shrink-0 items-stretch justify-between gap-3 border-b border-[var(--zv-header-border)] bg-[var(--zv-header-bg)] px-5"
      >
        <div role="tablist" aria-label={t('nav.overview')} className="flex items-stretch gap-6">
          {(['route', 'stats'] as const).map((tab) => {
            const selected = activeTab === tab;
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={selected}
                data-overview-tab={tab}
                onClick={() => setActiveTab(tab)}
                className={cn(
                  'zv-tab-btn zv-focus-ring bg-transparent',
                  selected && 'font-semibold',
                )}
              >
                <span>{tab === 'route' ? t3('tabRoute') : t3('tabStats')}</span>
                {selected ? <SchemeCTabIndicator layoutId="zv-tab-overview" /> : null}
              </button>
            );
          })}
        </div>

        <div className="flex min-w-0 items-center gap-2">
          {offlineUpstreams.length > 0 && (
            <button
              type="button"
              data-overview-offline-alert=""
              onClick={() => {
                const first = offlineUpstreams[0];
                if (first) onOpenUpstream(first.scope || 'global', first.name);
              }}
              className="inline-flex h-6 max-w-[220px] shrink-0 cursor-pointer items-center gap-1 rounded-[6px] bg-[#fb923c]/12 px-2 text-[0.71875rem] font-medium tabular-nums text-[#ea580c] transition-opacity hover:opacity-80 dark:text-orange-400"
            >
              <span className="size-[6px] shrink-0 rounded-full bg-[#ea580c] dark:bg-orange-400" />
              <span className="truncate">
                {offlineUpstreams.length === 1
                  ? t('overview.page.singleOffline', {
                      name: offlineUpstreams[0].title || offlineUpstreams[0].name,
                    })
                  : t('overview.page.multiOffline', { count: offlineUpstreams.length })}{' '}
                ›
              </span>
            </button>
          )}

          {(offlineRemoteCount > 0 || recheckingOffline) && (
            <Button
              size="xs"
              variant="outline"
              disabled={recheckingOffline}
              onClick={() => void handleRecheckOffline()}
              className="h-6 shrink-0 whitespace-nowrap"
            >
              <ArrowsClockwise className={cn('size-3', recheckingOffline && 'animate-spin')} />
              <span className="tabular-nums">
                {recheckingOffline
                  ? t('overview.page.rechecking')
                  : t('overview.page.recheckOfflineBtn', { count: offlineRemoteCount })}
              </span>
            </Button>
          )}

          <button
            type="button"
            data-overview-gateway-copy=""
            title={t3('copyGatewayUrl')}
            onClick={() => void copyWithToast(data.mcpBaseUrl, t3('gatewayUrlCopied'))}
            className="inline-flex h-6 max-w-[260px] cursor-pointer items-center gap-1.5 rounded-[6px] border border-border bg-card-subtle px-2 font-mono text-[0.6875rem] text-ink-2 transition-colors hover:border-border-strong hover:text-foreground"
          >
            <span className="truncate">{data.mcpBaseUrl}</span>
            <Copy className="size-3 shrink-0 text-ink-3" />
          </button>
        </div>
      </header>

      <div
        data-overview-scrollport="true"
        className="zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)] px-5 py-4 pb-6"
      >
        <div className="space-y-4">
          {pendingStripElement}

          <div role="tabpanel" data-overview-panel="stats" hidden={activeTab !== 'stats'}>
            <div className={cn('space-y-4', activeTab === 'stats' && 'zv-tab-enter')}>
              <OverviewTelemetryStrip
                upstreams={upstreams}
                activeEnabledCount={activeEnabledUpstreams.length}
                totalExposedTools={totalExposedTools}
                globalEnabledTokens={globalEnabledTokens}
                projectEnabledTokens={projectEnabledTokens}
                enabledGlobalCount={enabledGlobalUpstreams.length}
                enabledProjectCount={enabledProjectUpstreams.length}
                enabledGlobalRanked={enabledGlobalRanked}
                enabledProjectRanked={enabledProjectRanked}
                unboundCount={unboundUpstreams.length}
                zeroTokenUpstreams={zeroTokenUpstreams}
                maxGlobalTokens={maxGlobalTokens}
                maxProjectTokens={maxProjectTokens}
                projectMetaMap={projectMetaMap}
                onDemandToolDiscovery={data.onDemandToolDiscovery}
                stats={telemetry.stats}
                range={statsRange}
                skillSummary={telemetry.skillSummary}
                formatToolCount={formatToolCount}
                formatUnboundCount={formatUnboundCount}
                onNavigateTab={(tab) => onNavigateTab(tab)}
                onOpenUpstream={onOpenUpstream}
              />

              <OverviewCallsPanel
                active={activeTab === 'stats'}
                stats={telemetry.stats}
                range={statsRange}
                loading={telemetry.loading}
                error={telemetry.error}
                isDark={isDark}
                onRangeChange={setStatsRange}
                onRetry={telemetry.reload}
              />

              <div
                data-overview-row="leaderboard-capacity"
                className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2"
              >
                <OverviewLeaderboardCard
                  topServers={telemetry.stats?.topServers ?? []}
                  topTools={telemetry.stats?.topTools ?? []}
                  topClients={telemetry.stats?.topClients ?? []}
                  upstreams={upstreams}
                  isDark={isDark}
                  loading={telemetry.loading}
                  onOpenUpstream={onOpenUpstream}
                  onNavigateTab={(tab) => onNavigateTab(tab)}
                />

                <OverviewContextCapacityCard
                  contextBreakdown={telemetry.stats?.contextBreakdown ?? null}
                  upstreams={upstreams}
                  isDark={isDark}
                  onOpenUpstream={onOpenUpstream}
                />
              </div>

              <div
                data-overview-row="clients-prompts"
                className={cn(
                  'grid grid-cols-1 items-stretch gap-4',
                  hasActionablePrompts && 'lg:grid-cols-2',
                )}
              >
                {activeTab === 'stats' && (
                  <OverviewClientsCard
                    entryTokens={data.entryTokens || []}
                    activity={activity}
                    onNavigateTokens={() => onNavigateTab('tokens')}
                    className="h-full"
                  />
                )}

                <OverviewActionablePrompts
                  skillSummary={telemetry.skillSummary}
                  idleServers={idleServers}
                  upstreams={upstreams}
                  onNavigateTab={(tab) => onNavigateTab(tab)}
                  onOpenUpstream={onOpenUpstream}
                />
              </div>
            </div>
          </div>

          <div role="tabpanel" data-overview-panel="route" hidden={activeTab !== 'route'}>
            <div className={activeTab === 'route' ? 'zv-tab-enter' : undefined}>
              <OverviewRoutingView
                isActive={activeTab === 'route'}
                data={data}
                upstreams={upstreams}
                activeEnabledCount={activeEnabledUpstreams.length}
                projectMetaMap={projectMetaMap}
                activity={activity}
                isDark={isDark}
                formatToolCount={formatToolCount}
                formatServiceCount={formatServiceCount}
                onRefresh={onRefresh}
                onSubscribeGatewayEvent={onSubscribeGatewayEvent}
                onNavigateTab={onNavigateTab}
                onOpenUpstream={onOpenUpstream}
                onQuickProbe={handleQuickProbe}
              />
            </div>
          </div>
        </div>
      </div>

      {renderAddSheet()}
      {renderRegisterDialog()}
    </div>
  );

  function renderAddSheet() {
    if (!addSheetMounted && !addSheetOpen) return null;
    return (
      <Suspense fallback={null}>
        <LazyUpstreamSheet
          open={addSheetOpen}
          onOpenChange={setAddSheetOpen}
          detail={null}
          projects={projectOptions}
          onSaved={onRefresh}
        />
      </Suspense>
    );
  }

  function renderRegisterDialog() {
    if (!regModalId) return null;
    return (
      <Suspense fallback={null}>
        <LazyOverviewRegisterProjectDialog
          projectId={regModalId}
          initialColor={regColor}
          onClose={() => setRegModalId(null)}
          onRegistered={(targetId) => {
            setRegModalId(null);
            onRefresh();
            onNavigateTab('projects', targetId);
          }}
        />
      </Suspense>
    );
  }
}
