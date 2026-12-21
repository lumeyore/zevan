import { DownloadSimple, FolderOpen, GitDiff, Info, WarningCircle } from '@phosphor-icons/react';
import { useEffect, useId, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { useI18n } from '@/lib/i18n';
import { restoreFocusToTrigger } from './skill-add-helpers';

export interface SkillAdoptConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  skillName: string;
  sourcePath: string;
  sourceName?: string;
  hasConflict?: boolean;
  conflictLibraryNote?: string | null;
  replaceOriginalWithLink?: boolean;
  busy?: boolean;
  onConfirm: (options?: { variantNote?: string }) => Promise<void> | void;
  onOpenCompare?: () => void;
  returnFocusTo?: HTMLElement | (() => HTMLElement | null) | null;
}

/** Pre-import confirmation dialog handling both standard copy-only import and conflict variant isolation. */
export function SkillAdoptConfirmDialog({
  open,
  onOpenChange,
  skillName,
  sourcePath,
  sourceName,
  hasConflict = false,
  conflictLibraryNote,
  replaceOriginalWithLink = false,
  busy = false,
  onConfirm,
  onOpenCompare,
  returnFocusTo,
}: SkillAdoptConfirmDialogProps) {
  const { t } = useI18n();
  const noteInputId = useId();
  const triggerRef = useRef<HTMLElement | null>(null);
  const [variantNote, setVariantNote] = useState('');

  useEffect(() => {
    if (open) {
      if (typeof document !== 'undefined') {
        triggerRef.current = document.activeElement as HTMLElement | null;
      }
      setVariantNote(sourceName?.trim() || '');
    }
  }, [open, sourceName]);

  const trimmedNote = variantNote.trim();
  const confirmDisabled = busy || (hasConflict && trimmedNote.length === 0);

  const closeAndRestoreFocus = () => {
    if (busy) return;
    onOpenChange(false);
    restoreFocusToTrigger(returnFocusTo, triggerRef.current);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          closeAndRestoreFocus();
        } else {
          onOpenChange(true);
        }
      }}
    >
      <DialogContent data-skill-adopt-confirm-dialog="true" className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('skills.adopt.confirmTitle', { name: skillName })}</DialogTitle>
          <DialogDescription data-adopt-value-explain="true">
            {t(
              replaceOriginalWithLink
                ? 'skills.adopt.valueExplainLink'
                : 'skills.adopt.valueExplain',
            )}
          </DialogDescription>
        </DialogHeader>

        {hasConflict ? (
          <div
            data-adopt-conflict-warning="true"
            className="space-y-2.5 rounded-[8px] border border-amber-500/25 bg-amber-500/10 p-3 text-[0.75rem] dark:border-amber-400/25 dark:bg-amber-500/14"
          >
            <div className="flex flex-wrap items-center gap-1.5 text-amber-800 dark:text-amber-300">
              <WarningCircle className="size-3.5 shrink-0" />
              <Badge variant="warning" className="rounded-[5px]">
                {t('skills.common.differentVersion')}
              </Badge>
              <span className="font-medium">
                {conflictLibraryNote?.trim() || t('skills.scan.inLibraryNote')}
              </span>
            </div>
            <p className="text-[0.71875rem] leading-snug text-amber-800/90 dark:text-amber-300/90">
              {t('skills.scan.keepSeparateHint')}
            </p>
            <div className="space-y-1">
              <label
                htmlFor={noteInputId}
                className="block text-[0.6875rem] font-medium text-foreground"
              >
                {t('skills.project.adoptNoteLabel')}
              </label>
              <Input
                id={noteInputId}
                data-adopt-variant-note-input="true"
                value={variantNote}
                disabled={busy}
                placeholder={t('skills.detail.notePlaceholder')}
                onChange={(e) => setVariantNote(e.target.value)}
              />
            </div>
          </div>
        ) : null}

        <div className="space-y-2 rounded-[8px] border border-border bg-card-subtle/60 p-3 text-[0.75rem]">
          <div className="space-y-0.5">
            <div className="flex items-center gap-1.5 text-[0.6875rem] font-medium text-ink-3">
              <FolderOpen className="size-3.5" />
              <span>
                {t(
                  replaceOriginalWithLink
                    ? 'skills.adopt.impactSourceLabelLink'
                    : 'skills.adopt.impactSourceLabel',
                )}
                {sourceName ? ` · ${sourceName}` : ''}
              </span>
            </div>
            <div
              data-adopt-impact-source-path="true"
              className="break-all font-mono text-[0.71875rem] text-foreground"
            >
              {sourcePath}
            </div>
          </div>

          <div className="border-t border-border pt-2">
            <div className="flex items-center gap-1.5 text-[0.6875rem] font-medium text-ink-3">
              <Info className="size-3.5" />
              <span>{t('skills.adopt.impactActionLabel')}</span>
            </div>
            <p className="mt-0.5 text-[0.75rem] text-ink-2">
              {t(
                replaceOriginalWithLink
                  ? 'skills.adopt.impactReplaceLink'
                  : 'skills.adopt.impactCopyOnly',
              )}
            </p>
          </div>
        </div>

        <DialogFooter className="flex-wrap">
          {hasConflict && onOpenCompare ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              data-adopt-open-compare="true"
              onClick={onOpenCompare}
            >
              <GitDiff className="size-3.5" />
              <span>{t('skills.local.ctaCompareVersion')}</span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            data-adopt-confirm-cancel="true"
            onClick={closeAndRestoreFocus}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={confirmDisabled}
            data-adopt-confirm-submit="true"
            onClick={() => void onConfirm(hasConflict ? { variantNote: trimmedNote } : undefined)}
          >
            <DownloadSimple className="size-3.5" />
            <span>
              {hasConflict
                ? t('skills.local.adoptStrategyKeepSeparate')
                : t('skills.adopt.confirmBtn')}
            </span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
