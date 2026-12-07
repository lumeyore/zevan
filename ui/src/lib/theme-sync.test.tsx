import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import {
  buildFontStack,
  DEFAULT_FONT_SIZE,
  DEFAULT_FONT_STACK,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  ThemeProvider,
} from './theme';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const THEME_BOOT_SCRIPT = fs.readFileSync(
  path.join(REPO_ROOT, 'ui', 'public', 'theme-boot.js'),
  'utf8',
);

function snapshotDom(rootEl: MiniElement) {
  return {
    isDark: rootEl.classList.contains('dark'),
    colorScheme: rootEl.style.colorScheme,
    rootSize: rootEl.style.getPropertyValue('--zv-root-size'),
    fontSans: rootEl.style.getPropertyValue('--zv-font-sans'),
    sidebarWidth: rootEl.style.getPropertyValue('--zv-sidebar-width'),
  };
}

describe('theme-boot.js and theme.tsx first-frame parity', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  const cases: Array<{
    name: string;
    storage: Record<string, string>;
    prefersDark: boolean;
    expectedSidebarWidth: string;
  }> = [
    {
      name: 'default system light with empty storage',
      storage: {},
      prefersDark: false,
      expectedSidebarWidth: '244px',
    },
    {
      name: 'system dark with collapsed sidebar and custom font',
      storage: {
        zevan_theme_mode: 'system',
        zevan_font_size: '16',
        zevan_custom_font: 'Inter;"bad\n',
        zevan_sidebar_collapsed: '1',
      },
      prefersDark: true,
      expectedSidebarWidth: '56px',
    },
    {
      name: 'explicit light overrides dark OS and clamps low/fractional font size identically',
      storage: { zevan_theme_mode: 'light', zevan_font_size: '9.2', zevan_custom_font: '   ' },
      prefersDark: true,
      expectedSidebarWidth: '244px',
    },
    {
      name: 'explicit dark clamps oversized fractional font size identically',
      storage: { zevan_theme_mode: 'dark', zevan_font_size: '28.7' },
      prefersDark: false,
      expectedSidebarWidth: '244px',
    },
    {
      name: 'invalid font size falls back to default 14px identically',
      storage: { zevan_theme_mode: 'dark', zevan_font_size: 'not-a-number' },
      prefersDark: false,
      expectedSidebarWidth: '244px',
    },
  ];

  it.each(cases)(
    'produces identical DOM vars for $name',
    ({ storage, prefersDark, expectedSidebarWidth }) => {
      const bootEnv = installMiniDom({ storageInit: storage, prefersDark });
      cleanups.push(bootEnv.cleanup);
      new Function(THEME_BOOT_SCRIPT)();
      const bootSnap = snapshotDom(bootEnv.doc.documentElement);
      expect(bootSnap.sidebarWidth).toBe(expectedSidebarWidth);
      bootEnv.cleanup();

      const reactEnv = installMiniDom({ storageInit: storage, prefersDark });
      cleanups.push(reactEnv.cleanup);
      const container = reactEnv.doc.createElement('div');
      reactEnv.doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);
      act(() => {
        root.render(
          <ThemeProvider>
            <div />
          </ThemeProvider>,
        );
      });
      const reactSnap = snapshotDom(reactEnv.doc.documentElement);
      act(() => {
        root.unmount();
      });

      expect(bootSnap.isDark).toBe(reactSnap.isDark);
      expect(bootSnap.colorScheme).toBe(reactSnap.colorScheme);
      expect(bootSnap.rootSize).toBe(reactSnap.rootSize);
      expect(bootSnap.fontSans).toBe(reactSnap.fontSans);
    },
  );

  it('keeps default stack and font bounds aligned with theme constants', () => {
    expect(THEME_BOOT_SCRIPT).toContain(DEFAULT_FONT_STACK);
    expect(THEME_BOOT_SCRIPT).toContain(`Math.min(${MAX_FONT_SIZE}, Math.max(${MIN_FONT_SIZE}`);
    expect(THEME_BOOT_SCRIPT).toContain(`: ${DEFAULT_FONT_SIZE}`);
    expect(buildFontStack('')).toBe(DEFAULT_FONT_STACK);
  });
});
