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
type DismissListener = (id: string) => void;
const listeners = new Set<ToastListener>();
const dismissListeners = new Set<DismissListener>();

function emitToast(input: ToastInput) {
  listeners.forEach((fn) => {
    fn(input);
  });
}

export const appToast = {
  show(input: ToastInput) {
    emitToast(input);
  },
  dismiss(id: string) {
    dismissListeners.forEach((fn) => {
      fn(id);
    });
  },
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
  warning(title: string, description?: string) {
    emitToast({ title, description, status: 'warning', duration: 2800 });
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
    const dismissHandler: DismissListener = (id) => {
      stack.dismissToast(id);
    };
    listeners.add(handler);
    dismissListeners.add(dismissHandler);
    return () => {
      listeners.delete(handler);
      dismissListeners.delete(dismissHandler);
    };
  }, [stack.showToast, stack.dismissToast]);

  return (
    <AnimatedToastStack
      toasts={stack.toasts}
      onDismiss={stack.dismissToast}
      onPause={stack.pause}
      onResume={stack.resume}
      position="bottom-center"
      fixed
      className="mb-[var(--zv-batch-card-offset,0px)] flex-col-reverse items-center gap-2"
    />
  );
}
