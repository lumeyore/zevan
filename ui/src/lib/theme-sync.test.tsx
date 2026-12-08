import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { LOCALE_DEFAULT_FONT_STACKS } from './locale-fonts';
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
    lang: rootEl.getAttribute('lang'),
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
    expectedLang?: string;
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
    {
      name: 'stored zh-CN language applies Simplified Chinese font stack on first paint',
      storage: { 'zevan:language': 'zh-CN' },
      prefersDark: false,
      expectedSidebarWidth: '244px',
      expectedLang: 'zh-CN',
    },
    {
      name: 'stored ja language applies Japanese font stack on first paint',
      storage: { 'zevan:language': 'ja' },
      prefersDark: true,
      expectedSidebarWidth: '244px',
      expectedLang: 'ja',
    },
    {
      name: 'stored ko language with custom font prepends custom font over Korean stack',
      storage: { 'zevan:language': 'ko', zevan_custom_font: 'Pretendard' },
      prefersDark: false,
      expectedSidebarWidth: '244px',
      expectedLang: 'ko',
    },
    {
      name: 'stored de language applies Latin font stack on first paint',
      storage: { 'zevan:language': 'de' },
      prefersDark: false,
      expectedSidebarWidth: '244px',
      expectedLang: 'de',
    },
    {
      name: 'partial JSON preference without resolved matches locale-core on first paint',
      storage: { 'zevan:language': JSON.stringify({ preference: 'ja' }) },
      prefersDark: false,
      expectedSidebarWidth: '244px',
      expectedLang: 'ja',
    },
    {
      name: 'prototype property name in stored language falls back safely without crashing',
      storage: { 'zevan:language': 'toString' },
      prefersDark: false,
      expectedSidebarWidth: '244px',
    },
  ];

  it.each(cases)(
    'produces identical DOM vars for $name',
    ({ storage, prefersDark, expectedSidebarWidth, expectedLang }) => {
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
      expect(bootSnap.lang).not.toBe('toString');
      if (expectedLang) {
        expect(bootSnap.lang).toBe(expectedLang);
      }
    },
  );

  it('keeps default stack, locale font stacks, and font bounds aligned with theme constants', () => {
    expect(THEME_BOOT_SCRIPT).toContain(DEFAULT_FONT_STACK);
    for (const stack of Object.values(LOCALE_DEFAULT_FONT_STACKS)) {
      expect(THEME_BOOT_SCRIPT).toContain(stack);
    }
    expect(THEME_BOOT_SCRIPT).toContain(`Math.min(${MAX_FONT_SIZE}, Math.max(${MIN_FONT_SIZE}`);
    expect(THEME_BOOT_SCRIPT).toContain(`: ${DEFAULT_FONT_SIZE}`);
    expect(buildFontStack('')).toBe(DEFAULT_FONT_STACK);
  });
});
