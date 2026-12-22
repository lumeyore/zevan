import { Code, Copy, FolderSimple, PencilSimple, Trash } from '@phosphor-icons/react';
import type { CSSProperties, ReactNode } from 'react';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/motion/context-menu';
import { ProjectCardSkillsEntry, type ProjectSkillCountState } from '@/components/projects';
import type { ProjectSummary, UpstreamSummary } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { resolveProjectTagStyle } from '@/lib/palette';
import { formatProjectServiceChipStatus } from '@/lib/project-helpers';
import { getHealthDotClass, resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';
import { ProjectActionMenu } from '@/pages/projects/project-action-menu';
import { buildBoundServicesTooltip } from '@/pages/projects/project-browse-helpers';

const MAX_VISIBLE_SERVICE_PILLS = 2;

export interface ProjectBrowseItemProps {
  project: ProjectSummary;
  exclusiveUpstreams: readonly UpstreamSummary[];
  connectedCount: number;
  activityPending: boolean;
  skillsCountState: ProjectSkillCountState;
  isDark: boolean;
  menuOpen: boolean;
  onMenuOpenChange: (next: boolean) => void;
  onOpenDetail: (id: string) => void;
  onOpenSkills: (id: string) => void;
  onEdit: (project: ProjectSummary) => void;
  onIsolatedAccess: (project: ProjectSummary) => void;
  onCopyIsolatedUrl: (project: ProjectSummary) => void;
  onDelete: (project: ProjectSummary) => void;
}

/** Shared right-click context menu for Project browse cards and rows */
export function ProjectBrowseContextMenuContent({
  project,
  onOpenDetail,
  onEdit,
  onIsolatedAccess,
  onCopyIsolatedUrl,
  onDelete,
}: Pick<
  ProjectBrowseItemProps,
  'project' | 'onOpenDetail' | 'onEdit' | 'onIsolatedAccess' | 'onCopyIsolatedUrl' | 'onDelete'
>) {
  const { t } = useI18n();
  return (
    <ContextMenuContent>
      <ContextMenuLabel>{project.name}</ContextMenuLabel>
      <ContextMenuItem onSelect={() => onOpenDetail(project.id)}>
        <FolderSimple className="size-3.5" />
        {t('projects.list.menuOpenDetail')}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => onEdit(project)}>
        <PencilSimple className="size-3.5" />
        {t('projects.list.menuEdit')}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => onIsolatedAccess(project)}>
        <Code className="size-3.5" />
        {t('projects.list.menuIsolatedAccess')}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => onCopyIsolatedUrl(project)}>
        <Copy className="size-3.5" />
        {t('projects.list.menuCopyIsolatedUrl')}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem tone="destructive" onSelect={() => onDelete(project)}>
        <Trash className="size-3.5" />
        {t('projects.list.menuDelete')}
      </ContextMenuItem>
    </ContextMenuContent>
  );
}

/** Shared ContextMenu + keyboard activation wrapper for project card and row items. */
export function ProjectBrowseItemShell({
  props,
  dataAttr,
  cardTone,
  style,
  className,
  children,
}: {
  props: ProjectBrowseItemProps;
  dataAttr: 'card' | 'row';
  cardTone?: string;
  style?: CSSProperties;
  className: string;
  children: ReactNode;
}) {
  const { project, onOpenDetail, onEdit, onIsolatedAccess, onCopyIsolatedUrl, onDelete } = props;
  return (
    <ContextMenu>
      <ContextMenuTrigger>
        <div
          role="button"
          tabIndex={0}
          data-project-card={dataAttr === 'card' ? project.id : undefined}
          data-card-tone={cardTone}
          data-project-row={dataAttr === 'row' ? project.id : undefined}
          style={style}
          onClick={() => onOpenDetail(project.id)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onOpenDetail(project.id);
            }
          }}
          className={className}
        >
          {children}
        </div>
      </ContextMenuTrigger>
      <ProjectBrowseContextMenuContent
        project={project}
        onOpenDetail={onOpenDetail}
        onEdit={onEdit}
        onIsolatedAccess={onIsolatedAccess}
        onCopyIsolatedUrl={onCopyIsolatedUrl}
        onDelete={onDelete}
      />
    </ContextMenu>
  );
}

/** Shared live routing indicator + action menu controls for project browse items. */
export function ProjectBrowseConnectedBadge({
  projectId,
  activityPending,
  connectedCount,
  textClass = 'text-[11.5px]',
}: {
  projectId: string;
  activityPending: boolean;
  connectedCount: number;
  textClass?: string;
}) {
  const { t } = useI18n();
  if (activityPending) {
    return <span className={cn(textClass, 'text-ink-3')}>{t('activity.pending')}</span>;
  }
  if (connectedCount <= 0) return null;
  return (
    <span
      data-project-connected={projectId}
      title={t('overview.topology.connectedCount', { count: connectedCount })}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-[5px] bg-status-soft px-1.5 py-[1px] font-medium tabular-nums text-status-ink',
        textClass,
      )}
    >
      <span aria-hidden="true" className="zv-dot-live" />
      <span>{connectedCount}</span>
    </span>
  );
}

/** Shared ProjectActionMenu wiring for project browse cards and rows. */
export function ProjectBrowseActionMenu({ props }: { props: ProjectBrowseItemProps }) {
  const {
    project,
    menuOpen,
    onMenuOpenChange,
    onOpenDetail,
    onEdit,
    onIsolatedAccess,
    onCopyIsolatedUrl,
    onDelete,
  } = props;
  return (
    <ProjectActionMenu
      project={project}
      open={menuOpen}
      onOpenChange={onMenuOpenChange}
      onOpenDetail={() => onOpenDetail(project.id)}
      onEdit={() => onEdit(project)}
      onIsolatedAccess={() => onIsolatedAccess(project)}
      onCopyIsolatedUrl={() => onCopyIsolatedUrl(project)}
      onDelete={() => onDelete(project)}
    />
  );
}

/** Compact Scheme P1 project card with inset route-color accent bar, header path, and embedded white footer slot */
export function ProjectBrowseCard(props: ProjectBrowseItemProps) {
  const {
    project,
    exclusiveUpstreams,
    connectedCount,
    activityPending,
    skillsCountState,
    isDark,
    onOpenSkills,
  } = props;
  const { t } = useI18n();
  const tagStyle = resolveProjectTagStyle(project.color, isDark);
  const trimmedNote = project.note?.trim() || '';
  const showIdBadge = project.name.trim().toLowerCase() !== project.id.trim().toLowerCase();
  const visibleServices = exclusiveUpstreams.slice(0, MAX_VISIBLE_SERVICE_PILLS);
  const overflowCount = Math.max(0, exclusiveUpstreams.length - MAX_VISIBLE_SERVICE_PILLS);
  const allServicesTooltip =
    exclusiveUpstreams.length > 0 ? buildBoundServicesTooltip(exclusiveUpstreams) : '';

  const cardStyle = { '--zv-project-accent': tagStyle.hex } as CSSProperties;

  return (
    <ProjectBrowseItemShell
      props={props}
      dataAttr="card"
      style={cardStyle}
      className="zv-ms-card zv-project-card zv-focus-ring group cursor-pointer text-left shadow-none"
    >
      {/* Left 3.5px inset project route-color vertical accent bar */}
      <span
        aria-hidden="true"
        data-project-accent-bar={project.id}
        className="zv-project-accent"
        style={{ backgroundColor: tagStyle.hex }}
      />

      {/* Upper zone: 32px brand-teal folder icon, bold title + monospace local path, and top-right menu */}
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span
            aria-hidden="true"
            data-project-icon-tile="true"
            className="zv-icon-tile flex size-[32px] shrink-0 items-center justify-center rounded-[7px]"
          >
            <FolderSimple weight="regular" className="size-[17px]" />
          </span>

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                title={project.name}
                className="zv-card-title truncate text-[14px] leading-[19px] font-semibold"
              >
                {project.name}
              </span>
              {showIdBadge && (
                <span className="shrink-0 rounded-[4px] bg-[var(--zv-card-inner)] px-1 py-[1px] font-mono text-[10.5px] leading-none text-ink-3">
                  {project.id}
                </span>
              )}
              {trimmedNote && (
                <span
                  data-project-card-note={project.id}
                  title={trimmedNote}
                  className="zv-card-note-pill inline-flex h-[18px] max-w-[84px] shrink-0 items-center truncate px-1.5"
                >
                  <span className="truncate">{trimmedNote}</span>
                </span>
              )}
            </div>

            <div
              data-project-card-root={project.id}
              title={project.root}
              className="mt-0.5 truncate font-mono text-[11.5px] leading-[16px] text-ink-3"
            >
              {project.root}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <ProjectBrowseConnectedBadge
            projectId={project.id}
            activityPending={activityPending}
            connectedCount={connectedCount}
          />
          <ProjectBrowseActionMenu props={props} />
        </div>
      </div>

      {/* Lower zone: embedded pure-white/dark 4px micro-slot with MCP services and project skills count */}
      <div data-project-card-slot="true" data-card-footer="true" className="zv-project-slot">
        <div
          data-project-card-services={project.id}
          className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden"
        >
          {visibleServices.length > 0 ? (
            <>
              {visibleServices.map((svc) => {
                const health = resolveUpstreamHealth(svc);
                const displayName = svc.title || svc.name;
                return (
                  <span
                    key={svc.name}
                    data-project-service-pill={svc.name}
                    title={`${displayName} · ${formatProjectServiceChipStatus(svc)}`}
                    className={cn('zv-project-svc-pill', !svc.enabled && 'opacity-60')}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'size-[5.5px] shrink-0 rounded-full',
                        getHealthDotClass(health),
                      )}
                    />
                    <span className="truncate">{displayName}</span>
                  </span>
                );
              })}
              {overflowCount > 0 && (
                <span
                  data-project-service-overflow={project.id}
                  title={allServicesTooltip}
                  className="zv-project-svc-pill shrink-0 font-medium tabular-nums text-ink-3"
                >
                  +{overflowCount}
                </span>
              )}
            </>
          ) : (
            <span className="truncate text-[11.5px] text-ink-3">
              {t('projects.list.noServicesHint')}
            </span>
          )}
        </div>

        <ProjectCardSkillsEntry
          projectId={project.id}
          projectName={project.name}
          countState={skillsCountState}
          onOpenProjectSkills={onOpenSkills}
          className="shrink-0"
        />
      </div>
    </ProjectBrowseItemShell>
  );
}
