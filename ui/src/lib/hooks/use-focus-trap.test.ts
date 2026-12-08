import { describe, expect, it } from 'vitest';
import { isExternalDialogNode, shouldPullFocusBack } from '@/lib/hooks/use-focus-trap';
import { inLayerAbove, type Layer, openLayer, ownsEscape, trapAbove } from '@/lib/layers';

interface MockElement {
  role?: string;
  inert?: boolean;
  focusGuard?: boolean;
  parentElement: MockElement | null;
  children: MockElement[];
  contains: (target: unknown) => boolean;
  closest: (selector: string) => MockElement | null;
}

/** Build a lightweight mock DOM node for testing focus-layer stack behavior */
function createMockElement(
  opts: { role?: string; inert?: boolean; focusGuard?: boolean; parent?: MockElement | null } = {},
): MockElement {
  const el: MockElement = {
    role: opts.role,
    inert: opts.inert,
    focusGuard: opts.focusGuard,
    parentElement: opts.parent ?? null,
    children: [],
    contains(target: unknown): boolean {
      if (target === el) return true;
      return el.children.some((child) => child.contains(target));
    },
    closest(selector: string): MockElement | null {
      const tokens = selector.split(',').map((s) => s.trim());
      let cur: MockElement | null = el;
      while (cur) {
        const matched = tokens.some((token) => {
          if (token === '[inert]') return Boolean(cur?.inert);
          if (token === '[role="dialog"]') return cur?.role === 'dialog';
          if (token === '[role="alertdialog"]') return cur?.role === 'alertdialog';
          if (token === '[data-radix-focus-guard]') return Boolean(cur?.focusGuard);
          return false;
        });
        if (matched) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
  };
  if (opts.parent) {
    opts.parent.children.push(el);
  }
  return el;
}

describe('focus trap and overlay layer stack interoperability', () => {
  it('yields focus and Escape to a Dialog registered above a Drawer', () => {
    const body = createMockElement();
    const drawerPanel = createMockElement({ role: 'dialog', parent: body });
    const drawerInput = createMockElement({ parent: drawerPanel });
    const dialogPanel = createMockElement({ role: 'dialog', parent: body });
    const dialogConfirmBtn = createMockElement({ parent: dialogPanel });
    const outsideNode = createMockElement({ parent: body });

    const drawerLayer: Layer = {
      contains: (target) => drawerPanel.contains(target),
      traps: true,
      escape: true,
    };
    const closeDrawer = openLayer(drawerLayer);

    try {
      const escEvent = { key: 'Escape', defaultPrevented: false } as KeyboardEvent;

      // With only Drawer open, outside focus is pulled back and Drawer owns Escape
      expect(
        shouldPullFocusBack(
          drawerPanel as unknown as HTMLElement,
          drawerLayer,
          outsideNode as unknown as Node,
        ),
      ).toBe(true);
      expect(
        shouldPullFocusBack(
          drawerPanel as unknown as HTMLElement,
          drawerLayer,
          drawerInput as unknown as Node,
        ),
      ).toBe(false);
      expect(ownsEscape(drawerLayer, escEvent)).toBe(true);

      // Opening ConfirmDialog above Drawer yields focus and Escape ownership to the dialog
      const dialogLayer: Layer = {
        contains: (target) => dialogPanel.contains(target),
        traps: true,
        escape: true,
      };
      const closeDialog = openLayer(dialogLayer);
      try {
        expect(trapAbove(drawerLayer)).toBe(true);
        expect(inLayerAbove(drawerLayer, dialogConfirmBtn as unknown as Node)).toBe(true);
        expect(
          shouldPullFocusBack(
            drawerPanel as unknown as HTMLElement,
            drawerLayer,
            dialogConfirmBtn as unknown as Node,
          ),
        ).toBe(false);
        expect(
          shouldPullFocusBack(
            drawerPanel as unknown as HTMLElement,
            drawerLayer,
            outsideNode as unknown as Node,
          ),
        ).toBe(false);
        expect(ownsEscape(dialogLayer, escEvent)).toBe(true);
        expect(ownsEscape(drawerLayer, escEvent)).toBe(false);
      } finally {
        closeDialog();
      }

      // Closing the upper Dialog restores focus and Escape ownership to Drawer
      expect(trapAbove(drawerLayer)).toBe(false);
      expect(ownsEscape(drawerLayer, escEvent)).toBe(true);
    } finally {
      closeDrawer();
    }
  });

  it('allows focus inside a non-trapping anchored Popover above a Drawer', () => {
    const body = createMockElement();
    const drawerPanel = createMockElement({ role: 'dialog', parent: body });
    const popoverPanel = createMockElement({ parent: body });
    const popoverSearchInput = createMockElement({ parent: popoverPanel });
    const outsideNode = createMockElement({ parent: body });

    const drawerLayer: Layer = {
      contains: (target) => drawerPanel.contains(target),
      traps: true,
      escape: true,
    };
    const closeDrawer = openLayer(drawerLayer);

    try {
      const popoverLayer: Layer = {
        contains: (target) => popoverPanel.contains(target),
        escape: true,
      };
      const closePopover = openLayer(popoverLayer);
      try {
        const escEvent = { key: 'Escape', defaultPrevented: false } as KeyboardEvent;

        expect(trapAbove(drawerLayer)).toBe(false);
        expect(inLayerAbove(drawerLayer, popoverSearchInput as unknown as Node)).toBe(true);
        expect(
          shouldPullFocusBack(
            drawerPanel as unknown as HTMLElement,
            drawerLayer,
            popoverSearchInput as unknown as Node,
          ),
        ).toBe(false);
        expect(ownsEscape(popoverLayer, escEvent)).toBe(true);
        expect(ownsEscape(drawerLayer, escEvent)).toBe(false);

        // Focus escaping to regular elements outside both Popover and Drawer is still pulled back by Drawer
        expect(
          shouldPullFocusBack(
            drawerPanel as unknown as HTMLElement,
            drawerLayer,
            outsideNode as unknown as Node,
          ),
        ).toBe(true);
      } finally {
        closePopover();
      }
    } finally {
      closeDrawer();
    }
  });

  it('detects external Radix dialog and focus guard nodes even before layer registration', () => {
    const body = createMockElement();
    const drawerPanel = createMockElement({ role: 'dialog', parent: body });
    const drawerBtn = createMockElement({ parent: drawerPanel });
    const portalDialog = createMockElement({ role: 'dialog', parent: body });
    const portalInput = createMockElement({ parent: portalDialog });
    const alertDialog = createMockElement({ role: 'alertdialog', parent: body });
    const focusGuard = createMockElement({ focusGuard: true, parent: body });
    const inertWrapper = createMockElement({ inert: true, parent: body });
    const inertPanel = createMockElement({ role: 'dialog', parent: inertWrapper });
    const outsideNode = createMockElement({ parent: body });

    expect(
      isExternalDialogNode(drawerPanel as unknown as HTMLElement, portalInput as unknown as Node),
    ).toBe(true);
    expect(
      isExternalDialogNode(drawerPanel as unknown as HTMLElement, alertDialog as unknown as Node),
    ).toBe(true);
    expect(
      isExternalDialogNode(drawerPanel as unknown as HTMLElement, focusGuard as unknown as Node),
    ).toBe(true);
    expect(
      isExternalDialogNode(drawerPanel as unknown as HTMLElement, drawerBtn as unknown as Node),
    ).toBe(false);
    expect(
      isExternalDialogNode(drawerPanel as unknown as HTMLElement, drawerPanel as unknown as Node),
    ).toBe(false);

    const drawerLayer: Layer = {
      contains: (target) => drawerPanel.contains(target),
      traps: true,
      escape: true,
    };
    const closeDrawer = openLayer(drawerLayer);
    try {
      expect(
        shouldPullFocusBack(
          drawerPanel as unknown as HTMLElement,
          drawerLayer,
          portalInput as unknown as Node,
        ),
      ).toBe(false);
      expect(
        shouldPullFocusBack(
          drawerPanel as unknown as HTMLElement,
          drawerLayer,
          focusGuard as unknown as Node,
        ),
      ).toBe(false);
      expect(
        shouldPullFocusBack(
          inertPanel as unknown as HTMLElement,
          drawerLayer,
          outsideNode as unknown as Node,
        ),
      ).toBe(false);
    } finally {
      closeDrawer();
    }
  });
});
