import { ProjectCardSkillsEntry } from '@/components/projects';
import { useI18n } from '@/lib/i18n';
import { resolveProjectTagStyle } from '@/lib/palette';
import { cn } from '@/lib/utils';
import {
  ProjectBrowseActionMenu,
  ProjectBrowseConnectedBadge,
  type ProjectBrowseItemProps,
  ProjectBrowseItemShell,
} from '@/pages/projects/project-browse-card';
import {
  buildBoundServicesTooltip,
  resolveProjectAggregateHealthDotClass,
} from '@/pages/projects/project-browse-helpers';

/** Compact two-line borderless row representation of a project */
export function ProjectBrowseRow(props: ProjectBrowseItemProps) {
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
  const servicesTooltip =
    exclusiveUpstreams.length > 0
      ? buildBoundServicesTooltip(exclusiveUpstreams)
      : t('projects.list.noServicesHint');
  const aggregateDotClass = resolveProjectAggregateHealthDotClass(exclusiveUpstreams);

  return (
    <ProjectBrowseItemShell
      props={props}
      dataAttr="row"
      className="zv-ms-list-row zv-focus-ring group cursor-pointer text-left"
    >
      {/* Left: 32px rounded icon + 2-line title/badges and root path */}
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span
          aria-hidden="true"
          className="flex size-[32px] shrink-0 items-center justify-center rounded-[8px] bg-card-inner"
        >
          <span className="size-2.5 rounded-full" style={{ backgroundColor: tagStyle.hex }} />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="zv-row-title truncate text-[13.5px]">{project.name}</span>
            {showIdBadge && (
              <span className="shrink-0 rounded-[4px] bg-card-inner px-1.5 py-[1px] font-mono text-[11px] text-ink-3">
                {project.id}
              </span>
            )}
            {trimmedNote && (
              <span
                title={trimmedNote}
                className="hidden max-w-[220px] truncate text-[11.5px] text-ink-3 md:inline"
              >
                · {trimmedNote}
              </span>
            )}
          </div>

          <div className="mt-0.5 min-w-0">
            <span title={project.root} className="block truncate font-mono text-[12px] text-ink-3">
              {project.root}
            </span>
          </div>
        </div>
      </div>

      {/* Right: live routing indicator, compact MCP count pill, skills quick-jump, and ghost menu */}
      <div className="flex shrink-0 items-center gap-2">
        <ProjectBrowseConnectedBadge
          projectId={project.id}
          activityPending={activityPending}
          connectedCount={connectedCount}
          textClass="text-[11px]"
        />

        <span
          data-project-row-mcp-count={project.id}
          title={servicesTooltip}
          className="inline-flex h-[20px] shrink-0 items-center gap-1 rounded-[5px] bg-card-inner px-1.5 text-[11px] font-medium tabular-nums text-ink-2"
        >
          <span
            aria-hidden="true"
            className={cn('size-[5.5px] shrink-0 rounded-full', aggregateDotClass)}
          />
          <span>
            {exclusiveUpstreams.length} {t('projects.servicesTab.title')}
          </span>
        </span>

        <ProjectCardSkillsEntry
          projectId={project.id}
          projectName={project.name}
          countState={skillsCountState}
          onOpenProjectSkills={onOpenSkills}
          className="shrink-0"
        />

        <ProjectBrowseActionMenu props={props} />
      </div>
    </ProjectBrowseItemShell>
  );
}
