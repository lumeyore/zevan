import { useCallback, useRef, useState } from 'react';
import { ApiError } from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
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
  adoptSkills,
  installSkill,
  removeUnmanagedSkill,
  repairSkillInstall,
  type SkillSummaryDto,
  syncSkillInstall,
  uninstallSkill,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { clientSharesUniversalDir, findSharedTarget } from '@/pages/skills/library/skill-helpers';
import { normalizeLocalDirPath } from './local-skills-helpers';
import { enqueueLocalGroupDisableBatch, enqueueLocalGroupEnableBatch } from './local-strip-batch';
import {
  type AggregatedLocalSkill,
  buildLocalStripTogglePlan,
  type ClientTarget,
  type LocalStripInstallTarget,
  type LocalStripTarget,
  type LocalStripTogglePlan,
} from './local-strip-helpers';

export interface LocalStripConfirmSpec {
  title: string;
  description: string;
  confirmText: string;
  destructive: boolean;
  busy: boolean;
  onConfirm: () => Promise<void>;
}

export interface UseLocalStripActionsOptions {
  clients: readonly ClientTarget[];
  librarySkillById: ReadonlyMap<string, SkillSummaryDto>;
  onRefreshAll: () => Promise<void>;
}

type PlanContext =
  | { kind: 'single'; name: string; scopeKey: string; busyKey: string }
  | {
      kind: 'group';
      sectionKey: string;
      name: string;
      itemCount: number;
      scopeKey: string;
      busyKey: string;
    };

function isStaleValidationError(err: unknown): boolean {
  if (err instanceof ApiError && err.status === 400) return true;
  return typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 400;
}

function targetKeySuffix(target: LocalStripTarget): string {
  if (target.kind === 'shared') return 'shared';
  if (target.kind === 'all') return 'all';
  return target.clientId;
}

/** Coordinates direct Magpie-style strip actions with auto-adopt confirmation, Undo toast, and danger guards */
export function useLocalStripActions({
  clients,
  librarySkillById,
  onRefreshAll,
}: UseLocalStripActionsOptions) {
  const { t } = useI18n();
  const batchJobs = useOptionalSkillBatchJobs();
  const isMounted = useIsMounted();
  const busyKeysRef = useRef<Set<string>>(new Set());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingConfirm, setPendingConfirm] = useState<{
    plan: LocalStripTogglePlan;
    ctx: PlanContext;
    targetLabel: string;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const hasScopeLockSync = useCallback((scopeKey: string): boolean => {
    const prefix = `${scopeKey}:`;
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

  const runLockedTask = useCallback(
    (
      scopeKey: string,
      busyKey: string,
      errorTitle: string,
      task: () => Promise<void>,
      recoverOnStaleValidation = false,
    ) => {
      if (busyKeysRef.current.has(busyKey) || hasScopeLockSync(scopeKey)) return Promise.resolve();
      return runSkillTaskWithToast(
        errorTitle,
        async () => {
          try {
            await task();
          } catch (err: unknown) {
            if (recoverOnStaleValidation && isStaleValidationError(err)) {
              clearPageCache('skills:');
              void onRefreshAll().catch(() => {});
            }
            throw err;
          }
        },
        (busy) => markBusy(busyKey, busy),
      );
    },
    [hasScopeLockSync, markBusy, onRefreshAll],
  );

  const resolveTargetLabel = useCallback(
    (target: LocalStripTarget): string => {
      if (target.kind === 'shared') return t('skills.sharedDir.label');
      if (target.kind === 'all') return t('skills.local.stripAllTargetsLabel');
      const matched = clients.find((c) => c.id.toLowerCase() === target.clientId.toLowerCase());
      return matched?.displayName || target.clientId;
    },
    [clients, t],
  );

  const pushSingleUninstallUndoToast = useCallback(
    (plan: LocalStripTogglePlan, skillName: string, targetLabel: string) => {
      const uninstalls = plan.managedUninstalls;
      if (uninstalls.length === 0) return;
      let undone = false;
      appToast.show({
        title:
          plan.target.kind === 'all'
            ? t('skills.library.allDisabledToast')
            : t('skills.library.removedToast', { target: targetLabel }),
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
              let fallbackReason: string | null = null;
              for (const item of uninstalls) {
                const res = await installSkill(item.skillId, {
                  targetKind: item.targetKind,
                  targetId: item.targetId,
                  ...(item.targetClientId ? { targetClientId: item.targetClientId } : {}),
                  mode: item.previousMode,
                  forceOverwrite: false,
                });
                if (res.conflict) {
                  appToast.error(
                    t('skills.library.actionFailed'),
                    formatInstallConflictDialog(res.conflict, skillName, t).description,
                  );
                  await onRefreshAll();
                  return;
                }
                if (!fallbackReason && res.fallbackReason) {
                  fallbackReason = res.fallbackReason;
                }
              }
              await onRefreshAll();
              notifySkillInstallOutcome(
                t('skills.library.undoneToast', { name: skillName, target: targetLabel }),
                fallbackReason,
                t,
                true,
              );
            });
          },
        },
      });
    },
    [onRefreshAll, t],
  );

  const executeEnablePlan = useCallback(
    async (plan: LocalStripTogglePlan, ctx: PlanContext, targetLabel: string) => {
      const readyInstalls: Array<{
        skillId: string;
        dirName: string;
        targets: LocalStripInstallTarget[];
      }> = plan.alreadyImportedInstall.map((entry) => ({
        skillId: entry.skillId,
        dirName: entry.item.dirName,
        targets: entry.targets,
      }));

      if (plan.autoAdoptThenInstall.length > 0) {
        const adoptRes = await adoptSkills({
          actions: plan.autoAdoptThenInstall.map((entry) => ({
            strategy: 'pick_source',
            dirName: entry.dirName,
            chosenPath: entry.chosenPath,
            variantNote: null,
            syncOthers: false,
            replaceOriginalWithLink: true,
          })),
        });
        const adoptedList = adoptRes.adopted ?? [];
        const usedIndices = new Set<number>();
        for (let i = 0; i < plan.autoAdoptThenInstall.length; i += 1) {
          const req = plan.autoAdoptThenInstall[i];
          const direct = adoptedList[i];
          const matchedIdx =
            direct &&
            !usedIndices.has(i) &&
            direct.dirName.toLowerCase() === req.dirName.toLowerCase()
              ? i
              : adoptedList.findIndex(
                  (s, idx) =>
                    !usedIndices.has(idx) && s.dirName.toLowerCase() === req.dirName.toLowerCase(),
                );
          const adoptedSkill = matchedIdx >= 0 ? adoptedList[matchedIdx] : undefined;
          if (!adoptedSkill?.id) continue;
          usedIndices.add(matchedIdx);
          const remainingTargets = req.targets.filter(
            (dest) =>
              !(dest.targetKind === req.chosenTargetKind && dest.targetId === req.chosenTargetId),
          );
          readyInstalls.push({
            skillId: adoptedSkill.id,
            dirName: req.dirName,
            targets: remainingTargets,
          });
        }
      }

      let conflictCount = 0;
      let enabledSkillCount = 0;
      const fallbackReasons: string[] = [];

      for (const entry of readyInstalls) {
        if (entry.targets.length === 0) {
          enabledSkillCount += 1;
          continue;
        }
        let succeededTargets = 0;
        for (const dest of entry.targets) {
          const res = await installSkill(entry.skillId, {
            targetKind: dest.targetKind,
            targetId: dest.targetId,
            forceOverwrite: false,
          });
          if (res.conflict) {
            conflictCount += 1;
          } else if (res.ok) {
            succeededTargets += 1;
            if (res.fallbackReason) fallbackReasons.push(res.fallbackReason);
          }
        }
        if (succeededTargets > 0) {
          enabledSkillCount += 1;
        }
      }

      await onRefreshAll();

      const summaryTitle =
        ctx.kind === 'single'
          ? t('skills.local.stripEnabledToastSingle', { name: ctx.name, target: targetLabel })
          : t('skills.local.stripEnabledToastGroup', {
              count: enabledSkillCount,
              target: targetLabel,
            });

      const notes: string[] = [];
      if (conflictCount > 0) {
        notes.push(t('skills.library.allConflictsNote', { count: conflictCount }));
      }
      if (plan.skippedDiverged.length > 0) {
        notes.push(
          t('skills.local.stripSkippedDivergedToast', { count: plan.skippedDiverged.length }),
        );
      }

      if (notes.length > 0) {
        if (enabledSkillCount === 0) {
          appToast.info(notes.join(' '));
        } else {
          appToast.info(summaryTitle, notes.join(' '));
        }
      } else {
        notifyBatchInstallOutcome(summaryTitle, fallbackReasons, t, true);
      }
    },
    [onRefreshAll, t],
  );

  const executeDisablePlan = useCallback(
    async (plan: LocalStripTogglePlan, ctx: PlanContext, targetLabel: string) => {
      for (const item of plan.managedUninstalls) {
        await uninstallSkill(item.skillId, {
          targetKind: item.targetKind,
          targetId: item.targetId,
          ...(item.targetClientId ? { targetClientId: item.targetClientId } : {}),
        });
      }

      const removedDirs = new Set<string>();
      for (const item of plan.unmanagedRemovals) {
        const norm = normalizeLocalDirPath(item.path) || item.path;
        if (removedDirs.has(norm)) continue;
        removedDirs.add(norm);
        await removeUnmanagedSkill({ dir: item.path });
      }

      await onRefreshAll();

      if (plan.unmanagedRemovals.length === 0 && plan.managedUninstalls.length > 0) {
        if (ctx.kind === 'single') {
          pushSingleUninstallUndoToast(plan, ctx.name, targetLabel);
        } else {
          appToast.success(
            plan.target.kind === 'all'
              ? t('skills.library.allDisabledToast')
              : t('skills.library.removedToast', { target: targetLabel }),
          );
        }
        return;
      }

      const touchedKeys = new Set([
        ...plan.managedUninstalls.map((u) => u.item.key),
        ...plan.unmanagedRemovals.map((r) => r.item.key),
      ]);
      const title = t('skills.local.stripRemovedUnmanagedToast', {
        count: touchedKeys.size,
        target: targetLabel,
      });
      if (plan.skippedDiverged.length > 0) {
        appToast.info(
          title,
          t('skills.local.stripSkippedDivergedToast', { count: plan.skippedDiverged.length }),
        );
      } else {
        appToast.success(title);
      }
    },
    [onRefreshAll, pushSingleUninstallUndoToast, t],
  );

  const executeMaintenancePlan = useCallback(
    async (plan: LocalStripTogglePlan, targetLabel: string) => {
      const fallbackReasons: string[] = [];
      let allSync = true;
      for (const action of plan.maintenanceActions) {
        const res =
          action.kind === 'sync'
            ? await syncSkillInstall(action.installId)
            : await repairSkillInstall(action.installId);
        if (action.kind !== 'sync') allSync = false;
        if (res.fallbackReason) fallbackReasons.push(res.fallbackReason);
      }
      await onRefreshAll();
      const title = t(allSync ? 'skills.library.syncedToast' : 'skills.library.repairedToast', {
        target: targetLabel,
      });
      notifyBatchInstallOutcome(title, fallbackReasons, t, false);
    },
    [onRefreshAll, t],
  );

  const enqueueGroupEnableJob = useCallback(
    (
      plan: LocalStripTogglePlan,
      ctx: Extract<PlanContext, { kind: 'group' }>,
      targetLabel: string,
    ): boolean =>
      batchJobs
        ? enqueueLocalGroupEnableBatch({
            enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
            plan,
            sectionKey: ctx.sectionKey,
            groupName: ctx.name,
            targetLabel,
            t,
          })
        : false,
    [batchJobs, t],
  );

  const enqueueGroupDisableJob = useCallback(
    (
      plan: LocalStripTogglePlan,
      ctx: Extract<PlanContext, { kind: 'group' }>,
      targetLabel: string,
    ): boolean =>
      batchJobs
        ? enqueueLocalGroupDisableBatch({
            enqueueSkillBatchJob: batchJobs.enqueueSkillBatchJob,
            plan,
            sectionKey: ctx.sectionKey,
            groupName: ctx.name,
            targetLabel,
            t,
          })
        : false,
    [batchJobs, t],
  );

  const handlePlan = useCallback(
    async (plan: LocalStripTogglePlan, ctx: PlanContext) => {
      if (busyKeysRef.current.has(ctx.busyKey) || hasScopeLockSync(ctx.scopeKey)) return;
      const targetLabel = resolveTargetLabel(plan.target);

      if (plan.viaSharedBlocked && plan.target.kind === 'client') {
        const clientId = plan.target.clientId;
        const matched = clients.find((c) => c.id.toLowerCase() === clientId.toLowerCase());
        const sharedDir = findSharedTarget(clients)?.globalDir;
        const sharesSameDir = clientSharesUniversalDir(matched, sharedDir);
        appToast.info(
          t(sharesSameDir ? 'skills.strip.viaSharedSameDirToast' : 'skills.strip.viaUniversalTip', {
            name: targetLabel,
          }),
        );
        return;
      }

      if (plan.maintenanceActions.length > 0) {
        await runLockedTask(ctx.scopeKey, ctx.busyKey, t('skills.library.actionFailed'), () =>
          executeMaintenancePlan(plan, targetLabel),
        );
        return;
      }

      const hasWork =
        plan.direction === 'enable'
          ? plan.autoAdoptThenInstall.length > 0 || plan.alreadyImportedInstall.length > 0
          : plan.managedUninstalls.length > 0 || plan.unmanagedRemovals.length > 0;

      if (!hasWork) {
        if (plan.skippedDiverged.length > 0) {
          appToast.info(
            t('skills.local.stripSkippedDivergedToast', { count: plan.skippedDiverged.length }),
          );
        }
        return;
      }

      if (plan.needsConfirm) {
        setPendingConfirm({ plan, ctx, targetLabel });
        return;
      }

      if (ctx.kind === 'group') {
        const enqueued =
          plan.direction === 'enable'
            ? enqueueGroupEnableJob(plan, ctx, targetLabel)
            : enqueueGroupDisableJob(plan, ctx, targetLabel);
        if (enqueued) return;
      }

      const isDisable = plan.direction === 'disable';
      const errorTitle = isDisable
        ? t('skills.library.removeFailed')
        : t('skills.library.actionFailed');
      await runLockedTask(
        ctx.scopeKey,
        ctx.busyKey,
        errorTitle,
        () =>
          isDisable
            ? executeDisablePlan(plan, ctx, targetLabel)
            : executeEnablePlan(plan, ctx, targetLabel),
        isDisable,
      );
    },
    [
      clients,
      enqueueGroupDisableJob,
      enqueueGroupEnableJob,
      executeDisablePlan,
      executeEnablePlan,
      executeMaintenancePlan,
      hasScopeLockSync,
      resolveTargetLabel,
      runLockedTask,
      t,
    ],
  );

  const toggleSingleTarget = useCallback(
    (item: AggregatedLocalSkill, target: LocalStripTarget) => {
      const plan = buildLocalStripTogglePlan([item], target, clients, librarySkillById);
      const scopeKey = `single:${item.key}`;
      const busyKey = `${scopeKey}:${targetKeySuffix(target)}`;
      void handlePlan(plan, {
        kind: 'single',
        name: item.title || item.dirName,
        scopeKey,
        busyKey,
      });
    },
    [clients, handlePlan, librarySkillById],
  );

  const toggleGroupTarget = useCallback(
    (
      sectionKey: string,
      sectionTitle: string,
      items: readonly AggregatedLocalSkill[],
      target: LocalStripTarget,
    ) => {
      const plan = buildLocalStripTogglePlan(items, target, clients, librarySkillById);
      const scopeKey = `group:${sectionKey}`;
      const busyKey = `${scopeKey}:${targetKeySuffix(target)}`;
      void handlePlan(plan, {
        kind: 'group',
        sectionKey,
        name: sectionTitle,
        itemCount: items.length,
        scopeKey,
        busyKey,
      });
    },
    [clients, handlePlan, librarySkillById],
  );

  const dismissConfirm = useCallback(() => {
    if (confirmBusy) return;
    setPendingConfirm(null);
  }, [confirmBusy]);

  const confirmPending = useCallback(async () => {
    if (!pendingConfirm || confirmBusy) return;
    const { plan, ctx, targetLabel } = pendingConfirm;
    if (busyKeysRef.current.has(ctx.busyKey) || hasScopeLockSync(ctx.scopeKey)) return;

    if (ctx.kind === 'group') {
      const canBatchEnable =
        plan.direction === 'enable' &&
        plan.autoAdoptThenInstall.length + plan.alreadyImportedInstall.length >= 2;
      const canBatchDisable = plan.direction === 'disable';
      if (canBatchEnable && enqueueGroupEnableJob(plan, ctx, targetLabel)) {
        setPendingConfirm(null);
        return;
      }
      if (canBatchDisable && enqueueGroupDisableJob(plan, ctx, targetLabel)) {
        setPendingConfirm(null);
        return;
      }
    }

    setConfirmBusy(true);
    markBusy(ctx.busyKey, true);
    try {
      if (plan.direction === 'enable') {
        await executeEnablePlan(plan, ctx, targetLabel);
      } else {
        await executeDisablePlan(plan, ctx, targetLabel);
      }
      if (isMounted()) {
        setPendingConfirm(null);
      }
    } catch (err: unknown) {
      if (plan.direction === 'disable' && isStaleValidationError(err)) {
        clearPageCache('skills:');
        void onRefreshAll().catch(() => {});
      }
      const errorTitle =
        plan.direction === 'disable'
          ? t('skills.library.removeFailed')
          : t('skills.library.actionFailed');
      appToast.error(errorTitle, getErrorMessage(err));
    } finally {
      markBusy(ctx.busyKey, false);
      if (isMounted()) {
        setConfirmBusy(false);
      }
    }
  }, [
    confirmBusy,
    enqueueGroupDisableJob,
    enqueueGroupEnableJob,
    executeDisablePlan,
    executeEnablePlan,
    hasScopeLockSync,
    isMounted,
    markBusy,
    onRefreshAll,
    pendingConfirm,
    t,
  ]);

  const confirmSpec: LocalStripConfirmSpec | null = pendingConfirm
    ? (() => {
        const { plan, ctx, targetLabel } = pendingConfirm;
        if (plan.direction === 'enable') {
          const totalClean = plan.autoAdoptThenInstall.length + plan.alreadyImportedInstall.length;
          const baseDesc = t('skills.local.stripAdoptEnableDesc', {
            unimported: plan.autoAdoptThenInstall.length,
            target: targetLabel,
          });
          const description =
            plan.skippedDiverged.length > 0
              ? `${baseDesc} ${t('skills.local.stripAdoptSkippedDivergedNote', { count: plan.skippedDiverged.length })}`
              : baseDesc;
          return {
            title:
              ctx.kind === 'single'
                ? t('skills.local.stripAdoptEnableSingleTitle', {
                    target: targetLabel,
                    name: ctx.name,
                  })
                : t('skills.local.stripAdoptEnableGroupTitle', {
                    target: targetLabel,
                    group: ctx.name,
                    count: totalClean,
                  }),
            description,
            confirmText: t('skills.local.stripAdoptConfirmBtn'),
            destructive: false,
            busy: confirmBusy,
            onConfirm: confirmPending,
          };
        }

        const hasManaged = plan.managedUninstalls.length > 0;
        const hasUnmanaged = plan.unmanagedRemovals.length > 0;
        const pureUnmanaged = hasUnmanaged && !hasManaged;
        const title = pureUnmanaged
          ? ctx.kind === 'single'
            ? t('skills.local.removeUnmanagedTitle', { name: ctx.name })
            : t('skills.local.deleteConfirmTitle', { count: plan.unmanagedRemovals.length })
          : ctx.kind === 'single'
            ? t('skills.local.stripRemoveSingleConfirmTitle', {
                name: ctx.name,
                target: targetLabel,
              })
            : t('skills.local.stripRemoveConfirmTitle', { target: targetLabel });
        const description =
          plan.soleCopyCount > 0
            ? t('skills.local.stripRemoveSoleCopyDesc', {
                soleCount: plan.soleCopyCount,
                target: targetLabel,
              })
            : t('skills.local.stripRemoveUnmanagedDesc', {
                count: plan.unmanagedRemovals.length,
                target: targetLabel,
              });
        const confirmText = pureUnmanaged
          ? t('skills.common.moveToTrash')
          : hasUnmanaged
            ? t('skills.project.bulkRemoveDangerConfirm')
            : t('skills.common.remove');
        return {
          title,
          description,
          confirmText,
          destructive: true,
          busy: confirmBusy,
          onConfirm: confirmPending,
        };
      })()
    : null;

  const isItemBusy = useCallback(
    (itemKey: string) => {
      const prefix = `single:${itemKey}:`;
      for (const key of busyKeys) {
        if (key.startsWith(prefix)) return true;
      }
      return false;
    },
    [busyKeys],
  );

  const isItemSharedBusy = useCallback(
    (itemKey: string) =>
      busyKeys.has(`single:${itemKey}:shared`) || busyKeys.has(`single:${itemKey}:all`),
    [busyKeys],
  );

  const isGroupBusy = useCallback(
    (sectionKey: string) => {
      const prefix = `group:${sectionKey}:`;
      for (const key of busyKeys) {
        if (key.startsWith(prefix)) return true;
      }
      return false;
    },
    [busyKeys],
  );

  const isGroupSharedBusy = useCallback(
    (sectionKey: string) =>
      busyKeys.has(`group:${sectionKey}:shared`) || busyKeys.has(`group:${sectionKey}:all`),
    [busyKeys],
  );

  return {
    busyKeys,
    confirmSpec,
    dismissConfirm,
    toggleSingleTarget,
    toggleGroupTarget,
    isItemBusy,
    isItemSharedBusy,
    isGroupBusy,
    isGroupSharedBusy,
  };
}
