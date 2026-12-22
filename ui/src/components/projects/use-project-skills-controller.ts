import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectSkillPreviewState } from '@/components/project-skills-dialogs';
import type {
  ProjectAddSkillReturnResult,
  ProjectSkillsTabProps,
} from '@/components/project-skills-tab';
import type { SkillsViewMode } from '@/components/skills';
import { getErrorMessage } from '@/lib/format';
import type {
  AdoptSkillsPayload,
  InstallSkillResponse,
  ProjectSkillsResponse,
  ScannedInstalledEntryDto,
  SkillClientDto,
  SkillInstallConflictDto,
  SkillSummaryDto,
} from '@/lib/generated';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import {
  executeProjectSkillAction,
  isProjectManagedSkill,
  loadProjectSkillPrimaryPreview,
  parseJunctionRedirection,
  uninstallProjectManagedSkill,
} from '@/lib/project-helpers';
import { useOptionalSkillBatchJobs } from '@/lib/skill-batch-jobs';
import {
  formatInstallConflictDialog,
  notifySkillInstallOutcome,
  pruneSelectionSet,
  runSkillTaskWithToast,
  toggleSelectionSet,
} from '@/lib/skill-boundary';
import {
  adoptSkills,
  fetchProjectSkills,
  installSkill,
  listSkills,
  openLocalPathWithFallback,
  openSkillPath,
  removeUnmanagedSkill,
  revealDirectory,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { useProjectSkillInstallFlow } from './project-skill-install-flow-dialog';
import {
  loadProjectSkillsGroupPref,
  loadProjectSkillsViewModePref,
  partitionProjectSkills,
  partitionSelectedProjectSkillsForRemoval,
  saveProjectSkillsGroupPref,
  saveProjectSkillsViewModePref,
} from './project-skills-grouping';
import {
  buildSafeProjectAdoptPayload,
  inferProjectIsGitRepo,
  type ProjectGitExcludePresentation,
  type ProjectInstallResponseExtended,
  resolvePostInstallGitExcludeOutcome,
  resolveProjectSkillOriginAndStatus,
} from './project-skills-model';
import { useProjectGitExcludePreview } from './use-project-git-exclude-preview';

type ConfirmAction =
  | { kind: 'remove'; entry: ScannedInstalledEntryDto }
  | { kind: 'overwrite'; skill: SkillSummaryDto; conflict: SkillInstallConflictDto }
  | { kind: 'first_adopt'; entry: ScannedInstalledEntryDto };

const ENTRY_ACTION_KEYS = {
  adopt: ['skills.project.adoptedToast', 'skills.project.adoptFailed'],
  repair: ['skills.common.toastRepaired', 'skills.project.repairFailed'],
  sync: ['skills.common.toastSynced', 'skills.project.syncFailed'],
} as const;

const skillTitle = (item: { displayName?: string | null; dirName: string }) =>
  item.displayName || item.dirName;

/** Coordinates project skills fetching, grouping, Scheme B bulk operations, and install modal state */
export function useProjectSkillsController({
  projectId,
  projectName,
  refreshTrigger = 0,
  initialData = null,
  onSkillsCountChange,
  onOpenLibrarySkill,
  onOpenExternalSkillPreview,
  onChanged,
}: Pick<
  ProjectSkillsTabProps,
  | 'projectId'
  | 'projectName'
  | 'refreshTrigger'
  | 'initialData'
  | 'onSkillsCountChange'
  | 'onOpenLibrarySkill'
  | 'onOpenExternalSkillPreview'
  | 'onChanged'
>) {
  const { t } = useI18n();
  const batchJobs = useOptionalSkillBatchJobs();
  const isMounted = useIsMounted();
  const loadSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const hasDataRef = useRef(Boolean(initialData));
  const installTriggerRef = useRef<HTMLButtonElement | null>(null);
  const onCountRef = useRef(onSkillsCountChange);
  onCountRef.current = onSkillsCountChange;

  const installFlow = useProjectSkillInstallFlow(projectId, projectName);

  const [data, setData] = useState<ProjectSkillsResponse | null>(initialData);
  const [gitExclude, setGitExclude] = useState<boolean | null>(null);
  const [librarySkills, setLibrarySkills] = useState<SkillSummaryDto[]>([]);
  const [libraryTargets, setLibraryTargets] = useState<SkillClientDto[]>([]);
  const [installTargetClientId, setInstallTargetClientId] = useState('shared');
  const [loading, setLoading] = useState(!initialData);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [bulkMode, setBulkMode] = useState(false);
  const [groupBySkill, setGroupBySkill] = useState<boolean>(() => loadProjectSkillsGroupPref());
  const [viewMode, setViewMode] = useState<SkillsViewMode>(() => loadProjectSkillsViewModePref());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [bulkRemoveOpen, setBulkRemoveOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [adoptConflict, setAdoptConflict] = useState<{
    entry: ScannedInstalledEntryDto;
    note: string;
  } | null>(null);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [librarySearch, setLibrarySearch] = useState('');
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [lastGitExcludeOutcome, setLastGitExcludeOutcome] =
    useState<ProjectGitExcludePresentation | null>(null);
  const [preview, setPreview] = useState<ProjectSkillPreviewState | null>(null);

  useEffect(() => {
    if (initialData && initialData.projectId === projectId) {
      hasDataRef.current = true;
      setData(initialData);
      setLoading(false);
    }
  }, [initialData, projectId]);

  useEffect(() => {
    void projectId;
    setLastGitExcludeOutcome(null);
    setConfirmAction(null);
    setBulkRemoveOpen(false);
    setAdoptConflict(null);
    setSelectedPaths(new Set());
    setBulkMode(false);
    setInstallTargetClientId('shared');
  }, [projectId]);

  const loadSkills = useCallback(
    async (silent = false) => {
      const seq = ++loadSeqRef.current;
      if (!silent && !hasDataRef.current) setLoading(true);
      setLoadError(null);
      try {
        const [projRes, libRes] = await Promise.all([
          fetchProjectSkills(projectId),
          listSkills().catch(() => null),
        ]);
        if (!isMounted() || seq !== loadSeqRef.current) return;
        hasDataRef.current = true;
        setData(projRes);
        onCountRef.current?.(projRes.entries.length);
        if (libRes) {
          setGitExclude(libRes.gitExclude);
          setLibrarySkills(libRes.skills);
          setLibraryTargets(libRes.targets ?? []);
        }
      } catch (err: unknown) {
        if (isMounted() && seq === loadSeqRef.current) setLoadError(getErrorMessage(err));
      } finally {
        if (isMounted() && seq === loadSeqRef.current) setLoading(false);
      }
    },
    [isMounted, projectId],
  );

  useEffect(() => {
    void refreshTrigger;
    void loadSkills(hasDataRef.current);
  }, [loadSkills, refreshTrigger]);

  const refreshAfterMutation = useCallback(async () => {
    clearPageCache('skills:');
    await loadSkills(true);
    onChanged?.();
  }, [loadSkills, onChanged]);

  const runMutation = async (opts: {
    action: () => Promise<unknown>;
    successTitle: string;
    errorTitle: string;
    key: string;
    notifyFallback?: boolean;
    onDone?: () => void;
  }) => {
    if (busyKey === opts.key) return;
    setBusyKey(opts.key);
    try {
      const res = await opts.action();
      if (!isMounted()) return;
      if (opts.notifyFallback && res && typeof res === 'object' && 'fallbackReason' in res) {
        notifySkillInstallOutcome(
          opts.successTitle,
          (res as InstallSkillResponse).fallbackReason,
          t,
        );
      } else {
        appToast.success(opts.successTitle);
      }
      opts.onDone?.();
      await refreshAfterMutation();
    } catch (err: unknown) {
      if (isMounted()) appToast.error(opts.errorTitle, getErrorMessage(err));
    } finally {
      if (isMounted()) setBusyKey((cur) => (cur === opts.key ? null : cur));
    }
  };

  const openDir = (path: string, isSkillDir = false) =>
    openLocalPathWithFallback(path, isSkillDir ? openSkillPath : revealDirectory, t);

  const inferredIsGitRepo = useMemo(() => inferProjectIsGitRepo(data), [data]);
  const previewDirName = useMemo(() => {
    const firstSelectedId = installFlow.state.selectedSkillIds[0];
    const selectedSkill = firstSelectedId
      ? librarySkills.find((item) => item.id === firstSelectedId)
      : librarySkills[0];
    return selectedSkill?.dirName ?? null;
  }, [installFlow.state.selectedSkillIds, librarySkills]);
  const { presentation: preInstallGitPresentation, isGitRepo } = useProjectGitExcludePreview({
    open: installFlow.state.phase === 'open',
    projectId,
    dirName: previewDirName,
    gitExcludeSetting: gitExclude,
    inferredIsGitRepo,
  });

  const handleOpenInstallModal = async () => {
    setLastGitExcludeOutcome(null);
    setLibrarySearch('');
    setInstallTargetClientId('shared');
    installFlow.openInstallDialog();
    await runSkillTaskWithToast(
      t('skills.project.loadFailed'),
      async () => {
        const res = await listSkills();
        if (!isMounted()) return;
        setLibrarySkills(res.skills);
        setLibraryTargets(res.targets ?? []);
        setGitExclude(res.gitExclude);
      },
      (busy) => {
        if (isMounted()) setLibraryLoading(busy && librarySkills.length === 0);
      },
    );
  };

  const handleViewDetails = async (entry: ScannedInstalledEntryDto) => {
    if (entry.isManaged && entry.librarySkillId && onOpenLibrarySkill) {
      onOpenLibrarySkill(entry.librarySkillId);
      return;
    }
    if (!entry.isManaged && onOpenExternalSkillPreview) {
      onOpenExternalSkillPreview({
        dirName: entry.dirName,
        displayName: entry.displayName || entry.dirName,
        description: entry.description,
        path: entry.path,
        targetName: entry.targetName,
        sourceClientId: entry.targetClientId || null,
        hasLibraryConflict: entry.hasLibraryConflict,
        librarySkillId: entry.librarySkillId,
        librarySkillNote: entry.librarySkillNote ?? null,
      });
      return;
    }
    const seq = ++previewSeqRef.current;
    setPreview({
      title: t('skills.project.previewTitle', { name: entry.displayName || entry.dirName }),
      subtitle: entry.path,
      loading: true,
    });
    try {
      const loaded = await loadProjectSkillPrimaryPreview(entry);
      if (isMounted() && seq === previewSeqRef.current) {
        setPreview((p) => (p ? { ...p, ...loaded, loading: false } : null));
      }
    } catch (err: unknown) {
      if (isMounted() && seq === previewSeqRef.current) {
        setPreview((p) => (p ? { ...p, loading: false, error: getErrorMessage(err) } : null));
      }
    }
  };

  const invokeProjectInstall = (skill: SkillSummaryDto, forceOverwrite: boolean) =>
    installSkill(skill.id, {
      targetKind: 'project',
      targetId: projectId,
      ...(installTargetClientId !== 'shared' ? { targetClientId: installTargetClientId } : {}),
      forceOverwrite,
    });

  const executeSingleInstall = async (
    skill: SkillSummaryDto,
    forceOverwrite = false,
  ): Promise<'installed' | 'exclude_failed' | 'blocked_or_conflict' | 'error'> => {
    let status: 'installed' | 'exclude_failed' | 'blocked_or_conflict' | 'error' = 'error';
    await runSkillTaskWithToast(
      t('skills.project.installFailed'),
      async () => {
        const res = await invokeProjectInstall(skill, forceOverwrite);
        if (!isMounted()) return;
        const outcome = resolvePostInstallGitExcludeOutcome(res as ProjectInstallResponseExtended, {
          gitExcludeSetting: gitExclude,
          isGitRepo,
        });
        setLastGitExcludeOutcome(outcome.gitState);
        if (outcome.conflict) {
          setConfirmAction({ kind: 'overwrite', skill, conflict: outcome.conflict });
          status = 'blocked_or_conflict';
          return;
        }
        if (outcome.outcome === 'blocked_git_tracked') {
          appToast.error(
            t('skills.project.gitTrackedNotice'),
            t('skills.project.gitTrackedDetail'),
          );
          status = 'blocked_or_conflict';
          return;
        }
        if (outcome.outcome === 'installed_with_exclude_failure') {
          setConfirmAction(null);
          appToast.error(
            outcome.gitState.reason
              ? t('skills.project.gitExcludeFailedWithReason', { reason: outcome.gitState.reason })
              : t('skills.project.gitExcludeFailedNotice'),
            t('skills.project.gitExcludeFailedDetail'),
          );
          await refreshAfterMutation();
          status = 'exclude_failed';
          return;
        }
        if (res.ok) {
          setConfirmAction(null);
          notifySkillInstallOutcome(
            t('skills.project.installedToast', { name: skillTitle(skill), project: projectName }),
            outcome.fallbackReason,
            t,
            true,
          );
          await refreshAfterMutation();
          status = 'installed';
        }
      },
      (busy) => {
        if (isMounted()) setInstallingId(busy ? skill.id : null);
      },
    );
    return status;
  };

  const handleInstallSelectedSkills = async (skills: SkillSummaryDto[]) => {
    if (skills.length === 0 || installingId !== null) return;
    if (skills.length >= 2 && batchJobs) {
      const targetClientId = installTargetClientId;
      installFlow.closeInstallDialog();
      setLastGitExcludeOutcome(null);
      batchJobs.enqueueSkillBatchJob({
        kind: 'install',
        title: t('skills.project.batchInstallJobTitle', { project: projectName }),
        targetLabel: projectName,
        items: [...skills],
        getItemName: (skill) => skillTitle(skill),
        runItem: async (skill) => {
          const res = await installSkill(skill.id, {
            targetKind: 'project',
            targetId: projectId,
            ...(targetClientId !== 'shared' ? { targetClientId } : {}),
            forceOverwrite: false,
          });
          if (res.conflict) {
            return { status: 'skipped', message: t('skills.batch.conflictSkippedMsg') };
          }
          return { status: 'ok' };
        },
        onSettled: () => {
          void refreshAfterMutation();
        },
      });
      return;
    }

    let hadFailure = false;
    for (const skill of skills) {
      const outcome = await executeSingleInstall(skill, false);
      if (outcome !== 'installed') {
        hadFailure = true;
        break;
      }
    }
    if (!hadFailure && isMounted()) installFlow.clearSkillSelection();
  };

  const runDirectAdopt = (entry: ScannedInstalledEntryDto, variantNote?: string) => {
    const payload = buildSafeProjectAdoptPayload({ entry, variantNote, projectName });
    void runMutation({
      key: variantNote !== undefined ? '__adopt__' : `${entry.targetClientId}:${entry.path}`,
      action: () => adoptSkills(payload),
      successTitle: t('skills.project.adoptedToast', { name: skillTitle(entry) }),
      errorTitle: t('skills.project.adoptFailed'),
      onDone: () => {
        setAdoptConflict(null);
        setConfirmAction(null);
      },
    });
  };

  const handleConfirm = async () => {
    if (!confirmAction) return;
    if (confirmAction.kind === 'overwrite') {
      if (confirmAction.conflict.gitTracked) return;
      await executeSingleInstall(confirmAction.skill, true);
      return;
    }
    if (confirmAction.kind === 'first_adopt') {
      runDirectAdopt(confirmAction.entry);
      return;
    }
    const { entry } = confirmAction;
    if (!isProjectManagedSkill(entry, projectId)) return;
    await runMutation({
      key: '__confirm__',
      action: () => uninstallProjectManagedSkill(entry, projectId),
      successTitle: t('skills.project.removedToast', {
        name: skillTitle(entry),
        project: projectName,
      }),
      errorTitle: t('skills.project.removeFailed'),
      onDone: () => setConfirmAction(null),
    });
  };

  const handleEntryAction = (
    entry: ScannedInstalledEntryDto,
    kind: 'sync' | 'repair' | 'adopt',
  ) => {
    if (kind === 'adopt') {
      if (entry.hasLibraryConflict) {
        setAdoptConflict({ entry, note: projectName });
        return;
      }
      if (librarySkills.length === 0) {
        setConfirmAction({ kind: 'first_adopt', entry });
        return;
      }
      runDirectAdopt(entry);
      return;
    }
    const [successKey, errorKey] = ENTRY_ACTION_KEYS[kind];
    void runMutation({
      key: `${entry.targetClientId}:${entry.path}`,
      action: () => executeProjectSkillAction({ entry, kind }),
      successTitle: t(successKey, { name: skillTitle(entry) }),
      errorTitle: t(errorKey),
      notifyFallback: true,
    });
  };

  const installedIds = useMemo(() => {
    const ids = new Set<string>();
    if (!data) return ids;
    const destination = data.primarySkillsDir.replaceAll('\\', '/').replace(/\/+$/, '');
    for (const entry of data.entries) {
      if (!isProjectManagedSkill(entry, projectId) || !entry.librarySkillId) continue;
      if (installTargetClientId !== 'shared') {
        if (entry.targetClientId === installTargetClientId) ids.add(entry.librarySkillId);
        continue;
      }
      const path = entry.path.replaceAll('\\', '/');
      if (path.slice(0, path.lastIndexOf('/')) === destination) ids.add(entry.librarySkillId);
    }
    return ids;
  }, [data, installTargetClientId, projectId]);

  const libraryContentHashes = useMemo(
    () => new Set(librarySkills.map((skill) => skill.contentHash).filter(Boolean)),
    [librarySkills],
  );
  const { librarySourceRefs, libraryLogoIds } = useMemo(() => {
    const libraryLogoIds = new Map<string, string>();
    const map = new Map<string, string>();
    for (const skill of librarySkills) {
      if (skill.sourceType === 'git' && skill.sourceRef) map.set(skill.id, skill.sourceRef);
      if (skill.logoId) libraryLogoIds.set(skill.id, skill.logoId);
    }
    return { librarySourceRefs: map, libraryLogoIds };
  }, [librarySkills]);

  const entries = data?.entries ?? [];
  const filteredEntries = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return entries;
    return entries.filter((entry) =>
      `${entry.displayName || ''} ${entry.dirName} ${entry.description || ''} ${entry.librarySkillNote || ''}`
        .toLowerCase()
        .includes(query),
    );
  }, [entries, searchQuery]);

  const partitions = useMemo(
    () => partitionProjectSkills(filteredEntries, librarySourceRefs),
    [filteredEntries, librarySourceRefs],
  );

  useEffect(() => {
    setSelectedPaths((prev) =>
      pruneSelectionSet(prev, new Set(filteredEntries.map((entry) => entry.path))),
    );
  }, [filteredEntries]);

  const selectedEntries = useMemo(
    () => filteredEntries.filter((entry) => selectedPaths.has(entry.path)),
    [filteredEntries, selectedPaths],
  );
  const isEntryAdoptableInProject = useCallback(
    (entry: ScannedInstalledEntryDto) =>
      resolveProjectSkillOriginAndStatus(entry, {
        projectId,
        isGitRepo,
        libraryContentHashes,
      }).canImportToLibrary,
    [isGitRepo, libraryContentHashes, projectId],
  );
  const visibleUnimportedEntries = useMemo(
    () => filteredEntries.filter(isEntryAdoptableInProject),
    [filteredEntries, isEntryAdoptableInProject],
  );
  const selectedUnimportedEntries = useMemo(
    () => selectedEntries.filter(isEntryAdoptableInProject),
    [isEntryAdoptableInProject, selectedEntries],
  );
  const removalBuckets = useMemo(
    () => partitionSelectedProjectSkillsForRemoval(selectedEntries, projectId),
    [projectId, selectedEntries],
  );
  const removableEntries = useMemo(
    () => [...removalBuckets.managed, ...removalBuckets.local],
    [removalBuckets],
  );

  const allVisibleSelected =
    filteredEntries.length > 0 && filteredEntries.every((entry) => selectedPaths.has(entry.path));
  const allVisibleUnimportedSelected =
    visibleUnimportedEntries.length > 0 &&
    visibleUnimportedEntries.every((entry) => selectedPaths.has(entry.path));

  const handleBulkAdopt = () => {
    if (selectedUnimportedEntries.length === 0) return;
    const targets = selectedUnimportedEntries;
    const actions: AdoptSkillsPayload['actions'] = targets.flatMap(
      (entry) => buildSafeProjectAdoptPayload({ entry, projectName }).actions,
    );
    void runMutation({
      key: '__bulk_adopt__',
      action: () => adoptSkills({ actions }),
      successTitle: t('skills.common.importedCountToast', { count: targets.length }),
      errorTitle: t('skills.project.adoptFailed'),
      onDone: () => {
        setSelectedPaths(new Set());
        setBulkMode(false);
      },
    });
  };

  const handleConfirmBulkRemove = async () => {
    if (removableEntries.length === 0) return;
    const itemsToRemove = [...removableEntries];
    const runSingleRemove = async (entry: ScannedInstalledEntryDto) => {
      if (isProjectManagedSkill(entry, projectId)) {
        await uninstallProjectManagedSkill(entry, projectId);
      } else {
        await removeUnmanagedSkill({ dir: entry.path });
      }
    };

    if (batchJobs) {
      setBulkRemoveOpen(false);
      setSelectedPaths(new Set());
      setBulkMode(false);
      batchJobs.enqueueSkillBatchJob({
        kind: 'remove',
        title: t('skills.project.batchRemoveJobTitle', { project: projectName }),
        targetLabel: projectName,
        items: itemsToRemove,
        getItemName: (entry) => skillTitle(entry),
        runItem: async (entry) => {
          await runSingleRemove(entry);
          return { status: 'ok' };
        },
        onSettled: () => {
          void refreshAfterMutation();
        },
      });
      return;
    }

    await runMutation({
      key: '__bulk_remove__',
      action: async () => {
        for (const entry of itemsToRemove) {
          await runSingleRemove(entry);
        }
      },
      successTitle: t('skills.project.bulkRemovedToast', {
        count: itemsToRemove.length,
        project: projectName,
      }),
      errorTitle: t('skills.project.removeFailed'),
      onDone: () => {
        setBulkRemoveOpen(false);
        setSelectedPaths(new Set());
        setBulkMode(false);
      },
    });
  };

  const handleAddedForProjectReturn = (result: ProjectAddSkillReturnResult) => {
    const activeHandoff = installFlow.state.handoff;
    if (!activeHandoff) return;
    setLibrarySkills((prev) => {
      const byId = new Map(prev.map((item) => [item.id, item]));
      for (const added of result.addedSkills) byId.set(added.id, added);
      return Array.from(byId.values());
    });
    setLastGitExcludeOutcome(null);
    setLibrarySearch('');
    installFlow.completeEmptyLibraryHandoff({
      handoffToken: activeHandoff.handoffToken,
      projectId: result.projectId,
      addedSkills: result.addedSkills,
      installedIds,
    });
    onChanged?.();
    void listSkills()
      .then((res) => {
        if (!isMounted()) return;
        setLibrarySkills(res.skills);
        setLibraryTargets(res.targets ?? []);
        setGitExclude(res.gitExclude);
      })
      .catch(() => {});
  };

  const handleCancelProjectReturn = () => {
    const activeHandoff = installFlow.state.handoff;
    if (!activeHandoff) return;
    installFlow.cancelEmptyLibraryHandoff(activeHandoff.handoffToken, false);
  };

  const junctionInfo = data?.junctionRedirection
    ? parseJunctionRedirection(data.junctionRedirection)
    : null;
  const isGitTrackedOverwrite =
    confirmAction?.kind === 'overwrite' && Boolean(confirmAction.conflict.gitTracked);
  const confirmSpec = confirmAction
    ? confirmAction.kind === 'overwrite'
      ? {
          ...formatInstallConflictDialog(
            confirmAction.conflict,
            skillTitle(confirmAction.skill),
            t,
            'project',
          ),
          destructive: true,
          busy: Boolean(installingId),
        }
      : confirmAction.kind === 'first_adopt'
        ? {
            title: t('skills.adopt.confirmTitle', { name: skillTitle(confirmAction.entry) }),
            description: `${t('skills.adopt.valueExplain')} ${confirmAction.entry.path}`,
            confirmText: t('skills.common.adoptToLibrary'),
            destructive: false,
            busy: busyKey === `${confirmAction.entry.targetClientId}:${confirmAction.entry.path}`,
          }
        : {
            title: t('skills.project.removeTitle', {
              name: skillTitle(confirmAction.entry),
              project: projectName,
            }),
            description: t('skills.project.removeDesc'),
            confirmText: t('skills.common.remove'),
            destructive: true,
            busy: busyKey === '__confirm__',
          }
    : null;

  return {
    t,
    installTriggerRef,
    installFlow,
    data,
    gitExclude,
    librarySkills,
    libraryTargets,
    installTargetClientId,
    setInstallTargetClientId,
    loading,
    loadError,
    busyKey,
    searchQuery,
    setSearchQuery,
    bulkMode,
    setBulkMode,
    groupBySkill,
    toggleGroupBySkill: () =>
      setGroupBySkill((prev) => {
        const next = !prev;
        saveProjectSkillsGroupPref(next);
        return next;
      }),
    viewMode,
    changeViewMode: (next: SkillsViewMode) => {
      setViewMode(next);
      saveProjectSkillsViewModePref(next);
    },
    collapsedGroups,
    toggleCollapseGroup: (key: string) =>
      setCollapsedGroups((prev) => toggleSelectionSet(prev, key)),
    selectedPaths,
    setSelectedPaths,
    bulkRemoveOpen,
    setBulkRemoveOpen,
    confirmAction,
    setConfirmAction,
    adoptConflict,
    setAdoptConflict,
    libraryLoading,
    librarySearch,
    setLibrarySearch,
    installingId,
    lastGitExcludeOutcome,
    setLastGitExcludeOutcome,
    preview,
    setPreview,
    preInstallGitPresentation,
    isGitRepo,
    installedIds,
    libraryContentHashes,
    librarySourceRefs,
    libraryLogoIds,
    entries,
    filteredEntries,
    partitions,
    selectedEntries,
    visibleUnimportedEntries,
    selectedUnimportedEntries,
    removalBuckets,
    removableEntries,
    allVisibleSelected,
    allVisibleUnimportedSelected,
    junctionInfo,
    isGitTrackedOverwrite,
    confirmSpec,
    openDir,
    handleOpenInstallModal,
    handleViewDetails,
    executeSingleInstall,
    handleInstallSelectedSkills,
    runDirectAdopt,
    handleConfirm,
    handleEntryAction,
    handleBulkAdopt,
    handleConfirmBulkRemove,
    handleAddedForProjectReturn,
    handleCancelProjectReturn,
  };
}
