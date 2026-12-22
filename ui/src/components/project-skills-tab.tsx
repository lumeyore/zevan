import { LinkSimple } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import {
  ProjectSkillsAdoptConflictDialog,
  ProjectSkillsBulkRemoveDialog,
  ProjectSkillsPreviewDialog,
} from '@/components/project-skills-dialogs';
import { ProjectSkillsToolbar } from '@/components/project-skills-toolbar';
import {
  ProjectSkillInstallFlowDialog,
  ProjectSkillsCatalog,
  useProjectSkillsController,
} from '@/components/projects';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { ProjectSkillsResponse, SkillSummaryDto } from '@/lib/generated';

export interface ProjectExternalSkillPreview {
  dirName: string;
  displayName: string;
  description: string;
  path: string;
  targetName: string;
  sourceClientId?: string | null;
  hasLibraryConflict?: boolean;
  librarySkillId?: string | null;
  librarySkillNote?: string | null;
}

export interface ProjectAddSkillReturnResult {
  projectId: string;
  addedSkills: SkillSummaryDto[];
  preselectedSkillIds: string[];
}

export interface ProjectEmptyLibraryAddModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultTab: 'local' | 'git';
  projectContext: { projectId: string; projectName: string };
  onAddedForProjectReturn: (result: ProjectAddSkillReturnResult) => void;
  onCancelProjectReturn: (originProjectId: string) => void;
  returnFocusTo: () => HTMLElement | null;
}

export interface ProjectSkillsTabProps {
  projectId: string;
  projectName: string;
  refreshTrigger?: number;
  initialData?: ProjectSkillsResponse | null;
  onSkillsCountChange?: (count: number) => void;
  onOpenLibrarySkill?: (skillId: string) => void;
  onOpenExternalSkillPreview?: (preview: ProjectExternalSkillPreview) => void;
  onOpenSkillsSettings?: () => void;
  renderAddSkillModal?: (props: ProjectEmptyLibraryAddModalProps) => ReactNode;
  onChanged?: () => void;
}

const ROW_BTN_CLS = 'h-7 rounded-[7px] px-2.5 text-[0.75rem]';
const CARD_PANEL_CLS = 'rounded-[10px] border border-border bg-card';
const EMPTY_BOX_CLS = 'px-4 py-8 text-center text-[0.8125rem] text-ink-3';

/** Project Skills tab with Skill Library parity: grouping, Card/List view, Scheme B bulk, and grouped install modal */
export function ProjectSkillsTab({
  projectId,
  projectName,
  refreshTrigger = 0,
  initialData = null,
  onSkillsCountChange,
  onOpenLibrarySkill,
  onOpenExternalSkillPreview,
  onOpenSkillsSettings,
  renderAddSkillModal,
  onChanged,
}: ProjectSkillsTabProps) {
  const c = useProjectSkillsController({
    projectId,
    projectName,
    refreshTrigger,
    initialData,
    onSkillsCountChange,
    onOpenLibrarySkill,
    onOpenExternalSkillPreview,
    onChanged,
  });
  const { t } = c;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        data-project-skills-scroll="true"
        className="zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)] p-0"
      >
        <div className="bg-[var(--zv-canvas)] px-6 pt-2.5 pb-1.5">
          <ProjectSkillsToolbar
            primarySkillsDir={c.data?.primarySkillsDir}
            gitExclude={c.gitExclude}
            isGitRepo={c.isGitRepo}
            hasEntries={c.entries.length > 0}
            searchQuery={c.searchQuery}
            bulkMode={c.bulkMode}
            visibleCount={c.filteredEntries.length}
            allVisibleSelected={c.allVisibleSelected}
            selectedCount={c.selectedEntries.length}
            visibleUnimportedCount={c.visibleUnimportedEntries.length}
            allVisibleUnimportedSelected={c.allVisibleUnimportedSelected}
            selectedUnimportedCount={c.selectedUnimportedEntries.length}
            selectedRemovableCount={c.removableEntries.length}
            bulkBusy={c.busyKey === '__bulk_adopt__' || c.busyKey === '__bulk_remove__'}
            groupBySkill={c.groupBySkill}
            viewMode={c.viewMode}
            installButtonRef={c.installTriggerRef}
            onOpenPrimaryDir={() => {
              if (c.data?.primarySkillsDir) void c.openDir(c.data.primarySkillsDir);
            }}
            onOpenSkillsSettings={onOpenSkillsSettings}
            onOpenInstallModal={() => void c.handleOpenInstallModal()}
            onSearchChange={c.setSearchQuery}
            onToggleBulkMode={() =>
              c.setBulkMode((prev) => {
                if (prev) c.setSelectedPaths(new Set());
                return !prev;
              })
            }
            onToggleSelectAll={() =>
              c.setSelectedPaths(
                c.allVisibleSelected
                  ? new Set()
                  : new Set(c.filteredEntries.map((entry) => entry.path)),
              )
            }
            onSelectAllUnimported={() =>
              c.setSelectedPaths(new Set(c.visibleUnimportedEntries.map((entry) => entry.path)))
            }
            onBulkAdopt={c.handleBulkAdopt}
            onRequestBulkRemove={() => c.setBulkRemoveOpen(true)}
            onToggleGroupBySkill={c.toggleGroupBySkill}
            onViewModeChange={c.changeViewMode}
          />
        </div>

        <div className="space-y-3 px-6 pt-2 pb-6">
          {c.data?.junctionRedirection && (
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-[8px] border border-amber-500/25 bg-amber-500/8 px-3 py-2 text-[0.75rem] text-foreground"
            >
              <LinkSimple className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden="true" />
              <div className="min-w-0 leading-relaxed">
                <Badge
                  variant="outline"
                  className="mr-2 rounded-[5px] border-amber-500/30 bg-amber-500/10 text-[0.6875rem] text-amber-700 dark:text-amber-300"
                >
                  {t('skills.project.junctionBadge')}
                </Badge>
                <span>
                  {c.junctionInfo
                    ? t('skills.project.junctionNotice', c.junctionInfo)
                    : t('skills.project.junctionNoticeGeneric', {
                        path: c.data.junctionRedirection,
                      })}
                </span>
              </div>
            </div>
          )}

          {c.loadError ? (
            <div className="rounded-[10px] border border-destructive/30 bg-destructive/5 px-4 py-3 text-[0.8125rem] text-destructive">
              {t('skills.project.loadFailed')}: {c.loadError}
            </div>
          ) : c.loading && c.entries.length === 0 ? (
            <div className={`${CARD_PANEL_CLS} ${EMPTY_BOX_CLS}`}>{t('skills.common.loading')}</div>
          ) : c.entries.length === 0 ? (
            <div className="rounded-[10px] border border-dashed border-border bg-card/50 px-5 py-10 text-center">
              <div className="text-[0.875rem] font-medium text-foreground">
                {t('skills.project.emptyTitle')}
              </div>
              <p className="mx-auto mt-1 max-w-[440px] text-[0.78125rem] text-ink-3">
                {t('skills.project.emptyDesc')}
              </p>
            </div>
          ) : c.filteredEntries.length === 0 ? (
            <div className={`${CARD_PANEL_CLS} ${EMPTY_BOX_CLS} space-y-2`}>
              <div>{t('skills.project.searchNoMatch')}</div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={ROW_BTN_CLS}
                onClick={() => c.setSearchQuery('')}
              >
                {t('skills.local.clearSearch')}
              </Button>
            </div>
          ) : (
            <ProjectSkillsCatalog
              entries={c.filteredEntries}
              partitions={c.partitions}
              groupBySkill={c.groupBySkill}
              viewMode={c.viewMode}
              projectId={projectId}
              isGitRepo={c.isGitRepo}
              libraryContentHashes={c.libraryContentHashes}
              librarySourceRefs={c.librarySourceRefs}
              libraryLogoIds={c.libraryLogoIds}
              bulkMode={c.bulkMode}
              selectedPaths={c.selectedPaths}
              collapsedGroups={c.collapsedGroups}
              busyKey={c.busyKey}
              onToggleCollapse={c.toggleCollapseGroup}
              onToggleSelect={(path, checked) =>
                c.setSelectedPaths((prev) => {
                  const next = new Set(prev);
                  if (checked) next.add(path);
                  else next.delete(path);
                  return next;
                })
              }
              onToggleSelectGroup={(paths, selectAll) =>
                c.setSelectedPaths((prev) => {
                  const next = new Set(prev);
                  for (const path of paths) {
                    if (selectAll) next.add(path);
                    else next.delete(path);
                  }
                  return next;
                })
              }
              onViewDetails={(target) => void c.handleViewDetails(target)}
              onOpenDirectory={(path) => void c.openDir(path, true)}
              onImportToLibrary={(target) => c.handleEntryAction(target, 'adopt')}
              onSync={(target) => c.handleEntryAction(target, 'sync')}
              onRepair={(target) => c.handleEntryAction(target, 'repair')}
              onRemove={(target) => c.setConfirmAction({ kind: 'remove', entry: target })}
            />
          )}
        </div>
      </div>

      <ProjectSkillInstallFlowDialog
        open={c.installFlow.state.phase === 'open'}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            c.installFlow.closeInstallDialog();
            c.setLastGitExcludeOutcome(null);
          }
        }}
        projectId={projectId}
        projectName={projectName}
        librarySkills={c.librarySkills}
        libraryTargets={c.libraryTargets}
        selectedTargetClientId={c.installTargetClientId}
        onTargetClientIdChange={c.setInstallTargetClientId}
        libraryLoading={c.libraryLoading}
        librarySearch={c.librarySearch}
        onLibrarySearchChange={c.setLibrarySearch}
        installedIds={c.installedIds}
        selectedSkillIds={c.installFlow.state.selectedSkillIds}
        returnedSkillIds={c.installFlow.state.returnedSkillIds}
        installingId={c.installingId}
        gitExcludePresentation={c.preInstallGitPresentation}
        lastGitExcludeOutcome={c.lastGitExcludeOutcome}
        returnFocusRef={c.installTriggerRef}
        onToggleSkillSelection={c.installFlow.toggleSkillSelection}
        onSetSkillsSelected={c.installFlow.setSkillsSelected}
        onInstallSkill={(skill) => void c.executeSingleInstall(skill, false)}
        onInstallSelected={(skills) => void c.handleInstallSelectedSkills(skills)}
        onStartEmptyLibraryAdd={(handoff) => c.installFlow.startEmptyLibraryHandoff(handoff.source)}
      />

      {renderAddSkillModal?.({
        open: c.installFlow.state.phase === 'awaiting_add',
        onOpenChange: (nextOpen) => {
          if (!nextOpen && c.installFlow.state.phase === 'awaiting_add') {
            c.handleCancelProjectReturn();
          }
        },
        defaultTab: c.installFlow.state.handoff?.source ?? 'local',
        projectContext: { projectId, projectName },
        onAddedForProjectReturn: c.handleAddedForProjectReturn,
        onCancelProjectReturn: c.handleCancelProjectReturn,
        returnFocusTo: () => c.installTriggerRef.current,
      })}

      <ProjectSkillsAdoptConflictDialog
        conflict={c.adoptConflict}
        projectName={projectName}
        busy={c.busyKey === '__adopt__'}
        onNoteChange={(note) => c.setAdoptConflict((prev) => (prev ? { ...prev, note } : null))}
        onClose={() => c.setAdoptConflict(null)}
        onConfirm={() => {
          if (!c.adoptConflict) return;
          c.runDirectAdopt(c.adoptConflict.entry, c.adoptConflict.note.trim() || projectName);
        }}
      />

      <ProjectSkillsPreviewDialog preview={c.preview} onClose={() => c.setPreview(null)} />

      <ProjectSkillsBulkRemoveDialog
        open={c.bulkRemoveOpen}
        projectName={projectName}
        managedEntries={c.removalBuckets.managed}
        localEntries={c.removalBuckets.local}
        busy={c.busyKey === '__bulk_remove__'}
        onOpenChange={c.setBulkRemoveOpen}
        onConfirm={c.handleConfirmBulkRemove}
      />

      <ConfirmDialog
        open={c.confirmSpec !== null}
        onOpenChange={(open: boolean) => !open && c.setConfirmAction(null)}
        title={c.confirmSpec?.title ?? ''}
        description={c.confirmSpec?.description ?? ''}
        confirmText={c.confirmSpec?.confirmText ?? ''}
        destructive={c.confirmSpec?.destructive}
        hideConfirm={c.isGitTrackedOverwrite}
        busy={c.confirmSpec?.busy}
        onConfirm={c.handleConfirm}
      />
    </div>
  );
}
