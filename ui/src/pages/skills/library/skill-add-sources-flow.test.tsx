import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type { SkillImportInspectionDto, SkillSummaryDto } from '@/lib/skills-api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  inspectGitSkills: vi.fn(),
  inspectLocalSkills: vi.fn(),
  inspectArchiveSkills: vi.fn(),
  commitSkillImport: vi.fn(),
  createBlankSkill: vi.fn(),
  installSkill: vi.fn(),
  listSkillClients: vi.fn(),
  listSkills: vi.fn(),
  listProjects: vi.fn(),
  isTauriDesktop: vi.fn(() => false),
  appToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    inspectGitSkills: mocks.inspectGitSkills,
    inspectLocalSkills: mocks.inspectLocalSkills,
    inspectArchiveSkills: mocks.inspectArchiveSkills,
    commitSkillImport: mocks.commitSkillImport,
    createBlankSkill: mocks.createBlankSkill,
    installSkill: mocks.installSkill,
    listSkillClients: mocks.listSkillClients,
    listSkills: mocks.listSkills,
    isTauriDesktop: mocks.isTauriDesktop,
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

import { enBundle } from '@/locales/en';
import { SkillAddModal } from './SkillAddModal';
import { formatGitInputError, parseSkillGitInput, slugifySkillDirName } from './skill-add-helpers';
import { mapRecognizeResponseToParsedGit } from './use-git-source-recognize';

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

function getReactProps(el: MiniElement): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  return key ? ((el as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
}

function setInput(el: MiniElement, value: string) {
  const onChange = getReactProps(el).onChange as
    | ((ev: { target: { value: string } }) => void)
    | undefined;
  onChange?.({ target: { value } });
}

function makeInspection(
  dirName: string,
  sourceRef = 'https://github.com/acme/repo',
): SkillImportInspectionDto {
  return {
    stagingId: `stg-${dirName}`,
    sourceType: 'git',
    sourceRef,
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
    sourceType: 'blank',
    sourceRef: null,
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

describe('Skills Add Sources & Blank Creation Flows (20-22)', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isTauriDesktop.mockReturnValue(false);
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    cleanupDom = dom.cleanup;
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);
    mocks.listSkillClients.mockResolvedValue({ targets: [] });
    mocks.listProjects.mockResolvedValue({ items: [] });
    mocks.listSkills.mockResolvedValue({ storeDir: '/mock/store/skills', skills: [] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    delete (window as unknown as Record<string, unknown>).__TAURI__;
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

  it('scenario 20: parses 4 Git kinds, shows invalid examples, auto-previews on pause, and drops stale responses', async () => {
    expect(parseSkillGitInput('acme/skills')).toMatchObject({
      valid: true,
      kind: 'owner_repo',
      normalizedSource: 'acme/skills',
    });
    expect(parseSkillGitInput('https://github.com/acme/skills')).toMatchObject({
      valid: true,
      kind: 'github_repo',
      normalizedSource: 'https://github.com/acme/skills',
    });
    expect(parseSkillGitInput('https://github.com/acme/skills/tree/dev/packs/lint')).toMatchObject({
      valid: true,
      kind: 'github_subpath',
      branch: 'dev',
      subpath: 'packs/lint',
    });
    expect(
      parseSkillGitInput('https://github.com/acme/skills/blob/release/packs/lint/SKILL.md'),
    ).toMatchObject({
      valid: true,
      kind: 'github_skill_md',
      branch: 'release',
      subpath: 'packs/lint',
    });
    expect(
      parseSkillGitInput('https://raw.githubusercontent.com/acme/skills/main/packs/lint/SKILL.md'),
    ).toMatchObject({
      valid: true,
      kind: 'github_skill_md',
      branch: 'main',
      subpath: 'packs/lint',
      normalizedSource: 'https://github.com/acme/skills/blob/main/packs/lint/SKILL.md',
    });
    expect(parseSkillGitInput('not a url')).toEqual({ valid: false, reason: 'whitespace' });

    let resolveFirst!: (val: SkillImportInspectionDto) => void;
    let resolveSecond!: (val: SkillImportInspectionDto) => void;
    mocks.inspectGitSkills
      .mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)))
      .mockImplementationOnce(() => new Promise((r) => (resolveSecond = r)));

    vi.useFakeTimers();
    await renderModal(<SkillAddModal open onOpenChange={vi.fn()} gitAutoInspectDelayMs={50} />);

    const input = must(byAttr(container, 'data-add-git-input', 'true'), 'git input');
    await act(async () => {
      setInput(input, 'invalid-link');
    });
    expect(byAttr(container, 'data-add-git-invalid', 'true')).not.toBeNull();
    expect(
      container.findAll((el) => el.getAttribute('data-add-git-example') !== null),
    ).toHaveLength(4);
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(mocks.inspectGitSkills).not.toHaveBeenCalled();

    await act(async () => {
      setInput(input, 'https://github.com/acme/repo/tree/main/skills/old-one');
    });
    expect(byAttr(container, 'data-add-git-branch', 'main')).not.toBeNull();
    expect(byAttr(container, 'data-add-git-subpath', 'skills/old-one')).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(mocks.inspectGitSkills).toHaveBeenCalledTimes(1);

    await act(async () => {
      setInput(input, 'https://github.com/acme/repo/blob/v2/skills/new-one/SKILL.md');
    });
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(mocks.inspectGitSkills).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveFirst(makeInspection('old-one'));
      await Promise.resolve();
    });
    expect(byAttr(container, 'data-add-inspection-stage', 'true')).toBeNull();

    await act(async () => {
      resolveSecond(makeInspection('new-one'));
      await Promise.resolve();
    });
    expect(byAttr(container, 'data-add-candidate', 'skills/new-one')).not.toBeNull();
  });

  it('scenario 22: name-first blank creation auto-slugs folder, blocks invalid/duplicate names, and creates valid skill', async () => {
    expect(slugifySkillDirName('API Review Helper!')).toBe('api-review-helper');

    const created = makeSkill('sk-blank', 'release-checker');
    mocks.createBlankSkill.mockResolvedValue(created);
    const onCreatedBlank = vi.fn();

    await renderModal(
      <SkillAddModal
        open
        defaultTab="blank"
        existingDirNames={['existing-skill']}
        storeDir="/mock/lib/skills"
        onOpenChange={vi.fn()}
        onCreatedBlank={onCreatedBlank}
      />,
    );

    const nameInput = must(byAttr(container, 'data-add-blank-display', 'true'));
    const descInput = must(byAttr(container, 'data-add-blank-desc', 'true'));
    const submitBtn = must(byAttr(container, 'data-add-blank-submit', 'true'));

    await act(async () => {
      setInput(nameInput, 'Existing Skill');
    });
    expect(byAttr(container, 'data-add-blank-location-preview', 'true')?.textContent).toContain(
      '/mock/lib/skills/existing-skill',
    );
    expect(byAttr(container, 'data-add-blank-validation-error', 'true')).not.toBeNull();
    expect(submitBtn.disabled).toBe(true);

    await act(async () => {
      setInput(nameInput, 'Release Checker');
      setInput(descInput, 'Validates release checklist.');
    });
    expect(byAttr(container, 'data-add-blank-validation-error', 'true')).toBeNull();
    expect(submitBtn.disabled).toBe(false);

    await act(async () => {
      must(byAttr(container, 'data-add-blank-more-toggle', 'true')).click();
    });
    await act(async () => {
      setInput(must(byAttr(container, 'data-add-blank-dir', 'true')), 'bad/name');
    });
    expect(submitBtn.disabled).toBe(true);
    expect(mocks.createBlankSkill).not.toHaveBeenCalled();

    await act(async () => {
      setInput(must(byAttr(container, 'data-add-blank-dir', 'true')), 'release-checker');
    });
    await act(async () => {
      submitBtn.click();
    });
    await flush();
    expect(mocks.createBlankSkill).toHaveBeenCalledWith({
      dirName: 'release-checker',
      displayName: 'Release Checker',
      variantNote: null,
      description: 'Validates release checklist.',
      tags: [],
    });
    expect(onCreatedBlank).toHaveBeenCalledWith(created);
  });

  it('P1-6: guides non-ASCII blank skill names with clear manual dir hint, auto-expands folder options, and creates once filled', async () => {
    const created = makeSkill('sk-cjk', 'code-review-helper');
    mocks.createBlankSkill.mockResolvedValueOnce(created);
    const onCreatedBlank = vi.fn();

    await renderModal(
      <SkillAddModal
        open
        defaultTab="blank"
        storeDir="/mock/lib/skills"
        onOpenChange={vi.fn()}
        onCreatedBlank={onCreatedBlank}
      />,
    );

    expect(byAttr(container, 'data-add-blank-more-panel', 'true')).toBeNull();
    expect(byAttr(container, 'data-add-blank-validation-error', 'true')).toBeNull();

    const nameInput = must(byAttr(container, 'data-add-blank-display', 'true'));
    const submitBtn = must(byAttr(container, 'data-add-blank-submit', 'true'));

    await act(async () => {
      setInput(nameInput, '代码审查助手');
    });
    await flush();

    const errNode = must(
      byAttr(container, 'data-add-blank-validation-error', 'true'),
      'manual dir guidance error',
    );
    expect(errNode.getAttribute('data-add-blank-needs-manual-dir')).toBe('true');
    expect(errNode.textContent).toContain('Could not auto-generate a folder name');
    expect(byAttr(container, 'data-add-blank-more-panel', 'true')).not.toBeNull();
    expect(submitBtn.disabled).toBe(true);

    const dirInput = must(byAttr(container, 'data-add-blank-dir', 'true'), 'dir input');
    await act(async () => {
      setInput(dirInput, 'code-review-helper');
    });
    expect(byAttr(container, 'data-add-blank-validation-error', 'true')).toBeNull();
    expect(submitBtn.disabled).toBe(false);

    await act(async () => {
      submitBtn.click();
    });
    await flush();
    expect(mocks.createBlankSkill).toHaveBeenCalledWith({
      dirName: 'code-review-helper',
      displayName: '代码审查助手',
      variantNote: null,
      description: '',
      tags: [],
    });
    expect(onCreatedBlank).toHaveBeenCalledWith(created);
  });

  it('maps all 6 backend recognizeGitSkillSource error codes to localized messages and parses raw refs/heads URLs', () => {
    const t = ((key: keyof typeof enBundle.messages) => enBundle.messages[key]) as Parameters<
      typeof formatGitInputError
    >[1];
    const cases = [
      ['empty_source', 'empty', 'skills.add.gitErrorEmptySource'],
      ['whitespace_in_url', 'whitespace', 'skills.add.gitErrorWhitespace'],
      ['unsupported_blob_file', 'unsupported', 'skills.add.gitErrorUnsupportedBlob'],
      ['invalid_branch_ref', 'unsupported', 'skills.add.gitErrorInvalidBranch'],
      ['invalid_github_url', 'unsupported', 'skills.add.gitErrorInvalidGithubUrl'],
      ['invalid_git_source', 'unsupported', 'skills.add.gitErrorInvalidSource'],
    ] as const;

    for (const [errorCode, expectedReason, expectedKey] of cases) {
      const parsed = mapRecognizeResponseToParsedGit(
        { valid: false, errorCode, examples: [] },
        'bad-input',
      );
      expect(parsed).toEqual({ valid: false, reason: expectedReason, errorCode });
      if (!parsed.valid) {
        expect(formatGitInputError(parsed, t)).toBe(enBundle.messages[expectedKey]);
      }
    }

    expect(
      parseSkillGitInput(
        'https://raw.githubusercontent.com/acme/skills/refs/heads/main/packs/lint/SKILL.md',
      ),
    ).toMatchObject({
      valid: true,
      kind: 'github_skill_md',
      branch: 'main',
      subpath: 'packs/lint',
      normalizedSource: 'https://github.com/acme/skills/blob/main/packs/lint/SKILL.md',
    });
  });
});
