import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { LOCALE_DEFAULT_FONT_STACKS } from './locale-fonts';
import {
  buildFontStack,
  DARK_FRAME_BG,
  DEFAULT_FONT_SIZE,
  DEFAULT_FONT_STACK,
  LIGHT_FRAME_BG,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  ThemeProvider,
  useTheme,
} from './theme';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const THEME_BOOT_SCRIPT = fs.readFileSync(
  path.join(REPO_ROOT, 'ui', 'public', 'theme-boot.js'),
  'utf8',
);

function snapshotDom(rootEl: MiniElement) {
  return {
    lang: rootEl.getAttribute('lang'),
    palette: rootEl.getAttribute('data-palette'),
    isDark: rootEl.classList.contains('dark'),
    colorScheme: rootEl.style.colorScheme,
    backgroundColor: rootEl.style.backgroundColor,
    rootSize: rootEl.style.getPropertyValue('--zv-root-size'),
    fontSans: rootEl.style.getPropertyValue('--zv-font-sans'),
    sidebarWidth: rootEl.style.getPropertyValue('--zv-sidebar-width'),
  };
}

function ThemeProbe({ onTheme }: { onTheme: (value: ReturnType<typeof useTheme>) => void }) {
  onTheme(useTheme());
  return null;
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
      expectedSidebarWidth: '216px',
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
      expectedSidebarWidth: '216px',
    },
    {
      name: 'explicit dark clamps oversized fractional font size identically',
      storage: { zevan_theme_mode: 'dark', zevan_font_size: '28.7' },
      prefersDark: false,
      expectedSidebarWidth: '216px',
    },
    {
      name: 'invalid font size falls back to default 14px identically',
      storage: { zevan_theme_mode: 'dark', zevan_font_size: 'not-a-number' },
      prefersDark: false,
      expectedSidebarWidth: '216px',
    },
    {
      name: 'stored zh-CN language applies Simplified Chinese font stack on first paint',
      storage: { 'zevan:language': 'zh-CN' },
      prefersDark: false,
      expectedSidebarWidth: '216px',
      expectedLang: 'zh-CN',
    },
    {
      name: 'stored ja language applies Japanese font stack on first paint',
      storage: { 'zevan:language': 'ja' },
      prefersDark: true,
      expectedSidebarWidth: '216px',
      expectedLang: 'ja',
    },
    {
      name: 'stored ko language with custom font prepends custom font over Korean stack',
      storage: { 'zevan:language': 'ko', zevan_custom_font: 'Pretendard' },
      prefersDark: false,
      expectedSidebarWidth: '216px',
      expectedLang: 'ko',
    },
    {
      name: 'stored de language applies Latin font stack on first paint',
      storage: { 'zevan:language': 'de' },
      prefersDark: false,
      expectedSidebarWidth: '216px',
      expectedLang: 'de',
    },
    {
      name: 'partial JSON preference without resolved matches locale-core on first paint',
      storage: { 'zevan:language': JSON.stringify({ preference: 'ja' }) },
      prefersDark: false,
      expectedSidebarWidth: '216px',
      expectedLang: 'ja',
    },
    {
      name: 'prototype property name in stored language falls back safely without crashing',
      storage: { 'zevan:language': 'toString' },
      prefersDark: false,
      expectedSidebarWidth: '216px',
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
      expect(bootSnap.palette).toBe(reactSnap.palette);
      expect(bootSnap.colorScheme).toBe(reactSnap.colorScheme);
      expect(bootSnap.backgroundColor).toBe(reactSnap.backgroundColor);
      expect(reactSnap.backgroundColor).toBe(reactSnap.isDark ? DARK_FRAME_BG : LIGHT_FRAME_BG);
      expect(bootSnap.rootSize).toBe(reactSnap.rootSize);
      expect(bootSnap.fontSans).toBe(reactSnap.fontSans);
      expect(bootSnap.lang).not.toBe('toString');
      if (expectedLang) {
        expect(bootSnap.lang).toBe(expectedLang);
      }
    },
  );

  it('restores valid zevan-palette values on first frame and falls back to mono on missing or retired values', () => {
    for (const [storage, expectedPalette] of [
      [{ zevan_theme_mode: 'dark' }, 'mono'],
      [{ zevan_theme_mode: 'dark', 'zevan-palette': 'cobalt' }, 'mono'],
      [{ zevan_theme_mode: 'light', 'zevan-palette': 'amber' }, 'mono'],
      [{ zevan_theme_mode: 'light', 'zevan-palette': 'mono' }, 'mono'],
      [{ zevan_theme_mode: 'light', 'zevan-palette': 'teal' }, 'teal'],
      [{ zevan_theme_mode: 'dark', 'zevan-palette': 'ocean' }, 'ocean'],
      [{ zevan_theme_mode: 'light', 'zevan-palette': 'indigo' }, 'indigo'],
    ] as ReadonlyArray<[Record<string, string>, string]>) {
      const env = installMiniDom({ storageInit: storage });
      cleanups.push(env.cleanup);
      new Function(THEME_BOOT_SCRIPT)();
      expect(env.doc.documentElement.getAttribute('data-palette')).toBe(expectedPalette);
      expect(env.doc.documentElement.classList.contains('dark')).toBe(
        storage.zevan_theme_mode === 'dark',
      );
      env.cleanup();
    }
  });

  it('locks theme-boot.js and ThemeProvider to pure opaque #f8f9fd/#23252a shell regardless of legacy acrylic flag', async () => {
    expect(LIGHT_FRAME_BG).toBe('#f8f9fd');
    expect(DARK_FRAME_BG).toBe('#23252a');
    for (const [mode, acrylic, expectedBg] of [
      ['light', true, LIGHT_FRAME_BG],
      ['dark', true, DARK_FRAME_BG],
      ['light', false, LIGHT_FRAME_BG],
      ['dark', false, DARK_FRAME_BG],
    ] as const) {
      const env = installMiniDom({ storageInit: { zevan_theme_mode: mode } });
      cleanups.push(env.cleanup);
      (env.win as { __ZEVAN_NATIVE_ACRYLIC__?: boolean }).__ZEVAN_NATIVE_ACRYLIC__ = acrylic;
      new Function(THEME_BOOT_SCRIPT)();
      expect(env.doc.documentElement.style.backgroundColor).toBe(expectedBg);
      env.cleanup();
    }

    const flagEnv = installMiniDom({ storageInit: { zevan_theme_mode: 'light' } });
    cleanups.push(flagEnv.cleanup);
    (flagEnv.win as { __ZEVAN_NATIVE_ACRYLIC__?: boolean }).__ZEVAN_NATIVE_ACRYLIC__ = true;
    const flagHost = flagEnv.doc.createElement('div');
    flagEnv.doc.body.appendChild(flagHost);
    const flagRoot = createRoot(flagHost as unknown as HTMLElement);
    await act(async () => {
      flagRoot.render(
        <ThemeProvider>
          <div />
        </ThemeProvider>,
      );
      await Promise.resolve();
    });
    expect(flagEnv.doc.documentElement.getAttribute('data-native-acrylic')).toBeNull();
    expect(flagEnv.doc.body.getAttribute('data-native-acrylic')).toBeNull();
    expect(flagEnv.doc.documentElement.style.backgroundColor).toBe(LIGHT_FRAME_BG);
    act(() => flagRoot.unmount());
  });

  it('keeps default stack, locale font stacks, and font bounds aligned with theme constants', () => {
    expect(THEME_BOOT_SCRIPT).toContain(DEFAULT_FONT_STACK);
    for (const stack of Object.values(LOCALE_DEFAULT_FONT_STACKS)) {
      expect(THEME_BOOT_SCRIPT).toContain(stack);
    }
    expect(THEME_BOOT_SCRIPT).toContain(`Math.min(${MAX_FONT_SIZE}, Math.max(${MIN_FONT_SIZE}`);
    expect(THEME_BOOT_SCRIPT).toContain(`: ${DEFAULT_FONT_SIZE}`);
    expect(buildFontStack('')).toBe(DEFAULT_FONT_STACK);
  });

  it('runs bidirectional circular View Transition and invokes set_window_theme_appearance synchronously inside the transition callback', async () => {
    const env = installMiniDom({ storageInit: { zevan_theme_mode: 'light' }, prefersDark: false });
    cleanups.push(env.cleanup);

    const invokeCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const invokeSpy = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      invokeCalls.push({ cmd, args });
      if (cmd === 'get_window_backdrop_support') {
        return { nativeAcrylic: true, backdrop: 'mica_alt' };
      }
      return null;
    });
    (env.win as unknown as { __TAURI__?: { core: { invoke: typeof invokeSpy } } }).__TAURI__ = {
      core: { invoke: invokeSpy },
    };

    const animateSpy = vi.fn();
    (env.doc.documentElement as unknown as { animate: typeof animateSpy }).animate = animateSpy;
    const finishQueue: Array<() => void> = [];
    const callbackReturns: Array<unknown> = [];
    const startVT = vi.fn((cb: () => unknown) => {
      callbackReturns.push(cb());
      return {
        ready: Promise.resolve(),
        finished: new Promise<void>((res) => {
          finishQueue.push(res);
        }),
      };
    });
    const finishLatestVt = () => {
      finishQueue.pop()?.();
    };
    (env.doc as unknown as { startViewTransition: typeof startVT }).startViewTransition = startVT;

    let apiRef!: ReturnType<typeof useTheme>;
    const host = env.doc.createElement('div');
    env.doc.body.appendChild(host);
    const root = createRoot(host as unknown as HTMLElement);
    await act(async () => {
      root.render(
        <ThemeProvider>
          <ThemeProbe
            onTheme={(v) => {
              apiRef = v;
            }}
          />
        </ThemeProvider>,
      );
      await Promise.resolve();
    });

    try {
      // Light -> Dark: set_window_theme_appearance must fire synchronously and return a Promise before finishVt resolves
      invokeCalls.length = 0;
      await act(async () => {
        apiRef.setMode('dark', { x: 24, y: 780 });
        await Promise.resolve();
      });
      expect(startVT).toHaveBeenCalledTimes(1);
      expect(callbackReturns[0]).toBeInstanceOf(Promise);
      expect(animateSpy).toHaveBeenCalledTimes(1);
      expect(env.doc.documentElement.classList.contains('dark')).toBe(true);
      expect(env.doc.documentElement.classList.contains('theme-switching')).toBe(true);
      expect(invokeCalls).toContainEqual({
        cmd: 'set_window_theme_appearance',
        args: { dark: true },
      });
      await act(async () => {
        finishLatestVt();
        await Promise.resolve();
      });
      expect(env.doc.documentElement.classList.contains('theme-switching')).toBe(false);

      // Dark -> Light (direct): set_window_theme_appearance(false) fires before finishVt
      invokeCalls.length = 0;
      await act(async () => {
        apiRef.setMode('light', { x: 24, y: 780 });
        await Promise.resolve();
      });
      expect(startVT).toHaveBeenCalledTimes(2);
      expect(animateSpy).toHaveBeenCalledTimes(2);
      expect(env.doc.documentElement.classList.contains('dark')).toBe(false);
      expect(invokeCalls).toContainEqual({
        cmd: 'set_window_theme_appearance',
        args: { dark: false },
      });
      await act(async () => {
        finishLatestVt();
        await Promise.resolve();
      });

      // Rapid back-to-back switch: aborted first transition must NOT remove theme-switching early
      await act(async () => {
        apiRef.setMode('dark', { x: 24, y: 780 });
        await Promise.resolve();
      });
      const finishFirst = finishQueue.shift();
      await act(async () => {
        apiRef.setMode('light', { x: 24, y: 780 });
        await Promise.resolve();
      });
      await act(async () => {
        finishFirst?.();
        await Promise.resolve();
      });
      expect(env.doc.documentElement.classList.contains('theme-switching')).toBe(true);
      await act(async () => {
        finishLatestVt();
        await Promise.resolve();
      });
      expect(env.doc.documentElement.classList.contains('theme-switching')).toBe(false);

      // Dark -> System (when WebView2 temporarily reports dark until native set_theme restores light OS)
      await act(async () => {
        apiRef.setMode('dark', { x: 24, y: 780 });
        await Promise.resolve();
        finishLatestVt();
        await Promise.resolve();
      });
      await act(async () => {
        env.setSystemDark(true);
        await Promise.resolve();
      });
      await act(async () => {
        apiRef.setMode('system', { x: 24, y: 780 });
        await Promise.resolve();
      });
      await act(async () => {
        env.setSystemDark(false);
        await Promise.resolve();
      });
      expect(startVT).toHaveBeenCalledTimes(6);
      expect(animateSpy).toHaveBeenCalledTimes(6);
      expect(env.doc.documentElement.classList.contains('dark')).toBe(false);
      await act(async () => {
        finishLatestVt();
        await Promise.resolve();
      });
    } finally {
      act(() => root.unmount());
    }
  });

  it('recovers cleanly from startViewTransition throws, DWM failures, concurrent mode convergence, unmount mid-transition, and respects prefers-reduced-motion', async () => {
    // 1) View Transition synchronous throw + DWM rejection fallback
    const env = installMiniDom({
      storageInit: { zevan_theme_mode: 'light' },
      prefersDark: false,
      rafMode: 'manual',
    });
    cleanups.push(env.cleanup);

    const invokeCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const invokeSpy = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      invokeCalls.push({ cmd, args });
      if (cmd === 'set_window_theme_appearance') {
        throw new Error('dwm unavailable');
      }
      return null;
    });
    (env.win as unknown as { __TAURI__?: { core: { invoke: typeof invokeSpy } } }).__TAURI__ = {
      core: { invoke: invokeSpy },
    };
    const throwingStartVT = vi.fn(() => {
      throw new Error('document hidden');
    });
    (env.doc as unknown as { startViewTransition: typeof throwingStartVT }).startViewTransition =
      throwingStartVT;

    let apiRef!: ReturnType<typeof useTheme>;
    const host = env.doc.createElement('div');
    env.doc.body.appendChild(host);
    const root = createRoot(host as unknown as HTMLElement);
    await act(async () => {
      root.render(
        <ThemeProvider>
          <ThemeProbe
            onTheme={(v) => {
              apiRef = v;
            }}
          />
        </ThemeProvider>,
      );
      await Promise.resolve();
    });

    await act(async () => {
      apiRef.setMode('dark', { x: 10, y: 10 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(throwingStartVT).toHaveBeenCalledTimes(1);
    expect(env.doc.documentElement.classList.contains('dark')).toBe(true);
    await act(async () => {
      env.flushRaf(16);
      await Promise.resolve();
    });
    expect(env.doc.documentElement.classList.contains('theme-switching')).toBe(false);

    // 2) Rapid dark -> light -> system convergence while VT is in flight, plus unmount mid-transition cleanup
    const pendingFinishes: Array<() => void> = [];
    const okStartVT = vi.fn((cb: () => unknown) => {
      cb();
      return {
        ready: Promise.reject(new Error('skipped')),
        finished: new Promise<void>((res) => {
          pendingFinishes.push(res);
        }),
      };
    });
    (env.doc as unknown as { startViewTransition: typeof okStartVT }).startViewTransition =
      okStartVT;

    invokeCalls.length = 0;
    await act(async () => {
      apiRef.setMode('light', { x: 10, y: 10 });
      apiRef.setMode('system', { x: 10, y: 10 });
      await Promise.resolve();
    });
    await act(async () => {
      pendingFinishes.pop()?.();
      await Promise.resolve();
    });
    expect(env.doc.documentElement.classList.contains('theme-switching')).toBe(false);
    expect(invokeCalls).toContainEqual({
      cmd: 'set_desktop_theme_mode',
      args: { mode: 'system' },
    });

    // Start another transition and unmount before it settles -> theme-switching must NOT leak
    await act(async () => {
      apiRef.setMode('dark', { x: 10, y: 10 });
      await Promise.resolve();
    });
    expect(env.doc.documentElement.classList.contains('theme-switching')).toBe(true);
    act(() => root.unmount());
    expect(env.doc.documentElement.classList.contains('theme-switching')).toBe(false);
    env.cleanup();

    // 3) prefers-reduced-motion: reduce bypasses startViewTransition and clears theme-switching cleanly
    const reducedEnv = installMiniDom({
      storageInit: { zevan_theme_mode: 'light' },
      prefersDark: false,
      matchMediaDefault: true,
      rafMode: 'manual',
    });
    cleanups.push(reducedEnv.cleanup);
    const reducedStartVT = vi.fn();
    const reducedAnimate = vi.fn();
    (
      reducedEnv.doc as unknown as { startViewTransition: typeof reducedStartVT }
    ).startViewTransition = reducedStartVT;
    (reducedEnv.doc.documentElement as unknown as { animate: typeof reducedAnimate }).animate =
      reducedAnimate;

    let reducedApi!: ReturnType<typeof useTheme>;
    const rHost = reducedEnv.doc.createElement('div');
    reducedEnv.doc.body.appendChild(rHost);
    const rRoot = createRoot(rHost as unknown as HTMLElement);
    await act(async () => {
      rRoot.render(
        <ThemeProvider>
          <ThemeProbe
            onTheme={(v) => {
              reducedApi = v;
            }}
          />
        </ThemeProvider>,
      );
      await Promise.resolve();
    });
    try {
      await act(async () => {
        reducedApi.setMode('dark', { x: 20, y: 20 });
        await Promise.resolve();
      });
      expect(reducedStartVT).not.toHaveBeenCalled();
      expect(reducedAnimate).not.toHaveBeenCalled();
      expect(reducedEnv.doc.documentElement.classList.contains('dark')).toBe(true);
      await act(async () => {
        reducedEnv.flushRaf(16);
        await Promise.resolve();
      });
      expect(reducedEnv.doc.documentElement.classList.contains('theme-switching')).toBe(false);
    } finally {
      act(() => rRoot.unmount());
    }
  });
});
