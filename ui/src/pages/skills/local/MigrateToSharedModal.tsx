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
import { notifySkillInstallOutcome } from '@/lib/skill-boundary';
import type { ClientInstalledViewDto, ScannedInstalledEntryDto } from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import type {
  MigrateSkillToSharedRequest,
  MigrateSkillToSharedResult,
} from './local-skill-actions';
import { isBranchMatchingLibrary } from './local-skill-aggregation';
import { resolveEntryTitle } from './local-skills-helpers';

export interface MigrateToSharedTarget {
  /** Local skill entry being migrated to the universal Shared Directory */
  entry: ScannedInstalledEntryDto;
  /** Owning client directory descriptor */
  client: ClientInstalledViewDto;
  /** Localized client display label */
  clientLabel: string;
  /** Whether this client reads `~/.agents/skills` globally */
  readsGlobalUniversal: boolean;
  /** Compatible clients holding a differing same-name copy that may shadow the Universal Dir */
  shadowingClientLabels?: readonly string[];
}

export interface MigrateToSharedModalProps {
  /** Whether the migration modal is open. */
  open: boolean;
  /** Dialog open state handler. */
  onOpenChange: (open: boolean) => void;
  /** Selected client skill entry to migrate, or null when closed. */
  target: MigrateToSharedTarget | null;
  /** Optional universal Shared Directory root path for destination display. */
  sharedDir?: string | null;
  /** Migration executor wired by parent shell or API adapter. */
  onSubmitMigration?: (request: MigrateSkillToSharedRequest) => Promise<MigrateSkillToSharedResult>;
  /** Refresh callback fired after migration succeeds. */
  onMigrated?: () => Promise<void> | void;
}

const AMBER_ALERT_CLS =
  'flex items-start gap-2 rounded-[8px] border border-amber-500/25 bg-amber-500/10 px-3 py-2.5 text-[0.75rem] leading-snug text-amber-800 dark:border-amber-400/25 dark:bg-amber-500/14 dark:text-amber-300';

/** Confirmation and compatibility-warning modal for migrating a client skill into the Shared Directory. */
export function MigrateToSharedModal({
  open,
  onOpenChange,
  target,
  sharedDir,
  onSubmitMigration,
  onMigrated,
}: MigrateToSharedModalProps) {
  const { t } = useI18n();
  const removeSourceId = useId();
  const [step, setStep] = useState<'prompt' | 'conflict'>('prompt');
  const [pendingRemoveSource, setPendingRemoveSource] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setStep('prompt');
      setPendingRemoveSource(target?.readsGlobalUniversal ?? true);
      setSubmitting(false);
      setErrorMsg(null);
    }
  }, [open, target]);

  const skillTitle = target ? resolveEntryTitle(target.entry) : '';
  const clientLabel = target?.clientLabel ?? '';
  const shadowingLabels = target?.shadowingClientLabels ?? [];
  const destinationPreview =
    sharedDir && target ? `${sharedDir.replace(/[\\/]+$/, '')}/${target.entry.dirName}` : null;

  const runMigration = async (removeSource: boolean, forceOverwrite: boolean) => {
    if (!target || submitting) return;
    if (!onSubmitMigration) {
      setErrorMsg(t('common.operationFailed'));
      return;
    }
    setPendingRemoveSource(removeSource);
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await onSubmitMigration({
        sourcePath: target.entry.path,
        targetKind: target.entry.targetKind || target.client.targetKind,
        targetId: target.entry.targetId || target.client.targetId,
        dirName: target.entry.dirName,
        removeSource,
        forceOverwrite,
        isManaged: target.entry.isManaged,
        installId: target.entry.installId ?? null,
        librarySkillId: isBranchMatchingLibrary(target.entry)
          ? (target.entry.librarySkillId ?? undefined)
          : undefined,
      });
      if (res.outcome === 'conflict') {
        setStep('conflict');
        return;
      }
      clearPageCache('skills:');
      const successMessage = removeSource
        ? t('skills.local.migrateSuccessMoved', { name: skillTitle, client: clientLabel })
        : t('skills.local.migrateSuccessCopied', { name: skillTitle, client: clientLabel });
      if (res.fallbackReason) {
        notifySkillInstallOutcome(successMessage, res.fallbackReason, t);
      } else {
        appToast.success(successMessage);
      }
      if (res.shadowingClients && res.shadowingClients.length > 0) {
        appToast.show({
          title: t('skills.local.migrateShadowingWarn', {
            clients: res.shadowingClients.join(', '),
          }),
          status: 'info',
          duration: 4000,
        });
      }
      onOpenChange(false);
      await onMigrated?.();
    } catch (err: unknown) {
      setErrorMsg(getErrorMessage(err, t('common.operationFailed')));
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
      <DialogContent data-migrate-shared-modal="true" className="max-w-[30rem]">
        {step === 'conflict' ? (
          <>
            <DialogHeader>
              <DialogTitle>{t('skills.library.conflictTitle')}</DialogTitle>
            </DialogHeader>
            <div role="note" data-migrate-conflict-banner="true" className={AMBER_ALERT_CLS}>
              <WarningCircle className="mt-0.5 size-4 shrink-0" weight="fill" />
              <span>
                {t('skills.local.migrateConflictDesc', {
                  name: skillTitle,
                  client: clientLabel,
                })}
              </span>
            </div>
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
                variant="destructive"
                size="sm"
                disabled={submitting}
                data-migrate-conflict-confirm="true"
                onClick={() => void runMigration(pendingRemoveSource, true)}
              >
                {submitting
                  ? t('common.processing')
                  : pendingRemoveSource
                    ? t('skills.local.migrateConflictMoveBtn')
                    : t('skills.local.migrateConflictCopyBtn')}
              </Button>
            </DialogFooter>
          </>
        ) : target?.readsGlobalUniversal ? (
          <>
            <DialogHeader>
              <DialogTitle>
                {t('skills.local.migrateSupportedTitle', {
                  name: skillTitle,
                  client: clientLabel,
                })}
              </DialogTitle>
              <DialogDescription data-migrate-supported-desc="true">
                {t(
                  pendingRemoveSource
                    ? 'skills.local.migrateSupportedDesc'
                    : 'skills.local.migrateSupportedKeepDesc',
                  {
                    name: skillTitle,
                    client: clientLabel,
                  },
                )}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-1.5 rounded-[8px] border border-border bg-card-subtle/60 px-3 py-2 text-[0.71875rem]">
              <div className="truncate font-mono text-ink-2" title={target.entry.path}>
                {target.entry.path}
              </div>
              {destinationPreview ? (
                <div className="truncate font-mono text-foreground" title={destinationPreview}>
                  → {destinationPreview}
                </div>
              ) : null}
            </div>
            <label
              htmlFor={removeSourceId}
              className="flex cursor-pointer items-start gap-2.5 text-[0.78125rem] leading-snug text-foreground select-none"
            >
              <Checkbox
                id={removeSourceId}
                checked={pendingRemoveSource}
                disabled={submitting}
                data-migrate-remove-source="true"
                onCheckedChange={(checked) => setPendingRemoveSource(checked === true)}
                className="mt-0.5"
              />
              <span>{t('skills.local.batchMigrateCleanSupported', { clients: clientLabel })}</span>
            </label>
            {shadowingLabels.length > 0 ? (
              <div role="note" data-migrate-shadowing-warning="true" className={AMBER_ALERT_CLS}>
                <WarningCircle className="mt-0.5 size-4 shrink-0" weight="fill" />
                <span>
                  {t('skills.local.migrateShadowingWarn', {
                    clients: shadowingLabels.join(', '),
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
                disabled={submitting}
                data-migrate-confirm-supported="true"
                onClick={() => void runMigration(pendingRemoveSource, false)}
              >
                {submitting
                  ? t('common.processing')
                  : pendingRemoveSource
                    ? t('skills.local.migrateMoveAndRemoveBtn', { client: clientLabel })
                    : t('skills.local.migrateKeepSourceBtn', { client: clientLabel })}
              </Button>
            </DialogFooter>
          </>
        ) : target ? (
          <>
            <DialogHeader>
              <DialogTitle>
                {t('skills.local.migrateUnsupportedTitle', {
                  name: skillTitle,
                  client: clientLabel,
                })}
              </DialogTitle>
            </DialogHeader>
            <div role="note" data-migrate-unsupported-warning="true" className={AMBER_ALERT_CLS}>
              <WarningCircle className="mt-0.5 size-4 shrink-0" weight="fill" />
              <span>
                {t('skills.local.migrateUnsupportedDesc', {
                  name: skillTitle,
                  client: clientLabel,
                })}
              </span>
            </div>
            {shadowingLabels.length > 0 ? (
              <div role="note" data-migrate-shadowing-warning="true" className={AMBER_ALERT_CLS}>
                <WarningCircle className="mt-0.5 size-4 shrink-0" weight="fill" />
                <span>
                  {t('skills.local.migrateShadowingWarn', {
                    clients: shadowingLabels.join(', '),
                  })}
                </span>
              </div>
            ) : null}
            <div className="space-y-1.5 rounded-[8px] border border-border bg-card-subtle/60 px-3 py-2 text-[0.71875rem]">
              <div className="truncate font-mono text-ink-2" title={target.entry.path}>
                {target.entry.path}
              </div>
              {destinationPreview ? (
                <div className="truncate font-mono text-foreground" title={destinationPreview}>
                  → {destinationPreview}
                </div>
              ) : null}
            </div>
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
                variant="outline"
                size="sm"
                disabled={submitting}
                data-migrate-move-remove="true"
                onClick={() => void runMigration(true, false)}
                className="border-amber-500/40 text-amber-800 hover:bg-amber-500/10 dark:border-amber-400/35 dark:text-amber-300"
              >
                {t('skills.local.migrateMoveAndRemoveBtn', { client: clientLabel })}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={submitting}
                data-migrate-keep-source="true"
                onClick={() => void runMigration(false, false)}
              >
                {submitting
                  ? t('common.processing')
                  : t('skills.local.migrateKeepSourceBtn', { client: clientLabel })}
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
