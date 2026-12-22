import { useState } from 'react';
import { SkillBoundaryTooltips, SkillRowActionsMenu } from '@/components/skills';
import { Checkbox } from '@/components/ui/controls';
import { useI18n } from '@/lib/i18n';
import { cn, resolveCardGradientTone } from '@/lib/utils';
import styles from './project-skills.module.css';
import {
  type ProjectSkillClassification,
  type ProjectSkillEntryInput,
  resolveProjectSkillOriginAndStatus,
} from './project-skills-model';
import {
  buildProjectSkillMenuItems,
  ProjectSkillLeadingMark,
  ProjectSkillOriginBadges,
  ProjectSkillPrimaryCta,
} from './project-skills-primitives';

export interface ProjectSkillCardProps {
  entry: ProjectSkillEntryInput;
  projectId: string;
  isGitRepo?: boolean | null;
  libraryContentHashes?: ReadonlySet<string>;
  sourceUrl?: string | null;
  logoId?: string | null;
  inRepoGroup?: boolean;
  bulkMode?: boolean;
  selected?: boolean;
  busy?: boolean;
  hideManagementWhenUnambiguous?: boolean;
  onToggleSelect?: (checked: boolean) => void;
  onViewDetails: (entry: ProjectSkillEntryInput) => void;
  onOpenDirectory: (path: string) => void;
  onImportToLibrary: (entry: ProjectSkillEntryInput) => void;
  onSync?: (entry: ProjectSkillEntryInput) => void;
  onRepair?: (entry: ProjectSkillEntryInput) => void;
  onRemove?: (entry: ProjectSkillEntryInput) => void;
}

/** Shared classification, title, menu, and path-disclosure state for ProjectSkillCard and ProjectSkillRow. */
export function useProjectSkillItem(props: ProjectSkillCardProps) {
  const { t } = useI18n();
  const [pathExpanded, setPathExpanded] = useState(false);
  const classification: ProjectSkillClassification = resolveProjectSkillOriginAndStatus(
    props.entry,
    {
      projectId: props.projectId,
      isGitRepo: props.isGitRepo ?? null,
      libraryContentHashes: props.libraryContentHashes,
    },
  );
  const title = props.entry.displayName || props.entry.dirName;
  const isOwnedManaged =
    props.entry.isManaged &&
    props.entry.targetKind === 'project' &&
    props.entry.targetId === props.projectId;
  const menuItems = buildProjectSkillMenuItems({
    entry: props.entry,
    classification,
    pathExpanded,
    t,
    onViewDetails: props.onViewDetails,
    onOpenDirectory: props.onOpenDirectory,
    onTogglePath: () => setPathExpanded((prev) => !prev),
    onRemove: props.onRemove,
  });
  return { t, pathExpanded, classification, title, isOwnedManaged, menuItems };
}

/** Shared bulk checkbox for ProjectSkillCard and ProjectSkillRow. */
export function ProjectSkillBulkCheckbox({
  entry,
  title,
  bulkMode,
  selected,
  onToggleSelect,
  className,
}: {
  entry: ProjectSkillEntryInput;
  title: string;
  bulkMode: boolean;
  selected: boolean;
  onToggleSelect?: (checked: boolean) => void;
  className?: string;
}) {
  const { t } = useI18n();
  if (!bulkMode || !onToggleSelect) return null;
  return (
    <Checkbox
      checked={selected}
      data-project-item-checkbox={entry.dirName}
      onClick={(e) => e.stopPropagation()}
      onCheckedChange={(checked: boolean | 'indeterminate') => onToggleSelect(checked === true)}
      aria-label={t('skills.library.selectSkillAria', { name: title })}
      className={cn('zv-bulk-check', className)}
    />
  );
}

/** Shared path disclosure bar for ProjectSkillCard and ProjectSkillRow. */
export function ProjectSkillPathDisclosure({
  path,
  labelClassName,
  className,
}: {
  path: string;
  labelClassName?: string;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className={cn(styles.monoPathDisclosure, className)}
      data-testid="project-skill-row-path"
    >
      <span className={cn('shrink-0 font-sans text-ink-3', labelClassName)}>
        {t('skills.project.pathLabel')}
      </span>
      <code title={path} className="min-w-0 flex-1 truncate font-mono select-text">
        {path}
      </code>
    </div>
  );
}

/** Responsive 3-column card view item for Project Skills with whole-card bulk selection */
export function ProjectSkillCard(props: ProjectSkillCardProps) {
  const {
    entry,
    sourceUrl = null,
    logoId,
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
      data-project-skill-card={entry.dirName}
      data-card-tone={resolveCardGradientTone(entry.dirName)}
      data-origin={classification.origin}
      data-management={classification.management}
      data-row-selected={selected ? 'true' : undefined}
      onClick={() => {
        if (bulkMode) onToggleSelect?.(!selected);
        else onViewDetails(entry);
      }}
      className={cn(
        'zv-ms-card cursor-pointer shadow-none',
        !pathExpanded && 'h-[152px]',
        selected && 'border-primary',
      )}
    >
      <div className="zv-ms-card-head">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <ProjectSkillBulkCheckbox
            entry={entry}
            title={title}
            bulkMode={bulkMode}
            selected={selected}
            onToggleSelect={onToggleSelect}
          />
          <ProjectSkillLeadingMark
            card
            logoId={logoId}
            sourceUrl={sourceUrl}
            name={title}
            description={entry.description}
            inRepoGroup={inRepoGroup}
            classification={classification}
          />
          {bulkMode ? (
            <span className="zv-card-title truncate text-[13.5px]">{title}</span>
          ) : (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onViewDetails(entry);
              }}
              className="zv-focus-ring min-w-0 max-w-full cursor-pointer rounded-[4px] text-left"
            >
              <span className="zv-card-title block truncate text-[13.5px]">{title}</span>
            </button>
          )}
          <SkillBoundaryTooltips
            scopeConflict={entry.scopeConflict}
            shadowWarning={entry.shadowWarning}
            stopPropagation
          />
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!bulkMode ? (
            <div onClick={(e) => e.stopPropagation()} className="shrink-0">
              <SkillRowActionsMenu
                items={menuItems}
                triggerClassName="zv-ghost-icon-btn size-6 rounded-[6px] border-0"
              />
            </div>
          ) : null}
        </div>
      </div>

      <div data-ms-card-inner="true" className="zv-ms-card-inner">
        {pathExpanded ? (
          <ProjectSkillPathDisclosure path={entry.path} labelClassName="text-[11.5px]" />
        ) : null}

        <div className="zv-ms-card-desc-wrap">
          <p
            title={entry.description || t('skills.common.noDescription')}
            className="zv-ms-card-desc line-clamp-2"
          >
            {entry.description || t('skills.common.noDescription')}
          </p>
        </div>
      </div>

      <div data-card-footer="true" className="zv-card-footer zv-ms-card-foot">
        <ProjectSkillOriginBadges
          classification={classification}
          installMode={entry.installMode}
          variantNote={entry.librarySkillNote}
          hideManagementWhenUnambiguous={hideManagementWhenUnambiguous}
          gitExcludeReport={entry.gitExcludeReport}
          isOwnedManaged={isOwnedManaged}
        />
        {!bulkMode ? (
          <div onClick={(e) => e.stopPropagation()} className="ml-auto shrink-0">
            <ProjectSkillPrimaryCta
              entry={entry}
              classification={classification}
              busy={busy}
              stopPropagation
              onSync={onSync}
              onRepair={onRepair}
              onImportToLibrary={onImportToLibrary}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
