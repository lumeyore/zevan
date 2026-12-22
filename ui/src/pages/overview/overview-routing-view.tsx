import { CaretRight, Copy, Lightning, PencilSimple } from '@phosphor-icons/react';
import { lazy, Suspense, useMemo } from 'react';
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
import { ProjectTagChips, type ProjectTagMetaMap } from '@/components/project-tag-chips';
import { Button } from '@/components/ui/button';
import { UpstreamIcon } from '@/components/upstream-icon';
import { UpstreamFailureTooltipContent } from '@/components/upstream-status-badge';
import type { NavTab } from '@/components/zevan-glyph';
import type { GatewayEvent, OverviewResponse, ProjectScopeMode, UpstreamSummary } from '@/lib/api';
import {
  formatTokensK,
  formatTokensTooltip,
  formatUpstreamEndpoint,
  getUpstreamStatusMeta,
  SERVICE_TOKEN_WARN_THRESHOLD,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { resolveProjectTagStyle } from '@/lib/palette';
import { resolveUpstreamBoundProjects, resolveUpstreamScopeMode } from '@/lib/project-scope';
import { copyWithToast } from '@/lib/toast';
import { resolveUpstreamHealth } from '@/lib/upstream-health';
import type { ActivityState } from '@/lib/use-client-activity';
import { cn } from '@/lib/utils';
import type { NavTarget } from '@/pages/lazy-tabs';

const RouteTopology = lazy(() =>
  import('@/components/route-topology').then((m) => ({ default: m.RouteTopology })),
);

export interface OverviewRoutingViewProps {
  isActive: boolean;
  data: OverviewResponse;
  upstreams: UpstreamSummary[];
  activeEnabledCount: number;
  projectMetaMap: ProjectTagMetaMap;
  activity: ActivityState;
  isDark: boolean;
  formatToolCount: (count: number) => string;
  formatServiceCount: (count: number) => string;
  onRefresh: () => void;
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void;
  onNavigateTab: (tab: NavTab, projectId?: string, options?: Pick<NavTarget, 'callId'>) => void;
  onOpenUpstream: (scope: string, name: string) => void;
  onQuickProbe: (scope: string, name: string) => Promise<void>;
}

/** Live routing topology, grouped MCP services list, projects summary, and client activity */
export function OverviewRoutingView({
  isActive,
  data,
  upstreams,
  activeEnabledCount,
  projectMetaMap,
  activity,
  isDark,
  formatToolCount,
  formatServiceCount,
  onRefresh,
  onSubscribeGatewayEvent,
  onNavigateTab,
  onOpenUpstream,
  onQuickProbe,
}: OverviewRoutingViewProps) {
  const { t } = useI18n();
  const pending = data.pending;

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

  return (
    <div className="space-y-4">
      {isActive && (
        <SectionErrorBoundary title={t('overview.page.topologyBoundaryTitle')}>
          {activity.pending ? (
            <div className="py-5 text-center text-[0.75rem] text-ink-3">
              {t('activity.pending')}
            </div>
          ) : (
            <Suspense fallback={<div className="min-h-[316px]" aria-busy="true" />}>
              <RouteTopology
                clients={activity.snapshot?.clients ?? []}
                servers={data.servers || []}
                upstreams={upstreams}
                projects={data.projects || []}
                entryTokens={data.entryTokens || []}
                recentCall={data.recentCall}
                onRefresh={onRefresh}
                onSubscribeGatewayEvent={onSubscribeGatewayEvent}
                onNavigateTab={onNavigateTab}
                onOpenUpstream={onOpenUpstream}
              />
            </Suspense>
          )}
        </SectionErrorBoundary>
      )}

      <div
        data-overview-row="routing-cards"
        className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-[1.35fr_1fr]"
      >
        <OverviewSectionCard
          title={t('overview.page.managedServicesCardTitle')}
          className="h-full"
          right={
            <span className="text-[0.75rem] tabular-nums text-ink-3">
              {t('overview.page.enabledRatio', {
                enabled: activeEnabledCount,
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
                          role="button"
                          tabIndex={0}
                          data-overview-service-row={u.name}
                          onClick={() => onOpenUpstream(u.scope || 'global', u.name)}
                          onKeyDown={(e) => {
                            if (
                              e.target === e.currentTarget &&
                              (e.key === 'Enter' || e.key === ' ')
                            ) {
                              e.preventDefault();
                              onOpenUpstream(u.scope || 'global', u.name);
                            }
                          }}
                          className={cn(
                            'zv-focus-ring px-4 py-2 transition-colors hover:bg-surface-hover cursor-pointer',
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
                              {!isUnbound &&
                                (health === 'disabled' ? (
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
                                ))}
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
                        <ContextMenuItem
                          onSelect={() => onOpenUpstream(u.scope || 'global', u.name)}
                        >
                          <PencilSimple className="size-3.5" />
                          {t('overview.page.menuViewDetails')}
                        </ContextMenuItem>
                        <ContextMenuItem
                          onSelect={() => void onQuickProbe(u.scope || 'global', u.name)}
                        >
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

        <div className="flex h-full flex-col gap-4">
          <OverviewSectionCard
            title={t('overview.page.projectsCardTitle')}
            className={!isActive ? 'flex-1' : undefined}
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
                    role="button"
                    tabIndex={0}
                    data-overview-project-row={proj.id}
                    onClick={() => onNavigateTab('projects', proj.id)}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        onNavigateTab('projects', proj.id);
                      }
                    }}
                    className="zv-focus-ring flex items-center justify-between gap-3 px-[15px] py-[11px] transition-colors hover:bg-surface-hover cursor-pointer"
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

          {isActive && (
            <OverviewClientsCard
              entryTokens={data.entryTokens || []}
              activity={activity}
              onNavigateTokens={() => onNavigateTab('tokens')}
              className="flex-1"
            />
          )}
        </div>
      </div>
    </div>
  );
}
