import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import { resetCacheProtectionState } from '@/lib/cache-protection';
import { clearPageCache } from '@/lib/page-cache';
import { SettingsPage } from '@/pages/settings-page';
import { makeRemoteBackupConfig } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('motion/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('motion/react')>();
  return { ...actual, AnimatePresence: ({ children }: { children?: ReactNode }) => children };
});

vi.mock('@/components/info-tooltip', () => ({
  InfoTooltip: ({ ariaLabel }: { ariaLabel: string }) =>
    createElement('button', { type: 'button', 'aria-label': ariaLabel }, 'i'),
}));

vi.mock('@/components/motion/button/stateful', () => ({
  StatefulButton: ({
    children,
    onClick,
    className,
  }: {
    children?: ReactNode;
    onClick?: () => void;
    className?: string;
  }) => createElement('button', { type: 'button', onClick, className }, children),
}));

vi.mock('@/components/ui/controls', () => ({
  Checkbox: ({
    id,
    checked,
    disabled,
    onCheckedChange,
    'aria-label': ariaLabel,
  }: {
    id?: string;
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (next: boolean) => void;
    'aria-label'?: string;
  }) =>
    createElement('button', {
      id,
      type: 'button',
      role: 'checkbox',
      'aria-checked': checked ? 'true' : 'false',
      'aria-label': ariaLabel,
      disabled,
      onClick: () => onCheckedChange?.(!checked),
    }),
}));

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

function makeSettingsResponse(): api.SettingsResponse {
  return {
    revision: 'rev-1',
    dataDir: 'D:/Workspaces/zevan-test',
    version: '0.3.0',
    repositoryUrl: 'https://github.com/lumeyore/zevan',
    freezeSessionTools: false,
    frozenPendingSessions: 0,
    resolvedLanguage: 'zh-CN',
    seenClientNames: [],
    autostart: { supported: true, enabled: false },
    config: {
      schemaVersion: 5,
      listen: '127.0.0.1:18765',
      adminToken: 'zv_adm_test',
      entryTokens: [],
      agents: {},
      idleStopMinutes: 15,
      sessionIdleMinutes: 30,
      toolNameBudget: 48,
      callLogRetentionDays: 30,
      callIdleTimeoutSec: 300,
      recordCallPayloads: true,
      freezeSessionTools: false,
      onDemandToolDiscovery: false,
      onDemandToolThreshold: 8,
      pinnedTools: [],
      language: 'zh-CN',
      closeToTray: true,
      autoCheckUpdates: false,
      skills: {
        defaultInstallMode: 'link',
        storeDir: null,
        gitExclude: true,
        maxVersionsPerSkill: 20,
      },
      remoteBackup: makeRemoteBackupConfig(),
    },
  };
}

function getReactProps<T extends Record<string, unknown>>(el: MiniElement | null): T {
  const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  expect(propsKey).toBeDefined();
  return (el as unknown as Record<string, T>)[propsKey as string];
}

function clickElement(el: MiniElement | null) {
  expect(el).not.toBeNull();
  const props = getReactProps<{ onClick?: () => void }>(el);
  props.onClick?.();
}

function changeInput(el: MiniElement | null, value: string) {
  expect(el).not.toBeNull();
  const props = getReactProps<{ onChange?: (e: { target: { value: string } }) => void }>(el);
  props.onChange?.({ target: { value } });
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('SettingsPage 5-section navigation and log clear opt-in', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    resetCacheProtectionState();
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  it('switches across all 5 left-nav sections and shows gateway save bar only when dirty', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    vi.spyOn(api, 'getSettings').mockResolvedValue(makeSettingsResponse());
    vi.spyOn(api, 'apiRequest').mockImplementation(async (path: string) => {
      if (path === '/cli/status') {
        return {
          skillId: 'zevan-cli',
          installedInLibrary: false,
          installedInUniversal: false,
          libraryPath: null,
          universalPath: null,
          installedVersion: null,
          builtinVersion: '0.3.0',
          upToDate: false,
        };
      }
      if (path === '/backup/remote/config') {
        return {
          enabled: false,
          provider: 'webdav',
          schedule: 'off',
          keepCount: 10,
          includeSkills: false,
          encrypt: true,
          redactSecrets: true,
          webdav: { url: '', username: '', basePath: '/zevan-backups' },
          s3: {
            endpoint: '',
            region: 'auto',
            bucket: '',
            prefix: 'zevan-backups/',
            accessKeyId: '',
            pathStyle: false,
          },
          github: { owner: '', repo: '', branch: 'main', path: 'zevan-backups' },
          hasPassword: false,
          hasSecretKey: false,
          hasToken: false,
          hasPassphrase: false,
        };
      }
      return { ok: true };
    });

    try {
      await act(async () => {
        root.render(createElement(SettingsPage, { refreshTrigger: 0, onSaved: () => {} }));
        await flushMicrotasks();
      });

      // Pinned full-bleed top bar above soft scroll canvas and centered max-w-[780px] content
      const layoutRoot = host.findFirst(
        (el) => el.getAttribute('data-settings-layout') === 'top-tabs',
      );
      expect(layoutRoot?.className).toContain('flex');
      expect(layoutRoot?.className).toContain('h-full');
      expect(layoutRoot?.className).toContain('min-h-0');
      expect(layoutRoot?.className).toContain('flex-col');
      expect(layoutRoot?.className).toContain('overflow-hidden');

      const pinnedBar = host.findFirst(
        (el) => el.getAttribute('data-settings-pinned-bar') === 'true',
      );
      expect(pinnedBar?.className).toContain('shrink-0');
      expect(pinnedBar?.className).toContain('h-[44px]');
      expect(pinnedBar?.className).toContain('justify-center');
      expect(pinnedBar?.className).toContain('border-b');

      const scrollport = host.findFirst(
        (el) => el.getAttribute('data-settings-scrollport') === 'true',
      );
      expect(scrollport?.className).toContain('overflow-y-auto');
      expect(scrollport?.className).toContain('bg-[var(--zv-canvas)]');

      const contentBox = host.findFirst(
        (el) => el.getAttribute('data-settings-content') === 'true',
      );
      expect(contentBox?.className).toContain('max-w-[780px]');

      const topTabBar = host.findFirst(
        (el) => el.getAttribute('data-settings-nav-layout') === 'top-tabs',
      );
      expect(topTabBar?.getAttribute('role')).toBe('tablist');
      expect(topTabBar?.className).not.toContain('md:flex-col');
      expect(topTabBar?.className).not.toContain('bg-card-subtle');
      expect(topTabBar?.className).not.toContain('rounded-');
      expect(topTabBar?.findAll((el) => el.tagName === 'SVG')).toHaveLength(0);
      expect(
        topTabBar
          ?.findFirst(
            (el) =>
              el.getAttribute('data-settings-nav') === 'general' &&
              el.getAttribute('aria-selected') === 'true',
          )
          ?.findFirst((el) => el.getAttribute('data-tab-indicator') === 'active'),
      ).not.toBeNull();

      // No redundant H2 section headings repeating the active tab name
      expect(host.findAll((el) => el.tagName === 'H2')).toHaveLength(0);

      // W1 12.5px semibold outside section labels sit above pure-white hairline cards across all 5 tabs
      const groupTitles = host.findAll(
        (el) => el.getAttribute('data-settings-group-title') === 'true',
      );
      expect(groupTitles.length).toBeGreaterThanOrEqual(10);
      for (const titleEl of groupTitles) {
        expect(titleEl.className).toContain('text-[13px]');
        expect(titleEl.className).toContain('font-semibold');
        expect(titleEl.className).toContain('tracking-[-0.01em]');
      }
      const dangerGroup = host.findFirst(
        (el) => el.getAttribute('data-settings-group') === 'danger',
      );
      expect(dangerGroup).not.toBeNull();
      expect(
        dangerGroup?.findFirst((el) => el.getAttribute('data-settings-group-card') === 'true')
          ?.className,
      ).toContain('border-destructive/30');

      const sections = ['general', 'gateway', 'skills', 'cli', 'backup'] as const;
      for (const id of sections) {
        const tab = host.findFirst((el) => el.getAttribute('data-settings-nav') === id);
        expect(tab).not.toBeNull();
        await act(async () => {
          clickElement(tab);
          await flushMicrotasks();
        });
        expect(tab?.getAttribute('aria-selected')).toBe('true');
        for (const panelId of sections) {
          const panel = host.findFirst(
            (el) => el.getAttribute('id') === `settings-panel-${panelId}`,
          );
          const isHidden = panel?.getAttribute('class')?.includes('hidden') ?? false;
          expect(isHidden).toBe(panelId !== id);
        }
      }

      // Deep-link prop change (e.g. settings.skills from Projects page) activates the Skills tab cleanly
      await act(async () => {
        root.render(
          createElement(SettingsPage, {
            refreshTrigger: 0,
            initialSection: 'skills',
            onSaved: () => {},
          }),
        );
        await flushMicrotasks();
      });
      expect(
        host
          .findFirst((el) => el.getAttribute('data-settings-nav') === 'skills')
          ?.getAttribute('aria-selected'),
      ).toBe('true');
      expect(
        host
          .findFirst((el) => el.getAttribute('id') === 'settings-panel-skills')
          ?.getAttribute('class'),
      ).not.toContain('hidden');

      // Gateway contextual save bar stays hidden when clean, appears on listen edit, hides on revert
      const gwTab = host.findFirst((el) => el.getAttribute('data-settings-nav') === 'gateway');
      await act(async () => {
        clickElement(gwTab);
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-testid') === 'gateway-save-bar'),
      ).toBeNull();

      const listenInput = host.findFirst(
        (el) => el.tagName === 'INPUT' && el.getAttribute('placeholder') === '127.0.0.1:18765',
      );
      await act(async () => {
        changeInput(listenInput, '127.0.0.1:24680');
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-testid') === 'gateway-save-bar'),
      ).not.toBeNull();

      const revertBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '还原',
      );
      await act(async () => {
        clickElement(revertBtn);
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-testid') === 'gateway-save-bar'),
      ).toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('defaults log clear resetStats checkbox to false and passes resetStats=true only when opted in', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    vi.spyOn(api, 'getSettings').mockResolvedValue(makeSettingsResponse());
    const apiSpy = vi.spyOn(api, 'apiRequest').mockImplementation(async (path: string) => {
      if (path === '/backup/remote/config') {
        return {
          enabled: false,
          provider: 'webdav',
          schedule: 'off',
          keepCount: 10,
          includeSkills: false,
          encrypt: true,
          redactSecrets: true,
          webdav: { url: '', username: '', basePath: '/zevan-backups' },
          s3: {
            endpoint: '',
            region: 'auto',
            bucket: '',
            prefix: 'zevan-backups/',
            accessKeyId: '',
            pathStyle: false,
          },
          github: { owner: '', repo: '', branch: 'main', path: 'zevan-backups' },
          hasPassword: false,
          hasSecretKey: false,
          hasToken: false,
          hasPassphrase: false,
        };
      }
      if (path.startsWith('/calls')) {
        return { ok: true, deleted: 12 };
      }
      return {};
    });

    try {
      await act(async () => {
        root.render(
          createElement(SettingsPage, {
            refreshTrigger: 0,
            initialSection: 'backup',
            onSaved: () => {},
          }),
        );
        await flushMicrotasks();
      });

      const openClearBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '清空',
      );
      await act(async () => {
        clickElement(openClearBtn);
      });

      const resetCheckbox = host.findFirst(
        (el) => el.getAttribute('id') === 'zevan-settings-clear-logs-reset-stats',
      );
      expect(resetCheckbox).not.toBeNull();
      expect(resetCheckbox?.getAttribute('aria-checked')).toBe('false');

      // Confirm with default unchecked state -> DELETE /calls without resetStats
      const confirmBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '清空日志',
      );
      await act(async () => {
        clickElement(confirmBtn);
        await flushMicrotasks();
      });
      expect(apiSpy).toHaveBeenCalledWith('/calls', { method: 'DELETE' });

      // Re-open, opt in to resetStats, confirm -> DELETE /calls?resetStats=true
      await act(async () => {
        clickElement(openClearBtn);
      });
      const resetCheckbox2 = host.findFirst(
        (el) => el.getAttribute('id') === 'zevan-settings-clear-logs-reset-stats',
      );
      expect(resetCheckbox2?.getAttribute('aria-checked')).toBe('false');
      await act(async () => {
        clickElement(resetCheckbox2);
      });
      expect(resetCheckbox2?.getAttribute('aria-checked')).toBe('true');

      const confirmBtn2 = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '清空日志',
      );
      await act(async () => {
        clickElement(confirmBtn2);
        await flushMicrotasks();
      });
      expect(apiSpy).toHaveBeenCalledWith('/calls?resetStats=true', { method: 'DELETE' });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
