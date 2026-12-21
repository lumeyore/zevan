import {
  act,
  Children,
  type ComponentType,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ProjectScopePopover } from '@/components/project-scope-popover';
import { useSingleOpenStrip } from '@/components/skills';
import { UpstreamVisibilityPopover } from '@/components/upstream-visibility-editor';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { ThemeProvider } from '@/lib/theme';
import { makeProjectSummary, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { McpQuickActionStrip } from './McpQuickActionStrip';
import type { UpstreamSummaryV3 } from './mcp-v3-api';

const EXIT_TRANSITION_MS = 110;

vi.mock('motion/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('motion/react')>();

  /** Faithful 110ms exit-transition AnimatePresence test double for Node MiniDOM */
  function TimedAnimatePresence({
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

      if (newlyExiting.length > 0) {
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
          }, EXIT_TRANSITION_MS);
          timersRef.current.set(item.key, timer);
        }
      }
    });

    useEffect(() => {
      return () => {
        for (const timer of timersRef.current.values()) clearTimeout(timer);
        timersRef.current.clear();
      };
    }, []);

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
    AnimatePresence: TimedAnimatePresence,
    useReducedMotion: () => false,
  };
});

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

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

function makeService(name = 'openviking'): UpstreamSummaryV3 {
  return {
    ...makeUpstreamSummary({
      name,
      status: 'running',
      health: 'running',
      projectScope: { mode: 'all', projects: [] },
    }),
  };
}

function ControlledStripHarness({
  service,
  availableWidthPx,
  useSingleOpen = false,
  onSaveClients = vi.fn().mockResolvedValue(true),
  onToggleEnable = vi.fn(),
}: {
  service: UpstreamSummaryV3;
  availableWidthPx?: number;
  useSingleOpen?: boolean;
  onSaveClients?: (svc: UpstreamSummaryV3, nextAgents: { only: string[] }) => Promise<boolean>;
  onToggleEnable?: (svc: UpstreamSummaryV3) => void;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const single = useSingleOpenStrip();
  const open = useSingleOpen ? single.isStripOpen(service.name) : localOpen;
  const setOpen = useSingleOpen
    ? (next: boolean) => single.setStripOpen(service.name, next)
    : setLocalOpen;

  return (
    <div>
      <div data-outside-target="true">Outside</div>
      <div className="relative h-[26px] w-[360px]">
        <McpQuickActionStrip
          service={service}
          projects={[makeProjectSummary({ id: 'zevan', name: 'zevan', color: '#10b981' })]}
          open={open}
          availableWidthPx={availableWidthPx}
          onOpenChange={setOpen}
          onSleepOrWake={vi.fn()}
          onReconnect={vi.fn()}
          onSaveScope={vi.fn().mockResolvedValue(true)}
          onSaveClients={onSaveClients}
          onToggleEnable={onToggleEnable}
        />
      </div>
    </div>
  );
}

describe('McpQuickActionStrip popover lifecycle regressions', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  function mountUi() {
    vi.useFakeTimers();
    const dom = installMiniDom({
      rafMode: 'noop',
      matchMediaDefault: false,
      canvasContext: false,
    });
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

    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });

    const render = async (node: ReactNode) => {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <ThemeProvider>
              <Provider delay={0}>{node}</Provider>
            </ThemeProvider>
          </LocaleProvider>,
        );
        await Promise.resolve();
      });
    };

    const advance = async (ms: number) => {
      await act(async () => {
        vi.advanceTimersByTime(ms);
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    return { dom, host, render, dispatchWin, advance };
  }

  it('keeps scope popover visible after rapid clients -> scope switch past 110ms exit transition and collapses hover strip on Escape', async () => {
    const { dom, host, render, dispatchWin, advance } = mountUi();
    await render(<ControlledStripHarness service={makeService()} availableWidthPx={360} />);

    const stripRoot = byAttr(host, 'data-mcp-strip', 'openviking');
    const trigger = byAttr(host, 'data-mcp-strip-trigger', 'openviking');

    // Hover trigger to open strip without pinning
    await act(async () => {
      callReactHandler(stripRoot, 'onMouseEnter');
      callReactHandler(trigger, 'onMouseEnter');
      await Promise.resolve();
    });
    expect(stripRoot?.getAttribute('data-mcp-strip-open')).toBe('true');

    // Click Clients, then immediately switch to Scope
    const clientsBtn = byAttr(host, 'data-mcp-action', 'clients');
    const scopeBtn = byAttr(host, 'data-mcp-action', 'scope');
    await act(async () => {
      clientsBtn?.click();
      await Promise.resolve();
    });
    expect(byAttr(dom.doc.body, 'data-mcp-compact-popover', 'clients')).not.toBeNull();

    await act(async () => {
      scopeBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Advance well past 110ms exit transition; Scope popover must remain mounted and visible
    await advance(250);
    const scopePopover = byAttr(dom.doc.body, 'data-mcp-compact-popover', 'scope');
    expect(scopePopover).not.toBeNull();
    expect(scopePopover?.style.visibility).toBe('visible');
    expect(scopeBtn?.getAttribute('aria-expanded')).toBe('true');

    // Move pointer out of strip; strip stays open while Scope popover is active
    await act(async () => {
      callReactHandler(stripRoot, 'onMouseLeave');
      await Promise.resolve();
    });
    await advance(300);
    expect(stripRoot?.getAttribute('data-mcp-strip-open')).toBe('true');
    expect(byAttr(dom.doc.body, 'data-mcp-compact-popover', 'scope')).not.toBeNull();

    // Escape dismisses Scope popover (proving panelRef stayed valid) and collapses hover-opened strip
    await act(async () => {
      dispatchWin('keydown', { key: 'Escape' });
      await Promise.resolve();
    });
    expect(scopeBtn?.getAttribute('aria-expanded')).toBe('false');
    await advance(250);
    expect(byAttr(dom.doc.body, 'data-mcp-compact-popover')).toBeNull();
    expect(stripRoot?.getAttribute('data-mcp-strip-open')).toBe('false');
  });

  it('keeps clients popover visible on reverse scope -> clients switch and collapses hover strip on outside click', async () => {
    const { dom, host, render, dispatchWin, advance } = mountUi();
    await render(<ControlledStripHarness service={makeService()} availableWidthPx={360} />);

    const stripRoot = byAttr(host, 'data-mcp-strip', 'openviking');
    const trigger = byAttr(host, 'data-mcp-strip-trigger', 'openviking');
    await act(async () => {
      callReactHandler(stripRoot, 'onMouseEnter');
      callReactHandler(trigger, 'onMouseEnter');
      await Promise.resolve();
    });

    const scopeBtn = byAttr(host, 'data-mcp-action', 'scope');
    const clientsBtn = byAttr(host, 'data-mcp-action', 'clients');
    await act(async () => {
      scopeBtn?.click();
      await Promise.resolve();
    });
    await act(async () => {
      clientsBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    await advance(250);
    const clientsPopover = byAttr(dom.doc.body, 'data-mcp-compact-popover', 'clients');
    expect(clientsPopover).not.toBeNull();
    expect(clientsPopover?.style.visibility).toBe('visible');
    expect(clientsBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(scopeBtn?.getAttribute('aria-expanded')).toBe('false');

    // Leave strip and click outside -> dismisses popover and collapses hover-opened strip
    await act(async () => {
      callReactHandler(stripRoot, 'onMouseLeave');
      dispatchWin('pointerdown', { target: byAttr(host, 'data-outside-target', 'true') });
      await Promise.resolve();
    });
    expect(clientsBtn?.getAttribute('aria-expanded')).toBe('false');
    await advance(250);
    expect(byAttr(dom.doc.body, 'data-mcp-compact-popover')).toBeNull();
    expect(stripRoot?.getAttribute('data-mcp-strip-open')).toBe('false');
  });

  it('collapses hover-opened strip cleanly after overflow more-menu action or Escape without leaking hover state', async () => {
    const { dom, host, render, dispatchWin, advance } = mountUi();
    const onToggleEnable = vi.fn();
    await render(
      <ControlledStripHarness
        service={makeService('mcp-jobs')}
        availableWidthPx={195}
        onToggleEnable={onToggleEnable}
      />,
    );

    const stripRoot = byAttr(host, 'data-mcp-strip', 'mcp-jobs');
    const trigger = byAttr(host, 'data-mcp-strip-trigger', 'mcp-jobs');

    // Hover open -> open overflow menu -> leave strip -> click folded Disable -> strip collapses
    await act(async () => {
      callReactHandler(stripRoot, 'onMouseEnter');
      callReactHandler(trigger, 'onMouseEnter');
      await Promise.resolve();
    });
    const moreBtn = byAttr(host, 'data-mcp-strip-more', 'mcp-jobs');
    expect(moreBtn).not.toBeNull();
    await act(async () => {
      moreBtn?.click();
      await Promise.resolve();
    });
    await advance(30);
    const moreMenu = byAttr(dom.doc.body, 'data-mcp-strip-more-menu', 'mcp-jobs');
    expect(moreMenu).not.toBeNull();
    expect(moreMenu?.style.visibility).toBe('visible');

    // Leaving strip while moreMenu is open must keep menu & strip open
    await act(async () => {
      callReactHandler(stripRoot, 'onMouseLeave');
      await Promise.resolve();
    });
    await advance(300);
    expect(stripRoot?.getAttribute('data-mcp-strip-open')).toBe('true');

    // Clicking folded action closes menu and collapses hover-opened strip after grace period
    const disableItem = byAttr(moreMenu, 'data-mcp-action', 'toggle-enable');
    await act(async () => {
      disableItem?.click();
      await Promise.resolve();
    });
    expect(onToggleEnable).toHaveBeenCalledTimes(1);
    await advance(250);
    expect(stripRoot?.getAttribute('data-mcp-strip-open')).toBe('false');

    // Reopen via hover -> open overflow menu -> leave strip -> Escape -> strip collapses cleanly
    await act(async () => {
      callReactHandler(stripRoot, 'onMouseEnter');
      callReactHandler(trigger, 'onMouseEnter');
      await Promise.resolve();
    });
    await act(async () => {
      byAttr(host, 'data-mcp-strip-more', 'mcp-jobs')?.click();
      callReactHandler(stripRoot, 'onMouseLeave');
      await Promise.resolve();
    });
    await advance(30);
    expect(byAttr(dom.doc.body, 'data-mcp-strip-more-menu', 'mcp-jobs')).not.toBeNull();

    await act(async () => {
      dispatchWin('keydown', { key: 'Escape' });
      await Promise.resolve();
    });
    await advance(250);
    expect(byAttr(dom.doc.body, 'data-mcp-strip-more-menu', 'mcp-jobs')).toBeNull();
    expect(stripRoot?.getAttribute('data-mcp-strip-open')).toBe('false');
  });

  it('keeps click-pinned strip open after popover Escape until explicit collapse', async () => {
    const { dom, host, render, dispatchWin, advance } = mountUi();
    await render(
      <ControlledStripHarness
        service={makeService()}
        availableWidthPx={360}
        useSingleOpen={true}
      />,
    );

    const stripRoot = byAttr(host, 'data-mcp-strip', 'openviking');
    const trigger = byAttr(host, 'data-mcp-strip-trigger', 'openviking');

    // Explicitly click trigger to pin strip open
    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });
    expect(stripRoot?.getAttribute('data-mcp-strip-open')).toBe('true');

    const scopeBtn = byAttr(host, 'data-mcp-action', 'scope');
    await act(async () => {
      scopeBtn?.click();
      callReactHandler(stripRoot, 'onMouseLeave');
      await Promise.resolve();
    });
    await advance(50);
    expect(byAttr(dom.doc.body, 'data-mcp-compact-popover', 'scope')).not.toBeNull();

    // First Escape closes only the popover; click-pinned strip remains open
    await act(async () => {
      dispatchWin('keydown', { key: 'Escape' });
      await Promise.resolve();
    });
    await advance(350);
    expect(byAttr(dom.doc.body, 'data-mcp-compact-popover')).toBeNull();
    expect(stripRoot?.getAttribute('data-mcp-strip-open')).toBe('true');

    // Clicking trigger closes the pinned strip
    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });
    expect(stripRoot?.getAttribute('data-mcp-strip-open')).toBe('false');
  });

  it('guards rapid close -> reopen within 110ms on sibling ProjectScopePopover and UpstreamVisibilityPopover', async () => {
    const { dom, host, render, advance } = mountUi();
    await render(
      <div>
        <ProjectScopePopover
          upstreamKey="svc-a"
          projectScope={{ mode: 'all', projects: [] }}
          projects={[makeProjectSummary({ id: 'zevan', name: 'zevan', color: '#10b981' })]}
          onSave={vi.fn().mockResolvedValue(true)}
        />
        <UpstreamVisibilityPopover
          upstreamKey="svc-a"
          agents={{ only: [] }}
          isDark={false}
          onSave={vi.fn().mockResolvedValue(undefined)}
        />
      </div>,
    );

    const scopeTrigger = byAttr(host, 'data-mcp-detail-scope-trigger', 'true');
    const visTrigger = byAttr(host, 'data-mcp-detail-visibility-trigger', 'true');

    // Open -> close -> reopen within 40ms (< 110ms exit), then advance past 110ms
    await act(async () => {
      scopeTrigger?.click();
      visTrigger?.click();
      await Promise.resolve();
    });
    await advance(20);
    await act(async () => {
      scopeTrigger?.click();
      visTrigger?.click();
      await Promise.resolve();
    });
    await advance(40);
    await act(async () => {
      scopeTrigger?.click();
      visTrigger?.click();
      await Promise.resolve();
    });
    await advance(150);

    const scopeDialog = byAttr(dom.doc.body, 'data-mcp-compact-popover', 'scope');
    const visDialog = byAttr(dom.doc.body, 'data-mcp-compact-popover', 'clients');
    expect(scopeDialog?.style.visibility).toBe('visible');
    expect(visDialog?.style.visibility).toBe('visible');
  });

  it('renders Scope-style All/Selected Clients menu with 5-col pure icon grid, Apply submit, and instant All switch', async () => {
    const { dom, host, render } = mountUi();
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [
        {
          id: 't1',
          name: 'Claude Code',
          token: 'zv_1',
          suffix: '01',
          agent: null,
          clientKind: 'claude-code',
          color: 'indigo',
        },
        {
          id: 't2',
          name: 'Antigravity',
          token: 'zv_2',
          suffix: '02',
          agent: null,
          clientKind: 'antigravity',
          color: 'emerald',
        },
      ],
    });
    const onSaveClients = vi.fn().mockResolvedValue(true);
    const svc: UpstreamSummaryV3 = { ...makeService(), agents: { only: ['claude-code'] } };
    const openClientsPop = async () => {
      await act(async () => {
        byAttr(host, 'data-mcp-strip-trigger', 'openviking')?.click();
        await Promise.resolve();
      });
      await act(async () => {
        byAttr(host, 'data-mcp-action', 'clients')?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      return byAttr(dom.doc.body, 'data-mcp-compact-popover', 'clients');
    };

    await render(
      <ControlledStripHarness service={svc} availableWidthPx={360} onSaveClients={onSaveClients} />,
    );
    const pop = await openClientsPop();
    expect(pop?.className).toContain('w-[228px]');
    expect(byAttr(pop, 'role', 'radiogroup')).toBeNull();
    expect(byAttr(pop, 'data-mcp-clients-grid', 'true')?.className).toContain('grid-cols-5');

    const agTile = byAttr(pop, 'data-client-id', 'antigravity');
    expect(agTile?.getAttribute('aria-label')).toBe('Antigravity');
    expect(agTile?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      agTile?.click();
      await Promise.resolve();
    });
    expect(agTile?.getAttribute('aria-pressed')).toBe('true');
    expect(byAttr(agTile, 'data-mcp-client-active-dot', 'true')).not.toBeNull();
    await act(async () => {
      byAttr(pop, 'data-mcp-clients-apply', 'true')?.click();
      await Promise.resolve();
    });
    expect(onSaveClients).toHaveBeenCalledWith(svc, { only: ['claude-code', 'antigravity'] });

    const reopened = await openClientsPop();
    await act(async () => {
      byAttr(reopened, 'data-mcp-clients-option', 'all')?.click();
      await Promise.resolve();
    });
    expect(onSaveClients).toHaveBeenLastCalledWith(svc, { only: [] });
  });
});
