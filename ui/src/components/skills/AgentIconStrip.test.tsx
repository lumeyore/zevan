import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import {
  AgentIconStrip,
  computeAgentStripIdealWidthPx,
  computeAgentStripPopoverLayout,
  computeAgentStripVisibleCount,
  type SkillAgentStripTarget,
} from '@/components/skills';
import { LocaleProvider } from '@/lib/i18n';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('motion/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('motion/react')>()),
  AnimatePresence: ({ children }: { children?: ReactNode }) => children ?? null,
}));

const enStr = (key: string, params?: Record<string, string>) => {
  let text = (enBundle.messages as Record<string, string>)[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) text = text.replace(`{${k}}`, v);
  }
  return text;
};

function makeTargets(count: number): SkillAgentStripTarget[] {
  const presets = [
    { id: 'claude-code', name: 'Claude Code', clientKind: 'claude-code' },
    { id: 'cursor', name: 'Cursor', clientKind: 'cursor' },
    { id: 'codex', name: 'Codex', clientKind: 'codex' },
    { id: 'opencode', name: 'OpenCode', clientKind: 'opencode' },
    { id: 'windsurf', name: 'Windsurf', clientKind: 'windsurf' },
    { id: 'vscode', name: 'VS Code', clientKind: 'vscode' },
    { id: 'zed', name: 'Zed', clientKind: 'zed' },
    { id: 'goose', name: 'Goose', clientKind: 'goose' },
    { id: 'trae', name: 'Trae', clientKind: 'trae' },
    { id: 'roo-code', name: 'Roo Code', clientKind: 'roo-code' },
    { id: 'cline', name: 'Cline', clientKind: 'cline' },
    { id: 'custom-ide', name: 'Nebula Studio', clientKind: 'custom' },
  ];
  const statuses: SkillAgentStripTarget['status'][] = [
    'installed',
    'via_shared',
    'stale',
    'broken',
    'not_installed',
  ];
  return Array.from({ length: count }, (_, idx) => {
    const base = presets[idx] ?? {
      id: `agent-${idx + 1}`,
      name: `Agent ${idx + 1}`,
      clientKind: 'custom',
    };
    return {
      ...base,
      status: statuses[idx % statuses.length],
      delivery: idx % statuses.length === 1 ? 'shared_dir' : 'symlink',
      targetPath: `~/.agents/${base.id}/my-skill`,
    };
  });
}

describe('computeAgentStripVisibleCount capacity rules', () => {
  it('handles zero, small target lists, narrow clamping (min 4), and wide cap (max 10)', () => {
    expect(computeAgentStripVisibleCount({ containerWidthPx: 400, totalTargets: 0 })).toBe(0);
    expect(computeAgentStripVisibleCount({ containerWidthPx: 400, totalTargets: 3 })).toBe(3);

    // Narrow container enforces minimum 4 visible icons when >= 4 targets exist
    expect(computeAgentStripVisibleCount({ containerWidthPx: 140, totalTargets: 12 })).toBe(4);

    // Medium container fits an intermediate count while reserving space for All + +N
    const midCount = computeAgentStripVisibleCount({
      containerWidthPx: 260,
      totalTargets: 12,
      allButtonWidthPx: 44,
      overflowBadgeWidthPx: 34,
    });
    expect(midCount).toBeGreaterThanOrEqual(4);
    expect(midCount).toBeLessThan(10);

    // Very wide container never shows more than 10 icons when overflowing
    expect(computeAgentStripVisibleCount({ containerWidthPx: 1200, totalTargets: 14 })).toBe(10);

    // Exact 10 targets fit with zero overflow on wide container
    expect(computeAgentStripVisibleCount({ containerWidthPx: 900, totalTargets: 10 })).toBe(10);
  });

  it('positions floating overflow popover right-aligned and flips upward near bottom viewport edge', () => {
    const topLayout = computeAgentStripPopoverLayout(
      { left: 720, right: 752, top: 80, bottom: 104, width: 32, height: 24 },
      { width: 1000, height: 700 },
    );
    expect(topLayout.transformOrigin).toBe('top right');
    expect(topLayout.left + topLayout.width).toBe(752);

    const bottomLayout = computeAgentStripPopoverLayout(
      { left: 720, right: 752, top: 640, bottom: 664, width: 32, height: 24 },
      { width: 1000, height: 700 },
    );
    expect(bottomLayout.transformOrigin).toBe('bottom right');
  });
});

describe('AgentIconStrip component behavior', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('adapts visible icon count via ResizeObserver on a single non-wrapping row and opens +N hover popover', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });

    let observedCallback: ResizeObserverCallback | null = null;
    class TestResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observedCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (globalThis as Record<string, unknown>).ResizeObserver = TestResizeObserver;

    const targets = makeTargets(12);
    const onRowClick = vi.fn();
    const onToggleClient = vi.fn();
    const onToggleAll = vi.fn();
    const onOpenInstallTargets = vi.fn();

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
          <TooltipProvider>
            <div onClick={onRowClick}>
              <AgentIconStrip
                targets={targets}
                onToggleClient={onToggleClient}
                onToggleAll={onToggleAll}
                onOpenInstallTargets={onOpenInstallTargets}
              />
            </div>
          </TooltipProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const stripEl = host.findFirst((el) => el.getAttribute('data-agent-icon-strip') === 'true');
    expect(stripEl).not.toBeNull();
    expect(stripEl?.className).toContain('flex-nowrap');
    // MiniDOM default rect width is 760, so max 10 icons + +2 overflow
    expect(stripEl?.getAttribute('data-visible-count')).toBe('10');
    expect(stripEl?.getAttribute('data-overflow-count')).toBe('2');

    // Simulate container resize shrinking to 230px -> fewer icons fit and +N grows
    await act(async () => {
      observedCallback?.(
        [{ contentRect: { width: 230 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      await Promise.resolve();
    });

    const visibleAfterResize = Number(stripEl?.getAttribute('data-visible-count'));
    const overflowAfterResize = Number(stripEl?.getAttribute('data-overflow-count'));
    expect(visibleAfterResize).toBeGreaterThanOrEqual(4);
    expect(visibleAfterResize).toBeLessThan(10);
    expect(visibleAfterResize + overflowAfterResize).toBe(12);

    // Expanding container back to 760px fully restores all 10 visible icons (no shrink lock)
    await act(async () => {
      observedCallback?.(
        [{ contentRect: { width: 760 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      await Promise.resolve();
    });
    expect(stripEl?.getAttribute('data-visible-count')).toBe('10');
    expect(stripEl?.getAttribute('data-overflow-count')).toBe('2');

    // Shrink again to 230px to verify visible/overflow interactions and popover rows
    await act(async () => {
      observedCallback?.(
        [{ contentRect: { width: 230 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      await Promise.resolve();
    });
    expect(Number(stripEl?.getAttribute('data-visible-count'))).toBe(visibleAfterResize);

    // Click individual visible client and All toggle without triggering parent row click
    const firstClientBtn = host.findFirst(
      (el) => el.getAttribute('data-strip-client-id') === 'claude-code',
    );
    const allBtn = host.findFirst((el) => el.getAttribute('data-strip-all') === 'true');
    await act(async () => {
      firstClientBtn?.click();
      allBtn?.click();
    });
    expect(onToggleClient).toHaveBeenCalledTimes(1);
    expect(onToggleClient.mock.calls[0]?.[0]?.id).toBe('claude-code');
    expect(onToggleAll).toHaveBeenCalledWith(false);
    expect(onRowClick).not.toHaveBeenCalled();

    // Hover +N badge opens interactive popover listing only overflow clients
    const moreBtn = host.findFirst((el) => el.hasAttribute('data-strip-more-count'));
    expect(moreBtn).not.toBeNull();

    await act(async () => {
      const propsKey = Object.keys(moreBtn ?? {}).find((k) => k.startsWith('__reactProps$'));
      const moreProps = propsKey
        ? (moreBtn as unknown as Record<string, { onMouseEnter?: () => void }>)[propsKey]
        : undefined;
      moreProps?.onMouseEnter?.();
      await Promise.resolve();
    });

    const dialog = dom.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog');
    expect(dialog).not.toBeNull();
    const overflowRows = dialog?.findAll((el) => el.hasAttribute('data-overflow-client-id')) ?? [];
    expect(overflowRows).toHaveLength(overflowAfterResize);
    // Custom target renders monogram fallback cleanly when overflow includes index 11
    expect(dialog?.textContent).toContain('Nebula Studio');

    // Click overflow client toggle directly inside popover
    const customRow = dialog?.findFirst(
      (el) => el.getAttribute('data-overflow-client-id') === 'custom-ide',
    );
    await act(async () => {
      customRow?.click();
    });
    expect(onToggleClient).toHaveBeenCalledTimes(2);
    expect(onToggleClient.mock.calls[1]?.[0]?.id).toBe('custom-ide');

    // Jump to Install Targets closes popover and invokes handler
    const jumpBtn = dialog?.findFirst(
      (el) => el.getAttribute('data-strip-install-targets') === 'true',
    );
    await act(async () => {
      jumpBtn?.click();
      await Promise.resolve();
    });
    expect(onOpenInstallTargets).toHaveBeenCalledTimes(1);
    expect(dom.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog')).toBeNull();
  });

  it('pins +N popover when clicked after hover-open and toggles closed on next click', async () => {
    vi.useFakeTimers();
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

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider>
            <AgentIconStrip
              targets={makeTargets(12)}
              availableWidthPx={230}
              onToggleClient={vi.fn()}
            />
          </TooltipProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const moreBtn = host.findFirst((el) => el.hasAttribute('data-strip-more-count'));
    expect(moreBtn).not.toBeNull();
    const getMoreProps = () => {
      const propsKey = Object.keys(moreBtn ?? {}).find((k) => k.startsWith('__reactProps$'));
      return propsKey
        ? (
            moreBtn as unknown as Record<
              string,
              { onMouseEnter?: () => void; onMouseLeave?: () => void }
            >
          )[propsKey]
        : undefined;
    };

    // Hover opens popover without pinning
    await act(async () => {
      getMoreProps()?.onMouseEnter?.();
      await Promise.resolve();
    });
    expect(dom.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog')).not.toBeNull();

    // Clicking +N while hover-open pins it instead of dismissing
    await act(async () => {
      moreBtn?.click();
      await Promise.resolve();
    });
    expect(dom.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog')).not.toBeNull();

    // Moving pointer away does not close the pinned popover
    await act(async () => {
      getMoreProps()?.onMouseLeave?.();
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });
    expect(dom.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog')).not.toBeNull();

    // Clicking +N again when pinned closes the popover
    await act(async () => {
      moreBtn?.click();
      await Promise.resolve();
    });
    expect(dom.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog')).toBeNull();
  });

  it('computes allActive over actionable targets and uses universal-dir copy for via_shared clients sharing ~/.agents/skills', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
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

    const onToggleAll = vi.fn();
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider>
            <AgentIconStrip
              targets={[
                {
                  id: 'claude-code',
                  name: 'Claude Code',
                  status: 'installed',
                  delivery: 'symlink',
                  detected: true,
                  isCustom: false,
                  hasPathOverride: false,
                },
                {
                  id: 'zed',
                  name: 'Zed',
                  status: 'via_shared',
                  delivery: 'shared_dir',
                  detected: true,
                  isCustom: false,
                  hasPathOverride: false,
                  sharesUniversalDir: true,
                },
                {
                  id: 'undetected-ide',
                  name: 'Undetected IDE',
                  status: 'not_installed',
                  delivery: null,
                  detected: false,
                  isCustom: false,
                  hasPathOverride: false,
                },
              ]}
              onToggleAll={onToggleAll}
              onToggleClient={vi.fn()}
            />
          </TooltipProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const allBtn = host.findFirst((el) => el.getAttribute('data-strip-all') === 'true');
    expect(allBtn?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      allBtn?.click();
      await Promise.resolve();
    });
    expect(onToggleAll).toHaveBeenCalledWith(true);

    const zedBtn = host.findFirst((el) => el.getAttribute('data-strip-client-id') === 'zed');
    expect(zedBtn?.getAttribute('aria-label')).toBe(enStr('skills.strip.viaUniversalTip'));
  });

  it('shows instant delay={0} tooltips for universal, copy, not_installed, and All controls plus hover brightening', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    vi.stubGlobal('requestAnimationFrame', dom.win.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.win.cancelAnimationFrame);
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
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
      vi.unstubAllGlobals();
    };

    const targets: SkillAgentStripTarget[] = [
      { id: 'claude-code', name: 'Claude Code', status: 'installed', delivery: 'copy' },
      {
        id: 'codex',
        name: 'Codex',
        status: 'via_shared',
        delivery: 'shared_dir',
        sharesUniversalDir: true,
      },
      { id: 'cursor', name: 'Cursor', status: 'not_installed', delivery: null, detected: true },
    ];
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={180}>
            <AgentIconStrip targets={targets} onToggleAll={vi.fn()} onToggleClient={vi.fn()} />
          </TooltipProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const hoverAndReadTip = async (el: MiniElement | null) => {
      expect(el).not.toBeNull();
      const ev = (type: string) =>
        ({
          type,
          bubbles: false,
          pointerType: 'mouse',
          pointerId: 1,
          buttons: 0,
        }) as unknown as Event;
      await act(async () => {
        el?.dispatchEvent(ev('pointerenter'));
        await Promise.resolve();
      });
      const tips = dom.doc.body.findAll((node) => node.getAttribute('role') === 'tooltip');
      const text = tips[tips.length - 1]?.textContent ?? '';
      await act(async () => {
        el?.dispatchEvent(ev('pointerleave'));
        await Promise.resolve();
      });
      return text;
    };

    const codexBtn = host.findFirst((el) => el.getAttribute('data-strip-client-id') === 'codex');
    const claudeBtn = host.findFirst(
      (el) => el.getAttribute('data-strip-client-id') === 'claude-code',
    );
    const cursorBtn = host.findFirst((el) => el.getAttribute('data-strip-client-id') === 'cursor');
    const allBtn = host.findFirst((el) => el.getAttribute('data-strip-all') === 'true');

    expect(codexBtn?.className).toContain('border-dashed');
    expect(codexBtn?.className).toContain('emerald-500');
    expect(cursorBtn?.className).toContain('group/strip-btn');
    expect(cursorBtn?.className).toContain('cursor-pointer');
    expect(cursorBtn?.findFirst((el) => el.tagName === 'SPAN')?.className).toContain(
      'group-hover/strip-btn:grayscale-0',
    );

    expect(await hoverAndReadTip(codexBtn)).toBe(enStr('skills.strip.viaUniversalTip'));
    expect(await hoverAndReadTip(claudeBtn)).toBe(
      enStr('skills.strip.copyInstalledTip', { name: 'Claude Code' }),
    );
    expect(await hoverAndReadTip(cursorBtn)).toBe(
      enStr('skills.strip.installClientTip', { name: 'Cursor' }),
    );
    expect(await hoverAndReadTip(allBtn)).toBe(enStr('skills.strip.toggleAllTip'));
  });

  it('avoids w-auto shrink lock across wide -> narrow -> wide transitions and supports fill mode', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const observedCallbacks: ResizeObserverCallback[] = [];
    (globalThis as Record<string, unknown>).ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        observedCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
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

    const targets = makeTargets(12);
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider>
            <div className="flex flex-nowrap items-center justify-end gap-2">
              <span data-leading-badge="true" className="shrink-0">
                + Shared
              </span>
              <AgentIconStrip targets={targets} onToggleClient={vi.fn()} />
            </div>
            <div data-fill-host="true">
              <AgentIconStrip
                targets={targets}
                widthMode="fill"
                align="start"
                onToggleClient={vi.fn()}
              />
            </div>
          </TooltipProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const strips = host.findAll((el) => el.getAttribute('data-agent-icon-strip') === 'true');
    expect(strips).toHaveLength(2);
    const [idealStrip, fillStrip] = strips;

    const idealTokens = idealStrip.className.split(/\s+/);
    expect(idealTokens).not.toContain('w-auto');
    expect(idealTokens).toContain('flex-nowrap');
    expect(idealTokens).toContain('min-w-0');
    expect(idealTokens).toContain('shrink');
    const expectedIdealPx = computeAgentStripIdealWidthPx({ totalTargets: targets.length });
    expect(idealStrip.style.width).toBe(`${expectedIdealPx}px`);
    expect(idealStrip.style.maxWidth).toBe('100%');

    const fillTokens = fillStrip.className.split(/\s+/);
    expect(fillTokens).toContain('w-full');
    expect(fillTokens).not.toContain('w-auto');
    expect(fillStrip.style.width).toBeFalsy();

    // Simulate wide -> narrow -> wide transitions on both strips without feedback shrink lock
    const fireWidth = (width: number) =>
      act(async () => {
        for (const cb of observedCallbacks) {
          cb([{ contentRect: { width } } as unknown as ResizeObserverEntry], {} as ResizeObserver);
        }
        await Promise.resolve();
      });
    await fireWidth(180);
    expect(idealStrip.getAttribute('data-visible-count')).toBe('4');
    expect(fillStrip.getAttribute('data-visible-count')).toBe('4');
    // Ideal width anchor never shrinks to the narrowed 4-icon content width
    expect(idealStrip.style.width).toBe(`${expectedIdealPx}px`);

    await fireWidth(520);
    expect(idealStrip.getAttribute('data-visible-count')).toBe('10');
    expect(idealStrip.getAttribute('data-overflow-count')).toBe('2');
    expect(fillStrip.getAttribute('data-visible-count')).toBe('10');
    expect(fillStrip.getAttribute('data-overflow-count')).toBe('2');
  });
});
