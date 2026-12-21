import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { SkillFileWorkbench } from '@/components/skills';
import { LocaleProvider } from '@/lib/i18n';
import type { SkillClientDto, SkillDetailResponse } from '@/lib/skills-api';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  fetchSkillDetail: vi.fn(),
  listSkillClients: vi.fn(),
  listSkillTags: vi.fn(),
  readSkillFile: vi.fn(),
  listSkills: vi.fn(),
  listUnmanagedSkillFiles: vi.fn(),
  readUnmanagedSkillFile: vi.fn(),
  adoptSkills: vi.fn(),
  compareSkillDrift: vi.fn(),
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
    listSkills: mocks.listSkills,
    listUnmanagedSkillFiles: mocks.listUnmanagedSkillFiles,
    readUnmanagedSkillFile: mocks.readUnmanagedSkillFile,
    adoptSkills: mocks.adoptSkills,
    compareSkillDrift: mocks.compareSkillDrift,
    openSkillPath: mocks.openSkillPath,
  };
});

vi.mock('@/lib/toast', () => ({
  appToast: mocks.appToast,
  copyWithToast: mocks.copyWithToast,
}));

vi.mock('@/components/ui/overlays', async () => {
  const actual = await vi.importActual<typeof import('@/components/ui/overlays')>(
    '@/components/ui/overlays',
  );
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
import { formatSourceLabel } from './skill-helpers';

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
];

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

const byAttr = (root: MiniElement, attr: string, value?: string): MiniElement | null =>
  root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );

describe('SkillDetail header polish and source label formatting', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let docBody: MiniElement;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    cleanupDom = dom.cleanup;
    docBody = dom.doc.body;
    container = dom.doc.createElement('div');
    docBody.appendChild(container);
    root = createRoot(container as unknown as Element);
    mocks.listSkillClients.mockResolvedValue({ targets: CLIENTS });
    mocks.listSkillTags.mockResolvedValue({ tags: [] });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cleanupDom();
  });

  it('localizes shared/client sourceRefs, moves Universal Dir into AgentIconStrip, removes duplicate shared badge, downgrades header Add Location, and omits duplicate overview file button', async () => {
    expect(
      formatSourceLabel(
        { sourceType: 'adopted', sourceRef: 'shared' },
        (key) => (key === 'skills.sharedDir.label' ? 'Shared' : key),
        CLIENTS,
      ),
    ).toBe('Shared');
    expect(
      formatSourceLabel({ sourceType: 'adopted', sourceRef: 'claude-code' }, (key) => key, CLIENTS),
    ).toBe('Claude Code');
    expect(
      formatSourceLabel({ sourceType: 'adopted', sourceRef: 'roo-code' }, (key) => key, CLIENTS),
    ).toBe('Roo Code');
    expect(
      formatSourceLabel(
        { sourceType: 'git', sourceRef: 'https://github.com/acme/codex' },
        (key) => key,
        CLIENTS,
      ),
    ).toBe('https://github.com/acme/codex');

    mocks.fetchSkillDetail.mockResolvedValue({
      skill: {
        id: 'skill-shared',
        dirName: 'shared-helper',
        displayName: 'Shared Helper',
        description: 'Adopted from shared directory.',
        variantNote: null,
        sourceType: 'adopted',
        sourceRef: 'shared',
        sourceSubpath: null,
        sourceCommit: null,
        hasUpstreamUpdate: false,
        libraryDir: '/library/shared-helper',
        contentHash: 'h1',
        tags: [],
        installs: [],
        indirectClients: [],
        hasStaleCopy: false,
        hasBrokenLink: false,
        createdAt: 1700000000,
        updatedAt: 1700000100,
      },
      files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 12, contentHash: 'h1' }],
      versions: [],
    } satisfies SkillDetailResponse);
    mocks.readSkillFile.mockResolvedValue({
      relPath: 'SKILL.md',
      text: '# Shared Helper\nBody copy.',
      isBinary: false,
      isTooLarge: false,
      sizeBytes: 24,
      contentHash: 'h1',
    });

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            <SkillDetailView skillId="skill-shared" projects={[]} onBack={vi.fn()} />
          </TooltipProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(byAttr(container, 'data-detail-source-badge', 'true')).toBeNull();
    expect(byAttr(container, 'data-shared-status', 'installed')).toBeNull();

    const headerAddBtn = must(
      byAttr(container, 'data-detail-add-location', 'true'),
      'header add location',
    );
    expect(headerAddBtn.className).toContain('border');
    expect(byAttr(container, 'data-overview-browse-files', 'true')).toBeNull();

    const stripEl = must(byAttr(container, 'data-agent-icon-strip', 'true'), 'agent icon strip');
    const stripTokens = stripEl.className.split(/\s+/);
    expect(stripTokens).not.toContain('w-auto');
    expect(stripTokens).toContain('flex-nowrap');
    const inlineSharedBtn = must(
      byAttr(stripEl, 'data-strip-shared', 'true'),
      'inline shared toggle',
    );
    expect(inlineSharedBtn.findAll((el) => el.tagName.toLowerCase() === 'path')).toHaveLength(4);
    expect(container.findAll((el) => el.hasAttribute('data-shared-status'))).toHaveLength(1);
    const stripRow = container.findFirst(
      (el) =>
        el.className.includes('justify-end') &&
        el.findFirst((c) => c.getAttribute('data-agent-icon-strip') === 'true') !== null,
    );
    expect(stripRow).not.toBeNull();
    expect(stripRow?.className).not.toContain('sm:max-w-[65%]');
  });

  it('guards conflicting external preview adoption via keep_separate note confirmation and version comparison', async () => {
    mocks.listUnmanagedSkillFiles.mockResolvedValue({
      dirPath: '/mock/workspace/.claude/skills/agent-reach',
      files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 42, contentHash: 'h-ext' }],
    });
    mocks.readUnmanagedSkillFile.mockResolvedValue({
      relPath: 'SKILL.md',
      text: '# Agent Reach Custom\nExternal conflict variant.',
      isBinary: false,
      sizeBytes: 42,
    });
    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/workspace/.agents/skills',
      tags: [],
      targets: CLIENTS,
      skills: [
        {
          id: 'lib-agent-reach',
          dirName: 'agent-reach',
          displayName: 'Agent Reach',
          description: 'Library version.',
          variantNote: 'Mainline',
          sourceType: 'manual',
          sourceRef: null,
          sourceSubpath: null,
          sourceCommit: null,
          hasUpstreamUpdate: false,
          libraryDir: '/library/agent-reach',
          contentHash: 'h-lib',
          tags: [],
          installs: [],
          indirectClients: [],
          hasStaleCopy: false,
          hasBrokenLink: false,
          createdAt: 1700000000,
          updatedAt: 1700000000,
        },
      ],
    });
    mocks.adoptSkills.mockResolvedValue({
      adopted: [
        {
          id: 'lib-agent-reach-fork',
          dirName: 'agent-reach',
          displayName: 'Agent Reach',
          description: 'Library version.',
          variantNote: 'Claude Custom',
          sourceType: 'adopted',
          sourceRef: null,
          sourceSubpath: null,
          sourceCommit: null,
          hasUpstreamUpdate: false,
          libraryDir: '/library/agent-reach__2',
          contentHash: 'h-ext',
          tags: [],
          installs: [],
          indirectClients: [],
          hasStaleCopy: false,
          hasBrokenLink: false,
          createdAt: 1700000010,
          updatedAt: 1700000010,
        },
      ],
      skippedCount: 0,
      warnings: [],
    });
    mocks.compareSkillDrift.mockResolvedValue({
      librarySkillId: 'lib-agent-reach',
      libraryHash: 'h-lib',
      targetHash: 'h-ext',
      targetPath: '/mock/workspace/.claude/skills/agent-reach',
      diffs: [],
    });
    const onAdopted = vi.fn();

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            <SkillDetailView
              mode="external"
              externalPreview={{
                dirPath: '/mock/workspace/.claude/skills/agent-reach',
                dirName: 'agent-reach',
                displayName: 'Agent Reach',
                sourceName: 'Claude Code',
                sourceClientId: 'claude-code',
                backLabel: 'Local Skills',
                onBack: vi.fn(),
                onAdopted,
              }}
            />
          </TooltipProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(byAttr(container, 'data-external-conflict-badge', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-external-compare', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-external-install', 'true')).toBeNull();

    // Opening adopt confirmation requires variant note and uses keep_separate (never null pick_source)
    await act(async () => {
      must(byAttr(container, 'data-external-adopt', 'true')).click();
    });
    expect(byAttr(docBody, 'data-adopt-conflict-warning', 'true')).not.toBeNull();
    const noteInput = must(byAttr(docBody, 'data-adopt-variant-note-input', 'true'));
    expect(noteInput.value).toBe('Claude Code');

    const propsKey = Object.keys(noteInput).find((k) => k.startsWith('__reactProps$'));
    const reactProps = (
      noteInput as unknown as Record<
        string,
        { onChange?: (ev: { target: { value: string } }) => void }
      >
    )[propsKey as string];
    await act(async () => {
      reactProps.onChange?.({ target: { value: '   ' } });
    });
    expect(must(byAttr(docBody, 'data-adopt-confirm-submit', 'true')).disabled).toBe(true);

    await act(async () => {
      reactProps.onChange?.({ target: { value: 'Claude Custom' } });
    });
    await act(async () => {
      must(byAttr(docBody, 'data-adopt-confirm-submit', 'true')).click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.adoptSkills).toHaveBeenCalledWith({
      actions: [
        {
          strategy: 'keep_separate',
          dirName: 'agent-reach',
          items: [
            {
              path: '/mock/workspace/.claude/skills/agent-reach',
              variantNote: 'Claude Custom',
              replaceOriginalWithLink: false,
            },
          ],
        },
      ],
    });
    expect(onAdopted).toHaveBeenCalledWith('lib-agent-reach-fork');

    // Compare button opens drift comparison modal with resolved librarySkillId
    await act(async () => {
      must(byAttr(container, 'data-external-compare', 'true')).click();
      await Promise.resolve();
    });
    expect(mocks.compareSkillDrift).toHaveBeenCalledWith({
      librarySkillId: 'lib-agent-reach',
      targetPath: '/mock/workspace/.claude/skills/agent-reach',
    });
  });

  it('supports editing, saving, dirty leave guard, independent scroll containers, and nested file switching in external mode', async () => {
    let skillMdText = '# Helper Skill\nOriginal text';
    let skillMdHash = 'h-md-1';
    mocks.listUnmanagedSkillFiles.mockImplementation(async () => ({
      dirPath: '/external/helper',
      files: [
        {
          relPath: 'SKILL.md',
          isBinary: false,
          isTooLarge: false,
          sizeBytes: 28,
          contentHash: skillMdHash,
        },
        {
          relPath: 'references\\capabilities.md',
          isBinary: false,
          isTooLarge: false,
          sizeBytes: 30,
          contentHash: 'h-cap-1',
        },
        {
          relPath: 'scripts/run.sh',
          isBinary: false,
          isTooLarge: false,
          sizeBytes: 12,
          contentHash: 'h-sh-1',
        },
        {
          relPath: 'assets/large.txt',
          isBinary: false,
          isTooLarge: true,
          sizeBytes: 2 * 1024 * 1024,
          contentHash: 'h-big',
        },
      ],
    }));
    mocks.readUnmanagedSkillFile.mockImplementation(async (_dir: string, relPath: string) => {
      if (relPath === 'SKILL.md')
        return {
          relPath,
          text: skillMdText,
          isBinary: false,
          isTooLarge: false,
          contentHash: skillMdHash,
        };
      if (relPath === 'references/capabilities.md')
        return {
          relPath,
          text: '## Capabilities\nNotes',
          isBinary: false,
          isTooLarge: false,
          contentHash: 'h-cap-1',
        };
      if (relPath === 'scripts/run.sh')
        return {
          relPath,
          text: '#!/bin/sh\necho ok',
          isBinary: false,
          isTooLarge: false,
          contentHash: 'h-sh-1',
        };
      return { relPath, text: '', isBinary: false, isTooLarge: true, contentHash: 'h-big' };
    });

    const onBack = vi.fn();
    const onChanged = vi.fn();
    const onSaveExternalFile = vi.fn(async (_dirPath: string, relPath: string, content: string) => {
      if (relPath === 'SKILL.md') {
        skillMdText = content;
        skillMdHash = 'h-md-2';
      }
    });
    const flushExternal = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 0));
      });
    };

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            <SkillDetailView
              mode="external"
              onChanged={onChanged}
              onSaveExternalFile={onSaveExternalFile}
              externalPreview={{
                dirPath: '/external/helper',
                dirName: 'helper',
                sourceName: 'Codex',
                backLabel: 'Local Skills',
                onBack,
                onAdopted: vi.fn(),
              }}
            />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flushExternal();

    expect(must(byAttr(container, 'data-skill-detail-view', 'external')).className).toContain(
      'overflow-hidden',
    );
    expect(must(byAttr(container, 'data-external-files-panel', 'true')).className).toContain(
      'overflow-hidden',
    );
    expect(must(byAttr(container, 'data-workbench-tree-scroll', 'true')).className).toContain(
      'overflow-y-auto',
    );
    expect(must(byAttr(container, 'data-workbench-content-scroll', 'true')).className).toContain(
      'overflow-y-auto',
    );
    expect(byAttr(container, 'data-workbench-new-file', 'true')).toBeNull();
    expect(byAttr(container, 'data-detail-delete-file', 'true')).toBeNull();

    await act(async () =>
      must(byAttr(container, 'data-file-tree-file', 'references/capabilities.md')).click(),
    );
    await flushExternal();
    expect(container.textContent).toContain('Notes');
    expect(byAttr(container, 'data-workbench-mode', 'edit')).not.toBeNull();

    await act(async () => must(byAttr(container, 'data-file-tree-file', 'scripts/run.sh')).click());
    await flushExternal();
    expect(byAttr(container, 'data-workbench-mode', 'edit')).toBeNull();
    expect(container.findFirst((el) => el.tagName === 'TEXTAREA')).not.toBeNull();

    await act(async () =>
      must(byAttr(container, 'data-file-tree-file', 'assets/large.txt')).click(),
    );
    await flushExternal();
    expect(byAttr(container, 'data-workbench-too-large', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-workbench-mode', 'edit')).toBeNull();

    await act(async () => must(byAttr(container, 'data-file-tree-file', 'SKILL.md')).click());
    await flushExternal();
    await act(async () => must(byAttr(container, 'data-workbench-mode', 'edit')).click());
    const textarea = must(container.findFirst((el) => el.tagName === 'TEXTAREA'));
    const key = Object.keys(textarea).find((k) => k.startsWith('__reactProps$')) as string;
    await act(async () => {
      (
        textarea as unknown as Record<
          string,
          { onChange?: (ev: { target: { value: string } }) => void }
        >
      )[key].onChange?.({
        target: { value: '# Helper Skill\nSaved external edit' },
      });
    });
    expect(byAttr(container, 'data-workbench-unsaved')).not.toBeNull();

    await act(async () => must(byAttr(container, 'data-detail-back', 'true')).click());
    expect(onBack).not.toHaveBeenCalled();
    await act(async () => {
      must(
        docBody.findFirst(
          (el) =>
            el.tagName === 'BUTTON' &&
            el.textContent.trim() === enBundle.messages['skills.files.discardCancel'],
        ),
      ).click();
    });

    await act(async () => must(byAttr(container, 'data-workbench-save', 'true')).click());
    await flushExternal();
    expect(onSaveExternalFile).toHaveBeenCalledWith(
      '/external/helper',
      'SKILL.md',
      '# Helper Skill\nSaved external edit',
    );
    expect(onChanged).toHaveBeenCalled();
    expect(byAttr(container, 'data-workbench-unsaved')).toBeNull();
    expect(mocks.appToast.success).toHaveBeenCalledWith(
      expect.stringContaining('SKILL.md'),
      enBundle.messages['skills.toast.reloadHint'],
    );
    await act(async () => must(byAttr(container, 'data-workbench-mode', 'preview')).click());
    expect(container.textContent).toContain('Saved external edit');

    // allowCreateFile={false} standalone workbench also hides + New file while preserving Edit mode
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <SkillFileWorkbench
            files={[{ path: 'SKILL.md', name: 'SKILL.md', content: '# Standalone' }]}
            activeFilePath="SKILL.md"
            allowCreateFile={false}
            onSelectFile={vi.fn()}
            onCreateFile={vi.fn()}
            onSaveFile={vi.fn()}
          />
        </LocaleProvider>,
      );
    });
    expect(byAttr(container, 'data-workbench-new-file', 'true')).toBeNull();
    expect(byAttr(container, 'data-workbench-mode', 'edit')).not.toBeNull();
  });
});
