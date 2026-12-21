import { ClockCounterClockwise, GitDiff } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { type TranslateFn, useI18n } from '@/lib/i18n';
import { formatInstallConflictDialog } from '@/lib/skill-boundary';
import type { SkillInstallConflictDto, SkillSummaryDto } from '@/lib/skills-api';
import type { MessageKey } from '@/locales/types';
import { SkillVersionCompareModal } from './SkillVersionCompareModal';

export interface InstallConflictBatchItem {
  skillName: string;
  targetLabel: string;
  targetPath: string;
}

export interface InstallConflictDialogTarget {
  skillId: string;
  skillName: string;
  skillDisplayName?: string;
  skillVariantNote?: string | null;
  targetLabel: string;
  targetPath: string;
  existingFileCount?: number;
  gitTracked?: boolean | null;
  sameContent: boolean;
  title: string;
  description: string;
  confirmText: string;
  hideConfirm?: boolean;
  batchItems?: readonly InstallConflictBatchItem[];
  skippedOtherCount?: number;
}

/** Builds a single upfront batch summary target when >= 2 identical local copies can be taken over as symlinks */
export function buildBatchTakeoverConflictDialogTarget(input: {
  items: readonly InstallConflictBatchItem[];
  skippedOtherCount: number;
  t: TranslateFn;
}): InstallConflictDialogTarget {
  const { items, skippedOtherCount, t } = input;
  const count = items.length;
  const first = items[0];
  return {
    skillId: `batch:${count}`,
    skillName: first?.skillName ?? '',
    targetLabel: first?.targetLabel ?? '',
    targetPath: first?.targetPath ?? '',
    gitTracked: false,
    sameContent: true,
    title: t('skills.install.conflictBatchTakeoverTitle', { count }),
    description: t('skills.install.conflictBatchTakeoverDesc', { count }),
    confirmText: t('skills.install.conflictBatchTakeoverBtn', { count }),
    hideConfirm: false,
    batchItems: items,
    skippedOtherCount,
  };
}

/** Builds normalized conflict dialog metadata differentiating identical, differing, and Git-tracked targets */
export function buildConflictDialogTarget(input: {
  skillId: string;
  skillName: string;
  skillDisplayName?: string;
  skillVariantNote?: string | null;
  skillContentHash?: string | null;
  targetLabel: string;
  conflict: SkillInstallConflictDto;
  t: TranslateFn;
}): InstallConflictDialogTarget {
  const {
    skillId,
    skillName,
    skillDisplayName,
    skillVariantNote,
    skillContentHash,
    targetLabel,
    conflict,
    t,
  } = input;
  const baseSpec = formatInstallConflictDialog(conflict, skillName, t, 'library');
  const gitTracked = Boolean(conflict.gitTracked);
  const sameContent =
    !gitTracked &&
    Boolean(
      conflict.existingHash && skillContentHash && conflict.existingHash === skillContentHash,
    );

  if (gitTracked) {
    return {
      skillId,
      skillName,
      skillDisplayName,
      skillVariantNote,
      targetLabel,
      targetPath: conflict.targetPath,
      existingFileCount: conflict.existingFileCount,
      gitTracked: true,
      sameContent: false,
      title: baseSpec.title,
      description: baseSpec.description,
      confirmText: baseSpec.confirmText,
      hideConfirm: true,
    };
  }

  if (sameContent) {
    return {
      skillId,
      skillName,
      skillDisplayName,
      skillVariantNote,
      targetLabel,
      targetPath: conflict.targetPath,
      existingFileCount: conflict.existingFileCount,
      gitTracked: false,
      sameContent: true,
      title: baseSpec.title,
      description: t('skills.install.conflictSameContentNote' as MessageKey),
      confirmText: t('skills.targets.takeOverBtn' as MessageKey),
      hideConfirm: false,
    };
  }

  return {
    skillId,
    skillName,
    skillDisplayName,
    skillVariantNote,
    targetLabel,
    targetPath: conflict.targetPath,
    existingFileCount: conflict.existingFileCount,
    gitTracked: false,
    sameContent: false,
    title: baseSpec.title,
    description: t('skills.install.conflictDiffContentNote' as MessageKey),
    confirmText: baseSpec.confirmText,
    hideConfirm: false,
  };
}

export interface SkillInstallConflictDialogProps {
  conflict: InstallConflictDialogTarget | null;
  busy?: boolean;
  onDismiss: () => void;
  onConfirm: () => Promise<void> | void;
  onDriftResolved?: (resolvedSkill: SkillSummaryDto | null) => Promise<void> | void;
}

/** Conflict confirmation dialog surfacing auto-snapshot protection, identical-copy calm takeover, and diff comparison */
export function SkillInstallConflictDialog({
  conflict,
  busy = false,
  onDismiss,
  onConfirm,
  onDriftResolved,
}: SkillInstallConflictDialogProps) {
  const { t } = useI18n();
  const [compareOpen, setCompareOpen] = useState(false);

  const conflictKey = conflict
    ? `${conflict.skillId}:${conflict.targetLabel}:${conflict.targetPath}:${conflict.sameContent}`
    : null;
  useEffect(() => {
    void conflictKey;
    setCompareOpen(false);
  }, [conflictKey]);

  const canCompare = Boolean(
    conflict &&
      !conflict.gitTracked &&
      !conflict.sameContent &&
      conflict.targetPath.trim() &&
      conflict.skillId.trim(),
  );

  return (
    <>
      <ConfirmDialog
        open={conflict !== null && !compareOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !busy) onDismiss();
        }}
        title={conflict?.title ?? ''}
        description={conflict?.description ?? ''}
        confirmText={conflict?.confirmText ?? ''}
        busy={busy}
        destructive={!conflict?.sameContent}
        hideConfirm={Boolean(conflict?.hideConfirm)}
        onConfirm={onConfirm}
      >
        {conflict && !conflict.gitTracked ? (
          conflict.batchItems && conflict.batchItems.length > 0 ? (
            <div className="space-y-2">
              <div
                data-conflict-batch-list="true"
                className="max-h-44 divide-y divide-border overflow-y-auto rounded-[8px] border border-border bg-card-subtle/70 text-[0.71875rem]"
              >
                {conflict.batchItems.map((item) => (
                  <div
                    key={`${item.skillName}:${item.targetLabel}:${item.targetPath}`}
                    data-conflict-batch-item={item.skillName}
                    className="flex items-center justify-between gap-2 px-3 py-1.5"
                  >
                    <span className="min-w-0 truncate font-medium text-foreground">
                      {item.skillName}
                    </span>
                    <span className="shrink-0 text-ink-3">{item.targetLabel}</span>
                  </div>
                ))}
              </div>
              {(conflict.skippedOtherCount ?? 0) > 0 ? (
                <div
                  data-conflict-batch-skipped="true"
                  className="rounded-[8px] border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[0.71875rem] text-amber-800 dark:border-amber-400/25 dark:bg-amber-500/14 dark:text-amber-300"
                >
                  {t('skills.install.conflictBatchTakeoverSkippedNote', {
                    count: conflict.skippedOtherCount ?? 0,
                  })}
                </div>
              ) : null}
            </div>
          ) : conflict.sameContent ? (
            <div
              data-conflict-same-content-note="true"
              className="rounded-[8px] border border-border bg-card-subtle/70 px-3 py-2 text-[0.71875rem] text-ink-2"
            >
              <div className="font-medium text-foreground">{conflict.targetLabel}</div>
              <div
                data-conflict-target-path="true"
                className="mt-0.5 break-all font-mono text-ink-3"
              >
                {conflict.targetPath}
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="space-y-2 rounded-[8px] border border-amber-500/25 bg-amber-500/10 p-3 text-[0.75rem] dark:border-amber-400/25 dark:bg-amber-500/14">
                <div className="space-y-0.5">
                  <div className="font-medium text-foreground">{conflict.targetLabel}</div>
                  <div
                    data-conflict-target-path="true"
                    className="break-all font-mono text-[0.71875rem] text-ink-2"
                  >
                    {conflict.targetPath}
                  </div>
                </div>
                <div
                  data-conflict-snapshot-note="true"
                  className="flex items-start gap-1.5 border-t border-amber-500/20 pt-2 text-[0.71875rem] leading-snug text-amber-800 dark:text-amber-300"
                >
                  <ClockCounterClockwise className="mt-0.5 size-3.5 shrink-0" />
                  <span>{t('skills.install.conflictSnapshotNote' as MessageKey)}</span>
                </div>
              </div>

              {canCompare ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  data-conflict-compare-btn="true"
                  onClick={() => setCompareOpen(true)}
                  className="w-full justify-center"
                >
                  <GitDiff className="size-3.5" />
                  <span>{t('skills.install.conflictCompareBtn' as MessageKey)}</span>
                </Button>
              ) : null}
            </div>
          )
        ) : null}
      </ConfirmDialog>

      {conflict && canCompare ? (
        <SkillVersionCompareModal
          open={compareOpen}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setCompareOpen(false);
          }}
          targetPath={conflict.targetPath}
          targetName={conflict.targetLabel}
          librarySkillId={conflict.skillId}
          librarySkillName={conflict.skillDisplayName || conflict.skillName}
          libraryVariantNote={conflict.skillVariantNote ?? null}
          onResolved={(resolvedSkill) => {
            setCompareOpen(false);
            void onDriftResolved?.(resolvedSkill);
          }}
        />
      ) : null}
    </>
  );
}
