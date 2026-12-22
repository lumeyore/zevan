import { SkillBoundaryTooltips, SkillRowActionsMenu } from '@/components/skills';
import { cn } from '@/lib/utils';
import {
  ProjectSkillBulkCheckbox,
  type ProjectSkillCardProps,
  ProjectSkillPathDisclosure,
  useProjectSkillItem,
} from './project-skill-card';
import {
  AccessibleLineSummary,
  ProjectSkillLeadingMark,
  ProjectSkillOriginBadges,
  ProjectSkillPrimaryCta,
} from './project-skills-primitives';

export type ProjectSkillRowProps = ProjectSkillCardProps;

/** Render project skill row with separated origin badges and on-demand path */
export function ProjectSkillRow(props: ProjectSkillRowProps) {
  const {
    entry,
    sourceUrl = null,
    logoId = null,
    inRepoGroup = false,
    bulkMode = false,
    selected = false,
    busy = false,
    hideManagementWhenUnambiguous = true,
    onToggleSelect,
    onViewDetails,
    onImportToLibrary,
    onSync,
    onRepair,
  } = props;
  const { t, pathExpanded, classification, title, isOwnedManaged, menuItems } =
    useProjectSkillItem(props);

  return (
    <div
      data-testid={`project-skill-row-${entry.dirName}`}
      data-project-skill-list-row={entry.dirName}
      data-origin={classification.origin}
      data-management={classification.management}
      data-row-selected={selected ? 'true' : undefined}
      onClick={() => {
        if (bulkMode) onToggleSelect?.(!selected);
      }}
      className={cn(
        'zv-ms-list-row flex-col items-stretch justify-center',
        selected && 'border-primary',
        bulkMode && 'cursor-pointer',
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <ProjectSkillBulkCheckbox
            entry={entry}
            title={title}
            bulkMode={bulkMode}
            selected={selected}
            onToggleSelect={onToggleSelect}
            className="rounded-[5px]"
          />

          <ProjectSkillLeadingMark
            sourceUrl={sourceUrl}
            logoId={logoId}
            name={title}
            description={entry.description}
            inRepoGroup={inRepoGroup}
            classification={classification}
          />

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <div
                data-project-skill-name-wrap={entry.dirName}
                className="inline-flex min-w-0 items-center"
              >
                {bulkMode ? (
                  <span className="zv-row-title truncate text-[13.5px]">{title}</span>
                ) : (
                  <button
                    type="button"
                    onClick={() => onViewDetails(entry)}
                    className="zv-focus-ring min-w-0 max-w-full cursor-pointer rounded-[4px] text-left"
                  >
                    <span className="zv-row-title block truncate text-[13.5px]">{title}</span>
                  </button>
                )}
              </div>

              <SkillBoundaryTooltips
                scopeConflict={entry.scopeConflict}
                shadowWarning={entry.shadowWarning}
                stopPropagation
              />

              <ProjectSkillOriginBadges
                classification={classification}
                installMode={entry.installMode}
                variantNote={entry.librarySkillNote}
                hideManagementWhenUnambiguous={hideManagementWhenUnambiguous}
                gitExcludeReport={entry.gitExcludeReport}
                isOwnedManaged={isOwnedManaged}
              />
            </div>

            <div className="mt-0.5 flex min-w-0 items-center">
              <AccessibleLineSummary
                text={entry.description}
                fallbackText={t('skills.common.noDescription')}
                onActivate={bulkMode ? undefined : () => onViewDetails(entry)}
                className="min-w-0 flex-1 truncate text-[12.5px] text-ink-3"
              />
            </div>
          </div>
        </div>

        {!bulkMode ? (
          <div onClick={(e) => e.stopPropagation()} className="flex shrink-0 items-center gap-1.5">
            <ProjectSkillPrimaryCta
              entry={entry}
              classification={classification}
              busy={busy}
              onSync={onSync}
              onRepair={onRepair}
              onImportToLibrary={onImportToLibrary}
            />
            <SkillRowActionsMenu
              items={menuItems}
              triggerClassName="size-6 rounded-[6px] border-0 bg-transparent text-ink-3 hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.08]"
            />
          </div>
        ) : null}
      </div>

      {pathExpanded ? (
        <ProjectSkillPathDisclosure
          path={entry.path}
          labelClassName="text-[0.6875rem]"
          className="mb-2 mt-0"
        />
      ) : null}
    </div>
  );
}
