import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type {
  BatchInstallSharedResponse,
  InstallSkillResponse,
  SkillClientDto,
  SkillSummaryDto,
  SkillsListResponse,
} from '@/lib/skills-api';
import { appToast, ToastHost } from '@/lib/toast';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  listSkills: vi.fn(),
  installSkill: vi.fn(),
  uninstallSkill: vi.fn(),
  syncSkillInstall: vi.fn(),
  repairSkillInstall: vi.fn(),
  toggleAllSkillClients: vi.fn(),
  openSkillPath: vi.fn(),
  deleteSkill: vi.fn(),
  batchInstallSkillsShared: vi.fn(),
  batchUpdateSkillTags: vi.fn(),
  batchDeleteSkills: vi.fn(),
  renameSkillTag: vi.fn(),
  deleteSkillTag: vi.fn(),
  copyWithToast: vi.fn(),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    listSkills: mocks.listSkills,
    installSkill: mocks.installSkill,
    uninstallSkill: mocks.uninstallSkill,
    syncSkillInstall: mocks.syncSkillInstall,
    repairSkillInstall: mocks.repairSkillInstall,
    toggleAllSkillClients: mocks.toggleAllSkillClients,
    openSkillPath: mocks.openSkillPath,
    deleteSkill: mocks.deleteSkill,
    batchInstallSkillsShared: mocks.batchInstallSkillsShared,
    batchUpdateSkillTags: mocks.batchUpdateSkillTags,
    batchDeleteSkills: mocks.batchDeleteSkills,
    renameSkillTag: mocks.renameSkillTag,
    deleteSkillTag: mocks.deleteSkillTag,
  };
});

vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return { ...actual, copyWithToast: mocks.copyWithToast };
});

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  const wrap = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? <div data-mock-dialog="true">{children}</div> : null,
    DialogContent: ({ children, ...rest }: Record<string, unknown>) => (
      <div {...rest}>{children as ReactNode}</div>
    ),
    DialogHeader: wrap,
    DialogTitle: wrap,
    DialogDescription: wrap,
    DialogFooter: wrap,
  };
});

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: (p: {
    open: boolean;
    title: string;
    description: string;
    confirmText?: string;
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
          {p.confirmText ?? 'Confirm'}
        </button>
      </div>
    ) : null,
}));

import { SkillsLibraryView } from './SkillsLibraryView';

function mkTarget(
  id: string,
  displayName: string,
  rel: string,
  targetKind: SkillClientDto['targetKind'] = 'client',
): SkillClientDto {
  return {
    id,
    targetKind,
    displayName,
    iconId: id,
    isCustom: false,
    readsShared: true,
    detected: true,
    globalDir: `/mock/workspace/${rel}`,
    defaultGlobalDir: `/mock/workspace/${rel}`,
    projectRelDir: rel,
    hasPathOverride: false,
  };
}

function makeTargets(): SkillClientDto[] {
  return [
    mkTarget('shared', 'Shared Dir', '.agents/skills', 'shared'),
    mkTarget('codex', 'Codex', '.codex/skills'),
    mkTarget('cursor', 'Cursor', '.cursor/skills'),
  ];
}

function makeSkills(): SkillSummaryDto[] {
  const base = {
    variantNote: null as string | null,
    sourceSubpath: null as string | null,
    sourceCommit: null as string | null,
    hasUpstreamUpdate: false,
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    createdAt: 1700000000,
    updatedAt: 1700000100,
  };
  const mkInst = (p: [string, 'client' | 'project', string, string, string, boolean]) => ({
    id: p[0],
    skillId: 'skill-alpha',
    targetKind: p[1],
    targetId: p[2],
    targetClientId: p[1] === 'project' ? 'shared' : p[2],
    targetName: p[3],
    iconId: p[1] === 'project' ? 'shared' : p[2],
    targetPath: p[4],
    mode: 'link' as const,
    health: 'ok' as const,
    readsShared: true,
    gitExcluded: p[5],
    contentHash: 'abc12345',
    installedAt: 1700000000,
  });
  return [
    {
      ...base,
      id: 'skill-alpha',
      dirName: 'alpha-reviewer',
      displayName: 'Alpha Reviewer',
      description: 'Reviews diffs carefully and catches architectural regressions.',
      variantNote: 'team-fork',
      sourceType: 'git',
      sourceRef: 'https://github.com/acme/skills.git',
      sourceSubpath: 'alpha-reviewer',
      sourceCommit: '123456',
      hasUpstreamUpdate: true,
      libraryDir: '/library/alpha-reviewer',
      contentHash: 'abc12345',
      tags: [{ id: 'tag-eng', name: 'Engineering', createdAt: 1700000000 }],
      installs: [
        mkInst([
          'inst-codex',
          'client',
          'codex',
          'Codex',
          '/mock/workspace/.codex/skills/alpha-reviewer',
          false,
        ]),
        mkInst([
          'inst-proj',
          'project',
          'proj-1',
          'Core Repo',
          '/work/core/.agents/skills/alpha-reviewer',
          true,
        ]),
      ],
    },
    {
      ...base,
      id: 'skill-beta',
      dirName: 'beta-planner',
      displayName: 'Beta Planner',
      description: 'Drafts release plans.',
      sourceType: 'local',
      sourceRef: '/tmp/beta',
      libraryDir: '/library/beta-planner',
      contentHash: 'def67890',
      tags: [],
      installs: [],
    },
  ];
}

const OK_INSTALL: InstallSkillResponse = {
  ok: true,
  install: null,
  fallbackReason: null,
  conflict: null,
};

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

const byAttr = (root: MiniElement, attr: string, value?: string): MiniElement | null =>
  root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );

function findClientButton(root: MiniElement, clientName: string): MiniElement | null {
  return root.findFirst((el) => {
    if (el.tagName !== 'BUTTON') return false;
    const aria = el.getAttribute('aria-label') ?? '';
    const title = el.getAttribute('title') ?? '';
    const cid = el.getAttribute('data-client-id') ?? '';
    return (
      aria.includes(clientName) ||
      title.includes(clientName) ||
      cid.toLowerCase() === clientName.toLowerCase()
    );
  });
}

const allByAttr = (root: MiniElement, attr: string, value?: string): MiniElement[] =>
  root.findAll((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );

function invokeInputChange(input: MiniElement, value: string) {
  const propsKey = Object.keys(input).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propsKey
    ? (input as unknown as Record<string, Record<string, unknown>>)[propsKey]
    : null;
  (reactProps?.onChange as ((event: { target: { value: string } }) => void) | undefined)?.({
    target: { value },
  });
}

describe('SkillsLibraryView', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let docBody: MiniElement;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom({
      rafMode: 'noop',
      matchMediaDefault: false,
      canvasContext: false,
    });
    cleanupDom = dom.cleanup;
    docBody = dom.doc.body;
    container = dom.doc.createElement('div');
    docBody.appendChild(container);
    root = createRoot(container as unknown as Element);

    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/workspace/.agents/skills',
      skills: makeSkills(),
      tags: [{ id: 'tag-eng', name: 'Engineering', skillCount: 1, createdAt: 1700000000 }],
      targets: makeTargets(),
      groupNotes: {},
    } satisfies SkillsListResponse);
    mocks.openSkillPath.mockResolvedValue(true);
    mocks.installSkill.mockResolvedValue(OK_INSTALL);
    mocks.uninstallSkill.mockResolvedValue({ ok: true });
    mocks.batchInstallSkillsShared.mockResolvedValue({
      installedSkillIds: ['skill-alpha', 'skill-beta'],
      conflicts: [],
      fallbackReasons: [],
    } satisfies BatchInstallSharedResponse);
    mocks.batchDeleteSkills.mockResolvedValue({ ok: true });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cleanupDom();
  });

  const renderHarness = async (
    showLibrary: boolean,
    onOpenSkill = vi.fn(),
    extra?: Partial<React.ComponentProps<typeof SkillsLibraryView>>,
  ) => {
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider>
            {showLibrary ? <SkillsLibraryView onOpenSkill={onOpenSkill} {...extra} /> : null}
            <ToastHost />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();
    return { onOpenSkill };
  };
  const renderView = (
    onOpenSkill = vi.fn(),
    extra?: Partial<React.ComponentProps<typeof SkillsLibraryView>>,
  ) => renderHarness(true, onOpenSkill, extra);

  it('defaults to Card grid view with Card-left / List-right toggle order and places FolderStar inline inside AgentIconStrip', async () => {
    await renderView();

    const toggleButtons = allByAttr(container, 'data-view-mode');
    expect(toggleButtons.map((b) => b.getAttribute('data-view-mode'))).toEqual(['grid', 'list']);
    expect(toggleButtons[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(toggleButtons[1]?.getAttribute('aria-pressed')).toBe('false');
    expect(byAttr(container, 'data-skills-grid', 'true')).not.toBeNull();

    const card = must(byAttr(container, 'data-skill-card', 'skill-alpha'), 'alpha card');
    const headerRow = must(byAttr(card, 'data-card-header-row', 'true'), 'headerRow');
    const description = must(byAttr(card, 'data-card-description', 'true'), 'description');
    expect(byAttr(card, 'data-card-shared-slot', 'true')).toBeNull();
    const footer = must(byAttr(card, 'data-card-footer', 'true'), 'footer');

    // Tags render below description (not in header row); collapsed footer shows active summary until toggled open.
    expect(byAttr(headerRow, 'data-card-tags', 'true')).toBeNull();
    expect(byAttr(card, 'data-card-tags', 'true')).not.toBeNull();
    expect(byAttr(headerRow, 'data-skill-row-actions-trigger', 'true')).not.toBeNull();
    expect(byAttr(footer, 'data-strip-summary-client', 'codex')).not.toBeNull();
    expect(byAttr(footer, 'data-strip-summary-client', 'cursor')).toBeNull();
    await act(async () => byAttr(footer, 'data-strip-drawer-toggle', 'true')?.click());
    expect(byAttr(footer, 'data-strip-shared', 'true')).not.toBeNull();
    expect(byAttr(footer, 'data-strip-shared-divider', 'true')).not.toBeNull();

    // Verify vertical child ordering: header -> inner box (holding description) -> footer (AgentIconStrip).
    const innerBox = must(byAttr(card, 'data-ms-card-inner', 'true'), 'innerBox');
    expect(byAttr(innerBox, 'data-card-description', 'true')).toBe(description);
    const idxHeader = card.children.indexOf(headerRow);
    const idxInner = card.children.indexOf(innerBox);
    const idxFooter = card.children.indexOf(footer);
    expect(idxHeader).toBeLessThan(idxInner);
    expect(idxInner).toBeLessThan(idxFooter);

    expect(findClientButton(footer, 'Codex')).not.toBeNull();
    expect(findClientButton(footer, 'Cursor')).not.toBeNull();
  });

  it('supports Magpie 1-click install, uninstall with Undo toast, and conflict overwrite ConfirmDialog', async () => {
    await renderView(vi.fn(), { viewMode: 'list' });

    const alphaRow = must(byAttr(container, 'data-skill-list-row', 'skill-alpha'), 'alphaRow');
    await act(async () => byAttr(alphaRow, 'data-strip-drawer-toggle', 'true')?.click());

    // 1. Clicking FolderStar toggle inside strip installs to shared target.
    const sharedBtn = must(byAttr(alphaRow, 'data-strip-shared', 'true'), 'shared');
    await act(async () => sharedBtn.click());
    await flush();
    expect(mocks.installSkill).toHaveBeenCalledWith('skill-alpha', {
      targetKind: 'shared',
      targetId: 'shared',
    });

    // 2. Clicking installed Codex icon uninstalls and surfaces bottom-right Undo toast.
    const codexBtn = must(findClientButton(alphaRow, 'Codex'), 'codex icon');
    await act(async () => codexBtn.click());
    await flush();
    expect(mocks.uninstallSkill).toHaveBeenCalledWith('skill-alpha', {
      targetKind: 'client',
      targetId: 'codex',
    });

    const assertUndoReinstallsCodex = async () => {
      const btn = must(
        docBody
          .findAll(
            (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Undo' && !el.disabled,
          )
          .at(-1),
        'undo toast action',
      );
      mocks.installSkill.mockClear();
      await act(async () => btn.click());
      await flush();
      expect(mocks.installSkill).toHaveBeenCalledWith('skill-alpha', {
        targetKind: 'client',
        targetId: 'codex',
        mode: 'link',
        forceOverwrite: false,
      });
    };
    await assertUndoReinstallsCodex();

    // 3. Conflict response opens ConfirmDialog and confirming passes forceOverwrite: true.
    mocks.installSkill.mockClear();
    mocks.installSkill
      .mockResolvedValueOnce({
        ok: false,
        install: null,
        fallbackReason: null,
        conflict: {
          skillId: 'skill-alpha',
          targetKind: 'client',
          targetId: 'cursor',
          targetClientId: 'cursor',
          dirName: 'alpha-reviewer',
          targetPath: '/mock/workspace/.cursor/skills/alpha-reviewer',
          existingHash: 'oldhash',
          existingFileCount: 4,
        },
      } satisfies InstallSkillResponse)
      .mockResolvedValueOnce(OK_INSTALL);

    await act(async () => must(findClientButton(alphaRow, 'Cursor'), 'cursor icon').click());
    await flush();

    const successSpy = vi.spyOn(appToast, 'success');
    await clickAttr('data-confirm-ok', 'true');
    await flush();
    expect(mocks.installSkill).toHaveBeenLastCalledWith('skill-alpha', {
      targetKind: 'client',
      targetId: 'cursor',
      targetClientId: 'cursor',
      forceOverwrite: true,
    });
    expect(successSpy).toHaveBeenCalledWith(
      expect.stringContaining('Cursor'),
      enBundle.messages['skills.toast.reloadHint'],
    );
    expect(successSpy.mock.calls[0]?.[0]).not.toContain('cursor');

    // 4. Global ToastHost Undo remains actionable after unmounting SkillsLibraryView.
    await act(async () => codexBtn.click());
    await flush();
    await renderHarness(false);
    await assertUndoReinstallsCodex();
    successSpy.mockRestore();
  });

  const clickAttr = (attr: string, val?: string) =>
    act(async () => must(byAttr(container, attr, val)).click());
  const selectBulk = async (a: string, b: string) => {
    await clickAttr('data-library-bulk-toggle', 'true');
    await clickAttr('data-bulk-checkbox', a);
    await clickAttr('data-bulk-checkbox', b);
  };

  it('filters by search text, opens directory directly, and runs bulk install & delete', async () => {
    const { onOpenSkill } = await renderView();

    const actionsTrigger = must(
      byAttr(
        must(byAttr(container, 'data-skill-row-actions', 'skill-alpha'), 'row actions'),
        'data-skill-row-actions-trigger',
        'true',
      ),
      'actions trigger',
    );
    await act(async () => actionsTrigger.click());
    await act(async () =>
      must(byAttr(docBody, 'data-skill-action-item', 'open-dir'), 'open dir menu').click(),
    );
    expect(mocks.openSkillPath).toHaveBeenCalledWith('/library/alpha-reviewer');
    expect(onOpenSkill).not.toHaveBeenCalled();

    const searchInput = must(byAttr(container, 'data-library-search', 'true'), 'search input');
    await act(async () => invokeInputChange(searchInput, 'team-fork'));
    expect(allByAttr(container, 'data-skill-card').length).toBe(1);
    await act(async () => invokeInputChange(searchInput, ''));
    expect(allByAttr(container, 'data-skill-card').length).toBe(2);

    await selectBulk('skill-alpha', 'skill-beta');
    await clickAttr('data-bulk-install-shared', 'true');
    await flush();
    expect(mocks.batchInstallSkillsShared).toHaveBeenCalledWith({
      skillIds: ['skill-alpha', 'skill-beta'],
    });
    await selectBulk('skill-alpha', 'skill-beta');
    await clickAttr('data-bulk-delete-btn', 'true');
    await clickAttr('data-confirm-ok', 'true');
    await flush();
    expect(mocks.batchDeleteSkills).toHaveBeenCalledWith({
      skillIds: ['skill-alpha', 'skill-beta'],
    });
  });

  it('matches batch-shared conflicts by skillId and blocks rapid duplicate bulk tag mutations', async () => {
    const forkSkill: SkillSummaryDto = {
      ...makeSkills()[0],
      id: 'skill-alpha-fork',
      variantNote: 'second-fork',
      installs: [],
    };
    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/workspace/.agents/skills',
      skills: [makeSkills()[0], forkSkill],
      tags: [{ id: 'tag-eng', name: 'Engineering', skillCount: 1, createdAt: 1700000000 }],
      targets: makeTargets(),
      groupNotes: {},
    } satisfies SkillsListResponse);
    mocks.batchInstallSkillsShared.mockResolvedValueOnce({
      installedSkillIds: ['skill-alpha'],
      conflicts: [
        {
          skillId: 'skill-alpha-fork',
          targetKind: 'shared',
          targetId: 'shared',
          targetClientId: '',
          dirName: 'alpha-reviewer',
          targetPath: '/mock/workspace/.agents/skills/alpha-reviewer',
          existingHash: 'old',
          existingFileCount: 2,
        },
      ],
      fallbackReasons: [],
    } satisfies BatchInstallSharedResponse);
    let resolveTags!: (res: { ok: boolean }) => void;
    mocks.batchUpdateSkillTags.mockImplementation(() => new Promise((r) => (resolveTags = r)));
    const successSpy = vi.spyOn(appToast, 'success');
    const errorSpy = vi.spyOn(appToast, 'error');
    await renderView();
    await selectBulk('skill-alpha', 'skill-alpha-fork');
    await clickAttr('data-bulk-install-shared', 'true');
    await flush();
    await clickAttr('data-confirm-ok', 'true');
    await flush();
    expect(mocks.installSkill).toHaveBeenLastCalledWith('skill-alpha-fork', {
      targetKind: 'shared',
      targetId: 'shared',
      targetClientId: null,
      forceOverwrite: true,
    });
    expect(successSpy).toHaveBeenCalledWith(
      expect.stringContaining('Shared'),
      enBundle.messages['skills.toast.reloadHint'],
    );
    expect(errorSpy).not.toHaveBeenCalled();
    await selectBulk('skill-alpha', 'skill-alpha-fork');
    await clickAttr('data-bulk-tag-btn', 'true');
    const cb = must(
      must(byAttr(container, 'data-tag-picker-item', 'tag-eng')).findFirst(
        (e) => e.tagName === 'BUTTON',
      ),
    );
    await act(async () => {
      cb.click();
      cb.click();
    });
    expect(mocks.batchUpdateSkillTags).toHaveBeenCalledTimes(1);
    await act(async () => resolveTags({ ok: true }));
    await flush();
    successSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('offers Search in Local Skills CTA in empty search state and forwards trimmed query', async () => {
    const onSearchInLocal = vi.fn();
    await renderView(vi.fn(), { search: '  nonexistent-tool  ', onSearchInLocal });
    const searchLocalBtn = must(
      byAttr(container, 'data-library-search-in-local', 'true'),
      'search in local',
    );
    const tpl =
      (enBundle.messages as Record<string, string>)['skills.library.searchInLocalBtn'] ??
      'skills.library.searchInLocalBtn';
    expect(searchLocalBtn.textContent).toContain(tpl.replace('{query}', 'nonexistent-tool'));
    await act(async () => searchLocalBtn.click());
    expect(onSearchInLocal).toHaveBeenCalledWith('nonexistent-tool');
    expect(byAttr(container, 'data-library-reset-filter', 'true')).not.toBeNull();
  });
});
