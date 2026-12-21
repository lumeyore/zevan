import { WarningCircle } from '@phosphor-icons/react';
import { useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import { FieldError } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { useOptionalSkillBatchJobs } from '@/lib/skill-batch-jobs';
import { appToast } from '@/lib/toast';
import type {
  MigrateSkillToSharedRequest,
  MigrateSkillToSharedResult,
} from './local-skill-actions';
import {
  type BatchMigratePlan,
  type BatchMigrateSkillUnit,
  isBranchMatchingLibrary,
} from './local-skill-aggregation';

const AMBER_ALERT_CLS =
  'flex items-start gap-2 rounded-[8px] border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[0.75rem] leading-snug text-amber-800 dark:border-amber-400/25 dark:bg-amber-500/14 dark:text-amber-300';

export interface BatchMigrateToSharedModalProps {
  /** Whether the batch migration modal is open */
  open: boolean;
  /** Dialog open state handler */
  onOpenChange: (open: boolean) => void;
  /** Pre-computed migration plan categorizing movable, skipped, supported, and unsupported locations */
  plan: BatchMigratePlan;
  /** Universal Shared Directory root path for destination display */
  sharedDir?: string | null;
  /** Migration executor wired by parent view or API adapter */
  onSubmitMigration: (request: MigrateSkillToSharedRequest) => Promise<MigrateSkillToSharedResult>;
  /** Optional group key when opened from a grouped local section header */
  groupKey?: string;
  /** Optional group title shown in the background progress card */
  groupTitle?: string;
  /** Called immediately after enqueuing a background batch migration job */
  onEnqueued?: () => void;
  /** Refresh callback fired after inline batch migration finishes */
  onMigrated?: () => Promise<void> | void;
}

/** Submits each source for migration or guarded cleanup under the server write lock. */
async function migrateUnit(
  unit: BatchMigrateSkillUnit,
  clean: boolean,
  submit: BatchMigrateToSharedModalProps['onSubmitMigration'],
  shadowing: Set<string>,
) {
  if (unit.hasUniversalIdentical && (!clean || !unit.primarySource.readsGlobalUniversal))
    return 'skipped';
  const sources = clean ? [unit.primarySource, ...unit.extraSupportedCopies] : [unit.primarySource];
  for (const source of sources) {
    const { entry, client } = source;
    const cleanupOnly = unit.hasUniversalIdentical || source !== unit.primarySource;
    const result = await submit({
      sourcePath: entry.path,
      targetKind: entry.targetKind || client.targetKind,
      targetId: entry.targetId || client.targetId,
      dirName: entry.dirName,
      removeSource: clean && source.readsGlobalUniversal,
      forceOverwrite: false,
      ...(cleanupOnly ? { cleanupOnly: true } : {}),
      isManaged: entry.isManaged,
      installId: entry.installId ?? null,
      librarySkillId:
        !cleanupOnly && isBranchMatchingLibrary(entry)
          ? (entry.librarySkillId ?? undefined)
          : undefined,
    });
    if (result.outcome === 'conflict') return 'conflict';
    for (const name of result.shadowingClients ?? []) if (name) shadowing.add(name);
  }
  return 'ok';
}

/** Batch Universal Directory migration modal with conflict skipping and compatibility warnings */
export function BatchMigrateToSharedModal({
  open,
  onOpenChange,
  plan,
  sharedDir,
  onSubmitMigration,
  groupKey,
  groupTitle,
  onEnqueued,
  onMigrated,
}: BatchMigrateToSharedModalProps) {
  const { t } = useI18n();
  const batchJobs = useOptionalSkillBatchJobs();
  const cleanSupportedId = useId();
  const [cleanSupported, setCleanSupported] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setCleanSupported(true);
      setSubmitting(false);
      setErrorMsg(null);
    }
  }, [open]);

  const skippedCount =
    plan.skippedConflictNames.length + plan.skippedAlreadyCleanCount + plan.skippedDanglingCount;
  const movableCount = plan.movable.length;

  const handleConfirm = async () => {
    if (movableCount === 0 || submitting) return;
    if (batchJobs && movableCount >= 2) {
      const units = [...plan.movable];
      const keepCleanSupported = cleanSupported;
      const reportedShadowing = new Set<string>();
      const title = groupTitle
        ? t('skills.batch.jobTitleMigrate', { group: groupTitle })
        : t('skills.batch.jobTitleMigrateBulk');
      onOpenChange(false);
      onEnqueued?.();
      batchJobs.enqueueSkillBatchJob({
        kind: 'migrate',
        groupKey,
        title,
        targetLabel: sharedDir || undefined,
        items: units,
        getItemName: (unit) => unit.dirName,
        runItem: async (unit) => {
          const status = await migrateUnit(
            unit,
            keepCleanSupported,
            onSubmitMigration,
            reportedShadowing,
          );
          if (status === 'ok') return { status };
          return {
            status: 'skipped',
            message:
              status === 'conflict'
                ? t('skills.batch.conflictSkippedMsg')
                : t('skills.batch.statusSkipped'),
          };
        },
        onSettled: () => {
          if (reportedShadowing.size > 0) {
            appToast.show({
              title: t('skills.local.migrateShadowingWarn', {
                clients: Array.from(reportedShadowing).join(', '),
              }),
              status: 'info',
              duration: 4000,
            });
          }
        },
      });
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    let movedCount = 0;
    let runtimeSkipped = 0;
    const failures: string[] = [];
    const reportedShadowing = new Set<string>();

    try {
      for (const unit of plan.movable) {
        try {
          const status = await migrateUnit(
            unit,
            cleanSupported,
            onSubmitMigration,
            reportedShadowing,
          );
          if (status === 'ok') movedCount += 1;
          else runtimeSkipped += 1;
        } catch (err: unknown) {
          failures.push(`${unit.dirName}: ${getErrorMessage(err, t('common.operationFailed'))}`);
        }
      }

      const failedCount = failures.length;
      const totalSkipped = skippedCount + runtimeSkipped;
      if (movedCount > 0) {
        clearPageCache('skills:');
        await onMigrated?.();
      }

      if (failedCount === 0 && totalSkipped === 0) {
        appToast.success(t('skills.local.batchMigrateSuccess', { moved: movedCount }));
      } else if (movedCount > 0 || totalSkipped > 0) {
        const message = t('skills.local.batchMigratePartial', {
          moved: movedCount,
          skipped: totalSkipped,
          failed: failedCount,
        });
        if (failedCount > 0) {
          appToast.error(message, failures.join('\n'));
        } else {
          appToast.success(message);
        }
      } else {
        setErrorMsg(failures.join('\n'));
        return;
      }

      if (reportedShadowing.size > 0) {
        appToast.show({
          title: t('skills.local.migrateShadowingWarn', {
            clients: Array.from(reportedShadowing).join(', '),
          }),
          status: 'info',
          duration: 4000,
        });
      }

      onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && submitting) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent data-batch-migrate-modal="true" className="max-w-[33rem]">
        <DialogHeader>
          <DialogTitle>
            {t('skills.local.batchMigrateTitle', { count: plan.totalSelected })}
          </DialogTitle>
          <DialogDescription data-batch-migrate-summary="true">
            {t('skills.local.batchMigrateSummary', {
              movable: movableCount,
              skipped: skippedCount,
            })}
          </DialogDescription>
        </DialogHeader>

        {sharedDir ? (
          <div className="truncate rounded-[8px] border border-border bg-card-subtle/60 px-3 py-1.5 font-mono text-[0.71875rem] text-ink-2">
            → {sharedDir}
          </div>
        ) : null}

        {plan.skippedConflictNames.length > 0 ? (
          <div role="note" data-batch-migrate-conflicts="true" className={AMBER_ALERT_CLS}>
            <WarningCircle className="mt-0.5 size-4 shrink-0" weight="fill" />
            <span>
              {t('skills.local.batchMigrateConflictSkipped', {
                count: plan.skippedConflictNames.length,
                names: plan.skippedConflictNames.join(', '),
              })}
            </span>
          </div>
        ) : null}

        {plan.movable.length > 0 ? (
          <div className="max-h-40 divide-y divide-border overflow-y-auto rounded-[8px] border border-border bg-card">
            {plan.movable.map((unit) => {
              const copyTargets = [...unit.supportedLabels, ...unit.unsupportedLabels].join(', ');
              return (
                <div
                  key={`${unit.dirName}-${unit.primarySource.entry.path}`}
                  data-batch-migrate-row={unit.dirName}
                  className="flex items-center justify-between gap-2 px-3 py-2 text-[0.75rem]"
                >
                  <span className="truncate font-medium text-foreground">{unit.title}</span>
                  <span className="shrink-0 truncate text-[0.6875rem] text-ink-3">
                    {copyTargets}
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}

        {plan.supportedClientLabels.length > 0 ? (
          <label
            htmlFor={cleanSupportedId}
            className="flex cursor-pointer items-start gap-2.5 text-[0.78125rem] leading-snug text-foreground select-none"
          >
            <Checkbox
              id={cleanSupportedId}
              checked={cleanSupported}
              disabled={submitting}
              data-batch-migrate-clean-supported="true"
              onCheckedChange={(checked) => setCleanSupported(checked === true)}
              className="mt-0.5"
            />
            <span>
              {t('skills.local.batchMigrateCleanSupported', {
                clients: plan.supportedClientLabels.join(', '),
              })}
            </span>
          </label>
        ) : null}

        {plan.unsupportedClientLabels.length > 0 ? (
          <div role="note" data-batch-migrate-unsupported="true" className={AMBER_ALERT_CLS}>
            <WarningCircle className="mt-0.5 size-4 shrink-0" weight="fill" />
            <span>
              {t('skills.local.batchMigrateUnsupportedWarn', {
                clients: plan.unsupportedClientLabels.join(', '),
              })}
            </span>
          </div>
        ) : null}

        {plan.shadowingClientLabels.length > 0 ? (
          <div role="note" data-batch-migrate-shadowing="true" className={AMBER_ALERT_CLS}>
            <WarningCircle className="mt-0.5 size-4 shrink-0" weight="fill" />
            <span>
              {t('skills.local.migrateShadowingWarn', {
                clients: plan.shadowingClientLabels.join(', '),
              })}
            </span>
          </div>
        ) : null}

        <FieldError message={errorMsg} />

        <DialogFooter className="flex-wrap">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={submitting || movableCount === 0}
            data-batch-migrate-confirm="true"
            onClick={() => void handleConfirm()}
            className="tabular-nums"
          >
            {submitting
              ? t('common.processing')
              : t('skills.local.batchMigrateConfirm', { count: movableCount })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
