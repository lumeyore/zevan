import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import type { ProjectSummary } from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import type { SkillClientDto, SkillDetailResponse, SkillSummaryDto } from '@/lib/skills-api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  fetchSkillDetail: vi.fn(),
  listSkillClients: vi.fn(),
  listSkillTags: vi.fn(),
  listProjects: vi.fn(),
  readSkillFile: vi.fn(),
  listUnmanagedSkillFiles: vi.fn(),
  readUnmanagedSkillFile: vi.fn(),
  adoptSkills: vi.fn(),
  adoptAndInstallTargets: vi.fn(),
  installSkillTargets: vi.fn(),
  openSkillPath: vi.fn(),
  appToast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
  copyWithToast: vi.fn(),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    fetchSkillDetail: mocks.fetchSkillDetail,
    listSkillClients: mocks.listSkillClients,
    listSkillTags: mocks.listSkillTags,
    readSkillFile: mocks.readSkillFile,
    listUnmanagedSkillFiles: mocks.listUnmanagedSkillFiles,
    readUnmanagedSkillFile: mocks.readUnmanagedSkillFile,
    adoptSkills: mocks.adoptSkills,
    openSkillPath: mocks.openSkillPath,
  };
});

vi.mock('@/lib/skills-v030-api', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/skills-v030-api')>('@/lib/skills-v030-api');
  return {
    ...actual,
    adoptAndInstallTargets: mocks.adoptAndInstallTargets,
    installSkillTargets: mocks.installSkillTargets,
  };
});

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return {
    ...actual,
    listProjects: mocks.listProjects,
  };
});

vi.mock('@/lib/toast', () => ({
  appToast: mocks.appToast,
  copyWithToast: mocks.copyWithToast,
}));

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <div data-mock-dialog="true">{children}</div> : null,
    DialogContent: ({ children, ...rest }: Record<string, unknown>) => {
      const { onCloseAutoFocus: _omit, ...domProps } = rest;
      return <div {...domProps}>{children as ReactNode}</div>;
    },
    DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
    DialogFooter: ({ children, ...rest }: Record<string, unknown>) => (
      <div {...rest}>{children as ReactNode}</div>
    ),
  };
});

import { SkillDetailView } from './SkillDetailView';
import { SkillInstallModal } from './SkillInstallModal';
import { SkillSummaryText } from './SkillSummaryText';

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

const CLIENTS: SkillClientDto[] = [
  {
    id: 'claude-code',
    targetKind: 'client',
    displayName: 'Claude Code',
    iconId: 'claude-code',
    globalDir: '/mock/workspace/.claude/skills',
    defaultGlobalDir: '/mock/workspace/.claude/skills',
    projectRelDir: '.claude/skills',
    readsShared: false,
    readsGlobalUniversal: false,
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

const PROJECTS: ProjectSummary[] = [
  {
    id: 'proj-1',
    name: 'Workspace One',
    rawName: 'proj-1',
    root: '/work/one',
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

function makeSkill(overrides?: Partial<SkillSummaryDto>): SkillSummaryDto {
  return {
    id: 'skill-1',
    dirName: 'code-reviewer',
    displayName: 'Code Reviewer',
    description:
      'Reviews pull requests thoroughly across security boundaries, architecture cohesion, and test quality with clear remediation steps.',
    variantNote: null,
    sourceType: 'git',
    sourceRef: 'https://github.com/acme/code-reviewer',
    sourceSubpath: null,
    sourceCommit: 'abc1234',
    hasUpstreamUpdate: false,
    libraryDir: '/library/code-reviewer',
    contentHash: 'hash111',
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    createdAt: 1700000000,
    updatedAt: 1700000100,
    ...overrides,
  };
}

describe('Skill Detail Overview, Metadata Folding, Adopt Value, and Cross-Client Install (23-26, 31-32)', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    vi.stubGlobal('requestAnimationFrame', dom.win.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.win.cancelAnimationFrame);
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    cleanupDom = dom.cleanup;
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);
    mocks.listSkillClients.mockResolvedValue({ targets: CLIENTS });
    mocks.listSkillTags.mockResolvedValue({ tags: [] });
    mocks.listProjects.mockResolvedValue({ items: PROJECTS });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cleanupDom();
    vi.unstubAllGlobals();
  });

  const renderNode = async (node: ReactNode) => {
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>{node}</TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();
  };

  it('scenario 24 & 25: opens Overview by default without file tree, shows header actions/version, folds frontmatter, and renders raw body', async () => {
    const rawMd = [
      '---',
      'name: code-reviewer',
      'description: Reviews pull requests thoroughly across security boundaries, architecture cohesion, and test quality with clear remediation steps.',
      'author: acme',
      '---',
      '',
      '# Review Checklist',
      '',
      'Inspect changed lines before approving.',
    ].join('\n');

    const detailRes: SkillDetailResponse = {
      skill: makeSkill(),
      files: [
        { relPath: 'SKILL.md', isBinary: false, sizeBytes: rawMd.length, contentHash: 'h1' },
        { relPath: 'scripts/check.sh', isBinary: false, sizeBytes: 42, contentHash: 'h2' },
      ],
      versions: [
        {
          id: 'ver-2',
          skillId: 'skill-1',
          versionNum: 2,
          trigger: 'edit',
          note: 'Edit',
          contentHash: 'hv2',
          fileCount: 2,
          totalBytes: 200,
          createdAt: 1700000200,
        },
      ],
    };
    mocks.fetchSkillDetail.mockResolvedValue(detailRes);
    mocks.readSkillFile.mockResolvedValue({
      relPath: 'SKILL.md',
      text: rawMd,
      isBinary: false,
      isTooLarge: false,
      sizeBytes: rawMd.length,
      contentHash: 'h1',
    });

    await renderNode(<SkillDetailView skillId="skill-1" projects={PROJECTS} onBack={vi.fn()} />);

    // Header shows UI-font title, source badge, version v2, summary, and Add Location action
    const titleEl = must(byAttr(container, 'data-detail-title', 'true'), 'title');
    expect(titleEl.textContent).toBe('Code Reviewer');
    expect(titleEl.className).not.toContain('font-mono');
    expect(byAttr(container, 'data-detail-source-badge', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-detail-version-badge', 'true')?.textContent).toContain('v2');
    expect(byAttr(container, 'data-detail-add-location', 'true')).not.toBeNull();

    // P1-9: ordinary tab counts use tabular-nums without font-mono
    for (const tabKey of ['files', 'targets', 'versions']) {
      const countEl = must(byAttr(container, 'data-detail-tab-count', tabKey), `${tabKey} count`);
      expect(countEl.className).toContain('tabular-nums');
      expect(countEl.className).not.toContain('font-mono');
    }

    // Files tab is active immediately; SKILL.md preview collapses frontmatter by default
    expect(byAttr(container, 'data-detail-overview-tab', 'true')).toBeNull();
    expect(byAttr(container, 'data-skill-file-workbench', 'true')).not.toBeNull();
    expect(container.textContent).toContain('Review Checklist');
    expect(container.textContent).toContain('Inspect changed lines before approving.');

    // Frontmatter metadata is expanded by default and supports manual collapse/re-expand
    expect(byAttr(container, 'data-frontmatter-collapse-body', 'true')?.textContent).toContain(
      'acme',
    );
    await act(async () => {
      must(byAttr(container, 'data-frontmatter-collapse-toggle', 'true')).click();
    });
    expect(byAttr(container, 'data-frontmatter-collapse-body', 'true')).toBeNull();
    await act(async () => {
      must(byAttr(container, 'data-frontmatter-collapse-toggle', 'true')).click();
    });
    expect(byAttr(container, 'data-frontmatter-collapse-body', 'true')?.textContent).toContain(
      'acme',
    );

    // Clicking Add Location opens install selector
    await act(async () => {
      must(byAttr(container, 'data-detail-add-location', 'true')).click();
    });
    await flush();
    expect(byAttr(container, 'data-skill-install-modal', 'true')).not.toBeNull();
  });

  it('scenario 26: unmanaged skill previews read-only file workbench directly and explains copy-only library value before adopting', async () => {
    mocks.listUnmanagedSkillFiles.mockResolvedValue({
      dirPath: '/mock/workspace/.claude/skills/helper',
      files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 40, contentHash: 'h1' }],
    });
    mocks.readUnmanagedSkillFile.mockResolvedValue({
      relPath: 'SKILL.md',
      text: '# Helper\nOriginal read-only content',
      isBinary: false,
      sizeBytes: 40,
    });
    mocks.adoptSkills.mockResolvedValue({
      adopted: [makeSkill({ id: 'sk-adopted', dirName: 'helper' })],
    });
    const onAdopted = vi.fn();

    await renderNode(
      <SkillDetailView
        mode="external"
        externalPreview={{
          dirPath: '/mock/workspace/.claude/skills/helper',
          dirName: 'helper',
          displayName: 'Helper',
          description: 'Local helper skill from Claude Code.',
          sourceName: 'Claude Code',
          sourceClientId: 'claude-code',
          backLabel: 'Local Skills',
          onBack: vi.fn(),
          onAdopted,
        }}
      />,
    );

    // Unmanaged item opens directly into single-row header + read-only SkillFileWorkbench with InfoTooltip value hint
    expect(byAttr(container, 'data-detail-overview-tab', 'true')).toBeNull();
    expect(byAttr(container, 'data-external-files-panel', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-skill-file-workbench', 'true')).not.toBeNull();
    expect(container.textContent).toContain('Original read-only content');
    const externalHeader = must(
      byAttr(container, 'data-external-detail-header', 'true'),
      'external detail header',
    );
    expect(externalHeader.textContent).not.toContain('Manage version history');
    expect(externalHeader.textContent).not.toContain('/mock/workspace/.claude/skills/helper');
    expect(externalHeader.textContent).not.toContain('Local helper skill from Claude Code.');
    const infoTrigger = must(
      byAttr(container, 'data-external-value-hint', 'true')?.findFirst(
        (el) => el.tagName === 'BUTTON',
      ),
      'external info tooltip trigger',
    );
    await act(async () => {
      infoTrigger.click();
    });
    expect(container.ownerDocument.body.textContent).toContain(
      'Manage version history and install to other clients after import.',
    );

    // Clicking Import opens pre-import impact confirmation; cancelling performs zero writes
    await act(async () => {
      must(byAttr(container, 'data-external-adopt', 'true')).click();
    });
    const confirmModal = must(byAttr(container, 'data-skill-adopt-confirm-dialog', 'true'));
    expect(confirmModal.textContent).toContain('/mock/workspace/.claude/skills/helper');
    expect(confirmModal.textContent).toContain('original directory stays unchanged');
    expect(mocks.adoptSkills).not.toHaveBeenCalled();

    await act(async () => {
      must(byAttr(container, 'data-adopt-confirm-cancel', 'true')).click();
    });
    expect(mocks.adoptSkills).not.toHaveBeenCalled();

    // Confirming executes adoptSkills once
    await act(async () => {
      must(byAttr(container, 'data-external-adopt', 'true')).click();
    });
    await act(async () => {
      must(byAttr(container, 'data-adopt-confirm-submit', 'true')).click();
    });
    await flush();
    expect(mocks.adoptSkills).toHaveBeenCalledTimes(1);
    expect(onAdopted).toHaveBeenCalledWith('sk-adopted');
  });

  it('scenario 23: installs an unmanaged Claude Code skill directly to Codex with single-target retry and zero duplicate library copies', async () => {
    mocks.adoptAndInstallTargets.mockResolvedValue({
      skillId: 'sk-cc',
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
          errorCode: 'io_error',
          errorMessage: 'codex folder locked',
        },
      ],
    });
    mocks.installSkillTargets.mockResolvedValue({
      skillId: 'sk-cc',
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
    const onUpdated = vi.fn();

    await renderNode(
      <SkillInstallModal
        open
        onOpenChange={onOpenChange}
        unmanagedSource={{
          dirName: 'grill-me',
          displayName: 'Grill Me',
          dirPath: '/mock/workspace/.claude/skills/grill-me',
          sourceClientId: 'claude-code',
          sourceName: 'Claude Code',
        }}
        clients={CLIENTS}
        projects={PROJECTS}
        onUpdated={onUpdated}
      />,
    );

    expect(byAttr(container, 'data-install-unmanaged-note', 'true')).not.toBeNull();
    await act(async () => {
      must(byAttr(container, 'data-install-target-check', 'client:codex')).click();
    });
    await act(async () => {
      must(byAttr(container, 'data-skill-install-submit', 'true')).click();
    });
    await flush();

    // Failed Codex install shows per-target retry; adoptAndInstallTargets was called once
    expect(mocks.adoptAndInstallTargets).toHaveBeenCalledTimes(1);
    expect(byAttr(container, 'data-install-target-error', 'client:codex')?.textContent).toContain(
      'codex folder locked',
    );
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    // Retrying Codex reuses resolved skill ID and never calls adoptAndInstallTargets again
    await act(async () => {
      must(byAttr(container, 'data-install-target-retry', 'client:codex')).click();
    });
    await flush();
    expect(mocks.adoptAndInstallTargets).toHaveBeenCalledTimes(1);
    expect(mocks.installSkillTargets).toHaveBeenCalledTimes(1);
    expect(onUpdated).toHaveBeenCalledWith('sk-cc');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('scenario 31: SkillSummaryText stays single-line in UI font with keyboard focusability and expandable long text', async () => {
    const longDesc =
      'Comprehensive release checklist covering build integrity, localized string parity, accessibility focus restoration, and non-destructive filesystem guards.';
    await renderNode(<SkillSummaryText text={longDesc} expandable />);

    const summaryLine = must(byAttr(container, 'data-skill-summary-line', 'true'), 'summary line');
    expect(summaryLine.tagName).toBe('BUTTON');
    expect(summaryLine.getAttribute('title')).toBe(longDesc);
    expect(summaryLine.className).toContain('truncate');
    expect(summaryLine.className).not.toContain('font-mono');

    await act(async () => {
      must(byAttr(container, 'data-skill-summary-toggle', 'true')).click();
    });
    expect(byAttr(container, 'data-skill-summary-text', 'expanded')).not.toBeNull();
  });

  it('P1-7 install modal: rolls back installing badge when adoptAndInstallTargets rejects', async () => {
    mocks.adoptAndInstallTargets.mockRejectedValueOnce(new Error('network timeout'));
    const onOpenChange = vi.fn();

    await renderNode(
      <SkillInstallModal
        open
        onOpenChange={onOpenChange}
        unmanagedSource={{
          dirName: 'grill-me',
          displayName: 'Grill Me',
          dirPath: '/mock/workspace/.claude/skills/grill-me',
          sourceClientId: 'claude-code',
          sourceName: 'Claude Code',
        }}
        clients={CLIENTS}
        projects={PROJECTS}
      />,
    );

    await act(async () => {
      must(byAttr(container, 'data-install-target-check', 'client:codex')).click();
    });
    await act(async () => {
      must(byAttr(container, 'data-skill-install-submit', 'true')).click();
    });
    await flush();

    expect(mocks.appToast.error).toHaveBeenCalled();
    expect(byAttr(container, 'data-skill-install-submit', 'true')?.disabled).toBe(false);
    expect(container.textContent).not.toContain('Installing…');
  });
});
