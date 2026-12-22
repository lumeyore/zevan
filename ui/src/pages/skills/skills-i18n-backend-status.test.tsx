import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ProjectSkillRow } from '@/components/projects/project-skill-row';
import {
  type ProjectGitExcludePresentation,
  type ProjectSkillEntryInput,
  resolvePostInstallGitExcludeOutcome,
} from '@/components/projects/project-skills-model';
import {
  ProjectCardSkillsEntry,
  ProjectGitExcludeNotice,
} from '@/components/projects/project-skills-primitives';
import { LocaleProvider, type LocaleProviderProps, useI18n } from '@/lib/i18n';
import { interpolateTemplate, type ResolvedLanguage } from '@/lib/locale-core';
import { clearPageCache } from '@/lib/page-cache';
import type {
  ClientInstalledViewDto,
  ScannedInstalledEntryDto,
  SkillClientDto,
} from '@/lib/skills-api';
import * as skillsApi from '@/lib/skills-api';
import { enBundle } from '@/locales/en';
import jaBundle from '@/locales/ja';
import zhCnBundle from '@/locales/zh-CN';
import { SkillsPage } from '@/pages/skills-page';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
const I18nProvider = LocaleProvider as ComponentType<Partial<LocaleProviderProps>>;

function LocaleSwitchButtons() {
  const { setLanguage } = useI18n();
  return createElement(
    'div',
    null,
    createElement(
      'button',
      {
        type: 'button',
        'data-switch-locale': 'zh-CN',
        onClick: () => void setLanguage('zh-CN', { persist: false }),
      },
      'zh-CN',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-switch-locale': 'ja',
        onClick: () => void setLanguage('ja', { persist: false }),
      },
      'ja',
    ),
  );
}

function makeScannedEntry(
  overrides: Partial<ScannedInstalledEntryDto> = {},
): ScannedInstalledEntryDto {
  const dirName = overrides.dirName ?? 'multi-loc';
  const targetId = overrides.targetId ?? 'claude';
  return {
    dirName,
    displayName: overrides.displayName ?? dirName,
    description: overrides.description ?? 'Checks repository policies',
    targetKind: overrides.targetKind ?? 'client',
    targetId,
    targetClientId: overrides.targetClientId ?? '',
    targetName: overrides.targetName ?? targetId,
    iconId: overrides.iconId ?? targetId,
    path: overrides.path ?? `/mock/${targetId}/${dirName}`,
    isLink: false,
    contentHash: overrides.contentHash ?? 'hash-1',
    fileCount: 2,
    totalBytes: 512,
    mtimeSecs: 1700000000,
    isManaged: overrides.isManaged ?? false,
    installId: null,
    installMode: null,
    librarySkillId: null,
    librarySkillNote: null,
    status: overrides.status ?? 'unmanaged',
    hasLibraryConflict: false,
    gitExcluded: false,
    gitTracked: overrides.gitTracked ?? false,
    scopeConflict: null,
    shadowWarning: null,
    warnings: [],
    ...overrides,
  };
}

function makeClientTarget(overrides: Partial<SkillClientDto> = {}): SkillClientDto {
  const id = overrides.id ?? 'claude';
  return {
    id,
    targetKind: overrides.targetKind ?? 'client',
    displayName: overrides.displayName ?? id,
    iconId: id,
    isCustom: false,
    readsShared: false,
    readsGlobalUniversal: overrides.readsGlobalUniversal ?? false,
    detected: true,
    globalDir: overrides.globalDir ?? `/mock/${id}/skills`,
    defaultGlobalDir: overrides.globalDir ?? `/mock/${id}/skills`,
    projectRelDir: '.agents/skills',
    hasPathOverride: false,
    ...overrides,
  };
}

function ProjectLocaleHarness({
  entry,
  gitExcludePresentation,
}: {
  entry: ProjectSkillEntryInput;
  gitExcludePresentation: ProjectGitExcludePresentation;
}) {
  return createElement(
    'div',
    null,
    createElement(LocaleSwitchButtons),
    createElement(ProjectCardSkillsEntry, {
      projectId: 'proj-alpha',
      projectName: 'Alpha',
      countState: { phase: 'ready', count: 3 },
      onOpenProjectSkills: () => {},
    }),
    createElement(ProjectSkillRow, {
      entry,
      projectId: 'proj-alpha',
      isGitRepo: true,
      onViewDetails: () => {},
      onOpenDirectory: () => {},
      onImportToLibrary: () => {},
      onRemove: () => {},
    }),
    createElement(ProjectGitExcludeNotice, { presentation: gitExcludePresentation }),
  );
}

async function switchLocale(host: MiniElement, locale: 'zh-CN' | 'ja') {
  await act(async () => {
    host.findFirst((el) => el.getAttribute('data-switch-locale') === locale)?.click();
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

describe('Skills & Projects i18n live switching, interpolation, and backend status rendering', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    teardown?.();
    teardown = null;
    vi.restoreAllMocks();
  });

  function mountUi(node: ReactNode) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    vi.stubGlobal('requestAnimationFrame', dom.win.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.win.cancelAnimationFrame);
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
      vi.unstubAllGlobals();
    };
    const render = async () => {
      await act(async () => {
        root.render(
          createElement(
            I18nProvider,
            { initialLocale: 'en', initialPreference: 'en', persist: false },
            createElement(Provider, { delay: 0 }, node),
          ),
        );
        for (let i = 0; i < 4; i += 1) {
          await Promise.resolve();
        }
      });
    };
    return { dom, host, render };
  }

  it('switches Skills dual-tab, backend dir-link, and interpolated local filter locales live', async () => {
    const sharedTarget = makeClientTarget({
      id: 'shared',
      targetKind: 'shared',
      displayName: 'Shared',
      globalDir: '/mock/.agents/skills',
    });
    const claudeTarget = makeClientTarget({
      id: 'claude',
      displayName: 'Claude Code',
      globalDir: '/mock/claude/skills',
    });
    const installedClients: ClientInstalledViewDto[] = [
      {
        targetId: 'shared',
        targetKind: 'shared',
        displayName: 'Shared',
        iconId: 'shared',
        rootDir: '/mock/.agents/skills',
        dirLinkStatus: 'dangling',
        descriptionCharTotal: 14000,
        descriptionBudgetSoftLimit: 12000,
        descriptionBudgetExceeded: true,
        entries: [
          makeScannedEntry({ dirName: 'multi-loc', targetKind: 'shared', targetId: 'shared' }),
        ],
      },
      {
        targetId: 'claude',
        targetKind: 'client',
        displayName: 'Claude Code',
        iconId: 'claude',
        rootDir: '/mock/claude/skills',
        entries: [],
      },
    ];

    vi.spyOn(skillsApi, 'listSkills').mockResolvedValue({
      storeDir: '/mock/library',
      defaultInstallMode: 'link',
      gitExclude: true,
      skills: [],
      tags: [],
      targets: [sharedTarget, claudeTarget],
      sharedDir: '/mock/.agents/skills',
      groupNotes: {},
    });
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({
      clients: installedClients,
    });
    vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({
      targets: [sharedTarget, claudeTarget],
    });

    const { dom, host, render } = mountUi(
      createElement('div', null, createElement(LocaleSwitchButtons), createElement(SkillsPage, {})),
    );
    await render();

    expect(host.textContent).toContain(enBundle.messages['skills.tabs.library']);
    expect(host.textContent).toContain(enBundle.messages['skills.tabs.local']);

    // Switch to Local Skills tab, select Shared directory via dropdown, and toggle bulk mode to observe dir-link notice and interpolated count labels live
    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-skills-tab') === 'local')?.click();
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    await act(async () => {
      host
        .findFirst((el) => el.getAttribute('data-local-client-dropdown-trigger') === 'true')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      dom.doc.body
        .findFirst((el) => el.getAttribute('data-local-client-item') === 'shared')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-local-bulk-toggle') === 'true')?.click();
      await Promise.resolve();
    });

    const expectLocaleTexts = (bundle: typeof enBundle, locale: ResolvedLanguage) => {
      expect(host.textContent).toContain(bundle.messages['skills.tabs.library']);
      expect(host.textContent).toContain(bundle.messages['skills.tabs.local']);
      expect(host.textContent).toContain(bundle.messages['skills.sharedDir.label']);
      expect(
        host.findFirst(
          (el) => el.getAttribute('aria-label') === bundle.messages['skills.local.dirLinkAria'],
        ),
      ).not.toBeNull();
      expect(
        host.findFirst((el) => el.getAttribute('data-local-scope-strip') === 'true')?.textContent,
      ).toContain(bundle.messages['skills.local.scopeUniversalHint']);
      expect(host.textContent).toContain(
        interpolateTemplate(bundle.messages['skills.local.selectUnimported'], { count: 1 }, locale),
      );
    };

    expectLocaleTexts(enBundle, 'en');
    await switchLocale(host, 'zh-CN');
    expectLocaleTexts(zhCnBundle, 'zh-CN');
    await switchLocale(host, 'ja');
    expectLocaleTexts(jaBundle, 'ja');
  });

  it('switches project skills locales live with interpolation and honors backend projectOrigin and gitExcludeReport', async () => {
    const failedOutcome = resolvePostInstallGitExcludeOutcome(
      {
        ok: true,
        install: {
          id: 'inst-1',
          skillId: 'skill-alpha',
          targetKind: 'project',
          targetId: 'proj-alpha',
          targetClientId: 'shared',
          targetName: 'Alpha',
          iconId: 'shared',
          targetPath: '/workspace/alpha/.agents/skills/alpha',
          mode: 'link',
          fallbackReason: null,
          health: 'ok',
          readsShared: false,
          gitExcluded: false,
          gitTracked: false,
          gitExcludeReport: {
            state: 'failed',
            showLocalOnlyHint: false,
            failureReason: 'permission denied',
          },
          scopeConflict: null,
          shadowWarning: null,
          contentHash: 'hash-alpha',
          installedAt: 1700000000,
        },
        fallbackReason: null,
        conflict: null,
      },
      { gitExcludeSetting: true, isGitRepo: true },
    );
    expect(failedOutcome.outcome).toBe('installed_with_exclude_failure');
    expect(failedOutcome.gitState.status).toBe('exclude_failed');

    const trackedOutcome = resolvePostInstallGitExcludeOutcome(
      {
        ok: true,
        install: {
          id: 'inst-2',
          skillId: 'skill-alpha',
          targetKind: 'project',
          targetId: 'proj-alpha',
          targetClientId: 'shared',
          targetName: 'Alpha',
          iconId: 'shared',
          targetPath: '/workspace/alpha/.agents/skills/alpha',
          mode: 'link',
          fallbackReason: null,
          health: 'ok',
          readsShared: false,
          gitExcluded: false,
          gitTracked: false,
          gitExcludeReport: { state: 'tracked_by_git', showLocalOnlyHint: false },
          scopeConflict: null,
          shadowWarning: null,
          contentHash: 'hash-alpha',
          installedAt: 1700000000,
        },
        fallbackReason: null,
        conflict: null,
      },
      { gitExcludeSetting: true, isGitRepo: true },
    );
    expect(trackedOutcome.outcome).toBe('blocked_git_tracked');

    const { host, render } = mountUi(
      createElement(ProjectLocaleHarness, {
        entry: makeScannedEntry({
          targetKind: 'project',
          targetId: 'proj-alpha',
          projectOrigin: 'project_native',
          gitTracked: false,
        }),
        gitExcludePresentation: failedOutcome.gitState,
      }),
    );
    await render();

    expect(host.textContent).toContain(
      enBundle.messages['projects.list.skillsCountOther'].replace('{count}', '3'),
    );
    expect(host.textContent).toContain(enBundle.messages['skills.project.originRepoNative']);
    expect(host.textContent).toContain(
      enBundle.messages['skills.project.gitExcludeFailedWithReason'].replace(
        '{reason}',
        'permission denied',
      ),
    );

    await switchLocale(host, 'zh-CN');
    expect(host.textContent).toContain(
      zhCnBundle.messages['projects.list.skillsCountOther'].replace('{count}', '3'),
    );
    expect(host.textContent).toContain(zhCnBundle.messages['skills.project.originRepoNative']);
    expect(host.textContent).toContain(
      zhCnBundle.messages['skills.project.gitExcludeFailedWithReason'].replace(
        '{reason}',
        'permission denied',
      ),
    );

    await switchLocale(host, 'ja');
    expect(host.textContent).toContain(
      jaBundle.messages['projects.list.skillsCountOther'].replace('{count}', '3'),
    );
    expect(host.textContent).toContain(jaBundle.messages['skills.project.originRepoNative']);
    expect(host.textContent).toContain(
      jaBundle.messages['skills.project.gitExcludeFailedWithReason'].replace(
        '{reason}',
        'permission denied',
      ),
    );
  });
});
