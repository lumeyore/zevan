import { useCallback } from 'react';
import { ApiError } from '@/lib/api';
import { openWebUrl, sanitizeWebUrl } from '@/lib/git-url';
import type { TranslateFn } from '@/lib/i18n';
import { useOptionalSkillBatchJobs } from '@/lib/skill-batch-jobs';
import { runSkillTaskWithToast } from '@/lib/skill-boundary';
import { checkSkillUpdates, pullSkillUpdate, type SkillSummaryDto } from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { enqueueLibraryGroupUpdateBatch } from './library-strip-batch';

export interface UseSkillLibraryGitActionsOptions {
  t: TranslateFn;
  notifyMutation: () => Promise<void>;
  runLockedSkillTask: (
    skillId: string,
    busyKey: string,
    task: () => Promise<void>,
  ) => Promise<void> | Promise<boolean>;
  runLockedGroupTask: (
    repoKey: string,
    actionKey: string,
    task: () => Promise<void>,
  ) => Promise<void> | Promise<boolean>;
}

/** Git repository link opening, upstream checking, and pull-update handlers for library skills */
export function useSkillLibraryGitActions({
  t,
  notifyMutation,
  runLockedSkillTask,
  runLockedGroupTask,
}: UseSkillLibraryGitActionsOptions) {
  const batchJobs = useOptionalSkillBatchJobs();
  const openSourceUrl = useCallback(
    async (url?: string | null) => {
      const clean = sanitizeWebUrl(url);
      if (!clean) return;
      await runSkillTaskWithToast(t('skills.library.actionFailed'), () => openWebUrl(clean));
    },
    [t],
  );

  const updateRepoGroup = useCallback(
    async (repoKey: string, repoLabel: string, skills: readonly SkillSummaryDto[]) => {
      const updatable = skills.filter(
        (skill) => skill.sourceType === 'git' && skill.hasUpstreamUpdate,
      );
      if (updatable.length === 0) return;

      if (
        batchJobs &&
        enqueueLibraryGroupUpdateBatch({
          enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
          groupKey: repoKey,
          groupLabel: repoLabel,
          skills: updatable,
          t,
        })
      ) {
        return;
      }

      await runLockedGroupTask(repoKey, 'update', async () => {
        let updatedCount = 0;
        let skippedCount = 0;
        let firstErrorDetail: string | undefined;

        for (const skill of updatable) {
          try {
            await pullSkillUpdate(skill.id);
            updatedCount += 1;
          } catch (err) {
            skippedCount += 1;
            if (!firstErrorDetail && !(err instanceof ApiError && err.status === 409)) {
              firstErrorDetail = err instanceof Error ? err.message : undefined;
            }
          }
        }

        await notifyMutation();
        if (skippedCount === 0) {
          appToast.success(
            t('skills.library.groupUpdatedToast', { count: updatedCount, repo: repoLabel }),
          );
        } else {
          appToast.info(
            t('skills.library.groupUpdatePartialToast', {
              updated: updatedCount,
              skipped: skippedCount,
            }),
            firstErrorDetail,
          );
        }
      });
    },
    [batchJobs, notifyMutation, runLockedGroupTask, t],
  );

  const checkRepoGroupUpdates = useCallback(
    async (repoKey: string, skills: readonly SkillSummaryDto[]) => {
      if (skills.length === 0) return;
      await runLockedGroupTask(repoKey, 'check-updates', async () => {
        const res = await checkSkillUpdates();
        await notifyMutation();
        const ids = new Set(skills.map((skill) => skill.id));
        const foundCount = res.updates.filter(
          (entry) => ids.has(entry.skillId) && entry.hasUpstreamUpdate,
        ).length;
        if (foundCount > 0) {
          appToast.info(t('skills.library.updatesFoundToast', { count: foundCount }));
        } else {
          appToast.success(t('skills.detail.updateUpToDateToast'));
        }
      });
    },
    [notifyMutation, runLockedGroupTask, t],
  );

  const checkSingleSkillUpdate = useCallback(
    async (skill: SkillSummaryDto) => {
      if (skill.sourceType !== 'git') return;
      await runLockedSkillTask(skill.id, `${skill.id}:git-update`, async () => {
        const res = await checkSkillUpdates();
        await notifyMutation();
        const matched = res.updates.find((entry) => entry.skillId === skill.id);
        if (matched?.hasUpstreamUpdate) {
          appToast.info(t('skills.library.updatesFoundToast', { count: 1 }));
        } else if (matched) {
          appToast.success(t('skills.detail.updateUpToDateToast'));
        } else {
          appToast.error(t('skills.library.actionFailed'));
        }
      });
    },
    [notifyMutation, runLockedSkillTask, t],
  );

  const pullSingleSkillUpdate = useCallback(
    async (skill: SkillSummaryDto) => {
      if (skill.sourceType !== 'git') return;
      await runLockedSkillTask(skill.id, `${skill.id}:git-update`, async () => {
        try {
          await pullSkillUpdate(skill.id);
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) {
            await notifyMutation();
            appToast.info(t('skills.library.actionFailed'), t('skills.detail.pullRecheckDesc'));
            return;
          }
          throw err;
        }
        await notifyMutation();
        appToast.success(t('skills.detail.updatePulledToast'));
      });
    },
    [notifyMutation, runLockedSkillTask, t],
  );

  return {
    openSourceUrl,
    updateRepoGroup,
    checkRepoGroupUpdates,
    checkSingleSkillUpdate,
    pullSingleSkillUpdate,
  };
}
