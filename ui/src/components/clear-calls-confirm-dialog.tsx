import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Checkbox } from '@/components/ui/controls';
import { useI18n } from '@/lib/i18n';

export interface ClearCallsConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  onConfirm: (options: { resetUsageStats: boolean }) => void | Promise<void>;
}

/** Confirmation dialog for clearing call logs with an opt-in 30-day frequency reset checkbox */
export function ClearCallsConfirmDialog({
  open,
  onOpenChange,
  busy,
  onConfirm,
}: ClearCallsConfirmDialogProps) {
  const { t } = useI18n();
  const [resetUsageStats, setResetUsageStats] = useState(false);

  useEffect(() => {
    if (!open) {
      setResetUsageStats(false);
    }
  }, [open]);

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) setResetUsageStats(false);
        onOpenChange(nextOpen);
      }}
      title={t('calls.confirm.clearTitle')}
      description={t('calls.confirm.clearDesc')}
      confirmText={t('calls.confirm.clearConfirm')}
      busyText={t('calls.confirm.clearBusy')}
      busy={busy}
      onConfirm={() => onConfirm({ resetUsageStats })}
    >
      <label
        htmlFor="zevan-clear-calls-reset-stats"
        className="flex cursor-pointer items-start gap-2.5 rounded-[8px] border border-border bg-card-subtle/60 px-3 py-2.5 select-none transition-colors hover:bg-card-subtle"
      >
        <Checkbox
          id="zevan-clear-calls-reset-stats"
          checked={resetUsageStats}
          disabled={busy}
          onCheckedChange={(checked) => setResetUsageStats(checked === true)}
          aria-label={t('calls.confirm.resetUsageStatsLabel')}
          className="mt-0.5"
        />
        <span className="min-w-0 space-y-0.5">
          <span className="block text-[0.75rem] font-medium text-foreground">
            {t('calls.confirm.resetUsageStatsLabel')}
          </span>
          <span className="block text-[0.6875rem] leading-relaxed text-ink-3">
            {t('calls.confirm.resetUsageStatsDesc')}
          </span>
        </span>
      </label>
    </ConfirmDialog>
  );
}
