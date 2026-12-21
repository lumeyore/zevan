import { FolderOpen, Trash } from '@phosphor-icons/react';
import {
  act,
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeRowActionsMenuLayout,
  type SkillRowActionItem,
  SkillRowActionsMenu,
} from '@/components/skills';
import { LocaleProvider } from '@/lib/i18n';
import { installMiniDom } from '@/test-utils/mini-dom';

let mockExitDelayMs = 0;

vi.mock('motion/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('motion/react')>();

  /** Deterministic AnimatePresence test double for Node MiniDOM */
  function TestAnimatePresence({
    children,
    onExitComplete,
  }: {
    children?: ReactNode;
    onExitComplete?: () => void;
  }) {
    const currentByKey = new Map<string, ReactElement>();
    Children.forEach(children, (child) => {
      if (isValidElement(child) && child.key != null) {
        currentByKey.set(String(child.key), child);
      }
    });

    const prevMapRef = useRef<Map<string, ReactElement>>(new Map());
    const [exiting, setExiting] = useState<Array<{ key: string; el: ReactElement }>>([]);
    const onExitCompleteRef = useRef(onExitComplete);
    onExitCompleteRef.current = onExitComplete;
    const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

    useEffect(() => {
      const prevMap = prevMapRef.current;
      const newlyExiting: Array<{ key: string; el: ReactElement }> = [];
      for (const [key, el] of prevMap.entries()) {
        if (!currentByKey.has(key)) {
          newlyExiting.push({ key, el });
        }
      }
      prevMapRef.current = currentByKey;

      if (newlyExiting.length === 0) return;
      if (mockExitDelayMs <= 0) {
        onExitCompleteRef.current?.();
        return;
      }

      setExiting((prev) => [
        ...prev.filter((item) => !newlyExiting.some((n) => n.key === item.key)),
        ...newlyExiting,
      ]);
      for (const item of newlyExiting) {
        const prevTimer = timersRef.current.get(item.key);
        if (prevTimer) clearTimeout(prevTimer);
        const timer = setTimeout(() => {
          timersRef.current.delete(item.key);
          setExiting((prev) => prev.filter((x) => x.key !== item.key));
          onExitCompleteRef.current?.();
        }, mockExitDelayMs);
        timersRef.current.set(item.key, timer);
      }
    });

    useEffect(
      () => () => {
        for (const timer of timersRef.current.values()) clearTimeout(timer);
        timersRef.current.clear();
      },
      [],
    );

    return (
      <>
        {children}
        {exiting.map((item) =>
          currentByKey.has(item.key) ? null : <span key={`exiting-${item.key}`}>{item.el}</span>,
        )}
      </>
    );
  }

  return {
    ...actual,
    AnimatePresence: TestAnimatePresence,
  };
});

describe('computeRowActionsMenuLayout', () => {
  it('aligns end/start within viewport bounds and flips upward near bottom edge', () => {
    const downEnd = computeRowActionsMenuLayout(
      { left: 680, right: 708, top: 80, bottom: 108, width: 28, height: 28 },
      { width: 1000, height: 700 },
      'end',
      { width: 180, height: 120 },
    );
    expect(downEnd.placement).toBe('bottom-end');
    expect(downEnd.transformOrigin).toBe('top right');
    expect(downEnd.left).toBe(528);
    expect(downEnd.top).toBe(113);

    const upStart = computeRowActionsMenuLayout(
      { left: 40, right: 68, top: 640, bottom: 668, width: 28, height: 28 },
      { width: 1000, height: 700 },
      'start',
      { width: 180, height: 120 },
    );
    expect(upStart.placement).toBe('top-start');
    expect(upStart.transformOrigin).toBe('bottom left');
    expect(upStart.left).toBe(40);
    expect(upStart.top).toBe(515);
  });
});

describe('SkillRowActionsMenu component behavior', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    mockExitDelayMs = 0;
    vi.useRealTimers();
    teardown?.();
    teardown = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stops row click propagation, renders ordered items with divider/danger/disabled, and dismisses cleanly', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const winHandlers = new Map<string, Set<EventListener>>();
    const origAdd = dom.win.addEventListener as (type: string, fn: EventListener) => void;
    const origRemove = dom.win.removeEventListener as (type: string, fn: EventListener) => void;
    dom.win.addEventListener = (type: string, fn: EventListener) => {
      origAdd(type, fn);
      let set = winHandlers.get(type);
      if (!set) {
        set = new Set();
        winHandlers.set(type, set);
      }
      set.add(fn);
    };
    dom.win.removeEventListener = (type: string, fn: EventListener) => {
      origRemove(type, fn);
      winHandlers.get(type)?.delete(fn);
    };
    const dispatchWin = (type: string, ev: Record<string, unknown>) => {
      for (const fn of Array.from(winHandlers.get(type) ?? [])) {
        fn({ preventDefault: () => {}, ...ev } as unknown as Event);
      }
    };

    const onRowClick = vi.fn();
    const onOpenDir = vi.fn();
    const onDisabled = vi.fn();
    const onRemove = vi.fn();

    const items: SkillRowActionItem[] = [
      {
        id: 'open-dir',
        label: 'Open Directory',
        icon: <FolderOpen className="size-3.5" />,
        onClick: onOpenDir,
      },
      {
        id: 'disabled-item',
        label: 'Disabled Action',
        onClick: onDisabled,
        disabled: true,
      },
      {
        id: 'remove',
        label: 'Remove',
        icon: <Trash className="size-3.5" />,
        onClick: onRemove,
        danger: true,
        dividerBefore: true,
      },
    ];

    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    teardown = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <div onClick={onRowClick}>
            <SkillRowActionsMenu items={items} />
          </div>
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const trigger = host.findFirst(
      (el) => el.getAttribute('data-skill-row-actions-trigger') === 'true',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.className).toContain('rounded-[7px]');
    expect(trigger?.getAttribute('aria-label')).toBe('More actions');

    // Open menu via trigger click without bubbling to parent row
    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });
    expect(onRowClick).not.toHaveBeenCalled();

    const menu = dom.doc.body.findFirst(
      (el) => el.getAttribute('data-skill-row-actions-menu') === 'true',
    );
    expect(menu).not.toBeNull();
    expect(menu?.className).toContain('rounded-[10px]');
    expect(menu?.findFirst((el) => el.getAttribute('role') === 'separator')).not.toBeNull();

    const menuItems = menu?.findAll((el) => el.getAttribute('role') === 'menuitem') ?? [];
    expect(menuItems).toHaveLength(3);
    expect(menuItems[1]?.disabled).toBe(true);
    expect(menuItems[2]?.getAttribute('data-danger')).toBe('true');

    // Disabled item does not fire callback or bubble to parent row
    await act(async () => {
      menuItems[1]?.click();
      await Promise.resolve();
    });
    expect(onDisabled).not.toHaveBeenCalled();
    expect(onRowClick).not.toHaveBeenCalled();

    // Enabled item executes callback, closes menu, and stops bubbling
    await act(async () => {
      menuItems[0]?.click();
      await Promise.resolve();
    });
    expect(onOpenDir).toHaveBeenCalledTimes(1);
    expect(onRowClick).not.toHaveBeenCalled();
    expect(
      dom.doc.body.findFirst((el) => el.getAttribute('data-skill-row-actions-menu') === 'true'),
    ).toBeNull();

    // Re-open menu and verify Escape dismisses via useDismiss/layers
    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });
    expect(
      dom.doc.body.findFirst((el) => el.getAttribute('data-skill-row-actions-menu') === 'true'),
    ).not.toBeNull();
    await act(async () => {
      dispatchWin('keydown', { key: 'Escape' });
      await Promise.resolve();
    });
    expect(
      dom.doc.body.findFirst((el) => el.getAttribute('data-skill-row-actions-menu') === 'true'),
    ).toBeNull();

    // Re-open menu and verify outside pointerdown dismisses via useDismiss
    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });
    const outsideEl = dom.doc.createElement('div');
    dom.doc.body.appendChild(outsideEl);
    await act(async () => {
      dispatchWin('pointerdown', { target: outsideEl });
      await Promise.resolve();
    });
    expect(
      dom.doc.body.findFirst((el) => el.getAttribute('data-skill-row-actions-menu') === 'true'),
    ).toBeNull();
  });

  it('plays exit transition on close and preserves live layout across rapid close -> reopen', async () => {
    vi.useFakeTimers();
    mockExitDelayMs = 110;
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    teardown = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };

    const items: SkillRowActionItem[] = [
      { id: 'open-dir', label: 'Open Directory', onClick: vi.fn() },
    ];

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <SkillRowActionsMenu items={items} />
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const trigger = host.findFirst(
      (el) => el.getAttribute('data-skill-row-actions-trigger') === 'true',
    );
    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });

    const openedMenu = dom.doc.body.findFirst(
      (el) => el.getAttribute('data-skill-row-actions-menu') === 'true',
    );
    expect(openedMenu?.style.visibility).toBe('visible');

    // Close menu -> remains mounted during 110ms exit animation
    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });
    expect(
      dom.doc.body.findFirst((el) => el.getAttribute('data-skill-row-actions-menu') === 'true'),
    ).not.toBeNull();

    // Rapid reopen at 40ms (< 110ms): stale onExitComplete must not clear live layout
    await act(async () => {
      vi.advanceTimersByTime(40);
      trigger?.click();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(150);
      await Promise.resolve();
    });
    const reopenedMenu = dom.doc.body.findFirst(
      (el) => el.getAttribute('data-skill-row-actions-menu') === 'true',
    );
    expect(reopenedMenu).not.toBeNull();
    expect(reopenedMenu?.style.visibility).toBe('visible');

    // Final close completes cleanly after 110ms exit window
    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(150);
      await Promise.resolve();
    });
    expect(
      dom.doc.body.findFirst((el) => el.getAttribute('data-skill-row-actions-menu') === 'true'),
    ).toBeNull();
  });
});
