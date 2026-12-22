import {
  ArrowCircleUp,
  ArrowSquareOut,
  ArrowsClockwise,
  Export,
  Eye,
  FolderOpen,
  PencilSimple,
  Trash,
} from '@phosphor-icons/react';
import { ItemNotePill } from '@/components/item-note-strip';
import { Tooltip } from '@/components/motion/tooltip';
import {
  CollapsibleAgentIconStrip,
  SkillIcon,
  SkillInlineTagPopover,
  SkillRemovableTagChip,
  type SkillRowActionItem,
  SkillRowActionsMenu,
} from '@/components/skills';
import { Checkbox } from '@/components/ui/controls';
import { useI18n } from '@/lib/i18n';
import type {
  SkillClientDto,
  SkillSummaryDto,
  SkillTagDto,
  SkillTagWithCountDto,
} from '@/lib/skills-api';
import { cn, resolveCardGradientTone } from '@/lib/utils';
import type { SkillInstallProjectTarget } from './SkillInstallTargetPicker';
import type { SkillLibraryDetailTab } from './SkillsLibraryView';
import {
  buildClientStripTargets,
  buildSkillProjectStripTargets,
  buildSkillProjectTags,
  getSharedBadgeState,
} from './skill-helpers';
import { resolveSkillWebUrl } from './skill-repo-groups';
import type { useSkillLibraryActions } from './use-skill-library-actions';

type SkillActionsController = ReturnType<typeof useSkillLibraryActions>;

interface LibrarySkillItemProps {
  skill: SkillSummaryDto;
  allTags?: readonly SkillTagWithCountDto[];
  targets: readonly SkillClientDto[];
  projects?: readonly SkillInstallProjectTarget[];
  sharedTargetPath: string | null;
  bulkMode: boolean;
  checked: boolean;
  inRepoGroup?: boolean;
  stripOpen?: boolean;
  onStripOpenChange?: (next: boolean) => void;
  actions: SkillActionsController;
  onToggleSelect: (skillId: string) => void;
  onOpenSkill: (skillId: string, initialTab?: SkillLibraryDetailTab) => void;
  onEditNote?: (skill: SkillSummaryDto) => void;
  onClearNote?: (skill: SkillSummaryDto) => void;
  onRemoveTag?: (skill: SkillSummaryDto, tag: SkillTagDto) => void;
  onToggleTag?: (
    skill: SkillSummaryDto,
    tagName: string,
    currentlyApplied: boolean,
  ) => Promise<void> | void;
  onAddTag?: (skill: SkillSummaryDto, tagName: string) => Promise<void> | void;
  onInstallToProject?: (skill: SkillSummaryDto) => void;
  onRequestDelete?: (skill: SkillSummaryDto) => void;
}

const SINGLE_UPDATE_BTN_CLS =
  'zv-focus-ring inline-flex size-5 shrink-0 items-center justify-center rounded-[5px] border border-blue-200/80 bg-blue-50/80 text-blue-600 transition-colors hover:bg-blue-100/80 cursor-pointer disabled:cursor-default disabled:opacity-60 dark:border-blue-800/60 dark:bg-blue-950/50 dark:text-blue-400 dark:hover:bg-blue-900/50';
const ICON_SM = 'size-3.5';
const LIST_NOTE_CLS = 'bg-[#f4f5f7] text-[#475569] dark:bg-white/[0.06] dark:text-slate-300';
const LIST_NOTE_HOVER_CLS =
  'zv-focus-ring cursor-pointer hover:bg-[#eaedf1] dark:hover:bg-white/[0.1]';

function LibrarySkillStatusBadges({
  skill,
  actions,
}: {
  skill: SkillSummaryDto;
  actions: SkillActionsController;
}) {
  const { t } = useI18n();
  const updating = actions.isSkillGitUpdating(skill.id);
  if (skill.sourceType !== 'git' || !skill.hasUpstreamUpdate) return null;
  return (
    <Tooltip delay={0} content={t('skills.library.singleUpdateTip')} side="top" sideOffset={6}>
      <button
        type="button"
        aria-label={t('skills.library.singleUpdateTip')}
        disabled={actions.isSkillBusy(skill.id)}
        data-skill-single-update={skill.id}
        onClick={(e) => {
          e.stopPropagation();
          void actions.pullSingleSkillUpdate(skill);
        }}
        className={SINGLE_UPDATE_BTN_CLS}
      >
        <ArrowCircleUp
          weight="regular"
          aria-hidden="true"
          className={cn('size-3.5', updating && 'animate-pulse')}
        />
      </button>
    </Tooltip>
  );
}

/** Compact clickable note pill shared by card header rows and L2 list rows */
function LibrarySkillNotePill({
  skill,
  variant,
  bulkMode,
  onEditNote,
  onClearNote,
}: {
  skill: SkillSummaryDto;
  variant: 'card' | 'list';
  bulkMode: boolean;
  onEditNote?: (skill: SkillSummaryDto) => void;
  onClearNote?: (skill: SkillSummaryDto) => void;
}) {
  const { t } = useI18n();
  const note = skill.variantNote?.trim();
  if (!note) return null;
  const interactive = !bulkMode && Boolean(onEditNote);
  const isCard = variant === 'card';

  return (
    <ItemNotePill
      note={note}
      interactive={interactive}
      showIcon={!isCard}
      ariaLabel={t('skills.library.editNoteAction')}
      onEdit={onEditNote ? () => onEditNote(skill) : undefined}
      onClear={!bulkMode && onClearNote ? () => onClearNote(skill) : undefined}
      pillAttrs={{ 'data-skill-note-pill': skill.id, 'data-skill-note-banner': skill.id }}
      textAttrName="data-skill-note-text"
      clearAttrName="data-skill-note-clear-btn"
      itemId={skill.id}
      className={cn(
        'group/note zv-note-pill-base',
        isCard
          ? cn('zv-card-note-pill', interactive && 'zv-focus-ring cursor-pointer')
          : cn(
              'max-w-[190px] rounded-[4px] text-[11.5px]',
              LIST_NOTE_CLS,
              interactive && LIST_NOTE_HOVER_CLS,
            ),
      )}
    />
  );
}

/** Always-visible original SKILL.md description slot (2-line clamp vertically centered in card) */
function LibrarySkillDescriptionLine({
  skill,
  variant,
}: {
  skill: SkillSummaryDto;
  variant: 'card' | 'list';
}) {
  const { t } = useI18n();
  const fallbackDesc = skill.description || t('skills.common.noDescription');

  if (variant === 'card') {
    return (
      <div className="zv-ms-card-desc-wrap">
        <p
          data-card-description="true"
          title={fallbackDesc}
          className="zv-ms-card-desc zv-ms-card-desc-muted line-clamp-2"
        >
          {fallbackDesc}
        </p>
      </div>
    );
  }

  return (
    <p
      data-list-description="true"
      title={fallbackDesc}
      className="min-w-0 flex-1 truncate font-sans text-[13px] leading-[20px] text-ink-3"
    >
      {fallbackDesc}
    </p>
  );
}

/** Fixed-height tag row hosting removable chips and hover-revealed inline `+` tag popover */
function LibrarySkillTagsRow({
  skill,
  allTags,
  variant,
  bulkMode,
  onRemoveTag,
  onToggleTag,
  onAddTag,
}: {
  skill: SkillSummaryDto;
  allTags: readonly SkillTagWithCountDto[];
  variant: 'card' | 'list';
  bulkMode: boolean;
  onRemoveTag?: (skill: SkillSummaryDto, tag: SkillTagDto) => void;
  onToggleTag?: (
    skill: SkillSummaryDto,
    tagName: string,
    currentlyApplied: boolean,
  ) => Promise<void> | void;
  onAddTag?: (skill: SkillSummaryDto, tagName: string) => Promise<void> | void;
}) {
  const showInlineAdd = !bulkMode && Boolean(onToggleTag && onAddTag);
  if (skill.tags.length === 0 && !showInlineAdd) return null;
  const inlineAdd =
    showInlineAdd && onToggleTag && onAddTag ? (
      <SkillInlineTagPopover
        skillId={skill.id}
        skillTags={skill.tags}
        allTags={allTags}
        onToggleTag={(tagName, applied) => onToggleTag(skill, tagName, applied)}
        onAddTag={(tagName) => onAddTag(skill, tagName)}
      />
    ) : null;

  if (variant === 'card' && skill.tags.length === 0 && inlineAdd) {
    return (
      <div
        data-card-tags="true"
        data-skill-tags={skill.id}
        className="absolute top-1.5 right-2 z-[2] flex items-center"
      >
        {inlineAdd}
      </div>
    );
  }

  return (
    <div
      data-card-tags={variant === 'card' ? 'true' : undefined}
      data-list-tags={variant === 'list' ? 'true' : undefined}
      data-skill-tags={skill.id}
      className={cn(
        'flex items-center gap-1',
        variant === 'card'
          ? 'h-[20px] min-w-0 shrink-0 flex-nowrap overflow-x-clip overflow-y-visible pr-1.5'
          : 'shrink-0',
      )}
    >
      {skill.tags.map((tag) => (
        <SkillRemovableTagChip
          key={tag.id}
          tagId={tag.id}
          name={tag.name}
          variant={variant}
          onRemove={!bulkMode && onRemoveTag ? () => onRemoveTag(skill, tag) : undefined}
        />
      ))}
      {inlineAdd}
    </div>
  );
}

function LibraryItemActionsMenu({
  skill,
  actions,
  onOpenSkill,
  onEditNote,
  onInstallToProject,
  onRequestDelete,
}: {
  skill: SkillSummaryDto;
  actions: SkillActionsController;
  onOpenSkill: (skillId: string, initialTab?: SkillLibraryDetailTab) => void;
  onEditNote?: (skill: SkillSummaryDto) => void;
  onInstallToProject?: (skill: SkillSummaryDto) => void;
  onRequestDelete?: (skill: SkillSummaryDto) => void;
}) {
  const { t } = useI18n();
  const sourceWebUrl = resolveSkillWebUrl(skill, true);
  const isGitSkill = skill.sourceType === 'git';
  const skillBusy = actions.isSkillBusy(skill.id);
  const gitUpdating = actions.isSkillGitUpdating(skill.id);
  const gitMenuItems: SkillRowActionItem[] = isGitSkill
    ? [
        ...(sourceWebUrl
          ? [
              {
                id: 'open-source-repo',
                label: t('skills.library.openSourceRepo'),
                icon: <ArrowSquareOut className={ICON_SM} />,
                dividerBefore: true,
                onClick: () => void actions.openSourceUrl(sourceWebUrl),
              } satisfies SkillRowActionItem,
            ]
          : []),
        skill.hasUpstreamUpdate
          ? {
              id: 'pull-upstream-update',
              label: t('skills.library.pullUpstreamUpdate'),
              icon: (
                <ArrowCircleUp
                  weight="regular"
                  className={cn(
                    'size-3.5 text-blue-600 dark:text-blue-400',
                    gitUpdating && 'animate-pulse',
                  )}
                />
              ),
              disabled: skillBusy,
              dividerBefore: !sourceWebUrl,
              onClick: () => void actions.pullSingleSkillUpdate(skill),
            }
          : {
              id: 'check-upstream-updates',
              label: t('skills.library.checkUpstreamUpdates'),
              icon: <ArrowsClockwise className={cn(ICON_SM, gitUpdating && 'animate-spin')} />,
              disabled: skillBusy,
              dividerBefore: !sourceWebUrl,
              onClick: () => void actions.checkSingleSkillUpdate(skill),
            },
      ]
    : [];

  const menuItems: SkillRowActionItem[] = [
    {
      id: 'view-details',
      label: t('skills.common.viewDetails'),
      icon: <Eye className={ICON_SM} />,
      onClick: () => onOpenSkill(skill.id, 'files'),
    },
    {
      id: 'open-dir',
      label: t('skills.common.openDir'),
      icon: <FolderOpen className={ICON_SM} />,
      onClick: () => void actions.openDirectory(skill.libraryDir),
    },
    ...(onInstallToProject
      ? [
          {
            id: 'install-to-project',
            label: t('skills.library.installToProjectAction'),
            icon: <Export className={ICON_SM} />,
            onClick: () => onInstallToProject(skill),
          } satisfies SkillRowActionItem,
        ]
      : []),
    ...(onEditNote
      ? [
          {
            id: 'edit-note',
            label: skill.variantNote
              ? t('skills.library.editNoteAction')
              : t('skills.library.addNoteAction'),
            icon: <PencilSimple className={ICON_SM} />,
            onClick: () => onEditNote(skill),
          } satisfies SkillRowActionItem,
        ]
      : []),
    ...gitMenuItems,
    ...(onRequestDelete
      ? [
          {
            id: 'delete',
            label: t('skills.common.deleteSkill'),
            icon: <Trash className={ICON_SM} />,
            danger: true,
            dividerBefore: true,
            onClick: () => onRequestDelete(skill),
          } satisfies SkillRowActionItem,
        ]
      : []),
  ];

  return (
    <div
      data-skill-row-actions={skill.id}
      onClick={(e) => e.stopPropagation()}
      className="shrink-0"
    >
      <SkillRowActionsMenu
        items={menuItems}
        triggerClassName="size-6 rounded-[6px] opacity-60 group-hover:opacity-100 aria-expanded:opacity-100"
      />
    </div>
  );
}

function LibraryBulkCheckbox({
  skill,
  checked,
  onToggleSelect,
}: {
  skill: SkillSummaryDto;
  checked: boolean;
  onToggleSelect: (id: string) => void;
}) {
  const { t } = useI18n();
  return (
    <Checkbox
      aria-label={t('skills.library.selectSkillAria', { name: skill.dirName })}
      checked={checked}
      data-bulk-checkbox={skill.id}
      className="zv-bulk-check"
      onClick={(e) => e.stopPropagation()}
      onCheckedChange={() => onToggleSelect(skill.id)}
    />
  );
}

function LibraryAgentStrip({
  skill,
  targets,
  projects = [],
  sharedTargetPath,
  stripOpen = false,
  onStripOpenChange,
  summaryAlign = 'start',
  actions,
  onOpenSkill,
}: {
  skill: SkillSummaryDto;
  targets: readonly SkillClientDto[];
  projects?: readonly SkillInstallProjectTarget[];
  sharedTargetPath: string | null;
  stripOpen?: boolean;
  onStripOpenChange?: (next: boolean) => void;
  summaryAlign?: 'start' | 'end';
  actions: SkillActionsController;
  onOpenSkill: (skillId: string, initialTab?: SkillLibraryDetailTab) => void;
}) {
  const { t } = useI18n();
  const shared = getSharedBadgeState(skill);
  const projectTags = buildSkillProjectTags(skill, projects);
  const projectTargets = buildSkillProjectStripTargets(skill, projects);
  return (
    <CollapsibleAgentIconStrip
      open={stripOpen}
      onOpenChange={(next) => onStripOpenChange?.(next)}
      variant="item"
      summaryAlign={summaryAlign}
      projectTags={projectTags}
      expandLabel={t('skills.strip.expandClients')}
      collapseLabel={t('skills.strip.collapseClients')}
      stripProps={{
        targets: buildClientStripTargets(skill, targets),
        disabled: actions.isSkillBusy(skill.id),
        sharedState: shared.active ? 'on' : 'off',
        sharedStatus: shared.status,
        sharedPath: sharedTargetPath,
        sharedBusy: actions.isSharedBusy(skill.id),
        onToggleShared: () => void actions.toggleShared(skill),
        onToggleClient: (target) => void actions.toggleClient(skill, target),
        onToggleAll: (allActive) => void actions.toggleAllClients(skill, allActive),
        onOpenInstallTargets: () => onOpenSkill(skill.id, 'targets'),
        projectTargets,
        onToggleProject: (project) => void actions.toggleProject(skill, project),
      }}
    />
  );
}

/** Unified Skill Library card (3-layer 152px) and compact 2-line list row renderer */
function LibrarySkillItemView(props: LibrarySkillItemProps & { mode: 'grid' | 'list' }) {
  const {
    mode,
    skill,
    allTags = [],
    targets,
    projects,
    sharedTargetPath,
    bulkMode,
    checked,
    inRepoGroup = false,
    stripOpen = false,
    onStripOpenChange,
    actions,
    onToggleSelect,
    onOpenSkill,
    onEditNote,
    onClearNote,
    onRemoveTag,
    onToggleTag,
    onAddTag,
    onInstallToProject,
    onRequestDelete,
  } = props;
  const { t } = useI18n();
  const isGrid = mode === 'grid';
  const isSkillActive = skill.installs.length > 0 || skill.indirectClients.length > 0;
  const skillTagNames = skill.tags.map((tag) => tag.name);
  const hasNote = Boolean(skill.variantNote?.trim());
  const noteActionLabel = hasNote
    ? t('skills.library.editNoteAction')
    : t('skills.library.addNoteAction');
  const activateSkill = () => (bulkMode ? onToggleSelect(skill.id) : onOpenSkill(skill.id));

  const icon = (
    <SkillIcon
      sourceUrl={skill.sourceType === 'git' ? skill.sourceRef : null}
      logoId={skill.logoId}
      name={skill.displayName || skill.dirName}
      description={skill.description}
      tags={skillTagNames}
      inRepoGroup={inRepoGroup}
      variant={isGrid ? 'card' : 'bare'}
      active={!isGrid && isSkillActive}
      disabled={!isSkillActive}
      statusDot={
        isGrid && isSkillActive
          ? { label: t('skills.strip.statusInstalled'), status: 'active' }
          : undefined
      }
    />
  );
  const titleBtn = (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        activateSkill();
      }}
      data-skill-title={skill.id}
      title={skill.dirName}
      className={
        isGrid
          ? 'zv-card-title truncate text-[13.5px] font-[550]'
          : 'zv-row-title truncate text-[13.5px] font-[550]'
      }
    >
      {skill.dirName}
    </button>
  );
  const strip = (
    <LibraryAgentStrip
      skill={skill}
      targets={targets}
      projects={projects}
      sharedTargetPath={sharedTargetPath}
      stripOpen={bulkMode ? false : stripOpen}
      onStripOpenChange={onStripOpenChange}
      summaryAlign={isGrid ? 'start' : 'end'}
      actions={actions}
      onOpenSkill={onOpenSkill}
    />
  );
  const menu = !bulkMode ? (
    <LibraryItemActionsMenu
      skill={skill}
      actions={actions}
      onOpenSkill={onOpenSkill}
      onEditNote={onEditNote}
      onInstallToProject={onInstallToProject}
      onRequestDelete={onRequestDelete}
    />
  ) : null;
  const tagsRow = (
    <LibrarySkillTagsRow
      skill={skill}
      allTags={allTags}
      variant={isGrid ? 'card' : 'list'}
      bulkMode={bulkMode}
      onRemoveTag={onRemoveTag}
      onToggleTag={onToggleTag}
      onAddTag={onAddTag}
    />
  );

  if (!isGrid) {
    return (
      <div
        data-skill-list-row={skill.id}
        data-row-selected={checked ? 'true' : undefined}
        onClick={activateSkill}
        className={cn('zv-ms-list-row group cursor-pointer', checked && 'border-primary')}
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {bulkMode ? (
            <LibraryBulkCheckbox skill={skill} checked={checked} onToggleSelect={onToggleSelect} />
          ) : null}
          {icon}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              {titleBtn}
              <LibrarySkillStatusBadges skill={skill} actions={actions} />
              <LibrarySkillNotePill
                skill={skill}
                variant="list"
                bulkMode={bulkMode}
                onEditNote={onEditNote}
                onClearNote={onClearNote}
              />
              {tagsRow}
            </div>
            <div className="mt-0.5 min-w-0">
              <LibrarySkillDescriptionLine skill={skill} variant="list" />
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <div
            onClick={(e) => {
              if (!bulkMode) e.stopPropagation();
            }}
            className={cn(
              'flex max-w-[300px] shrink-0 items-center justify-end',
              bulkMode && 'pointer-events-none',
            )}
          >
            {strip}
          </div>
          {menu}
        </div>
      </div>
    );
  }

  return (
    <div
      data-skill-card={skill.id}
      data-card-tone={resolveCardGradientTone(skill.id)}
      data-row-selected={checked || undefined}
      onClick={activateSkill}
      className="zv-ms-card zv-focus-ring group h-[152px] cursor-pointer shadow-none"
    >
      <div data-card-header-row="true" className="zv-ms-card-head">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {bulkMode ? (
            <LibraryBulkCheckbox skill={skill} checked={checked} onToggleSelect={onToggleSelect} />
          ) : null}
          {icon}
          {titleBtn}
          <LibrarySkillStatusBadges skill={skill} actions={actions} />
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {hasNote ? (
            <LibrarySkillNotePill
              skill={skill}
              variant="card"
              bulkMode={bulkMode}
              onEditNote={onEditNote}
              onClearNote={onClearNote}
            />
          ) : !bulkMode && onEditNote ? (
            <Tooltip delay={0} content={noteActionLabel} side="top" sideOffset={6}>
              <button
                type="button"
                aria-label={noteActionLabel}
                data-skill-card-note-btn={skill.id}
                onClick={(e) => {
                  e.stopPropagation();
                  onEditNote(skill);
                }}
                className="zv-ghost-icon-btn zv-focus-ring inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
              >
                <PencilSimple aria-hidden="true" className="size-3.5" />
              </button>
            </Tooltip>
          ) : null}
          {menu}
        </div>
      </div>

      <div data-ms-card-inner="true" className="zv-ms-card-inner relative">
        {tagsRow}
        <LibrarySkillDescriptionLine skill={skill} variant="card" />
      </div>

      <div
        data-card-footer="true"
        onClick={(e) => {
          if (!bulkMode) e.stopPropagation();
        }}
        className={cn('zv-card-footer zv-ms-card-foot', bulkMode && 'pointer-events-none')}
      >
        {strip}
      </div>
    </div>
  );
}

/** Compact 2-line borderless row for a skill in the Central Skill Library */
export function LibrarySkillListRow(props: LibrarySkillItemProps) {
  return <LibrarySkillItemView {...props} mode="list" />;
}

/** ModelScope-style 3-layer borderless 152px Skill Library card */
export function LibrarySkillGridCard(props: LibrarySkillItemProps) {
  return <LibrarySkillItemView {...props} mode="grid" />;
}
