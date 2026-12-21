import { act, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { TooltipProvider } from '@/components/motion/tooltip';
import { getMintEmeraldPalette } from '@/components/overview/mint-emerald-palette';
import type { SettingsResponse } from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import {
  DEFAULT_THEME_PALETTE,
  normalizeThemePalette,
  STORAGE_PALETTE_KEY,
  THEME_PALETTES,
  ThemeProvider,
} from '@/lib/theme';
import { SettingsPage } from '@/pages/settings-page';
import { SkillsTabs } from '@/pages/skills/SkillsTabs';
import { makeRemoteBackupConfig } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const MOCK_SETTINGS_RESPONSE: SettingsResponse = {
  version: '0.3.0',
  repositoryUrl: 'https://github.com/lumeyore/zevan',
  dataDir: 'D:/Workspaces/demo/.zevan',
  revision: '1',
  resolvedLanguage: 'zh-CN',
  freezeSessionTools: false,
  frozenPendingSessions: 0,
  seenClientNames: [],
  autostart: { supported: true, enabled: false },
  config: {
    schemaVersion: 2,
    listen: '127.0.0.1:18765',
    adminToken: 'zv_adm_test',
    entryTokens: [],
    agents: {},
    toolNameBudget: 64,
    idleStopMinutes: 10,
    sessionIdleMinutes: 30,
    callLogRetentionDays: 30,
    callIdleTimeoutSec: 300,
    recordCallPayloads: true,
    closeToTray: true,
    autoCheckUpdates: false,
    freezeSessionTools: false,
    onDemandToolDiscovery: false,
    onDemandToolThreshold: 8,
    language: 'system',
    skills: {
      defaultInstallMode: 'link',
      storeDir: null,
      gitExclude: true,
      maxVersionsPerSkill: 20,
    },
    remoteBackup: makeRemoteBackupConfig(),
  },
};

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    getSettings: vi.fn(async () => MOCK_SETTINGS_RESPONSE),
  };
});

const TooltipRoot = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

function byAttr(root: MiniElement, attr: string, value: string): MiniElement | null {
  return root.findFirst((el) => el.getAttribute(attr) === value);
}

describe('4-palette theme system, Settings palette picker, and active tab counter highlight', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    clearPageCache();
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('defaults to mono and normalizes valid and invalid palette names', () => {
    expect(DEFAULT_THEME_PALETTE).toBe('mono');
    expect(THEME_PALETTES).toEqual(['mono', 'teal', 'ocean', 'indigo']);
    expect(normalizeThemePalette(null)).toBe('mono');
    expect(normalizeThemePalette('')).toBe('mono');
    expect(normalizeThemePalette('amber')).toBe('mono');
    expect(normalizeThemePalette('unknown')).toBe('mono');
    for (const p of THEME_PALETTES) {
      expect(normalizeThemePalette(p)).toBe(p);
    }
  });

  it('mounts the 4-palette picker directly below Theme in Settings General tab and updates dataset.palette', async () => {
    const env = installMiniDom({ storageInit: {} });
    cleanups.push(env.cleanup);
    const host = env.doc.createElement('div');
    env.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
            <ThemeProvider>
              <TooltipRoot delay={0}>
                <SettingsPage refreshTrigger={0} onSaved={() => {}} />
              </TooltipRoot>
            </ThemeProvider>
          </LocaleProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      const generalPanel = byAttr(host, 'id', 'settings-panel-general');
      expect(generalPanel).not.toBeNull();
      expect(generalPanel?.getAttribute('hidden')).toBeNull();
      expect(generalPanel?.className).toContain('block');

      const preferencesCard = generalPanel?.findFirst(
        (el) => el.getAttribute('data-settings-group-card') === 'true',
      );
      expect(preferencesCard).not.toBeNull();
      const rowKeys = (preferencesCard?.childNodes ?? [])
        .map((child) => (child as MiniElement).getAttribute?.('data-settings-row'))
        .filter((v): v is string => Boolean(v));
      expect(rowKeys.slice(0, 3)).toEqual(['theme', 'palette', 'language']);

      const picker = byAttr(generalPanel as MiniElement, 'data-palette-picker', 'true');
      expect(picker).not.toBeNull();
      expect(picker?.textContent).toContain('极简黑白');
      expect(picker?.textContent).toContain('青绿');
      expect(picker?.textContent).toContain('晴海蓝');
      expect(picker?.textContent).toContain('暮雾靛');
      expect(env.doc.documentElement.dataset.palette).toBe('mono');
      expect(byAttr(host, 'data-palette-option', 'mono')?.getAttribute('aria-checked')).toBe(
        'true',
      );

      for (const next of ['teal', 'ocean', 'indigo', 'mono'] as const) {
        const option = byAttr(generalPanel as MiniElement, 'data-palette-option', next);
        expect(option).not.toBeNull();
        await act(async () => {
          option?.click();
        });
        expect(env.doc.documentElement.dataset.palette).toBe(next);
        expect(env.doc.documentElement.getAttribute('data-palette')).toBe(next);
        expect(localStorage.getItem(STORAGE_PALETTE_KEY)).toBe(next);
        expect(byAttr(host, 'data-palette-option', next)?.getAttribute('aria-checked')).toBe(
          'true',
        );
      }
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('highlights active tab counter text in SkillsTabs and keeps inactive tab counts muted', async () => {
    const env = installMiniDom({ storageInit: {} });
    cleanups.push(env.cleanup);
    const host = env.doc.createElement('div');
    env.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
            <SkillsTabs
              subView="library"
              libraryLoadedCount={80}
              localLoadedCount={62}
              switchSubView={() => {}}
            />
          </LocaleProvider>,
        );
      });

      const libTab = byAttr(host, 'data-skills-tab', 'library');
      const localTab = byAttr(host, 'data-skills-tab', 'local');
      const libCount = byAttr(host, 'data-skills-tab-count', 'library');
      const localCount = byAttr(host, 'data-skills-tab-count', 'local');
      expect(libTab?.getAttribute('aria-selected')).toBe('true');
      expect(localTab?.getAttribute('aria-selected')).toBe('false');
      expect(libCount?.className).toContain('zv-tab-count');
      expect(libCount?.className).not.toContain('text-ink-3');
      expect(localCount?.className).toContain('zv-tab-count');

      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
            <SkillsTabs
              subView="local"
              libraryLoadedCount={80}
              localLoadedCount={62}
              switchSubView={() => {}}
            />
          </LocaleProvider>,
        );
      });

      const libTabAfter = byAttr(host, 'data-skills-tab', 'library');
      const localTabAfter = byAttr(host, 'data-skills-tab', 'local');
      const localCountAfter = byAttr(host, 'data-skills-tab-count', 'local');
      expect(libTabAfter?.getAttribute('aria-selected')).toBe('false');
      expect(localTabAfter?.getAttribute('aria-selected')).toBe('true');
      expect(localCountAfter?.className).toContain('zv-tab-count');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('exposes group styling on shared TabsTrigger so nested counters inherit active tab emphasis', async () => {
    const env = installMiniDom({ storageInit: {} });
    cleanups.push(env.cleanup);
    const host = env.doc.createElement('div');
    env.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      await act(async () => {
        root.render(
          <Tabs value="services" variant="underline">
            <TabsList>
              <TabsTrigger value="services" data-test-tab="services">
                MCP (3)
              </TabsTrigger>
              <TabsTrigger value="skills" data-test-tab="skills">
                技能 (29)
              </TabsTrigger>
            </TabsList>
          </Tabs>,
        );
      });

      const activeTab = byAttr(host, 'data-test-tab', 'services');
      const inactiveTab = byAttr(host, 'data-test-tab', 'skills');
      expect(activeTab?.className).toContain('group');
      expect(activeTab?.className).toContain('text-[var(--zv-active-tab-fg)]');
      expect(inactiveTab?.className).toContain('text-muted-foreground');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('keeps Call Stats chart palettes decoupled from UI palettes and adaptive only to light and dark modes', () => {
    const light = getMintEmeraldPalette(false);
    const dark = getMintEmeraldPalette(true);
    expect(light.barOk).toBe('#34d399');
    expect(light.barPeak).toBe('#10b981');
    expect(light.barError).toBe('#fb923c');
    expect(light.lineStroke).toBe('#10b981');
    expect(light.leaderboardRanks).toEqual(['#10b981', '#34d399', '#34d399', '#34d399', '#34d399']);
    expect(light.capacitySegments).toEqual(['#10b981', '#38bdf8', '#818cf8', '#fbbf24', '#cbd5e1']);

    expect(dark.barOk).toBe('#1e9e76');
    expect(dark.barPeak).toBe('#34d399');
    expect(dark.barError).toBe('#fb923c');
    expect(dark.lineStroke).toBe('#34d399');
    expect(dark.leaderboardRanks).toEqual(['#34d399', '#1e9e76', '#1e9e76', '#1e9e76', '#1e9e76']);
    expect(dark.capacitySegments).toEqual(['#34d399', '#38bdf8', '#818cf8', '#fbbf24', '#4b5563']);
  });
});
