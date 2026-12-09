import { Code, Copy, Folders, PencilSimple, Plus, Trash } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/motion/context-menu';
import { ProjectDetailSection } from '@/components/project-detail-section';
import { AddProjectDialog, ProjectEditDialog } from '@/components/project-form-dialogs';
import { ProjectIsolatedAccessDialog } from '@/components/project-isolated-access-dialog';
import { Badge } from '@/components/ui/badge';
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
import { resolveProjectTagStyle } from '@/lib/palette';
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
import { getHealthDotClass, resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';

export {
  formatProjectServiceChipStatus,
  formatProjectToolsTabLabel,
  type ProjectDetailTab,
  type ProjectExclusiveServiceSnapshot,
  type ProjectExclusiveServicesSummary,
  summarizeProjectExclusiveServices,
};

export interface ProjectsPageProps {
  selectedProjectId: string | null;
  onSelectProject: (id: string | null) => void;
  refreshTrigger: number;
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void;
  onOpenUpstream?: (scope: string, name: string) => void;
  onChanged?: () => void;
}

export function ProjectsPage({
  selectedProjectId,
  onSelectProject,
  refreshTrigger,
  onSubscribeGatewayEvent,
  onOpenUpstream,
  onChanged,
}: ProjectsPageProps) {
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
  const [createOpen, setCreateOpen] = useState(false);
  const [quickSnippetProject, setQuickSnippetProject] = useState<ProjectSummary | null>(null);
  const [editingSummary, setEditingSummary] = useState<ProjectSummary | null>(null);
  const [deletingSummary, setDeletingSummary] = useState<ProjectSummary | null>(null);
  const [deletingListProject, setDeletingListProject] = useState(false);
  const listMountedRef = useRef(true);
  const listSeqRef = useRef(0);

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

  useEffect(() => {
    void refreshTrigger;
    if (!selectedProjectId) {
      void loadList();
    }
  }, [selectedProjectId, refreshTrigger, loadList]);

  if (selectedProjectId) {
    return (
      <ProjectDetailSection
        projectId={selectedProjectId}
        onBack={() => onSelectProject(null)}
        onRenamed={(nextId) => onSelectProject(nextId)}
        refreshTrigger={refreshTrigger}
        onSubscribeGatewayEvent={onSubscribeGatewayEvent}
        onOpenUpstream={onOpenUpstream}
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

  return (
    <div className="min-w-0">
      {listError && !listLoaded ? (
        <section className="flex flex-col items-center justify-center gap-2.5 rounded-[11px] border border-border bg-card py-12 text-center">
          <p className="text-[0.8125rem] font-medium text-foreground">
            {t('projects.list.loadFailed')}
          </p>
          <p className="text-[0.75rem] text-ink-3">{listError}</p>
          <Button size="sm" variant="outline" onClick={() => void loadList()}>
            {t('common.retry')}
          </Button>
        </section>
      ) : !listLoaded ? (
        <div
          data-testid="projects-list-skeleton"
          role="status"
          aria-busy="true"
          aria-label={t('projects.list.loadingAria')}
          className="grid grid-cols-1 gap-3 lg:grid-cols-2"
        >
          {[0, 1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="flex h-[138px] flex-col justify-between rounded-[11px] border border-border bg-card p-4"
            >
              <div className="space-y-2.5">
                <div className="flex items-center gap-2">
                  <div className="size-2.5 animate-pulse rounded-full bg-secondary" />
                  <div className="h-4 w-32 animate-pulse rounded-[5px] bg-secondary" />
                  <div className="h-3.5 w-16 animate-pulse rounded-[5px] bg-secondary/80" />
                </div>
                <div className="h-3.5 w-3/4 animate-pulse rounded-[5px] bg-secondary/75" />
              </div>
              <div className="flex items-center justify-between pt-2">
                <div className="h-5 w-24 animate-pulse rounded-[5px] bg-secondary/80" />
                <div className="h-4 w-16 animate-pulse rounded-[5px] bg-secondary/70" />
              </div>
            </div>
          ))}
        </div>
      ) : projects.length === 0 ? (
        <section className="flex flex-col items-center justify-center gap-3 rounded-[11px] border border-border bg-card-subtle/40 px-6 py-14 text-center">
          <p className="text-[0.875rem] font-semibold text-foreground">
            {t('projects.list.emptyTitle')}
          </p>
          <p className="max-w-[24rem] text-[0.75rem] leading-relaxed text-ink-3">
            {t('projects.list.emptyDesc')}
          </p>
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus weight="bold" className="size-3.5" />
            {t('projects.list.add')}
          </Button>
        </section>
      ) : (
        <>
          <div className="mb-3 flex items-center justify-between gap-3">
            <span className="text-[0.75rem] tabular-nums text-ink-3">
              {plural(projects.length, {
                one: t('projects.list.countOne'),
                other: t('projects.list.countOther'),
              })}
            </span>
            <Button
              type="button"
              size="xs"
              onClick={() => setCreateOpen(true)}
              className="h-7 rounded-[7px] px-2.5 text-[0.71875rem]"
            >
              <Plus weight="bold" className="size-3" />
              {t('projects.list.add')}
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {projects.map((p) => {
              const tagStyle = resolveProjectTagStyle(p.color, isDark);
              const trimmedNote = p.note?.trim() || '';
              const exclusiveUpstreams = upstreamsByProject.get(p.id) || [];

              return (
                <ContextMenu key={p.id}>
                  <ContextMenuTrigger>
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => onSelectProject(p.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectProject(p.id);
                        }
                      }}
                      className="flex h-full min-w-0 flex-col justify-between gap-3 rounded-[11px] border border-border bg-card p-4 text-left transition-colors hover:border-border-strong hover:bg-card-subtle/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
                    >
                      <div className="min-w-0 space-y-1.5">
                        {/* Title row: color dot + name + optional ID + active session indicator */}
                        <div className="flex min-w-0 items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className="size-2.5 shrink-0 rounded-full"
                              style={{ backgroundColor: tagStyle.hex }}
                            />
                            <span className="truncate text-[0.875rem] font-semibold text-foreground">
                              {p.name}
                            </span>
                            {p.name.trim().toLowerCase() !== p.id.trim().toLowerCase() && (
                              <span
                                className="shrink-0 rounded-[5px] border px-1.5 py-[1px] font-mono text-[0.65625rem] font-medium"
                                style={{
                                  backgroundColor: tagStyle.backgroundColor,
                                  borderColor: tagStyle.borderColor,
                                  color: tagStyle.color,
                                }}
                              >
                                {p.id}
                              </span>
                            )}
                          </div>
                          {p.onlineSessions > 0 && (
                            <Badge variant="success" dot className="shrink-0 tabular-nums">
                              {plural(p.onlineSessions, {
                                one: t('projects.list.activeSessionsOne'),
                                other: t('projects.list.activeSessionsOther'),
                              })}
                            </Badge>
                          )}
                        </div>

                        {/* Root directory path and optional note */}
                        <div
                          title={p.root}
                          className="truncate font-mono text-[0.71875rem] text-ink-2"
                        >
                          {p.root}
                        </div>
                        {trimmedNote && (
                          <div
                            title={trimmedNote}
                            className="truncate text-[0.71875rem] text-ink-3"
                          >
                            {trimmedNote}
                          </div>
                        )}
                      </div>

                      {/* Dedicated service status chips or subtle empty hint */}
                      <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2.5">
                        {exclusiveUpstreams.length > 0 ? (
                          exclusiveUpstreams.map((u) => {
                            const uHealth = resolveUpstreamHealth(u);
                            const statusLabel = formatProjectServiceChipStatus(u);
                            return (
                              <span
                                key={u.name}
                                className={cn(
                                  'inline-flex items-center gap-1.5 rounded-[6px] border border-border bg-card-subtle px-2 py-[2px] text-[0.6875rem] font-medium tabular-nums text-ink-2',
                                  !u.enabled && 'opacity-60',
                                )}
                              >
                                <span
                                  aria-hidden="true"
                                  className={cn(
                                    'size-[5.5px] shrink-0 rounded-full',
                                    getHealthDotClass(uHealth),
                                  )}
                                />
                                <span className="max-w-[9rem] truncate font-mono text-foreground/85">
                                  {u.title || u.name}
                                </span>
                                <span className="text-ink-3">·</span>
                                <span
                                  className={cn(
                                    uHealth === 'offline' && 'text-[#ea580c] dark:text-orange-400',
                                  )}
                                >
                                  {statusLabel}
                                </span>
                              </span>
                            );
                          })
                        ) : (
                          <span className="text-[0.71875rem] text-ink-3">
                            {t('projects.list.noServicesHint')}
                          </span>
                        )}
                      </div>
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent>
                    <ContextMenuLabel>{p.name}</ContextMenuLabel>
                    <ContextMenuItem onSelect={() => onSelectProject(p.id)}>
                      <Folders className="size-3.5" />
                      {t('projects.list.menuOpenDetail')}
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={() => setEditingSummary(p)}>
                      <PencilSimple className="size-3.5" />
                      {t('projects.list.menuEdit')}
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={() => setQuickSnippetProject(p)}>
                      <Code className="size-3.5" />
                      {t('projects.list.menuIsolatedAccess')}
                    </ContextMenuItem>
                    <ContextMenuItem
                      onSelect={() =>
                        void copyWithToast(
                          p.entryUrl,
                          t('projects.list.copiedIsolatedUrl', { id: p.id }),
                        )
                      }
                    >
                      <Copy className="size-3.5" />
                      {t('projects.list.menuCopyIsolatedUrl')}
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem tone="destructive" onSelect={() => setDeletingSummary(p)}>
                      <Trash className="size-3.5" />
                      {t('projects.list.menuDelete')}
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              );
            })}
          </div>
        </>
      )}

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

      {/* List context-menu edit project dialog */}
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

      {/* List context-menu delete project confirmation */}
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
