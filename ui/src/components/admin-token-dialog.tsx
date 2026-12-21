import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { getAdminToken, setAdminToken } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { isImeComposingEvent } from '@/lib/keyboard-guards';

export interface AdminTokenDialogProps {
  /** Whether the admin token authentication dialog is open. */
  open: boolean;
  /** Open state transition callback. */
  onOpenChange: (open: boolean) => void;
  /** Optional contextual reason explaining why authentication is prompted. */
  authReason: string | null;
  /** Invoked after storing a new admin token to trigger gateway data refresh. */
  onConnected: () => void;
}

/** Lazy-loaded browser admin token configuration modal dialog. */
export function AdminTokenDialog({
  open,
  onOpenChange,
  authReason,
  onConnected,
}: AdminTokenDialogProps) {
  const { t } = useI18n();
  const [tokenInput, setTokenInput] = useState('');

  useEffect(() => {
    setTokenInput(open ? getAdminToken() : '');
  }, [open]);

  const handleSaveAndConnect = () => {
    setAdminToken(tokenInput);
    onOpenChange(false);
    onConnected();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('shell.tokenDialog.title')}</DialogTitle>
          <DialogDescription>{authReason || t('shell.tokenDialog.defaultDesc')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5 py-1">
          <Label>{t('shell.tokenDialog.tokenLabel')}</Label>
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            onKeyDown={(e) => {
              if (
                isImeComposingEvent({
                  isComposing: e.nativeEvent.isComposing,
                  keyCode: e.keyCode,
                })
              ) {
                return;
              }
              if (e.key === 'Enter') {
                handleSaveAndConnect();
              }
            }}
            placeholder="zv_adm_..."
            className="font-mono"
          />
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {t('common.close')}
          </Button>
          <Button size="sm" onClick={handleSaveAndConnect}>
            {t('shell.tokenDialog.saveAndConnect')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
