import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AnimatedToastStack,
  type ToastInput,
  useAnimatedToastStack,
} from '@/components/motion/animated-toast-stack';
import { getCacheProtectionToastHint, isFreezeSessionToolsEnabled } from '@/lib/cache-protection';
import { formatRecheckOfflineFeedback } from '@/lib/format';
import { translate } from '@/lib/locale-store';

type ToastListener = (input: ToastInput) => void;
const listeners = new Set<ToastListener>();

function emitToast(input: ToastInput) {
  listeners.forEach((fn) => {
    fn(input);
  });
}

export const appToast = {
  success(title: string, description?: string) {
    emitToast({ title, description, status: 'success', duration: 1800 });
  },
  toolMutationSuccess(title: string, description?: string) {
    if (!isFreezeSessionToolsEnabled()) {
      emitToast({ title, description, status: 'success', duration: 1800 });
      return;
    }
    const hint = getCacheProtectionToastHint();
    const nextDesc = description ? `${description} · ${hint}` : hint;
    emitToast({ title, description: nextDesc, status: 'success', duration: 3000 });
  },
  error(title: string, description?: string) {
    emitToast({ title, description, status: 'error', duration: 3200 });
  },
  info(title: string, description?: string) {
    emitToast({ title, description, status: 'info', duration: 1800 });
  },
  neutral(title: string, description?: string) {
    emitToast({ title, description, status: 'neutral', duration: 1800 });
  },
};

export async function copyWithToast(text: string, label?: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    appToast.success(label ?? translate('common.copiedToClipboard'));
    return true;
  } catch {
    appToast.error(translate('common.copyFailed'));
    return false;
  }
}

/** Reads plain text from clipboard and shows localized toast feedback on error or empty text. */
export async function readClipboardText(fallbackHint?: string): Promise<string | null> {
  const hint = fallbackHint ?? translate('common.clipboardPasteHint');
  if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
    appToast.error(translate('common.clipboardUnsupported', { hint }));
    return null;
  }
  try {
    const raw = await navigator.clipboard.readText();
    if (!raw.trim()) {
      appToast.error(translate('common.clipboardEmpty'));
      return null;
    }
    return raw;
  } catch {
    appToast.error(translate('common.clipboardReadFailed', { hint }));
    return null;
  }
}

/** Push toast notification for offline remote recheck results */
export function notifyRecheckOfflineResult(result: {
  checked: number;
  recovered: number;
  stillFailed: number;
}): void {
  const fb = formatRecheckOfflineFeedback(result);
  if (fb.tone === 'success') {
    appToast.success(fb.title, fb.description);
  } else {
    appToast.neutral(fb.title, fb.description);
  }
}

/** Manage transient copy-success feedback state */
export function useCopyFeedback(resetMs = 1600) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const reset = useCallback(() => {
    clearTimeout(timerRef.current);
    setCopied(false);
  }, []);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  const copy = useCallback(
    async (text: string, label?: string): Promise<boolean> => {
      if (!text) return false;
      const ok = await copyWithToast(text, label);
      if (!ok) return false;
      setCopied(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), resetMs);
      return true;
    },
    [resetMs],
  );

  return { copied, copy, reset };
}

export function ToastHost() {
  const stack = useAnimatedToastStack({ defaultDuration: 1800, limit: 6 });

  useEffect(() => {
    const handler: ToastListener = (input) => {
      stack.showToast(input);
    };
    listeners.add(handler);
    return () => {
      listeners.delete(handler);
    };
  }, [stack.showToast]);

  return (
    <AnimatedToastStack
      toasts={stack.toasts}
      onDismiss={stack.dismissToast}
      onPause={stack.pause}
      onResume={stack.resume}
      position="top-center"
      fixed
      className="top-2"
      classNames={{
        surface:
          'rounded-[10px] bg-popover text-popover-foreground ring-1 ring-border-strong/70 shadow-[0_8px_24px_-10px_rgba(15,23,42,0.16)] dark:shadow-[0_10px_28px_-10px_rgba(0,0,0,0.45)]',
        title: 'text-[0.78125rem] font-medium',
        description: 'text-[0.71875rem] text-muted-foreground',
      }}
    />
  );
}
