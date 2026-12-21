import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ProjectSkillsTab } from '@/components/project-skills-tab';
import * as api from '@/lib/api';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import * as skillsApi from '@/lib/skills-api';
import * as v030Api from '@/lib/skills-v030-api';
import { SkillAddModal } from '@/pages/skills/library/SkillAddModal';
import { SkillInstallModal } from '@/pages/skills/library/SkillInstallModal';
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

function findByAttr(root: MiniElement, attr: string, value?: string): MiniElement | null {
  return root.findFirst((el) =>
    value === undefined ? el.hasAttribute(attr) : el.getAttribute(attr) === value,
  );
}

function setInput(el: MiniElement | null, value: string) {
  if (!el) throw new Error('Missing input element');
  el.value = value;
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const props = key
    ? (el as unknown as Record<string, { onChange?: (ev: { target: { value: string } }) => void }>)[
        key
      ]
    : null;
  props?.onChange?.({ target: { value } });
}

async function flush(ticks = 12) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeClient(id: string, displayName: string): skillsApi.SkillClientDto {
  return {
    id,
    targetKind: 'client',
    displayName,
    iconId: id,
    isCustom: false,
    readsShared: false,
    readsGlobalUniversal: false,
    detected: true,
    globalDir: `/mock/${id}/skills`,
    defaultGlobalDir: `/mock/${id}/skills`,
    projectRelDir: `.${id}/skills`,
    hasPathOverride: false,
  };
}

describe('Zevan v0.3.0 add, install, retry, and project git-exclude wiring', () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    vi.restoreAllMocks();
    cleanup?.();
    cleanup = null;
  });

  function mountUi(node: ReactNode) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    vi.stubGlobal('sessionStorage', { getItem: () => 'zv_adm_test' });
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
    cleanup = () => {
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

  it('wires adopt-and-install + install-targets retry without rewriting succeeded project (targetClientId=shared)', async () => {
    const adoptAndInstallSpy = vi.spyOn(v030Api, 'adoptAndInstallTargets').mockResolvedValue({
      skillId: 'sk-adopted-shared',
      createdLibraryCopy: true,
      succeededCount: 1,
      conflictCount: 0,
      failedCount: 1,
      results: [
        {
          targetKind: 'client',
          targetId: 'codex',
          targetClientId: '',
          targetName: 'Codex',
          status: 'failed',
          errorCode: 'io_error',
          errorMessage: 'permission denied',
        },
        {
          targetKind: 'project',
          targetId: 'proj-alpha',
          targetClientId: 'shared',
          targetName: 'Alpha Repo',
          status: 'installed',
        },
      ],
    });
    const installTargetsSpy = vi.spyOn(v030Api, 'installSkillTargets').mockResolvedValue({
      skillId: 'sk-adopted-shared',
      createdLibraryCopy: false,
      succeededCount: 1,
      conflictCount: 0,
      failedCount: 0,
      results: [
        {
          targetKind: 'client',
          targetId: 'codex',
          targetClientId: '',
          targetName: 'Codex',
          status: 'installed',
        },
      ],
    });

    const onUpdated = vi.fn();
    const { host, render } = mountUi(
      createElement(SkillInstallModal, {
        open: true,
        onOpenChange: vi.fn(),
        unmanagedSource: {
          dirName: 'review-skill',
          dirPath: '/mock/claude/review-skill',
          sourceClientId: 'claude',
          sourceName: 'Claude Code',
        },
        clients: [makeClient('codex', 'Codex')],
        projects: [{ id: 'proj-alpha', name: 'Alpha Repo', root: '/repo/alpha' }],
        onUpdated,
      }),
    );
    await render();

    await act(async () => {
      findByAttr(host, 'data-install-target-check', 'client:codex')?.click();
      findByAttr(host, 'data-install-target-check', 'project:proj-alpha')?.click();
    });
    await act(async () => {
      findByAttr(host, 'data-skill-install-submit', 'true')?.click();
    });
    await flush();

    expect(adoptAndInstallSpy).toHaveBeenCalledTimes(1);
    expect(adoptAndInstallSpy).toHaveBeenCalledWith({
      sourcePath: '/mock/claude/review-skill',
      variantNote: null,
      targets: [
        expect.objectContaining({ targetKind: 'client', targetId: 'codex', targetClientId: null }),
        expect.objectContaining({
          targetKind: 'project',
          targetId: 'proj-alpha',
          targetClientId: 'shared',
        }),
      ],
    });

    expect(
      findByAttr(host, 'data-install-target-option', 'project:proj-alpha')?.findFirst(
        (el) => el.getAttribute('data-install-outcome-status') === 'succeeded',
      ),
    ).not.toBeNull();

    // Retrying Codex only sends Codex via installSkillTargets and never re-writes Alpha Repo
    await act(async () => {
      findByAttr(host, 'data-install-target-retry', 'client:codex')?.click();
    });
    await flush();

    expect(adoptAndInstallSpy).toHaveBeenCalledTimes(1);
    expect(installTargetsSpy).toHaveBeenCalledTimes(1);
    expect(installTargetsSpy).toHaveBeenCalledWith('sk-adopted-shared', {
      targets: [
        expect.objectContaining({ targetKind: 'client', targetId: 'codex', targetClientId: null }),
      ],
    });
  });

  it('wires git/recognize, commit-and-install, and project git-exclude/preview', async () => {
    const recognizeSpy = vi
      .spyOn(v030Api, 'recognizeGitSkillSource')
      .mockImplementation(async ({ source }: { source: string }) => {
        if (source === 'acme/skills') {
          return {
            valid: true,
            kind: 'owner_repo',
            owner: 'acme',
            repo: 'skills',
            canonicalRef: 'https://github.com/acme/skills',
            examples: [],
          };
        }
        return {
          valid: false,
          errorCode: 'invalid_git_source',
          errorMessage: 'Unsupported input',
          examples: ['owner/repo', 'https://github.com/owner/repo'],
        };
      });
    vi.spyOn(skillsApi, 'inspectGitSkills').mockResolvedValue({
      stagingId: 'stg-v030',
      sourceType: 'git',
      sourceRef: 'https://github.com/acme/skills',
      sourceCommit: 'abc',
      fallbackReason: null,
      candidates: [
        {
          subpath: '.',
          dirName: 'acme-skill',
          displayName: 'Acme Skill',
          description: 'Added via v0.3.0',
          tags: [],
          contentHash: 'h-acme',
          fileCount: 1,
          totalBytes: 50,
          warnings: [],
        },
      ],
    });
    const commitAndInstallSpy = vi.spyOn(v030Api, 'commitImportAndInstall').mockResolvedValue({
      skills: [
        {
          id: 'sk-acme',
          dirName: 'acme-skill',
          displayName: 'Acme Skill',
        } as skillsApi.SkillSummaryDto,
      ],
      installOutcomes: [
        {
          skillId: 'sk-acme',
          createdLibraryCopy: true,
          succeededCount: 1,
          conflictCount: 0,
          failedCount: 0,
          results: [
            {
              targetKind: 'project',
              targetId: 'proj-alpha',
              targetClientId: 'shared',
              targetName: 'Alpha Repo',
              status: 'installed',
            },
          ],
        },
      ],
    });

    const { host, render } = mountUi(
      createElement(SkillAddModal, {
        open: true,
        onOpenChange: vi.fn(),
        clients: [makeClient('codex', 'Codex')],
        projects: [{ id: 'proj-alpha', name: 'Alpha Repo', root: '/repo/alpha' }],
        gitAutoInspectDelayMs: 5000,
      }),
    );
    await render();

    await act(async () => {
      setInput(findByAttr(host, 'data-add-git-input', 'true'), 'bad input');
    });
    await act(async () => {
      findByAttr(host, 'data-add-git-inspect', 'true')?.click();
    });
    await flush();
    expect(findByAttr(host, 'data-add-git-invalid', 'true')).not.toBeNull();

    await act(async () => {
      setInput(findByAttr(host, 'data-add-git-input', 'true'), 'acme/skills');
    });
    await act(async () => {
      findByAttr(host, 'data-add-git-inspect', 'true')?.click();
    });
    await flush();
    expect(recognizeSpy).toHaveBeenCalledWith({ source: 'acme/skills' }, expect.any(AbortSignal));

    await act(async () => {
      findByAttr(host, 'data-add-install-picker-toggle', 'true')?.click();
    });
    await act(async () => {
      findByAttr(host, 'data-install-target-check', 'project:proj-alpha')?.click();
    });
    await act(async () => {
      findByAttr(host, 'data-add-commit-btn', 'true')?.click();
    });
    await flush();
    expect(commitAndInstallSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        stagingId: 'stg-v030',
        targets: [
          expect.objectContaining({
            targetKind: 'project',
            targetId: 'proj-alpha',
            targetClientId: 'shared',
          }),
        ],
      }),
    );

    vi.spyOn(api, 'listProjects').mockResolvedValue({ items: [] });
    vi.spyOn(skillsApi, 'fetchProjectSkills').mockResolvedValue({
      projectId: 'proj-alpha',
      projectName: 'Alpha Repo',
      projectRoot: '/repo/alpha',
      primarySkillsDir: '/repo/alpha/.agents/skills',
      junctionRedirection: null,
      entries: [],
    });
    vi.spyOn(skillsApi, 'listSkills').mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/shared',
      skills: [
        {
          id: 'sk-acme',
          dirName: 'acme-skill',
          displayName: 'Acme Skill',
          description: '',
        } as skillsApi.SkillSummaryDto,
      ],
      tags: [],
      targets: [],
      groupNotes: {},
    });
    const gitPreviewSpy = vi.spyOn(v030Api, 'previewProjectGitExclude').mockResolvedValue({
      state: 'tracked_by_git',
      showLocalOnlyHint: false,
      excludeFilePath: '/repo/alpha/.git/info/exclude',
      excludePattern: '.agents/skills/acme-skill',
      failureReason: null,
    });

    await render(
      createElement(ProjectSkillsTab, { projectId: 'proj-alpha', projectName: 'Alpha Repo' }),
    );
    await act(async () => {
      host
        .findFirst((el) => el.tagName === 'BUTTON' && el.textContent.includes('Install from'))
        ?.click();
    });
    await flush();

    expect(gitPreviewSpy).toHaveBeenCalledWith(
      { projectId: 'proj-alpha', targetClientId: 'shared', dirName: 'acme-skill' },
      expect.any(AbortSignal),
    );
    expect(findByAttr(host, 'data-git-exclude-status', 'git_tracked')).not.toBeNull();
  });
});
