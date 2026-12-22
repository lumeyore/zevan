import { ListBullets, MagnifyingGlass, Plus, SquaresFour, X } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { SegmentedIconSwitch } from '@/components/motion/tab-motion';
import {
  ProjectDetailSection,
  type ProjectExternalSkillPreview,
} from '@/components/project-detail-section';
import { AddProjectDialog, ProjectEditDialog } from '@/components/project-form-dialogs';
import { ProjectIsolatedAccessDialog } from '@/components/project-isolated-access-dialog';
import { resolveProjectCardSkillCountState, useProjectSkillsCounts } from '@/components/projects';
import { Button } from '@/components/ui/button';
import {
  deleteProject,
  type GatewayEvent,
  listProjects,
  listUpstreams,
  type ProjectSummary,
  type UpstreamSummary,
} from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { readPageCache, writePageCache } from '@/lib/page-cache';
import {
  formatProjectServiceChipStatus,
  formatProjectToolsTabLabel,
  type ProjectDetailTab,
  type ProjectExclusiveServiceSnapshot,
  type ProjectExclusiveServicesSummary,
  summarizeProjectDeleteImpact,
  summarizeProjectExclusiveServices,
} from '@/lib/project-helpers';
import { useTheme } from '@/lib/theme';
import { appToast, copyWithToast } from '@/lib/toast';
import { useClientActivity } from '@/lib/use-client-activity';
import { cn } from '@/lib/utils';
import { ProjectBrowseCard } from '@/pages/projects/project-browse-card';
import {
  filterProjectsByQuery,
  loadProjectsViewModePref,
  type ProjectsViewMode,
  saveProjectsViewModePref,
} from '@/pages/projects/project-browse-helpers';
import { ProjectBrowseRow } from '@/pages/projects/project-browse-row';
import { SkillAddModal } from '@/pages/skills/library/SkillAddModal';

export {
  formatProjectServiceChipStatus,
  formatProjectToolsTabLabel,
  type ProjectDetailTab,
  type ProjectExclusiveServiceSnapshot,
  type ProjectExclusiveServicesSummary,
  type ProjectExternalSkillPreview,
  summarizeProjectExclusiveServices,
};

export interface ProjectsPageProps {
  streamReady?: boolean;
  selectedProjectId: string | null;
  initialDetailTab?: ProjectDetailTab;
  onSelectProject: (id: string | null) => void;
  onSelectProjectWithTab?: (id: string, tab: ProjectDetailTab) => void;
  resetSignal?: number;
  refreshTrigger: number;
  projectSkillVersion?: number;
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void;
  onOpenUpstream?: (scope: string, name: string) => void;
  onOpenLibrarySkill?: (skillId: string) => void;
  onOpenExternalSkillPreview?: (preview: ProjectExternalSkillPreview) => void;
  onOpenSkillsSettings?: () => void;
  onChanged?: () => void;
}

/** Projects browse page (3-col airy cards & L2 strips) and full-bleed project detail handoff */
export function ProjectsPage({
  streamReady = true,
  selectedProjectId,
  initialDetailTab,
  onSelectProject,
  onSelectProjectWithTab,
  resetSignal = 0,
  refreshTrigger,
  projectSkillVersion = refreshTrigger,
  onSubscribeGatewayEvent,
  onOpenUpstream,
  onOpenLibrarySkill,
  onOpenExternalSkillPreview,
  onOpenSkillsSettings,
  onChanged,
}: ProjectsPageProps) {
  const activity = useClientActivity(
    onSubscribeGatewayEvent,
    streamReady,
    selectedProjectId ?? 'list',
  );
  const { t, plural } = useI18n();
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';
  const cachedList = readPageCache<{
    projects: ProjectSummary[];
    upstreams: UpstreamSummary[];
  }>('projects:list');
  const [projects, setProjects] = useState<ProjectSummary[]>(() => cachedList?.projects ?? []);
  const [upstreams, setUpstreams] = useState<UpstreamSummary[]>(() => cachedList?.upstreams ?? []);
  const [listLoaded, setListLoaded] = useState(() => cachedList !== undefined);
  const [listError, setListError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [viewMode, setViewMode] = useState<ProjectsViewMode>(() => loadProjectsViewModePref());
  const [openMenuProjectId, setOpenMenuProjectId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [quickSnippetProject, setQuickSnippetProject] = useState<ProjectSummary | null>(null);
  const [editingSummary, setEditingSummary] = useState<ProjectSummary | null>(null);
  const [deletingSummary, setDeletingSummary] = useState<ProjectSummary | null>(null);
  const [deletingListProject, setDeletingListProject] = useState(false);
  const [pendingDetailTab, setPendingDetailTab] = useState<{
    projectId: string;
    tab: ProjectDetailTab;
  } | null>(null);
  const listMountedRef = useRef(true);
  const listSeqRef = useRef(0);
  const lastResetSignalRef = useRef(resetSignal);

  const { counts: projectSkillsCounts, setProjectSkillCount } = useProjectSkillsCounts({
    projects,
    refreshTrigger: projectSkillVersion,
    enabled: !selectedProjectId && listLoaded && projects.length > 0,
  });

  useEffect(() => {
    if (selectedProjectId === null) {
      setPendingDetailTab(null);
    }
  }, [selectedProjectId]);

  useEffect(() => {
    if (resetSignal === lastResetSignalRef.current) return;
    lastResetSignalRef.current = resetSignal;
    setCreateOpen(false);
    setQuickSnippetProject(null);
    setEditingSummary(null);
    setDeletingSummary(null);
    setOpenMenuProjectId(null);
    setPendingDetailTab(null);
    if (selectedProjectId !== null) {
      onSelectProject(null);
    }
  }, [onSelectProject, resetSignal, selectedProjectId]);

  const handleViewModeChange = useCallback((next: ProjectsViewMode) => {
    setViewMode(next);
    setOpenMenuProjectId(null);
    saveProjectsViewModePref(next);
  }, []);

  const handleOpenProjectDefault = useCallback(
    (id: string) => {
      setOpenMenuProjectId(null);
      setPendingDetailTab(null);
      onSelectProject(id);
    },
    [onSelectProject],
  );

  const handleOpenProjectSkills = useCallback(
    (id: string) => {
      setOpenMenuProjectId(null);
      if (onSelectProjectWithTab) {
        onSelectProjectWithTab(id, 'skills');
        return;
      }
      setPendingDetailTab({ projectId: id, tab: 'skills' });
      onSelectProject(id);
    },
    [onSelectProject, onSelectProjectWithTab],
  );

  useEffect(() => {
    listMountedRef.current = true;
    return () => {
      listMountedRef.current = false;
    };
  }, []);

  const loadList = useCallback(async () => {
    const seq = ++listSeqRef.current;
    try {
      const [projRes, upRes] = await Promise.all([
        listProjects(),
        listUpstreams().catch(() => null),
      ]);
      if (!listMountedRef.current || seq !== listSeqRef.current) return;
      const nextProjects = projRes.items || [];
      const nextUpstreams = upRes
        ? upRes.items || []
        : (readPageCache<{ upstreams: UpstreamSummary[] }>('projects:list')?.upstreams ?? []);
      writePageCache('projects:list', { projects: nextProjects, upstreams: nextUpstreams });
      setProjects(nextProjects);
      setUpstreams(nextUpstreams);
      setListError(null);
      setListLoaded(true);
    } catch (err: unknown) {
      if (!listMountedRef.current || seq !== listSeqRef.current) return;
      const msg = getErrorMessage(err);
      setListError(msg);
      appToast.error(translate('projects.list.loadFailed'), msg);
    }
  }, []);

  const upstreamsByProject = useMemo(() => {
    const map = new Map<string, UpstreamSummary[]>();
    for (const u of upstreams) {
      if (u.projectScope) {
        if (u.projectScope.mode !== 'selected') continue;
        for (const pid of u.projectScope.projects) {
          const list = map.get(pid);
          if (list) list.push(u);
          else map.set(pid, [u]);
        }
      } else if (u.scope !== 'global') {
        const list = map.get(u.scope);
        if (list) list.push(u);
        else map.set(u.scope, [u]);
      }
    }
    return map;
  }, [upstreams]);

  const filteredProjects = useMemo(
    () => filterProjectsByQuery(projects, searchQuery),
    [projects, searchQuery],
  );

  useEffect(() => {
    void refreshTrigger;
    if (!selectedProjectId) {
      void loadList();
    }
  }, [selectedProjectId, refreshTrigger, loadList]);

  if (selectedProjectId) {
    const resolvedInitialTab =
      initialDetailTab ??
      (pendingDetailTab?.projectId === selectedProjectId ? pendingDetailTab.tab : undefined);
    return (
      <ProjectDetailSection
        activity={activity}
        projectId={selectedProjectId}
        initialTab={resolvedInitialTab}
        onBack={() => {
          setPendingDetailTab(null);
          onSelectProject(null);
        }}
        onRenamed={(nextId) => {
          setPendingDetailTab(null);
          onSelectProject(nextId);
        }}
        refreshTrigger={refreshTrigger}
        onSubscribeGatewayEvent={onSubscribeGatewayEvent}
        onOpenUpstream={onOpenUpstream}
        onOpenLibrarySkill={onOpenLibrarySkill}
        onOpenExternalSkillPreview={onOpenExternalSkillPreview}
        onOpenSkillsSettings={onOpenSkillsSettings}
        renderAddSkillModal={(modalProps) => <SkillAddModal {...modalProps} />}
        onSkillsCountChange={setProjectSkillCount}
        onChanged={onChanged}
      />
    );
  }

  const quickSnippetHasEnabledUpstreams = quickSnippetProject
    ? (upstreamsByProject.get(quickSnippetProject.id) || []).some((u) => u.enabled)
    : true;
  const deletingImpact = deletingSummary
    ? summarizeProjectDeleteImpact(
        upstreamsByProject.get(deletingSummary.id) || [],
        deletingSummary.id,
      )
    : { bound: 0, willUnbind: 0 };

  const handleCopyIsolatedUrl = (p: ProjectSummary) => {
    void copyWithToast(p.entryUrl, t('projects.list.copiedIsolatedUrl', { id: p.id }));
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--zv-canvas)]">
      {/* Scroll canvas hosting browse toolbar and project cards/rows */}
      <div
        data-projects-scroll="true"
        className="zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)] p-0"
      >
        {listLoaded && projects.length > 0 && (
          <div
            data-projects-toolbar-wrap="true"
            className="bg-[var(--zv-canvas)] px-5 pt-2.5 pb-1.5"
          >
            <div
              data-projects-toolbar="true"
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <div className="relative w-[224px] min-w-[180px] xl:w-[250px]">
                  <MagnifyingGlass
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3"
                  />
                  <input
                    type="text"
                    value={searchQuery}
                    data-projects-search="true"
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t('upstreams.projectScope.searchPlaceholder')}
                    aria-label={t('upstreams.projectScope.searchPlaceholder')}
                    className="zv-search-input h-7.5"
                  />
                  {searchQuery ? (
                    <button
                      type="button"
                      aria-label={t('settings.font.clearSearchAria')}
                      onClick={() => setSearchQuery('')}
                      className="zv-ghost-icon-btn absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent text-ink-3 hover:bg-surface-hover hover:text-foreground"
                    >
                      <X className="size-3" />
                    </button>
                  ) : null}
                </div>

                <span className="text-xs tabular-nums text-ink-3 select-none">
                  {plural(projects.length, {
                    one: t('projects.list.countOne'),
                    other: t('projects.list.countOther'),
                  })}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <SegmentedIconSwitch
                  value={viewMode}
                  onChange={handleViewModeChange}
                  ariaLabel={`${t('skills.library.viewGrid')} / ${t('skills.library.viewList')}`}
                  groupAttrs={{ 'data-projects-view-toggle': 'true' }}
                  options={[
                    {
                      value: 'card',
                      label: t('skills.library.viewGrid'),
                      icon: <SquaresFour className="size-3.5" aria-hidden="true" />,
                      buttonAttrs: { 'data-projects-view-mode': 'card' },
                    },
                    {
                      value: 'list',
                      label: t('skills.library.viewList'),
                      icon: <ListBullets className="size-3.5" aria-hidden="true" />,
                      buttonAttrs: { 'data-projects-view-mode': 'list' },
                    },
                  ]}
                />

                <Button
                  type="button"
                  size="default"
                  onClick={() => setCreateOpen(true)}
                  className="h-8 rounded-lg px-3 text-[13px] font-medium"
                >
                  <Plus weight="bold" className="size-3.5" />
                  <span>{t('projects.list.add')}</span>
                </Button>
              </div>
            </div>
          </div>
        )}

        <div className={cn('px-5 pb-6', listLoaded && projects.length > 0 ? 'pt-2' : 'pt-3.5')}>
          {listError && !listLoaded ? (
            <section className="zv-panel flex flex-col items-center justify-center gap-2.5 rounded-[10px] py-12 text-center">
              <p className="text-[0.8125rem] font-medium text-foreground">
                {t('projects.list.loadFailed')}
              </p>
              <p className="text-[0.75rem] text-ink-3">{listError}</p>
              <Button size="sm" variant="outline" onClick={() => void loadList()}>
                {t('common.retry')}
              </Button>
            </section>
          ) : !listLoaded ? (
            viewMode === 'list' ? (
              <div
                data-testid="projects-list-skeleton"
                role="status"
                aria-busy="true"
                aria-label={t('projects.list.loadingAria')}
                className="flex flex-col gap-1.5"
              >
                {[0, 1, 2, 3].map((idx) => (
                  <div key={idx} className="zv-panel h-[42px] animate-pulse rounded-[8px]" />
                ))}
              </div>
            ) : (
              <div className="@container">
                <div
                  data-testid="projects-list-skeleton"
                  role="status"
                  aria-busy="true"
                  aria-label={t('projects.list.loadingAria')}
                  className="grid grid-cols-1 gap-4 @[560px]:grid-cols-2 @[840px]:grid-cols-3"
                >
                  {[0, 1, 2, 3, 4, 5].map((idx) => (
                    <div
                      key={idx}
                      className="zv-panel flex h-[120px] flex-col justify-between overflow-hidden rounded-[11px] px-3 py-2.5"
                    >
                      <div className="space-y-2">
                        <div className="flex items-center gap-2">
                          <div className="size-2 animate-pulse rounded-full bg-secondary" />
                          <div className="h-3.5 w-28 animate-pulse rounded-[5px] bg-secondary" />
                        </div>
                        <div className="h-3 w-3/4 animate-pulse rounded-[5px] bg-secondary/75" />
                      </div>
                      <div className="flex items-center justify-between border-t border-border/50 pt-1.5">
                        <div className="h-4.5 w-20 animate-pulse rounded-[5px] bg-secondary/80" />
                        <div className="h-4 w-14 animate-pulse rounded-[5px] bg-secondary/70" />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )
          ) : projects.length === 0 ? (
            <section className="zv-panel flex flex-col items-center justify-center gap-3 rounded-[10px] px-6 py-14 text-center">
              <p className="text-[0.875rem] font-semibold text-foreground">
                {t('projects.list.emptyTitle')}
              </p>
              <p className="max-w-[24rem] text-[0.75rem] leading-relaxed text-ink-3">
                {t('projects.list.emptyDesc')}
              </p>
              <Button size="sm" onClick={() => setCreateOpen(true)}>
                <Plus weight="bold" className="size-3.5" />
                <span>{t('projects.list.add')}</span>
              </Button>
            </section>
          ) : filteredProjects.length === 0 ? (
            <section
              data-projects-search-empty="true"
              className="zv-panel flex flex-col items-center justify-center gap-2.5 rounded-[10px] px-6 py-12 text-center"
            >
              <p className="text-[0.8125rem] font-medium text-ink-2">
                {t('upstreams.projectScope.noMatchingProjects')}
              </p>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => setSearchQuery('')}
                className="rounded-[7px] px-2.5"
              >
                {t('projects.tools.clearSearch')}
              </Button>
            </section>
          ) : viewMode === 'card' ? (
            <div key="card" className="zv-tab-enter @container">
              <div
                data-projects-card-grid="true"
                className="grid grid-cols-1 gap-4 @[560px]:grid-cols-2 @[840px]:grid-cols-3"
              >
                {filteredProjects.map((p) => {
                  const connected =
                    activity.snapshot?.clients.filter((c) =>
                      c.scopes.some((scope) => scope.projectId === p.id),
                    ).length ?? 0;
                  return (
                    <ProjectBrowseCard
                      key={p.id}
                      project={p}
                      exclusiveUpstreams={upstreamsByProject.get(p.id) || []}
                      connectedCount={connected}
                      activityPending={activity.pending}
                      skillsCountState={resolveProjectCardSkillCountState(p, projectSkillsCounts)}
                      isDark={isDark}
                      menuOpen={openMenuProjectId === p.id}
                      onMenuOpenChange={(next) => setOpenMenuProjectId(next ? p.id : null)}
                      onOpenDetail={handleOpenProjectDefault}
                      onOpenSkills={handleOpenProjectSkills}
                      onEdit={setEditingSummary}
                      onIsolatedAccess={setQuickSnippetProject}
                      onCopyIsolatedUrl={handleCopyIsolatedUrl}
                      onDelete={setDeletingSummary}
                    />
                  );
                })}
              </div>
            </div>
          ) : (
            <div
              key="list"
              data-projects-l2-list="true"
              className="zv-tab-enter flex flex-col gap-2"
            >
              {filteredProjects.map((p) => {
                const connected =
                  activity.snapshot?.clients.filter((c) =>
                    c.scopes.some((scope) => scope.projectId === p.id),
                  ).length ?? 0;
                return (
                  <ProjectBrowseRow
                    key={p.id}
                    project={p}
                    exclusiveUpstreams={upstreamsByProject.get(p.id) || []}
                    connectedCount={connected}
                    activityPending={activity.pending}
                    skillsCountState={resolveProjectCardSkillCountState(p, projectSkillsCounts)}
                    isDark={isDark}
                    menuOpen={openMenuProjectId === p.id}
                    onMenuOpenChange={(next) => setOpenMenuProjectId(next ? p.id : null)}
                    onOpenDetail={handleOpenProjectDefault}
                    onOpenSkills={handleOpenProjectSkills}
                    onEdit={setEditingSummary}
                    onIsolatedAccess={setQuickSnippetProject}
                    onCopyIsolatedUrl={handleCopyIsolatedUrl}
                    onDelete={setDeletingSummary}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Isolated project access config dialog */}
      <ProjectIsolatedAccessDialog
        open={Boolean(quickSnippetProject)}
        onOpenChange={(o) => !o && setQuickSnippetProject(null)}
        projectId={quickSnippetProject?.id || ''}
        projectName={quickSnippetProject?.name || ''}
        entryUrl={quickSnippetProject?.entryUrl || ''}
        hasEnabledUpstreams={quickSnippetHasEnabledUpstreams}
      />

      {/* Create project dialog */}
      <AddProjectDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        existingColors={projects.map((p) => p.color)}
        onCreated={(createdId) => {
          onChanged?.();
          onSelectProject(createdId);
        }}
      />

      {/* Edit project dialog */}
      <ProjectEditDialog
        open={Boolean(editingSummary)}
        onOpenChange={(o) => !o && setEditingSummary(null)}
        projectId={editingSummary?.id || ''}
        revision={editingSummary?.revision || ''}
        initialName={editingSummary ? (editingSummary.rawName ?? editingSummary.name) : ''}
        initialRoot={editingSummary?.root || ''}
        initialNote={editingSummary?.note}
        initialColor={editingSummary?.color}
        onSaved={() => {
          void loadList();
          onChanged?.();
        }}
      />

      {/* Delete project confirmation */}
      <ConfirmDialog
        open={Boolean(deletingSummary)}
        onOpenChange={(o) => {
          if (!o && !deletingListProject) setDeletingSummary(null);
        }}
        title={t('projects.delete.title', { id: deletingSummary?.id || '' })}
        description={
          deletingImpact.bound > 0 ? (
            <>
              <span>{t('projects.delete.desc')}</span>
              <span className="mt-1.5 block text-ink-2">
                {deletingImpact.bound === 1
                  ? t('projects.deleteConfirm.preserveServicesOne', {
                      count: deletingImpact.bound,
                    })
                  : t('projects.deleteConfirm.preserveServicesOther', {
                      count: deletingImpact.bound,
                    })}
              </span>
              {deletingImpact.willUnbind > 0 && (
                <span className="mt-1 block text-ink-2">
                  {plural(deletingImpact.willUnbind, {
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
        busy={deletingListProject}
        onConfirm={async () => {
          if (!deletingSummary || deletingListProject) return;
          const target = deletingSummary;
          setDeletingListProject(true);
          try {
            await deleteProject(target.id, target.revision);
            appToast.success(t('projects.delete.deleted', { id: target.id }));
            setDeletingSummary(null);
            await loadList();
            onChanged?.();
          } catch (err: unknown) {
            appToast.error(t('projects.delete.failed'), getErrorMessage(err));
          } finally {
            setDeletingListProject(false);
          }
        }}
      />
    </div>
  );
}
