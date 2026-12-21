import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsRemoteBackupCard } from '@/components/settings/settings-remote-backup-card';
import * as api from '@/lib/api';
import {
  buildRemoteBackupUpdatePayload,
  buildRemotePolicyUpdatePayload,
  parseGithubRepoSlug,
  type RemoteBackupConfigView,
  toRemoteBackupFormDraft,
} from '@/lib/settings-v3-api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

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

function makeRemoteConfig(overrides: Partial<RemoteBackupConfigView> = {}): RemoteBackupConfigView {
  return {
    enabled: true,
    provider: 's3',
    schedule: 'daily',
    keepCount: 10,
    includeSkills: true,
    encrypt: true,
    redactSecrets: true,
    webdav: {
      url: 'https://dav.example.com/dav/',
      username: 'alice',
      basePath: '/zevan-backups',
    },
    s3: {
      endpoint: 'https://r2.example.com',
      region: 'auto',
      bucket: 'zevan-vault',
      prefix: 'zevan-backups/',
      accessKeyId: 'AKIAEXAMPLE',
      pathStyle: false,
    },
    github: {
      owner: 'alice',
      repo: 'zevan-private-bak',
      branch: 'main',
      path: 'zevan-backups',
    },
    lastBackupAt: null,
    lastBackupError: null,
    hasPassword: true,
    hasSecretKey: true,
    hasToken: true,
    hasPassphrase: true,
    ...overrides,
  };
}

function getReactProps<T extends Record<string, unknown>>(el: MiniElement | null): T {
  const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  expect(propsKey).toBeDefined();
  return (el as unknown as Record<string, T>)[propsKey as string];
}

function clickElement(el: MiniElement | null) {
  expect(el).not.toBeNull();
  getReactProps<{ onClick?: () => void }>(el).onClick?.();
}

function changeInput(el: MiniElement | null, value: string) {
  expect(el).not.toBeNull();
  getReactProps<{ onChange?: (e: { target: { value: string } }) => void }>(el).onChange?.({
    target: { value },
  });
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('Remote backup payload secret preservation helpers', () => {
  it('omits blank secrets by default and sends empty string only when explicitly cleared', () => {
    const cfg = makeRemoteConfig();
    const draft = toRemoteBackupFormDraft(cfg);

    const unchangedPayload = buildRemoteBackupUpdatePayload(draft, true);
    expect('password' in unchangedPayload).toBe(false);
    expect('secretKey' in unchangedPayload).toBe(false);
    expect('token' in unchangedPayload).toBe(false);
    expect('passphrase' in unchangedPayload).toBe(false);

    const clearedAndUpdated = buildRemoteBackupUpdatePayload(
      {
        ...draft,
        clearSecretKey: true,
        tokenInput: 'ghp_new_pat',
      },
      true,
    );
    expect(clearedAndUpdated.secretKey).toBe('');
    expect(clearedAndUpdated.token).toBe('ghp_new_pat');
    expect('password' in clearedAndUpdated).toBe(false);
    expect('passphrase' in clearedAndUpdated).toBe(false);

    const policyPayload = buildRemotePolicyUpdatePayload(cfg, {
      schedule: 'weekly',
      keepCount: 20,
    });
    expect(policyPayload.schedule).toBe('weekly');
    expect(policyPayload.keepCount).toBe(20);
    expect('secretKey' in policyPayload).toBe(false);
    expect('passphrase' in policyPayload).toBe(false);
  });

  it('parses owner/repo slugs cleanly including full GitHub URLs', () => {
    expect(parseGithubRepoSlug('alice/zevan-bak')).toEqual({ owner: 'alice', repo: 'zevan-bak' });
    expect(parseGithubRepoSlug('https://github.com/alice/zevan-bak.git')).toEqual({
      owner: 'alice',
      repo: 'zevan-bak',
    });
    expect(parseGithubRepoSlug('only-owner')).toEqual({ owner: 'only-owner', repo: '' });
  });
});

describe('SettingsRemoteBackupCard 3-backend switching, upload, and restore confirm dialog', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  it('switches across WebDAV / S3 / GitHub forms and preserves existing secrets on save', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const initialCfg = makeRemoteConfig({ provider: 'webdav' });
    const capturedPutBodies: Array<Record<string, unknown>> = [];

    vi.spyOn(api, 'apiRequest').mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/backup/remote/config' && (!init?.method || init.method === 'GET')) {
        return initialCfg;
      }
      if (path === '/backup/remote/snapshots') {
        return { provider: initialCfg.provider, snapshots: [] };
      }
      if (path === '/backup/remote/config' && init?.method === 'PUT') {
        capturedPutBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return makeRemoteConfig({
          provider: 'github',
          github: { owner: 'lumeyore', repo: 'zevan-vault', branch: 'main', path: 'zevan-backups' },
        });
      }
      return {};
    });

    try {
      await act(async () => {
        root.render(
          createElement(SettingsRemoteBackupCard, { refreshTrigger: 0, onRestored: () => {} }),
        );
        await flushMicrotasks();
      });

      const cfgBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '配置',
      );
      await act(async () => {
        clickElement(cfgBtn);
      });

      // WebDAV fields shown initially with saved-secret placeholder
      const davPassInput = host.findFirst((el) => el.getAttribute('id') === 'rb-webdav-pass');
      expect(davPassInput?.getAttribute('placeholder')).toContain('留空');

      // Switch to S3
      const s3Radio = host.findFirst((el) => el.getAttribute('data-remote-provider') === 's3');
      await act(async () => {
        clickElement(s3Radio);
      });
      expect(host.findFirst((el) => el.getAttribute('id') === 'rb-s3-endpoint')).not.toBeNull();
      expect(host.findFirst((el) => el.getAttribute('id') === 'rb-s3-path-style')).not.toBeNull();

      // Switch to GitHub and edit repo without touching PAT or passphrase
      const ghRadio = host.findFirst((el) => el.getAttribute('data-remote-provider') === 'github');
      await act(async () => {
        clickElement(ghRadio);
      });
      expect(host.textContent).toContain('公开仓库');
      const ghRepoInput = host.findFirst((el) => el.getAttribute('id') === 'rb-gh-repo');
      await act(async () => {
        changeInput(ghRepoInput, 'lumeyore/zevan-vault');
      });

      const saveBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '保存配置',
      );
      await act(async () => {
        clickElement(saveBtn);
        await flushMicrotasks();
      });

      expect(capturedPutBodies).toHaveLength(1);
      const capturedPutBody = capturedPutBodies[0];
      expect(capturedPutBody.provider).toBe('github');
      expect(capturedPutBody.github).toEqual({
        owner: 'lumeyore',
        repo: 'zevan-vault',
        branch: 'main',
        path: 'zevan-backups',
      });
      // Untouched blank secret inputs must never be sent as empty strings
      expect('token' in capturedPutBody).toBe(false);
      expect('passphrase' in capturedPutBody).toBe(false);
      expect('password' in capturedPutBody).toBe(false);
      expect('secretKey' in capturedPutBody).toBe(false);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('uploads a snapshot and executes restore through ConfirmDialog with emergency backup warning', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const cfg = makeRemoteConfig({ provider: 's3', hasPassphrase: false });
    const uploadedSnap = {
      name: 'zevan-backup-20261214-120000-workstation-skills.zevan-backup.enc',
      createdAt: '2026-12-14T12:00:00Z',
      host: 'workstation',
      sizeBytes: 32768,
      encrypted: true,
      includeSkills: true,
      provider: 's3' as const,
    };

    const restorePayloads: Array<Record<string, unknown>> = [];
    const apiSpy = vi
      .spyOn(api, 'apiRequest')
      .mockImplementation(async (path: string, init?: RequestInit) => {
        if (path === '/backup/remote/config') return cfg;
        if (path === '/backup/remote/snapshots') {
          return { provider: 's3', snapshots: [] };
        }
        if (path === '/backup/remote/upload' && init?.method === 'POST') {
          return { ok: true, snapshot: uploadedSnap, pruned: [] };
        }
        if (path === '/backup/remote/restore' && init?.method === 'POST') {
          restorePayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return {
            ok: true,
            snapshotName: uploadedSnap.name,
            emergencyBackupPath: 'backups/pre-remote-restore-20261214-120500.json',
            importResult: {
              backupDir: 'backups',
              global: { added: [], overwritten: [], skipped: [] },
              projects: { added: [], overwritten: [], skipped: [] },
              projectUpstreams: { added: [], overwritten: [], skipped: [] },
            },
          };
        }
        return {};
      });
    const onRestored = vi.fn();

    try {
      await act(async () => {
        root.render(createElement(SettingsRemoteBackupCard, { refreshTrigger: 0, onRestored }));
        await flushMicrotasks();
      });

      // Upload snapshot
      const backupNowBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('立即备份'),
      );
      await act(async () => {
        clickElement(backupNowBtn);
        await flushMicrotasks();
      });
      expect(apiSpy).toHaveBeenCalledWith('/backup/remote/upload', {
        method: 'POST',
        body: undefined,
      });
      expect(host.textContent).toContain('workstation');

      // Open restore confirm dialog
      const restoreBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '恢复',
      );
      await act(async () => {
        clickElement(restoreBtn);
      });
      expect(host.textContent).toContain('自动备份本机当前配置');

      // Attempting restore without passphrase when hasPassphrase=false shows inline validation error
      const confirmRestoreBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '恢复快照',
      );
      await act(async () => {
        clickElement(confirmRestoreBtn);
      });
      expect(restorePayloads.length).toBe(0);
      expect(host.textContent).toContain('请先输入解密口令');

      // Provide passphrase and confirm restore
      const passInput = host.findFirst((el) => el.getAttribute('id') === 'rb-restore-passphrase');
      await act(async () => {
        changeInput(passInput, 'my-secret-passphrase');
      });
      await act(async () => {
        clickElement(confirmRestoreBtn);
        await flushMicrotasks();
      });

      expect(restorePayloads).toEqual([
        {
          name: uploadedSnap.name,
          mode: 'overwrite',
          passphrase: 'my-secret-passphrase',
        },
      ]);
      expect(onRestored).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('toggles auto-sync on change, switches daily/weekly/interval schedule controls, persists wire fields, and renders live status strip', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    let currentCfg: RemoteBackupConfigView = makeRemoteConfig({
      provider: 's3',
      schedule: 'off',
      autoSyncEnabled: false,
      autoSyncDebounceMinutes: 5,
      scheduleEnabled: false,
      scheduleKind: 'daily',
      scheduleTime: '02:00',
      scheduleWeekday: 7,
      scheduleIntervalHours: 12,
      lastSyncAt: '2026-12-14T10:30:00Z',
      lastSyncTrigger: 'auto',
      lastSyncStatus: 'ok',
      nextScheduledAt: '2026-12-15T02:00:00Z',
    });
    const putPayloads: Array<Record<string, unknown>> = [];

    vi.spyOn(api, 'apiRequest').mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/backup/remote/config' && (!init?.method || init.method === 'GET')) {
        return currentCfg;
      }
      if (path === '/backup/remote/config' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        putPayloads.push(body);
        currentCfg = {
          ...currentCfg,
          ...(body as Partial<RemoteBackupConfigView>),
        };
        return currentCfg;
      }
      if (path === '/backup/remote/snapshots') {
        return { provider: 's3', snapshots: [] };
      }
      return {};
    });

    try {
      await act(async () => {
        root.render(
          createElement(SettingsRemoteBackupCard, { refreshTrigger: 0, onRestored: () => {} }),
        );
        await flushMicrotasks();
      });

      // Initially both switches off: inline sub-controls hidden, status strip shows last auto sync
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-auto-sync-controls') === 'true'),
      ).toBeNull();
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-schedule-controls') === 'true'),
      ).toBeNull();
      const statusStrip = host.findFirst(
        (el) => el.getAttribute('data-backup-status-strip') === 'true',
      );
      expect(statusStrip?.textContent).toContain('上次备份');
      expect(statusStrip?.textContent).toContain('自动');
      expect(statusStrip?.textContent).not.toContain('上次同步');

      // Toggle Auto-Sync switch ON -> saves autoSyncEnabled=true and reveals debounce controls
      const autoSwitchBtn = host
        .findFirst((el) => el.getAttribute('data-backup-auto-sync-switch') === 'true')
        ?.findFirst((el) => el.getAttribute('role') === 'switch');
      await act(async () => {
        clickElement(autoSwitchBtn ?? null);
        await flushMicrotasks();
      });
      expect(putPayloads[0]?.autoSyncEnabled).toBe(true);
      expect(putPayloads[0]?.autoSyncDebounceMinutes).toBe(5);
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-auto-sync-controls') === 'true'),
      ).not.toBeNull();

      // Toggle Scheduled Sync switch ON -> saves scheduleEnabled=true and reveals daily time input
      const schedSwitchBtn = host
        .findFirst((el) => el.getAttribute('data-backup-schedule-switch') === 'true')
        ?.findFirst((el) => el.getAttribute('role') === 'switch');
      await act(async () => {
        clickElement(schedSwitchBtn ?? null);
        await flushMicrotasks();
      });
      expect(putPayloads[1]?.scheduleEnabled).toBe(true);
      expect(putPayloads[1]?.scheduleKind).toBe('daily');
      expect(putPayloads[1]?.scheduleTime).toBe('02:00');
      const timeInput = host.findFirst(
        (el) => el.getAttribute('data-backup-schedule-time') === 'true',
      );
      expect(timeInput).not.toBeNull();
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-schedule-weekday') === 'true'),
      ).toBeNull();

      // Edit scheduleTime via <input type="time"> -> persists HH:MM
      await act(async () => {
        changeInput(timeInput, '03:30');
        await flushMicrotasks();
      });
      expect(putPayloads[2]?.scheduleTime).toBe('03:30');

      // Re-render with weekly & interval shapes to verify conditional weekday vs interval controls
      currentCfg = { ...currentCfg, scheduleKind: 'weekly', scheduleWeekday: 3 };
      await act(async () => {
        root.render(
          createElement(SettingsRemoteBackupCard, { refreshTrigger: 1, onRestored: () => {} }),
        );
        await flushMicrotasks();
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-schedule-weekday') === 'true'),
      ).not.toBeNull();
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-schedule-time') === 'true'),
      ).not.toBeNull();

      currentCfg = { ...currentCfg, scheduleKind: 'interval', scheduleIntervalHours: 6 };
      await act(async () => {
        root.render(
          createElement(SettingsRemoteBackupCard, { refreshTrigger: 2, onRestored: () => {} }),
        );
        await flushMicrotasks();
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-schedule-interval') === 'true'),
      ).not.toBeNull();
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-schedule-time') === 'true'),
      ).toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('tests draft connection statelessly without PUT and leaves saved config untouched on cancel', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const savedCfg = makeRemoteConfig({ provider: 'webdav' });
    const putCalls: unknown[] = [];
    const testBodies: Array<Record<string, unknown>> = [];

    vi.spyOn(api, 'apiRequest').mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/backup/remote/config' && (!init?.method || init.method === 'GET')) {
        return savedCfg;
      }
      if (path === '/backup/remote/snapshots') {
        return { provider: savedCfg.provider, snapshots: [] };
      }
      if (path === '/backup/remote/config' && init?.method === 'PUT') {
        putCalls.push(init.body);
        return savedCfg;
      }
      if (path === '/backup/remote/test' && init?.method === 'POST') {
        expect(init.body).toBeDefined();
        testBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        throw new Error('401 Unauthorized');
      }
      return {};
    });

    try {
      await act(async () => {
        root.render(
          createElement(SettingsRemoteBackupCard, { refreshTrigger: 0, onRestored: () => {} }),
        );
        await flushMicrotasks();
      });

      const cfgBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '配置',
      );
      await act(async () => {
        clickElement(cfgBtn);
      });

      const urlInput = host.findFirst((el) => el.getAttribute('id') === 'rb-webdav-url');
      await act(async () => {
        changeInput(urlInput, 'https://bad-dav.example.com/dav/');
      });

      const testBtn = host.findFirst((el) => el.getAttribute('data-remote-test-btn') === 'true');
      await act(async () => {
        clickElement(testBtn);
        await flushMicrotasks();
      });

      expect(putCalls).toHaveLength(0);
      expect(testBodies).toHaveLength(1);
      expect((testBodies[0].webdav as { url: string }).url).toBe(
        'https://bad-dav.example.com/dav/',
      );
      expect(host.textContent).toContain('401 Unauthorized');

      // Cancelling discards the failed draft and preserves the saved summary
      const cancelBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '取消',
      );
      await act(async () => {
        clickElement(cancelBtn);
      });
      expect(putCalls).toHaveLength(0);
      expect(host.textContent).toContain('https://dav.example.com/dav/zevan-backups');
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
