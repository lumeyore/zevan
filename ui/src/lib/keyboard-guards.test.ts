import { describe, expect, it } from 'vitest';
import {
  isImeComposingEvent,
  isModalOrOverlayOpen,
  resolveDirtyNavDialog,
  resolveDirtyNavSource,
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
    // Simulate open ConfirmDialog / ToolOverrideDialog via global layer stack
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

    // Verify unstacked Radix Dialog / AlertDialog also blocks via mock DOM node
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

    // Extra Alt or Shift modifiers do not trigger command palette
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
      resolveGlobalShortcutAction(
        { key: '6', ctrlKey: true },
        { paletteOpen: false, tokenDialogOpen: false, authenticated: true, modalOpen: false },
      ),
    ).toEqual({ type: 'navigate-tab', index: 5 });

    expect(
      resolveGlobalShortcutAction(
        { key: '7', ctrlKey: true },
        { paletteOpen: false, tokenDialogOpen: false, authenticated: true, modalOpen: false },
      ),
    ).toBeNull();

    expect(
      shouldToggleCommandPalette(
        { key: 'k', ctrlKey: true },
        { shortcut: 'k', open: false, authenticated: true, modalOpen: false },
      ),
    ).toBe(true);

    // Pressing Ctrl+K again closes the command palette when already open
    expect(
      shouldToggleCommandPalette(
        { key: 'k', ctrlKey: true },
        { shortcut: 'k', open: true, authenticated: true, modalOpen: true },
      ),
    ).toBe(true);
  });

  it('guards dirty SkillDetailView and Settings leaves and builds localized dialog copy', () => {
    expect(
      resolveDirtyNavSource({
        currentTab: 'skills',
        nextTab: 'overview',
        hasSkillsSubTarget: false,
        settingsDirtyCount: 0,
        skillsDirty: true,
      }),
    ).toBe('skills');
    expect(
      resolveDirtyNavSource({
        currentTab: 'skills',
        nextTab: 'skills',
        hasSkillsSubTarget: true,
        settingsDirtyCount: 0,
        skillsDirty: true,
      }),
    ).toBe('skills');
    expect(
      resolveDirtyNavSource({
        currentTab: 'skills',
        nextTab: 'skills',
        hasSkillsSubTarget: false,
        resetSkills: true,
        settingsDirtyCount: 0,
        skillsDirty: true,
      }),
    ).toBe('skills');
    expect(
      resolveDirtyNavSource({
        currentTab: 'settings',
        nextTab: 'skills',
        hasSkillsSubTarget: false,
        settingsDirtyCount: 2,
        skillsDirty: false,
      }),
    ).toBe('settings');

    const t = (key: string, params?: Record<string, string | number>) =>
      `${key}:${JSON.stringify(params ?? {})}`;
    const plural = (n: number, forms: { one?: string; other: string }) =>
      n === 1 ? (forms.one ?? forms.other) : forms.other;
    expect(
      resolveDirtyNavDialog({ source: 'skills', settingsDirtyCount: 0, t, plural }).confirmText,
    ).toBe('skills.files.discardConfirm:{}');
    expect(
      resolveDirtyNavDialog({ source: 'settings', settingsDirtyCount: 2, t, plural }).title,
    ).toBe('shell.dirtyNav.title:{"count":2}');
  });
});
