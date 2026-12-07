import fs from 'node:fs';
import path from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NavTab } from '@/components/zevan-glyph';
import * as api from '@/lib/api';
import { clearPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import {
  preloadTab,
  resetTabPreloadState,
  scheduleIdleTabPreload,
  TAB_PRELOADERS,
} from '@/pages/lazy-tabs';
import { makeEmptyOverview } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

let mockReducedMotion = false;
vi.mock('motion/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('motion/react')>();
  return { ...actual, useReducedMotion: () => mockReducedMotion };
});

vi.mock('@/pages/overview-page', () => ({
  OverviewPage: () => createElement('div', { 'data-testid': 'mock-overview' }, 'MOCK_OVERVIEW'),
}));
vi.mock('@/pages/tokens-page', () => ({
  TokensPage: () => createElement('div', { 'data-testid': 'mock-tokens' }, 'MOCK_TOKENS'),
}));
vi.mock('@/pages/settings-page', () => ({
  SettingsPage: () => createElement('div', { 'data-testid': 'mock-settings' }, 'MOCK_SETTINGS'),
}));
vi.mock('@/pages/upstreams-page', () => ({
  UpstreamsPage: () => createElement('div', { 'data-testid': 'mock-upstreams' }, 'MOCK_UPSTREAMS'),
}));
vi.mock('@/pages/projects-page', () => ({
  ProjectsPage: () => createElement('div', { 'data-testid': 'mock-projects' }, 'MOCK_PROJECTS'),
}));
vi.mock('@/pages/import-page', () => ({
  ImportPage: () => createElement('div', { 'data-testid': 'mock-import' }, 'MOCK_IMPORT'),
}));
vi.mock('@/pages/calls-page', () => ({
  CallsPage: () => createElement('div', { 'data-testid': 'mock-calls' }, 'MOCK_CALLS'),
}));

import { App } from './App';

describe('idle tab preload scheduler', () => {
  afterEach(() => {
    resetTabPreloadState();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('uses requestIdleCallback with timeout and cancels cleanly on unmount', () => {
    const callbacks: Array<() => void> = [];
    let scheduledOpts: { timeout?: number } | undefined;
    const cancelIdleCallback = vi.fn();
    const requestIdleCallback = vi.fn((cb: () => void, opts?: { timeout?: number }) => {
      callbacks.push(cb);
      scheduledOpts = opts;
      return 42;
    });
    const host = {
      requestIdleCallback,
      cancelIdleCallback,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    } as unknown as Window;

    const preloaded: NavTab[] = [];
    const cancel = scheduleIdleTabPreload((k) => preloaded.push(k), host);
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(scheduledOpts).toEqual({ timeout: 1200 });

    // 触发前取消不执行任何预加载
    cancel();
    expect(cancelIdleCallback).toHaveBeenCalledWith(42);
    callbacks[0]?.();
    expect(preloaded).toEqual([]);

    // 正常空闲触发后批量预热全部 6 个懒加载页
    scheduleIdleTabPreload((k) => preloaded.push(k), host);
    callbacks[1]?.();
    expect(preloaded).toEqual(Object.keys(TAB_PRELOADERS));
  });

  it('falls back to setTimeout when requestIdleCallback is unavailable and cancels cleanly', () => {
    vi.useFakeTimers();
    const host = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    } as unknown as Window;

    const preloaded: NavTab[] = [];
    const cancel = scheduleIdleTabPreload((k) => preloaded.push(k), host);
    vi.advanceTimersByTime(399);
    expect(preloaded).toEqual([]);
    cancel();
    vi.advanceTimersByTime(500);
    expect(preloaded).toEqual([]);

    scheduleIdleTabPreload((k) => preloaded.push(k), host);
    vi.advanceTimersByTime(400);
    expect(preloaded).toHaveLength(6);
  });

  it('deduplicates preloadTab calls and allows retry after rejection', async () => {
    const origLoader = TAB_PRELOADERS.tokens;
    const spy = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce({ ok: true });
    TAB_PRELOADERS.tokens = spy;
    try {
      preloadTab('tokens');
      preloadTab('tokens');
      expect(spy).toHaveBeenCalledTimes(1);
      await Promise.resolve();
      await Promise.resolve();

      preloadTab('tokens');
      preloadTab('tokens');
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      TAB_PRELOADERS.tokens = origLoader;
    }
  });
});

describe('App non-blocking tab switching and idle preload cleanup', () => {
  let cleanupDom: (() => void) | null = null;

  beforeEach(() => {
    mockReducedMotion = false;
    resetTabPreloadState();
    clearPageCache();
    const store = new Map<string, string>([['zevan_admin_token', 'zv_adm_test']]);
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });
    vi.spyOn(api, 'fetchOverview').mockResolvedValue(makeEmptyOverview());
    vi.spyOn(api, 'listUpstreams').mockResolvedValue({ globalRevision: 'rev-1', items: [] });
    vi.spyOn(api, 'subscribeGatewayEvents').mockReturnValue(() => {});
  });

  afterEach(() => {
    cleanupDom?.();
    cleanupDom = null;
    clearPageCache();
    resetTabPreloadState();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('mounts target tab synchronously without exit wait, respects reduced motion, resets scroll, and cancels idle preload on unmount', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    cleanupDom = dom.cleanup;
    const cancelIdle = vi.fn();
    dom.win.requestIdleCallback = vi.fn(() => 99);
    dom.win.cancelIdleCallback = cancelIdle;

    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    await act(async () => {
      root.render(createElement(ThemeProvider, null, createElement(App)));
      await Promise.resolve();
      await Promise.resolve();
    });

    // 首帧总览直接呈现且不触发入场淡入类
    const initialView = host.findFirst((el) => el.getAttribute('data-page-view') === 'overview');
    expect(initialView).not.toBeNull();
    expect(initialView?.className).not.toContain('zv-page-enter');
    expect(host.textContent).toContain('MOCK_OVERVIEW');

    // 模拟滚动后切至客户端接入页，验证主画布同步切换挂载、无旧页残留且滚动归零
    const scrollBox = initialView?.parentNode as unknown as { scrollTop: number };
    scrollBox.scrollTop = 320;
    const tokensBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('客户端接入'),
    );
    expect(tokensBtn).not.toBeNull();

    await act(async () => {
      tokensBtn?.dispatchEvent({ type: 'pointerdown', bubbles: true });
      tokensBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const tokensView = host.findFirst((el) => el.getAttribute('data-page-view') === 'tokens');
    expect(tokensView).not.toBeNull();
    expect(tokensView?.className).toContain('zv-page-enter');
    expect(host.findFirst((el) => el.getAttribute('data-page-view') === 'overview')).toBeNull();
    expect(host.textContent).toContain('MOCK_TOKENS');
    expect(scrollBox.scrollTop).toBe(0);

    // 卸载时取消尚未触发的空闲预加载回调
    await act(async () => {
      root.unmount();
    });
    expect(cancelIdle).toHaveBeenCalledWith(99);
  });

  it('disables page enter animation class and CSS keyframes when prefers-reduced-motion is active', async () => {
    mockReducedMotion = true;
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
    expect(css).toContain('@keyframes zv-page-enter');
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.zv-page-enter/);

    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    dom.win.requestIdleCallback = vi.fn(() => 7);
    dom.win.cancelIdleCallback = vi.fn();

    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    await act(async () => {
      root.render(createElement(ThemeProvider, null, createElement(App)));
      await Promise.resolve();
      await Promise.resolve();
    });

    const settingsBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '设置',
    );
    await act(async () => {
      settingsBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const settingsView = host.findFirst((el) => el.getAttribute('data-page-view') === 'settings');
    expect(settingsView).not.toBeNull();
    expect(settingsView?.className).not.toContain('zv-page-enter');

    await act(async () => {
      root.unmount();
    });
  });

  it('keeps full-height chain from header to desktop window control buttons without Tooltip wrappers', async () => {
    vi.spyOn(api, 'getSettings').mockResolvedValue({
      config: { autoCheckUpdates: false },
    } as Awaited<ReturnType<typeof api.getSettings>>);

    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    cleanupDom = dom.cleanup;
    dom.win.requestIdleCallback = vi.fn(() => 11);
    dom.win.cancelIdleCallback = vi.fn();
    (dom.win as unknown as Window).__TAURI__ = {
      window: {
        getCurrentWindow: () => ({
          minimize: vi.fn(async () => {}),
          toggleMaximize: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
          isMaximized: vi.fn(async () => false),
          startDragging: vi.fn(async () => {}),
          onResized: vi.fn(async () => () => {}),
        }),
      },
    };

    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    await act(async () => {
      root.render(createElement(ThemeProvider, null, createElement(App)));
      await Promise.resolve();
      await Promise.resolve();
    });

    const hasClass = (el: { className?: string } | null | undefined, token: string) =>
      (el?.className ?? '').split(/\s+/).includes(token);

    const header = host.findFirst((el) => el.tagName === 'HEADER');
    expect(header).not.toBeNull();
    expect(hasClass(header, 'h-[var(--zv-header-height)]')).toBe(true);
    expect(hasClass(header, 'pr-0')).toBe(true);

    const minBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === '最小化窗口',
    );
    const maxBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === '最大化窗口',
    );
    const closeBtn = host.findFirst(
      (el) =>
        el.tagName === 'BUTTON' && el.getAttribute('aria-label') === '关闭窗口并隐藏至系统托盘',
    );
    expect(minBtn).not.toBeNull();
    expect(maxBtn).not.toBeNull();
    expect(closeBtn).not.toBeNull();

    const controlsRoot = minBtn?.parentNode as {
      className?: string;
      parentNode?: unknown;
    } | null;
    expect(controlsRoot).not.toBeNull();
    expect(maxBtn?.parentNode).toBe(controlsRoot);
    expect(closeBtn?.parentNode).toBe(controlsRoot);
    expect(hasClass(controlsRoot, 'h-full')).toBe(true);
    expect(hasClass(controlsRoot, 'items-stretch')).toBe(true);
    for (const btn of [minBtn, maxBtn, closeBtn]) {
      expect(hasClass(btn, 'h-full')).toBe(true);
    }

    const headerRightBox = controlsRoot?.parentNode as {
      className?: string;
      parentNode?: unknown;
    } | null;
    expect(headerRightBox?.parentNode).toBe(header);
    expect(hasClass(headerRightBox, 'h-full')).toBe(true);
    expect(hasClass(headerRightBox, 'items-center')).toBe(true);

    // 切到项目管理页时，全局顶栏右侧保持纯净仅含三枚窗口按钮且高度链 h-full 完整
    const projectsBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('项目管理'),
    );
    await act(async () => {
      projectsBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const headerButtons = (header?.findAll((el) => el.tagName === 'BUTTON') ?? []).filter(
      (el) => el.parentNode === controlsRoot,
    );
    expect(headerButtons).toHaveLength(3);
    expect(
      header?.findFirst((el) => el.tagName === 'BUTTON' && el.textContent.includes('添加项目')),
    ).toBeNull();
    expect((headerRightBox as { children?: unknown[] } | null)?.children).toEqual([controlsRoot]);
    expect(hasClass(headerRightBox, 'h-full')).toBe(true);
    expect(hasClass(headerRightBox, 'items-center')).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });
});
