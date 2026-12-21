import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type {
  SkillDriftDiffResponse,
  SkillImportInspectionDto,
  SkillSummaryDto,
} from '@/lib/skills-api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  inspectGitSkills: vi.fn(),
  cancelSkillImportStaging: vi.fn(),
  commitImportAndInstall: vi.fn(),
  recognizeGitSkillSource: vi.fn(),
  compareSkillDrift: vi.fn(),
  resolveSkillDrift: vi.fn(),
  adoptSkills: vi.fn(),
  appToast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    inspectGitSkills: mocks.inspectGitSkills,
    cancelSkillImportStaging: mocks.cancelSkillImportStaging,
    compareSkillDrift: mocks.compareSkillDrift,
    resolveSkillDrift: mocks.resolveSkillDrift,
    adoptSkills: mocks.adoptSkills,
  };
});

vi.mock('@/lib/skills-v030-api', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/skills-v030-api')>('@/lib/skills-v030-api');
  return {
    ...actual,
    commitImportAndInstall: mocks.commitImportAndInstall,
    recognizeGitSkillSource: mocks.recognizeGitSkillSource,
  };
});

vi.mock('@/lib/toast', () => ({
  appToast: mocks.appToast,
  copyWithToast: vi.fn(),
}));

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? <div data-mock-dialog="true">{children}</div> : null,
    DialogContent: ({ children, ...rest }: Record<string, unknown>) => (
      <div {...rest}>{children as ReactNode}</div>
    ),
    DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
    DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
    DialogFooter: ({ children, ...rest }: Record<string, unknown>) => (
      <div {...rest}>{children as ReactNode}</div>
    ),
  };
});

import { SkillAddModal } from './SkillAddModal';
import { SkillVersionCompareModal } from './SkillVersionCompareModal';
import { parseUnifiedDiffToLines } from './skill-helpers';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

function byAttr(root: MiniElement, attr: string, value?: string): MiniElement | null {
  return root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );
}

function invokeInputChange(input: MiniElement, value: string) {
  const propsKey = Object.keys(input).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propsKey
    ? (input as unknown as Record<string, Record<string, unknown>>)[propsKey]
    : null;
  const onChange = reactProps?.onChange as
    | ((event: { target: { value: string } }) => void)
    | undefined;
  onChange?.({ target: { value } });
}

function makeSampleSkill(overrides?: Partial<SkillSummaryDto>): SkillSummaryDto {
  return {
    id: 'skill-1',
    dirName: 'code-reviewer',
    displayName: 'Code Reviewer',
    description: 'Reviews pull requests thoroughly.',
    variantNote: null,
    sourceType: 'manual',
    sourceRef: null,
    sourceSubpath: null,
    sourceCommit: null,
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

describe('Wave 2A Modals & Diff Helpers', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom({
      rafMode: 'noop',
      matchMediaDefault: false,
      canvasContext: false,
    });
    cleanupDom = dom.cleanup;
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cleanupDom();
  });

  it('supports Git fallback banner + security ack, drift resolution, and unified diff parsing', async () => {
    const parsedLines = parseUnifiedDiffToLines('@@ -1,3 +1,3 @@\n keep\n-before\n+after\n');
    expect(parsedLines).toEqual([
      { kind: 'ctx', oldLine: 1, newLine: 1, text: 'keep' },
      { kind: 'del', oldLine: 2, text: 'before' },
      { kind: 'add', newLine: 2, text: 'after' },
    ]);

    const inspection: SkillImportInspectionDto = {
      stagingId: 'src-git-1',
      sourceType: 'git',
      sourceRef: 'https://github.com/acme/repo',
      sourceCommit: 'deadbeef',
      fallbackReason: 'CLI unavailable; fell back to HTTPS archive',
      candidates: [
        {
          subpath: 'skills/linter',
          dirName: 'linter',
          displayName: 'Linter',
          description: 'Runs checks',
          tags: [],
          contentHash: 'cand-hash-1',
          fileCount: 2,
          totalBytes: 1024,
          warnings: [
            {
              severity: 'high',
              category: 'shell',
              filePath: 'run.sh',
              line: 3,
              message: 'Executes curl pipe',
              excerpt: 'curl foo | sh',
            },
          ],
        },
      ],
    };
    mocks.recognizeGitSkillSource.mockResolvedValue({
      valid: true,
      kind: 'github_repo',
      canonicalRef: 'https://github.com/acme/repo',
      examples: [],
    });
    mocks.inspectGitSkills.mockResolvedValue(inspection);
    mocks.commitImportAndInstall.mockResolvedValue({
      skills: [makeSampleSkill({ dirName: 'linter' })],
      installOutcomes: [],
    });

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider>
            <SkillAddModal open onOpenChange={vi.fn()} />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });

    await act(async () => {
      invokeInputChange(
        must(byAttr(container, 'data-add-git-input', 'true'), 'git input'),
        'https://github.com/acme/repo',
      );
    });
    await act(async () => {
      must(byAttr(container, 'data-add-git-inspect', 'true'), 'git inspect').click();
    });
    await flush();

    expect(byAttr(container, 'data-add-fallback-banner', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-add-security-warnings', 'true')).not.toBeNull();
    expect(must(byAttr(container, 'data-add-commit-btn', 'true'), 'commit btn').disabled).toBe(
      true,
    );

    await act(async () => {
      must(byAttr(container, 'data-add-security-ack', 'true'), 'security ack').click();
    });
    expect(must(byAttr(container, 'data-add-commit-btn', 'true'), 'commit btn').disabled).toBe(
      false,
    );

    await act(async () => {
      must(byAttr(container, 'data-add-commit-btn', 'true'), 'commit btn').click();
    });
    await flush();

    expect(mocks.commitImportAndInstall).toHaveBeenCalledWith({
      stagingId: 'src-git-1',
      selections: [
        {
          subpath: 'skills/linter',
          dirNameOverride: null,
          variantNote: null,
          extraTags: [],
        },
      ],
      targets: [],
    });

    const driftRes: SkillDriftDiffResponse = {
      librarySkillId: 'skill-1',
      libraryHash: '1111aaaa',
      targetHash: '2222bbbb',
      targetPath: '/mock/workspace/.codex/skills/code-reviewer',
      diffs: [
        {
          relPath: 'SKILL.md',
          status: 'modified',
          isBinary: false,
          addedLines: 1,
          removedLines: 1,
          unifiedDiff: '@@ -1 +1 @@\n-a\n+b\n',
        },
      ],
    };
    mocks.compareSkillDrift.mockResolvedValue(driftRes);
    mocks.resolveSkillDrift.mockResolvedValue({
      skill: makeSampleSkill(),
      actionTaken: 'writeback',
    });

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider>
            <SkillVersionCompareModal
              open
              onOpenChange={vi.fn()}
              targetPath="/mock/workspace/.codex/skills/code-reviewer"
              targetName="Codex"
              librarySkillId="skill-1"
              librarySkillName="code-reviewer"
            />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    await act(async () => {
      must(
        byAttr(container, 'data-drift-resolve', 'target_wins_writeback'),
        'drift writeback',
      ).click();
    });
    await flush();
    expect(mocks.resolveSkillDrift).toHaveBeenCalledWith({
      targetPath: '/mock/workspace/.codex/skills/code-reviewer',
      librarySkillId: 'skill-1',
      resolution: 'target_wins_writeback',
      variantNote: null,
    });
  });

  it('locks source UI for market inspections and cleans up uncommitted staging on cancel or back', async () => {
    const marketInspection: SkillImportInspectionDto = {
      stagingId: 'stg-market-1',
      sourceType: 'archive',
      sourceRef: 'frontend-design.zip',
      sourceCommit: null,
      fallbackReason: null,
      candidates: [
        {
          subpath: '.',
          dirName: 'frontend-design',
          displayName: 'Frontend Design',
          description: 'UI design skill',
          tags: [],
          contentHash: 'hash-mkt-1',
          fileCount: 3,
          totalBytes: 2048,
          warnings: [],
        },
      ],
    };
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider>
            <SkillAddModal
              open
              initialInspection={marketInspection}
              lockedSource={{ id: 'tencent', name: 'SkillHub' }}
              defaultTab="local"
              onOpenChange={onOpenChange}
            />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    // Locked market mode uses market title, hides source tabs and Back to source, and shows locked source bar
    expect(container.textContent).toContain('Add Skill from Market');
    expect(byAttr(container, 'data-add-tab')).toBeNull();
    expect(byAttr(container, 'data-add-change-source', 'true')).toBeNull();
    const lockedBar = must(
      byAttr(container, 'data-locked-source-bar', 'true'),
      'locked source bar',
    );
    expect(lockedBar.getAttribute('data-locked-source-id')).toBe('tencent');
    expect(byAttr(lockedBar, 'data-market-brand', 'tencent')).not.toBeNull();
    expect(lockedBar.textContent).toContain('Source: ');
    expect(lockedBar.textContent).toContain('SkillHub');
    expect(lockedBar.textContent).toContain('frontend-design.zip');
    expect(byAttr(lockedBar, 'data-locked-source-badge', 'true')?.textContent).toBe('Locked');

    // Cancelling deletes uncommitted staging directory exactly once
    await act(async () => {
      must(byAttr(container, 'data-add-cancel-btn', 'true'), 'cancel btn').click();
    });
    expect(mocks.cancelSkillImportStaging).toHaveBeenCalledTimes(1);
    expect(mocks.cancelSkillImportStaging).toHaveBeenCalledWith('stg-market-1');
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Non-locked mode cleans up staging when clicking Back to source and skips cleanup after commit
    mocks.cancelSkillImportStaging.mockClear();
    mocks.recognizeGitSkillSource.mockResolvedValue({
      valid: true,
      kind: 'github_repo',
      canonicalRef: 'https://github.com/acme/repo',
      examples: [],
    });
    mocks.inspectGitSkills.mockResolvedValue({
      ...marketInspection,
      stagingId: 'stg-git-2',
      sourceType: 'git',
      sourceRef: 'https://github.com/acme/repo',
    });

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider>
            <SkillAddModal open onOpenChange={vi.fn()} />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    await act(async () => {
      invokeInputChange(
        must(byAttr(container, 'data-add-git-input', 'true'), 'git input'),
        'https://github.com/acme/repo',
      );
    });
    await act(async () => {
      must(byAttr(container, 'data-add-git-inspect', 'true'), 'git inspect').click();
    });
    await flush();

    await act(async () => {
      must(byAttr(container, 'data-add-change-source', 'true'), 'back to source').click();
    });
    expect(mocks.cancelSkillImportStaging).toHaveBeenCalledTimes(1);
    expect(mocks.cancelSkillImportStaging).toHaveBeenCalledWith('stg-git-2');

    // Re-inspect then commit -> cancelSkillImportStaging must NOT fire after commit
    mocks.cancelSkillImportStaging.mockClear();
    mocks.inspectGitSkills.mockResolvedValue({
      ...marketInspection,
      stagingId: 'stg-git-3',
      sourceType: 'git',
      sourceRef: 'https://github.com/acme/repo',
    });
    mocks.commitImportAndInstall.mockResolvedValue({
      skills: [makeSampleSkill({ dirName: 'frontend-design' })],
      installOutcomes: [],
    });
    await act(async () => {
      must(byAttr(container, 'data-add-git-inspect', 'true'), 'git inspect 2').click();
    });
    await flush();
    await act(async () => {
      must(byAttr(container, 'data-add-commit-btn', 'true'), 'commit btn').click();
    });
    await flush();
    expect(mocks.cancelSkillImportStaging).not.toHaveBeenCalled();
  });
});
