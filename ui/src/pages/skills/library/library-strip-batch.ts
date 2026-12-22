import { ApiError } from '@/lib/api';
import type { TranslateFn } from '@/lib/i18n';
import type { EnqueueSkillBatchJobOptions } from '@/lib/skill-batch-jobs';
import { notifyBatchInstallOutcome } from '@/lib/skill-boundary';
import {
  batchDeleteSkills,
  batchInstallSkillsShared,
  deleteSkill,
  installSkill,
  pullSkillUpdate,
  type SkillInstallConflictDto,
  type SkillSummaryDto,
  toggleAllSkillClients,
  uninstallSkill,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { SHARED_TARGET_ID } from './skill-helpers';

type BatchEnqueueFn = <T>(options: EnqueueSkillBatchJobOptions<T>) => string;

export interface ConflictBatchEntry {
  skill: SkillSummaryDto;
  targetLabel: string;
  conflict: SkillInstallConflictDto;
}

/** Enqueues group or bulk target installation into the global FIFO runner when >= 2 skills apply */
export function enqueueLibraryInstallBatch(params: {
  enqueueSkillBatchJob: BatchEnqueueFn;
  groupKey?: string;
  title: string;
  targetKind: 'shared' | 'client' | 'project';
  targetId: string;
  targetClientId?: string | null;
  targetLabel: string;
  skills: readonly SkillSummaryDto[];
  t: TranslateFn;
  onConflicts: (conflicts: ConflictBatchEntry[]) => void;
}): boolean {
  const {
    enqueueSkillBatchJob,
    groupKey,
    title,
    targetKind,
    targetId,
    targetClientId,
    targetLabel,
    skills,
    t,
    onConflicts,
  } = params;
  if (skills.length < 2) return false;
  const conflicts: ConflictBatchEntry[] = [];
  enqueueSkillBatchJob({
    kind: 'install',
    groupKey,
    title,
    targetLabel,
    items: [...skills],
    getItemName: (skill) => skill.dirName,
    runItem: async (skill) => {
      const res = await installSkill(skill.id, {
        targetKind,
        targetId,
        ...(targetClientId !== undefined ? { targetClientId } : {}),
      });
      if (res.conflict) {
        conflicts.push({ skill, targetLabel, conflict: res.conflict });
        return { status: 'skipped', message: t('skills.batch.conflictSkippedMsg') };
      }
      return { status: 'ok' };
    },
    onSettled: () => {
      if (conflicts.length > 0) onConflicts(conflicts);
    },
  });
  return true;
}

/** Enqueues group target uninstall into the global FIFO runner when >= 2 skills apply */
export function enqueueLibraryUninstallBatch(params: {
  enqueueSkillBatchJob: BatchEnqueueFn;
  groupKey: string;
  groupLabel: string;
  targetKind: 'shared' | 'client' | 'project';
  targetId: string;
  targetLabel: string;
  skills: readonly SkillSummaryDto[];
  t: TranslateFn;
}): boolean {
  const {
    enqueueSkillBatchJob,
    groupKey,
    groupLabel,
    targetKind,
    targetId,
    targetLabel,
    skills,
    t,
  } = params;
  if (skills.length < 2) return false;
  enqueueSkillBatchJob({
    kind: 'uninstall',
    groupKey,
    title: t('skills.batch.jobTitleDisable', { group: groupLabel, target: targetLabel }),
    targetLabel,
    items: [...skills],
    getItemName: (skill) => skill.dirName,
    runItem: async (skill) => {
      const projInstall =
        targetKind === 'project'
          ? skill.installs.find(
              (inst) => inst.targetKind === 'project' && inst.targetId === targetId,
            )
          : undefined;
      await uninstallSkill(skill.id, {
        targetKind,
        targetId,
        ...(projInstall?.targetClientId ? { targetClientId: projInstall.targetClientId } : {}),
      });
      return { status: 'ok' };
    },
  });
  return true;
}

/** Enqueues group All-Clients enable/disable into the global FIFO runner when >= 2 skills apply */
export function enqueueLibraryToggleAllBatch(params: {
  enqueueSkillBatchJob: BatchEnqueueFn;
  groupKey: string;
  groupLabel: string;
  allActive: boolean;
  skills: readonly SkillSummaryDto[];
  targetLabel: string;
  t: TranslateFn;
  resolveConflictTargetLabel: (conflict: SkillInstallConflictDto) => string;
  onConflicts: (conflicts: ConflictBatchEntry[]) => void;
}): boolean {
  const {
    enqueueSkillBatchJob,
    groupKey,
    groupLabel,
    allActive,
    skills,
    targetLabel,
    t,
    resolveConflictTargetLabel,
    onConflicts,
  } = params;
  if (skills.length < 2) return false;
  const conflicts: ConflictBatchEntry[] = [];
  enqueueSkillBatchJob({
    kind: allActive ? 'disable' : 'enable',
    groupKey,
    title: t(allActive ? 'skills.batch.jobTitleDisable' : 'skills.batch.jobTitleEnable', {
      group: groupLabel,
      target: targetLabel,
    }),
    targetLabel,
    items: [...skills],
    getItemName: (skill) => skill.dirName,
    runItem: async (skill) => {
      const res = await toggleAllSkillClients(skill.id, { enable: !allActive });
      if (res.conflicts.length > 0) {
        for (const conflict of res.conflicts) {
          conflicts.push({
            skill,
            targetLabel: resolveConflictTargetLabel(conflict),
            conflict,
          });
        }
        return { status: 'skipped', message: t('skills.batch.conflictSkippedMsg') };
      }
      return { status: 'ok' };
    },
    onSettled: () => {
      if (conflicts.length > 0) onConflicts(conflicts);
    },
  });
  return true;
}

/** Enqueues group Git pull updates into the global FIFO runner when >= 2 skills have updates */
export function enqueueLibraryGroupUpdateBatch(params: {
  enqueueSkillBatchJob: BatchEnqueueFn;
  groupKey: string;
  groupLabel: string;
  skills: readonly SkillSummaryDto[];
  t: TranslateFn;
}): boolean {
  const { enqueueSkillBatchJob, groupKey, groupLabel, skills, t } = params;
  if (skills.length < 2) return false;
  enqueueSkillBatchJob({
    kind: 'update',
    groupKey,
    title: t('skills.batch.jobTitleUpdate', { group: groupLabel }),
    items: [...skills],
    getItemName: (skill) => skill.dirName,
    runItem: async (skill) => {
      try {
        await pullSkillUpdate(skill.id);
        return { status: 'ok' };
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          return { status: 'skipped', message: t('skills.detail.pullRecheckDesc') };
        }
        throw err;
      }
    },
  });
  return true;
}

/** Enqueues bulk library skill deletions into the global FIFO runner when >= 2 skills are selected */
export function enqueueLibraryBulkDeleteBatch(params: {
  enqueueSkillBatchJob: BatchEnqueueFn;
  skills: readonly SkillSummaryDto[];
  t: TranslateFn;
}): boolean {
  const { enqueueSkillBatchJob, skills, t } = params;
  if (skills.length < 2) return false;
  enqueueSkillBatchJob({
    kind: 'delete',
    title: t('skills.batch.jobTitleDeleteBulk'),
    items: [...skills],
    getItemName: (skill) => skill.dirName,
    bumpSkillCountOnOk: -1,
    runItem: async (skill) => {
      await deleteSkill(skill.id);
      return { status: 'ok', addedCount: -1 };
    },
  });
  return true;
}

/** Runs inline group shared toggle when global batch context is absent */
export async function runInlineGroupShared(params: {
  skills: readonly SkillSummaryDto[];
  missing: readonly SkillSummaryDto[];
  sharedLabel: string;
  t: TranslateFn;
  notifyMutation: () => Promise<void>;
  onConflicts: (entries: ConflictBatchEntry[]) => void;
}): Promise<void> {
  const { skills, missing, sharedLabel, t, notifyMutation, onConflicts } = params;
  if (missing.length === 0) {
    for (const skill of skills) {
      await uninstallSkill(skill.id, { targetKind: 'shared', targetId: SHARED_TARGET_ID });
    }
    await notifyMutation();
    appToast.success(t('skills.library.removedToast', { target: sharedLabel }));
    return;
  }
  const res = await batchInstallSkillsShared({ skillIds: missing.map((s) => s.id) });
  await notifyMutation();
  if (res.conflicts.length > 0) {
    onConflicts(
      res.conflicts.map((conflict) => {
        const matched =
          missing.find((s) => s.id === conflict.skillId) ??
          missing.find((s) => s.dirName === conflict.dirName);
        return {
          skill:
            matched ??
            ({
              id: conflict.skillId || missing[0].id,
              dirName: conflict.dirName,
            } as SkillSummaryDto),
          targetLabel: sharedLabel,
          conflict,
        };
      }),
    );
    appToast.info(
      t('skills.library.bulkSharedDone', { count: res.installedSkillIds.length }),
      t('skills.library.bulkSharedConflictNote', { count: res.conflicts.length }),
    );
    return;
  }
  notifyBatchInstallOutcome(
    t('skills.library.bulkSharedDone', { count: res.installedSkillIds.length }),
    res.fallbackReasons,
    t,
  );
}

/** Runs inline group client toggle when global batch context is absent */
export async function runInlineGroupClient(params: {
  skills: readonly SkillSummaryDto[];
  missingSkills: readonly SkillSummaryDto[];
  targetId: string;
  targetName: string;
  isRemoving: boolean;
  t: TranslateFn;
  notifyMutation: () => Promise<void>;
  onConflicts: (entries: ConflictBatchEntry[]) => void;
}): Promise<void> {
  const {
    skills,
    missingSkills,
    targetId,
    targetName,
    isRemoving,
    t,
    notifyMutation,
    onConflicts,
  } = params;
  if (isRemoving) {
    for (const skill of skills) {
      const hasDirect = skill.installs.some(
        (inst) => inst.targetKind === 'client' && inst.targetId === targetId,
      );
      if (hasDirect) {
        await uninstallSkill(skill.id, { targetKind: 'client', targetId });
      }
    }
    await notifyMutation();
    appToast.success(t('skills.library.removedToast', { target: targetName }));
    return;
  }
  const pendingConflicts: ConflictBatchEntry[] = [];
  const fallbackReasons: string[] = [];
  let installedCount = 0;
  for (const skill of missingSkills) {
    const res = await installSkill(skill.id, { targetKind: 'client', targetId });
    if (res.conflict) {
      pendingConflicts.push({ skill, targetLabel: targetName, conflict: res.conflict });
    } else {
      installedCount += 1;
      if (res.fallbackReason) fallbackReasons.push(res.fallbackReason);
    }
  }
  await notifyMutation();
  if (pendingConflicts.length > 0) {
    onConflicts(pendingConflicts);
    if (installedCount === 0) {
      appToast.info(t('skills.library.allConflictsNote', { count: pendingConflicts.length }));
    } else {
      appToast.info(
        t('skills.library.groupClientInstalledToast', {
          count: installedCount,
          target: targetName,
        }),
        t('skills.library.allConflictsNote', { count: pendingConflicts.length }),
      );
    }
  } else if (installedCount > 0) {
    notifyBatchInstallOutcome(
      t('skills.library.groupClientInstalledToast', { count: installedCount, target: targetName }),
      fallbackReasons,
      t,
      true,
    );
  }
}

/** Runs inline group all-clients toggle when global batch context is absent */
export async function runInlineGroupAllClients(params: {
  skills: readonly SkillSummaryDto[];
  allActive: boolean;
  t: TranslateFn;
  notifyMutation: () => Promise<void>;
  resolveConflictTargetLabel: (conflict: SkillInstallConflictDto) => string;
  onConflicts: (entries: ConflictBatchEntry[]) => void;
}): Promise<void> {
  const { skills, allActive, t, notifyMutation, resolveConflictTargetLabel, onConflicts } = params;
  const pendingConflicts: ConflictBatchEntry[] = [];
  const fallbackReasons: string[] = [];
  let touchedTargets = 0;
  for (const skill of skills) {
    const res = await toggleAllSkillClients(skill.id, { enable: !allActive });
    touchedTargets += res.installedTargets.length;
    for (const reason of res.fallbackReasons) fallbackReasons.push(reason);
    for (const conflict of res.conflicts) {
      pendingConflicts.push({
        skill,
        targetLabel: resolveConflictTargetLabel(conflict),
        conflict,
      });
    }
  }
  await notifyMutation();
  const summaryTitle = allActive
    ? t('skills.library.allDisabledToast')
    : t('skills.library.allEnabledToast');
  if (pendingConflicts.length > 0) {
    onConflicts(pendingConflicts);
    if (!allActive && touchedTargets === 0) {
      appToast.info(t('skills.library.allConflictsNote', { count: pendingConflicts.length }));
    } else {
      appToast.info(
        summaryTitle,
        t('skills.library.allConflictsNote', { count: pendingConflicts.length }),
      );
    }
  } else {
    notifyBatchInstallOutcome(summaryTitle, allActive ? [] : fallbackReasons, t, !allActive);
  }
}

/** Converts batch install conflicts into InstallConflictDialog target items */
export function buildBatchConflictModalTargets(entries: ReadonlyArray<ConflictBatchEntry>) {
  return entries.map((e) => ({
    skillId: e.skill.id,
    skillName: e.skill.dirName,
    skillDisplayName: e.skill.displayName || e.skill.dirName,
    skillVariantNote: e.skill.variantNote ?? null,
    skillContentHash: e.skill.contentHash ?? '',
    targetLabel: e.targetLabel,
    conflict: e.conflict,
  }));
}

/** Runs inline bulk Universal Dir install fallback when global batch context is absent */
export async function runInlineLibraryBulkSharedInstall(params: {
  ids: readonly string[];
  selectedSkills: readonly SkillSummaryDto[];
  sharedLabel: string;
  t: TranslateFn;
  commitRefresh: () => Promise<unknown>;
  queueConflicts: (items: ReturnType<typeof buildBatchConflictModalTargets>) => void;
}): Promise<void> {
  const { ids, selectedSkills, sharedLabel, t, commitRefresh, queueConflicts } = params;
  const res = await batchInstallSkillsShared({ skillIds: [...ids] });
  await commitRefresh();
  if (res.conflicts.length > 0) {
    queueConflicts(
      res.conflicts.map((conflict) => {
        const matchedSkill =
          selectedSkills.find((s) => s.id === conflict.skillId) ??
          selectedSkills.find((s) => s.dirName === conflict.dirName);
        return {
          skillId: conflict.skillId || matchedSkill?.id || ids[0],
          skillName: matchedSkill?.dirName ?? conflict.dirName,
          skillDisplayName: matchedSkill?.displayName || matchedSkill?.dirName || conflict.dirName,
          skillVariantNote: matchedSkill?.variantNote ?? null,
          skillContentHash: matchedSkill?.contentHash ?? '',
          targetLabel: sharedLabel,
          conflict,
        };
      }),
    );
    appToast.info(
      t('skills.library.bulkSharedDone', { count: res.installedSkillIds.length }),
      t('skills.library.bulkSharedConflictNote', { count: res.conflicts.length }),
    );
    return;
  }
  notifyBatchInstallOutcome(
    t('skills.library.bulkSharedDone', { count: res.installedSkillIds.length }),
    res.fallbackReasons,
    t,
  );
}

/** Resolves single or bulk delete ConfirmDialog props for SkillsLibraryView */
export function resolveLibraryDeleteConfirmSpec(params: {
  pendingDeleteSkill: SkillSummaryDto | null;
  bulkDeleteOpen: boolean;
  selectedCount: number;
  deleteBusy: boolean;
  bulkBusy: boolean;
  clearPendingDelete: () => void;
  clearBulkDelete: () => void;
  onConfirmSingle: () => Promise<void>;
  onConfirmBulk: () => Promise<void>;
  t: TranslateFn;
}) {
  const {
    pendingDeleteSkill,
    bulkDeleteOpen,
    selectedCount,
    deleteBusy,
    bulkBusy,
    clearPendingDelete,
    clearBulkDelete,
    onConfirmSingle,
    onConfirmBulk,
    t,
  } = params;
  if (pendingDeleteSkill) {
    return {
      onOpenChange: (nextOpen: boolean) => {
        if (!nextOpen) clearPendingDelete();
      },
      title: t('skills.library.deleteConfirmTitle', { name: pendingDeleteSkill.dirName }),
      description: t('skills.library.deleteConfirmDesc', {
        count: pendingDeleteSkill.installs.length,
      }),
      confirmText: t('skills.common.deleteSkill'),
      busy: deleteBusy,
      onConfirm: onConfirmSingle,
    };
  }
  if (bulkDeleteOpen) {
    return {
      onOpenChange: (nextOpen: boolean) => {
        if (!nextOpen) clearBulkDelete();
      },
      title: t('skills.library.bulkDeleteTitle', { count: selectedCount }),
      description: t('skills.library.bulkDeleteDesc', { count: selectedCount }),
      confirmText: t('skills.common.deleteSkill'),
      busy: bulkBusy,
      onConfirm: onConfirmBulk,
    };
  }
  return null;
}

/** Runs inline group project toggle when global batch context is absent or < 2 skills apply */
export async function runInlineGroupProject(params: {
  skills: readonly SkillSummaryDto[];
  missingSkills: readonly SkillSummaryDto[];
  projectId: string;
  projectName: string;
  isRemoving: boolean;
  t: TranslateFn;
  notifyMutation: () => Promise<void>;
  onConflicts: (entries: ConflictBatchEntry[]) => void;
}): Promise<void> {
  const {
    skills,
    missingSkills,
    projectId,
    projectName,
    isRemoving,
    t,
    notifyMutation,
    onConflicts,
  } = params;
  if (isRemoving) {
    for (const skill of skills) {
      const inst = skill.installs.find(
        (item) => item.targetKind === 'project' && item.targetId === projectId,
      );
      if (inst) {
        await uninstallSkill(skill.id, {
          targetKind: 'project',
          targetId: projectId,
          targetClientId: inst.targetClientId || SHARED_TARGET_ID,
        });
      }
    }
    await notifyMutation();
    appToast.success(t('skills.library.removedToast', { target: projectName }));
    return;
  }
  const pendingConflicts: ConflictBatchEntry[] = [];
  const fallbackReasons: string[] = [];
  let installedCount = 0;
  for (const skill of missingSkills) {
    const res = await installSkill(skill.id, {
      targetKind: 'project',
      targetId: projectId,
      targetClientId: SHARED_TARGET_ID,
    });
    if (res.conflict) {
      pendingConflicts.push({ skill, targetLabel: projectName, conflict: res.conflict });
    } else {
      installedCount += 1;
      if (res.fallbackReason) fallbackReasons.push(res.fallbackReason);
    }
  }
  await notifyMutation();
  if (pendingConflicts.length > 0) {
    onConflicts(pendingConflicts);
    if (installedCount === 0) {
      appToast.info(t('skills.library.allConflictsNote', { count: pendingConflicts.length }));
    } else {
      appToast.info(
        t('skills.library.groupClientInstalledToast', {
          count: installedCount,
          target: projectName,
        }),
        t('skills.library.allConflictsNote', { count: pendingConflicts.length }),
      );
    }
  } else if (installedCount > 0) {
    notifyBatchInstallOutcome(
      t('skills.library.groupClientInstalledToast', { count: installedCount, target: projectName }),
      fallbackReasons,
      t,
      true,
    );
  }
}

export interface BatchTakeoverItem {
  skillId: string;
  skillName: string;
  targetLabel: string;
  conflict: SkillInstallConflictDto;
}

/** Enqueues batch symlink takeover for identical local copies into the global FIFO runner */
export function enqueueLibraryBatchTakeover(params: {
  enqueueSkillBatchJob: BatchEnqueueFn;
  items: readonly BatchTakeoverItem[];
  t: TranslateFn;
}): boolean {
  const { enqueueSkillBatchJob, items, t } = params;
  if (items.length < 2) return false;
  enqueueSkillBatchJob({
    kind: 'install',
    title: t('skills.install.conflictBatchTakeoverJobTitle', { count: items.length }),
    items: [...items],
    getItemName: (item) => item.skillName,
    runItem: async (item) => {
      await installSkill(item.skillId, {
        targetKind: item.conflict.targetKind,
        targetId: item.conflict.targetId,
        targetClientId: item.conflict.targetClientId || null,
        forceOverwrite: true,
      });
      return { status: 'ok' };
    },
  });
  return true;
}

/** Runs inline sequential batch symlink takeover when global batch context is absent */
export async function runInlineBatchTakeover(params: {
  items: readonly BatchTakeoverItem[];
  t: TranslateFn;
  notifyMutation: () => Promise<void>;
}): Promise<void> {
  const { items, t, notifyMutation } = params;
  for (const item of items) {
    await installSkill(item.skillId, {
      targetKind: item.conflict.targetKind,
      targetId: item.conflict.targetId,
      targetClientId: item.conflict.targetClientId || null,
      forceOverwrite: true,
    });
  }
  await notifyMutation();
  appToast.success(t('skills.install.conflictBatchTakeoverDoneToast', { count: items.length }));
}

export { batchDeleteSkills, SHARED_TARGET_ID };
