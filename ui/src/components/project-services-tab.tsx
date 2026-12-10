import {
  ArrowsClockwise,
  ArrowUpRight,
  Lightning,
  LinkSimpleHorizontal,
  Plus,
} from '@phosphor-icons/react';
import { useEffect, useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { InfoTooltip } from '@/components/info-tooltip';
import { Tooltip } from '@/components/motion/tooltip';
import { Button } from '@/components/ui/button';
import { UpstreamIcon } from '@/components/upstream-icon';
import {
  UpstreamFailureTooltipContent,
  UpstreamVisibilityBadge,
} from '@/components/upstream-status-badge';
import type {
  OverviewResponse,
  ProjectServiceSummary,
  ProjectSummary,
  UpstreamDef,
  UpstreamStatus,
  UpstreamSummary,
} from '@/lib/api';
import {
  formatTokensK,
  formatTokensTooltip,
  formatUpstreamEndpoint,
  getUpstreamStatusMeta,
  SERVICE_TOKEN_WARN_THRESHOLD,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { resolveProjectColorHex } from '@/lib/palette';
import type { ProjectExclusiveServicesSummary } from '@/lib/project-helpers';
import { resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';

export interface ProjectServicesTabProps {
  projectId: string;
  projectName?: string;
  services: ProjectServiceSummary[];
  manifestUpstreams: Record<string, UpstreamDef>;
  allProjects: Array<Pick<ProjectSummary, 'id' | 'name' | 'color'>>;
  exclusiveSummary: ProjectExclusiveServicesSummary;
  upstreamStatusMap: Record<string, UpstreamSummary>;
  overviewSnapshot: OverviewResponse | null;
  upstreamFailures: Record<string, { kind: string; ts: number; message: string }>;
  removingServices: Record<string, boolean>;
  batchTestingUnprobed: boolean;
  offlineProjectRemoteCount: number;
  recheckingOffline: boolean;
  onOpenAssociateExisting: () => void;
  onOpenAddUpstream: () => void;
  onBatchTestUnprobed: (names: string[]) => void;
  onRecheckOffline: () => void;
  onRemoveFromProject: (uname: string, displayName: string) => void | Promise<void>;
  onOpenUpstream?: (scope: string, name: string) => void;
}

/** Render the unified "Project Services" tab in project detail view */
export function ProjectServicesTab({
  projectId,
  projectName,
  services,
  manifestUpstreams,
  allProjects,
  exclusiveSummary,
  upstreamStatusMap,
  overviewSnapshot,
  upstreamFailures,
  removingServices,
  batchTestingUnprobed,
  offlineProjectRemoteCount,
  recheckingOffline,
  onOpenAssociateExisting,
  onOpenAddUpstream,
  onBatchTestUnprobed,
  onRecheckOffline,
  onRemoveFromProject,
  onOpenUpstream,
}: ProjectServicesTabProps) {
  const { t, plural } = useI18n();
  const [confirmRemoveTarget, setConfirmRemoveTarget] = useState<{
    name: string;
    displayName: string;
    isLastProject: boolean;
  } | null>(null);

  useEffect(() => {
    void projectId;
    setConfirmRemoveTarget(null);
  }, [projectId]);

  const projectMetaMap = useMemo(() => {
    const map = new Map<string, Pick<ProjectSummary, 'id' | 'name' | 'color'>>();
    for (const proj of allProjects) {
      map.set(proj.id, proj);
    }
    return map;
  }, [allProjects]);
  const resolvedProjectName =
    projectName?.trim() || projectMetaMap.get(projectId)?.name?.trim() || projectId;

  if (services.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 rounded-[11px] border border-dashed border-border bg-card-subtle/40 px-6 py-14 text-center">
        <p className="max-w-[26rem] text-[0.78125rem] leading-relaxed text-ink-2">
          {t('projects.servicesTab.empty')}
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onOpenAssociateExisting}>
            <LinkSimpleHorizontal className="size-3.5" />
            {t('projects.servicesTab.associateExisting')}
          </Button>
          <Button type="button" size="sm" onClick={onOpenAddUpstream}>
            <Plus weight="bold" className="size-3.5" />
            {t('projects.servicesTab.newService')}
          </Button>
        </div>
      </div>
    );
  }

  const anomalyBadges: Array<{ key: string; label: string; isOffline?: boolean }> = [];
  if (exclusiveSummary.offlineCount > 0) {
    anomalyBadges.push({
      key: 'offline',
      label: plural(exclusiveSummary.offlineCount, {
        one: t('projects.services.summaryOfflineOne'),
        other: t('projects.services.summaryOfflineOther'),
      }),
      isOffline: true,
    });
  }
  if (exclusiveSummary.unprobedNames.length > 0) {
    anomalyBadges.push({
      key: 'unprobed',
      label: plural(exclusiveSummary.unprobedNames.length, {
        one: t('projects.services.summaryUnprobedOne'),
        other: t('projects.services.summaryUnprobedOther'),
      }),
    });
  }
  if (exclusiveSummary.disabledCount > 0) {
    anomalyBadges.push({
      key: 'disabled',
      label: plural(exclusiveSummary.disabledCount, {
        one: t('projects.services.summaryDisabledOne'),
        other: t('projects.services.summaryDisabledOther'),
      }),
    });
  }

  return (
    <div className="space-y-3">
      {/* Minimal token estimate, anomaly pills, and action toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-[0.75rem] tabular-nums text-ink-2">
          <span className="inline-flex items-center gap-1">
            <span
              title={formatTokensTooltip(exclusiveSummary.totalTokens)}
              className="font-mono font-medium text-ink-2"
            >
              {formatTokensK(exclusiveSummary.totalTokens)}
            </span>
            <InfoTooltip
              ariaLabel={t('projects.servicesTab.summaryTooltipAria')}
              side="top"
              content={t('projects.servicesTab.summaryTooltip')}
            />
          </span>
          {anomalyBadges.map((badge) => (
            <span
              key={badge.key}
              className={cn(
                'inline-flex items-center rounded-[5px] border px-1.5 py-[1px] text-[0.6875rem] font-medium',
                badge.isOffline
                  ? 'border-orange-500/30 bg-orange-500/10 text-[#ea580c] dark:text-orange-400'
                  : 'border-border bg-card-subtle text-ink-3',
              )}
            >
              {badge.label}
            </span>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {(exclusiveSummary.unprobedNames.length > 0 || batchTestingUnprobed) && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={batchTestingUnprobed}
              onClick={() => onBatchTestUnprobed(exclusiveSummary.unprobedNames)}
            >
              <Lightning
                weight="regular"
                className={cn('size-3.5', batchTestingUnprobed && 'animate-pulse')}
              />
              <span className="tabular-nums">
                {batchTestingUnprobed
                  ? t('projects.services.batchTesting')
                  : t('projects.services.testUnprobed', {
                      count: exclusiveSummary.unprobedNames.length,
                    })}
              </span>
            </Button>
          )}
          {(offlineProjectRemoteCount > 0 || recheckingOffline) && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={recheckingOffline}
              onClick={onRecheckOffline}
            >
              <ArrowsClockwise className={cn('size-3', recheckingOffline && 'animate-spin')} />
              <span className="tabular-nums">
                {recheckingOffline
                  ? t('projects.services.rechecking')
                  : t('projects.services.recheckOffline', { count: offlineProjectRemoteCount })}
              </span>
            </Button>
          )}
          <Button type="button" variant="outline" size="xs" onClick={onOpenAssociateExisting}>
            <LinkSimpleHorizontal className="size-3.5" />
            {t('projects.servicesTab.associateExisting')}
          </Button>
          <Button type="button" size="xs" onClick={onOpenAddUpstream}>
            <Plus weight="bold" className="size-3" />
            {t('projects.servicesTab.newService')}
          </Button>
        </div>
      </div>

      {/* Single unified list of services bound to this project */}
      <div className="divide-y divide-border overflow-hidden rounded-[10px] border border-border bg-card">
        {services.map((svc) => {
          const uname = svc.name;
          const udef = manifestUpstreams[uname] ?? upstreamStatusMap[uname]?.definition;
          const endpoint = udef ? formatUpstreamEndpoint(udef) : '';
          const upstreamSummary = upstreamStatusMap[uname];
          const isEnabled = svc.enabled;
          const runtimeStatus: UpstreamStatus = upstreamSummary?.status ?? svc.status;
          const failure = upstreamFailures[uname];
          const statusMeta = getUpstreamStatusMeta(
            isEnabled ? runtimeStatus : 'disabled',
            svc.transport,
            Boolean(upstreamSummary?.managed || udef?.managed?.enabled),
          );
          const health = resolveUpstreamHealth({
            enabled: isEnabled,
            status: runtimeStatus,
            health: upstreamSummary?.health ?? svc.health,
          });
          const isErrorState = health === 'offline';
          const errorTip = failure ? (
            <UpstreamFailureTooltipContent failure={failure} />
          ) : (
            statusMeta.tip
          );
          const overviewServer = overviewSnapshot?.servers?.find(
            (s) =>
              (s.scope === projectId || s.projectId === projectId) && (s.rawName || s.id) === uname,
          );
          const toolCount =
            upstreamSummary?.exposedTools ?? overviewServer?.toolCount ?? svc.exposedTools;
          const srvTokens =
            upstreamSummary?.estimatedTokens ?? overviewServer?.estimatedTokens ?? 0;
          const displayName = svc.title || uname;
          const boundProjects = svc.projectScope.projects || [];
          const isShared = boundProjects.length >= 2;
          const sharedTooltip = isShared
            ? boundProjects
                .map((pid) => projectMetaMap.get(pid)?.name || pid)
                .join(t('upstreams.visibility.listSeparator'))
            : undefined;
          const isRemoving = Boolean(removingServices[uname]);

          return (
            <div
              key={uname}
              className={cn(
                'flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[0.78125rem] transition-colors hover:bg-card-subtle/60',
                !isEnabled && 'bg-card-subtle/30',
              )}
            >
              <div
                className={cn(
                  'flex min-w-0 flex-1 items-center gap-3 transition-opacity',
                  !isEnabled && 'opacity-55',
                )}
              >
                <UpstreamIcon icon={svc.icon ?? udef?.icon} size="sm" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-semibold text-foreground">{displayName}</span>
                    {health === 'disabled' || health === 'unprobed' ? (
                      <span
                        className={cn(
                          'inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-border bg-card-subtle px-1.5 py-[1px] text-[0.65625rem] font-medium',
                          health === 'disabled' ? 'text-ink-3' : 'text-ink-2',
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn('size-[5.5px] rounded-full', statusMeta.dotClass)}
                        />
                        {statusMeta.label}
                      </span>
                    ) : isErrorState ? (
                      <Tooltip content={errorTip} side="top" sideOffset={6}>
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-orange-500/30 bg-orange-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium text-[#ea580c] dark:text-orange-400 cursor-help">
                          <span
                            aria-hidden="true"
                            className={cn('size-[5.5px] rounded-full', statusMeta.dotClass)}
                          />
                          {statusMeta.label}
                        </span>
                      </Tooltip>
                    ) : (
                      <span
                        title={formatTokensTooltip(srvTokens)}
                        className="inline-flex shrink-0 items-center gap-1.5 text-[0.71875rem] tabular-nums text-ink-3"
                      >
                        <span
                          aria-hidden="true"
                          className={cn('size-[6px] rounded-full', statusMeta.dotClass)}
                        />
                        <span>{statusMeta.label}</span>
                        <span>·</span>
                        <span>
                          {plural(toolCount, {
                            one: t('projects.services.toolCountOne'),
                            other: t('projects.services.toolCountOther'),
                          })}
                        </span>
                        <span>·</span>
                        <span
                          className={cn(
                            'font-mono',
                            srvTokens >= SERVICE_TOKEN_WARN_THRESHOLD &&
                              'font-medium text-amber-700 dark:text-amber-300',
                          )}
                        >
                          {formatTokensK(srvTokens)}
                        </span>
                      </span>
                    )}
                    {isShared && (
                      <span
                        title={sharedTooltip}
                        className="inline-flex shrink-0 items-center gap-1.5 text-[0.6875rem] tabular-nums text-ink-3"
                      >
                        <span className="inline-flex items-center gap-1">
                          {boundProjects.slice(0, 4).map((pid) => (
                            <span
                              key={pid}
                              aria-hidden="true"
                              className="size-[5.5px] shrink-0 rounded-full"
                              style={{
                                backgroundColor: resolveProjectColorHex(
                                  projectMetaMap.get(pid)?.color,
                                ),
                              }}
                            />
                          ))}
                        </span>
                        <span>
                          {t('projects.servicesTab.sharedAcross', {
                            count: boundProjects.length,
                          })}
                        </span>
                      </span>
                    )}
                    {udef?.agents && <UpstreamVisibilityBadge agents={udef.agents} compact />}
                  </div>
                  <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[0.71875rem] text-ink-3">
                    <span className="shrink-0 font-mono text-[0.65625rem] font-medium text-ink-2">
                      {svc.transport.toUpperCase()}
                    </span>
                    {endpoint && (
                      <>
                        <span aria-hidden="true" className="text-ink-3/60">
                          ·
                        </span>
                        <span title={endpoint} className="min-w-0 truncate font-mono">
                          {endpoint}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2.5">
                {onOpenUpstream && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => onOpenUpstream('global', uname)}
                    className="h-7 rounded-[6px] px-2 text-[0.71875rem] text-ink-2 hover:text-foreground"
                  >
                    <span>{t('projects.servicesTab.manage')}</span>
                    <ArrowUpRight className="size-3" />
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={isRemoving}
                  onClick={() =>
                    setConfirmRemoveTarget({
                      name: uname,
                      displayName,
                      isLastProject: boundProjects.length <= 1,
                    })
                  }
                  className="h-7 rounded-[6px] px-2 text-[0.71875rem] text-ink-2 hover:text-destructive"
                >
                  {t('projects.servicesTab.removeFromProject')}
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      <ConfirmDialog
        open={confirmRemoveTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setConfirmRemoveTarget(null);
        }}
        title={
          confirmRemoveTarget
            ? t('projects.servicesTab.confirmRemoveTitle', {
                name: confirmRemoveTarget.displayName,
                project: resolvedProjectName,
              })
            : ''
        }
        description={
          confirmRemoveTarget
            ? confirmRemoveTarget.isLastProject
              ? t('projects.servicesTab.confirmRemoveDescLast', {
                  project: resolvedProjectName,
                })
              : t('projects.servicesTab.confirmRemoveDesc')
            : ''
        }
        confirmText={t('projects.servicesTab.confirmRemoveBtn')}
        cancelText={t('common.cancel')}
        busy={confirmRemoveTarget ? Boolean(removingServices[confirmRemoveTarget.name]) : false}
        onConfirm={async () => {
          if (!confirmRemoveTarget) return;
          const target = confirmRemoveTarget;
          await onRemoveFromProject(target.name, target.displayName);
          setConfirmRemoveTarget(null);
        }}
      />
    </div>
  );
}
