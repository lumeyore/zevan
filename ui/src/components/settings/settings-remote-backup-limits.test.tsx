import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsRemoteBackupCard } from '@/components/settings/settings-remote-backup-card';
import * as api from '@/lib/api';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import {
  buildRemoteBackupUpdatePayload,
  buildRemotePolicyUpdatePayload,
  normalizeRemoteBackupConfig,
  type RemoteBackupConfigView,
  toRemoteBackupFormDraft,
} from '@/lib/settings-v3-api';
import { appToast } from '@/lib/toast';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('motion/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('motion/react')>();
  return { ...actual, AnimatePresence: ({ children }: { children?: ReactNode }) => children };
});

vi.mock('@/components/motion/select', () => ({
  Select: ({
    value,
    disabled,
    onValueChange,
    children,
  }: {
    value?: string;
    disabled?: boolean;
    onValueChange?: (next: string) => void;
    children?: ReactNode;
  }) =>
    createElement(
      'div',
      {
        'data-mock-select': 'true',
        'data-value': value,
        'data-disabled': disabled ? 'true' : 'false',
        onChange: (e: { target: { value: string } }) => onValueChange?.(e.target.value),
      },
      children,
    ),
  SelectTrigger: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
    createElement('span', rest, children),
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  SelectItem: ({ value, children }: { value: string; children?: ReactNode }) =>
    createElement('span', { 'data-option-value': value }, children),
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

vi.mock('@/lib/toast', () => ({
  appToast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    toolMutationSuccess: vi.fn(),
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const I18nProvider = LocaleProvider as ComponentType<Partial<LocaleProviderProps>>;

function makeRemoteConfig(overrides: Partial<RemoteBackupConfigView> = {}): RemoteBackupConfigView {
  return {
    enabled: true,
    provider: 'github',
    schedule: 'off',
    keepCount: 10,
    includeSkills: true,
    encrypt: true,
    redactSecrets: true,
    maxUploadMb: 128,
    skipSkillOverMb: null,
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

function blurInput(el: MiniElement | null) {
  expect(el).not.toBeNull();
  getReactProps<{ onBlur?: () => void }>(el).onBlur?.();
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('Remote backup upload limits wire helpers', () => {
  it('defaults maxUploadMb to 128, clamps out-of-range values, and sends 0 on PUT to clear skipSkillOverMb', () => {
    const normalized = normalizeRemoteBackupConfig({
      maxUploadMb: 999,
      skipSkillOverMb: 0,
    });
    expect(normalized.maxUploadMb).toBe(512);
    expect(normalized.skipSkillOverMb).toBeNull();

    const low = normalizeRemoteBackupConfig({ maxUploadMb: 10, skipSkillOverMb: 20 });
    expect(low.maxUploadMb).toBe(50);
    expect(low.skipSkillOverMb).toBe(20);

    const draft = toRemoteBackupFormDraft(
      makeRemoteConfig({ maxUploadMb: 256, skipSkillOverMb: null }),
    );
    const putCleared = buildRemoteBackupUpdatePayload(draft, true);
    expect(putCleared.maxUploadMb).toBe(256);
    expect(putCleared.skipSkillOverMb).toBe(0);

    const putSet = buildRemoteBackupUpdatePayload({ ...draft, skipSkillOverMb: 20 }, true);
    expect(putSet.skipSkillOverMb).toBe(20);

    const policyCleared = buildRemotePolicyUpdatePayload(
      makeRemoteConfig({ skipSkillOverMb: 50 }),
      { skipSkillOverMb: null },
    );
    expect(policyCleared.skipSkillOverMb).toBe(0);
  });
});

describe('SettingsRemoteBackupCard upload limits, GitHub warning, and skippedSkills toast', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  it('shows GitHub 100 MB ceiling warning only when provider is github, includeSkills is true, and maxUploadMb > 95', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const initialCfg = makeRemoteConfig({
      provider: 'github',
      includeSkills: true,
      maxUploadMb: 128,
      skipSkillOverMb: 20,
    });
    const capturedPutBodies: Array<Record<string, unknown>> = [];

    vi.spyOn(api, 'apiRequest').mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/backup/remote/config' && (!init?.method || init.method === 'GET')) {
        return initialCfg;
      }
      if (path === '/backup/remote/snapshots') {
        return { provider: 'github', snapshots: [] };
      }
      if (path === '/backup/remote/config' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
        capturedPutBodies.push(parsed);
        return { ...initialCfg, ...parsed };
      }
      return {};
    });

    try {
      await act(async () => {
        root.render(
          createElement(
            I18nProvider,
            { initialLocale: 'en', initialPreference: 'en', persist: false },
            createElement(SettingsRemoteBackupCard, { refreshTrigger: 0, onRestored: () => {} }),
          ),
        );
        await flushMicrotasks();
      });

      // Sync panel shows GitHub warning when github + includeSkills + 128 MB
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-github-limit-warning') === 'true'),
      ).not.toBeNull();

      // Open Configure form
      const cfgBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Configure',
      );
      await act(async () => {
        clickElement(cfgBtn);
      });

      // Form renders maxUploadMb=128 and GitHub warning
      const maxUploadInput = host.findFirst((el) => el.getAttribute('id') === 'rb-max-upload-mb');
      expect(maxUploadInput).not.toBeNull();
      expect(getReactProps<{ value?: string }>(maxUploadInput).value).toBe('128');
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-github-limit-warning') === 'true'),
      ).not.toBeNull();

      // Lower maxUploadMb to 95 -> warning hides
      await act(async () => {
        changeInput(maxUploadInput, '95');
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-github-limit-warning') === 'true'),
      ).toBeNull();

      // Raise maxUploadMb to 200 -> warning reappears
      await act(async () => {
        changeInput(maxUploadInput, '200');
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-github-limit-warning') === 'true'),
      ).not.toBeNull();

      // Uncheck includeSkills -> warning hides even at 200 MB
      const includeSkillsBox = host.findFirst(
        (el) => el.getAttribute('id') === 'rb-include-skills',
      );
      await act(async () => {
        clickElement(includeSkillsBox);
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-github-limit-warning') === 'true'),
      ).toBeNull();

      // Re-check includeSkills and switch to S3 -> warning stays hidden
      await act(async () => {
        clickElement(includeSkillsBox);
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-github-limit-warning') === 'true'),
      ).not.toBeNull();

      const s3Radio = host.findFirst((el) => el.getAttribute('data-remote-provider') === 's3');
      await act(async () => {
        clickElement(s3Radio);
      });
      expect(
        host.findFirst((el) => el.getAttribute('data-backup-github-limit-warning') === 'true'),
      ).toBeNull();

      // Test blur clamping on maxUploadMb (e.g. 900 -> 512) and clearing skipSkillOverMb to 0
      await act(async () => {
        changeInput(maxUploadInput, '900');
      });
      await act(async () => {
        blurInput(maxUploadInput);
      });
      expect(getReactProps<{ value?: string }>(maxUploadInput).value).toBe('512');

      const skipSelect = host.findFirst((el) => el.getAttribute('data-mock-select') === 'true');
      await act(async () => {
        changeInput(skipSelect, '0');
      });

      const saveBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Save Config',
      );
      await act(async () => {
        clickElement(saveBtn);
        await flushMicrotasks();
      });

      expect(capturedPutBodies).toHaveLength(1);
      expect(capturedPutBodies[0].maxUploadMb).toBe(512);
      expect(capturedPutBodies[0].skipSkillOverMb).toBe(0);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('surfaces skippedSkills concisely in the upload success toast', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const cfg = makeRemoteConfig({ provider: 's3', maxUploadMb: 128, skipSkillOverMb: 20 });
    vi.spyOn(api, 'apiRequest').mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/backup/remote/config') return cfg;
      if (path === '/backup/remote/snapshots') return { provider: 's3', snapshots: [] };
      if (path === '/backup/remote/upload' && init?.method === 'POST') {
        return {
          ok: true,
          snapshot: {
            name: 'zevan-backup-20261215-120000-workstation-skills.zevan-backup.enc',
            createdAt: '2026-12-15T12:00:00Z',
            host: 'workstation',
            sizeBytes: 65536,
            encrypted: true,
            includeSkills: true,
            provider: 's3',
          },
          pruned: [],
          skippedSkills: [
            { id: 's1', dirName: 'huge-video-skill', sizeBytes: 42_000_000 },
            { id: 's2', dirName: 'ml-weights-skill', sizeBytes: 31_000_000 },
          ],
        };
      }
      return {};
    });

    try {
      await act(async () => {
        root.render(
          createElement(
            I18nProvider,
            { initialLocale: 'en', initialPreference: 'en', persist: false },
            createElement(SettingsRemoteBackupCard, { refreshTrigger: 0, onRestored: () => {} }),
          ),
        );
        await flushMicrotasks();
      });

      const backupBtn = host.findFirst((el) => el.getAttribute('data-backup-now-btn') === 'true');
      await act(async () => {
        clickElement(backupBtn);
        await flushMicrotasks();
      });

      expect(appToast.success).toHaveBeenCalledWith(
        'Uploaded snapshot to S3 Compatible',
        'Skipped 2 oversized skill(s): huge-video-skill (+1 more).',
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
