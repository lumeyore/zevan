import { describe, expect, it } from 'vitest';
import {
  isImeComposingEvent,
  isModalOrOverlayOpen,
  resolveGlobalShortcutAction,
  shouldToggleCommandPalette,
} from '@/lib/keyboard-guards';
import { openLayer } from '@/lib/layers';

describe('global keyboard shortcuts, IME and modal overlay guards (P1-15)', () => {
  it('blocks Ctrl+1~6, Ctrl+B, and Ctrl+K during IME composition', () => {
    const composingByFlag = { key: 'b', ctrlKey: true, isComposing: true };
    const composingByKeyCode = { key: '2', ctrlKey: true, keyCode: 229 };
    const composingPalette = { key: 'k', ctrlKey: true, isComposing: true };

    expect(isImeComposingEvent(composingByFlag)).toBe(true);
    expect(isImeComposingEvent(composingByKeyCode)).toBe(true);
    expect(
      resolveGlobalShortcutAction(composingByFlag, {
        paletteOpen: false,
        tokenDialogOpen: false,
        authenticated: true,
        modalOpen: false,
      }),
    ).toBeNull();
    expect(
      resolveGlobalShortcutAction(composingByKeyCode, {
        paletteOpen: false,
        tokenDialogOpen: false,
        authenticated: true,
        modalOpen: false,
      }),
    ).toBeNull();
    expect(
      shouldToggleCommandPalette(composingPalette, {
        shortcut: 'k',
        open: false,
        authenticated: true,
        modalOpen: false,
      }),
    ).toBe(false);
    expect(
      shouldToggleCommandPalette(
        { key: 'k', ctrlKey: true, keyCode: 229 },
        {
          shortcut: 'k',
          open: true,
          authenticated: true,
          modalOpen: false,
        },
      ),
    ).toBe(false);
  });

  it('blocks Ctrl+B, Ctrl+1~6, and Ctrl+K when ConfirmDialog or ToolOverrideDialog is open', () => {
    // 通过全局层栈模拟已打开 ConfirmDialog / ToolOverrideDialog
    const closeDialogLayer = openLayer({
      contains: () => false,
      traps: true,
      escape: true,
    });
    try {
      expect(isModalOrOverlayOpen(undefined)).toBe(true);

      expect(
        resolveGlobalShortcutAction(
          { key: 'b', ctrlKey: true },
          { paletteOpen: false, tokenDialogOpen: false, authenticated: true },
        ),
      ).toBeNull();

      for (const digit of ['1', '2', '3', '4', '5', '6']) {
        expect(
          resolveGlobalShortcutAction(
            { key: digit, ctrlKey: true },
            { paletteOpen: false, tokenDialogOpen: false, authenticated: true },
          ),
        ).toBeNull();
      }

      expect(
        shouldToggleCommandPalette(
          { key: 'k', ctrlKey: true },
          { shortcut: 'k', open: false, authenticated: true },
        ),
      ).toBe(false);
    } finally {
      closeDialogLayer();
    }

    // 通过模拟 DOM 节点验证未入栈的 Radix Dialog / AlertDialog 同样阻断
    const mockDocWithDialog = {
      querySelector: (selector: string) =>
        selector.includes('[role="dialog"]') ? ({} as Element) : null,
    };
    expect(isModalOrOverlayOpen(mockDocWithDialog)).toBe(true);
    expect(
      resolveGlobalShortcutAction(
        { key: 'b', ctrlKey: true },
        {
          paletteOpen: false,
          tokenDialogOpen: false,
          authenticated: true,
          modalOpen: isModalOrOverlayOpen(mockDocWithDialog),
        },
      ),
    ).toBeNull();
    expect(
      shouldToggleCommandPalette(
        { key: 'k', ctrlKey: true },
        {
          shortcut: 'k',
          open: false,
          authenticated: true,
          modalOpen: isModalOrOverlayOpen(mockDocWithDialog),
        },
      ),
    ).toBe(false);
  });

  it('blocks shortcuts when unauthenticated, token dialog is open, or extra modifiers are held', () => {
    expect(
      resolveGlobalShortcutAction(
        { key: 'b', ctrlKey: true },
        { paletteOpen: false, tokenDialogOpen: true, authenticated: true, modalOpen: false },
      ),
    ).toBeNull();
    expect(
      resolveGlobalShortcutAction(
        { key: '1', ctrlKey: true },
        { paletteOpen: false, tokenDialogOpen: false, authenticated: false, modalOpen: false },
      ),
    ).toBeNull();
    expect(
      shouldToggleCommandPalette(
        { key: 'k', ctrlKey: true },
        { shortcut: 'k', open: false, disabled: true, modalOpen: false },
      ),
    ).toBe(false);
    expect(
      shouldToggleCommandPalette(
        { key: 'k', ctrlKey: true },
        { shortcut: 'k', open: false, authenticated: false, modalOpen: false },
      ),
    ).toBe(false);

    // 额外按下 Alt 或 Shift 不触发命令面板
    expect(
      shouldToggleCommandPalette(
        { key: 'k', ctrlKey: true, shiftKey: true },
        { shortcut: 'k', open: false, authenticated: true, modalOpen: false },
      ),
    ).toBe(false);
    expect(
      shouldToggleCommandPalette(
        { key: 'k', ctrlKey: true, altKey: true },
        { shortcut: 'k', open: false, authenticated: true, modalOpen: false },
      ),
    ).toBe(false);
  });

  it('allows valid Ctrl+B, Ctrl+1~6, and Ctrl+K open/close when no modal blocks', () => {
    expect(
      resolveGlobalShortcutAction(
        { key: 'b', ctrlKey: true },
        { paletteOpen: false, tokenDialogOpen: false, authenticated: true, modalOpen: false },
      ),
    ).toEqual({ type: 'toggle-sidebar' });

    expect(
      resolveGlobalShortcutAction(
        { key: '3', metaKey: true },
        { paletteOpen: false, tokenDialogOpen: false, authenticated: true, modalOpen: false },
      ),
    ).toEqual({ type: 'navigate-tab', index: 2 });

    expect(
      shouldToggleCommandPalette(
        { key: 'k', ctrlKey: true },
        { shortcut: 'k', open: false, authenticated: true, modalOpen: false },
      ),
    ).toBe(true);

    // 命令面板自身已打开时允许再次按 Ctrl+K 关闭
    expect(
      shouldToggleCommandPalette(
        { key: 'k', ctrlKey: true },
        { shortcut: 'k', open: true, authenticated: true, modalOpen: true },
      ),
    ).toBe(true);
  });
});
