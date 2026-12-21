import { ArrowSquareIn, CaretRight, FolderOpen, GitBranch } from '@phosphor-icons/react';
import { type RefObject, useCallback, useEffect, useMemo, useReducer, useState } from 'react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import {
  SkillIcon,
  SkillSearchInput,
  TriStateCheckbox,
  type TriStateChecked,
} from '@/components/skills';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import type { SkillClientDto, SkillSummaryDto } from '@/lib/generated';
import { useI18n } from '@/lib/i18n';
import { toggleSelectionSet } from '@/lib/skill-boundary';
import { partitionSkillsByRepo } from '@/lib/skill-repo-groups';
import { cn } from '@/lib/utils';
import {
  createInitialProjectInstallState,
  type ProjectEmptyLibrarySource,
  type ProjectGitExcludePresentation,
  type ProjectInstallHandoffContext,
  reduceProjectInstallState,
} from './project-skills-model';
import {
  AccessibleLineSummary,
  DirectionalActionButton,
  ProjectGitExcludeNotice,
  StableActionDialogShell,
} from './project-skills-primitives';

const BADGE_CLS = 'rounded-[5px] px-1.5 py-0.5 text-[0.6875rem] whitespace-nowrap';
const INSTALLED_BADGE_CLS =
  'rounded-[5px] border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-0.5 text-[0.6875rem] font-medium whitespace-nowrap text-emerald-700 dark:text-emerald-300';
const FIELD_INPUT_CLS = 'h-8 rounded-[8px] text-[0.8125rem]';

const resolveSkillTitle = (skill: Pick<SkillSummaryDto, 'displayName' | 'dirName'>) =>
  skill.displayName || skill.dirName;

/** Manage project install modal state and empty-library handoffs */
export function useProjectSkillInstallFlow(projectId: string, projectName: string) {
  const [state, dispatch] = useReducer(
    reduceProjectInstallState,
    { projectId, projectName },
    (init) => createInitialProjectInstallState(init.projectId, init.projectName),
  );

  useEffect(() => {
    dispatch({ type: 'sync_project', projectId, projectName });
  }, [projectId, projectName]);

  const openInstallDialog = useCallback(() => dispatch({ type: 'open' }), []);
  const closeInstallDialog = useCallback(() => dispatch({ type: 'close' }), []);
  const startEmptyLibraryHandoff = useCallback((source: ProjectEmptyLibrarySource) => {
    dispatch({ type: 'start_add_handoff', source });
  }, []);
  const completeEmptyLibraryHandoff = useCallback(
    (args: {
      handoffToken: number;
      projectId: string;
      addedSkills: readonly Pick<SkillSummaryDto, 'id'>[];
      installedIds?: ReadonlySet<string>;
    }) => {
      dispatch({ type: 'complete_add_handoff', ...args });
    },
    [],
  );
  const cancelEmptyLibraryHandoff = useCallback(
    (handoffToken: number, reopenInstallDialog = false) => {
      dispatch({ type: 'cancel_add_handoff', handoffToken, reopenInstallDialog });
    },
    [],
  );
  const toggleSkillSelection = useCallback((skillId: string) => {
    dispatch({ type: 'toggle_skill', skillId });
  }, []);
  const setSkillsSelected = useCallback((skillIds: readonly string[], selected: boolean) => {
    dispatch({ type: 'set_skills_selected', skillIds, selected });
  }, []);
  const clearSkillSelection = useCallback(() => {
    dispatch({ type: 'clear_selection' });
  }, []);

  return {
    state,
    openInstallDialog,
    closeInstallDialog,
    startEmptyLibraryHandoff,
    completeEmptyLibraryHandoff,
    cancelEmptyLibraryHandoff,
    toggleSkillSelection,
    setSkillsSelected,
    clearSkillSelection,
  };
}

export interface ProjectSkillInstallFlowDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectName: string;
  librarySkills: readonly SkillSummaryDto[];
  libraryTargets?: readonly SkillClientDto[];
  selectedTargetClientId?: string;
  onTargetClientIdChange?: (targetClientId: string) => void;
  libraryLoading: boolean;
  librarySearch: string;
  onLibrarySearchChange: (value: string) => void;
  installedIds: ReadonlySet<string>;
  selectedSkillIds: readonly string[];
  returnedSkillIds?: readonly string[];
  installingId: string | null;
  gitExcludePresentation: ProjectGitExcludePresentation;
  lastGitExcludeOutcome?: ProjectGitExcludePresentation | null;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onToggleSkillSelection: (skillId: string) => void;
  onSetSkillsSelected?: (skillIds: readonly string[], selected: boolean) => void;
  onInstallSkill: (skill: SkillSummaryDto) => void;
  onInstallSelected?: (skills: SkillSummaryDto[]) => void;
  onStartEmptyLibraryAdd: (handoff: Omit<ProjectInstallHandoffContext, 'handoffToken'>) => void;
}

/** Render grouped project skill install dialog with collapsible tri-state sections and target selector */
export function ProjectSkillInstallFlowDialog({
  open,
  onOpenChange,
  projectId,
  projectName,
  librarySkills,
  libraryTargets = [],
  selectedTargetClientId = 'shared',
  onTargetClientIdChange,
  libraryLoading,
  librarySearch,
  onLibrarySearchChange,
  installedIds,
  selectedSkillIds,
  returnedSkillIds = [],
  installingId,
  gitExcludePresentation,
  lastGitExcludeOutcome = null,
  returnFocusRef,
  onToggleSkillSelection,
  onSetSkillsSelected,
  onInstallSkill,
  onInstallSelected,
  onStartEmptyLibraryAdd,
}: ProjectSkillInstallFlowDialogProps) {
  const { t } = useI18n();
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const isEmptyLibrary = !libraryLoading && librarySkills.length === 0;
  const selectedSet = useMemo(() => new Set(selectedSkillIds), [selectedSkillIds]);
  const returnedSet = useMemo(() => new Set(returnedSkillIds), [returnedSkillIds]);

  const orderedVisibleSkills = useMemo(() => {
    const query = librarySearch.trim().toLowerCase();
    const matched = query
      ? librarySkills.filter((skill) =>
          [skill.displayName, skill.dirName, skill.description, skill.variantNote ?? ''].some(
            (part) => part.toLowerCase().includes(query),
          ),
        )
      : [...librarySkills];

    if (returnedSet.size === 0) return matched;
    return matched.sort((a, b) => {
      const aRet = returnedSet.has(a.id) ? 0 : 1;
      const bRet = returnedSet.has(b.id) ? 0 : 1;
      return aRet - bRet;
    });
  }, [librarySearch, librarySkills, returnedSet]);

  const partitions = useMemo(
    () => partitionSkillsByRepo(orderedVisibleSkills),
    [orderedVisibleSkills],
  );

  const projectTargetOptions = useMemo(() => {
    const opts: Array<{ id: string; label: string }> = [
      { id: 'shared', label: t('skills.project.installTargetDefault') },
    ];
    const seen = new Set<string>(['.agents/skills']);
    for (const target of libraryTargets) {
      if (target.targetKind !== 'client') continue;
      const rel = target.projectRelDir?.trim();
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      opts.push({ id: target.id, label: `${rel} (${target.displayName})` });
    }
    return opts;
  }, [libraryTargets, t]);

  const selectedInstallableSkills = useMemo(
    () => librarySkills.filter((s) => selectedSet.has(s.id) && !installedIds.has(s.id)),
    [installedIds, librarySkills, selectedSet],
  );

  const handleToggleGroupSkills = (groupSkills: readonly SkillSummaryDto[]) => {
    const installableIds = groupSkills
      .filter((skill) => !installedIds.has(skill.id))
      .map((skill) => skill.id);
    if (installableIds.length === 0) return;
    const allSelected = installableIds.every((id) => selectedSet.has(id));
    if (onSetSkillsSelected) {
      onSetSkillsSelected(installableIds, !allSelected);
      return;
    }
    for (const id of installableIds) {
      if (allSelected ? selectedSet.has(id) : !selectedSet.has(id)) {
        onToggleSkillSelection(id);
      }
    }
  };

  const renderSkillRow = (skill: SkillSummaryDto) => {
    const title = resolveSkillTitle(skill);
    const installed = installedIds.has(skill.id);
    const checked = selectedSet.has(skill.id);
    const busy = installingId === skill.id;
    const isNewlyReturned = returnedSet.has(skill.id);
    const rowInteractive = Boolean(onInstallSelected) && !installed && installingId === null;

    return (
      <div
        key={skill.id}
        data-skill-id={skill.id}
        data-preselected={checked ? 'true' : 'false'}
        onClick={() => {
          if (rowInteractive) onToggleSkillSelection(skill.id);
        }}
        className={cn(
          'flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 transition-colors',
          rowInteractive && 'cursor-pointer hover:bg-surface-hover/65',
          isNewlyReturned && 'bg-emerald-500/5',
          installed && 'opacity-75',
        )}
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          {onInstallSelected && (
            <Checkbox
              checked={checked}
              disabled={installed || installingId !== null}
              onClick={(e) => e.stopPropagation()}
              onCheckedChange={() => onToggleSkillSelection(skill.id)}
              aria-label={t('skills.project.selectSkillForProjectAria', {
                name: title,
                project: projectName,
              })}
              className="mt-0.5 shrink-0 rounded-[5px]"
            />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate font-sans text-[0.8125rem] font-medium text-foreground">
                {title}
              </span>
              {skill.variantNote && (
                <Badge variant="outline" className={cn(BADGE_CLS, 'text-ink-2')}>
                  {skill.variantNote}
                </Badge>
              )}
              {installed && (
                <Badge
                  variant="outline"
                  data-project-install-installed-badge={skill.id}
                  className={INSTALLED_BADGE_CLS}
                >
                  {t('skills.project.installedToProjectBadge')}
                </Badge>
              )}
            </div>
            <AccessibleLineSummary
              text={skill.description}
              fallbackText={t('skills.common.noDescription')}
            />
          </div>
        </div>
        <div onClick={(e) => e.stopPropagation()} className="shrink-0">
          <DirectionalActionButton
            intent="install_to_project"
            variant={installed ? 'outline' : 'default'}
            disabled={installed || installingId !== null}
            label={
              busy
                ? t('skills.project.installingAction')
                : t('skills.project.installToProjectAction', {
                    project: projectName,
                  })
            }
            onClick={() => onInstallSkill(skill)}
          />
        </div>
      </div>
    );
  };

  const renderGroupSection = (params: {
    groupKey: string;
    label: string;
    sourceUrl: string | null;
    standalone?: boolean;
    skills: readonly SkillSummaryDto[];
  }) => {
    const { groupKey, label, sourceUrl, standalone = false, skills } = params;
    const collapsed = collapsedGroups.has(groupKey);
    const installable = skills.filter((s) => !installedIds.has(s.id));
    const selectedInGroup = installable.filter((s) => selectedSet.has(s.id)).length;
    const checkedState: TriStateChecked =
      installable.length > 0 && selectedInGroup === installable.length
        ? true
        : selectedInGroup > 0
          ? 'indeterminate'
          : false;

    return (
      <div
        key={groupKey}
        data-install-modal-group={groupKey}
        className="overflow-hidden rounded-[9px] border border-border bg-white shadow-none dark:bg-card"
      >
        <div
          data-install-modal-group-header={groupKey}
          className="flex min-h-[38px] items-center justify-between gap-2 px-3 py-1.5"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {onInstallSelected ? (
              <TriStateCheckbox
                checked={checkedState}
                disabled={installable.length === 0 || installingId !== null}
                data-install-modal-group-checkbox={groupKey}
                aria-label={t('skills.group.selectAllAria', { group: label })}
                onCheckedChange={() => handleToggleGroupSkills(skills)}
              />
            ) : null}
            <button
              type="button"
              aria-expanded={!collapsed}
              data-install-modal-group-toggle={groupKey}
              onClick={() => setCollapsedGroups((prev) => toggleSelectionSet(prev, groupKey))}
              className="inline-flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[5px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
            >
              <CaretRight
                aria-hidden="true"
                className={cn(
                  'size-3.5 shrink-0 text-ink-3 transition-transform duration-150',
                  !collapsed && 'rotate-90',
                )}
              />
              {sourceUrl ? (
                <SkillIcon sourceUrl={sourceUrl} className="size-4.5 rounded-[4px]" />
              ) : null}
              <span
                className={cn(
                  'truncate text-[0.78125rem] font-semibold',
                  standalone ? 'text-ink-2' : 'font-mono text-foreground',
                )}
              >
                {label}
              </span>
              <span className="shrink-0 text-[0.71875rem] tabular-nums text-ink-3">
                {skills.length}
              </span>
              {selectedInGroup > 0 && selectedInGroup < installable.length ? (
                <span className="shrink-0 rounded-[5px] border border-border bg-card-subtle px-1.5 py-[1px] text-[10.5px] font-medium leading-tight tabular-nums text-ink-2">
                  {t('skills.group.partialSelected', {
                    selected: selectedInGroup,
                    total: installable.length,
                  })}
                </span>
              ) : null}
            </button>
          </div>
        </div>
        {!collapsed ? (
          <div className="divide-y divide-border border-t border-border bg-card">
            {skills.map(renderSkillRow)}
          </div>
        ) : null}
      </div>
    );
  };

  const activeGitNotice = lastGitExcludeOutcome ?? gitExcludePresentation;

  const footer = (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-8 rounded-[8px] px-3 text-[0.78125rem]"
        onClick={() => onOpenChange(false)}
      >
        {t('common.close')}
      </Button>
      {!isEmptyLibrary && onInstallSelected && selectedInstallableSkills.length > 0 && (
        <Button
          type="button"
          size="sm"
          disabled={installingId !== null}
          className="h-8 whitespace-nowrap rounded-[8px] px-3 text-[0.78125rem]"
          onClick={() => onInstallSelected(selectedInstallableSkills)}
        >
          <ArrowSquareIn className="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {t('skills.project.installSelectedToProject', {
              count: selectedInstallableSkills.length,
              project: projectName,
            })}
          </span>
        </Button>
      )}
    </>
  );

  return (
    <StableActionDialogShell
      open={open}
      onOpenChange={onOpenChange}
      title={t('skills.project.installModalTitle', { project: projectName })}
      returnFocusRef={returnFocusRef}
      footer={footer}
    >
      <div className="space-y-3">
        <ProjectGitExcludeNotice presentation={activeGitNotice} />

        {returnedSet.size > 0 && !isEmptyLibrary && (
          <div
            role="status"
            data-testid="project-install-return-banner"
            className="rounded-[8px] border border-emerald-500/30 bg-emerald-500/8 px-3 py-2 text-[0.75rem]"
          >
            <div className="font-medium text-foreground">
              {t('skills.project.returnBannerTitle', { project: projectName })}
            </div>
            <p className="mt-0.5 text-[0.71875rem] text-ink-2">
              {t('skills.project.returnBannerDesc', { count: returnedSet.size })}
            </p>
          </div>
        )}

        {isEmptyLibrary ? (
          <div
            data-testid="project-install-empty-library"
            className="flex flex-col items-center justify-center gap-3 rounded-[10px] border border-dashed border-border bg-card-subtle/50 px-5 py-8 text-center"
          >
            <div className="space-y-1">
              <div className="font-sans text-[0.875rem] font-semibold text-foreground">
                {t('skills.project.emptyLibraryTitle')}
              </div>
              <p className="mx-auto max-w-[380px] font-sans text-[0.75rem] leading-relaxed text-ink-3">
                {t('skills.project.emptyLibraryDesc', { project: projectName })}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                className="h-8 whitespace-nowrap rounded-[8px] px-3 text-[0.78125rem]"
                onClick={() =>
                  onStartEmptyLibraryAdd({
                    projectId,
                    projectName,
                    source: 'local',
                  })
                }
              >
                <FolderOpen className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{t('skills.project.emptyLibraryFromLocal')}</span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 whitespace-nowrap rounded-[8px] px-3 text-[0.78125rem]"
                onClick={() =>
                  onStartEmptyLibraryAdd({
                    projectId,
                    projectName,
                    source: 'git',
                  })
                }
              >
                <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{t('skills.project.emptyLibraryFromGitHub')}</span>
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-[12rem] flex-1">
                <SkillSearchInput
                  value={librarySearch}
                  onValueChange={onLibrarySearchChange}
                  clearable={false}
                  placeholder={t('skills.project.installModalSearchPlaceholder')}
                  className={FIELD_INPUT_CLS}
                />
              </div>
              {onTargetClientIdChange ? (
                <div className="inline-flex shrink-0 items-center gap-1.5 text-[0.71875rem] text-ink-2">
                  <span className="shrink-0">{t('skills.project.installTargetLabel')}</span>
                  <Select
                    value={selectedTargetClientId}
                    disabled={installingId !== null}
                    onValueChange={onTargetClientIdChange}
                  >
                    <SelectTrigger
                      data-project-install-target-select="true"
                      className="h-8 max-w-[13.5rem] rounded-[8px] px-2.5 font-mono text-[0.71875rem]"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {projectTargetOptions.map((opt) => (
                        <SelectItem
                          key={opt.id}
                          value={opt.id}
                          className="font-mono text-[0.71875rem]"
                        >
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : null}
            </div>

            {libraryLoading ? (
              <div className="rounded-[8px] border border-border bg-card px-4 py-8 text-center text-[0.8125rem] text-ink-3">
                {t('skills.common.loading')}
              </div>
            ) : orderedVisibleSkills.length === 0 ? (
              <div className="rounded-[8px] border border-border bg-card px-4 py-8 text-center text-[0.8125rem] text-ink-3">
                {t('skills.project.installModalNoMatch')}
              </div>
            ) : partitions.hasRepoGroups ? (
              <div data-install-modal-grouped="true" className="flex flex-col gap-2">
                {partitions.repoGroups.map((group) =>
                  renderGroupSection({
                    groupKey: group.key,
                    label: group.label,
                    sourceUrl: group.sourceUrl,
                    skills: group.skills,
                  }),
                )}
                {partitions.standaloneSkills.length > 0
                  ? renderGroupSection({
                      groupKey: 'standalone',
                      label: t('skills.library.standaloneSection'),
                      sourceUrl: null,
                      standalone: true,
                      skills: partitions.standaloneSkills,
                    })
                  : null}
              </div>
            ) : (
              <div className="divide-y divide-border rounded-[8px] border border-border bg-card">
                {orderedVisibleSkills.map(renderSkillRow)}
              </div>
            )}
          </>
        )}
      </div>
    </StableActionDialogShell>
  );
}
