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
import { readPageCache, writePageCache } from '@/lib/page-cache';
import { resolveProjectTagStyle } from '@/lib/palette';
import {
  formatProjectServiceChipStatus,
  formatProjectToolsTabLabel,
  type ProjectDetailTab,
  type ProjectExclusiveServiceSnapshot,
  type ProjectExclusiveServicesSummary,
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
      appToast.error('加载项目列表失败', msg);
    }
  }, []);

  const upstreamsByProject = useMemo(() => {
    const map = new Map<string, UpstreamSummary[]>();
    for (const u of upstreams) {
      if (u.scope === 'global') continue;
      const list = map.get(u.scope);
      if (list) {
        list.push(u);
      } else {
        map.set(u.scope, [u]);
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

  return (
    <div className="min-w-0">
      {listError && !listLoaded ? (
        <section className="flex flex-col items-center justify-center gap-2.5 rounded-[11px] border border-border bg-card py-12 text-center">
          <p className="text-[0.8125rem] font-medium text-foreground">加载项目列表失败</p>
          <p className="text-[0.75rem] text-ink-3">{listError}</p>
          <Button size="sm" variant="outline" onClick={() => void loadList()}>
            重试
          </Button>
        </section>
      ) : !listLoaded ? (
        <div
          data-testid="projects-list-skeleton"
          role="status"
          aria-busy="true"
          aria-label="正在加载项目列表"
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
          <p className="text-[0.875rem] font-semibold text-foreground">暂无项目</p>
          <p className="max-w-[24rem] text-[0.75rem] leading-relaxed text-ink-3">
            按目录隔离项目专属 MCP
          </p>
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus weight="bold" className="size-3.5" />
            添加项目
          </Button>
        </section>
      ) : (
        <>
          <div className="mb-3 flex items-center justify-between gap-3">
            <span className="text-[0.75rem] tabular-nums text-ink-3">
              共 {projects.length} 个项目
            </span>
            <Button
              type="button"
              size="xs"
              onClick={() => setCreateOpen(true)}
              className="h-7 rounded-[7px] px-2.5 text-[0.71875rem]"
            >
              <Plus weight="bold" className="size-3" />
              添加项目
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
                        {/* 标题行：色点 + 名称 + 可选 ID + 活跃会话指示 */}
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
                              {p.onlineSessions} 活跃会话
                            </Badge>
                          )}
                        </div>

                        {/* 根目录路径与可选备注 */}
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

                      {/* 专属服务状态芯片或柔和空提示 */}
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
                            未配置服务 · 点击进入添加项目专属 MCP
                          </span>
                        )}
                      </div>
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent>
                    <ContextMenuLabel>{p.name}</ContextMenuLabel>
                    <ContextMenuItem onSelect={() => onSelectProject(p.id)}>
                      <Folders className="size-3.5" />
                      打开项目详情
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={() => setEditingSummary(p)}>
                      <PencilSimple className="size-3.5" />
                      编辑项目信息
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={() => setQuickSnippetProject(p)}>
                      <Code className="size-3.5" />
                      独立接入配置
                    </ContextMenuItem>
                    <ContextMenuItem
                      onSelect={() => void copyWithToast(p.entryUrl, `已复制 ${p.id} 独立接入地址`)}
                    >
                      <Copy className="size-3.5" />
                      复制独立接入 URL
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem tone="destructive" onSelect={() => setDeletingSummary(p)}>
                      <Trash className="size-3.5" />
                      删除项目
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              );
            })}
          </div>
        </>
      )}

      {/* 独立接入配置弹窗 */}
      <ProjectIsolatedAccessDialog
        open={Boolean(quickSnippetProject)}
        onOpenChange={(o) => !o && setQuickSnippetProject(null)}
        projectId={quickSnippetProject?.id || ''}
        projectName={quickSnippetProject?.name || ''}
        entryUrl={quickSnippetProject?.entryUrl || ''}
        hasEnabledUpstreams={quickSnippetHasEnabledUpstreams}
      />

      {/* 新建项目弹窗 */}
      <AddProjectDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        existingColors={projects.map((p) => p.color)}
        onCreated={(createdId) => {
          onChanged?.();
          onSelectProject(createdId);
        }}
      />

      {/* 列表右键编辑项目弹窗 */}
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

      {/* 列表右键删除项目二次确认 */}
      <ConfirmDialog
        open={Boolean(deletingSummary)}
        onOpenChange={(o) => {
          if (!o && !deletingListProject) setDeletingSummary(null);
        }}
        title={`确认删除项目 ${deletingSummary?.id || ''}`}
        description="删除后将关闭关联实例，旧配置自动备份。"
        confirmText="确认删除"
        busyText="删除中…"
        busy={deletingListProject}
        onConfirm={async () => {
          if (!deletingSummary || deletingListProject) return;
          const target = deletingSummary;
          setDeletingListProject(true);
          try {
            await deleteProject(target.id, target.revision);
            appToast.success(`已删除项目 ${target.id}`);
            setDeletingSummary(null);
            await loadList();
            onChanged?.();
          } catch (err: unknown) {
            appToast.error('删除项目失败', getErrorMessage(err));
          } finally {
            setDeletingListProject(false);
          }
        }}
      />
    </div>
  );
}
