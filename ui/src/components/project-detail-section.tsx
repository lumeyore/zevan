import { ArrowLeft, Code, PencilSimple, Trash } from '@phosphor-icons/react';
import { useReducedMotion } from 'motion/react';
import { ClientAvatar } from '@/components/client-icon';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { SectionErrorBoundary } from '@/components/error-boundary';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { ProjectEditDialog } from '@/components/project-form-dialogs';
import { ProjectIsolatedAccessDialog } from '@/components/project-isolated-access-dialog';
import { ProjectRouteCanvas } from '@/components/project-route-canvas';
import { ProjectServicesPickerDialog } from '@/components/project-services-picker-dialog';
import { ProjectServicesTab } from '@/components/project-services-tab';
import { ProjectToolsTab } from '@/components/project-tools-tab';
import { ToolOverrideDialog } from '@/components/tool-override-dialog';
import { ToolPlaygroundCard } from '@/components/tool-playground-dialog';
import { Button } from '@/components/ui/button';
import { type UpstreamSavedContext, UpstreamSheet } from '@/components/upstream-sheet';
import { useProjectDetailController } from '@/components/use-project-detail-controller';
import { deleteProject, type GatewayEvent } from '@/lib/api';
import { formatTime, getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { resolveProjectTagStyle } from '@/lib/palette';
import {
  formatProjectToolsTabLabel,
  isProjectToolEnabled,
  type ProjectDetailTab,
  summarizeProjectDeleteImpact,
} from '@/lib/project-helpers';
import { useTheme } from '@/lib/theme';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export interface ProjectDetailSectionProps {
  projectId: string;
  onBack: () => void;
  onRenamed: (nextId: string) => void;
  refreshTrigger: number;
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void;
  onOpenUpstream?: (scope: string, name: string) => void;
  onChanged?: () => void;
}

/** Render project detail header, three-tab shell, and associated dialogs */
export function ProjectDetailSection({
  projectId,
  onBack,
  onRenamed,
  refreshTrigger,
  onSubscribeGatewayEvent,
  onOpenUpstream,
  onChanged,
}: ProjectDetailSectionProps) {
  const { t, plural } = useI18n();
  const reduce = useReducedMotion();
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';

  const ctrl = useProjectDetailController({
    projectId,
    refreshTrigger,
    onSubscribeGatewayEvent,
    onChanged,
  });

  if (!ctrl.detail) {
    if (ctrl.detailError) {
      return (
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
          <div className="flex items-center gap-2">
            <Button variant="outline" size="xs" onClick={onBack}>
              <ArrowLeft className="size-3.5" />
              {t('projects.detail.back')}
            </Button>
          </div>
          <section className="flex flex-col items-center justify-center gap-2.5 rounded-[11px] border border-border bg-card py-12 text-center">
            <p className="text-[0.8125rem] font-medium text-foreground">
              {t('projects.detail.loadFailed')}
            </p>
            <p className="text-[0.75rem] text-ink-3">{ctrl.detailError}</p>
            <Button size="sm" variant="outline" onClick={() => void ctrl.loadDetail(projectId)}>
              {t('common.retry')}
            </Button>
          </section>
        </div>
      );
    }
    return (
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
        <div className="h-24 animate-pulse rounded-[10px] bg-card-subtle" />
        <div className="h-56 animate-pulse rounded-[10px] bg-card-subtle" />
      </div>
    );
  }

  const { detail } = ctrl;
  const boundServices = ctrl.boundServices;
  const projectTagStyle = resolveProjectTagStyle(detail.manifest.color, isDark);
  const displayProjectName = detail.manifest.name.trim() || detail.id;
  const trimmedNote = detail.manifest.note?.trim() || '';
  const hasEnabledUpstreams = ctrl.exclusiveSummary.enabledCount > 0;
  const deleteImpact = summarizeProjectDeleteImpact(boundServices, detail.id);
  const sheetProjects =
    ctrl.allProjects.length > 0
      ? ctrl.allProjects.map((p) => ({ id: p.id, name: p.name, color: p.color }))
      : [{ id: detail.id, name: detail.manifest.name, color: detail.manifest.color }];
  const toolsTabLabel = formatProjectToolsTabLabel({
    totalTools: ctrl.preview?.tools.length ?? 0,
    enabledTools: ctrl.totalEnabledTools,
    unprobedCount: ctrl.exclusiveSummary.unprobedNames.length,
  });

  const testingToolKey = ctrl.playgroundTool
    ? `${ctrl.playgroundTool.definedIn}/${ctrl.playgroundTool.upstream}::${ctrl.playgroundTool.originalName}`
    : null;
  const playgroundUpstreamDisabled = ctrl.playgroundTool
    ? ctrl.disabledUpstreams.has(`${ctrl.playgroundTool.definedIn}/${ctrl.playgroundTool.upstream}`)
    : false;
  const playgroundUpstreamTitle = ctrl.playgroundTool
    ? (detail.manifest.upstreams?.[ctrl.playgroundTool.upstream]?.title ??
      ctrl.upstreamStatusMap[ctrl.playgroundTool.upstream]?.title ??
      null)
    : null;

  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="min-h-0 flex-1 overflow-y-auto pb-6">
        <Tabs
          value={ctrl.detailTab}
          onValueChange={(v) => ctrl.setDetailTab(v as ProjectDetailTab)}
          variant="underline"
          className="flex min-w-0 flex-1 flex-col"
        >
          {/* Unified project header: back + name/note + root path + compact actions + 3 underlined tabs */}
          <header className="border-b border-border bg-card-subtle/30 px-6 pt-4 pb-0">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={onBack}
                  className="h-7 shrink-0 rounded-[7px] px-2 text-[0.71875rem]"
                >
                  <ArrowLeft className="size-3.5" />
                  {t('projects.detail.back')}
                </Button>
                <span
                  className="size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: projectTagStyle.hex }}
                />
                <h2 className="truncate text-[0.9375rem] font-semibold text-foreground">
                  {displayProjectName}
                </h2>
                {displayProjectName.toLowerCase() !== detail.id.trim().toLowerCase() && (
                  <span
                    className="shrink-0 rounded-[5px] border px-1.5 py-[1px] font-mono text-[0.65625rem] font-medium"
                    style={{
                      backgroundColor: projectTagStyle.backgroundColor,
                      borderColor: projectTagStyle.borderColor,
                      color: projectTagStyle.color,
                    }}
                  >
                    {detail.id}
                  </span>
                )}
                {trimmedNote && (
                  <span
                    title={trimmedNote}
                    className="min-w-0 max-w-[20rem] truncate text-[0.75rem] text-ink-3"
                  >
                    {trimmedNote}
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => ctrl.setEditDialogOpen(true)}
                  className="h-7 rounded-[7px] px-2.5 text-[0.71875rem]"
                >
                  <PencilSimple className="size-3.5" />
                  {t('projects.detail.edit')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => ctrl.setSnippetOpen(true)}
                  className="h-7 rounded-[7px] px-2.5 text-[0.71875rem]"
                >
                  <Code className="size-3.5" />
                  {t('projects.detail.isolatedAccess')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => ctrl.setDeleteOpen(true)}
                  className="h-7 rounded-[7px] px-2.5 text-[0.71875rem] text-ink-2 hover:border-destructive/40 hover:text-destructive"
                >
                  <Trash className="size-3.5" />
                  {t('projects.detail.delete')}
                </Button>
              </div>
            </div>

            {/* Root directory path and copy button */}
            <div className="mt-2 flex min-w-0 items-center gap-2 text-[0.71875rem]">
              <code
                title={detail.manifest.root}
                className="min-w-0 truncate font-mono text-ink-2 select-text"
              >
                {detail.manifest.root}
              </code>
              <button
                type="button"
                onClick={() =>
                  void ctrl.copyRootPath(detail.manifest.root, t('projects.detail.copiedRoot'))
                }
                className={cn(
                  'inline-flex h-5 shrink-0 items-center gap-1 rounded-[5px] px-1.5 text-[0.65625rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
                  ctrl.rootCopied
                    ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'text-ink-3 hover:bg-surface-hover hover:text-foreground',
                )}
              >
                <CopyStateIcon copied={ctrl.rootCopied} className="size-3" />
                <span>{ctrl.rootCopied ? t('common.copied') : t('common.copy')}</span>
              </button>
            </div>

            <TabsList className="mt-3 w-full gap-4 border-b-0">
              <TabsTrigger value="services" className="min-h-0 py-2 text-[0.78125rem] tabular-nums">
                {`${t('projects.servicesTab.title')} (${boundServices.length})`}
              </TabsTrigger>
              <TabsTrigger value="route" className="min-h-0 py-2 text-[0.78125rem]">
                <span className="inline-flex items-center gap-1.5">
                  <span>{t('projects.detail.tabRoute')}</span>
                  {ctrl.boundClientIds.size > 0 && (
                    <span
                      aria-hidden="true"
                      className="size-[6px] shrink-0 rounded-full bg-emerald-500"
                    />
                  )}
                </span>
              </TabsTrigger>
              <TabsTrigger value="tools" className="min-h-0 py-2 text-[0.78125rem] tabular-nums">
                {toolsTabLabel}
              </TabsTrigger>
            </TabsList>
          </header>

          {/* Tab 1: Project services (primary view) */}
          <TabsContent value="services" className="mt-0 px-6 py-5">
            <ProjectServicesTab
              projectId={projectId}
              projectName={displayProjectName}
              services={boundServices}
              manifestUpstreams={detail.manifest.upstreams || {}}
              allProjects={ctrl.allProjects}
              exclusiveSummary={ctrl.exclusiveSummary}
              upstreamStatusMap={ctrl.upstreamStatusMap}
              overviewSnapshot={ctrl.overviewSnapshot}
              upstreamFailures={ctrl.upstreamFailures}
              removingServices={ctrl.removingServices}
              batchTestingUnprobed={ctrl.batchTestingUnprobed}
              offlineProjectRemoteCount={ctrl.offlineProjectRemoteCount}
              recheckingOffline={ctrl.recheckingOffline}
              onOpenAssociateExisting={() => ctrl.setPickerOpen(true)}
              onOpenAddUpstream={ctrl.openAddUpstreamSheet}
              onBatchTestUnprobed={(names) => void ctrl.handleBatchTestUnprobed(names)}
              onRecheckOffline={() => void ctrl.handleRecheckProjectOffline()}
              onRemoveFromProject={(uname, displayName) =>
                ctrl.handleRemoveServiceFromProject(uname, displayName)
              }
              onOpenUpstream={onOpenUpstream}
            />
          </TabsContent>

          {/* Tab 2: Live route topology (full-width stage) */}
          <TabsContent value="route" className="mt-0 space-y-5 px-6 py-5">
            <SectionErrorBoundary
              title={t('projects.detail.routeCanvasErrorTitle')}
              resetKey={detail.id}
            >
              <ProjectRouteCanvas
                key={detail.id}
                projectId={detail.id}
                projectColor={detail.manifest.color}
                onlineClients={ctrl.mergedOnlineClients}
                boundClientIds={ctrl.boundClientIds}
                projectServers={ctrl.projectCanvasServers}
                otherProjectsCount={ctrl.otherProjectsCount}
                otherUpstreamsCount={ctrl.otherUpstreamsCount}
                latestProjectCall={ctrl.effectiveLatestProjectCall}
                onSubscribeGatewayEvent={onSubscribeGatewayEvent}
                onOpenUpstream={(uname) => onOpenUpstream?.('global', uname)}
                onAddUpstream={ctrl.openAddUpstreamSheet}
              />
            </SectionErrorBoundary>

            {detail.onlineSessions.length > 0 && (
              <section className="space-y-2">
                <div className="text-[0.75rem] font-semibold tabular-nums text-ink-2">
                  {t('projects.detail.boundSessionsTitle', { count: detail.onlineSessions.length })}
                </div>
                <div className="divide-y divide-border overflow-hidden rounded-[10px] border border-border bg-card">
                  {detail.onlineSessions.map((s) => (
                    <div
                      key={s.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[0.75rem]"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <ClientAvatar
                          name={s.agent || s.clientName || 'MCP Client'}
                          clientKind={s.clientKind}
                          isDark={isDark}
                          size="xs"
                        />
                        <span className="font-medium text-foreground">
                          {s.clientName || s.agent || 'MCP Client'}
                        </span>
                        {s.clientVersion && (
                          <span className="text-[0.6875rem] text-ink-3">{s.clientVersion}</span>
                        )}
                        <span className="truncate font-mono text-[0.6875rem] text-ink-3">
                          {s.id}
                        </span>
                      </div>
                      <span className="text-[0.71875rem] tabular-nums text-ink-3">
                        {t('projects.detail.lastActive', { time: formatTime(s.lastActiveTs) })}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </TabsContent>

          {/* Tab 3: Exposed tools (spacious layout + pending one-click guide) */}
          <TabsContent value="tools" className="mt-0 space-y-4 px-6 py-5">
            <ProjectToolsTab
              projectId={projectId}
              projectName={displayProjectName}
              projectPinnedTools={detail.manifest.pinnedTools ?? ctrl.preview?.pinnedTools ?? []}
              pinningToolIds={ctrl.pinningToolIds}
              preview={ctrl.preview}
              previewAgent={ctrl.previewAgent}
              previewAgentOptions={ctrl.previewAgentOptions}
              previewSearch={ctrl.previewSearch}
              groupedPreviewTools={ctrl.groupedPreviewTools}
              collapsedGroups={ctrl.collapsedGroups}
              expandedPreviewTools={ctrl.expandedPreviewTools}
              togglingToolKeys={ctrl.togglingToolKeys}
              totalEnabledTools={ctrl.totalEnabledTools}
              totalEnabledPreviewTokens={ctrl.totalEnabledPreviewTokens}
              exclusiveSummary={ctrl.exclusiveSummary}
              projectUpstreamCount={boundServices.length}
              hasEnabledUpstreams={hasEnabledUpstreams}
              batchTestingUnprobed={ctrl.batchTestingUnprobed}
              reduceMotion={Boolean(reduce)}
              testingToolKey={testingToolKey}
              disabledUpstreams={ctrl.disabledUpstreams}
              onPreviewAgentChange={(nextVal) => void ctrl.handlePreviewAgentChange(nextVal)}
              onPreviewSearchChange={ctrl.setPreviewSearch}
              onToggleGroup={(upstream) =>
                ctrl.setCollapsedGroups((prev) => ({
                  ...prev,
                  [upstream]: !prev[upstream],
                }))
              }
              onToggleExpandTool={(exposedName) =>
                ctrl.setExpandedPreviewTools((prev) => ({
                  ...prev,
                  [exposedName]: !prev[exposedName],
                }))
              }
              onToggleProjectTool={(toolKey, exposedName, checked) =>
                void ctrl.toggleProjectTool(toolKey, exposedName, checked)
              }
              onTogglePinTool={(toolId, originalName, nextPinned) =>
                void ctrl.toggleProjectPinTool(toolId, originalName, nextPinned)
              }
              onPinnedToolsSaved={() => {
                void ctrl.loadDetail();
                onChanged?.();
              }}
              onOpenOverride={ctrl.setOverrideTool}
              onOpenPlayground={ctrl.setPlaygroundTool}
              onBatchTestUnprobed={(names) => void ctrl.handleBatchTestUnprobed(names)}
              onOpenAddUpstream={ctrl.openAddUpstreamSheet}
            />
          </TabsContent>
        </Tabs>
      </div>

      {/* Non-blocking single-tool playground card anchored bottom-right */}
      <ToolPlaygroundCard
        open={ctrl.playgroundTool !== null}
        onOpenChange={(open) => {
          if (!open) ctrl.setPlaygroundTool(null);
        }}
        scope={ctrl.playgroundTool?.definedIn ?? projectId}
        upstreamName={ctrl.playgroundTool?.upstream ?? ''}
        upstreamTitle={playgroundUpstreamTitle}
        upstreamDisabled={playgroundUpstreamDisabled}
        tool={ctrl.playgroundTool}
        isToolAllowed={
          ctrl.playgroundTool ? isProjectToolEnabled(ctrl.playgroundTool, ctrl.disabledTools) : true
        }
        onAfterRun={() => {
          void ctrl.loadDetail();
          onChanged?.();
        }}
      />

      {/* Centered single-tool customization dialog */}
      <ToolOverrideDialog
        open={ctrl.overrideTool !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) ctrl.setOverrideTool(null);
        }}
        scope={ctrl.overrideTool?.definedIn ?? projectId}
        upstreamName={ctrl.overrideTool?.upstream ?? ''}
        tool={ctrl.overrideTool}
        onSaved={() => {
          void ctrl.loadDetail();
          onChanged?.();
        }}
      />

      {/* Unified edit project dialog */}
      <ProjectEditDialog
        open={ctrl.editDialogOpen}
        onOpenChange={ctrl.setEditDialogOpen}
        projectId={detail.id}
        revision={detail.revision}
        initialName={detail.manifest.name}
        initialRoot={detail.manifest.root}
        initialNote={detail.manifest.note}
        initialColor={detail.manifest.color}
        disabledTools={detail.manifest.disabledTools}
        onSaved={(finalId) => {
          if (finalId !== detail.id) {
            onRenamed(finalId);
          } else {
            void ctrl.loadDetail(finalId);
          }
          onChanged?.();
        }}
      />

      {/* Isolated project access config dialog */}
      <ProjectIsolatedAccessDialog
        open={ctrl.snippetOpen}
        onOpenChange={ctrl.setSnippetOpen}
        projectId={detail.id}
        projectName={displayProjectName}
        entryUrl={detail.entryUrl}
        entryTokens={ctrl.registeredTokens}
        hasEnabledUpstreams={hasEnabledUpstreams}
      />

      {/* Delete project confirmation dialog */}
      <ConfirmDialog
        open={ctrl.deleteOpen}
        onOpenChange={ctrl.setDeleteOpen}
        title={t('projects.delete.title', { id: detail.id })}
        description={
          deleteImpact.bound > 0 ? (
            <>
              <span>{t('projects.delete.desc')}</span>
              <span className="mt-1.5 block text-ink-2">
                {deleteImpact.bound === 1
                  ? t('projects.deleteConfirm.preserveServicesOne', { count: deleteImpact.bound })
                  : t('projects.deleteConfirm.preserveServicesOther', {
                      count: deleteImpact.bound,
                    })}
              </span>
              {deleteImpact.willUnbind > 0 && (
                <span className="mt-1 block text-ink-2">
                  {plural(deleteImpact.willUnbind, {
                    one: t('projects.deleteConfirm.willUnbindServicesOne'),
                    other: t('projects.deleteConfirm.willUnbindServicesOther'),
                  })}
                </span>
              )}
            </>
          ) : (
            t('projects.delete.desc')
          )
        }
        confirmText={t('projects.delete.confirm')}
        busyText={t('projects.delete.busy')}
        busy={ctrl.deletingProject}
        onConfirm={async () => {
          if (ctrl.deletingProject) return;
          ctrl.setDeletingProject(true);
          try {
            await deleteProject(detail.id, detail.revision);
            appToast.success(t('projects.delete.deleted', { id: detail.id }));
            ctrl.setDeleteOpen(false);
            onChanged?.();
            onBack();
          } catch (err: unknown) {
            appToast.error(t('projects.delete.failed'), getErrorMessage(err));
          } finally {
            ctrl.setDeletingProject(false);
          }
        }}
      />

      {/* Associate existing non-global MCP services dialog */}
      <ProjectServicesPickerDialog
        open={ctrl.pickerOpen}
        onOpenChange={ctrl.setPickerOpen}
        projectId={detail.id}
        projectName={displayProjectName}
        allUpstreams={ctrl.allUpstreams}
        allProjects={ctrl.allProjects}
        currentlyBoundNames={ctrl.boundServiceNames}
        globalServiceCount={ctrl.allUpstreams.filter((u) => u.projectScope.mode === 'all').length}
        globalRevision={ctrl.globalRevision}
        onSaved={() => {
          void ctrl.loadDetail();
          onChanged?.();
        }}
      />

      <UpstreamSheet
        open={ctrl.sheetOpen}
        onOpenChange={ctrl.setSheetOpen}
        detail={null}
        defaultProjectId={projectId}
        projects={sheetProjects}
        onSaved={(saved: UpstreamSavedContext | undefined) => {
          void ctrl.loadDetail();
          onChanged?.();
          if (saved?.autoProbing) {
            ctrl.scheduleAutoProbeRefresh(projectId);
          }
        }}
      />
    </div>
  );
}
