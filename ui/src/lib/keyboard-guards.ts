import type { PluralFn, TranslateFn } from '@/lib/i18n';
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

/** Check whether a keyboard event is part of an IME composition */
export function isImeComposingEvent(
  e: Pick<KeyboardEventLike, 'isComposing' | 'keyCode'>,
): boolean {
  return Boolean(e.isComposing || e.keyCode === 229);
}

/** Check whether a keyboard event target is inside an editable input area */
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

/** Check whether an open modal dialog or overlay blocks global shortcuts */
export function isModalOrOverlayOpen(
  doc: Pick<Document, 'querySelector'> | undefined = typeof document !== 'undefined'
    ? document
    : undefined,
): boolean {
  if (hasOpenLayer()) return true;
  if (!doc || typeof doc.querySelector !== 'function') return false;
  return Boolean(doc.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
}

/** Resolve global shortcut action, blocking during IME composition or open modals */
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

/** Determine whether the command palette shortcut is allowed to toggle */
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

export type DirtyNavSource = 'settings' | 'skills';

/** Determines whether leaving the current view requires a dirty-state confirmation dialog. */
export function resolveDirtyNavSource(params: {
  currentTab: string;
  nextTab: string;
  hasSkillsSubTarget: boolean;
  resetSkills?: boolean;
  settingsDirtyCount: number;
  skillsDirty: boolean;
}): DirtyNavSource | null {
  if (
    params.currentTab === 'settings' &&
    params.nextTab !== 'settings' &&
    params.settingsDirtyCount > 0
  ) {
    return 'settings';
  }
  if (
    params.currentTab === 'skills' &&
    params.skillsDirty &&
    (params.nextTab !== 'skills' || params.hasSkillsSubTarget || params.resetSkills)
  ) {
    return 'skills';
  }
  return null;
}

/** Builds localized ConfirmDialog copy for unsaved Settings or SkillDetailView navigation guards. */
export function resolveDirtyNavDialog(params: {
  source: DirtyNavSource;
  settingsDirtyCount: number;
  t: TranslateFn;
  plural: PluralFn;
}) {
  if (params.source === 'skills') {
    return {
      title: params.t('skills.detail.unsavedLeaveTitle'),
      description: params.t('skills.detail.unsavedLeaveDesc'),
      confirmText: params.t('skills.files.discardConfirm'),
      cancelText: params.t('skills.files.discardCancel'),
      destructive: true,
    };
  }
  return {
    title: params.plural(params.settingsDirtyCount, {
      one: params.t('shell.dirtyNav.titleOne'),
      other: params.t('shell.dirtyNav.title', { count: params.settingsDirtyCount }),
    }),
    description: params.t('shell.dirtyNav.description'),
    confirmText: params.t('shell.dirtyNav.confirm'),
    cancelText: params.t('shell.dirtyNav.cancel'),
    destructive: false,
  };
}

export const IS_MAC_PLATFORM =
  typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || '');
export const MOD_KEY_LABEL = IS_MAC_PLATFORM ? '⌘' : 'Ctrl+';
export const QUICK_JUMP_KEY = IS_MAC_PLATFORM ? '⌘K' : 'Ctrl K';
