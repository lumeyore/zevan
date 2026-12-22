import {
  ArrowsClockwise,
  Lightning,
  LinkBreak,
  LinkSimpleHorizontal,
  ListBullets,
  MagnifyingGlass,
  Plus,
  SquaresFour,
  X,
} from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useEffect, useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { InfoTooltip } from '@/components/info-tooltip';
import { SegmentedIconSwitch } from '@/components/motion/tab-motion';
import { ProjectServiceCard, ProjectServiceRow } from '@/components/project-services-items';
import { Button } from '@/components/ui/button';
import type {
  OverviewResponse,
  ProjectServiceSummary,
  ProjectSummary,
  UpstreamDef,
  UpstreamSummary,
} from '@/lib/api';
import { EASE_OUT } from '@/lib/ease';
import { formatTokensK, formatTokensTooltip, formatUpstreamEndpoint } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import type { ProjectExclusiveServicesSummary } from '@/lib/project-helpers';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { fmtMcpText, useMcpV3Text } from '@/locales/v3/mcp-redesign';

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

type ProjectMcpViewMode = 'card' | 'list';

/** Render the unified "Project Services" tab in project detail view with Card/List toggle and Scheme B bulk management */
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
  const { locale, t, plural } = useI18n();
  const text = useMcpV3Text(locale);
  const reduce = useReducedMotion() ?? false;

  const [viewMode, setViewMode] = useState<ProjectMcpViewMode>('card');
  const [searchQuery, setSearchQuery] = useState('');
  const [bulkMode, setBulkMode] = useState(false);
  const [selectedNames, setSelectedNames] = useState<Set<string>>(() => new Set());
  const [bulkRemoveConfirmOpen, setBulkRemoveConfirmOpen] = useState(false);
  const [bulkRemoving, setBulkRemoving] = useState(false);
  const [confirmRemoveTarget, setConfirmRemoveTarget] = useState<{
    name: string;
    displayName: string;
    isLastProject: boolean;
  } | null>(null);

  useEffect(() => {
    void projectId;
    setConfirmRemoveTarget(null);
    setBulkMode(false);
    setSelectedNames(new Set());
    setSearchQuery('');
    setBulkRemoveConfirmOpen(false);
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

  const filteredServices = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return services;
    return services.filter((svc) => {
      const udef = manifestUpstreams[svc.name] ?? upstreamStatusMap[svc.name]?.definition;
      const endpoint = udef ? formatUpstreamEndpoint(udef).toLowerCase() : '';
      return (
        svc.name.toLowerCase().includes(q) ||
        (svc.title ?? '').toLowerCase().includes(q) ||
        endpoint.includes(q)
      );
    });
  }, [services, searchQuery, manifestUpstreams, upstreamStatusMap]);

  useEffect(() => {
    const valid = new Set(filteredServices.map((s) => s.name));
    setSelectedNames((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const n of prev) {
        if (valid.has(n)) next.add(n);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [filteredServices]);

  const selectedServices = useMemo(
    () => filteredServices.filter((s) => selectedNames.has(s.name)),
    [filteredServices, selectedNames],
  );

  const toggleSelect = (name: string) => {
    setSelectedNames((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const handleBulkRemoveConfirm = async () => {
    if (selectedServices.length === 0 || bulkRemoving) return;
    setBulkRemoving(true);
    try {
      for (const svc of selectedServices) {
        await onRemoveFromProject(svc.name, svc.title || svc.name);
      }
      appToast.success(
        fmtMcpText(text.projectMcp.bulkRemovedToast, { count: selectedServices.length }),
      );
      setSelectedNames(new Set());
      setBulkRemoveConfirmOpen(false);
      setBulkMode(false);
    } finally {
      setBulkRemoving(false);
    }
  };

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
      {/* Toolbar: search, token estimate, bulk toggle, Card/List toggle, and actions */}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-[0.75rem] tabular-nums text-ink-2">
            <div className="relative w-[196px] min-w-[150px]">
              <MagnifyingGlass
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3"
              />
              <input
                type="text"
                value={searchQuery}
                data-project-mcp-search="true"
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={text.projectMcp.searchPlaceholder}
                aria-label={text.projectMcp.searchPlaceholder}
                className="zv-search-input h-7.5 pr-6"
              />
              {searchQuery ? (
                <button
                  type="button"
                  aria-label={text.actions.clear}
                  onClick={() => setSearchQuery('')}
                  className="absolute top-1/2 right-1 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[5px] text-ink-3 hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              ) : null}
            </div>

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

            <Button
              type="button"
              variant={bulkMode ? 'default' : 'outline'}
              size="xs"
              data-project-mcp-bulk-toggle="true"
              onClick={() => {
                if (bulkMode) setSelectedNames(new Set());
                setBulkMode((prev) => !prev);
              }}
              className="h-7 px-2.5 text-[0.75rem]"
            >
              {bulkMode ? text.actions.bulkDone : text.actions.bulkManage}
            </Button>

            <SegmentedIconSwitch
              value={viewMode}
              onChange={setViewMode}
              ariaLabel={`${text.actions.viewCard} / ${text.actions.viewList}`}
              groupAttrs={{ 'data-project-mcp-view-toggle': 'true' }}
              options={[
                {
                  value: 'card',
                  label: text.actions.viewCard,
                  icon: <SquaresFour className="size-3.5" aria-hidden="true" />,
                  buttonAttrs: { 'data-project-mcp-view-mode': 'card' },
                },
                {
                  value: 'list',
                  label: text.actions.viewList,
                  icon: <ListBullets className="size-3.5" aria-hidden="true" />,
                  buttonAttrs: { 'data-project-mcp-view-mode': 'list' },
                },
              ]}
            />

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

        {/* Scheme B Row-2 Bulk Bar */}
        <AnimatePresence initial={false}>
          {bulkMode ? (
            <motion.div
              key="project-mcp-bulk-bar"
              initial={reduce ? false : { opacity: 0, height: 0, y: -4 }}
              animate={{
                opacity: 1,
                height: 'auto',
                y: 0,
                transition: reduce ? { duration: 0 } : { duration: 0.16, ease: EASE_OUT },
              }}
              exit={
                reduce
                  ? undefined
                  : { opacity: 0, height: 0, y: -4, transition: { duration: 0.12, ease: EASE_OUT } }
              }
              className="overflow-hidden"
            >
              <div className="pt-2">
                <div
                  data-project-mcp-bulk-bar="true"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-border bg-card-subtle px-3 py-1.5 text-foreground"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      data-project-mcp-bulk-count={selectedServices.length}
                      className="text-[12px] font-semibold tabular-nums text-foreground"
                    >
                      {fmtMcpText(text.toolbar.selectedCount, { count: selectedServices.length })}
                    </span>
                    <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border-strong" />
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={filteredServices.length === 0 || bulkRemoving}
                      data-project-mcp-select-all="true"
                      onClick={() => setSelectedNames(new Set(filteredServices.map((s) => s.name)))}
                      className="h-6.5 px-2 text-[0.71875rem]"
                    >
                      {text.toolbar.selectAll}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={selectedServices.length === 0 || bulkRemoving}
                      data-project-mcp-clear="true"
                      onClick={() => setSelectedNames(new Set())}
                      className="h-6.5 px-2 text-[0.71875rem]"
                    >
                      {text.toolbar.clearSelection}
                    </Button>
                  </div>

                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={selectedServices.length === 0 || bulkRemoving}
                    data-project-mcp-bulk-remove="true"
                    onClick={() => setBulkRemoveConfirmOpen(true)}
                    className="h-6.5 px-2 text-[0.71875rem]"
                  >
                    <LinkBreak className="size-3.5" aria-hidden="true" />
                    <span>{text.projectMcp.bulkRemove}</span>
                  </Button>
                </div>
              </div>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>

      {filteredServices.length === 0 ? (
        <div className="rounded-[10px] border border-border bg-card px-4 py-8 text-center text-[0.8125rem] text-ink-3">
          {text.projectMcp.noMatch}
        </div>
      ) : viewMode === 'card' ? (
        <div key="card" className="zv-tab-enter @container">
          <div
            data-project-mcp-grid="true"
            className="grid grid-cols-1 gap-4 @[560px]:grid-cols-2 @[840px]:grid-cols-3"
          >
            {filteredServices.map((svc) => (
              <ProjectServiceCard
                key={svc.name}
                projectId={projectId}
                svc={svc}
                manifestUpstreams={manifestUpstreams}
                upstreamStatusMap={upstreamStatusMap}
                overviewSnapshot={overviewSnapshot}
                upstreamFailures={upstreamFailures}
                removingServices={removingServices}
                projectMetaMap={projectMetaMap}
                bulkMode={bulkMode}
                selected={selectedNames.has(svc.name)}
                onToggleSelect={toggleSelect}
                onRequestRemove={setConfirmRemoveTarget}
                onOpenUpstream={onOpenUpstream}
              />
            ))}
          </div>
        </div>
      ) : (
        <div
          key="list"
          data-project-mcp-list="true"
          data-l2-strip-list="true"
          className="zv-tab-enter flex flex-col gap-2"
        >
          {filteredServices.map((svc) => (
            <ProjectServiceRow
              key={svc.name}
              projectId={projectId}
              svc={svc}
              manifestUpstreams={manifestUpstreams}
              upstreamStatusMap={upstreamStatusMap}
              overviewSnapshot={overviewSnapshot}
              upstreamFailures={upstreamFailures}
              removingServices={removingServices}
              projectMetaMap={projectMetaMap}
              bulkMode={bulkMode}
              selected={selectedNames.has(svc.name)}
              onToggleSelect={toggleSelect}
              onRequestRemove={setConfirmRemoveTarget}
              onOpenUpstream={onOpenUpstream}
            />
          ))}
        </div>
      )}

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
        destructive={false}
        busy={confirmRemoveTarget ? Boolean(removingServices[confirmRemoveTarget.name]) : false}
        onConfirm={async () => {
          if (!confirmRemoveTarget) return;
          const target = confirmRemoveTarget;
          await onRemoveFromProject(target.name, target.displayName);
          setConfirmRemoveTarget(null);
        }}
      />

      <ConfirmDialog
        open={bulkRemoveConfirmOpen}
        onOpenChange={setBulkRemoveConfirmOpen}
        title={fmtMcpText(text.projectMcp.confirmBulkRemoveTitle, {
          count: selectedServices.length,
          project: resolvedProjectName,
        })}
        description={text.projectMcp.confirmBulkRemoveDesc}
        confirmText={text.projectMcp.confirmBulkRemoveBtn}
        cancelText={t('common.cancel')}
        destructive={false}
        busy={bulkRemoving}
        onConfirm={handleBulkRemoveConfirm}
      />
    </div>
  );
}
