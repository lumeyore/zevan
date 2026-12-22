import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsCliSection } from '@/components/settings/settings-cli-section';
import * as api from '@/lib/api';
import { resetCacheProtectionState } from '@/lib/cache-protection';
import { clearPageCache, readPageCache, writePageCache } from '@/lib/page-cache';
import * as pinnedApi from '@/lib/pinned-tools-api';
import { appToast } from '@/lib/toast';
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

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('SettingsPage CLI & AI, session sync, and pin cache invalidation', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    resetCacheProtectionState();
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  it('handles CLI PATH install/uninstall via Tauri invoke and built-in zevan-cli skill install', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === 'get_cli_path_status') {
        return {
          binaryFound: true,
          binaryPath: 'C:\\Program Files\\Zevan\\zevan.exe',
          inPath: false,
        };
      }
      if (cmd === 'install_cli_to_path') {
        return {
          binaryFound: true,
          binaryPath: 'C:\\Program Files\\Zevan\\zevan.exe',
          inPath: true,
        };
      }
      if (cmd === 'uninstall_cli_from_path') {
        return {
          binaryFound: true,
          binaryPath: 'C:\\Program Files\\Zevan\\zevan.exe',
          inPath: false,
        };
      }
      return null;
    });
    (window as unknown as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke: invokeMock } };

    const apiSpy = vi
      .spyOn(api, 'apiRequest')
      .mockImplementation(async (path: string, init?: RequestInit) => {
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
        if (path === '/cli/install-skill' && init?.method === 'POST') {
          return {
            skillId: 'zevan-cli',
            installedInLibrary: true,
            installedInUniversal: true,
            libraryPath: 'D:/skills/zevan-cli/SKILL.md',
            universalPath: '/mock/universal/zevan-cli/SKILL.md',
            installedVersion: '0.3.0',
            builtinVersion: '0.3.0',
            upToDate: true,
            installedTargets: [
              {
                targetId: 'shared',
                displayName: 'Shared',
                path: '/mock/universal/zevan-cli/SKILL.md',
              },
              {
                targetId: 'claude-code',
                displayName: 'Claude Code',
                path: '/mock/.claude/skills/zevan-cli/SKILL.md',
              },
            ],
            missingDedicatedTargets: [],
          };
        }
        return {};
      });
    const onSaved = vi.fn();

    try {
      await act(async () => {
        root.render(createElement(SettingsCliSection, { refreshTrigger: 0, onSaved }));
        await flushMicrotasks();
      });

      expect(invokeMock).toHaveBeenCalledWith('get_cli_path_status');
      expect(host.textContent).toContain('未加入 PATH');
      expect(host.textContent).toContain('zevan.exe');
      expect(host.textContent).not.toContain('AI 安全边界');
      expect(host.textContent).not.toContain('zevan guide');

      // Add CLI to PATH
      const addPathBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('加入 PATH'),
      );
      await act(async () => {
        clickElement(addPathBtn);
        await flushMicrotasks();
      });
      expect(invokeMock).toHaveBeenCalledWith('install_cli_to_path');
      expect(host.textContent).toContain('已加入 PATH');
      expect(host.textContent).toContain('复制验证命令');

      // Remove CLI from PATH
      const removePathBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('移出 PATH'),
      );
      await act(async () => {
        clickElement(removePathBtn);
        await flushMicrotasks();
      });
      expect(invokeMock).toHaveBeenCalledWith('uninstall_cli_from_path');
      expect(host.textContent).toContain('未加入 PATH');

      // Install built-in zevan-cli skill
      const installSkillBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('安装技能'),
      );
      await act(async () => {
        clickElement(installSkillBtn);
        await flushMicrotasks();
      });
      expect(apiSpy).toHaveBeenCalledWith('/cli/install-skill', { method: 'POST' });
      expect(host.textContent).toContain('已安装');
      expect(host.textContent).toContain('通用目录');
      expect(host.textContent).toContain('Claude Code');
      expect(host.textContent).toContain('重新同步');
      expect(onSaved).toHaveBeenCalledTimes(1);
    } finally {
      delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('tracks dirty state, saves freezeSessionTools, and syncs pending sessions', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const base1 = makeSettingsResponse();
    const res1: api.SettingsResponse = {
      ...base1,
      freezeSessionTools: true,
      frozenPendingSessions: 2,
      config: { ...base1.config, freezeSessionTools: true },
    };
    const res2: api.SettingsResponse = {
      ...base1,
      freezeSessionTools: false,
      frozenPendingSessions: 0,
      config: { ...base1.config, freezeSessionTools: false },
    };
    const getSettingsSpy = vi
      .spyOn(api, 'getSettings')
      .mockResolvedValueOnce(res1)
      .mockResolvedValueOnce(res2);
    const updateSettingsSpy = vi.spyOn(api, 'updateSettings').mockResolvedValueOnce({
      ok: true,
      revision: 'rev-2',
      restartRequired: false,
      resolvedLanguage: 'zh-CN',
    });
    const syncSpy = vi.spyOn(api, 'syncSessionTools').mockResolvedValueOnce({ synced: 2 });
    const toastSpy = vi.spyOn(appToast, 'success');
    const onSaved = vi.fn();
    const onDirtyChange = vi.fn();

    try {
      await act(async () => {
        root.render(
          createElement(SettingsPage, {
            refreshTrigger: 0,
            initialSection: 'gateway',
            onSaved,
            onDirtyChange,
          }),
        );
        await flushMicrotasks();
      });

      expect(getSettingsSpy).toHaveBeenCalledTimes(1);
      const syncBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && (el.textContent || '').includes('同步 (2)'),
      );
      expect(syncBtn).not.toBeNull();
      expect(syncBtn?.getAttribute('class') || '').toContain('rounded-lg');
      expect(syncBtn?.getAttribute('class') || '').not.toContain('rounded-full');

      await act(async () => {
        clickElement(syncBtn);
        await flushMicrotasks();
      });

      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(toastSpy).toHaveBeenCalledWith('已同步 2 个进行中的对话');
      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(host.textContent).not.toContain('同步 (');

      const freezeSwitch = host.findFirst((el) => el.getAttribute('aria-label') === '前缀缓存保护');
      expect(freezeSwitch).not.toBeNull();
      await act(async () => {
        clickElement(freezeSwitch);
      });
      expect(onDirtyChange).toHaveBeenLastCalledWith(1);

      const saveBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && (el.textContent || '').trim() === '保存',
      );
      expect(saveBtn).not.toBeNull();
      await act(async () => {
        clickElement(saveBtn);
        await flushMicrotasks();
      });

      expect(updateSettingsSpy).toHaveBeenCalledTimes(1);
      expect(updateSettingsSpy.mock.calls[0]?.[0].config).toMatchObject({
        listen: '127.0.0.1:18765',
        callLogRetentionDays: 30,
        recordCallPayloads: true,
        freezeSessionTools: false,
        idleStopMinutes: 15,
        sessionIdleMinutes: 30,
        toolNameBudget: 48,
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('invalidates settings:data cache on global pin writes and avoids stale revision on immediate SettingsPage write', async () => {
    vi.spyOn(api, 'sendJson').mockResolvedValue({ project: null, pinnedTools: ['gh__search'] });
    const base = makeSettingsResponse();
    writePageCache('settings:data', { ...base, revision: 'rev-1' });

    await pinnedApi.updatePinnedTools({ project: 'alpha', pinnedTools: ['gh__search'] });
    expect(readPageCache<api.SettingsResponse>('settings:data')?.revision).toBe('rev-1');

    await pinnedApi.updatePinnedTools({ project: null, pinnedTools: ['gh__search'] });
    expect(readPageCache<api.SettingsResponse>('settings:data')).toBeUndefined();

    let resolveReload!: (res: api.SettingsResponse) => void;
    const reloadPromise = new Promise<api.SettingsResponse>((resolve) => {
      resolveReload = resolve;
    });
    const rev1: api.SettingsResponse = {
      ...base,
      revision: 'rev-1',
      config: { ...base.config, onDemandToolDiscovery: true },
    };
    const rev2: api.SettingsResponse = {
      ...base,
      revision: 'rev-2',
      config: { ...base.config, onDemandToolDiscovery: true, pinnedTools: ['gh__search'] },
    };
    const getSettingsSpy = vi
      .spyOn(api, 'getSettings')
      .mockResolvedValueOnce(rev1)
      .mockReturnValueOnce(reloadPromise)
      .mockResolvedValueOnce(rev2);
    vi.spyOn(pinnedApi, 'fetchPinRecommendations').mockResolvedValue({
      project: null,
      totalCalls30d: 10,
      baseAlwaysExposedCalls30d: 0,
      baseExposedTools: 0,
      baseEstimatedTokens: 0,
      maxExposedTools: 24,
      maxRecommendedPins: 15,
      currentPinnedTools: [],
      candidates: [
        {
          toolId: 'gh__search',
          upstream: 'gh',
          toolName: 'search',
          calls30d: 10,
          estimatedTokens: 300,
          currentlyPinned: false,
          recommended: true,
        },
      ],
    });
    const updateSettingsSpy = vi.spyOn(api, 'updateSettings').mockResolvedValueOnce({
      ok: true,
      revision: 'rev-3',
      restartRequired: false,
      resolvedLanguage: 'zh-CN',
    });

    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      await act(async () => {
        root.render(
          createElement(SettingsPage, {
            refreshTrigger: 0,
            initialSection: 'gateway',
            onSaved: () => {},
          }),
        );
        await flushMicrotasks();
      });

      await import('@/components/pin-tools-dialog');
      const pinTrigger = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('置顶常用'),
      );
      expect(pinTrigger).not.toBeNull();
      await act(async () => {
        clickElement(pinTrigger);
        await flushMicrotasks();
      });

      const savePinsBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('保存置顶'),
      );
      expect(savePinsBtn).not.toBeNull();
      await act(async () => {
        clickElement(savePinsBtn);
        await flushMicrotasks();
      });

      const generalTab = host.findFirst((el) => el.getAttribute('data-settings-nav') === 'general');
      await act(async () => {
        clickElement(generalTab);
      });

      const closeToTraySwitch = host.findFirst(
        (el) => el.getAttribute('aria-label') === '关闭窗口时最小化到系统托盘',
      );
      expect(closeToTraySwitch).not.toBeNull();
      await act(async () => {
        clickElement(closeToTraySwitch);
        await flushMicrotasks();
      });

      expect(getSettingsSpy).toHaveBeenCalledTimes(3);
      expect(updateSettingsSpy).toHaveBeenCalledWith(
        expect.objectContaining({ revision: 'rev-2' }),
      );
      resolveReload(rev2);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
