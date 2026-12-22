import { useCallback, useState } from 'react';
import type { TranslateFn } from '@/lib/i18n';
import type { EnqueueSkillBatchJobOptions } from '@/lib/skill-batch-jobs';
import { notifySkillInstallOutcome, runSkillTaskWithToast } from '@/lib/skill-boundary';
import { installSkill, type SkillInstallConflictDto } from '@/lib/skills-api';
import {
  type ConflictBatchEntry,
  enqueueLibraryBatchTakeover,
  runInlineBatchTakeover,
} from './library-strip-batch';
import {
  buildBatchTakeoverConflictDialogTarget,
  buildConflictDialogTarget,
  type InstallConflictDialogTarget,
} from './SkillInstallConflictDialog';

export interface PendingInstallConflict {
  skillId: string;
  skillName: string;
  skillDisplayName?: string;
  skillVariantNote?: string | null;
  skillContentHash?: string | null;
  targetLabel: string;
  conflict: SkillInstallConflictDto;
}

export interface ConflictSkillMeta {
  id: string;
  dirName: string;
  displayName?: string | null;
  variantNote?: string | null;
  contentHash?: string | null;
}

/** Converts a skill and install conflict DTO into a pending conflict entry */
export function toPendingConflict(
  skill: ConflictSkillMeta,
  targetLabel: string,
  conflict: SkillInstallConflictDto,
): PendingInstallConflict {
  return {
    skillId: conflict.skillId || skill.id,
    skillName: skill.dirName,
    skillDisplayName: skill.displayName || skill.dirName,
    skillVariantNote: skill.variantNote ?? null,
    skillContentHash: skill.contentHash ?? null,
    targetLabel,
    conflict,
  };
}

/** Returns true when a conflict is an identical unmanaged copy eligible for symlink takeover */
export function isSameContentTakeoverConflict(item: PendingInstallConflict): boolean {
  return (
    !item.conflict.gitTracked &&
    Boolean(
      item.conflict.existingHash &&
        item.skillContentHash &&
        item.conflict.existingHash === item.skillContentHash,
    )
  );
}

export interface UseSkillConflictQueueOptions {
  t: TranslateFn;
  batchJobs: {
    enqueueSkillBatchJob: <T>(options: EnqueueSkillBatchJobOptions<T>) => string;
  } | null;
  notifyMutation: () => Promise<void>;
}

/** Manages install conflict queue, coalescing >= 2 identical copies into one upfront batch takeover dialog */
export function useSkillConflictQueue({
  t,
  batchJobs,
  notifyMutation,
}: UseSkillConflictQueueOptions) {
  const [conflictQueue, setConflictQueue] = useState<PendingInstallConflict[]>([]);
  const [conflictBusy, setConflictBusy] = useState(false);

  const queueConflicts = useCallback((items: PendingInstallConflict[]) => {
    if (items.length === 0) return;
    setConflictQueue((prev) => [...prev, ...items]);
  }, []);

  const enqueueSingleConflict = useCallback(
    (skill: ConflictSkillMeta, targetLabel: string, conflict: SkillInstallConflictDto) => {
      queueConflicts([toPendingConflict(skill, targetLabel, conflict)]);
    },
    [queueConflicts],
  );

  const queueBatchConflicts = useCallback(
    (entries: ConflictBatchEntry[]) => {
      queueConflicts(entries.map((e) => toPendingConflict(e.skill, e.targetLabel, e.conflict)));
    },
    [queueConflicts],
  );

  const batchSameContentConflicts = conflictQueue.filter(isSameContentTakeoverConflict);
  const isBatchTakeoverMode = batchSameContentConflicts.length >= 2;

  const confirmOverwriteConflict = useCallback(async () => {
    if (conflictBusy || conflictQueue.length === 0) return;
    if (isBatchTakeoverMode) {
      const takeoverItems = [...batchSameContentConflicts];
      if (
        batchJobs &&
        enqueueLibraryBatchTakeover({
          enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
          items: takeoverItems,
          t,
        })
      ) {
        setConflictQueue([]);
        return;
      }
      await runSkillTaskWithToast(
        t('skills.library.actionFailed'),
        async () => {
          await runInlineBatchTakeover({ items: takeoverItems, t, notifyMutation });
          setConflictQueue([]);
        },
        setConflictBusy,
      );
      return;
    }

    const active = conflictQueue[0];
    if (!active || active.conflict.gitTracked) return;
    await runSkillTaskWithToast(
      t('skills.library.actionFailed'),
      async () => {
        const res = await installSkill(active.skillId, {
          targetKind: active.conflict.targetKind,
          targetId: active.conflict.targetId,
          targetClientId: active.conflict.targetClientId || null,
          forceOverwrite: true,
        });
        const nextConflict = res.conflict;
        if (nextConflict) {
          setConflictQueue((prev) => [
            toPendingConflict(
              {
                id: active.skillId,
                dirName: active.skillName,
                displayName: active.skillDisplayName,
                variantNote: active.skillVariantNote,
                contentHash: active.skillContentHash ?? undefined,
              },
              active.targetLabel,
              nextConflict,
            ),
            ...prev.slice(1),
          ]);
          return;
        }
        await notifyMutation();
        notifySkillInstallOutcome(
          t('skills.library.installedToast', {
            name: active.skillName,
            target: active.targetLabel,
          }),
          res.fallbackReason,
          t,
          true,
        );
        setConflictQueue((prev) => prev.slice(1));
      },
      setConflictBusy,
    );
  }, [
    batchJobs,
    batchSameContentConflicts,
    conflictBusy,
    conflictQueue,
    isBatchTakeoverMode,
    notifyMutation,
    t,
  ]);

  const dismissCurrentConflict = useCallback(() => {
    if (conflictBusy) return;
    setConflictQueue((prev) => (isBatchTakeoverMode ? [] : prev.slice(1)));
  }, [conflictBusy, isBatchTakeoverMode]);

  const handleConflictDriftResolved = useCallback(async () => {
    setConflictQueue((prev) => prev.slice(1));
    await notifyMutation();
  }, [notifyMutation]);

  const activeConflict = isBatchTakeoverMode
    ? (batchSameContentConflicts[0] ?? null)
    : (conflictQueue[0] ?? null);
  const conflictDialogTarget: InstallConflictDialogTarget | null = isBatchTakeoverMode
    ? buildBatchTakeoverConflictDialogTarget({
        items: batchSameContentConflicts.map((item) => ({
          skillName: item.skillDisplayName || item.skillName,
          targetLabel: item.targetLabel,
          targetPath: item.conflict.targetPath,
        })),
        skippedOtherCount: conflictQueue.length - batchSameContentConflicts.length,
        t,
      })
    : activeConflict
      ? buildConflictDialogTarget({
          skillId: activeConflict.skillId,
          skillName: activeConflict.skillName,
          skillDisplayName: activeConflict.skillDisplayName,
          skillVariantNote: activeConflict.skillVariantNote,
          skillContentHash: activeConflict.skillContentHash,
          targetLabel: activeConflict.targetLabel,
          conflict: activeConflict.conflict,
          t,
        })
      : null;

  return {
    activeConflict,
    conflictDialogTarget,
    conflictBusy,
    queueConflicts,
    enqueueSingleConflict,
    queueBatchConflicts,
    confirmOverwriteConflict,
    dismissCurrentConflict,
    handleConflictDriftResolved,
  };
}
