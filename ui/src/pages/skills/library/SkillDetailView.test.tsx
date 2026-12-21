import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type { SkillDetailResponse, SkillSummaryDto } from '@/lib/skills-api';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  fetchSkillDetail: vi.fn(),
  listSkillClients: vi.fn(),
  listSkillTags: vi.fn(),
  installSkill: vi.fn(),
  readSkillFile: vi.fn(),
  saveSkillFile: vi.fn(),
  createSkillFile: vi.fn(),
  listUnmanagedSkillFiles: vi.fn(),
  readUnmanagedSkillFile: vi.fn(),
  adoptSkills: vi.fn(),
  openSkillPath: vi.fn(),
  appToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  copyWithToast: vi.fn(),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    fetchSkillDetail: mocks.fetchSkillDetail,
    listSkillClients: mocks.listSkillClients,
    listSkillTags: mocks.listSkillTags,
    installSkill: mocks.installSkill,
    readSkillFile: mocks.readSkillFile,
    saveSkillFile: mocks.saveSkillFile,
    createSkillFile: mocks.createSkillFile,
    listUnmanagedSkillFiles: mocks.listUnmanagedSkillFiles,
    readUnmanagedSkillFile: mocks.readUnmanagedSkillFile,
    adoptSkills: mocks.adoptSkills,
    openSkillPath: mocks.openSkillPath,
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

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: (p: {
    open: boolean;
    title: string;
    description: string;
    onConfirm: () => Promise<void> | void;
    onOpenChange: (open: boolean) => void;
  }) =>
    p.open ? (
      <div data-mock-confirm="true">
        <div data-confirm-title="true">{p.title}</div>
        <div data-confirm-desc="true">{p.description}</div>
        <button type="button" data-confirm-cancel="true" onClick={() => p.onOpenChange(false)}>
          Cancel
        </button>
        <button type="button" data-confirm-ok="true" onClick={() => void p.onConfirm()}>
          Confirm
        </button>
      </div>
    ) : null,
}));

import { SkillDetailView } from './SkillDetailView';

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

describe('SkillDetailView', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;
  let keydownHandlers: Array<(e: KeyboardEvent) => void>;

  beforeEach(() => {
    vi.clearAllMocks();
    keydownHandlers = [];
    const dom = installMiniDom({
      rafMode: 'noop',
      matchMediaDefault: false,
      canvasContext: false,
    });
    vi.stubGlobal('requestAnimationFrame', dom.win.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.win.cancelAnimationFrame);
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const win = dom.win as unknown as Window;
    const origAdd = win.addEventListener.bind(win);
    win.addEventListener = ((type: string, handler: EventListenerOrEventListenerObject) => {
      if (type === 'keydown' && typeof handler === 'function') {
        keydownHandlers.push(handler as (e: KeyboardEvent) => void);
      }
      return origAdd(type, handler);
    }) as typeof win.addEventListener;

    cleanupDom = dom.cleanup;
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    mocks.openSkillPath.mockResolvedValue(true);
    mocks.listSkillClients.mockResolvedValue({ targets: [] });
    mocks.listSkillTags.mockResolvedValue({ tags: [] });
    mocks.installSkill.mockResolvedValue({
      ok: true,
      install: null,
      fallbackReason: null,
      conflict: null,
    });
  });

  const renderDetail = async (node: ReactNode) => {
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>{node}</TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();
  };

  const clickAttr = async (attr: string, val?: string, rootEl: MiniElement = container) => {
    await act(async () => must(byAttr(rootEl, attr, val), attr).click());
    await flush();
  };

  afterEach(async () => {
    await act(async () => root.unmount());
    cleanupDom();
    vi.unstubAllGlobals();
  });

  it('guards unsaved edits on Back and Escape keydown in library mode', async () => {
    const detailRes: SkillDetailResponse = {
      skill: makeSampleSkill(),
      files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 32, contentHash: 'fhash1' }],
      versions: [
        {
          id: 'ver-2',
          skillId: 'skill-1',
          versionNum: 2,
          trigger: 'edit',
          note: 'Edit',
          contentHash: 'hash2',
          fileCount: 1,
          totalBytes: 32,
          createdAt: 1700000100,
        },
      ],
    };
    mocks.fetchSkillDetail.mockResolvedValue(detailRes);
    mocks.readSkillFile.mockResolvedValue({
      path: 'SKILL.md',
      text: '# Code Reviewer\nInitial body',
      isBinary: false,
      size: 28,
    });

    const onBack = vi.fn();
    await renderDetail(<SkillDetailView skillId="skill-1" onBack={onBack} />);

    // Detail opens directly to Files workbench
    expect(byAttr(container, 'data-detail-overview-tab', 'true')).toBeNull();
    expect(byAttr(container, 'data-skill-file-workbench', 'true')).not.toBeNull();

    await clickAttr('data-workbench-mode', 'edit');
    const textarea = must(
      container.findFirst((el) => el.tagName === 'TEXTAREA'),
      'textarea',
    );
    await act(async () => invokeInputChange(textarea, '# Modified body'));
    expect(byAttr(container, 'data-workbench-unsaved')).not.toBeNull();

    // Escape intercepts with ConfirmDialog instead of immediately leaving.
    await act(async () => {
      for (const h of keydownHandlers) {
        h({ key: 'Escape', preventDefault: () => {} } as unknown as KeyboardEvent);
      }
    });
    expect(onBack).not.toHaveBeenCalled();
    expect(byAttr(container, 'data-mock-confirm', 'true')).not.toBeNull();

    // Canceling keeps edits; clicking Back then confirming triggers onBack.
    await clickAttr('data-confirm-cancel', 'true');
    expect(onBack).not.toHaveBeenCalled();
    await clickAttr('data-detail-back', 'true');
    await clickAttr('data-confirm-ok', 'true');
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('renders read-only external preview and calls adoptSkills -> onAdopted cleanly', async () => {
    mocks.listUnmanagedSkillFiles.mockResolvedValue({
      dirPath: '/external/helper',
      files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 20, contentHash: 'fhash2' }],
    });
    mocks.readUnmanagedSkillFile.mockResolvedValue({
      path: 'SKILL.md',
      text: '# Helper Skill',
      isBinary: false,
      size: 14,
    });
    mocks.adoptSkills.mockResolvedValue({
      adopted: [makeSampleSkill({ id: 'skill-adopted', dirName: 'helper' })],
    });

    const onAdopted = vi.fn();
    await renderDetail(
      <SkillDetailView
        mode="external"
        externalPreview={{
          dirPath: '/external/helper',
          dirName: 'helper',
          displayName: 'Helper Guide',
          sourceName: 'Codex',
          backLabel: 'Back to Local Skills',
          onBack: vi.fn(),
          onAdopted,
        }}
      />,
    );

    expect(byAttr(container, 'data-detail-manage-tags')).toBeNull();
    expect(byAttr(container, 'data-detail-install-project')).toBeNull();
    expect(byAttr(container, 'data-detail-open-dir', 'true')).not.toBeNull();

    await clickAttr('data-detail-open-dir', 'true');
    expect(mocks.openSkillPath).toHaveBeenCalledWith('/external/helper');
    await clickAttr('data-external-adopt', 'true');
    expect(byAttr(container, 'data-skill-adopt-confirm-dialog', 'true')).not.toBeNull();
    expect(mocks.adoptSkills).not.toHaveBeenCalled();

    await clickAttr('data-adopt-confirm-submit', 'true');
    expect(mocks.adoptSkills).toHaveBeenCalledWith({
      actions: [
        {
          strategy: 'pick_source',
          dirName: 'helper',
          chosenPath: '/external/helper',
          variantNote: null,
          syncOthers: false,
          replaceOriginalWithLink: false,
        },
      ],
    });
    expect(onAdopted).toHaveBeenCalledWith('skill-adopted');
  });

  it('renders fallbackReason and scopeConflict tooltips only on affected target rows and includes reload hint on save', async () => {
    const baseInst = {
      skillId: 'skill-1',
      targetKind: 'client' as const,
      mode: 'copy' as const,
      fallbackReason: null,
      health: 'ok' as const,
      readsShared: true,
      gitExcluded: false,
      scopeConflict: null,
      contentHash: 'h1',
      installedAt: 1700000000,
    };
    const detailRes: SkillDetailResponse = {
      skill: makeSampleSkill({
        installs: [
          {
            ...baseInst,
            id: 'inst-clean',
            targetId: 'codex',
            targetClientId: 'codex',
            targetName: 'Codex',
            iconId: 'codex',
            targetPath: '/mock/.codex/skills/code-reviewer',
          },
          {
            ...baseInst,
            id: 'inst-fallback-conflict',
            targetId: 'antigravity',
            targetClientId: 'antigravity',
            targetName: 'Antigravity',
            iconId: 'antigravity',
            targetPath: '/mock/.gemini/config/skills/code-reviewer',
            fallbackReason: 'windows_junction_incompatible',
            readsShared: false,
            scopeConflict: { scopePrecedence: 'project_over_user', conflictingScope: 'project' },
          },
        ],
      }),
      files: [
        {
          relPath: 'SKILL.md',
          isBinary: false,
          isTooLarge: false,
          sizeBytes: 32,
          contentHash: 'fhash1',
        },
      ],
      versions: [],
    };
    mocks.fetchSkillDetail.mockResolvedValue(detailRes);
    mocks.readSkillFile.mockResolvedValue({
      relPath: 'SKILL.md',
      isBinary: false,
      isTooLarge: false,
      sizeBytes: 18,
      contentHash: 'fhash1',
      editHash: 'edit1',
      text: '# Initial body',
    });
    mocks.saveSkillFile.mockResolvedValue({
      file: { contentHash: 'fhash2', editHash: 'edit2' },
      versionNum: 2,
      staleInstallCount: 0,
    });

    await renderDetail(<SkillDetailView skillId="skill-1" onBack={vi.fn()} />);

    // Save edit triggers reload hint toast when no stale copies block live sync
    await clickAttr('data-detail-tab', 'files');
    await clickAttr('data-workbench-mode', 'edit');
    await act(async () =>
      invokeInputChange(
        must(
          container.findFirst((el) => el.tagName === 'TEXTAREA'),
          'editor',
        ),
        '# Updated body',
      ),
    );
    await clickAttr('data-workbench-save', 'true');
    expect(mocks.appToast.success).toHaveBeenCalledWith(
      expect.stringContaining('SKILL.md'),
      enBundle.messages['skills.toast.reloadHint'],
    );

    // Switch to Install Targets tab
    await clickAttr('data-detail-tab', 'targets');

    const cleanRow = must(byAttr(container, 'data-install-target-row', 'inst-clean'), 'cleanRow');
    expect(
      cleanRow.findAll(
        (el) =>
          el.tagName === 'BUTTON' &&
          (el.getAttribute('aria-label') ===
            enBundle.messages['skills.detail.fallbackReasonAria'] ||
            el.getAttribute('aria-label') === enBundle.messages['skills.scopeConflict.aria']),
      ),
    ).toHaveLength(0);

    const flaggedRow = must(
      byAttr(container, 'data-install-target-row', 'inst-fallback-conflict'),
      'flaggedRow',
    );
    const fallbackBtn = must(
      flaggedRow.findFirst(
        (el) =>
          el.getAttribute('aria-label') === enBundle.messages['skills.detail.fallbackReasonAria'],
      ),
      'fallback tooltip trigger',
    );
    const conflictBtn = must(
      flaggedRow.findFirst(
        (el) => el.getAttribute('aria-label') === enBundle.messages['skills.scopeConflict.aria'],
      ),
      'conflict tooltip trigger',
    );

    await act(async () => {
      fallbackBtn.click();
      await Promise.resolve();
    });
    expect(container.ownerDocument.body.textContent).toContain('Windows Developer Mode');
    expect(container.ownerDocument.body.textContent).not.toContain('windows_junction_incompatible');

    await act(async () => {
      conflictBtn.click();
      await Promise.resolve();
    });
    expect(container.ownerDocument.body.textContent).toContain('prefers the project version');
  });

  it('hides delete button for lowercase skill.md and keeps new-file draft on createSkillFile error', async () => {
    mocks.fetchSkillDetail.mockResolvedValue({
      skill: makeSampleSkill(),
      files: [
        { relPath: 'skill.md', isBinary: false, sizeBytes: 24, contentHash: 'h1' },
        { relPath: 'references/guide.md', isBinary: false, sizeBytes: 18, contentHash: 'h2' },
      ],
      versions: [],
    });
    mocks.readSkillFile.mockImplementation(async (_id: string, path: string) => ({
      relPath: path,
      text: `# ${path}`,
      isBinary: false,
      sizeBytes: 12,
    }));
    mocks.createSkillFile.mockRejectedValueOnce(new Error('path rejected'));

    await renderDetail(<SkillDetailView skillId="skill-1" onBack={vi.fn()} />);

    await clickAttr('data-detail-tab', 'files');
    expect(byAttr(container, 'data-detail-delete-file', 'true')).toBeNull();
    await clickAttr('data-file-tree-file', 'references/guide.md');
    expect(byAttr(container, 'data-detail-delete-file', 'true')).not.toBeNull();

    await clickAttr('data-workbench-new-file', 'true');
    await act(async () =>
      invokeInputChange(
        must(byAttr(container, 'data-workbench-new-file-input', 'true'), 'input'),
        'notes/draft.md',
      ),
    );
    await act(async () =>
      must(
        container.findFirst((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create'),
        'create',
      ).click(),
    );
    await flush();

    expect(mocks.appToast.error).toHaveBeenCalledWith(
      enBundle.messages['skills.library.actionFailed'],
      'path rejected',
    );
    const retainedInput = byAttr(container, 'data-workbench-new-file-input', 'true');
    expect(retainedInput).not.toBeNull();
    expect(retainedInput?.value).toBe('notes/draft.md');
  });

  it('omits duplicate Add Location in targets tab, hides empty box when unmanagedLocations exist, and confirms takeover as symlink', async () => {
    mocks.fetchSkillDetail.mockResolvedValue({
      skill: makeSampleSkill({ installs: [] }),
      files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 18, contentHash: 'h1' }],
      versions: [],
      unmanagedLocations: [
        {
          targetId: 'cursor',
          targetLabel: 'Cursor',
          path: '/mock/.cursor/skills/code-reviewer',
          sameContent: false,
          isSymlink: false,
          targetKind: 'client',
          targetClientId: 'cursor',
          iconId: 'cursor',
        },
      ],
    } as SkillDetailResponse & { unmanagedLocations: unknown[] });
    mocks.readSkillFile.mockResolvedValue({
      relPath: 'SKILL.md',
      text: '# Skill',
      isBinary: false,
      sizeBytes: 7,
    });

    await renderDetail(<SkillDetailView skillId="skill-1" initialTab="targets" onBack={vi.fn()} />);

    expect(byAttr(container, 'data-detail-add-location', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-targets-add-location', 'true')).toBeNull();
    expect(byAttr(container, 'data-targets-empty-box', 'true')).toBeNull();

    const section = must(
      byAttr(container, 'data-unmanaged-locations-section', 'true'),
      'unmanaged',
    );
    expect(section.textContent).toContain('/mock/.cursor/skills/code-reviewer');

    await clickAttr('data-unmanaged-open-dir', 'cursor', section);
    expect(mocks.openSkillPath).toHaveBeenCalledWith('/mock/.cursor/skills/code-reviewer');

    await clickAttr('data-unmanaged-takeover-btn', 'cursor', section);
    expect(byAttr(container, 'data-mock-confirm', 'true')).not.toBeNull();

    await clickAttr('data-confirm-ok', 'true');
    expect(mocks.installSkill).toHaveBeenCalledWith('skill-1', {
      targetKind: 'client',
      targetId: 'cursor',
      targetClientId: 'cursor',
      forceOverwrite: true,
    });
    expect(mocks.fetchSkillDetail.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mocks.appToast.success).toHaveBeenCalled();
  });
});
