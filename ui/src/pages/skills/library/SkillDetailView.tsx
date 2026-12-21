import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Tabs, TabsContent } from '@/components/motion/tabs';
import {
  SkillFileWorkbench,
  SkillSecurityWarningBox,
  SkillTagPickerModal,
} from '@/components/skills';
import { Button } from '@/components/ui/button';
import { ApiError, type ProjectSummary } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { isEditableTarget, isImeComposingEvent, isModalOrOverlayOpen } from '@/lib/keyboard-guards';
import { hasOpenLayer } from '@/lib/layers';
import { clearPageCache } from '@/lib/page-cache';
import { formatGitInspectFallbackReason, runSkillTaskWithToast } from '@/lib/skill-boundary';
import {
  checkSkillUpdates,
  deleteSkill,
  deleteSkillFile,
  deleteSkillTag,
  pullSkillUpdate,
  renameSkillTag,
  type SkillClientDto,
  type SkillSecurityWarningDto,
  setSkillTags,
  syncStaleSkills,
  updateSkillMeta,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { SkillDetailHeader, SkillDetailTabList } from './SkillDetailHeaders';
import { normalizeUnmanagedLocations, SkillDetailTargetsTab } from './SkillDetailTargetsTab';
import { SkillDetailVersionsTab } from './SkillDetailVersionsTab';
import { SkillExternalDetailSection } from './SkillExternalDetail';
import type { ExternalSkillLocationItem } from './SkillExternalLocationsTab';
import { SkillInstallConflictDialog } from './SkillInstallConflictDialog';
import { SkillInstallModal } from './SkillInstallModal';
import { type PendingLeaveAction, resolveSkillDetailConfirmSpec } from './skill-detail-confirm';
import { findSharedTarget, mapFileNodesToEntries } from './skill-helpers';
import { useExternalSkillPreview } from './use-external-skill-preview';
import { useRemoveSkillTagWithUndo } from './use-library-project-and-tag-actions';
import { useSkillDetailLoader } from './use-skill-detail-loader';
import { useSkillFileEditor } from './use-skill-file-editor';
import { useSkillLibraryActions } from './use-skill-library-actions';

export type SkillLibraryDetailTab = 'files' | 'targets' | 'versions';

export type ExternalSkillFileSaver = (
  dirPath: string,
  relPath: string,
  content: string,
) => Promise<unknown>;

export interface SkillExternalPreviewProps {
  dirPath: string;
  dirName: string;
  displayName?: string;
  description?: string;
  sourceName: string;
  sourceClientId?: string | null;
  sourceRef?: string | null;
  hasLibraryConflict?: boolean;
  librarySkillId?: string | null;
  librarySkillNote?: string | null;
  locations?: readonly ExternalSkillLocationItem[];
  clients?: readonly SkillClientDto[];
  backLabel?: string;
  onBack: () => void;
  onAdopted: (newSkillId: string) => void;
  onSaveExternalFile?: ExternalSkillFileSaver;
}

export type SkillDetailViewProps =
  | {
      mode?: 'library';
      skillId: string;
      initialTab?: SkillLibraryDetailTab;
      refreshTrigger?: number;
      backLabel?: string;
      onBack: () => void;
      onDeleted?: (skillId: string) => void;
      onChanged?: () => void;
      onDirtyChange?: (dirty: boolean) => void;
      projects?: readonly Pick<ProjectSummary, 'id' | 'name' | 'root' | 'color'>[];
    }
  | {
      mode: 'external';
      externalPreview: SkillExternalPreviewProps;
      refreshTrigger?: number;
      onChanged?: () => void;
      onDirtyChange?: (dirty: boolean) => void;
      onSaveExternalFile?: ExternalSkillFileSaver;
    };

/** Full-width skill workbench opening directly to files, install targets, history, and editable external preview. */
export function SkillDetailView(props: SkillDetailViewProps) {
  const isExternal = props.mode === 'external';
  const librarySkillId = !isExternal ? props.skillId : null;
  const externalPreview = isExternal ? props.externalPreview : null;

  const { t } = useI18n();

  const initialTabProp = !isExternal ? props.initialTab : undefined;
  const [activeTab, setActiveTab] = useState<SkillLibraryDetailTab>(initialTabProp ?? 'files');
  const [editingNote, setEditingNote] = useState(false);
  const [syncingAll, setSyncingAll] = useState(false);
  const [updatingGit, setUpdatingGit] = useState(false);
  const [savingFile, setSavingFile] = useState(false);
  const [installModalOpen, setInstallModalOpen] = useState(false);

  const [tagModalOpen, setTagModalOpen] = useState(false);
  const [tagBusy, setTagBusy] = useState(false);
  const [deleteSkillOpen, setDeleteSkillOpen] = useState(false);
  const [deleteSkillBusy, setDeleteSkillBusy] = useState(false);
  const [deleteFileTarget, setDeleteFileTarget] = useState<string | null>(null);
  const [deleteFileBusy, setDeleteFileBusy] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<PendingLeaveAction | null>(null);
  const [confirmPull, setConfirmPull] = useState<{ checkedContentHash?: string } | null>(null);
  const [pullWarnings, setPullWarnings] = useState<SkillSecurityWarningDto[]>([]);
  const [workbenchDirty, setWorkbenchDirty] = useState(false);
  const [fileResetSeq, setFileResetSeq] = useState(0);

  const tagPendingRef = useRef(false);
  const workbenchWrapRef = useRef<HTMLDivElement | null>(null);
  const refreshTrigger = props.refreshTrigger ?? 0;
  const onDirtyChange = props.onDirtyChange;
  const saveExternalFile =
    (isExternal ? props.onSaveExternalFile : undefined) ?? externalPreview?.onSaveExternalFile;
  const externalRootDirPath = externalPreview?.dirPath ?? null;
  const externalDirName = externalPreview?.dirName ?? null;

  useEffect(() => {
    void externalRootDirPath;
    setPendingLeave(null);
    setWorkbenchDirty(false);
    if (!librarySkillId) return;
    setConfirmPull(null);
    setPullWarnings([]);
  }, [librarySkillId, externalRootDirPath]);

  useEffect(() => {
    if (initialTabProp) setActiveTab(initialTabProp);
  }, [initialTabProp]);

  const executeBack = useCallback(() => {
    if (isExternal && externalPreview) externalPreview.onBack();
    else if (!isExternal) props.onBack();
  }, [externalPreview, isExternal, props]);

  const clearDraftDirty = useCallback(() => {
    setWorkbenchDirty(false);
    onDirtyChange?.(false);
  }, [onDirtyChange]);

  const bumpFileResetSeq = useCallback(() => setFileResetSeq((n) => n + 1), []);
  const externalTabRef = useRef<'files' | 'locations'>('files');

  const hasUnsavedChanges = useCallback((): boolean => {
    if (isExternal ? externalTabRef.current !== 'files' : activeTab !== 'files') return false;
    return (
      workbenchDirty || Boolean(workbenchWrapRef.current?.querySelector('[data-workbench-unsaved]'))
    );
  }, [activeTab, isExternal, workbenchDirty]);

  const ext = useExternalSkillPreview({
    externalPreview,
    hasUnsavedChanges,
    clearDraftDirty,
    executeBack,
    setPendingLeave,
    bumpFileResetSeq,
    onChanged: props.onChanged,
    t,
  });
  externalTabRef.current = ext.externalTab;

  const externalDirPath = ext.effectivePreview?.dirPath ?? null;

  const loader = useSkillDetailLoader({
    isExternal,
    librarySkillId,
    externalDirPath,
    externalDirName,
    refreshTrigger,
    preserveActiveFile: workbenchDirty || savingFile,
  });
  const { detail, targets, allTags, loaded, activeFilePath, loadedFile } = loader;
  const activeLoaded = loadedFile?.path === activeFilePath ? loadedFile : null;
  const conflictLibrarySkillId =
    ext.effectivePreview?.librarySkillId ?? loader.matchedLibrarySkill?.id ?? null;
  const conflictLibraryNote =
    ext.effectivePreview?.librarySkillNote ?? loader.matchedLibrarySkill?.variantNote ?? null;
  const hasExternalConflict = Boolean(
    isExternal && (ext.effectivePreview?.hasLibraryConflict || loader.matchedLibrarySkill),
  );

  useEffect(() => {
    onDirtyChange?.(
      (isExternal ? ext.externalTab === 'files' : activeTab === 'files') && workbenchDirty,
    );
  }, [activeTab, ext.externalTab, isExternal, onDirtyChange, workbenchDirty]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const actions = useSkillLibraryActions({
    targets,
    onRefresh: loader.reloadCurrent,
    onChanged: props.onChanged,
  });

  const requestBack = useCallback(() => {
    if (hasUnsavedChanges()) {
      setPendingLeave({ type: 'back' });
      return;
    }
    executeBack();
  }, [executeBack, hasUnsavedChanges]);

  const requestTabChange = useCallback(
    (nextTab: SkillLibraryDetailTab) => {
      if (nextTab === activeTab) return;
      if (hasUnsavedChanges()) {
        setPendingLeave({ type: 'tab', tab: nextTab });
        return;
      }
      setActiveTab(nextTab);
    },
    [activeTab, hasUnsavedChanges],
  );

  const escapeBlocked = [
    editingNote,
    pendingLeave,
    confirmPull,
    tagModalOpen,
    installModalOpen,
    ext.adoptConfirmOpen,
    ext.compareModalOpen,
    ext.installModalOpen,
    deleteSkillOpen,
    deleteFileTarget,
    actions.conflictDialogTarget,
  ].some(Boolean);

  const escapeBlockedRef = useRef(escapeBlocked);
  escapeBlockedRef.current = escapeBlocked;
  const requestBackRef = useRef(requestBack);
  requestBackRef.current = requestBack;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.key !== 'Escape' ||
        [
          isImeComposingEvent(event),
          escapeBlockedRef.current,
          isEditableTarget(event.target),
          isEditableTarget(document.activeElement),
          hasOpenLayer(),
          isModalOrOverlayOpen(),
        ].some(Boolean)
      ) {
        return;
      }
      event.preventDefault();
      requestBackRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const invalidateAndReload = async (all = false) => {
    clearPageCache('skills:');
    props.onChanged?.();
    await (all ? loader.reloadCurrent() : loader.loadLibraryDetail());
  };
  const refreshDetail = () => invalidateAndReload(false);
  const handleRemoveDetailTag = useRemoveSkillTagWithUndo({ t, onUpdated: refreshDetail });

  const runDetailMutation = (
    run: () => Promise<void>,
    setBusy?: (busy: boolean) => void,
    errorKey: Parameters<typeof t>[0] = 'skills.library.actionFailed',
  ): Promise<boolean> => runSkillTaskWithToast(t(errorKey), run, setBusy);

  const { saveFile, handleSaveFile, handleCreateFile, handleSaveExternalFile } = useSkillFileEditor(
    {
      skillId: librarySkillId,
      activeFilePath,
      activeFile: activeLoaded,
      activeFileChanged: loader.activeFileChanged,
      saving: savingFile,
      setSaving: setSavingFile,
      setLoadedFile: loader.setLoadedFile,
      setActiveFilePath: loader.setActiveFilePath,
      refreshDetail,
      onConflict: setPendingLeave,
      externalDirPath,
      saveExternalFile,
      refreshExternal: () => invalidateAndReload(true),
    },
  );

  const handleConfirmDeleteFile = () => {
    if (!librarySkillId || !deleteFileTarget || deleteFileBusy) return;
    const targetPath = deleteFileTarget;
    const wasActive = targetPath === activeFilePath;
    void runDetailMutation(
      async () => {
        await deleteSkillFile(librarySkillId, targetPath);
        setDeleteFileTarget(null);
        if (wasActive) {
          loader.setLoadedFile(null);
          loader.setActiveFilePath(null);
        }
        await refreshDetail();
        appToast.success(t('skills.detail.fileDeletedToast', { path: targetPath }));
      },
      setDeleteFileBusy,
      'skills.detail.deleteFileFailed',
    );
  };

  const handleSaveNote = (nextNote: string): Promise<boolean> => {
    if (!librarySkillId) return Promise.resolve(false);
    const toastKey = nextNote.trim()
      ? 'skills.detail.noteUpdatedToast'
      : 'skills.library.noteClearedToast';
    return runDetailMutation(
      async () => {
        await updateSkillMeta(librarySkillId, { variantNote: nextNote });
        await refreshDetail();
        appToast.success(t(toastKey));
      },
      undefined,
      'skills.library.noteSaveFailed',
    );
  };

  const handleSyncAllStale = () => {
    if (!librarySkillId || syncingAll) return;
    void runDetailMutation(async () => {
      const res = await syncStaleSkills({ skillId: librarySkillId });
      await refreshDetail();
      if (res.errors.length === 0) {
        appToast.success(t('skills.detail.syncAllDone', { count: res.syncedCount }));
        return;
      }
      const msg = t('skills.detail.syncAllPartialError', {
        synced: res.syncedCount,
        failed: res.errors.length,
      });
      appToast.error(msg, res.errors[0]);
    }, setSyncingAll);
  };

  const pullGitUpdate = async (skillId: string, checkedContentHash?: string) => {
    let res: Awaited<ReturnType<typeof pullSkillUpdate>>;
    try {
      res = await pullSkillUpdate(skillId, checkedContentHash);
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 409) throw err;
      setConfirmPull(null);
      appToast.error(t('skills.detail.pullUpdateFailed'), t('skills.detail.pullRecheckDesc'));
      return;
    }
    setConfirmPull(null);
    clearDraftDirty();
    setFileResetSeq((n) => n + 1);
    const warnings = res?.warnings ?? [];
    setPullWarnings(warnings);
    await refreshDetail();
    if (warnings.length > 0) {
      appToast.info(
        t('skills.detail.pullWarningsToastTitle', { count: warnings.length }),
        t('skills.detail.pullWarningsToastDesc'),
      );
      return;
    }
    const fallbackText = formatGitInspectFallbackReason(res?.fallbackReason, t);
    if (fallbackText) appToast.info(t('skills.detail.updatePulledToast'), fallbackText);
    else appToast.success(t('skills.detail.updatePulledToast'));
  };

  const runOrConfirmGitPull = () => {
    if (!detail || updatingGit) return;
    const skillId = detail.skill.id;
    void runDetailMutation(
      async () => {
        const res = await checkSkillUpdates().catch(() => null);
        const status = res?.updates.find((entry) => entry.skillId === skillId);
        if (status?.hasUpstreamUpdate === false) {
          await loader.loadLibraryDetail();
          appToast.success(t('skills.detail.updateUpToDateToast'));
        } else if (!status?.contentHash || typeof status.hasLocalEdits !== 'boolean') {
          appToast.error(t('skills.detail.pullUpdateFailed'), t('skills.detail.pullRecheckDesc'));
        } else if (status.hasLocalEdits) setConfirmPull({ checkedContentHash: status.contentHash });
        else if (hasUnsavedChanges()) setConfirmPull({});
        else await pullGitUpdate(skillId);
      },
      setUpdatingGit,
      'skills.detail.pullUpdateFailed',
    );
  };

  const handleGitUpdateAction = () => {
    if (!detail || updatingGit || savingFile) return;
    if (detail.skill.hasUpstreamUpdate) return runOrConfirmGitPull();
    void runDetailMutation(
      async () => {
        const res = await checkSkillUpdates();
        const found = res.updates.find((u) => u.skillId === detail.skill.id) ?? null;
        await loader.loadLibraryDetail();
        if (found?.hasUpstreamUpdate)
          appToast.info(t('skills.library.updatesFoundToast', { count: 1 }));
        else if (found) appToast.success(t('skills.detail.updateUpToDateToast'));
        else appToast.error(t('skills.detail.checkUpdateFailed'));
      },
      setUpdatingGit,
      'skills.detail.checkUpdateFailed',
    );
  };

  const handleConfirmLeave = () => {
    const action = pendingLeave;
    setPendingLeave(null);
    if (!action) return;
    if (action.type === 'replaceFile') {
      if (action.path === activeFilePath) {
        void saveFile(action.path, action.content, action.observedHash);
      }
      return;
    }
    clearDraftDirty();
    if (action.type === 'back') {
      executeBack();
      return;
    }
    setFileResetSeq((n) => n + 1);
    if (action.type === 'deleteFile') setDeleteFileTarget(action.path);
    else if (action.type === 'externalTab') ext.setExternalTab(action.tab);
    else if (action.type === 'switchExternalLocation') {
      ext.setSelectedExternalPath(action.path);
      ext.setExternalTab('files');
    } else setActiveTab(action.tab);
  };

  const handleConfirmDeleteSkill = () => {
    if (!detail || deleteSkillBusy) return;
    const skill = detail.skill;
    void runDetailMutation(
      async () => {
        await deleteSkill(skill.id);
        clearPageCache('skills:');
        setDeleteSkillOpen(false);
        clearDraftDirty();
        props.onChanged?.();
        appToast.success(t('skills.library.deletedToast', { name: skill.dirName }));
        if (!isExternal) {
          props.onDeleted?.(skill.id);
          props.onBack();
        }
      },
      setDeleteSkillBusy,
      'skills.library.deleteFailed',
    );
  };

  const fileEntries = useMemo(
    () => mapFileNodesToEntries(isExternal ? loader.externalFiles : (detail?.files ?? [])),
    [detail?.files, loader.externalFiles, isExternal],
  );

  const sharedTargetPath = useMemo(() => findSharedTarget(targets)?.globalDir ?? null, [targets]);
  const rawUnmanaged = (detail as (typeof detail & { unmanagedLocations?: unknown }) | null)
    ?.unmanagedLocations;
  const unmanagedLocations = useMemo(
    () => normalizeUnmanagedLocations(rawUnmanaged),
    [rawUnmanaged],
  );

  const handleSelectFile = useCallback(
    (nextPath: string) => {
      setWorkbenchDirty(false);
      loader.setActiveFilePath(nextPath);
    },
    [loader.setActiveFilePath],
  );

  if (!loaded) {
    return (
      <div className="space-y-3 p-5">
        <div className="h-12 animate-pulse rounded-[8px] bg-secondary/70" />
        <div className="h-64 animate-pulse rounded-[10px] bg-secondary/70" />
      </div>
    );
  }

  if (loader.loadError && !detail && !isExternal) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="text-[0.8125rem] text-ink-2">{loader.loadError}</p>
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={executeBack}>
            {t('common.back')}
          </Button>
          <Button type="button" size="sm" onClick={() => void loader.reloadCurrent()}>
            {t('common.retry')}
          </Button>
        </div>
      </div>
    );
  }

  const sharedFileWorkbenchProps = {
    files: fileEntries,
    totalSizeBytes: isExternal
      ? (loader.externalTotalSizeBytes ?? undefined)
      : detail?.totalSizeBytes,
    activeFilePath,
    activeFileContent: activeLoaded?.content ?? '',
    activeFileIsBinary: activeLoaded ? Boolean(activeLoaded.isBinary) : undefined,
    activeFileIsTooLarge: activeLoaded ? Boolean(activeLoaded.isTooLarge) : undefined,
    activeFileLoadError: activeLoaded?.loadError,
    loadingContent: loader.loadingFile,
    onSelectFile: handleSelectFile,
    onRetryLoadFile: () => activeFilePath && void loader.loadActiveFileContent(activeFilePath),
  };

  // External file workbench with optional direct editing, conflict-aware import, and location inspection
  if (isExternal && ext.effectivePreview) {
    return (
      <SkillExternalDetailSection
        preview={ext.effectivePreview}
        {...sharedFileWorkbenchProps}
        activeTab={ext.externalTab}
        onRequestTabChange={ext.requestExternalTabChange}
        locations={ext.visibleLocations}
        clients={ext.effectivePreview.clients}
        adoptTarget={ext.adoptTargetOverride}
        adopting={ext.adopting}
        saving={savingFile}
        hasConflict={hasExternalConflict}
        conflictLibrarySkillId={conflictLibrarySkillId}
        conflictLibraryNote={conflictLibraryNote}
        adoptConfirmOpen={ext.adoptConfirmOpen}
        compareModalOpen={ext.compareModalOpen}
        installModalOpen={ext.installModalOpen}
        unsavedLeaveOpen={
          pendingLeave?.type === 'back' ||
          pendingLeave?.type === 'externalTab' ||
          pendingLeave?.type === 'switchExternalLocation'
        }
        fileResetSeq={fileResetSeq}
        workbenchWrapRef={workbenchWrapRef}
        onBack={requestBack}
        onSaveFile={saveExternalFile ? handleSaveExternalFile : undefined}
        onDirtyChange={setWorkbenchDirty}
        onAdoptConfirmOpenChange={(nextOpen) => {
          ext.setAdoptConfirmOpen(nextOpen);
          if (!nextOpen) ext.setAdoptTargetOverride(null);
        }}
        onCompareModalOpenChange={ext.setCompareModalOpen}
        onInstallModalOpenChange={ext.setInstallModalOpen}
        onUnsavedLeaveOpenChange={(nextOpen) => {
          if (!nextOpen) setPendingLeave(null);
        }}
        onOpenDir={(dirPath) => void actions.openDirectory(dirPath)}
        onAdoptLocation={(loc) => {
          ext.setAdoptTargetOverride(loc);
          ext.setAdoptConfirmOpen(true);
        }}
        onSelectLocation={ext.handleSelectLocation}
        onLocationRemoved={ext.handleLocationRemoved}
        onConfirmAdopt={(opts) => void ext.handleAdoptExternal(hasExternalConflict, opts)}
        onConfirmUnsavedLeave={handleConfirmLeave}
        onChanged={props.onChanged}
      />
    );
  }

  if (!detail) return null;

  const { skill, versions } = detail;
  const latestVersionNum = versions.length > 0 ? versions[0].versionNum : null;
  const staleCount = skill.installs.filter((inst) => inst.health === 'stale').length;
  const brokenCount = skill.installs.filter((inst) => inst.health === 'broken').length;

  const saveDetailTags = async (tagNames: string[]) => {
    if (tagPendingRef.current) return false;
    tagPendingRef.current = true;
    try {
      return await runDetailMutation(
        async () => {
          await setSkillTags(skill.id, { tags: tagNames });
          await refreshDetail();
        },
        setTagBusy,
        'skills.library.tagSaveFailed',
      );
    } finally {
      tagPendingRef.current = false;
    }
  };

  const handleDetailTagsChange = (nextIds: string[]) => {
    const idToName = new Map(allTags.map((item) => [item.id, item.name]));
    return saveDetailTags(nextIds.map((id) => idToName.get(id) ?? id));
  };

  const handleCreateDetailTag = async (name: string): Promise<void> => {
    const trimmed = name.trim();
    if (trimmed) await saveDetailTags([...skill.tags.map((item) => item.name), trimmed]);
  };

  const selectedTagIds = skill.tags.map((item) => item.id);
  const confirmSpec = resolveSkillDetailConfirmSpec({
    skill,
    deleteSkillOpen,
    deleteSkillBusy,
    deleteFileTarget,
    deleteFileBusy,
    confirmPull,
    updatingGit,
    pendingLeave,
    setDeleteSkillOpen,
    setDeleteFileTarget,
    setConfirmPull,
    setPendingLeave,
    onConfirmDeleteSkill: handleConfirmDeleteSkill,
    onConfirmDeleteFile: handleConfirmDeleteFile,
    onConfirmPull: (hash) => {
      if (!updatingGit)
        void runDetailMutation(
          () => pullGitUpdate(skill.id, hash),
          setUpdatingGit,
          'skills.detail.pullUpdateFailed',
        );
    },
    onConfirmLeave: handleConfirmLeave,
    t,
  });

  return (
    <div
      data-skill-detail-view="library"
      className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-card"
    >
      <SkillDetailHeader
        skill={skill}
        latestVersionNum={latestVersionNum}
        targets={targets}
        projects={!isExternal ? props.projects : undefined}
        sharedTargetPath={sharedTargetPath}
        staleCount={staleCount}
        syncingAll={syncingAll}
        updatingGit={updatingGit || savingFile}
        actions={actions}
        backLabel={!isExternal ? props.backLabel : undefined}
        onBack={requestBack}
        onEditingNoteChange={setEditingNote}
        onSaveNote={handleSaveNote}
        onSyncAllStale={() => void handleSyncAllStale()}
        onGitUpdateAction={() => void handleGitUpdateAction()}
        onOpenInstallModal={() => setInstallModalOpen(true)}
        onOpenDeleteSkill={() => setDeleteSkillOpen(true)}
        onOpenTagModal={() => setTagModalOpen(true)}
        onRemoveTag={(tag) => void handleRemoveDetailTag(skill, tag)}
        onRequestTabChange={requestTabChange}
      />

      <SkillSecurityWarningBox
        warnings={pullWarnings}
        boxAttr="data-pull-warnings-banner"
        title={t('skills.detail.pullWarningsToastTitle', { count: pullWarnings.length })}
        onDismiss={() => setPullWarnings([])}
        className="mx-5 mt-3 shrink-0 rounded-[7px] bg-amber-500/8 px-3 py-2.5"
      />

      {/* 3 Underline Tabs: Files (default), Install Targets, History */}
      <Tabs
        value={activeTab}
        onValueChange={(next) => requestTabChange(next as SkillLibraryDetailTab)}
        variant="underline"
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <SkillDetailTabList
          filesCount={detail.files.length}
          targetsCount={skill.installs.length}
          versionsCount={versions.length}
          staleCount={staleCount}
          brokenCount={brokenCount}
        />

        <div
          className={cn(
            'min-h-0 flex-1',
            activeTab === 'files' ? 'flex flex-col overflow-hidden' : 'overflow-y-auto',
          )}
        >
          <TabsContent
            value="files"
            className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden rounded-none"
          >
            <div
              ref={workbenchWrapRef}
              inert={updatingGit}
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              <SkillFileWorkbench
                key={fileResetSeq}
                {...sharedFileWorkbenchProps}
                saving={savingFile}
                onSaveFile={handleSaveFile}
                onCreateFile={handleCreateFile}
                onDeleteActiveFile={
                  activeFilePath && activeFilePath.toLowerCase() !== 'skill.md'
                    ? () => {
                        if (hasUnsavedChanges())
                          setPendingLeave({ type: 'deleteFile', path: activeFilePath });
                        else setDeleteFileTarget(activeFilePath);
                      }
                    : undefined
                }
                onOpenDirectory={() => void actions.openDirectory(skill.libraryDir)}
                onDirtyChange={setWorkbenchDirty}
                className="min-h-0 flex-1"
              />
            </div>
          </TabsContent>

          <TabsContent value="targets" className="mt-0">
            <SkillDetailTargetsTab
              skill={skill}
              unmanagedLocations={unmanagedLocations}
              onOpenDirectory={(p) => void actions.openDirectory(p)}
              onSyncAllStale={handleSyncAllStale}
              onRefresh={refreshDetail}
            />
          </TabsContent>

          <TabsContent value="versions" className="mt-0">
            <SkillDetailVersionsTab
              skillId={skill.id}
              versions={versions}
              onRestored={refreshDetail}
            />
          </TabsContent>
        </div>
      </Tabs>

      <SkillTagPickerModal
        open={tagModalOpen}
        onOpenChange={setTagModalOpen}
        skillName={skill.dirName}
        tags={allTags}
        selectedTagIds={selectedTagIds}
        busy={tagBusy}
        onSelectionChange={(next) => void handleDetailTagsChange(next)}
        onCreateTag={handleCreateDetailTag}
        onRenameTag={(id, name) => renameSkillTag(id, { name }).then(refreshDetail)}
        onDeleteTag={(id) => deleteSkillTag(id).then(refreshDetail)}
      />

      <SkillInstallModal
        open={installModalOpen}
        onOpenChange={setInstallModalOpen}
        skill={skill}
        clients={targets}
        projects={!isExternal ? props.projects : undefined}
        onUpdated={refreshDetail}
      />

      <SkillInstallConflictDialog
        conflict={actions.conflictDialogTarget}
        busy={actions.conflictBusy}
        onDismiss={actions.dismissCurrentConflict}
        onConfirm={actions.confirmOverwriteConflict}
        onDriftResolved={actions.handleConflictDriftResolved}
      />

      <ConfirmDialog
        open={actions.conflictDialogTarget === null && confirmSpec !== null}
        onOpenChange={confirmSpec?.onOpenChange ?? (() => {})}
        title={confirmSpec?.title ?? ''}
        description={confirmSpec?.description ?? ''}
        confirmText={confirmSpec?.confirmText ?? ''}
        cancelText={confirmSpec && 'cancelText' in confirmSpec ? confirmSpec.cancelText : undefined}
        busy={confirmSpec?.busy}
        destructive
        onConfirm={confirmSpec?.onConfirm ?? (() => {})}
      />
    </div>
  );
}
