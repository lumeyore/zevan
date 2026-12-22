import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import type { ProjectSummary } from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import type { SkillClientDto, SkillImportInspectionDto, SkillSummaryDto } from '@/lib/skills-api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  inspectGitSkills: vi.fn(),
  commitImportAndInstall: vi.fn(),
  installSkillTargets: vi.fn(),
  recognizeGitSkillSource: vi.fn(),
  listSkillClients: vi.fn(),
  listSkills: vi.fn(),
  listProjects: vi.fn(),
  appToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    inspectGitSkills: mocks.inspectGitSkills,
    listSkillClients: mocks.listSkillClients,
    listSkills: mocks.listSkills,
    isTauriDesktop: () => false,
  };
});

vi.mock('@/lib/skills-v030-api', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/skills-v030-api')>('@/lib/skills-v030-api');
  return {
    ...actual,
    commitImportAndInstall: mocks.commitImportAndInstall,
    installSkillTargets: mocks.installSkillTargets,
    recognizeGitSkillSource: mocks.recognizeGitSkillSource,
  };
});

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, listProjects: mocks.listProjects };
});

vi.mock('@/lib/toast', () => ({ appToast: mocks.appToast, copyWithToast: vi.fn() }));

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <div data-mock-dialog="true">{children}</div> : null,
    DialogContent: ({ children, ...rest }: Record<string, unknown>) => (
      <div {...rest}>{children as ReactNode}</div>
    ),
    DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
    DialogFooter: ({ children, ...rest }: Record<string, unknown>) => (
      <div {...rest}>{children as ReactNode}</div>
    ),
  };
});

import { SkillAddModal } from './SkillAddModal';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function byAttr(root: MiniElement, attr: string, value?: string): MiniElement | null {
  return root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );
}

function setInput(el: MiniElement, value: string) {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const props = key ? ((el as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
  const onChange = props.onChange as ((ev: { target: { value: string } }) => void) | undefined;
  onChange?.({ target: { value } });
}

function makeMultiInspection(dirNames: readonly string[]): SkillImportInspectionDto {
  return {
    stagingId: `stg-${dirNames.join('-')}`,
    sourceType: 'git',
    sourceRef: 'https://github.com/acme/repo',
    sourceCommit: 'abc1234',
    fallbackReason: null,
    candidates: dirNames.map((dirName) => ({
      subpath: `skills/${dirName}`,
      dirName,
      displayName: dirName,
      description: `Summary for ${dirName}`,
      tags: [],
      contentHash: `hash-${dirName}`,
      fileCount: 2,
      totalBytes: 512,
      warnings: [],
    })),
  };
}

function makeSkill(id: string, dirName: string): SkillSummaryDto {
  return {
    id,
    dirName,
    displayName: dirName,
    description: `Description for ${dirName}`,
    variantNote: null,
    sourceType: 'git',
    sourceRef: 'https://github.com/acme/repo',
    sourceSubpath: null,
    sourceCommit: null,
    hasUpstreamUpdate: false,
    libraryDir: `/mock/library/${dirName}`,
    contentHash: 'h1',
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    createdAt: 1700000000,
    updatedAt: 1700000000,
  };
}

const SAMPLE_CLIENTS: SkillClientDto[] = [
  {
    id: 'codex',
    targetKind: 'client',
    displayName: 'Codex',
    iconId: 'codex',
    globalDir: '/mock/workspace/.codex/skills',
    defaultGlobalDir: '/mock/workspace/.codex/skills',
    projectRelDir: '.codex/skills',
    readsShared: false,
    readsGlobalUniversal: false,
    detected: true,
    isCustom: false,
    hasPathOverride: false,
  },
];

const SAMPLE_PROJECTS: ProjectSummary[] = [
  {
    id: 'proj-alpha',
    name: 'Alpha App',
    rawName: 'proj-alpha',
    root: '/mock/work/alpha',
    rootExists: true,
    description: null,
    note: null,
    color: null,
    revision: 'r1',
    upstreamCount: 0,
    projectUpstreamCount: 0,
    serviceNames: [],
    onlineSessions: 0,
    entryUrl: 'http://127.0.0.1',
  },
];

describe('SkillAddModal P1-7 Commit Rollback and Multi-Skill Conflict Accuracy', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    cleanupDom = dom.cleanup;
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);
    mocks.listSkillClients.mockResolvedValue({ targets: SAMPLE_CLIENTS });
    mocks.listProjects.mockResolvedValue({ items: SAMPLE_PROJECTS });
    mocks.listSkills.mockResolvedValue({ storeDir: '/mock/store/skills', skills: [] });
    mocks.recognizeGitSkillSource.mockImplementation(async ({ source }: { source: string }) => ({
      valid: true,
      kind: 'owner_repo',
      canonicalRef: source,
      examples: [],
    }));
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cleanupDom();
  });

  const renderModal = async (node: ReactNode) => {
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>{node}</TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();
  };

  const inspectAndSelectCodex = async () => {
    await act(async () => {
      setInput(must(byAttr(container, 'data-add-git-input', 'true')), 'acme/repo');
    });
    await act(async () => {
      must(byAttr(container, 'data-add-git-inspect', 'true')).click();
    });
    await flush();
    await act(async () => {
      must(byAttr(container, 'data-add-install-picker-toggle', 'true')).click();
    });
    await act(async () => {
      must(byAttr(container, 'data-install-target-check', 'client:codex')).click();
    });
  };

  it('rolls back install result stage on commitImportAndInstall error so user can retry or switch tabs', async () => {
    mocks.inspectGitSkills.mockResolvedValue(makeMultiInspection(['linter']));
    mocks.commitImportAndInstall
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce({
        skills: [makeSkill('sk-1', 'linter')],
        installOutcomes: [
          {
            skillId: 'sk-1',
            createdLibraryCopy: true,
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
          },
        ],
      });
    const onOpenChange = vi.fn();

    await renderModal(
      <SkillAddModal
        open
        defaultTab="git"
        clients={SAMPLE_CLIENTS}
        projects={SAMPLE_PROJECTS}
        onOpenChange={onOpenChange}
      />,
    );
    await inspectAndSelectCodex();

    await act(async () => {
      must(byAttr(container, 'data-add-commit-btn', 'true')).click();
    });
    await flush();

    expect(container.textContent).toContain('disk full');
    expect(byAttr(container, 'data-add-install-results', 'true')).toBeNull();
    const commitBtn = must(byAttr(container, 'data-add-commit-btn', 'true'), 'commit btn');
    expect(commitBtn.disabled).toBe(false);
    expect(must(byAttr(container, 'data-add-tab', 'local')).disabled).toBe(false);

    await act(async () => {
      commitBtn.click();
    });
    await flush();
    expect(mocks.commitImportAndInstall).toHaveBeenCalledTimes(2);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('resolves multi-skill conflicts by exact skillId and overwrites only the confirmed skill', async () => {
    mocks.inspectGitSkills.mockResolvedValue(makeMultiInspection(['alpha', 'beta', 'gamma']));
    const conflictBeta = {
      skillId: 'sk-b',
      targetKind: 'client' as const,
      targetId: 'codex',
      targetClientId: '',
      dirName: 'beta',
      targetPath: '/mock/workspace/.codex/skills/beta',
      existingHash: 'hb',
      existingFileCount: 3,
      gitTracked: false,
    };
    const conflictGamma = {
      skillId: 'sk-c',
      targetKind: 'client' as const,
      targetId: 'codex',
      targetClientId: '',
      dirName: 'gamma',
      targetPath: '/mock/workspace/.codex/skills/gamma',
      existingHash: 'hc',
      existingFileCount: 2,
      gitTracked: false,
    };

    mocks.commitImportAndInstall.mockResolvedValue({
      skills: [makeSkill('sk-a', 'alpha'), makeSkill('sk-b', 'beta'), makeSkill('sk-c', 'gamma')],
      installOutcomes: [
        {
          skillId: 'sk-a',
          createdLibraryCopy: true,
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
        },
        {
          skillId: 'sk-b',
          createdLibraryCopy: true,
          succeededCount: 0,
          conflictCount: 1,
          failedCount: 0,
          results: [
            {
              targetKind: 'client',
              targetId: 'codex',
              targetClientId: '',
              targetName: 'Codex',
              status: 'conflict',
              conflict: conflictBeta,
            },
          ],
        },
        {
          skillId: 'sk-c',
          createdLibraryCopy: true,
          succeededCount: 0,
          conflictCount: 1,
          failedCount: 0,
          results: [
            {
              targetKind: 'client',
              targetId: 'codex',
              targetClientId: '',
              targetName: 'Codex',
              status: 'conflict',
              conflict: conflictGamma,
            },
          ],
        },
      ],
    });

    mocks.installSkillTargets.mockImplementation(async (skillId: string) => ({
      skillId,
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
    }));

    const onOpenChange = vi.fn();
    await renderModal(
      <SkillAddModal
        open
        defaultTab="git"
        clients={SAMPLE_CLIENTS}
        projects={SAMPLE_PROJECTS}
        onOpenChange={onOpenChange}
      />,
    );
    await inspectAndSelectCodex();

    await act(async () => {
      must(byAttr(container, 'data-add-commit-btn', 'true')).click();
    });
    await flush();

    const findConfirmDialogDesc = () =>
      container
        .findAll((el) => el.tagName === 'P')
        .find((el) => el.textContent.includes('/.codex/'));
    expect(findConfirmDialogDesc()?.textContent).toContain('beta');
    expect(findConfirmDialogDesc()?.textContent).not.toContain('alpha');

    const findBtnByText = (text: string) =>
      container
        .findAll(
          (el) =>
            el.tagName === 'BUTTON' && el.getAttribute('data-install-target-conflict') === null,
        )
        .find((el) => el.textContent.trim() === text);
    await act(async () => {
      must(findBtnByText('Cancel'), 'cancel confirm').click();
    });
    await act(async () => {
      must(byAttr(container, 'data-install-target-conflict', 'client:codex')).click();
    });
    expect(findConfirmDialogDesc()?.textContent).toContain('beta');
    expect(findConfirmDialogDesc()?.textContent).not.toContain('alpha');

    await act(async () => {
      must(findBtnByText('Overwrite & Install'), 'overwrite beta').click();
    });
    await flush();
    expect(mocks.installSkillTargets).toHaveBeenCalledTimes(1);
    expect(mocks.installSkillTargets).toHaveBeenCalledWith('sk-b', {
      targets: [
        expect.objectContaining({
          targetKind: 'client',
          targetId: 'codex',
          forceOverwrite: true,
        }),
      ],
    });
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    await act(async () => {
      must(byAttr(container, 'data-install-target-conflict', 'client:codex')).click();
    });
    expect(findConfirmDialogDesc()?.textContent).toContain('gamma');
    expect(findConfirmDialogDesc()?.textContent).not.toContain('beta');

    await act(async () => {
      must(findBtnByText('Overwrite & Install'), 'overwrite gamma').click();
    });
    await flush();
    expect(mocks.installSkillTargets).toHaveBeenCalledTimes(2);
    expect(mocks.installSkillTargets).toHaveBeenLastCalledWith('sk-c', {
      targets: [
        expect.objectContaining({
          targetKind: 'client',
          targetId: 'codex',
          forceOverwrite: true,
        }),
      ],
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('retries only failed skills with localized errorCode and skips already-succeeded skills', async () => {
    mocks.inspectGitSkills.mockResolvedValue(makeMultiInspection(['alpha', 'beta']));
    mocks.commitImportAndInstall.mockResolvedValue({
      skills: [makeSkill('sk-a', 'alpha'), makeSkill('sk-b', 'beta')],
      installOutcomes: [
        {
          skillId: 'sk-a',
          createdLibraryCopy: true,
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
        },
        {
          skillId: 'sk-b',
          createdLibraryCopy: true,
          succeededCount: 0,
          conflictCount: 0,
          failedCount: 1,
          results: [
            {
              targetKind: 'client',
              targetId: 'codex',
              targetClientId: '',
              targetName: 'Codex',
              status: 'failed',
              errorCode: 'target_not_found',
              errorMessage: null,
            },
          ],
        },
      ],
    });
    mocks.installSkillTargets.mockResolvedValueOnce({
      skillId: 'sk-b',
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

    const onOpenChange = vi.fn();
    await renderModal(
      <SkillAddModal
        open
        defaultTab="git"
        clients={SAMPLE_CLIENTS}
        projects={SAMPLE_PROJECTS}
        onOpenChange={onOpenChange}
      />,
    );
    await inspectAndSelectCodex();

    await act(async () => {
      must(byAttr(container, 'data-add-commit-btn', 'true')).click();
    });
    await flush();

    expect(byAttr(container, 'data-install-target-error', 'client:codex')?.textContent).toContain(
      'Target client or project was not found.',
    );

    await act(async () => {
      must(byAttr(container, 'data-install-target-retry', 'client:codex')).click();
    });
    await flush();

    expect(mocks.installSkillTargets).toHaveBeenCalledTimes(1);
    expect(mocks.installSkillTargets).toHaveBeenCalledWith('sk-b', {
      targets: [
        expect.objectContaining({
          targetKind: 'client',
          targetId: 'codex',
          forceOverwrite: false,
        }),
      ],
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
