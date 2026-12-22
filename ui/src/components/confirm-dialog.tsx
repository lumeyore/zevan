import type React from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { useI18n } from '@/lib/i18n';

interface ConfirmDialogProps {
  // Dialog open state
  open: boolean;
  // Open state change callback
  onOpenChange: (open: boolean) => void;
  // Dialog title text
  title: React.ReactNode;
  // Dialog description text
  description: React.ReactNode;
  // Confirm button label
  confirmText: string;
  // Cancel button label
  cancelText?: string;
  // Submitting button label
  busyText?: string;
  // Pending submission state
  busy?: boolean;
  // Destructive button style flag
  destructive?: boolean;
  // Hide confirm button for non-overridable informational alerts
  hideConfirm?: boolean;
  // Optional body content rendered below the description
  children?: React.ReactNode;
  // Confirm submission callback
  onConfirm: () => void | Promise<void>;
}

/** Renders a confirmation dialog with localized defaults. */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText,
  cancelText,
  busyText,
  busy = false,
  destructive = true,
  hideConfirm = false,
  children,
  onConfirm,
}: ConfirmDialogProps) {
  const { t } = useI18n();
  const resolvedCancelText = cancelText ?? t(hideConfirm ? 'common.close' : 'common.cancel');
  const resolvedBusyText = busyText ?? t('common.processing');
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && busy) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter className="pt-3">
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
            {resolvedCancelText}
          </Button>
          {!hideConfirm ? (
            <Button
              variant={destructive ? 'destructive' : 'default'}
              size="sm"
              disabled={busy}
              onClick={() => void onConfirm()}
            >
              {busy ? resolvedBusyText : confirmText}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
