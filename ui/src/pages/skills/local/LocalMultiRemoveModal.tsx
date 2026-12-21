import { useEffect, useId, useMemo, useState } from 'react';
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
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { LocalClientGlyph } from './LocalClientGlyph';
import { removeLocalSkillEntry } from './local-skill-actions';
import type { AggregatedSkillLocation } from './local-skill-aggregation';
import { buildLocalEntrySelectionKey, isManagedRemovable } from './local-skills-helpers';

export interface LocalMultiRemoveTarget {
  /** Skill title displayed in confirmation copy */
  title: string;
  /** Physical and client-scoped locations participating in this group */
  locations: readonly AggregatedSkillLocation[];
}

export interface LocalMultiRemoveModalProps {
  /** Whether the multi-location removal modal is open */
  open: boolean;
  /** Dialog open state handler */
  onOpenChange: (open: boolean) => void;
  /** Target skill group locations to choose from */
  target: LocalMultiRemoveTarget | null;
  /** Refresh callback triggered after at least one location is removed */
  onRemoved?: () => Promise<void> | void;
}

/** Multi-location removal confirmation modal preventing accidental all-client wipes */
export function LocalMultiRemoveModal({
  open,
  onOpenChange,
  target,
  onRemoved,
}: LocalMultiRemoveModalProps) {
  const { t } = useI18n();
  const baseId = useId();
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(() => new Set());
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !target) return;
    const nonShared = target.locations.filter((loc) => !loc.isShared);
    const defaultLocations = nonShared.length > 0 ? nonShared : target.locations;
    setCheckedKeys(
      new Set(
        defaultLocations.map((loc) =>
          buildLocalEntrySelectionKey(loc.client.targetId, loc.entry.path),
        ),
      ),
    );
    setSubmitting(false);
    setErrorMsg(null);
  }, [open, target]);

  const checkedLocations = useMemo(() => {
    if (!target) return [];
    return target.locations.filter((loc) =>
      checkedKeys.has(buildLocalEntrySelectionKey(loc.client.targetId, loc.entry.path)),
    );
  }, [checkedKeys, target]);

  const toggleLocation = (loc: AggregatedSkillLocation, checked: boolean) => {
    const key = buildLocalEntrySelectionKey(loc.client.targetId, loc.entry.path);
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
  };

  const handleConfirm = async () => {
    if (!target || checkedLocations.length === 0 || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    let removedCount = 0;
    let firstError: unknown = null;
    try {
      for (const loc of checkedLocations) {
        try {
          await removeLocalSkillEntry(loc.entry, loc.client);
          removedCount += 1;
        } catch (err: unknown) {
          if (firstError === null) firstError = err;
        }
      }
      const failedCount = checkedLocations.length - removedCount;
      if (removedCount > 0) {
        clearPageCache('skills:');
        await onRemoved?.();
      }
      if (failedCount === 0) {
        appToast.success(t('skills.local.bulkRemoveToastSuccess', { count: removedCount }));
        onOpenChange(false);
      } else if (removedCount > 0) {
        appToast.error(
          t('skills.local.bulkRemovePartialError', {
            removed: removedCount,
            failed: failedCount,
            error: getErrorMessage(firstError, t('common.operationFailed')),
          }),
        );
        onOpenChange(false);
      } else {
        setErrorMsg(getErrorMessage(firstError, t('common.operationFailed')));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const checkedCount = checkedLocations.length;
  const includesUnmanaged = checkedLocations.some((loc) => !isManagedRemovable(loc.entry));
  const allUnmanaged =
    checkedCount > 0 && checkedLocations.every((loc) => !isManagedRemovable(loc.entry));

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && submitting) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent data-local-multi-remove-modal="true" className="max-w-[30rem]">
        <DialogHeader>
          <DialogTitle>{t('skills.local.removeSelectLocationsTitle')}</DialogTitle>
          <DialogDescription>
            {t('skills.local.removeSelectLocationsDesc', { name: target?.title ?? '' })}
          </DialogDescription>
        </DialogHeader>

        {target ? (
          <div className="max-h-60 divide-y divide-border overflow-y-auto rounded-[8px] border border-border bg-card">
            {target.locations.map((loc, idx) => {
              const key = buildLocalEntrySelectionKey(loc.client.targetId, loc.entry.path);
              const inputId = `${baseId}-loc-${idx}`;
              const checked = checkedKeys.has(key);
              const managed = isManagedRemovable(loc.entry);
              return (
                <label
                  key={key}
                  htmlFor={inputId}
                  data-multi-remove-location={loc.client.targetId}
                  className={cn(
                    'flex cursor-pointer items-start gap-2.5 px-3 py-2.5 transition-colors hover:bg-card-subtle/60',
                    checked && 'bg-card-subtle/35',
                  )}
                >
                  <Checkbox
                    id={inputId}
                    checked={checked}
                    disabled={submitting}
                    data-multi-remove-checkbox={loc.client.targetId}
                    onCheckedChange={(nextChecked) => toggleLocation(loc, nextChecked === true)}
                    className="mt-0.5"
                  />
                  <div className="mt-0.5 shrink-0">
                    <LocalClientGlyph client={loc.client} size={16} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[0.78125rem] font-medium text-foreground">
                        {loc.clientLabel}
                      </span>
                      <span className="shrink-0 text-[0.6875rem] text-ink-3">
                        {managed ? t('skills.common.remove') : t('skills.common.moveToTrash')}
                      </span>
                    </div>
                    <div
                      className="mt-0.5 truncate font-mono text-[0.6875rem] text-ink-3"
                      title={loc.entry.path}
                    >
                      {loc.entry.path}
                    </div>
                  </div>
                </label>
              );
            })}
          </div>
        ) : null}

        {checkedCount > 0 && includesUnmanaged ? (
          <p className="text-[0.71875rem] text-ink-3">
            {t('skills.local.deleteConfirmBody', {
              count: checkedLocations.filter((loc) => !isManagedRemovable(loc.entry)).length,
            })}
          </p>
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
            variant="destructive"
            size="sm"
            disabled={submitting || checkedCount === 0}
            data-multi-remove-confirm="true"
            onClick={() => void handleConfirm()}
            className="tabular-nums"
          >
            {submitting
              ? t('common.processing')
              : allUnmanaged
                ? t('skills.local.moveSelectedToTrashConfirm', { count: checkedCount })
                : t('skills.local.removeSelectedLocationsConfirm', { count: checkedCount })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
