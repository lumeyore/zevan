import { hasOpenLayer } from '@/lib/layers';

export interface KeyboardEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  target?: EventTarget | null;
}

export interface GlobalShortcutContext {
  paletteOpen: boolean;
  tokenDialogOpen: boolean;
  authenticated: boolean;
  modalOpen?: boolean;
}

export type GlobalShortcutAction =
  | { type: 'toggle-sidebar' }
  | { type: 'navigate-tab'; index: number };

/** 判断按键事件是否处于 IME 组合输入态 */
export function isImeComposingEvent(
  e: Pick<KeyboardEventLike, 'isComposing' | 'keyCode'>,
): boolean {
  return Boolean(e.isComposing || e.keyCode === 229);
}

/** 判断按键事件目标是否处于可编辑输入区域 */
export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null | undefined;
  if (!el) return false;
  return (
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    Boolean(el.isContentEditable)
  );
}

/** 判断页面是否存在模态弹窗或浮层阻断全局快捷键 */
export function isModalOrOverlayOpen(
  doc: Pick<Document, 'querySelector'> | undefined = typeof document !== 'undefined'
    ? document
    : undefined,
): boolean {
  if (hasOpenLayer()) return true;
  if (!doc) return false;
  return Boolean(doc.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
}

/** 解析全局快捷键动作并在 IME 或模态弹窗开启时阻断 */
export function resolveGlobalShortcutAction(
  e: KeyboardEventLike,
  ctx: GlobalShortcutContext,
): GlobalShortcutAction | null {
  if (isImeComposingEvent(e)) return null;
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return null;
  if (isEditableTarget(e.target)) return null;

  const modalOpen = ctx.modalOpen ?? isModalOrOverlayOpen();
  if (!ctx.authenticated || ctx.paletteOpen || ctx.tokenDialogOpen || modalOpen) {
    return null;
  }

  const lowerKey = e.key.toLowerCase();
  if (lowerKey === 'b') {
    return { type: 'toggle-sidebar' };
  }
  if (lowerKey >= '1' && lowerKey <= '6') {
    return { type: 'navigate-tab', index: Number(lowerKey) - 1 };
  }
  return null;
}

/** 判断命令面板快捷键是否允许触发切换 */
export function shouldToggleCommandPalette(
  e: KeyboardEventLike,
  options: {
    shortcut: string;
    open: boolean;
    disabled?: boolean;
    authenticated?: boolean;
    modalOpen?: boolean;
  },
): boolean {
  if (isImeComposingEvent(e)) return false;
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return false;
  if (e.key.toLowerCase() !== options.shortcut.toLowerCase()) return false;
  if (options.open) return true;
  if (options.disabled || options.authenticated === false) return false;
  const modalOpen = options.modalOpen ?? isModalOrOverlayOpen();
  return !modalOpen;
}
