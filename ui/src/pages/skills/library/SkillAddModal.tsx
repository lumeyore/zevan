import {
  DownloadSimple,
  Export,
  FolderOpen,
  GitBranch,
  Info,
  Plus,
  WarningCircle,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { FieldError } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { getErrorMessage } from '@/lib/format';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { parseCommaTags } from '@/lib/skill-boundary';
import {
  cancelSkillImportStaging,
  createBlankSkill,
  inspectGitSkills,
  listSkills,
  type SkillClientDto,
  type SkillImportInspectionDto,
  type SkillSummaryDto,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  buildCandidateCommitSelections,
  type CandidateDraft,
  createCandidateDraft,
  SkillAddInspectionStage,
  type SkillAddLockedSource,
} from './SkillAddInspectionStage';
import {
  type BlankFormState,
  INITIAL_BLANK_FORM,
  SkillAddBlankPane,
  SkillAddGitPane,
  SkillAddLocalPane,
} from './SkillAddPanes';
import type { SkillInstallProjectTarget } from './SkillInstallTargetPicker';
import {
  captureActiveTrigger,
  resolveProjectReturnGuard,
  restoreFocusToTrigger,
  validateBlankSkillForm,
} from './skill-add-helpers';
import { useGitSourceRecognize } from './use-git-source-recognize';
import { useLocalSkillImport } from './use-local-skill-import';
import { useSkillAddInstall } from './use-skill-add-install';
import './skill-flow.css';

export type { SkillAddLockedSource };
export type SkillAddTab = 'git' | 'local' | 'blank';

export interface SkillAddProjectContext {
  projectId: string;
  projectName: string;
}

export interface SkillAddProjectReturnResult {
  projectId: string;
  addedSkills: SkillSummaryDto[];
  preselectedSkillIds: string[];
}

export interface SkillAddModalProps {
  initialInspection?: SkillImportInspectionDto;
  lockedSource?: SkillAddLockedSource;
  /** Keep externally owned staging intact when closing/canceling (e.g. MarketSkillDetailView). */
  preserveStagingOnCancel?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultTab?: SkillAddTab;
  onImported?: (skills: SkillSummaryDto[], committedStagingId?: string) => void;
  onBusyChange?: (busy: boolean) => void;
  onCreatedBlank?: (skill: SkillSummaryDto) => void;
  /** Optional preloaded library folder names for live duplicate checks in Blank mode. */
  existingDirNames?: readonly string[];
  /** Optional library root directory shown in live path preview for Blank mode. */
  storeDir?: string | null;
  /** Optional preloaded clients for post-preview install target selection. */
  clients?: readonly SkillClientDto[];
  /** Optional preloaded projects for post-preview install target selection. */
  projects?: readonly SkillInstallProjectTarget[];
  /** Optional originating project context for scenario 27 empty-library return flow. */
  projectContext?: SkillAddProjectContext | null;
  /** Fires after adding skills when opened from a project empty-library prompt and project has not switched. */
  onAddedForProjectReturn?: (result: SkillAddProjectReturnResult) => void;
  /** Fires when user cancels a project-context add modal without installing. */
  onCancelProjectReturn?: (originProjectId: string) => void;
  /** Debounce delay (ms) before Git source auto-preview fires after typing/pasting. */
  gitAutoInspectDelayMs?: number;
  /** Optional explicit trigger element to restore keyboard focus on dialog close. */
  returnFocusTo?: HTMLElement | (() => HTMLElement | null) | null;
}

const TAB_META = [
  { id: 'git' as const, labelKey: 'skills.add.tabGit' as const, Icon: GitBranch },
  { id: 'local' as const, labelKey: 'skills.common.localImport' as const, Icon: FolderOpen },
  { id: 'blank' as const, labelKey: 'skills.add.tabBlank' as const, Icon: Plus },
];

const DEFAULT_GIT_AUTO_INSPECT_MS = 450;

/** Fixed-header three-source Add Skill modal with auto-preview, direct target install, and project return callbacks. */
export function SkillAddModal({
  open,
  onOpenChange,
  defaultTab = 'git',
  initialInspection,
  lockedSource,
  preserveStagingOnCancel = false,
  onImported,
  onBusyChange,
  onCreatedBlank,
  existingDirNames: existingDirNamesProp,
  storeDir: storeDirProp,
  clients: clientsProp,
  projects: projectsProp,
  projectContext = null,
  onAddedForProjectReturn,
  onCancelProjectReturn,
  gitAutoInspectDelayMs = DEFAULT_GIT_AUTO_INSPECT_MS,
  returnFocusTo,
}: SkillAddModalProps) {
  const { t } = useI18n();

  const [tab, setTab] = useState<SkillAddTab>(defaultTab);
  const [gitSource, setGitSource] = useState('');
  const [localDirPath, setLocalDirPath] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [inspection, setInspection] = useState<SkillImportInspectionDto | null>(null);
  const [drafts, setDrafts] = useState<Record<string, CandidateDraft>>({});
  const [securityAck, setSecurityAck] = useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);

  const [blankForm, setBlankForm] = useState<BlankFormState>(INITIAL_BLANK_FORM);
  const [blankMoreOpen, setBlankMoreOpen] = useState(false);
  const [blankError, setBlankError] = useState<string | null>(null);
  const [loadedDirNames, setLoadedDirNames] = useState<string[]>([]);
  const [loadedStoreDir, setLoadedStoreDir] = useState<string | null>(null);
  const [boundProject, setBoundProject] = useState<SkillAddProjectContext | null>(null);

  const isMounted = useIsMounted();
  const openRef = useRef(open);
  openRef.current = open;
  const projectContextRef = useRef(projectContext);
  projectContextRef.current = projectContext;
  const inspectSeqRef = useRef(0);
  const triggerRef = useRef<HTMLElement | null>(null);
  const completedRef = useRef(false);
  const uncommittedStagingIdRef = useRef<string | null>(null);
  const externallyOwnedStagingIdRef = useRef<string | null>(null);
  const isLockedMarket = Boolean(initialInspection);

  const discardUncommittedStaging = useCallback((preserveStagingId?: string) => {
    const pendingId = uncommittedStagingIdRef.current;
    if (!pendingId || pendingId === preserveStagingId) return;
    uncommittedStagingIdRef.current = null;
    if (pendingId === externallyOwnedStagingIdRef.current) return;
    void cancelSkillImportStaging(pendingId);
  }, []);

  const handleImported = useCallback(
    (skills: SkillSummaryDto[]) => {
      const committedStagingId = uncommittedStagingIdRef.current ?? undefined;
      uncommittedStagingIdRef.current = null;
      externallyOwnedStagingIdRef.current = null;
      onImported?.(skills, committedStagingId);
    },
    [onImported],
  );

  const projectReturnGuard = useMemo(
    () =>
      resolveProjectReturnGuard(boundProject?.projectId ?? null, projectContext?.projectId ?? null),
    [boundProject?.projectId, projectContext?.projectId],
  );

  const finishAndClose = useCallback(
    (skills: SkillSummaryDto[]) => {
      completedRef.current = true;
      if (projectReturnGuard.canReturnToProject && projectReturnGuard.targetProjectId) {
        onAddedForProjectReturn?.({
          projectId: projectReturnGuard.targetProjectId,
          addedSkills: skills,
          preselectedSkillIds: skills.map((item) => item.id),
        });
      }
      onOpenChange(false);
      restoreFocusToTrigger(returnFocusTo, triggerRef.current);
    },
    [onAddedForProjectReturn, onOpenChange, projectReturnGuard, returnFocusTo],
  );

  const installCtrl = useSkillAddInstall({
    open,
    inspection,
    clientsProp,
    projectsProp,
    canReturnToProject: projectReturnGuard.canReturnToProject,
    committing,
    setCommitting,
    setSourceError,
    onImported: handleImported,
    onAllFinished: finishAndClose,
  });

  const seedInspectionDrafts = useCallback(
    (result: SkillImportInspectionDto, externallyOwned = false) => {
      discardUncommittedStaging(result.stagingId);
      uncommittedStagingIdRef.current = result.stagingId;
      externallyOwnedStagingIdRef.current = externallyOwned ? result.stagingId : null;
      const nextDrafts: Record<string, CandidateDraft> = {};
      for (const candidate of result.candidates) {
        nextDrafts[candidate.subpath] = createCandidateDraft(candidate.dirName);
      }
      setInspection(result);
      setDrafts(nextDrafts);
      setSecurityAck(false);
      setSourceError(null);
      installCtrl.resetInstallState();
    },
    [discardUncommittedStaging, installCtrl.resetInstallState],
  );

  const runInspect = useCallback(
    async (loader: () => Promise<SkillImportInspectionDto>) => {
      const seq = ++inspectSeqRef.current;
      setInspecting(true);
      setSourceError(null);
      try {
        const result = await loader();
        if (!isMounted() || !openRef.current || seq !== inspectSeqRef.current) {
          if (result?.stagingId) void cancelSkillImportStaging(result.stagingId);
          return;
        }
        seedInspectionDrafts(result);
      } catch (err) {
        if (!isMounted() || !openRef.current || seq !== inspectSeqRef.current) return;
        setSourceError(getErrorMessage(err));
      } finally {
        if (isMounted() && seq === inspectSeqRef.current) setInspecting(false);
      }
    },
    [isMounted, seedInspectionDrafts],
  );

  const gitRecognize = useGitSourceRecognize({
    open,
    active: tab === 'git',
    gitSource,
    hasInspection: Boolean(inspection),
    autoInspectDelayMs: gitAutoInspectDelayMs,
    onInspectSource: (normalizedSource) =>
      runInspect(() => inspectGitSkills({ source: normalizedSource })),
  });

  const localImport = useLocalSkillImport({
    localDirPath,
    setLocalDirPath,
    inspecting,
    openRef,
    inspectSeqRef,
    isMounted,
    setSourceError,
    runInspect,
    t,
  });

  const resetInspectState = useCallback(
    (preserveStagingId?: string) => {
      discardUncommittedStaging(preserveStagingId);
      gitRecognize.cancel();
      inspectSeqRef.current += 1;
      setInspection(null);
      setDrafts({});
      setSecurityAck(false);
      setSourceError(null);
      setBlankError(null);
      installCtrl.resetInstallState();
    },
    [discardUncommittedStaging, gitRecognize.cancel, installCtrl.resetInstallState],
  );

  useEffect(() => {
    if (!open) {
      discardUncommittedStaging();
      externallyOwnedStagingIdRef.current = null;
      gitRecognize.cancel();
      inspectSeqRef.current += 1;
      localImport.resetPicking();
      return;
    }
    triggerRef.current = captureActiveTrigger();
    completedRef.current = false;
    localImport.resetPicking();
    setTab(defaultTab);
    setGitSource('');
    setLocalDirPath('');
    setInspecting(false);
    setCommitting(false);
    setBlankForm(INITIAL_BLANK_FORM);
    setBlankMoreOpen(false);
    setBoundProject(projectContextRef.current ? { ...projectContextRef.current } : null);
    resetInspectState(initialInspection?.stagingId);
    if (initialInspection) seedInspectionDrafts(initialInspection, preserveStagingOnCancel);
  }, [
    open,
    defaultTab,
    discardUncommittedStaging,
    resetInspectState,
    gitRecognize.cancel,
    initialInspection,
    preserveStagingOnCancel,
    seedInspectionDrafts,
    localImport.resetPicking,
  ]);

  const modalBusy = committing || installCtrl.conflictBusy;
  useEffect(() => {
    onBusyChange?.(modalBusy);
  }, [modalBusy, onBusyChange]);

  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

  useEffect(() => {
    if (!open || tab !== 'blank' || existingDirNamesProp) return;
    let active = true;
    void Promise.resolve()
      .then(() => listSkills())
      .then((res) => {
        if (!active || !isMounted() || !res) return;
        setLoadedDirNames((res.skills ?? []).map((item) => item.dirName));
        setLoadedStoreDir(res.storeDir ?? null);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open, tab, existingDirNamesProp, isMounted]);

  const selectedCandidates = useMemo(() => {
    if (!inspection) return [];
    return inspection.candidates.filter((c) => drafts[c.subpath]?.checked);
  }, [drafts, inspection]);

  const securityWarnings = useMemo(
    () => selectedCandidates.flatMap((c) => c.warnings),
    [selectedCandidates],
  );

  const warningSignature = useMemo(
    () => securityWarnings.map((w) => `${w.code}:${w.filePath}:${w.line}:${w.message}`).join('|'),
    [securityWarnings],
  );

  useEffect(() => {
    void warningSignature;
    setSecurityAck(false);
  }, [warningSignature]);

  const blankValidation = useMemo(
    () =>
      validateBlankSkillForm({
        displayName: blankForm.displayName,
        dirName: blankForm.dirName,
        dirNameTouched: blankForm.dirNameTouched,
        existingDirNames: existingDirNamesProp ?? loadedDirNames,
        storeDir: storeDirProp ?? loadedStoreDir,
        t,
        duplicateMessage: (name) => t('skills.add.blankDuplicateDirError', { name }),
      }),
    [blankForm, existingDirNamesProp, loadedDirNames, storeDirProp, loadedStoreDir, t],
  );

  const prevNeedsManualDirRef = useRef(false);
  useEffect(() => {
    if (!open || tab !== 'blank') {
      prevNeedsManualDirRef.current = false;
      return;
    }
    if (blankValidation.needsManualDirName && !prevNeedsManualDirRef.current) {
      setBlankMoreOpen(true);
    }
    prevNeedsManualDirRef.current = blankValidation.needsManualDirName;
  }, [open, tab, blankValidation.needsManualDirName]);

  const canCommitImport =
    Boolean(inspection) &&
    selectedCandidates.length > 0 &&
    (securityWarnings.length === 0 || securityAck) &&
    !committing;

  const canCreateBlank =
    !committing && Boolean(blankValidation.effectiveDirName) && blankValidation.errorKind === null;

  const closeModal = useCallback(
    (isCancel: boolean) => {
      if (committing || installCtrl.conflictBusy) return;
      gitRecognize.cancel();
      discardUncommittedStaging();
      if (isCancel && !completedRef.current && boundProject?.projectId) {
        onCancelProjectReturn?.(boundProject.projectId);
      }
      onOpenChange(false);
      restoreFocusToTrigger(returnFocusTo, triggerRef.current);
    },
    [
      boundProject?.projectId,
      committing,
      discardUncommittedStaging,
      gitRecognize.cancel,
      installCtrl.conflictBusy,
      onCancelProjectReturn,
      onOpenChange,
      returnFocusTo,
    ],
  );

  const handleCommitImport = async () => {
    if (!inspection || !canCommitImport) return;
    const built = buildCandidateCommitSelections(selectedCandidates, drafts, t);
    if (!built.selections) {
      setSourceError(built.error);
      return;
    }
    await installCtrl.commitAndInstall(inspection.stagingId, built.selections);
  };

  const handleCreateBlank = async () => {
    if (!canCreateBlank) {
      if (blankValidation.needsManualDirName) setBlankMoreOpen(true);
      if (blankValidation.errorMessage) setBlankError(blankValidation.errorMessage);
      return;
    }
    setCommitting(true);
    setBlankError(null);
    try {
      const created = await createBlankSkill({
        dirName: blankValidation.effectiveDirName,
        displayName: blankForm.displayName.trim() || null,
        variantNote: null,
        description: blankForm.description.trim(),
        tags: parseCommaTags(blankForm.tags),
      });
      clearPageCache('skills:');
      appToast.success(t('skills.add.blankCreatedToast', { name: created.dirName }));
      onCreatedBlank?.(created);
      finishAndClose([created]);
    } catch (err) {
      setBlankError(getErrorMessage(err));
    } finally {
      if (isMounted()) setCommitting(false);
    }
  };

  const inInstallResultStage = installCtrl.installOutcomes.size > 0;
  const switchTab = (next: SkillAddTab) => {
    if (isLockedMarket || inspecting || committing || localImport.picking || inInstallResultStage)
      return;
    setTab(next);
    resetInspectState();
  };

  const showInstallPicker = !projectReturnGuard.canReturnToProject;
  const commitMode = projectReturnGuard.canReturnToProject
    ? 'project-return'
    : showInstallPicker && installCtrl.selectedTargetKeys.size > 0
      ? 'add-and-install'
      : 'library-only';

  const commitButtonLabel =
    commitMode === 'add-and-install'
      ? t('skills.add.commitAndInstallBtn', { targets: installCtrl.selectedTargetKeys.size })
      : commitMode === 'project-return' && boundProject
        ? t('skills.add.commitForProjectReturnBtn', { project: boundProject.projectName })
        : t('skills.add.commitLibraryOnlyBtn', { count: selectedCandidates.length });

  const tabDisabled = inspecting || committing || localImport.picking || inInstallResultStage;

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) closeModal(true);
          else onOpenChange(true);
        }}
      >
        <DialogContent data-skill-add-modal="true" className="zv-skill-add-dialog max-w-xl">
          <div
            data-add-fixed-header="true"
            className="shrink-0 space-y-2.5 border-b border-border pb-3"
          >
            <DialogHeader>
              <DialogTitle>
                {isLockedMarket ? t('market.fromSkillMarket') : t('skills.add.title')}
              </DialogTitle>
            </DialogHeader>

            {!isLockedMarket ? (
              <div
                role="tablist"
                className="inline-flex max-w-full flex-wrap items-center gap-0.5 self-start rounded-[7px] border border-border bg-card-subtle p-0.5"
              >
                {TAB_META.map(({ id, labelKey, Icon }) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={tab === id}
                    disabled={tabDisabled}
                    data-add-tab={id}
                    onClick={() => switchTab(id)}
                    className={cn(
                      'inline-flex items-center gap-1.5 whitespace-nowrap rounded-[5px] px-2.5 py-1 text-[0.75rem] font-medium transition-colors cursor-pointer disabled:pointer-events-none disabled:opacity-50',
                      tab === id ? 'bg-card text-foreground' : 'text-ink-2 hover:text-foreground',
                    )}
                  >
                    <Icon className="size-3.5" />
                    <span>{t(labelKey)}</span>
                  </button>
                ))}
              </div>
            ) : null}

            {boundProject ? (
              projectReturnGuard.projectSwitched ? (
                <div
                  role="alert"
                  data-add-project-switched="true"
                  className="flex items-start gap-2 rounded-[8px] border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[0.71875rem] text-amber-800 dark:text-amber-300"
                >
                  <WarningCircle className="mt-0.5 size-3.5 shrink-0" />
                  <span>{t('skills.add.projectReturnChangedWarn')}</span>
                </div>
              ) : (
                <div
                  data-add-project-context={boundProject.projectId}
                  className="flex items-start gap-2 rounded-[8px] border border-border bg-card-subtle/70 px-3 py-2 text-[0.71875rem] text-ink-2"
                >
                  <Info className="mt-0.5 size-3.5 shrink-0 text-ink-3" />
                  <span>
                    {t('skills.add.projectReturnBanner', { project: boundProject.projectName })}
                  </span>
                </div>
              )
            ) : null}
          </div>

          <div data-add-scroll-body="true" className="zv-skill-add-body space-y-3 py-1 pr-0.5">
            {tab !== 'blank' && inspection ? (
              <SkillAddInspectionStage
                inspection={inspection}
                drafts={drafts}
                securityWarnings={securityWarnings}
                securityAck={securityAck}
                isLockedMarket={isLockedMarket}
                lockedSource={lockedSource}
                onUpdateDraft={(subpath, patch) =>
                  setDrafts((prev) => ({
                    ...prev,
                    [subpath]: {
                      ...(prev[subpath] ?? createCandidateDraft(subpath)),
                      ...patch,
                    },
                  }))
                }
                onToggleSecurityAck={setSecurityAck}
                onBackToSource={isLockedMarket ? undefined : () => resetInspectState()}
                showInstallPicker={showInstallPicker}
                clients={installCtrl.clients}
                projects={installCtrl.projects}
                selectedTargetKeys={installCtrl.selectedTargetKeys}
                onToggleTargetKey={installCtrl.toggleTargetKey}
                installOutcomes={installCtrl.installOutcomes}
                installingTargets={committing || installCtrl.conflictBusy}
                onRetryTarget={(opt) => void installCtrl.retryInstallTarget(opt)}
                onResolveConflict={installCtrl.openConflict}
              />
            ) : null}

            {tab === 'git' && !inspection ? (
              <SkillAddGitPane
                gitSource={gitSource}
                parsedGit={gitRecognize.parsedGit}
                gitExamples={gitRecognize.gitExamples}
                inspecting={inspecting}
                onChangeGitSource={(value) => {
                  setGitSource(value);
                  if (sourceError) setSourceError(null);
                }}
                onInspectGit={() => void gitRecognize.inspectManual()}
              />
            ) : null}

            {tab === 'local' && !inspection ? (
              <SkillAddLocalPane
                localDirPath={localDirPath}
                inspecting={inspecting}
                picking={localImport.picking}
                archiveInputRef={localImport.archiveInputRef}
                onChangeLocalDirPath={(value) => {
                  setLocalDirPath(value);
                  if (sourceError) setSourceError(null);
                }}
                onChooseFolder={() => void localImport.handleChooseFolder()}
                onChooseArchive={() => void localImport.handleChooseArchive()}
                onInspectLocalDir={localImport.handleInspectLocalDir}
                onArchiveFileSelected={(e) => void localImport.handleArchiveFileSelected(e)}
                onDroppedSource={localImport.handleDroppedLocalSource}
              />
            ) : null}

            {tab === 'blank' ? (
              <SkillAddBlankPane
                blankForm={blankForm}
                blankMoreOpen={blankMoreOpen}
                validation={blankValidation}
                onChangeBlankForm={(patch) => {
                  setBlankForm((prev) => ({ ...prev, ...patch }));
                  if (blankError) setBlankError(null);
                }}
                onToggleMore={() => setBlankMoreOpen((prev) => !prev)}
              />
            ) : null}

            <FieldError message={tab === 'blank' ? blankError : sourceError} />
          </div>

          <DialogFooter className="shrink-0 flex-wrap border-t border-border pt-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={committing || inspecting || installCtrl.conflictBusy}
              data-add-cancel-btn="true"
              onClick={() => closeModal(!inInstallResultStage)}
            >
              {inInstallResultStage ? t('skills.add.installDoneCloseBtn') : t('common.cancel')}
            </Button>

            {tab === 'blank' ? (
              <Button
                type="button"
                size="sm"
                disabled={!canCreateBlank}
                data-add-blank-submit="true"
                onClick={() => void handleCreateBlank()}
              >
                <Plus className="size-3.5" />
                <span>{t('skills.add.blankCreateBtn')}</span>
              </Button>
            ) : inspection && !inInstallResultStage ? (
              <Button
                type="button"
                size="sm"
                disabled={!canCommitImport}
                data-add-commit-btn="true"
                data-add-commit-mode={commitMode}
                onClick={() => void handleCommitImport()}
              >
                {commitMode === 'add-and-install' ? (
                  <Export className="size-3.5" />
                ) : (
                  <DownloadSimple className="size-3.5" />
                )}
                <span>{commitButtonLabel}</span>
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={open && installCtrl.activeConflict !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !installCtrl.conflictBusy) {
            installCtrl.setActiveConflict(null);
          }
        }}
        title={installCtrl.conflictDialog?.title ?? ''}
        description={installCtrl.conflictDialog?.description ?? ''}
        confirmText={installCtrl.conflictDialog?.confirmText ?? ''}
        busy={installCtrl.conflictBusy}
        destructive
        hideConfirm={installCtrl.conflictDialog?.hideConfirm ?? false}
        onConfirm={installCtrl.confirmOverwrite}
      />
    </>
  );
}
