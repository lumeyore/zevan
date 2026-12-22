import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClientApplyFlowController } from '@/components/client-apply-dialog';
import { ImportLocalSkillsGuide } from '@/components/import-scan-card';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ProjectSkillsTab } from '@/components/project-skills-tab';
import type { ProjectSkillsResponse, ScannedInstalledEntryDto } from '@/lib/generated';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import { adoptSkills, fetchProjectSkills, listSkills } from '@/lib/skills-api';
import { enBundle } from '@/locales/en';
import zhCnBundle from '@/locales/zh-CN';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
  };
});

vi.mock('@/lib/skills-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/skills-api')>();
  return {
    openLocalPathWithFallback: actual.openLocalPathWithFallback,
    fetchProjectSkills: vi.fn(),
    listSkills: vi.fn(),
    adoptSkills: vi.fn(),
    installSkill: vi.fn(),
    uninstallSkill: vi.fn(),
    syncSkillInstall: vi.fn(),
    repairSkillInstall: vi.fn(),
    openSkillPath: vi.fn(),
    revealDirectory: vi.fn(),
    fetchSkillDetail: vi.fn(),
    readSkillFile: vi.fn(),
    listUnmanagedSkillFiles: vi.fn(),
    readUnmanagedSkillFile: vi.fn(),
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
const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
const I18nProvider = LocaleProvider as ComponentType<Partial<LocaleProviderProps>>;

function makeEntry(overrides: Partial<ScannedInstalledEntryDto> = {}): ScannedInstalledEntryDto {
  return {
    dirName: 'repo-skill-a',
    displayName: 'Repo Skill A',
    description: 'Alpha repo skill',
    targetKind: 'project',
    targetId: 'sds',
    targetClientId: 'sds',
    targetName: 'SDS',
    iconId: 'sds',
    path: 'C:\\sds\\.agents\\skills\\repo-skill-a',
    isLink: false,
    contentHash: 'hash-a',
    fileCount: 1,
    totalBytes: 128,
    mtimeSecs: 1700000000,
    isManaged: false,
    installId: null,
    installMode: null,
    librarySkillId: null,
    librarySkillNote: null,
    status: 'unmanaged',
    hasLibraryConflict: false,
    gitExcluded: false,
    warnings: [],
    ...overrides,
  };
}

function setInputValue(el: MiniElement | null, value: string) {
  if (!el) return;
  el.value = value;
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const props = key
    ? (el as unknown as Record<string, { onChange?: (ev: { target: { value: string } }) => void }>)[
        key
      ]
    : null;
  props?.onChange?.({ target: { value } });
}

describe('ProjectSkillsTab search, bulk adopt, and v0.3.0 UX enhancements', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.useRealTimers();
  });

  it('omits repeated project target badge, filters by search, and bulk-adopts unmanaged skills', async () => {
    vi.clearAllMocks();
    const res: ProjectSkillsResponse = {
      projectId: 'sds',
      projectName: 'SDS',
      projectRoot: 'C:\\sds',
      primarySkillsDir: 'C:\\sds\\.agents\\skills',
      junctionRedirection: null,
      entries: [
        makeEntry({ dirName: 'alpha-lint', displayName: 'Alpha Lint' }),
        makeEntry({
          dirName: 'beta-deploy',
          displayName: 'Beta Deploy',
          path: 'C:\\sds\\.agents\\skills\\beta-deploy',
          hasLibraryConflict: true,
        }),
      ],
    };
    vi.mocked(fetchProjectSkills).mockResolvedValue(res);
    vi.mocked(listSkills).mockResolvedValue({
      skills: [],
      tags: [],
      targets: [],
      gitExclude: true,
      defaultInstallMode: 'link',
      storeDir: 'C:\\zevan\\skills',
      sharedDir: 'C:\\users\\me\\.agents\\skills',
      groupNotes: {},
    });
    vi.mocked(adoptSkills).mockResolvedValue({ adopted: [] });

    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const onOpenSkillsSettings = vi.fn();
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };

    await act(async () => {
      root.render(
        createElement(
          I18nProvider,
          { initialLocale: 'en', initialPreference: 'en', persist: false },
          createElement(
            Provider,
            { delay: 0 },
            createElement(ProjectSkillsTab, {
              projectId: 'sds',
              projectName: 'SDS',
              onOpenSkillsSettings,
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Per-row redundant project badge (`[SD] SDS`) must not be rendered
    expect(host.findFirst((el) => el.hasAttribute('data-client-monogram'))).toBeNull();
    expect(host.textContent).toContain('Alpha Lint');
    expect(host.textContent).toContain('Beta Deploy');
    expect(
      host.findFirst((el) => el.getAttribute('data-testid') === 'project-skills-toolbar'),
    ).not.toBeNull();
    expect(host.textContent).toContain('C:\\sds\\.agents\\skills');
    expect(host.textContent).toContain(enBundle.messages['skills.common.openDir']);
    expect(host.textContent).not.toContain(enBundle.messages['skills.project.originUnknown']);
    expect(host.textContent).not.toContain(enBundle.messages['skills.project.statusUnmanaged']);
    expect(host.textContent).toContain(enBundle.messages['skills.common.adoptToLibrary']);
    expect(host.textContent).toContain(
      enBundle.messages['skills.project.statusDiffersFromLibrary'],
    );

    // Clicking contextual local-only git status opens Settings -> Skills
    const gitExcludeBtn = host.findFirst(
      (el) =>
        el.tagName === 'BUTTON' &&
        el.textContent.includes('Local only, not committed with project'),
    );
    await act(async () => {
      gitExcludeBtn?.click();
      await Promise.resolve();
    });
    expect(onOpenSkillsSettings).toHaveBeenCalledTimes(1);

    // Search filters rows by query
    const searchInput = host.findFirst(
      (el) =>
        el.tagName === 'INPUT' &&
        el.getAttribute('placeholder') === enBundle.messages['skills.project.searchPlaceholder'],
    );
    expect(searchInput).not.toBeNull();
    await act(async () => {
      setInputValue(searchInput, 'Beta');
      await Promise.resolve();
    });
    expect(host.textContent).not.toContain('Alpha Lint');
    expect(host.textContent).toContain('Beta Deploy');

    // Clear search and run bulk adopt across unmanaged skills
    await act(async () => {
      setInputValue(searchInput, '');
      await Promise.resolve();
    });
    const bulkBtn = host.findFirst(
      (el) =>
        el.tagName === 'BUTTON' &&
        el.textContent.includes(enBundle.messages['skills.common.bulkManage']),
    );
    await act(async () => {
      bulkBtn?.click();
      await Promise.resolve();
    });
    const selectAllBtn = host.findFirst(
      (el) => el.getAttribute('data-project-select-all') === 'true',
    );
    await act(async () => {
      selectAllBtn?.click();
      await Promise.resolve();
    });
    const bulkAdoptBtn = host.findFirst(
      (el) => el.getAttribute('data-project-bulk-adopt') === 'true',
    );
    await act(async () => {
      bulkAdoptBtn?.click();
      await Promise.resolve();
    });
    expect(adoptSkills).toHaveBeenCalledWith({
      actions: [
        {
          strategy: 'pick_source',
          dirName: 'alpha-lint',
          chosenPath: 'C:\\sds\\.agents\\skills\\repo-skill-a',
          syncOthers: false,
          replaceOriginalWithLink: false,
        },
        {
          strategy: 'keep_separate',
          dirName: 'beta-deploy',
          items: [
            {
              path: 'C:\\sds\\.agents\\skills\\beta-deploy',
              variantNote: 'SDS',
              replaceOriginalWithLink: false,
            },
          ],
        },
      ],
    });
  });

  it('prunes hidden entries from bulk selection when search filters the list', async () => {
    vi.clearAllMocks();
    const res: ProjectSkillsResponse = {
      projectId: 'sds',
      projectName: 'SDS',
      projectRoot: 'C:\\sds',
      primarySkillsDir: 'C:\\sds\\.agents\\skills',
      junctionRedirection: null,
      entries: [
        makeEntry({ dirName: 'alpha-lint', displayName: 'Alpha Lint' }),
        makeEntry({
          dirName: 'beta-deploy',
          displayName: 'Beta Deploy',
          path: 'C:\\sds\\.agents\\skills\\beta-deploy',
          hasLibraryConflict: true,
        }),
      ],
    };
    vi.mocked(fetchProjectSkills).mockResolvedValue(res);
    vi.mocked(listSkills).mockResolvedValue({
      skills: [],
      tags: [],
      targets: [],
      gitExclude: true,
      defaultInstallMode: 'link',
      storeDir: 'C:\\zevan\\skills',
      sharedDir: 'C:\\users\\me\\.agents\\skills',
      groupNotes: {},
    });
    vi.mocked(adoptSkills).mockResolvedValue({ adopted: [] });

    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };

    await act(async () => {
      root.render(
        createElement(
          I18nProvider,
          { initialLocale: 'en', initialPreference: 'en', persist: false },
          createElement(
            Provider,
            { delay: 0 },
            createElement(ProjectSkillsTab, {
              projectId: 'sds',
              projectName: 'SDS',
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const bulkBtn = host.findFirst(
      (el) =>
        el.tagName === 'BUTTON' &&
        el.textContent.includes(enBundle.messages['skills.common.bulkManage']),
    );
    await act(async () => {
      bulkBtn?.click();
      await Promise.resolve();
    });

    const selectAllBtn = host.findFirst(
      (el) => el.getAttribute('data-project-select-all') === 'true',
    );
    await act(async () => {
      selectAllBtn?.click();
      await Promise.resolve();
    });
    expect(host.textContent).toContain('2 selected');

    // Filter down to Beta Deploy only -> Alpha Lint must be pruned from selection
    const searchInput = host.findFirst(
      (el) =>
        el.tagName === 'INPUT' &&
        el.getAttribute('placeholder') === enBundle.messages['skills.project.searchPlaceholder'],
    );
    await act(async () => {
      setInputValue(searchInput, 'Beta');
      await Promise.resolve();
    });
    expect(host.textContent).toContain('1 selected');

    // Clearing search must not resurrect the pruned Alpha Lint selection
    await act(async () => {
      setInputValue(searchInput, '');
      await Promise.resolve();
    });
    expect(host.textContent).toContain('1 selected');

    // Re-filter and execute bulk adopt -> only visible Beta Deploy is submitted
    await act(async () => {
      setInputValue(searchInput, 'Beta');
      await Promise.resolve();
    });
    const bulkAdoptBtn = host.findFirst(
      (el) => el.getAttribute('data-project-bulk-adopt') === 'true',
    );
    await act(async () => {
      bulkAdoptBtn?.click();
      await Promise.resolve();
    });
    expect(adoptSkills).toHaveBeenCalledTimes(1);
    expect(adoptSkills).toHaveBeenCalledWith({
      actions: [
        {
          strategy: 'keep_separate',
          dirName: 'beta-deploy',
          items: [
            {
              path: 'C:\\sds\\.agents\\skills\\beta-deploy',
              variantNote: 'SDS',
              replaceOriginalWithLink: false,
            },
          ],
        },
      ],
    });
  });

  it('renders ImportLocalSkillsGuide link and keeps ClientApplyDialog done state open when closeDelayMs is null', async () => {
    vi.useFakeTimers();
    const onAutoClose = vi.fn();
    const controller = createClientApplyFlowController(() => {}, null);
    await controller.submit({
      execute: async () => ({ unchanged: false }),
      onSuccess: () => {},
      onError: () => {},
      onAutoClose,
    });
    expect(controller.getState().applyPhase).toBe('done');
    vi.advanceTimersByTime(5000);
    expect(onAutoClose).not.toHaveBeenCalled();

    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const onNavigate = vi.fn();
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };

    await act(async () => {
      root.render(
        createElement(
          I18nProvider,
          { initialLocale: 'en', initialPreference: 'en', persist: false },
          createElement(ImportLocalSkillsGuide, { onNavigateToLocalSkills: onNavigate }),
        ),
      );
      await Promise.resolve();
    });
    expect(host.textContent).toContain(enBundle.messages['import.localSkillsHint']);
    const btn = host.findFirst((el) => el.tagName === 'BUTTON');
    expect(btn?.textContent).toContain(enBundle.messages['import.goToLocalSkills']);
    await act(async () => {
      btn?.click();
      await Promise.resolve();
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it('uses unified zh-CN terminology and omits unknown/unmanaged badges in compact toolbar view', async () => {
    vi.clearAllMocks();
    vi.mocked(fetchProjectSkills).mockResolvedValue({
      projectId: 'proj-zh',
      projectName: 'Zevan',
      projectRoot: 'C:\\zevan',
      primarySkillsDir: 'C:\\zevan\\.agents\\skills',
      junctionRedirection: null,
      entries: [
        makeEntry({
          targetId: 'proj-zh',
          dirName: 'local-skill',
          displayName: 'Local Skill',
          projectOrigin: 'unknown',
          isManaged: false,
          gitTracked: false,
          gitExcluded: false,
        }),
      ],
    });
    vi.mocked(listSkills).mockResolvedValue({
      skills: [],
      tags: [],
      targets: [],
      gitExclude: true,
      defaultInstallMode: 'link',
      storeDir: 'C:\\zevan\\skills',
      sharedDir: 'C:\\users\\me\\.agents\\skills',
      groupNotes: {},
    });

    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };

    await act(async () => {
      root.render(
        createElement(
          I18nProvider,
          { initialLocale: 'zh-CN', initialPreference: 'zh-CN', persist: false },
          createElement(
            Provider,
            { delay: 0 },
            createElement(ProjectSkillsTab, {
              projectId: 'proj-zh',
              projectName: 'Zevan',
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.textContent).toContain(zhCnBundle.messages['skills.common.adoptToLibrary']);
    expect(host.textContent).not.toContain('\u5bfc\u5165\u5230\u6280\u80fd\u5e93');
    expect(host.textContent).not.toContain(zhCnBundle.messages['skills.project.originUnknown']);
    expect(host.textContent).not.toContain(zhCnBundle.messages['skills.project.statusUnmanaged']);
    expect(host.textContent).toContain(zhCnBundle.messages['skills.common.openDir']);
  });
});
