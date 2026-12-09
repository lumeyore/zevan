import fs from 'node:fs';
import path from 'node:path';
import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { TooltipProvider } from '@/components/motion/tooltip';
import * as Controls from '@/components/ui/controls';
import { WindowControls } from '@/components/window-controls';
import * as tauri from '@/lib/tauri';
import { installMiniDom } from '@/test-utils/mini-dom';
import { CROSS_FILE_ICON_WEIGHTS, scanUsedPhosphorWeights } from '../../vite.config';

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
let teardownDom: (() => void) | null = null;

afterEach(() => {
  vi.restoreAllMocks();
  teardownDom?.();
  teardownDom = null;
});

function readUiSource(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), 'src', relPath), 'utf8');
}

describe('desktop UI micro-interactions regressions', () => {
  it('renders DesktopSwitch with native sm dimensions instead of CSS transform scaling', () => {
    const html = renderToStaticMarkup(
      createElement(DesktopSwitch, {
        checked: true,
        onCheckedChange: () => {},
        ariaLabel: '启用测试服务',
      }),
    );
    expect(html).toContain('role="switch"');
    expect(html).toContain('data-size="sm"');
    expect(html).toContain('h-5');
    expect(html).toContain('w-9');
    expect(html).toContain('after:-inset-y-1.5');
    expect(html).not.toContain('scale-[0.76]');
    expect('Switch' in Controls).toBe(false);
  });

  it('expands InfoTooltip hit area and keeps keyboard focus-visible ring', () => {
    const html = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(InfoTooltip, {
          content: '说明文本',
          ariaLabel: '查看说明',
        }),
      ),
    );
    expect(html).toContain('after:-inset-2');
    expect(html).toContain('focus-visible:ring-2');
  });

  it('toggles CopyStateIcon layers cleanly between copy and check states', () => {
    const idleHtml = renderToStaticMarkup(createElement(CopyStateIcon, { copied: false }));
    const copiedHtml = renderToStaticMarkup(createElement(CopyStateIcon, { copied: true }));
    expect(idleHtml).toContain('data-copy-state="idle"');
    expect(copiedHtml).toContain('data-copy-state="copied"');
    expect(idleHtml).toContain('motion-reduce:transition-none');
    expect(idleHtml).toContain('scale-100 opacity-100');
    expect(idleHtml).toContain('scale-75 opacity-0');
    expect(copiedHtml).not.toBe(idleHtml);
  });

  it('renders WindowControls buttons with keyboard focus-visible rings in desktop mode', () => {
    vi.spyOn(tauri, 'isTauriDesktop').mockReturnValue(true);
    const html = renderToStaticMarkup(
      createElement(Provider, { delay: 0 }, createElement(WindowControls)),
    );
    expect(html.match(/focus-visible:ring-2/g)).toHaveLength(3);
  });

  it('removes viewport layoutId projection from Tabs and CommandPalette and blur filters from motion primitives', () => {
    const tabsSrc = readUiSource('components/motion/tabs.tsx');
    expect(tabsSrc).not.toContain('layoutId');
    expect(tabsSrc).not.toContain('layoutRoot');
    expect(tabsSrc).not.toContain('layoutScroll');
    expect(tabsSrc).toContain('zv-tab-enter');

    const paletteSrc = readUiSource('components/motion/command-palette.tsx');
    expect(paletteSrc).not.toContain('layoutId');
    expect(paletteSrc).not.toContain('LayoutGroup');

    for (const rel of [
      'components/motion/select.tsx',
      'components/motion/copy-button.tsx',
      'components/motion/animated-toast-stack.tsx',
      'components/motion/animated-toast-stack/toast-body.tsx',
      'components/motion/shared-layout-bg.tsx',
    ]) {
      expect(readUiSource(rel)).not.toMatch(/blur\(\s*\d/);
    }
  });

  it('positions Tabs underline indicator locally with zero first-paint fly-in and keyboard navigation', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    teardownDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    await act(async () => {
      root.render(
        createElement(
          Tabs,
          { defaultValue: 'tools', variant: 'underline' },
          createElement(
            TabsList,
            null,
            createElement(TabsTrigger, { value: 'tools' }, '工具列表'),
            createElement(TabsTrigger, { value: 'instances' }, '运行实例'),
            createElement(TabsTrigger, { value: 'logs' }, '运行日志'),
          ),
          createElement(TabsContent, { value: 'tools' }, 'Tools Body'),
          createElement(TabsContent, { value: 'instances' }, 'Instances Body'),
          createElement(TabsContent, { value: 'logs' }, 'Logs Body'),
        ),
      );
      await Promise.resolve();
    });

    const tabs = host.findAll((el) => el.getAttribute('role') === 'tab');
    expect(tabs).toHaveLength(3);
    tabs[0].offsetLeft = 0;
    tabs[0].offsetWidth = 72;
    tabs[1].offsetLeft = 88;
    tabs[1].offsetWidth = 96;
    tabs[2].offsetLeft = 200;
    tabs[2].offsetWidth = 64;

    // Initial mount skips translation animation and renders only one local indicator bar
    const indicators = host.findAll((el) => el.hasAttribute('data-tabs-indicator'));
    expect(indicators).toHaveLength(1);
    expect(indicators[0].style.transition).toBe('none');
    expect(host.findFirst((el) => el.getAttribute('role') === 'tabpanel')?.className).toContain(
      'zv-tab-enter',
    );

    // After arrow key navigation, indicator updates via local offsetLeft/offsetWidth with 150ms smooth transition
    await act(async () => {
      tabs[0].dispatchEvent({ type: 'keydown', key: 'ArrowRight' } as unknown as {
        type: string;
      });
      await Promise.resolve();
    });
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(host.textContent).toContain('Instances Body');
    const afterRight = host.findFirst((el) => el.hasAttribute('data-tabs-indicator'));
    expect(afterRight?.style.transform).toBe('translate3d(88px, 0, 0) scaleX(96)');
    expect(String(afterRight?.style.transition)).toContain('150ms');

    // End key jumps to last item; Home key returns to first item
    await act(async () => {
      tabs[1].dispatchEvent({ type: 'keydown', key: 'End' } as unknown as { type: string });
      await Promise.resolve();
    });
    expect(tabs[2].getAttribute('aria-selected')).toBe('true');
    expect(host.findFirst((el) => el.hasAttribute('data-tabs-indicator'))?.style.transform).toBe(
      'translate3d(200px, 0, 0) scaleX(64)',
    );

    await act(async () => {
      root.unmount();
    });
  });

  it('pins InfoTooltip open on click, stays open across pointerleave, and closes on repeat click or Escape', async () => {
    const dom = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    vi.stubGlobal('requestAnimationFrame', window.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', window.cancelAnimationFrame);
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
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
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      await act(async () => {
        root.render(
          createElement(
            Provider,
            { delay: 0 },
            createElement(InfoTooltip, {
              content: 'Pinned tooltip details',
              ariaLabel: 'Info pin trigger',
            }),
          ),
        );
        await Promise.resolve();
      });

      const trigger = host.findFirst((el) => el.getAttribute('aria-label') === 'Info pin trigger');
      expect(trigger).not.toBeNull();
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');

      // Click pins the tooltip open
      await act(async () => {
        trigger?.click();
        await Promise.resolve();
      });
      expect(trigger?.getAttribute('aria-expanded')).toBe('true');
      expect(dom.doc.body.textContent).toContain('Pinned tooltip details');

      // Pointer leave while pinned does not dismiss the tooltip
      await act(async () => {
        trigger?.dispatchEvent({ type: 'pointerleave', pointerType: 'mouse' } as unknown as {
          type: string;
        });
        await Promise.resolve();
      });
      expect(trigger?.getAttribute('aria-expanded')).toBe('true');

      // Second click toggles pinned tooltip closed
      await act(async () => {
        trigger?.click();
        await Promise.resolve();
      });
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');

      // Re-open by click, then dismiss with Escape
      await act(async () => {
        trigger?.click();
        await Promise.resolve();
      });
      expect(trigger?.getAttribute('aria-expanded')).toBe('true');
      await act(async () => {
        dispatchWin('keydown', { key: 'Escape' });
        await Promise.resolve();
      });
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');

      // Re-open by click, then dismiss via outside pointerdown
      await act(async () => {
        trigger?.click();
        await Promise.resolve();
      });
      expect(trigger?.getAttribute('aria-expanded')).toBe('true');
      const outsideEl = dom.doc.createElement('div');
      dom.doc.body.appendChild(outsideEl);
      await act(async () => {
        dispatchWin('pointerdown', { target: outsideEl });
        await Promise.resolve();
      });
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.unstubAllGlobals();
      dom.cleanup();
    }
  });

  it('stops Enter/Space propagation on InfoTooltip with stopPropagation while letting Escape bubble and dismiss', async () => {
    const dom = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    vi.stubGlobal('requestAnimationFrame', window.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', window.cancelAnimationFrame);
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const winKeyListeners = new Set<EventListener>();
    const origAdd = dom.win.addEventListener as (type: string, fn: EventListener) => void;
    const origRemove = dom.win.removeEventListener as (type: string, fn: EventListener) => void;
    dom.win.addEventListener = (type: string, fn: EventListener) => {
      origAdd(type, fn);
      if (type === 'keydown') winKeyListeners.add(fn);
    };
    dom.win.removeEventListener = (type: string, fn: EventListener) => {
      origRemove(type, fn);
      if (type === 'keydown') winKeyListeners.delete(fn);
    };
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      await act(async () => {
        root.render(
          createElement(
            Provider,
            { delay: 0 },
            createElement(InfoTooltip, {
              content: 'Scoped hint',
              ariaLabel: 'Scoped trigger',
              stopPropagation: true,
            }),
          ),
        );
        await Promise.resolve();
      });

      const trigger = host.findFirst((el) => el.getAttribute('aria-label') === 'Scoped trigger');
      expect(trigger).not.toBeNull();
      const propsKey = Object.keys(trigger ?? {}).find((k) => k.startsWith('__reactProps$'));
      const onKeyDown = (
        trigger as unknown as Record<
          string,
          { onKeyDown?: (e: { key: string; stopPropagation: () => void }) => void }
        >
      )[propsKey as string]?.onKeyDown;
      expect(onKeyDown).toBeTypeOf('function');

      const enterStop = vi.fn();
      onKeyDown?.({ key: 'Enter', stopPropagation: enterStop });
      expect(enterStop).toHaveBeenCalledTimes(1);

      const spaceStop = vi.fn();
      onKeyDown?.({ key: ' ', stopPropagation: spaceStop });
      expect(spaceStop).toHaveBeenCalledTimes(1);

      // Pin open, then verify Escape is not stopped and dismisses the tooltip via window bubble listener
      await act(async () => {
        trigger?.click();
        await Promise.resolve();
      });
      expect(trigger?.getAttribute('aria-expanded')).toBe('true');

      const escStop = vi.fn();
      await act(async () => {
        onKeyDown?.({ key: 'Escape', stopPropagation: escStop });
        if (escStop.mock.calls.length === 0) {
          for (const fn of Array.from(winKeyListeners)) {
            fn({ key: 'Escape', preventDefault: () => {} } as unknown as Event);
          }
        }
        await Promise.resolve();
      });
      expect(escStop).not.toHaveBeenCalled();
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.unstubAllGlobals();
      dom.cleanup();
    }
  });

  it('retains all cross-file Phosphor weights for SidebarNavButton icons in production builds', () => {
    const appSrc = readUiSource('App.tsx');
    const usedWeights = scanUsedPhosphorWeights(path.resolve(process.cwd(), 'src'));
    const navIconEntries = Array.from(
      appSrc.matchAll(/\{\s*key:\s*'[^']+',[\s\S]*?icon:\s*([A-Z][A-Za-z0-9_]*)([\s\S]*?)\}/g),
      (m) => ({
        icon: m[1],
        strokeOnly: /\bstrokeOnly:\s*true\b/.test(m[2]),
      }),
    );

    expect(navIconEntries.length).toBeGreaterThanOrEqual(6);
    for (const { icon, strokeOnly } of navIconEntries) {
      const requiredWeights = strokeOnly ? ['regular', 'bold'] : ['regular', 'fill'];
      const retained = usedWeights.get(icon);
      for (const weight of requiredWeights) {
        expect(
          CROSS_FILE_ICON_WEIGHTS[icon],
          `${icon} must list ${weight} in CROSS_FILE_ICON_WEIGHTS`,
        ).toContain(weight);
        expect(retained?.has(weight), `${icon} missing pruned weight ${weight}`).toBe(true);
      }
    }
  });

  it('forbids blanket transition-all and conflicting press + transition-colors classes in UI source', () => {
    const srcDir = path.resolve(process.cwd(), 'src');
    const violations: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'generated' || entry.name === 'test-utils') continue;
          walk(full);
        } else if (/\.(?:ts|tsx|css)$/.test(entry.name) && !entry.name.includes('.test.')) {
          const rel = path.relative(srcDir, full).replace(/\\/g, '/');
          const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i];
            if (/\btransition-all\b/.test(line)) {
              violations.push(`${rel}:${i + 1} uses blanket transition-all`);
            }
            if (/\bpress\b/.test(line) && /\btransition-colors\b/.test(line)) {
              violations.push(`${rel}:${i + 1} stacks @utility press with transition-colors`);
            }
          }
        }
      }
    };
    walk(srcDir);
    expect(violations).toEqual([]);
  });
});
