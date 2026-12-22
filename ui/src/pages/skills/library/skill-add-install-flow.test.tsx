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

function makeInspection(dirName: string): SkillImportInspectionDto {
  return {
    stagingId: `stg-${dirName}`,
    sourceType: 'git',
    sourceRef: 'https://github.com/acme/repo',
    sourceCommit: 'abc1234',
    fallbackReason: null,
    candidates: [
      {
        subpath: `skills/${dirName}`,
        dirName,
        displayName: dirName,
        description: `Summary for ${dirName}`,
        tags: [],
        contentHash: `hash-${dirName}`,
        fileCount: 2,
        totalBytes: 512,
        warnings: [],
      },
    ],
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
    id: 'shared',
    targetKind: 'shared',
    displayName: 'Shared Directory',
    iconId: 'shared',
    globalDir: '/mock/workspace/.agents/skills',
    defaultGlobalDir: '/mock/workspace/.agents/skills',
    projectRelDir: '.agents/skills',
    readsShared: true,
    readsGlobalUniversal: true,
    detected: true,
    isCustom: false,
    hasPathOverride: false,
  },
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

describe('Skills Direct Target Install, Project Return Callbacks, and Stability (23, 27, 32)', () => {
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

  it('scenario 23 & 32: switches commit mode, retries failed target without duplicate import, keeps fixed header, and restores focus', async () => {
    mocks.inspectGitSkills.mockResolvedValue(makeInspection('linter'));
    mocks.commitImportAndInstall.mockResolvedValue({
      skills: [makeSkill('sk-1', 'linter')],
      installOutcomes: [
        {
          skillId: 'sk-1',
          createdLibraryCopy: true,
          succeededCount: 1,
          conflictCount: 0,
          failedCount: 1,
          results: [
            {
              targetKind: 'project',
              targetId: 'proj-alpha',
              targetClientId: 'shared',
              targetName: 'Alpha App',
              status: 'installed',
            },
            {
              targetKind: 'client',
              targetId: 'codex',
              targetClientId: '',
              targetName: 'Codex',
              status: 'failed',
              errorCode: 'io_error',
              errorMessage: 'codex disk busy',
            },
          ],
        },
      ],
    });
    mocks.installSkillTargets.mockResolvedValue({
      skillId: 'sk-1',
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

    const focusSpy = vi.fn();
    const fakeTrigger = { focus: focusSpy, isConnected: true } as unknown as HTMLElement;
    const onOpenChange = vi.fn();

    await renderModal(
      <SkillAddModal
        open
        defaultTab="git"
        clients={SAMPLE_CLIENTS}
        projects={SAMPLE_PROJECTS}
        onOpenChange={onOpenChange}
        returnFocusTo={fakeTrigger}
      />,
    );

    expect(byAttr(container, 'data-add-fixed-header', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-add-scroll-body', 'true')).not.toBeNull();

    await act(async () => {
      setInput(must(byAttr(container, 'data-add-git-input', 'true')), 'acme/repo');
    });
    await act(async () => {
      must(byAttr(container, 'data-add-git-inspect', 'true')).click();
    });
    await flush();

    expect(
      must(byAttr(container, 'data-add-commit-btn', 'true')).getAttribute('data-add-commit-mode'),
    ).toBe('library-only');

    await act(async () => {
      must(byAttr(container, 'data-add-install-picker-toggle', 'true')).click();
    });
    await act(async () => {
      must(byAttr(container, 'data-install-target-check', 'project:proj-alpha')).click();
      must(byAttr(container, 'data-install-target-check', 'client:codex')).click();
    });
    expect(
      must(byAttr(container, 'data-add-commit-btn', 'true')).getAttribute('data-add-commit-mode'),
    ).toBe('add-and-install');

    await act(async () => {
      must(byAttr(container, 'data-add-commit-btn', 'true')).click();
    });
    await flush();

    expect(mocks.commitImportAndInstall).toHaveBeenCalledTimes(1);
    expect(byAttr(container, 'data-add-install-results', 'true')).not.toBeNull();
    const retryBtn = must(byAttr(container, 'data-install-target-retry', 'client:codex'));
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    await act(async () => {
      retryBtn.click();
    });
    await flush();
    expect(mocks.commitImportAndInstall).toHaveBeenCalledTimes(1);
    expect(mocks.installSkillTargets).toHaveBeenCalledTimes(1);
    expect(mocks.installSkillTargets).toHaveBeenCalledWith('sk-1', {
      targets: [
        expect.objectContaining({ targetKind: 'client', targetId: 'codex', targetClientId: null }),
      ],
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(focusSpy).toHaveBeenCalled();
  });

  it('scenario 27 callback: returns newly added skills for originating project and blocks mis-install on cancel or switch', async () => {
    mocks.inspectGitSkills.mockResolvedValue(makeInspection('helper'));
    mocks.commitImportAndInstall.mockResolvedValue({
      skills: [makeSkill('sk-new', 'helper')],
      installOutcomes: [],
    });
    const onReturn = vi.fn();
    const onCancel = vi.fn();

    await renderModal(
      <SkillAddModal
        open
        defaultTab="git"
        projectContext={{ projectId: 'proj-alpha', projectName: 'Alpha App' }}
        onOpenChange={vi.fn()}
        onAddedForProjectReturn={onReturn}
        onCancelProjectReturn={onCancel}
      />,
    );
    expect(byAttr(container, 'data-add-project-context', 'proj-alpha')).not.toBeNull();
    await act(async () => {
      must(byAttr(container, 'data-add-cancel-btn', 'true')).click();
    });
    expect(onCancel).toHaveBeenCalledWith('proj-alpha');
    expect(onReturn).not.toHaveBeenCalled();
    expect(mocks.installSkillTargets).not.toHaveBeenCalled();

    await renderModal(
      <SkillAddModal
        open={false}
        defaultTab="git"
        projectContext={{ projectId: 'proj-alpha', projectName: 'Alpha App' }}
        onOpenChange={vi.fn()}
      />,
    );
    await renderModal(
      <SkillAddModal
        open
        defaultTab="git"
        projectContext={{ projectId: 'proj-alpha', projectName: 'Alpha App' }}
        onOpenChange={vi.fn()}
        onAddedForProjectReturn={onReturn}
      />,
    );
    await act(async () => {
      setInput(must(byAttr(container, 'data-add-git-input', 'true')), 'acme/helper');
    });
    await act(async () => {
      must(byAttr(container, 'data-add-git-inspect', 'true')).click();
    });
    await flush();
    expect(
      must(byAttr(container, 'data-add-commit-btn', 'true')).getAttribute('data-add-commit-mode'),
    ).toBe('project-return');
    await act(async () => {
      must(byAttr(container, 'data-add-commit-btn', 'true')).click();
    });
    await flush();
    expect(onReturn).toHaveBeenCalledWith({
      projectId: 'proj-alpha',
      addedSkills: [expect.objectContaining({ id: 'sk-new' })],
      preselectedSkillIds: ['sk-new'],
    });
    expect(mocks.installSkillTargets).not.toHaveBeenCalled();

    onReturn.mockReset();
    await renderModal(
      <SkillAddModal
        open={false}
        defaultTab="git"
        projectContext={{ projectId: 'proj-alpha', projectName: 'Alpha App' }}
        onOpenChange={vi.fn()}
      />,
    );
    await renderModal(
      <SkillAddModal
        open
        defaultTab="git"
        projectContext={{ projectId: 'proj-alpha', projectName: 'Alpha App' }}
        onOpenChange={vi.fn()}
        onAddedForProjectReturn={onReturn}
      />,
    );
    await renderModal(
      <SkillAddModal
        open
        defaultTab="git"
        projectContext={{ projectId: 'proj-beta', projectName: 'Beta App' }}
        onOpenChange={vi.fn()}
        onAddedForProjectReturn={onReturn}
      />,
    );
    expect(byAttr(container, 'data-add-project-switched', 'true')).not.toBeNull();
    await act(async () => {
      setInput(must(byAttr(container, 'data-add-git-input', 'true')), 'acme/helper');
    });
    await act(async () => {
      must(byAttr(container, 'data-add-git-inspect', 'true')).click();
    });
    await flush();
    await act(async () => {
      must(byAttr(container, 'data-add-commit-btn', 'true')).click();
    });
    await flush();
    expect(onReturn).not.toHaveBeenCalled();
    expect(mocks.installSkillTargets).not.toHaveBeenCalled();
  });
});
