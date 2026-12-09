import {
  ArrowRight,
  ArrowsClockwise,
  CaretRight,
  Copy,
  Lightning,
  PencilSimple,
  Plus,
  X,
  XCircle,
} from '@phosphor-icons/react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { SectionErrorBoundary } from '@/components/error-boundary';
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
import { OverviewContextUsagePopover } from '@/components/overview-context-popover';
import { ProjectTagChips } from '@/components/project-tag-chips';
import { RouteTopology } from '@/components/route-topology';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { UpstreamIcon } from '@/components/upstream-icon';
import { UpstreamFailureTooltipContent } from '@/components/upstream-status-badge';
import { type NavTab, ZevanGlyph } from '@/components/zevan-glyph';
import {
  clearRejectedItem,
  type GatewayEvent,
  type OverviewResponse,
  type ProjectScopeMode,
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
import { useI18n } from '@/lib/i18n';
import {
  DEFAULT_ROUTE_COLOR_HEX,
  nextAvailableRouteColor,
  resolveProjectTagStyle,
} from '@/lib/palette';
import { resolveUpstreamBoundProjects, resolveUpstreamScopeMode } from '@/lib/project-scope';
import { useTheme } from '@/lib/theme';
import { appToast, copyWithToast, notifyRecheckOfflineResult } from '@/lib/toast';
import {
  countActiveOfflineRemoteUpstreams,
  filterActiveOverviewPending,
} from '@/lib/upstream-alerts';
import { isTrueOfflineUpstream, resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';

const DISMISSED_PENDING_STORAGE_KEY = 'zevan_overview_dismissed_pending';
const MAX_DISMISSED_PENDING_KEYS = 200;

const LazyUpstreamSheet = lazy(() =>
  import('@/components/upstream-sheet').then((m) => ({ default: m.UpstreamSheet })),
);
const LazyOverviewRegisterProjectDialog = lazy(() =>
  import('@/components/overview-register-project-dialog').then((m) => ({
    default: m.OverviewRegisterProjectDialog,
  })),
);

const getReloadErrorKey = (err: string) => `reload:${err}`;
const getUnregisteredProjectKey = (detail: string) => `unregistered:${detail}`;
const getFailedInstanceKey = (scope: string, name: string) => `failed:${scope}:${name}`;

/** Read dismissed overview alerts set, returning empty set on storage errors */
function readDismissedPendingKeys(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(DISMISSED_PENDING_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((item): item is string => typeof item === 'string' && item.length > 0),
    );
  } catch {
    return new Set();
  }
}

/** Persist dismissed overview alert keys while keeping only recent entries */
function writeDismissedPendingKeys(keys: Set<string>): void {
  if (typeof window === 'undefined') return;
  try {
    const list = Array.from(keys).slice(-MAX_DISMISSED_PENDING_KEYS);
    window.localStorage.setItem(DISMISSED_PENDING_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // Fall back to in-memory state in private browsing or restricted storage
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
  const { resolved } = useTheme();
  const { t, plural } = useI18n();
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

  const openAddSheet = () => {
    setAddSheetMounted(true);
    setAddSheetOpen(true);
  };

  const [regModalId, setRegModalId] = useState<string | null>(null);
  const [regColor, setRegColor] = useState<string>(DEFAULT_ROUTE_COLOR_HEX);
  const mountedRef = useRef(true);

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

  const groupedUpstreams = useMemo(() => {
    const buckets: Record<ProjectScopeMode, UpstreamSummary[]> = {
      all: [],
      selected: [],
      unassigned: [],
    };
    for (const u of upstreams) buckets[resolveUpstreamScopeMode(u)].push(u);
    const defs: Array<[ProjectScopeMode, string]> = [
      ['all', t('common.global')],
      ['selected', t('overview.tokens.tier1Project')],
      ['unassigned', t('common.unbound')],
    ];
    const active = defs.filter(([key]) => buckets[key].length > 0);
    return active.map(([key, label]) => ({
      key,
      label,
      items: buckets[key],
      showHeader: active.length > 1,
    }));
  }, [upstreams, t]);

  const activePending = useMemo(
    () => filterActiveOverviewPending(data?.pending, data?.activeProjectIds, upstreams),
    [data?.pending, data?.activeProjectIds, upstreams],
  );

  // Filter muted alerts by stable key to surface only new faults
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

  // Memoize overview stats and Global / Project context usage rankings (excluding unassigned)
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
                <div
                  key={step}
                  className="rounded-[11px] border border-border bg-card px-3.5 py-3 text-left"
                >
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
  const onlineClientCount = (data.activeClients || []).filter((c) => c.online).length;

  return (
    <div className="space-y-4">
      <section className="flex min-h-[44px] flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-[11px] border border-border bg-card-subtle px-3.5 py-1.5 lg:flex-nowrap">
        <div className="flex min-w-0 items-center gap-2.5">
          <h2 className="shrink-0 whitespace-nowrap text-[0.8125rem] font-semibold tabular-nums text-foreground">
            {t('overview.page.headerSummary', {
              services: activeEnabledUpstreams.length,
              tools: formatToolCount(totalExposedTools),
            })}
          </h2>

          <OverviewContextUsagePopover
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
            formatUnboundCount={formatUnboundCount}
            onOpenUpstream={onOpenUpstream}
          />

          {unboundUpstreams.length > 0 && (
            <span className="inline-flex shrink-0 items-center rounded-[6px] border border-dashed border-border-strong bg-card px-2 py-0.5 text-[0.6875rem] tabular-nums text-ink-3">
              {formatUnboundCount(unboundUpstreams.length)}
            </span>
          )}

          {(onlineClientCount > 0 || data.onlineSessions > 0) && (
            <>
              <span
                aria-hidden="true"
                className="hidden h-3.5 w-px shrink-0 bg-border xl:inline-block"
              />
              <span className="hidden shrink-0 whitespace-nowrap text-[0.75rem] tabular-nums text-ink-3 xl:inline">
                {t('overview.page.clientsSessionsSummary', {
                  clients: onlineClientCount,
                  sessions: data.onlineSessions,
                })}
              </span>
            </>
          )}

          {offlineUpstreams.length > 0 && (
            <button
              type="button"
              onClick={() => {
                const first = offlineUpstreams[0];
                if (first) onOpenUpstream('global', first.name);
              }}
              className="inline-flex max-w-[220px] shrink-0 items-center gap-1 text-[0.75rem] font-medium tabular-nums text-[#ea580c] transition-opacity hover:opacity-80 dark:text-orange-400 cursor-pointer"
            >
              <span className="truncate">
                •{' '}
                {offlineUpstreams.length === 1
                  ? t('overview.page.singleOffline', {
                      name: offlineUpstreams[0].title || offlineUpstreams[0].name,
                    })
                  : t('overview.page.multiOffline', { count: offlineUpstreams.length })}{' '}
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
                {recheckingOffline
                  ? t('overview.page.rechecking')
                  : t('overview.page.recheckOfflineBtn', { count: offlineRemoteCount })}
              </span>
            </Button>
          )}
          <Button size="xs" onClick={openAddSheet}>
            <Plus weight="bold" className="size-3" />
            {t('overview.page.addServiceBtn')}
          </Button>
        </div>
      </section>

      {visiblePendingCount > 0 && renderPendingStrip()}

      <SectionErrorBoundary title={t('overview.page.topologyBoundaryTitle')}>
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

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[1.35fr_1fr]">
        <OverviewSectionCard
          title={t('overview.page.managedServicesCardTitle')}
          right={
            <span className="text-[0.75rem] tabular-nums text-ink-3">
              {t('overview.page.enabledRatio', {
                enabled: activeEnabledUpstreams.length,
                total: upstreams.length,
              })}
            </span>
          }
        >
          <div>
            {groupedUpstreams.map((group, groupIndex) => (
              <div
                key={group.key}
                data-scope-group={group.key}
                className={cn(groupIndex > 0 && 'border-t border-border/70')}
              >
                {group.showHeader && (
                  <div className="flex items-center justify-between gap-2 px-4 pt-2 pb-1 select-none">
                    <span className="truncate text-[0.6875rem] font-semibold text-ink-3">
                      {group.label}
                    </span>
                    <span className="shrink-0 text-[0.6875rem] tabular-nums text-ink-3">
                      {group.items.length}
                    </span>
                  </div>
                )}

                {group.items.map((u, itemIndex) => {
                  const isUnbound = resolveUpstreamScopeMode(u) === 'unassigned';
                  const boundPids = resolveUpstreamBoundProjects(u);
                  const endpoint = formatUpstreamEndpoint({
                    transport: u.transport,
                    command: u.definition.command,
                    args: u.definition.args,
                    url: u.definition.url,
                  });
                  const failureItem = pending.failedInstances?.find((f) => f.name === u.name);
                  const health = resolveUpstreamHealth(u);
                  const statusMeta = getUpstreamStatusMeta(
                    u.enabled ? u.status : 'disabled',
                    u.transport,
                    u.managed,
                  );
                  const isOffline = health === 'offline';
                  const srvTokens = u.estimatedTokens ?? 0;
                  const errorTip = failureItem ? (
                    <UpstreamFailureTooltipContent failure={failureItem} />
                  ) : (
                    statusMeta.tip
                  );

                  return (
                    <ContextMenu key={u.name}>
                      <ContextMenuTrigger>
                        <div
                          data-overview-service-row={u.name}
                          onClick={() => onOpenUpstream('global', u.name)}
                          className={cn(
                            'px-4 py-2 transition-colors hover:bg-card-subtle cursor-pointer',
                            itemIndex > 0 && 'border-t border-border/50',
                            !u.enabled && 'opacity-50',
                          )}
                        >
                          <div className="flex items-center justify-between gap-3">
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
                                {isUnbound ? (
                                  <span className="inline-flex shrink-0 items-center rounded-[5px] border border-dashed border-border-strong bg-card-subtle/60 px-1.5 py-[1px] text-[0.65625rem] font-medium text-ink-3">
                                    {t('common.unbound')}
                                  </span>
                                ) : (
                                  <span
                                    role="img"
                                    title={statusMeta.label}
                                    aria-label={statusMeta.label}
                                    className={cn(
                                      'size-[6px] shrink-0 rounded-full',
                                      statusMeta.dotClass,
                                    )}
                                  />
                                )}
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              {isUnbound ? (
                                <span className="text-[0.71875rem] text-ink-3">
                                  {t('overview.servers.standby')}
                                </span>
                              ) : health === 'disabled' ? (
                                <span className="text-[0.71875rem] text-ink-3">
                                  {t('status.disabled')}
                                </span>
                              ) : health === 'unprobed' ? (
                                <span className="text-[0.71875rem] text-ink-3">
                                  {t('status.unprobed')}
                                </span>
                              ) : isOffline ? (
                                <Tooltip content={errorTip} side="top" sideOffset={6}>
                                  <span
                                    onClick={(e) => e.stopPropagation()}
                                    className="text-[0.71875rem] font-medium text-[#ea580c] dark:text-orange-400 cursor-help"
                                  >
                                    {t('status.offline')}
                                  </span>
                                </Tooltip>
                              ) : (
                                <span
                                  title={formatTokensTooltip(srvTokens)}
                                  className="text-[0.71875rem] tabular-nums text-ink-3"
                                >
                                  {formatToolCount(u.exposedTools)} ·{' '}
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
                          {boundPids.length > 0 && (
                            <ProjectTagChips
                              projectIds={boundPids}
                              projectMetaMap={projectMetaMap}
                            />
                          )}
                        </div>
                      </ContextMenuTrigger>
                      <ContextMenuContent>
                        <ContextMenuLabel>{u.title || u.name}</ContextMenuLabel>
                        <ContextMenuItem onSelect={() => onOpenUpstream('global', u.name)}>
                          <PencilSimple className="size-3.5" />
                          {t('overview.page.menuViewDetails')}
                        </ContextMenuItem>
                        <ContextMenuItem onSelect={() => void handleQuickProbe('global', u.name)}>
                          <Lightning weight="regular" className="size-3.5" />
                          {t('overview.page.menuQuickProbe')}
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                        <ContextMenuItem
                          disabled={!endpoint}
                          onSelect={() =>
                            void copyWithToast(endpoint, t('overview.page.endpointCopied'))
                          }
                        >
                          <Copy className="size-3.5" />
                          {t('overview.page.menuCopyEndpoint')}
                        </ContextMenuItem>
                      </ContextMenuContent>
                    </ContextMenu>
                  );
                })}
              </div>
            ))}
          </div>
        </OverviewSectionCard>

        <div className="space-y-4">
          <OverviewSectionCard
            title={t('overview.page.projectsCardTitle')}
            right={
              <OverviewCardLink
                label={t('overview.page.manageLink')}
                onClick={() => onNavigateTab('projects')}
              />
            }
          >
            <div className="divide-y divide-border">
              {data.projects.map((proj) => {
                const trimmedNote = proj.note?.trim() || '';
                const tagStyle = resolveProjectTagStyle(proj.color, isDark);
                const projExclusive = upstreams.filter((u) =>
                  resolveUpstreamBoundProjects(u).includes(proj.id),
                );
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
                const svcLabel = formatServiceCount(projExclusive.length);
                const rightSummary =
                  projExclusive.length === 0
                    ? t('overview.page.projectZeroServices')
                    : allExclusiveDisabled
                      ? t('overview.page.projectServicesDisabled', { services: svcLabel })
                      : hasUnprobedExclusive
                        ? t('overview.page.projectServicesUnprobed', { services: svcLabel })
                        : t('overview.page.projectServicesTools', {
                            services: svcLabel,
                            tools: formatToolCount(projExclusiveTools),
                          });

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
                  <span>{t('overview.page.emptyProjects')}</span>
                  <Button size="xs" variant="outline" onClick={() => onNavigateTab('projects')}>
                    {t('overview.page.addProjectBtn')}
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
    const label = t('overview.page.dismissNotice');
    return (
      <Tooltip content={label} side="top" sideOffset={6}>
        <button
          type="button"
          aria-label={label}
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
              {t('overview.page.readOnlyBadge')}
            </Badge>
            <span className="min-w-0 truncate">{notice}</span>
          </div>
        ))}

        {visibleReloadErrors.map((err) => {
          const reloadText = t('overview.page.reloadErrorText', { error: err });
          return (
            <div
              key={`re-${err}`}
              className="flex items-center justify-between gap-3 bg-destructive/5 px-4 py-2.5 text-[0.75rem] text-destructive"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <XCircle weight="fill" className="size-4 shrink-0" />
                <Tooltip
                  content={<div className="break-all font-mono text-[0.6875rem]">{reloadText}</div>}
                  side="bottom"
                  align="start"
                  sideOffset={6}
                >
                  <span className="min-w-0 truncate cursor-help">{reloadText}</span>
                </Tooltip>
              </div>
              {renderDismissButton(getReloadErrorKey(err), 'destructive')}
            </div>
          );
        })}

        {visibleUnregisteredProjects.map((item) => (
          <div
            key={`up-${item.detail}`}
            className="flex items-center justify-between gap-3 px-4 py-2.5 text-[0.78125rem]"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Badge variant="warning" dot className="shrink-0">
                {t('overview.page.unregisteredProjectBadge')}
              </Badge>
              <span className="truncate font-semibold text-foreground">{item.detail}</span>
              <Badge variant="secondary" className="shrink-0 tabular-nums">
                {t('overview.page.hitCount', { count: item.count })}
              </Badge>
              <span className="shrink-0 text-[0.71875rem] tabular-nums text-ink-3">
                {t('overview.page.lastSeenPrefix', { time: formatTime(item.lastTs) })}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                size="xs"
                onClick={() => {
                  setRegModalId(item.detail);
                  setRegColor(nextAvailableRouteColor((data?.projects || []).map((p) => p.color)));
                }}
              >
                <Plus weight="bold" className="size-3" />
                {t('overview.page.quickAddBtn')}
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
                    appToast.neutral(t('overview.page.ignoredProjectToast', { id: item.detail }));
                    onRefresh();
                  } catch (err: unknown) {
                    appToast.error(t('overview.page.ignoreProjectFailed'), getErrorMessage(err));
                  } finally {
                    setIgnoringProjectId(null);
                  }
                }}
              >
                {t('overview.page.ignoreBtn')}
              </Button>
              {renderDismissButton(getUnregisteredProjectKey(item.detail))}
            </div>
          </div>
        ))}

        {visibleFailedInstances.map((f) => {
          const statusKey: UpstreamStatus = f.kind === 'exited' ? 'exited' : 'failed';
          const matched =
            upstreams.find((u) => u.scope === f.scope && u.name === f.name) ??
            upstreams.find((u) => u.name === f.name);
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
                <Button variant="ghost" size="xs" onClick={() => onOpenUpstream('global', f.name)}>
                  {t('overview.page.inspectDetailsBtn')} <ArrowRight className="size-3" />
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
