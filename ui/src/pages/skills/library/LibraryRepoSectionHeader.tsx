import { ArrowCircleUp, ArrowSquareOut, ArrowsClockwise, CircleNotch } from '@phosphor-icons/react';
import type { ReactNode, RefObject } from 'react';
import { CollapsibleSectionBody } from '@/components/motion/tab-motion';
import { Tooltip } from '@/components/motion/tooltip';
import {
  CollapsibleAgentIconStrip,
  formatGroupBatchBadge,
  SkillGroupHeaderBar,
  SkillIcon,
} from '@/components/skills';
import { Badge } from '@/components/ui/badge';
import { useI18n } from '@/lib/i18n';
import { useOptionalSkillBatchJobs } from '@/lib/skill-batch-jobs';
import type {
  SkillClientDto,
  SkillSummaryDto,
  SkillTagDto,
  SkillTagWithCountDto,
} from '@/lib/skills-api';
import { cn } from '@/lib/utils';
import type { SkillsScrollBridge } from '@/pages/skills/use-skills-scroll';
import { LibrarySkillGridCard, LibrarySkillListRow } from './LibrarySkillItems';
import type { SkillInstallProjectTarget } from './SkillInstallTargetPicker';
import type { SkillLibraryDetailTab, SkillsLibraryViewMode } from './SkillsLibraryView';
import { buildGroupProjectStripState } from './skill-helpers';
import {
  buildGitRepoWebUrl,
  computeRepoGroupStripState,
  type SkillLibraryPartitions,
  type SkillRepoGroup,
  STANDALONE_GROUP_KEY,
} from './skill-repo-groups';
import type { useSkillLibraryActions } from './use-skill-library-actions';
import { WindowedLibraryCatalog } from './WindowedLibraryCatalog';

type SkillActionsController = ReturnType<typeof useSkillLibraryActions>;

export interface LibraryRepoSectionHeaderProps {
  group: SkillRepoGroup;
  targets: readonly SkillClientDto[];
  projects?: readonly SkillInstallProjectTarget[];
  sharedTargetPath: string | null;
  collapsed: boolean;
  bulkMode?: boolean;
  selectedCount?: number;
  note?: string | null;
  onEditNote?: () => void;
  onToggleSelectGroup?: () => void;
  stripOpen?: boolean;
  onStripOpenChange?: (next: boolean) => void;
  actions: SkillActionsController;
  onToggleCollapse: (repoKey: string) => void;
}

const QUIET_ICON_BTN_CLS =
  'zv-ghost-icon-btn inline-flex size-5.5 shrink-0 items-center justify-center rounded-[5px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer disabled:cursor-default disabled:opacity-60';
const UPDATE_BTN_CLS =
  'inline-flex size-5.5 shrink-0 items-center justify-center rounded-[5px] border border-blue-200/80 bg-blue-50/80 text-blue-600 transition-colors hover:bg-blue-100/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer disabled:cursor-default disabled:opacity-60 dark:border-blue-800/60 dark:bg-blue-950/50 dark:text-blue-400 dark:hover:bg-blue-900/50';

interface SharedLibrarySectionHeaderProps {
  groupKey: string;
  sectionKind: string;
  title: string;
  skills: readonly SkillSummaryDto[];
  targets: readonly SkillClientDto[];
  projects?: readonly SkillInstallProjectTarget[];
  sharedTargetPath: string | null;
  collapsed: boolean;
  standalone?: boolean;
  bulkMode?: boolean;
  selectedCount?: number;
  note?: string | null;
  onEditNote?: () => void;
  onToggleSelectGroup?: () => void;
  stripOpen?: boolean;
  onStripOpenChange?: (next: boolean) => void;
  actions: SkillActionsController;
  onToggleCollapse: (repoKey: string) => void;
  leadingIcon?: ReactNode;
  leftActions?: ReactNode;
  extraHeaderAttrs?: Record<string, string>;
}

function SharedLibrarySectionHeader({
  groupKey,
  sectionKind,
  title,
  skills,
  targets,
  projects = [],
  sharedTargetPath,
  collapsed,
  standalone,
  bulkMode = false,
  selectedCount = 0,
  note,
  onEditNote,
  onToggleSelectGroup,
  stripOpen = false,
  onStripOpenChange,
  actions,
  onToggleCollapse,
  leadingIcon,
  leftActions,
  extraHeaderAttrs,
}: SharedLibrarySectionHeaderProps) {
  const { t } = useI18n();
  const batchJobs = useOptionalSkillBatchJobs();
  const activeGroupJob = batchJobs?.getActiveGroupJob(groupKey) ?? null;
  const stripState = computeRepoGroupStripState(skills, targets);
  const projectState = buildGroupProjectStripState(skills, projects);
  const groupBusy = actions.isGroupBusy(groupKey) || Boolean(activeGroupJob);

  return (
    <SkillGroupHeaderBar
      title={title}
      count={skills.length}
      collapsed={collapsed}
      standalone={standalone}
      note={note}
      onEditNote={!bulkMode ? onEditNote : undefined}
      editNoteLabel={note ? t('skills.groupNote.editAction') : t('skills.groupNote.addAction')}
      bulkMode={bulkMode}
      selectedCount={selectedCount}
      onToggleSelectGroup={onToggleSelectGroup}
      onToggleCollapse={() => onToggleCollapse(groupKey)}
      headerAttrs={{
        ...extraHeaderAttrs,
        'data-repo-section-header': groupKey,
        'data-repo-section-kind': sectionKind,
      }}
      toggleAttrs={{ 'data-repo-collapse-toggle': groupKey }}
      labelAttrs={{ 'data-repo-section-label': groupKey }}
      countAttrs={{ 'data-repo-skill-count': groupKey }}
      checkboxAttrs={{ 'data-group-bulk-checkbox': groupKey }}
      leadingIcon={leadingIcon}
      leftActions={leftActions}
      jobBadge={
        activeGroupJob ? (
          <Badge
            variant="secondary"
            data-repo-section-job-badge={groupKey}
            className="inline-flex shrink-0 items-center gap-1 rounded-[5px] px-1.5 py-0 text-[0.65625rem] font-normal tabular-nums text-ink-2"
          >
            <CircleNotch aria-hidden="true" className="size-2.5 animate-spin" />
            <span>{formatGroupBatchBadge(activeGroupJob, t)}</span>
          </Badge>
        ) : null
      }
      rightContent={
        !bulkMode ? (
          <div className="flex min-w-[190px] flex-1 items-center justify-end">
            <CollapsibleAgentIconStrip
              open={stripOpen}
              onOpenChange={(next) => onStripOpenChange?.(next)}
              variant="group"
              projectTags={projectState.projectTags}
              expandLabel={t('skills.strip.expandClients')}
              collapseLabel={t('skills.strip.collapseClients')}
              stripProps={{
                targets: stripState.clientTargets,
                groupMode: true,
                disabled: groupBusy,
                sharedState: stripState.sharedState,
                sharedStatus: stripState.sharedStatus,
                sharedCountText: stripState.sharedCountText,
                sharedPath: sharedTargetPath,
                sharedBusy: groupBusy,
                onToggleShared: () => void actions.toggleGroupShared(groupKey, skills, title),
                onToggleClient: (target) =>
                  void actions.toggleGroupClient(groupKey, skills, target, title),
                onToggleAll: (allActive) =>
                  void actions.toggleGroupAllClients(groupKey, skills, allActive, title),
                projectTargets: projectState.projectTargets,
                onToggleProject: (project) =>
                  void actions.toggleGroupProject(groupKey, skills, project, title),
              }}
            />
          </div>
        ) : null
      }
    />
  );
}

function RepoHeaderIconBtn({
  tip,
  attr,
  disabled,
  className,
  onClick,
  icon,
}: {
  tip: string;
  attr: Record<string, string>;
  disabled?: boolean;
  className: string;
  onClick: () => void;
  icon: ReactNode;
}) {
  return (
    <Tooltip delay={0} content={tip} side="top" sideOffset={6}>
      <button
        type="button"
        aria-label={tip}
        disabled={disabled}
        {...attr}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        className={className}
      >
        {icon}
      </button>
    </Tooltip>
  );
}

/** Pure-white bordered repo or prefix-family group header with tri-state bulk checkbox and strip */
export function LibraryRepoSectionHeader(props: LibraryRepoSectionHeaderProps) {
  const { group, bulkMode = false, actions } = props;
  const { t } = useI18n();
  const batchJobs = useOptionalSkillBatchJobs();
  const activeGroupJob = batchJobs?.getActiveGroupJob(group.key) ?? null;
  const groupBusy = actions.isGroupBusy(group.key) || Boolean(activeGroupJob);
  const updating = actions.isGroupUpdating(group.key) || activeGroupJob?.kind === 'update';
  const checking = actions.isGroupChecking(group.key);
  const isRepo = group.kind === 'repo';
  const hasUpdates = isRepo && group.updatableSkillIds.length > 0;
  const repoWebUrl = isRepo && group.sourceUrl ? buildGitRepoWebUrl(group.sourceUrl) : null;

  return (
    <SharedLibrarySectionHeader
      {...props}
      groupKey={group.key}
      sectionKind={group.kind}
      title={group.label}
      skills={group.skills}
      leadingIcon={
        isRepo && group.sourceUrl ? (
          <SkillIcon sourceUrl={group.sourceUrl} variant="bare" className="size-4 rounded-[4px]" />
        ) : null
      }
      leftActions={
        !bulkMode ? (
          <>
            {repoWebUrl ? (
              <RepoHeaderIconBtn
                tip={t('skills.library.openSourceRepo')}
                attr={{ 'data-repo-open-source': group.key }}
                className={QUIET_ICON_BTN_CLS}
                onClick={() => void actions.openSourceUrl(repoWebUrl)}
                icon={<ArrowSquareOut weight="regular" aria-hidden="true" className="size-3.5" />}
              />
            ) : null}

            {isRepo ? (
              hasUpdates ? (
                <RepoHeaderIconBtn
                  tip={t('skills.library.groupUpdateTip')}
                  attr={{ 'data-repo-group-update': group.key }}
                  disabled={groupBusy}
                  className={UPDATE_BTN_CLS}
                  onClick={() => void actions.updateRepoGroup(group.key, group.label, group.skills)}
                  icon={
                    <ArrowCircleUp
                      weight="regular"
                      aria-hidden="true"
                      className={cn('size-4', updating && 'animate-pulse')}
                    />
                  }
                />
              ) : (
                <RepoHeaderIconBtn
                  tip={t('skills.library.checkRepoUpdatesTip')}
                  attr={{ 'data-repo-group-check-updates': group.key }}
                  disabled={groupBusy}
                  className={QUIET_ICON_BTN_CLS}
                  onClick={() => void actions.checkRepoGroupUpdates(group.key, group.skills)}
                  icon={
                    <ArrowsClockwise
                      weight="regular"
                      aria-hidden="true"
                      className={cn('size-3.5', checking && 'animate-spin')}
                    />
                  }
                />
              )
            ) : null}
          </>
        ) : null
      }
    />
  );
}

export interface LibraryStandaloneSectionHeaderProps {
  skills: readonly SkillSummaryDto[];
  targets: readonly SkillClientDto[];
  projects?: readonly SkillInstallProjectTarget[];
  sharedTargetPath: string | null;
  collapsed: boolean;
  bulkMode?: boolean;
  selectedCount?: number;
  note?: string | null;
  onEditNote?: () => void;
  onToggleSelectGroup?: () => void;
  stripOpen?: boolean;
  onStripOpenChange?: (next: boolean) => void;
  actions: SkillActionsController;
  onToggleCollapse: (repoKey: string) => void;
}

/** Pure-white bordered standalone section header with tri-state bulk checkbox and group strip */
export function LibraryStandaloneSectionHeader(props: LibraryStandaloneSectionHeaderProps) {
  const { t } = useI18n();
  return (
    <SharedLibrarySectionHeader
      {...props}
      groupKey={STANDALONE_GROUP_KEY}
      sectionKind={STANDALONE_GROUP_KEY}
      title={t('skills.library.standaloneSection')}
      standalone
      extraHeaderAttrs={{ 'data-standalone-section-header': 'true' }}
    />
  );
}

export interface LibrarySkillCatalogProps {
  scrollRef?: RefObject<HTMLDivElement | null>;
  headerRef?: RefObject<HTMLDivElement | null>;
  scrollBridge?: SkillsScrollBridge;
  skills: readonly SkillSummaryDto[];
  allTags?: readonly SkillTagWithCountDto[];
  partitions: SkillLibraryPartitions;
  groupByRepo: boolean;
  viewMode: SkillsLibraryViewMode;
  targets: readonly SkillClientDto[];
  projects?: readonly SkillInstallProjectTarget[];
  sharedTargetPath: string | null;
  bulkMode: boolean;
  selectedIds: ReadonlySet<string>;
  collapsedRepos: ReadonlySet<string>;
  groupNotes?: Readonly<Record<string, string>>;
  isStripOpen?: (key: string) => boolean;
  onStripOpenChange?: (key: string, next: boolean) => void;
  actions: SkillActionsController;
  onToggleCollapse: (repoKey: string) => void;
  onToggleSelect: (skillId: string) => void;
  onToggleSelectGroup?: (skillIds: readonly string[], selectAll: boolean) => void;
  onEditGroupNote?: (groupKey: string, label: string) => void;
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
  onRequestDelete: (skill: SkillSummaryDto) => void;
}

/** Renders either flat skills or frameless grouped sections with airy cards and L2 strips */
export function LibrarySkillCatalog({
  scrollRef,
  headerRef,
  scrollBridge,
  skills,
  allTags = [],
  partitions,
  groupByRepo,
  viewMode,
  targets,
  projects,
  sharedTargetPath,
  bulkMode,
  selectedIds,
  collapsedRepos,
  groupNotes,
  isStripOpen,
  onStripOpenChange,
  actions,
  onToggleCollapse,
  onToggleSelect,
  onToggleSelectGroup,
  onEditGroupNote,
  onOpenSkill,
  onEditNote,
  onClearNote,
  onRemoveTag,
  onToggleTag,
  onAddTag,
  onInstallToProject,
  onRequestDelete,
}: LibrarySkillCatalogProps) {
  const { t } = useI18n();
  const Item = viewMode === 'grid' ? LibrarySkillGridCard : LibrarySkillListRow;
  const renderSkill = (skill: SkillSummaryDto, inRepoGroup = false) => (
    <Item
      key={skill.id}
      skill={skill}
      allTags={allTags}
      targets={targets}
      projects={projects}
      sharedTargetPath={sharedTargetPath}
      bulkMode={bulkMode}
      checked={selectedIds.has(skill.id)}
      inRepoGroup={inRepoGroup}
      stripOpen={isStripOpen?.(`item:${skill.id}`) ?? false}
      onStripOpenChange={(next) => onStripOpenChange?.(`item:${skill.id}`, next)}
      actions={actions}
      onToggleSelect={onToggleSelect}
      onOpenSkill={(id, tab) => {
        scrollBridge?.rememberSkill?.(id);
        onOpenSkill(id, tab);
      }}
      onEditNote={onEditNote}
      onClearNote={onClearNote}
      onRemoveTag={onRemoveTag}
      onToggleTag={onToggleTag}
      onAddTag={onAddTag}
      onInstallToProject={onInstallToProject}
      onRequestDelete={onRequestDelete}
    />
  );
  const renderItemsGroup = (
    items: readonly SkillSummaryDto[],
    padded: boolean,
    inRepoGroup = false,
  ) => (
    <div
      className={cn(
        'zv-tab-enter @container',
        viewMode === 'list' && (padded ? 'px-5 pt-2 pb-6' : 'pt-1.5 pb-3'),
      )}
    >
      <div
        data-skills-list={viewMode === 'list' || undefined}
        data-skills-grid={viewMode === 'grid' || undefined}
        className={
          viewMode === 'list'
            ? 'flex flex-col gap-1.5'
            : cn(
                'grid grid-cols-1 gap-4 @[560px]:grid-cols-2 @[840px]:grid-cols-3',
                padded ? 'px-5 pt-2 pb-6' : 'pt-1.5 pb-3',
              )
        }
      >
        {items.map((skill) => renderSkill(skill, inRepoGroup))}
      </div>
    </div>
  );

  const groups = groupByRepo && partitions.hasRepoGroups;
  const standaloneCollapsed = collapsedRepos.has(STANDALONE_GROUP_KEY);
  const sharedHeaderProps = (
    key: string,
    label: string,
    groupSkills: readonly SkillSummaryDto[],
  ) => {
    const selectedCount = groupSkills.filter((skill) => selectedIds.has(skill.id)).length;
    return {
      targets,
      projects,
      sharedTargetPath,
      collapsed: collapsedRepos.has(key),
      bulkMode,
      selectedCount,
      note: groupNotes?.[key] ?? null,
      onEditNote: onEditGroupNote ? () => onEditGroupNote(key, label) : undefined,
      onToggleSelectGroup: onToggleSelectGroup
        ? () =>
            onToggleSelectGroup(
              groupSkills.map((s) => s.id),
              selectedCount < groupSkills.length,
            )
        : undefined,
      stripOpen: isStripOpen?.(`group:${key}`) ?? false,
      onStripOpenChange: (next: boolean) => onStripOpenChange?.(`group:${key}`, next),
      actions,
      onToggleCollapse,
    };
  };
  const repoHeader = (group: SkillRepoGroup) => (
    <LibraryRepoSectionHeader
      group={group}
      {...sharedHeaderProps(group.key, group.label, group.skills)}
    />
  );
  const standaloneHeader = () => (
    <LibraryStandaloneSectionHeader
      skills={partitions.standaloneSkills}
      {...sharedHeaderProps(
        STANDALONE_GROUP_KEY,
        t('skills.library.standaloneSection'),
        partitions.standaloneSkills,
      )}
    />
  );

  if (scrollRef && skills.length > 120) {
    return (
      <WindowedLibraryCatalog
        scrollRef={scrollRef}
        headerRef={headerRef}
        scrollBridge={scrollBridge}
        skills={skills}
        partitions={groups ? partitions : undefined}
        collapsed={collapsedRepos}
        viewMode={viewMode}
        renderSkill={renderSkill}
        repoHeader={repoHeader}
        standaloneHeader={standaloneHeader}
      />
    );
  }

  if (!groups) return renderItemsGroup(skills, true);

  return (
    <div data-skills-grouped="true" className="flex flex-col px-5 pt-2 pb-6">
      {partitions.repoGroups.map((group) => (
        <section key={group.key} data-repo-section={group.key}>
          {repoHeader(group)}
          <CollapsibleSectionBody open={!collapsedRepos.has(group.key)}>
            {renderItemsGroup(group.skills, false, group.kind === 'repo')}
          </CollapsibleSectionBody>
        </section>
      ))}
      {partitions.standaloneSkills.length > 0 ? (
        <section data-repo-section="standalone">
          {standaloneHeader()}
          <CollapsibleSectionBody open={!standaloneCollapsed}>
            {renderItemsGroup(partitions.standaloneSkills, false)}
          </CollapsibleSectionBody>
        </section>
      ) : null}
    </div>
  );
}
