import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AnimatedToastStack,
  type ToastInput,
  useAnimatedToastStack,
} from '@/components/motion/animated-toast-stack';
import { CACHE_PROTECTION_TOAST_HINT, isFreezeSessionToolsEnabled } from '@/lib/cache-protection';
import { formatRecheckOfflineFeedback } from '@/lib/format';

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
    const nextDesc = description
      ? `${description} · ${CACHE_PROTECTION_TOAST_HINT}`
      : CACHE_PROTECTION_TOAST_HINT;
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

export async function copyWithToast(text: string, label = '已复制到剪贴板'): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    appToast.success(label);
    return true;
  } catch {
    appToast.error('复制失败，请手动复制文本');
    return false;
  }
}

/** 读取剪贴板纯文本并在失败或为空时弹出统一提示 */
export async function readClipboardText(
  fallbackHint = '请直接粘贴至输入框',
): Promise<string | null> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
    appToast.error(`当前环境不支持读取剪贴板，${fallbackHint}`);
    return null;
  }
  try {
    const raw = await navigator.clipboard.readText();
    if (!raw.trim()) {
      appToast.error('剪贴板为空');
      return null;
    }
    return raw;
  } catch {
    appToast.error(`无法读取剪贴板，${fallbackHint}`);
    return null;
  }
}

/** 推送离线重检结果通知 */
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

/** 管理短时复制成功反馈态 */
export function useCopyFeedback(resetMs = 1600) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const reset = useCallback(() => {
    clearTimeout(timerRef.current);
    setCopied(false);
  }, []);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  const copy = useCallback(
    async (text: string, label = '已复制到剪贴板'): Promise<boolean> => {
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
      labels={{
        dismiss: '关闭通知',
        region: '通知消息',
        more: '还有 {count} 条',
      }}
      classNames={{
        surface:
          'rounded-[10px] bg-popover text-popover-foreground ring-1 ring-border-strong/70 shadow-[0_8px_24px_-10px_rgba(15,23,42,0.16)] dark:shadow-[0_10px_28px_-10px_rgba(0,0,0,0.45)]',
        title: 'text-[0.78125rem] font-medium',
        description: 'text-[0.71875rem] text-muted-foreground',
      }}
    />
  );
}
