import { ApiError } from '@/lib/api';
import type { TranslateFn } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import type { EnqueueSkillBatchJobOptions } from '@/lib/skill-batch-jobs';
import { runSkillTaskWithToast } from '@/lib/skill-boundary';
import type { ClientInstalledViewDto, ScannedInstalledEntryDto } from '@/lib/skills-api';
import { adoptSkills, installSkill, removeUnmanagedSkill, uninstallSkill } from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import {
  executeLocalBulkRemove,
  removeLocalSkillEntry,
  resolveSelectionAfterBulkRemove,
} from './local-skill-actions';
import {
  type LocalSkillSelectionItem,
  normalizeLocalDirPath,
  resolveEntryTitle,
} from './local-skills-helpers';
import type { LocalStripInstallTarget, LocalStripTogglePlan } from './local-strip-helpers';

type BatchEnqueueFn = <T>(options: EnqueueSkillBatchJobOptions<T>) => string;

type EnableBatchUnit =
  | {
      kind: 'adopt';
      dirName: string;
      chosenPath: string;
      chosenTargetKind: 'shared' | 'client';
      chosenTargetId: string;
      targets: LocalStripInstallTarget[];
    }
  | {
      kind: 'install';
      dirName: string;
      skillId: string;
      targets: LocalStripInstallTarget[];
    };

type DisableBatchUnit =
  | { kind: 'managed'; dirName: string; entry: LocalStripTogglePlan['managedUninstalls'][number] }
  | { kind: 'unmanaged'; dirName: string; path: string };

/** Enqueues a multi-skill group enable plan into the global FIFO runner when >= 2 skills apply */
export function enqueueLocalGroupEnableBatch(params: {
  enqueueSkillBatchJob: BatchEnqueueFn;
  plan: LocalStripTogglePlan;
  sectionKey: string;
  groupName: string;
  targetLabel: string;
  t: TranslateFn;
}): boolean {
  const { enqueueSkillBatchJob, plan, sectionKey, groupName, targetLabel, t } = params;
  const units: EnableBatchUnit[] = [
    ...plan.autoAdoptThenInstall.map((entry) => ({
      kind: 'adopt' as const,
      dirName: entry.dirName,
      chosenPath: entry.chosenPath,
      chosenTargetKind: entry.chosenTargetKind,
      chosenTargetId: entry.chosenTargetId,
      targets: entry.targets,
    })),
    ...plan.alreadyImportedInstall.map((entry) => ({
      kind: 'install' as const,
      dirName: entry.item.dirName,
      skillId: entry.skillId,
      targets: entry.targets,
    })),
  ];
  if (units.length < 2) return false;

  enqueueSkillBatchJob({
    kind: 'enable',
    groupKey: sectionKey,
    title: t('skills.batch.jobTitleEnable', { group: groupName, target: targetLabel }),
    targetLabel,
    items: units,
    getItemName: (unit) => unit.dirName,
    runItem: async (unit) => {
      let skillId: string;
      let addedCount = 0;
      let installTargets = unit.targets;
      if (unit.kind === 'adopt') {
        const adoptRes = await adoptSkills({
          actions: [
            {
              strategy: 'pick_source',
              dirName: unit.dirName,
              chosenPath: unit.chosenPath,
              variantNote: null,
              syncOthers: false,
              replaceOriginalWithLink: true,
            },
          ],
        });
        const adopted = adoptRes.adopted?.[0];
        if (!adopted?.id) {
          return { status: 'failed', message: t('skills.library.actionFailed') };
        }
        skillId = adopted.id;
        addedCount = 1;
        installTargets = unit.targets.filter(
          (dest) =>
            !(dest.targetKind === unit.chosenTargetKind && dest.targetId === unit.chosenTargetId),
        );
      } else {
        skillId = unit.skillId;
      }

      let conflicts = 0;
      for (const dest of installTargets) {
        const res = await installSkill(skillId, {
          targetKind: dest.targetKind,
          targetId: dest.targetId,
          forceOverwrite: false,
        });
        if (res.conflict) conflicts += 1;
      }
      if (installTargets.length > 0 && conflicts === installTargets.length) {
        return { status: 'skipped', addedCount, message: t('skills.batch.conflictSkippedMsg') };
      }
      return { status: 'ok', addedCount };
    },
  });
  return true;
}

/** Enqueues a multi-skill group disable/remove plan into the global FIFO runner when >= 2 items apply */
export function enqueueLocalGroupDisableBatch(params: {
  enqueueSkillBatchJob: BatchEnqueueFn;
  plan: LocalStripTogglePlan;
  sectionKey: string;
  groupName: string;
  targetLabel: string;
  t: TranslateFn;
}): boolean {
  const { enqueueSkillBatchJob, plan, sectionKey, groupName, targetLabel, t } = params;
  const units: DisableBatchUnit[] = [];
  for (const m of plan.managedUninstalls) {
    units.push({ kind: 'managed', dirName: m.item.dirName, entry: m });
  }
  const seenPaths = new Set<string>();
  for (const u of plan.unmanagedRemovals) {
    const norm = normalizeLocalDirPath(u.path) || u.path;
    if (seenPaths.has(norm)) continue;
    seenPaths.add(norm);
    units.push({ kind: 'unmanaged', dirName: u.item.dirName, path: u.path });
  }
  if (units.length < 2) return false;

  enqueueSkillBatchJob({
    kind: 'disable',
    groupKey: sectionKey,
    title: t('skills.batch.jobTitleDisable', { group: groupName, target: targetLabel }),
    targetLabel,
    items: units,
    getItemName: (unit) => unit.dirName,
    runItem: async (unit) => {
      if (unit.kind === 'managed') {
        await uninstallSkill(unit.entry.skillId, {
          targetKind: unit.entry.targetKind,
          targetId: unit.entry.targetId,
          ...(unit.entry.targetClientId ? { targetClientId: unit.entry.targetClientId } : {}),
        });
      } else {
        await removeUnmanagedSkill({ dir: unit.path });
      }
      return { status: 'ok' };
    },
  });
  return true;
}

/** Enqueues bulk local skill removals into the global FIFO runner when >= 2 items are selected */
export function enqueueLocalBulkRemoveBatch(params: {
  enqueueSkillBatchJob: BatchEnqueueFn;
  items: readonly LocalSkillSelectionItem[];
  t: TranslateFn;
}): boolean {
  const { enqueueSkillBatchJob, items, t } = params;
  if (items.length < 2) return false;
  enqueueSkillBatchJob({
    kind: 'remove',
    title: t('skills.batch.jobTitleRemoveBulk'),
    items: [...items],
    getItemName: ({ entry }) => entry.dirName,
    runItem: async ({ entry, client }) => {
      await removeLocalSkillEntry(entry, client);
      return { status: 'ok' };
    },
  });
  return true;
}

/** Runs inline sequential bulk removal fallback when global batch context is absent */
export async function runInlineLocalBulkRemove(params: {
  selectedItems: readonly LocalSkillSelectionItem[];
  selectedKeys: ReadonlySet<string>;
  isAllClients: boolean;
  selectedGroups: ReadonlyArray<{
    key: string;
    locations: ReadonlyArray<{ client: ClientInstalledViewDto; entry: ScannedInstalledEntryDto }>;
  }>;
  setRemoving: (v: boolean) => void;
  setBulkRemoveOpen: (v: boolean) => void;
  setSelectedKeys: (keys: Set<string>) => void;
  setBulkMode: (v: boolean) => void;
  onRefreshed: () => Promise<void>;
  t: TranslateFn;
}): Promise<void> {
  params.setRemoving(true);
  try {
    const outcome = await executeLocalBulkRemove(params.selectedItems, params.selectedKeys);
    if (outcome.firstErrorMessage !== null) {
      appToast.error(
        params.t('skills.local.bulkRemovePartialError', {
          removed: outcome.removedCount,
          failed: outcome.failedCount,
          error: outcome.firstErrorMessage,
        }),
      );
    } else {
      appToast.success(
        params.t('skills.local.bulkRemoveToastSuccess', { count: outcome.removedCount }),
      );
    }
    params.setBulkRemoveOpen(false);
    params.setSelectedKeys(
      resolveSelectionAfterBulkRemove({
        failedCount: outcome.failedCount,
        remainingKeys: outcome.remainingKeys,
        isAllClients: params.isAllClients,
        selectedGroups: params.selectedGroups,
      }),
    );
    if (outcome.failedCount === 0) params.setBulkMode(false);
    await params.onRefreshed();
  } finally {
    params.setRemoving(false);
  }
}

/** Runs single local entry removal with direction-aware error toast and stale-400 cache recovery */
export async function runInlineLocalSingleRemove(params: {
  removeTarget: { entry: ScannedInstalledEntryDto; client: ClientInstalledViewDto };
  setRemoving: (v: boolean) => void;
  clearTarget: () => void;
  onRefreshed: () => Promise<void>;
  t: TranslateFn;
}): Promise<void> {
  const { removeTarget, setRemoving, clearTarget, onRefreshed, t } = params;
  await runSkillTaskWithToast(
    t('skills.library.removeFailed'),
    async () => {
      try {
        await removeLocalSkillEntry(removeTarget.entry, removeTarget.client);
      } catch (err: unknown) {
        if (err instanceof ApiError && err.status === 400) {
          clearPageCache('skills:');
          void onRefreshed().catch(() => {});
        }
        throw err;
      }
      appToast.success(
        t('skills.local.toastRemoved', { name: resolveEntryTitle(removeTarget.entry) }),
      );
      clearTarget();
      await onRefreshed();
    },
    setRemoving,
  );
}
