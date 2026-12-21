import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsSkillsSection } from '@/components/settings/settings-skills-section';
import * as api from '@/lib/api';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import type { SkillsConfigWithRetention } from '@/lib/skills-v030-api';
import { appToast } from '@/lib/toast';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/info-tooltip', () => ({
  InfoTooltip: ({ ariaLabel }: { ariaLabel: string }) =>
    createElement('button', { type: 'button', 'aria-label': ariaLabel }, 'i'),
}));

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
  SelectTrigger: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  SelectItem: ({ value, children }: { value: string; children?: ReactNode }) =>
    createElement('span', { 'data-option-value': value }, children),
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
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const I18nProvider = LocaleProvider as ComponentType<Partial<LocaleProviderProps>>;

function getReactProps<T extends Record<string, unknown>>(el: MiniElement | null): T {
  const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  expect(propsKey).toBeDefined();
  return (el as unknown as Record<string, T>)[propsKey as string];
}

function clickElement(el: MiniElement | null) {
  expect(el).not.toBeNull();
  getReactProps<{ onClick?: () => void }>(el).onClick?.();
}

function changeSelect(el: MiniElement | null, value: string) {
  expect(el).not.toBeNull();
  getReactProps<{ onChange?: (e: { target: { value: string } }) => void }>(el).onChange?.({
    target: { value },
  });
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function makeSkillsConfig(
  overrides: Partial<SkillsConfigWithRetention> = {},
): SkillsConfigWithRetention {
  return {
    defaultInstallMode: 'link',
    storeDir: null,
    gitExclude: true,
    maxVersionsPerSkill: 20,
    ...overrides,
  };
}

describe('SettingsSkillsSection version snapshots retention and purge', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  it('fetches stats only when active, formats disk usage, and clears snapshots via ConfirmDialog', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    let cleared = false;
    const apiSpy = vi
      .spyOn(api, 'apiRequest')
      .mockImplementation(async (path: string, init?: RequestInit) => {
        if (path === '/skills/versions/stats') {
          return cleared
            ? { totalVersions: 0, skillCount: 0, totalBytes: 0, blobsBytes: 0, dbBytes: 0 }
            : {
                totalVersions: 82,
                skillCount: 14,
                totalBytes: 109_576_192,
                blobsBytes: 104_857_600,
                dbBytes: 4_718_592,
              };
        }
        if (path === '/skills/versions' && init?.method === 'DELETE') {
          cleared = true;
          return {
            ok: true,
            deletedVersions: 82,
            removedBlobs: 41,
            freedBytes: 109_576_192,
          };
        }
        return {};
      });
    const onSaved = vi.fn();

    try {
      // Inactive tab does not fetch stats
      await act(async () => {
        root.render(
          createElement(
            I18nProvider,
            { initialLocale: 'en', initialPreference: 'en', persist: false },
            createElement(SettingsSkillsSection, {
              skills: makeSkillsConfig(),
              dataDir: '/mock/zevan',
              active: false,
              onPersistSkills: vi.fn().mockResolvedValue(undefined),
              onSaved,
            }),
          ),
        );
        await flushMicrotasks();
      });
      expect(apiSpy).not.toHaveBeenCalled();

      // Activate tab -> fetches stats and displays live count & MB size
      await act(async () => {
        root.render(
          createElement(
            I18nProvider,
            { initialLocale: 'en', initialPreference: 'en', persist: false },
            createElement(SettingsSkillsSection, {
              skills: makeSkillsConfig(),
              dataDir: '/mock/zevan',
              active: true,
              onPersistSkills: vi.fn().mockResolvedValue(undefined),
              onSaved,
            }),
          ),
        );
        await flushMicrotasks();
      });
      expect(apiSpy).toHaveBeenCalledWith('/skills/versions/stats');

      const usage = host.findFirst((el) => el.getAttribute('data-skills-version-usage') === 'true');
      expect(usage?.textContent).toContain('82');
      expect(usage?.textContent).toContain('14');
      expect(usage?.textContent).toContain('104.5 MB');

      const clearBtn = host.findFirst(
        (el) => el.getAttribute('data-skills-clear-snapshots-btn') === 'true',
      );
      expect(clearBtn).not.toBeNull();
      expect(clearBtn?.getAttribute('disabled')).toBeNull();

      // Open destructive ConfirmDialog and verify warning copy
      await act(async () => {
        clickElement(clearBtn);
      });
      const dialog = host.findFirst((el) => el.getAttribute('data-testid') === 'mock-dialog');
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain(
        enBundle.messages['settings.skills.versions.clearDialogTitle'],
      );
      expect(dialog?.textContent).toContain('will not be affected');

      // Confirm purge -> calls DELETE /skills/versions, resets to empty, and toasts freed size
      const confirmBtn = dialog?.findFirst(
        (el) =>
          el.tagName === 'BUTTON' &&
          el.textContent.trim() === enBundle.messages['settings.skills.versions.clearConfirmBtn'],
      );
      await act(async () => {
        clickElement(confirmBtn ?? null);
        await flushMicrotasks();
      });

      expect(apiSpy).toHaveBeenCalledWith('/skills/versions', { method: 'DELETE' });
      expect(appToast.success).toHaveBeenCalledWith(expect.stringContaining('82'));
      expect(appToast.success).toHaveBeenCalledWith(expect.stringContaining('104.5 MB'));
      expect(onSaved).toHaveBeenCalledTimes(1);

      const emptyUsage = host.findFirst(
        (el) => el.getAttribute('data-skills-version-usage') === 'true',
      );
      expect(emptyUsage?.textContent).toBe(enBundle.messages['settings.skills.versions.empty']);
      const disabledBtn = host.findFirst(
        (el) => el.getAttribute('data-skills-clear-snapshots-btn') === 'true',
      );
      expect(disabledBtn?.getAttribute('disabled')).not.toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('disables clear button when snapshot stats are empty', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    vi.spyOn(api, 'apiRequest').mockResolvedValue({
      totalVersions: 0,
      skillCount: 0,
      totalBytes: 0,
      blobsBytes: 0,
      dbBytes: 0,
    });

    try {
      await act(async () => {
        root.render(
          createElement(
            I18nProvider,
            { initialLocale: 'en', initialPreference: 'en', persist: false },
            createElement(SettingsSkillsSection, {
              skills: makeSkillsConfig(),
              dataDir: '/mock/zevan',
              active: true,
              onPersistSkills: vi.fn().mockResolvedValue(undefined),
              onSaved: vi.fn(),
            }),
          ),
        );
        await flushMicrotasks();
      });

      const usage = host.findFirst((el) => el.getAttribute('data-skills-version-usage') === 'true');
      expect(usage?.textContent).toBe(enBundle.messages['settings.skills.versions.empty']);
      const clearBtn = host.findFirst(
        (el) => el.getAttribute('data-skills-clear-snapshots-btn') === 'true',
      );
      expect(clearBtn?.getAttribute('disabled')).not.toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('defaults maxVersionsPerSkill to 20 and persists updates via Select', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    vi.spyOn(api, 'getSettings').mockRejectedValue(new Error('skip network'));
    vi.spyOn(api, 'apiRequest').mockResolvedValue({
      totalVersions: 5,
      skillCount: 2,
      totalBytes: 2048,
      blobsBytes: 0,
      dbBytes: 2048,
    });
    const onPersistSkills = vi.fn().mockResolvedValue(undefined);
    const onSaved = vi.fn();

    try {
      await act(async () => {
        root.render(
          createElement(
            I18nProvider,
            { initialLocale: 'en', initialPreference: 'en', persist: false },
            createElement(SettingsSkillsSection, {
              skills: makeSkillsConfig(),
              dataDir: '/mock/zevan',
              active: true,
              onPersistSkills,
              onSaved,
            }),
          ),
        );
        await flushMicrotasks();
      });

      const selectEl = host.findFirst((el) => el.getAttribute('data-mock-select') === 'true');
      expect(selectEl).not.toBeNull();
      expect(selectEl?.getAttribute('data-value')).toBe('20');

      await act(async () => {
        changeSelect(selectEl, '50');
        await flushMicrotasks();
      });

      expect(onPersistSkills).toHaveBeenCalledWith({
        defaultInstallMode: 'link',
        storeDir: null,
        gitExclude: true,
        maxVersionsPerSkill: 50,
      });
      expect(onSaved).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
