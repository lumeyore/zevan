import { act, type ReactNode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import {
  CollapsibleAgentIconStrip,
  type SkillAgentStripTarget,
  useSingleOpenStrip,
} from '@/components/skills';
import { LocaleProvider } from '@/lib/i18n';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('motion/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('motion/react')>();
  return { ...actual, AnimatePresence: ({ children }: { children?: ReactNode }) => children };
});

const CLIENT_PRESETS: ReadonlyArray<[string, string]> =
  'claude-code:Claude Code|cursor:Cursor|codex:Codex|opencode:OpenCode|windsurf:Windsurf|vscode:VS Code|zed:Zed|goose:Goose|trae:Trae|roo-code:Roo Code|cline:Cline'
    .split('|')
    .map((pair) => pair.split(':') as [string, string]);

function makeTargets(
  overrides: Partial<Record<string, SkillAgentStripTarget['status']>> = {},
): SkillAgentStripTarget[] {
  return CLIENT_PRESETS.map(([id, name]) => ({
    id,
    name,
    clientKind: id,
    status: overrides[id] ?? 'not_installed',
    delivery: overrides[id] === 'via_shared' ? 'shared_dir' : overrides[id] ? 'symlink' : null,
  }));
}

function byAttr(root: MiniElement | null, attr: string, value?: string): MiniElement | null {
  return (
    root?.findFirst((el) =>
      value === undefined ? el.hasAttribute(attr) : el.getAttribute(attr) === value,
    ) ?? null
  );
}

function callReactHandler(el: MiniElement | null, propName: string): void {
  expect(el).not.toBeNull();
  const key = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  expect(key).toBeDefined();
  const props = (el as unknown as Record<string, Record<string, (() => void) | undefined>>)[
    key as string
  ];
  props[propName]?.();
}

function expectClasses(el: MiniElement | null, present: string[], absent: string[] = []): void {
  for (const cls of present) expect(el?.className).toContain(cls);
  for (const cls of absent) expect(el?.className).not.toContain(cls);
}

function drawerOpenState(slot: MiniElement | null): string | null {
  return byAttr(slot, 'data-strip-drawer-root')?.getAttribute('data-strip-drawer-open') ?? null;
}

function renderOpenItemStrip(targets: SkillAgentStripTarget[], availableWidthPx: number) {
  return (
    <CollapsibleAgentIconStrip
      open={true}
      onOpenChange={vi.fn()}
      variant="item"
      expandLabel="Expand"
      collapseLabel="Collapse"
      stripProps={{
        targets,
        availableWidthPx,
        sharedState: 'on',
        projectTargets: [{ id: 'zevan', name: 'zevan', color: '#10b981', status: 'installed' }],
        onToggleAll: vi.fn(),
        onToggleShared: vi.fn(),
        onToggleClient: vi.fn(),
        onToggleProject: vi.fn(),
      }}
    />
  );
}

function HoverLifecycleHarness({ onOpenInstallTargets }: { onOpenInstallTargets?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <CollapsibleAgentIconStrip
      open={open}
      onOpenChange={setOpen}
      variant="item"
      expandLabel="Expand"
      collapseLabel="Collapse"
      stripProps={{
        targets: makeTargets({ cursor: 'installed' }),
        availableWidthPx: 220,
        sharedState: 'off',
        projectTargets: [{ id: 'zevan', name: 'zevan', color: '#10b981', status: 'installed' }],
        onToggleClient: vi.fn(),
        onToggleProject: vi.fn(),
        onOpenInstallTargets,
      }}
    />
  );
}

function ToggleHarness({ onParentClick }: { onParentClick: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-parent-card="true" onClick={onParentClick}>
      <CollapsibleAgentIconStrip
        open={open}
        onOpenChange={setOpen}
        variant="item"
        expandLabel="Expand client toggles"
        collapseLabel="Collapse client toggles"
        stripProps={{
          targets: makeTargets({ cursor: 'installed' }),
          sharedState: 'off',
          onToggleClient: vi.fn(),
          onToggleShared: vi.fn(),
          onToggleAll: vi.fn(),
        }}
      />
    </div>
  );
}

function MultiStripHarness({ targets }: { targets: SkillAgentStripTarget[] }) {
  const { isStripOpen, setStripOpen } = useSingleOpenStrip();
  const slots: ReadonlyArray<{
    slot: string;
    key: string;
    variant: 'group' | 'item';
    extra: Partial<Parameters<typeof CollapsibleAgentIconStrip>[0]['stripProps']>;
  }> = [
    { slot: 'group-1', key: 'group:1', variant: 'group', extra: { groupMode: true } },
    { slot: 'item-1', key: 'item:1', variant: 'item', extra: { availableWidthPx: 220 } },
    { slot: 'item-2', key: 'item:2', variant: 'item', extra: {} },
  ];
  return (
    <div>
      <div data-blank-space="true">Blank Space</div>
      <div data-mock-dialog="true">
        <button type="button" data-dialog-btn="true">
          Dialog Action
        </button>
      </div>
      {slots.map(({ slot, key, variant, extra }) => (
        <div key={slot} data-slot={slot}>
          <CollapsibleAgentIconStrip
            open={isStripOpen(key)}
            onOpenChange={(next) => setStripOpen(key, next)}
            variant={variant}
            expandLabel="Expand"
            collapseLabel="Collapse"
            stripProps={{ targets, sharedState: 'off', onToggleClient: vi.fn(), ...extra }}
          />
        </div>
      ))}
    </div>
  );
}

describe('CollapsibleAgentIconStrip', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    vi.useRealTimers();
    teardown?.();
    teardown = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mountUi(matchMediaDefault = true) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault, canvasContext: false });
    const winHandlers = new Map<string, Set<EventListener>>();
    const origAdd = dom.win.addEventListener as (type: string, fn: EventListener) => void;
    const origRemove = dom.win.removeEventListener as (type: string, fn: EventListener) => void;
    dom.win.addEventListener = (type: string, fn: EventListener) => {
      origAdd(type, fn);
      const set = winHandlers.get(type) ?? new Set<EventListener>();
      set.add(fn);
      winHandlers.set(type, set);
    };
    dom.win.removeEventListener = (type: string, fn: EventListener) => {
      origRemove(type, fn);
      winHandlers.get(type)?.delete(fn);
    };
    const dispatchWin = (type: string, ev: Record<string, unknown>) => {
      for (const fn of Array.from(winHandlers.get(type) ?? [])) {
        fn({ preventDefault: () => {}, defaultPrevented: false, ...ev } as unknown as Event);
      }
    };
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
    const render = async (node: React.ReactNode, locale: 'en' | 'zh-CN' = 'en') => {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale={locale} initialPreference={locale} persist={false}>
            <TooltipProvider delay={0}>{node}</TooltipProvider>
          </LocaleProvider>,
        );
        await Promise.resolve();
      });
    };
    return { dom, host, render, dispatchWin };
  }

  it('renders unboxed active-only summary when collapsed for item variant and clean empty space for group variant', async () => {
    const { host, render } = mountUi(true);
    const targets = makeTargets({
      'claude-code': 'installed',
      cursor: 'installed',
      codex: 'via_shared',
      opencode: 'via_shared',
    });

    const expandLabel = enBundle.messages['skills.strip.expandClients'];
    const collapseLabel = enBundle.messages['skills.strip.collapseClients'];
    const noopHandlers = { onToggleClient: vi.fn(), onToggleShared: vi.fn(), onToggleAll: vi.fn() };
    await render(
      <>
        <div data-test-block="active-item">
          <CollapsibleAgentIconStrip
            open={false}
            onOpenChange={vi.fn()}
            variant="item"
            expandLabel={expandLabel}
            collapseLabel={collapseLabel}
            stripProps={{ targets, sharedState: 'on', ...noopHandlers }}
          />
        </div>
        <div data-test-block="inactive-item">
          <CollapsibleAgentIconStrip
            open={false}
            onOpenChange={vi.fn()}
            variant="item"
            expandLabel={expandLabel}
            collapseLabel={collapseLabel}
            stripProps={{ targets: makeTargets(), sharedState: 'off', ...noopHandlers }}
          />
        </div>
        <div data-test-block="group-header">
          <CollapsibleAgentIconStrip
            open={false}
            onOpenChange={vi.fn()}
            variant="group"
            expandLabel={expandLabel}
            collapseLabel={collapseLabel}
            stripProps={{
              targets,
              groupMode: true,
              sharedState: 'partial',
              sharedCountText: '1/2',
              ...noopHandlers,
            }}
          />
        </div>
      </>,
    );

    const activeBlock = byAttr(host, 'data-test-block', 'active-item');
    expect(byAttr(activeBlock, 'data-agent-icon-strip', 'true')).toBeNull();
    expect(byAttr(activeBlock, 'data-strip-all', 'true')).toBeNull();
    expect(byAttr(activeBlock, 'data-strip-summary-shared', 'true')).not.toBeNull();
    expect(byAttr(activeBlock, 'data-strip-summary-client', 'claude-code')).not.toBeNull();
    expect(byAttr(activeBlock, 'data-strip-summary-client', 'cursor')).not.toBeNull();
    expect(byAttr(activeBlock, 'data-strip-summary-client', 'codex')).not.toBeNull();
    expect(byAttr(activeBlock, 'data-strip-summary-client', 'windsurf')).toBeNull();
    expect(byAttr(activeBlock, 'data-strip-summary-overflow', '1')?.textContent).toBe('+1');
    expect(activeBlock?.textContent).not.toContain('via universal');
    const activeToggle = byAttr(activeBlock, 'data-strip-drawer-toggle', 'true');
    expect(activeToggle?.getAttribute('aria-expanded')).toBe('false');
    expectClasses(activeToggle, ['zv-ghost-icon-btn', 'h-6', 'w-6']);

    const inactiveBlock = byAttr(host, 'data-test-block', 'inactive-item');
    const emptyEl = byAttr(inactiveBlock, 'data-strip-summary-empty', 'true');
    expect(emptyEl?.textContent).toBe('Not enabled');
    expectClasses(emptyEl, ['leading-[1.4]', 'py-0.5'], ['leading-none']);

    const groupBlock = byAttr(host, 'data-test-block', 'group-header');
    expect(byAttr(groupBlock, 'data-strip-collapsed-preview', 'true')).not.toBeNull();
    expect(byAttr(groupBlock, 'data-strip-summary-shared', 'true')).not.toBeNull();
    expect(byAttr(groupBlock, 'data-strip-summary-client', 'claude-code')).not.toBeNull();
    expect(byAttr(groupBlock, 'data-strip-summary-empty', 'true')).toBeNull();
    expect(byAttr(groupBlock, 'data-agent-icon-strip', 'true')).toBeNull();
    expect(
      byAttr(groupBlock, 'data-strip-drawer-toggle', 'true')?.getAttribute('aria-expanded'),
    ).toBe('false');
  });

  it('caps collapsed icons at 4 bare mini-icons with compact +N overflow pill', async () => {
    const { host, render } = mountUi(true);
    const targets = makeTargets(
      Object.fromEntries(CLIENT_PRESETS.slice(0, 8).map(([id]) => [id, 'installed' as const])),
    );

    await render(
      <CollapsibleAgentIconStrip
        open={false}
        onOpenChange={vi.fn()}
        variant="item"
        expandLabel="Expand"
        collapseLabel="Collapse"
        stripProps={{ targets, sharedState: 'off', onToggleClient: vi.fn() }}
      />,
    );

    expect(host.findAll((el) => el.hasAttribute('data-strip-summary-client'))).toHaveLength(4);
    expect(byAttr(host, 'data-strip-summary-direct-overflow', '4')?.textContent).toBe('+4');
  });

  it('expands on toggle click without bubbling to parent, rotates caret, and mounts AgentIconStrip', async () => {
    const { host, render } = mountUi(false);
    const parentClick = vi.fn();

    await render(<ToggleHarness onParentClick={parentClick} />);
    const toggle = byAttr(host, 'data-strip-drawer-toggle', 'true');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(byAttr(host, 'data-agent-icon-strip', 'true')).toBeNull();

    await act(async () => {
      toggle?.click();
      await Promise.resolve();
    });

    expect(parentClick).not.toHaveBeenCalled();
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(byAttr(host, 'data-agent-icon-strip', 'true')).not.toBeNull();
    expect(toggle?.findFirst((el) => el.tagName.toLowerCase() === 'svg')?.className).toContain(
      'rotate-180',
    );
  });

  it('enforces single-open exclusivity, Escape dismiss, outside click dismiss, and ignores popover/dialog clicks', async () => {
    const { dom, host, render, dispatchWin } = mountUi(true);
    const targets = makeTargets({ cursor: 'installed' });

    await render(<MultiStripHarness targets={targets} />);

    const groupSlot = byAttr(host, 'data-slot', 'group-1');
    const item1Slot = byAttr(host, 'data-slot', 'item-1');
    const item2Slot = byAttr(host, 'data-slot', 'item-2');

    // Open item-1
    await act(async () => byAttr(item1Slot, 'data-strip-drawer-toggle', 'true')?.click());
    expect(drawerOpenState(item1Slot)).toBe('true');

    // Open +N overflow popover inside item-1 and click inside it -> item-1 stays open
    const moreBtn = byAttr(item1Slot, 'data-strip-more-count');
    expect(moreBtn).not.toBeNull();
    await act(async () => moreBtn?.click());
    const overflowPopover = byAttr(dom.doc.body, 'data-strip-overflow-popover', 'true');
    expect(overflowPopover).not.toBeNull();

    const overflowRow = byAttr(overflowPopover, 'data-overflow-client-id');
    await act(async () => {
      dispatchWin('pointerdown', { target: overflowRow });
      await Promise.resolve();
    });
    expect(drawerOpenState(item1Slot)).toBe('true');

    // First Escape closes only the +N overflow popover while keeping item-1 drawer open
    await act(async () => {
      dispatchWin('keydown', { key: 'Escape' });
      await Promise.resolve();
    });
    expect(byAttr(dom.doc.body, 'data-strip-overflow-popover', 'true')).toBeNull();
    expect(drawerOpenState(item1Slot)).toBe('true');

    // Clicking inside a mock dialog does not dismiss open drawer
    const dialogBtn = byAttr(host, 'data-dialog-btn', 'true');
    await act(async () => {
      dispatchWin('pointerdown', { target: dialogBtn });
      await Promise.resolve();
    });
    expect(drawerOpenState(item1Slot)).toBe('true');

    // Clicking item-2 toggle switches open strip to item-2 and closes item-1
    await act(async () => byAttr(item2Slot, 'data-strip-drawer-toggle', 'true')?.click());
    expect(drawerOpenState(item1Slot)).toBe('false');
    expect(drawerOpenState(item2Slot)).toBe('true');

    // Switching to group-1 closes item-2
    await act(async () => byAttr(groupSlot, 'data-strip-drawer-toggle', 'true')?.click());
    expect(drawerOpenState(item2Slot)).toBe('false');
    expect(drawerOpenState(groupSlot)).toBe('true');

    // Clicking blank space outside dismisses group-1
    const blank = byAttr(host, 'data-blank-space', 'true');
    await act(async () => {
      dispatchWin('pointerdown', { target: blank });
      await Promise.resolve();
    });
    expect(drawerOpenState(groupSlot)).toBe('false');

    // Escape dismisses open item-2
    await act(async () => byAttr(item2Slot, 'data-strip-drawer-toggle', 'true')?.click());
    expect(drawerOpenState(item2Slot)).toBe('true');
    await act(async () => {
      dispatchWin('keydown', { key: 'Escape' });
      await Promise.resolve();
    });
    expect(drawerOpenState(item2Slot)).toBe('false');
  });

  it('fits compact icons + +N + Projects inside 3-col floating overlay without clipping All', async () => {
    const { host, render } = mountUi(true);
    const targets = makeTargets({ 'claude-code': 'installed', cursor: 'installed' });
    await render(renderOpenItemStrip(targets, 264));

    const toggle = byAttr(host, 'data-strip-drawer-toggle', 'true');
    expectClasses(toggle, ['relative', 'z-[2]', 'zv-ghost-icon-btn', 'h-6', 'w-6'], ['z-30']);

    // Collapsed summary immediately fades out with pointer-events-none duration-75 when open
    expectClasses(byAttr(host, 'data-strip-collapsed-preview', 'true'), [
      'opacity-0',
      'pointer-events-none',
      'duration-75',
    ]);

    expectClasses(
      byAttr(host, 'data-strip-floating-track', 'true'),
      ['absolute', 'inset-y-0', 'right-[28px]', 'z-[1]'],
      ['z-20'],
    );
    const drawer = byAttr(host, 'data-strip-floating-drawer', 'true');
    expect(drawer).not.toBeNull();
    expectClasses(
      drawer,
      ['h-full', 'zv-strip-surface', 'pointer-events-auto', 'after:-right-1.5', 'after:w-1.5'],
      ['bg-card', 'shadow-md', 'border-border-strong'],
    );
    expect(drawer?.getAttribute('data-strip-surface-match')).toBe('true');
    expect(byAttr(host, 'data-strip-all', 'true')).not.toBeNull();
    expect(byAttr(host, 'data-strip-projects-trigger', 'true')).not.toBeNull();

    const strip = byAttr(host, 'data-agent-icon-strip', 'true');
    const visible = Number(strip?.getAttribute('data-visible-count'));
    const overflow = Number(strip?.getAttribute('data-overflow-count'));
    expect(visible).toBeGreaterThanOrEqual(2);
    expect(visible).toBeLessThanOrEqual(4);
    expect(visible + overflow).toBe(targets.length);
  });

  it('clamps compact visible icons at narrow 3-col width so zh-CN All button never clips left', async () => {
    const { host, render } = mountUi(true);
    const targets = makeTargets({ 'claude-code': 'installed', cursor: 'installed' });
    await render(renderOpenItemStrip(targets, 230), 'zh-CN');
    const narrowStrip = byAttr(host, 'data-agent-icon-strip', 'true');
    const narrowVisible = Number(narrowStrip?.getAttribute('data-visible-count'));
    const narrowOverflow = Number(narrowStrip?.getAttribute('data-overflow-count'));
    expect(byAttr(host, 'data-strip-all', 'true')?.textContent).toBe('全部');
    expect(narrowVisible).toBe(1);
    expect(narrowVisible + narrowOverflow).toBe(targets.length);
  });

  it('renders Option 2B pure-icon client tiles inside the +N universal hover tooltip', async () => {
    const { dom, host, render } = mountUi(true);
    vi.stubGlobal('requestAnimationFrame', window.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', window.cancelAnimationFrame);
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );

    const targets = makeTargets({
      codex: 'via_shared',
      cursor: 'via_shared',
      opencode: 'via_shared',
      windsurf: 'via_shared',
      vscode: 'via_shared',
    });

    await render(
      <CollapsibleAgentIconStrip
        open={false}
        onOpenChange={vi.fn()}
        variant="item"
        expandLabel="Expand"
        collapseLabel="Collapse"
        stripProps={{ targets, sharedState: 'on', onToggleClient: vi.fn() }}
      />,
      'zh-CN',
    );

    // 4 bare icons total (UniversalDirIcon + 3 via_shared clients) + compact +2 pill (no universal text badge)
    expect(host.textContent).not.toContain('通用生效');
    expect(host.findAll((el) => el.hasAttribute('data-strip-summary-client'))).toHaveLength(3);
    const badge = byAttr(host, 'data-strip-summary-overflow', '2');
    expect(badge?.textContent).toBe('+2');

    // Hover +N trigger to open Option 2B pure-icon tooltip popover
    await act(async () => {
      badge?.dispatchEvent({
        type: 'pointerenter',
        pointerType: 'mouse',
        pointerId: 1,
        buttons: 0,
      } as unknown as Parameters<NonNullable<typeof badge>['dispatchEvent']>[0]);
      await Promise.resolve();
    });

    const popover = byAttr(dom.doc.body, 'data-via-universal-popover', 'true');
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain('通用目录生效 · 5 个客户端');
    // Pure icon tiles expose client names via native title without rendering middle-dot text lists
    expect(popover?.textContent).not.toContain('Codex · Cursor');

    for (const [id, title] of [
      ['codex', 'Codex'],
      ['cursor', 'Cursor'],
      ['opencode', 'OpenCode'],
      ['windsurf', 'Windsurf'],
    ] as const) {
      const tile = byAttr(popover, 'data-via-universal-tile', id);
      expect(tile?.getAttribute('title')).toBe(title);
      if (id === 'codex') expect(tile?.className).toContain('size-[26px]');
    }
  });

  it('keeps pinned +N and Projects popovers alive on mouse leave and collapses hover strip cleanly on Escape or Install Targets', async () => {
    vi.useFakeTimers();
    const { dom, host, render, dispatchWin } = mountUi(true);
    const onOpenInstallTargets = vi.fn();
    await render(<HoverLifecycleHarness onOpenInstallTargets={onOpenInstallTargets} />);

    const rootEl = byAttr(host, 'data-strip-drawer-root', 'true');
    const toggle = byAttr(host, 'data-strip-drawer-toggle', 'true');
    const run = async (fn: () => void) => {
      await act(async () => {
        fn();
        await Promise.resolve();
      });
    };
    const hoverOpen = () =>
      run(() => {
        callReactHandler(rootEl, 'onMouseEnter');
        callReactHandler(toggle, 'onMouseEnter');
      });

    // 1. Pinned +N and Projects popovers survive pointer leave, then Escape unblocks hover-close
    for (const [triggerAttr, popoverAttr] of [
      ['data-strip-more-count', 'data-strip-overflow-popover'],
      ['data-strip-projects-trigger', 'data-strip-project-popover'],
    ] as const) {
      await hoverOpen();
      expect(drawerOpenState(host)).toBe('true');
      await run(() => byAttr(host, triggerAttr)?.click());
      const pop = byAttr(dom.doc.body, popoverAttr, 'true');
      expect(pop).not.toBeNull();
      await run(() => {
        callReactHandler(rootEl, 'onMouseLeave');
        callReactHandler(pop, 'onMouseLeave');
      });
      await run(() => vi.advanceTimersByTime(400));
      expect(drawerOpenState(host)).toBe('true');
      expect(byAttr(dom.doc.body, popoverAttr, 'true')).not.toBeNull();
      await run(() => dispatchWin('keydown', { key: 'Escape' }));
      expect(byAttr(dom.doc.body, popoverAttr, 'true')).toBeNull();
      await run(() => vi.advanceTimersByTime(250));
      expect(drawerOpenState(host)).toBe('false');
    }

    // 2. Clicking Install Targets while hovering +N popover clears hover lock and collapses strip
    await hoverOpen();
    await run(() => {
      callReactHandler(byAttr(host, 'data-strip-more-count'), 'onMouseEnter');
      callReactHandler(rootEl, 'onMouseLeave');
    });
    const hoveredPop = byAttr(dom.doc.body, 'data-strip-overflow-popover', 'true');
    await run(() => {
      callReactHandler(hoveredPop, 'onMouseEnter');
      byAttr(hoveredPop, 'data-strip-install-targets', 'true')?.click();
    });
    expect(onOpenInstallTargets).toHaveBeenCalledTimes(1);
    await run(() => vi.advanceTimersByTime(250));
    expect(drawerOpenState(host)).toBe('false');
  });
});
