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
});
