import { act, type ComponentType, createElement, type ReactNode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ProjectSkillsTab } from '@/components/project-skills-tab';
import * as api from '@/lib/api';
import type {
  ProjectSkillsResponse,
  ScannedInstalledEntryDto,
  SkillSummaryDto,
} from '@/lib/generated';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import * as skillsApi from '@/lib/skills-api';
import * as v030Api from '@/lib/skills-v030-api';
import { appToast } from '@/lib/toast';
import { ProjectsPage } from '@/pages/projects-page';
import { SkillAddModal } from '@/pages/skills/library/SkillAddModal';
import { makeEmptyOverview, makeProjectSummary } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children, ...rest }: Record<string, unknown>) =>
      createElement('div', rest, children as ReactNode),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
const I18nProvider = LocaleProvider as ComponentType<Partial<LocaleProviderProps>>;

function makeEntry(overrides: Partial<ScannedInstalledEntryDto> = {}): ScannedInstalledEntryDto {
  return {
    dirName: 'repo-lint',
    displayName: 'Repo Lint',
    description: 'Checks formatting rules across the repository',
    targetKind: 'project',
    targetId: 'alpha',
    targetClientId: 'shared',
    targetName: 'Alpha Studio',
    iconId: 'shared',
    path: 'D:/Workspaces/alpha/.agents/skills/repo-lint',
    isLink: false,
    contentHash: 'hash-repo-lint',
    fileCount: 2,
    totalBytes: 256,
    mtimeSecs: 1700000000,
    isManaged: false,
    installId: null,
    installMode: null,
    librarySkillId: null,
    librarySkillNote: null,
    status: 'unmanaged',
    hasLibraryConflict: false,
    gitExcluded: false,
    gitTracked: true,
    warnings: [],
    ...overrides,
  };
}

function makeSkillSummary(overrides: Partial<SkillSummaryDto> = {}): SkillSummaryDto {
  return {
    id: 'sk-added-1',
    dirName: 'git-helper',
    displayName: 'Git Helper',
    variantNote: null,
    description: 'Helps manage branches cleanly',
    sourceType: 'git',
    sourceRef: 'https://github.com/acme/repo',
    sourceSubpath: null,
    sourceCommit: 'abc123',
    hasUpstreamUpdate: false,
    contentHash: 'hash-git-helper',
    libraryDir: 'C:/zevan/skills/git-helper',
    createdAt: 1700000000,
    updatedAt: 1700000000,
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    ...overrides,
  };
}

function invokeInputChange(el: MiniElement | null, value: string) {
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

async function flush(ticks = 4) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function ProjectsHost() {
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  return createElement(ProjectsPage, {
    selectedProjectId,
    onSelectProject: setSelectedProjectId,
    refreshTrigger: 0,
    onSubscribeGatewayEvent: () => () => {},
  });
}

describe('ProjectsPage and ProjectSkillsTab end-to-end entry integration (27-30, 32)', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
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
    cleanupDom = () => {
      act(() => root.unmount());
      dom.cleanup();
      vi.unstubAllGlobals();
    };
    const render = async (next: ReactNode = node) => {
      await act(async () => {
        root.render(
          createElement(
            I18nProvider,
            { initialLocale: 'en', initialPreference: 'en', persist: false },
            createElement(Provider, { delay: 0 }, next),
          ),
        );
      });
      await flush();
    };
    return { host, render };
  }

  it('scenario 28: shows loading state without faking zero and jumps straight to project skills tab on card click', async () => {
    let resolveAlphaSkills!: (res: ProjectSkillsResponse) => void;
    let resolveBetaSkills!: (res: ProjectSkillsResponse) => void;
    const alphaPending = new Promise<ProjectSkillsResponse>((resolve) => {
      resolveAlphaSkills = resolve;
    });
    const betaPending = new Promise<ProjectSkillsResponse>((resolve) => {
      resolveBetaSkills = resolve;
    });

    vi.spyOn(api, 'listProjects').mockResolvedValue({
      items: [
        makeProjectSummary({ id: 'alpha', name: 'Alpha Studio' }),
        makeProjectSummary({ id: 'beta', name: 'Beta Empty' }),
      ],
    });
    vi.spyOn(api, 'listUpstreams').mockResolvedValue({ globalRevision: 'rev-1', items: [] });
    vi.spyOn(api, 'fetchProjectDetail').mockResolvedValue({
      id: 'beta',
      revision: 'rev-b1',
      entryUrl: 'http://127.0.0.1:18765/gateway?project=beta',
      rootExists: true,
      manifest: {
        name: 'Beta Empty',
        root: 'D:/Workspaces/beta',
        description: null,
        note: null,
        color: '#3B82F6',
        upstreams: {},
        disabledTools: [],
      },
      services: [],
      onlineSessions: [],
      recentCall: null,
      callStats7d: [],
      knownAgents: [],
    });
    vi.spyOn(api, 'previewProjectTools').mockResolvedValue({
      project: 'beta',
      agent: 'all',
      totalTools: 0,
      estimatedTokens: 0,
      instructions: null,
      tools: [],
    });
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: 'rev-t1',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });
    vi.spyOn(api, 'fetchOverview').mockResolvedValue(makeEmptyOverview());
    vi.spyOn(skillsApi, 'listSkills').mockResolvedValue({
      storeDir: 'C:/zevan/skills',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: 'C:/users/me/.agents/skills',
      skills: [],
      tags: [],
      targets: [],
      groupNotes: {},
    });
    vi.spyOn(skillsApi, 'fetchProjectSkillCounts').mockImplementation(async () => ({
      alpha: (await alphaPending).entries.length,
      beta: (await betaPending).entries.length,
    }));
    vi.spyOn(skillsApi, 'fetchProjectSkills').mockImplementation((pid) => {
      if (pid === 'alpha') return alphaPending;
      return betaPending;
    });

    const { host, render } = mountUi(createElement(ProjectsHost));
    await render();

    const alphaEntry = host.findFirst(
      (el) => el.getAttribute('data-testid') === 'project-card-skills-entry-alpha',
    );
    const betaEntry = host.findFirst(
      (el) => el.getAttribute('data-testid') === 'project-card-skills-entry-beta',
    );
    expect(alphaEntry?.getAttribute('aria-busy')).toBe('true');
    expect(alphaEntry?.textContent).toContain('Skills…');
    expect(betaEntry?.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      resolveAlphaSkills({
        projectId: 'alpha',
        projectName: 'Alpha Studio',
        projectRoot: 'D:/Workspaces/alpha',
        primarySkillsDir: 'D:/Workspaces/alpha/.agents/skills',
        junctionRedirection: null,
        entries: [makeEntry(), makeEntry({ dirName: 'second', path: 'D:/Workspaces/alpha/s2' })],
      });
      resolveBetaSkills({
        projectId: 'beta',
        projectName: 'Beta Empty',
        projectRoot: 'D:/Workspaces/beta',
        primarySkillsDir: 'D:/Workspaces/beta/.agents/skills',
        junctionRedirection: null,
        entries: [],
      });
    });
    await flush();

    expect(
      host.findFirst((el) => el.getAttribute('data-testid') === 'project-card-skills-entry-alpha')
        ?.textContent,
    ).toContain('2 skills');
    const zeroEntry = host.findFirst(
      (el) => el.getAttribute('data-testid') === 'project-card-skills-entry-beta',
    );
    expect(zeroEntry?.textContent).toContain('0 skills');

    // Clicking the zero-count skills entry jumps directly to the project's Skills tab
    await act(async () => {
      zeroEntry?.click();
    });
    await flush(6);

    const activeSkillsTab = host.findFirst(
      (el) => el.getAttribute('role') === 'tab' && el.getAttribute('aria-selected') === 'true',
    );
    expect(activeSkillsTab?.textContent).toContain('Skills (0)');
  });

  it('scenarios 27, 29 & 30: completes empty-library GitHub add return, preselects new skill, and surfaces Git exclude failures without success toast', async () => {
    const addedSkill = makeSkillSummary();
    let currentLibrary: SkillSummaryDto[] = [];

    vi.spyOn(skillsApi, 'fetchProjectSkills').mockResolvedValue({
      projectId: 'alpha',
      projectName: 'Alpha Studio',
      projectRoot: 'D:/Workspaces/alpha',
      primarySkillsDir: 'D:/Workspaces/alpha/.agents/skills',
      junctionRedirection: null,
      entries: [makeEntry()],
    });
    vi.spyOn(skillsApi, 'listSkills').mockImplementation(async () => ({
      storeDir: 'C:/zevan/skills',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: 'C:/users/me/.agents/skills',
      skills: currentLibrary,
      tags: [],
      targets: [],
      groupNotes: {},
    }));
    vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({ targets: [] });
    vi.spyOn(api, 'listProjects').mockResolvedValue({ items: [] });
    vi.spyOn(skillsApi, 'inspectGitSkills').mockResolvedValue({
      stagingId: 'stg-1',
      sourceType: 'git',
      sourceRef: 'https://github.com/acme/repo',
      sourceCommit: 'abc123',
      fallbackReason: null,
      candidates: [
        {
          subpath: '.',
          dirName: 'git-helper',
          displayName: 'Git Helper',
          description: 'Helps manage branches cleanly',
          tags: [],
          contentHash: 'hash-git-helper',
          fileCount: 1,
          totalBytes: 120,
          warnings: [],
        },
      ],
    });
    vi.spyOn(v030Api, 'previewProjectGitExclude').mockResolvedValue({
      state: 'applied',
      showLocalOnlyHint: true,
      excludeFilePath: 'D:/Workspaces/alpha/.git/info/exclude',
      excludePattern: '.agents/skills/git-helper',
      failureReason: null,
    });
    vi.spyOn(v030Api, 'recognizeGitSkillSource').mockResolvedValue({
      valid: true,
      kind: 'owner_repo',
      owner: 'acme',
      repo: 'repo',
      canonicalRef: 'https://github.com/acme/repo',
      examples: [],
    });
    vi.spyOn(v030Api, 'commitImportAndInstall').mockImplementation(async () => {
      currentLibrary = [addedSkill];
      return { skills: [addedSkill], installOutcomes: [] };
    });
    vi.spyOn(skillsApi, 'installSkill').mockResolvedValue({
      ok: true,
      install: {
        id: 'inst-fail-exc',
        skillId: addedSkill.id,
        targetKind: 'project',
        targetId: 'alpha',
        targetClientId: 'shared',
        targetName: 'Alpha Studio',
        iconId: 'shared',
        targetPath: 'D:/Workspaces/alpha/.agents/skills/git-helper',
        mode: 'link',
        fallbackReason: null,
        health: 'ok',
        readsShared: false,
        gitExcluded: false,
        gitTracked: false,
        scopeConflict: null,
        shadowWarning: null,
        contentHash: 'hash-git-helper',
        installedAt: 1700000100,
      },
      fallbackReason: null,
      conflict: null,
    });
    const successSpy = vi.spyOn(appToast, 'success').mockImplementation(() => {});
    const errorSpy = vi.spyOn(appToast, 'error').mockImplementation(() => {});

    const { host, render } = mountUi(
      createElement(ProjectSkillsTab, {
        projectId: 'alpha',
        projectName: 'Alpha Studio',
        renderAddSkillModal: (modalProps) => createElement(SkillAddModal, modalProps),
      }),
    );
    await render();

    // Scenario 29: row separates repo_native origin from unmanaged status
    const repoRow = host.findFirst(
      (el) => el.getAttribute('data-testid') === 'project-skill-row-repo-lint',
    );
    expect(repoRow?.getAttribute('data-origin')).toBe('repo_native');
    expect(repoRow?.getAttribute('data-management')).toBe('unmanaged');

    // Scenario 27: open install dialog on empty library -> search hidden, GitHub CTA opens SkillAddModal
    await act(async () => {
      host
        .findFirst((el) => el.tagName === 'BUTTON' && el.textContent.includes('Install from'))
        ?.click();
    });
    await flush();
    expect(
      host.findFirst((el) => el.getAttribute('data-testid') === 'project-install-empty-library'),
    ).not.toBeNull();
    expect(
      host.findFirst((el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'search'),
    ).toBeNull();

    await act(async () => {
      host
        .findFirst((el) => el.tagName === 'BUTTON' && el.textContent.includes('Add from GitHub'))
        ?.click();
    });
    await flush();
    expect(
      host.findFirst((el) => el.getAttribute('data-add-project-context') === 'alpha'),
    ).not.toBeNull();

    // Paste GitHub repo and inspect -> commit returns directly to project install dialog with skill preselected
    const gitInput = host.findFirst((el) => el.getAttribute('data-add-git-input') === 'true');
    await act(async () => {
      invokeInputChange(gitInput, 'acme/repo');
    });
    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-add-git-inspect') === 'true')?.click();
    });
    await flush();

    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-add-commit-btn') === 'true')?.click();
    });
    await flush();

    expect(
      host.findFirst((el) => el.getAttribute('data-testid') === 'project-install-return-banner'),
    ).not.toBeNull();
    expect(
      host
        .findFirst((el) => el.getAttribute('data-skill-id') === addedSkill.id)
        ?.getAttribute('data-preselected'),
    ).toBe('true');

    // Scenario 30: installing when git exclude fails must NOT report success
    successSpy.mockClear();
    await act(async () => {
      host
        .findFirst(
          (el) => el.tagName === 'BUTTON' && el.textContent.includes('Install 1 to Alpha Studio'),
        )
        ?.click();
    });
    await flush();

    expect(
      host.findFirst((el) => el.getAttribute('data-git-exclude-status') === 'exclude_failed'),
    ).not.toBeNull();
    expect(successSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });
});
