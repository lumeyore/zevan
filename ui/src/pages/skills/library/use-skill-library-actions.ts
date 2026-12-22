import { useCallback, useRef, useState } from 'react';
import type { SkillAgentStripTarget } from '@/components/skills';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { useOptionalSkillBatchJobs } from '@/lib/skill-batch-jobs';
import {
  formatInstallConflictDialog,
  notifyBatchInstallOutcome,
  notifySkillInstallOutcome,
  runSkillTaskWithToast,
} from '@/lib/skill-boundary';
import {
  installSkill,
  openLocalPathWithFallback,
  openSkillPath,
  repairSkillInstall,
  type SkillClientDto,
  type SkillInstallConflictDto,
  type SkillInstallMode,
  type SkillSummaryDto,
  syncSkillInstall,
  toggleAllSkillClients,
  uninstallSkill,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import {
  enqueueLibraryInstallBatch,
  enqueueLibraryToggleAllBatch,
  enqueueLibraryUninstallBatch,
  runInlineGroupAllClients,
  runInlineGroupClient,
  runInlineGroupShared,
} from './library-strip-batch';
import {
  buildClientStripTargets,
  clientSharesUniversalDir,
  findSharedInstall,
  findSharedTarget,
  getSharedBadgeState,
  SHARED_TARGET_ID,
} from './skill-helpers';

import { useSkillLibraryProjectActions } from './use-library-project-and-tag-actions';
import {
  type ConflictSkillMeta,
  type PendingInstallConflict,
  toPendingConflict,
  useSkillConflictQueue,
} from './use-skill-conflict-queue';
import { useSkillLibraryGitActions } from './use-skill-library-git-actions';

export type { PendingInstallConflict };

export interface UseSkillLibraryActionsOptions {
  targets?: readonly SkillClientDto[];
  onRefresh: (() => Promise<unknown>) | (() => void);
  onChanged?: () => void;
}

/** Shared 1-click install, uninstall-with-Undo, sync, repair, conflict, and open-dir controller. */
export function useSkillLibraryActions({
  targets,
  onRefresh,
  onChanged,
}: UseSkillLibraryActionsOptions) {
  const { t } = useI18n();
  const batchJobs = useOptionalSkillBatchJobs();
  const isMounted = useIsMounted();
  const busyKeysRef = useRef<Set<string>>(new Set());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  const hasSkillLockSync = useCallback((skillId: string): boolean => {
    const prefix = `${skillId}:`;
    for (const key of busyKeysRef.current) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }, []);

  const markBusy = useCallback(
    (key: string, busy: boolean) => {
      if (busy) busyKeysRef.current.add(key);
      else busyKeysRef.current.delete(key);
      if (isMounted()) {
        setBusyKeys(new Set(busyKeysRef.current));
      }
    },
    [isMounted],
  );

  const notifyMutation = useCallback(async () => {
    clearPageCache('skills:');
    if (!isMounted()) return;
    onChanged?.();
    await onRefresh();
  }, [isMounted, onChanged, onRefresh]);

  const conflictState = useSkillConflictQueue({ t, batchJobs, notifyMutation });
  const { queueConflicts, enqueueSingleConflict, queueBatchConflicts } = conflictState;

  const resolveConflictTargetLabel = useCallback(
    (conflict: SkillInstallConflictDto): string => {
      if (conflict.targetKind === 'shared' || conflict.targetId === SHARED_TARGET_ID) {
        return t('skills.sharedDir.label');
      }
      const clientId = conflict.targetClientId || conflict.targetId;
      const matched = targets?.find(
        (item) => item.id === clientId || item.id === conflict.targetId,
      );
      return matched?.displayName || clientId;
    },
    [t, targets],
  );

  const openDirectory = useCallback(
    (targetPath: string) => {
      const trimmed = targetPath.trim();
      return trimmed ? openLocalPathWithFallback(trimmed, openSkillPath, t) : Promise.resolve();
    },
    [t],
  );

  const runLockedSkillTask = useCallback(
    (skillId: string, busyKey: string, task: () => Promise<void>) => {
      if (busyKeysRef.current.has(busyKey) || hasSkillLockSync(skillId)) return Promise.resolve();
      return runSkillTaskWithToast(t('skills.library.actionFailed'), task, (b) =>
        markBusy(busyKey, b),
      );
    },
    [hasSkillLockSync, markBusy, t],
  );

  const commitSingleInstall = useCallback(
    async (
      skill: ConflictSkillMeta,
      targetLabel: string,
      payload: Parameters<typeof installSkill>[1],
      toastKey: 'skills.library.installedToast' | 'skills.library.undoneToast',
      onConflictFallback?: (conflict: SkillInstallConflictDto) => void,
    ): Promise<boolean> => {
      const res = await installSkill(skill.id, payload);
      if (res.conflict) {
        if (onConflictFallback) onConflictFallback(res.conflict);
        else enqueueSingleConflict(skill, targetLabel, res.conflict);
        return false;
      }
      await notifyMutation();
      notifySkillInstallOutcome(
        t(toastKey, { name: skill.dirName, target: targetLabel }),
        res.fallbackReason,
        t,
        true,
      );
      return true;
    },
    [enqueueSingleConflict, notifyMutation, t],
  );

  const pushUninstallUndoToast = useCallback(
    (params: {
      skill: SkillSummaryDto;
      targetKind: 'shared' | 'client' | 'project';
      targetId: string;
      targetClientId?: string | null;
      targetLabel: string;
      previousMode?: SkillInstallMode;
    }) => {
      const { skill, targetKind, targetId, targetClientId, targetLabel, previousMode } = params;
      let undone = false;
      appToast.show({
        title: t('skills.library.removedToast', { target: targetLabel }),
        description: t('skills.library.removedToastDesc'),
        status: 'neutral',
        duration: 4200,
        action: {
          label: t('skills.library.undoAction'),
          onClick: (toastItem) => {
            if (undone) return;
            undone = true;
            appToast.dismiss(toastItem.id);
            void runSkillTaskWithToast(t('skills.library.actionFailed'), async () => {
              await commitSingleInstall(
                skill,
                targetLabel,
                {
                  targetKind,
                  targetId,
                  ...(targetClientId !== undefined ? { targetClientId } : {}),
                  mode: previousMode ?? null,
                  forceOverwrite: false,
                },
                'skills.library.undoneToast',
                (conflict) => {
                  if (isMounted()) enqueueSingleConflict(skill, targetLabel, conflict);
                  else
                    appToast.error(
                      t('skills.library.actionFailed'),
                      formatInstallConflictDialog(conflict, skill.dirName, t).description,
                    );
                },
              );
            });
          },
        },
      });
    },
    [commitSingleInstall, enqueueSingleConflict, isMounted, t],
  );

  const runMaintenance = useCallback(
    async (run: () => Promise<{ fallbackReason?: string | null }>, title: string) => {
      const res = await run();
      await notifyMutation();
      notifySkillInstallOutcome(title, res.fallbackReason, t);
    },
    [notifyMutation, t],
  );

  const toggleTarget = useCallback(
    async (params: {
      skill: SkillSummaryDto;
      busyKey: string;
      targetKind: 'shared' | 'client' | 'project';
      targetId: string;
      targetClientId?: string | null;
      targetLabel: string;
      active: boolean;
      status: string;
      install?: { id: string; mode?: SkillInstallMode | string };
    }) => {
      const {
        skill,
        busyKey,
        targetKind,
        targetId,
        targetClientId,
        targetLabel,
        active,
        status,
        install,
      } = params;
      await runLockedSkillTask(skill.id, busyKey, async () => {
        if (status === 'stale' && install) {
          await runMaintenance(
            () => syncSkillInstall(install.id),
            t('skills.library.syncedToast', { target: targetLabel }),
          );
          return;
        }
        if (status === 'broken' && install) {
          await runMaintenance(
            () => repairSkillInstall(install.id),
            t('skills.library.repairedToast', { target: targetLabel }),
          );
          return;
        }
        if (active) {
          const prevMode: SkillInstallMode = install?.mode === 'copy' ? 'copy' : 'link';
          await uninstallSkill(skill.id, {
            targetKind,
            targetId,
            ...(targetClientId !== undefined ? { targetClientId } : {}),
          });
          await notifyMutation();
          pushUninstallUndoToast({
            skill,
            targetKind,
            targetId,
            targetClientId,
            targetLabel,
            previousMode: prevMode,
          });
          return;
        }
        await commitSingleInstall(
          skill,
          targetLabel,
          {
            targetKind,
            targetId,
            ...(targetClientId !== undefined ? { targetClientId } : {}),
          },
          'skills.library.installedToast',
        );
      });
    },
    [
      commitSingleInstall,
      notifyMutation,
      pushUninstallUndoToast,
      runLockedSkillTask,
      runMaintenance,
      t,
    ],
  );

  const toggleShared = useCallback(
    async (skill: SkillSummaryDto) => {
      const { active, status, install } = getSharedBadgeState(skill);
      await toggleTarget({
        skill,
        busyKey: `${skill.id}:shared`,
        targetKind: 'shared',
        targetId: SHARED_TARGET_ID,
        targetLabel: t('skills.sharedDir.label'),
        active,
        status: status === 'stale' ? 'stale' : status === 'broken' ? 'broken' : 'installed',
        install: install ?? undefined,
      });
    },
    [t, toggleTarget],
  );

  const toggleClient = useCallback(
    async (skill: SkillSummaryDto, target: SkillAgentStripTarget) => {
      const sharesSameDir =
        Boolean(target.sharesUniversalDir) ||
        clientSharesUniversalDir(
          targets?.find((item) => item.id === target.id),
          findSharedTarget(targets ?? [])?.globalDir,
        );
      if (target.status === 'via_shared' && sharesSameDir) {
        appToast.info(t('skills.strip.viaSharedSameDirToast', { name: target.name }));
        return;
      }

      const install = skill.installs.find(
        (inst) => inst.targetKind === 'client' && inst.targetId === target.id,
      );
      await toggleTarget({
        skill,
        busyKey: `${skill.id}:${target.id}`,
        targetKind: 'client',
        targetId: target.id,
        targetLabel: target.name,
        active: target.status === 'installed' && Boolean(install),
        status: target.status,
        install,
      });
    },
    [t, targets, toggleTarget],
  );

  const toggleAllClients = useCallback(
    async (skill: SkillSummaryDto, allActive: boolean) => {
      await runLockedSkillTask(skill.id, `${skill.id}:all`, async () => {
        const res = await toggleAllSkillClients(skill.id, { enable: !allActive });
        await notifyMutation();
        const summaryTitle = allActive
          ? t('skills.library.allDisabledToast')
          : t('skills.library.allEnabledToast');
        if (res.conflicts.length > 0) {
          queueConflicts(
            res.conflicts.map((conflict) =>
              toPendingConflict(skill, resolveConflictTargetLabel(conflict), conflict),
            ),
          );
          if (!allActive && res.installedTargets.length === 0) {
            appToast.info(t('skills.library.allConflictsNote', { count: res.conflicts.length }));
          } else {
            appToast.info(
              summaryTitle,
              t('skills.library.allConflictsNote', { count: res.conflicts.length }),
            );
          }
        } else {
          notifyBatchInstallOutcome(
            summaryTitle,
            allActive ? [] : res.fallbackReasons,
            t,
            !allActive,
          );
        }
      });
    },
    [notifyMutation, queueConflicts, resolveConflictTargetLabel, runLockedSkillTask, t],
  );

  const hasGroupLockSync = useCallback((repoKey: string): boolean => {
    const prefix = `group:${repoKey}:`;
    for (const key of busyKeysRef.current) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }, []);

  const runLockedGroupTask = useCallback(
    (repoKey: string, actionKey: string, task: () => Promise<void>) => {
      const busyKey = `group:${repoKey}:${actionKey}`;
      if (busyKeysRef.current.has(busyKey) || hasGroupLockSync(repoKey)) return Promise.resolve();
      return runSkillTaskWithToast(t('skills.library.actionFailed'), task, (b) =>
        markBusy(busyKey, b),
      );
    },
    [hasGroupLockSync, markBusy, t],
  );

  const toggleGroupShared = useCallback(
    async (repoKey: string, skills: readonly SkillSummaryDto[], groupLabel = repoKey) => {
      if (skills.length === 0) return;
      const missing = skills.filter((skill) => !findSharedInstall(skill));
      const sharedLabel = t('skills.sharedDir.label');
      if (batchJobs) {
        if (
          missing.length === 0 &&
          enqueueLibraryUninstallBatch({
            enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
            groupKey: repoKey,
            groupLabel,
            targetKind: 'shared',
            targetId: SHARED_TARGET_ID,
            targetLabel: sharedLabel,
            skills,
            t,
          })
        ) {
          return;
        }
        if (
          missing.length >= 2 &&
          enqueueLibraryInstallBatch({
            enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
            groupKey: repoKey,
            title: t('skills.batch.jobTitleEnable', { group: groupLabel, target: sharedLabel }),
            targetKind: 'shared',
            targetId: SHARED_TARGET_ID,
            targetLabel: sharedLabel,
            skills: missing,
            t,
            onConflicts: queueBatchConflicts,
          })
        ) {
          return;
        }
      }
      await runLockedGroupTask(repoKey, 'shared', () =>
        runInlineGroupShared({
          skills,
          missing,
          sharedLabel,
          t,
          notifyMutation,
          onConflicts: queueBatchConflicts,
        }),
      );
    },
    [batchJobs, notifyMutation, queueBatchConflicts, runLockedGroupTask, t],
  );

  const toggleGroupClient = useCallback(
    async (
      repoKey: string,
      skills: readonly SkillSummaryDto[],
      target: SkillAgentStripTarget,
      groupLabel = repoKey,
    ) => {
      if (skills.length === 0) return;
      const sharesSameDir =
        Boolean(target.sharesUniversalDir) ||
        clientSharesUniversalDir(
          targets?.find((item) => item.id === target.id),
          findSharedTarget(targets ?? [])?.globalDir,
        );
      if (target.status === 'via_shared' && sharesSameDir) {
        appToast.info(t('skills.strip.viaSharedSameDirToast', { name: target.name }));
        return;
      }

      const isRemoving = target.status === 'installed';
      const missingSkills = isRemoving
        ? []
        : skills.filter((skill) => {
            if (target.status === 'via_shared') {
              return !skill.installs.some(
                (inst) => inst.targetKind === 'client' && inst.targetId === target.id,
              );
            }
            const matchedTarget = buildClientStripTargets(skill, targets ?? []).find(
              (item) => item.id === target.id,
            );
            return matchedTarget?.status === 'not_installed';
          });

      if (batchJobs) {
        if (isRemoving) {
          const directSkills = skills.filter((skill) =>
            skill.installs.some(
              (inst) => inst.targetKind === 'client' && inst.targetId === target.id,
            ),
          );
          if (
            enqueueLibraryUninstallBatch({
              enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
              groupKey: repoKey,
              groupLabel,
              targetKind: 'client',
              targetId: target.id,
              targetLabel: target.name,
              skills: directSkills,
              t,
            })
          ) {
            return;
          }
        } else if (
          enqueueLibraryInstallBatch({
            enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
            groupKey: repoKey,
            title: t('skills.batch.jobTitleEnable', { group: groupLabel, target: target.name }),
            targetKind: 'client',
            targetId: target.id,
            targetLabel: target.name,
            skills: missingSkills,
            t,
            onConflicts: queueBatchConflicts,
          })
        ) {
          return;
        }
      }

      await runLockedGroupTask(repoKey, target.id, () =>
        runInlineGroupClient({
          skills,
          missingSkills,
          targetId: target.id,
          targetName: target.name,
          isRemoving,
          t,
          notifyMutation,
          onConflicts: queueBatchConflicts,
        }),
      );
    },
    [batchJobs, notifyMutation, queueBatchConflicts, runLockedGroupTask, t, targets],
  );

  const toggleGroupAllClients = useCallback(
    async (
      repoKey: string,
      skills: readonly SkillSummaryDto[],
      allActive: boolean,
      groupLabel = repoKey,
    ) => {
      if (skills.length === 0) return;
      if (
        batchJobs &&
        enqueueLibraryToggleAllBatch({
          enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
          groupKey: repoKey,
          groupLabel,
          allActive,
          skills,
          targetLabel: t('skills.local.stripAllTargetsLabel'),
          t,
          resolveConflictTargetLabel,
          onConflicts: queueBatchConflicts,
        })
      ) {
        return;
      }
      await runLockedGroupTask(repoKey, 'all', () =>
        runInlineGroupAllClients({
          skills,
          allActive,
          t,
          notifyMutation,
          resolveConflictTargetLabel,
          onConflicts: queueBatchConflicts,
        }),
      );
    },
    [
      batchJobs,
      notifyMutation,
      queueBatchConflicts,
      resolveConflictTargetLabel,
      runLockedGroupTask,
      t,
    ],
  );

  const gitActions = useSkillLibraryGitActions({
    t,
    notifyMutation,
    runLockedSkillTask,
    runLockedGroupTask,
  });

  const projectActions = useSkillLibraryProjectActions({
    t,
    batchJobs,
    notifyMutation,
    queueBatchConflicts,
    runLockedGroupTask,
    toggleTarget,
  });

  const isSkillBusy = useCallback(
    (skillId: string) => {
      for (const key of busyKeys) {
        if (key.startsWith(`${skillId}:`)) return true;
      }
      return false;
    },
    [busyKeys],
  );

  const isSharedBusy = useCallback(
    (skillId: string) => busyKeys.has(`${skillId}:shared`) || busyKeys.has(`${skillId}:all`),
    [busyKeys],
  );

  const isGroupBusy = useCallback(
    (repoKey: string) => {
      const prefix = `group:${repoKey}:`;
      for (const key of busyKeys) {
        if (key.startsWith(prefix)) return true;
      }
      return false;
    },
    [busyKeys],
  );

  const isGroupUpdating = useCallback(
    (repoKey: string) => busyKeys.has(`group:${repoKey}:update`),
    [busyKeys],
  );

  const isGroupChecking = useCallback(
    (repoKey: string) => busyKeys.has(`group:${repoKey}:check-updates`),
    [busyKeys],
  );

  const isSkillGitUpdating = useCallback(
    (skillId: string) => busyKeys.has(`${skillId}:git-update`),
    [busyKeys],
  );

  const sharedInstalledFor = useCallback(
    (skill: SkillSummaryDto) => Boolean(findSharedInstall(skill)),
    [],
  );

  return {
    activeConflict: conflictState.activeConflict,
    conflictDialogTarget: conflictState.conflictDialogTarget,
    conflictBusy: conflictState.conflictBusy,
    queueConflicts,
    confirmOverwriteConflict: conflictState.confirmOverwriteConflict,
    dismissCurrentConflict: conflictState.dismissCurrentConflict,
    handleConflictDriftResolved: conflictState.handleConflictDriftResolved,
    openDirectory,
    openSourceUrl: gitActions.openSourceUrl,
    toggleShared,
    toggleClient,
    toggleAllClients,
    toggleProject: projectActions.toggleProject,
    toggleGroupShared,
    toggleGroupClient,
    toggleGroupAllClients,
    toggleGroupProject: projectActions.toggleGroupProject,
    updateRepoGroup: gitActions.updateRepoGroup,
    checkRepoGroupUpdates: gitActions.checkRepoGroupUpdates,
    checkSingleSkillUpdate: gitActions.checkSingleSkillUpdate,
    pullSingleSkillUpdate: gitActions.pullSingleSkillUpdate,
    isSkillBusy,
    isSharedBusy,
    isGroupBusy,
    isGroupUpdating,
    isGroupChecking,
    isSkillGitUpdating,
    sharedInstalledFor,
  };
}
