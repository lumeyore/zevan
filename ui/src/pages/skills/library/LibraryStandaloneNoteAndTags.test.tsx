import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import {
  resetSkillGroupNotesCache,
  type SkillClientDto,
  type SkillSummaryDto,
  type SkillsListResponseWithGroupNotes,
} from '@/lib/skills-api';
import { ToastHost } from '@/lib/toast';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  listSkills: vi.fn(),
  updateSkillMeta: vi.fn(),
  putSkillGroupNote: vi.fn(),
  setSkillTags: vi.fn(),
  installSkill: vi.fn(),
  uninstallSkill: vi.fn(),
  batchInstallSkillsShared: vi.fn(),
}));

vi.mock('motion/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('motion/react')>();
  return { ...actual, AnimatePresence: ({ children }: { children?: ReactNode }) => children };
});

vi.mock('@/lib/api', async (importOriginal) => {
  const api = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...api,
    apiRequest: (path: string, init?: RequestInit) =>
      path === '/skills' ? mocks.listSkills() : api.apiRequest(path, init),
    sendJson: (path: string, method: 'PUT', payload: { groupKey: string; note: string | null }) =>
      path === '/skills/group-notes' && method === 'PUT'
        ? mocks.putSkillGroupNote(payload.groupKey, payload.note)
        : api.sendJson(path, method, payload),
  };
});

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    updateSkillMeta: mocks.updateSkillMeta,
    setSkillTags: mocks.setSkillTags,
    installSkill: mocks.installSkill,
    uninstallSkill: mocks.uninstallSkill,
    batchInstallSkillsShared: mocks.batchInstallSkillsShared,
  };
});

vi.mock('@/components/ui/overlays', async () => {
  const actual = await vi.importActual<typeof import('@/components/ui/overlays')>(
    '@/components/ui/overlays',
  );
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? <div data-mock-dialog="true">{children}</div> : null,
    DialogContent: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
      <div {...rest}>{children}</div>
    ),
    DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
    DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  };
});

import { SkillsLibraryView } from './SkillsLibraryView';

const byAttr = (root: MiniElement, attr: string, value?: string): MiniElement | null =>
  root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

function reactPropsOf(el: MiniElement): Record<string, unknown> | null {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  return key ? (el as unknown as Record<string, Record<string, unknown>>)[key] : null;
}

function invokeInputChange(input: MiniElement, value: string) {
  input.value = value;
  (reactPropsOf(input)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
    target: { value },
  });
}

function invokeKeyDown(el: MiniElement, key: string) {
  (
    reactPropsOf(el)?.onKeyDown as
      | ((e: { key: string; preventDefault: () => void; stopPropagation: () => void }) => void)
      | undefined
  )?.({ key, preventDefault: () => {}, stopPropagation: () => {} });
}

const TARGETS: SkillClientDto[] = [
  {
    id: 'shared',
    targetKind: 'shared',
    displayName: 'Shared Dir',
    iconId: 'shared',
    isCustom: false,
    readsShared: true,
    detected: true,
    globalDir: '/mock/.agents/skills',
    defaultGlobalDir: '/mock/.agents/skills',
    projectRelDir: '.agents/skills',
    hasPathOverride: false,
  },
  {
    id: 'cursor',
    targetKind: 'client',
    displayName: 'Cursor',
    iconId: 'cursor',
    isCustom: false,
    readsShared: false,
    readsGlobalUniversal: false,
    detected: true,
    globalDir: '/mock/.cursor/skills',
    defaultGlobalDir: '/mock/.cursor/skills',
    projectRelDir: '.cursor/skills',
    hasPathOverride: false,
  },
];

const mkSkill = (id: string, overrides: Partial<SkillSummaryDto> = {}): SkillSummaryDto => ({
  id,
  dirName: id,
  displayName: id,
  description: `English description for ${id}`,
  variantNote: null,
  sourceType: 'manual',
  sourceRef: null,
  sourceSubpath: null,
  sourceCommit: null,
  hasUpstreamUpdate: false,
  libraryDir: `/library/${id}`,
  contentHash: 'h1',
  tags: [],
  installs: [],
  indirectClients: [],
  hasStaleCopy: false,
  hasBrokenLink: false,
  createdAt: 1700000000,
  updatedAt: 1700000100,
  ...overrides,
});

describe('Library standalone header, Style B note dialog, tags placement, and search width', () => {
  let teardown: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    resetSkillGroupNotesCache();
    mocks.putSkillGroupNote.mockImplementation(async (groupKey: string, note: string | null) => ({
      groupKey,
      note,
      groupNotes: note ? { [groupKey]: note } : {},
    }));
    mocks.setSkillTags.mockResolvedValue({ ok: true });
    mocks.installSkill.mockResolvedValue({
      ok: true,
      install: null,
      fallbackReason: null,
      conflict: null,
    });
    mocks.uninstallSkill.mockResolvedValue({ ok: true });
    mocks.batchInstallSkillsShared.mockResolvedValue({
      installedSkillIds: ['solo-a'],
      conflicts: [],
      fallbackReasons: [],
    });
  });

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.unstubAllGlobals();
  });

  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  function setupDom() {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    vi.stubGlobal('requestAnimationFrame', dom.win.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.win.cancelAnimationFrame);
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };
    return { dom, host, root };
  }

  it('collapses standalone section with group strip and widens library search input', async () => {
    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      targets: TARGETS,
      tags: [],
      skills: [
        mkSkill('git-a', { sourceType: 'git', sourceRef: 'https://github.com/Acme/Tools' }),
        mkSkill('git-b', { sourceType: 'git', sourceRef: 'https://github.com/Acme/Tools' }),
        mkSkill('solo-a'),
      ],
      groupNotes: {
        'repo:acme/tools': 'Shared Acme toolkit',
      },
    } satisfies SkillsListResponseWithGroupNotes);

    const { dom, host, root } = setupDom();
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            <SkillsLibraryView onOpenSkill={vi.fn()} />
            <ToastHost />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    // Widened search input wrapper prevents placeholder truncation
    const searchInput = must(byAttr(host, 'data-library-search', 'true'), 'search input');
    const searchWrapper = must(searchInput.parentNode as MiniElement | null, 'search wrapper');
    expect(searchWrapper.className).toContain('w-[224px]');
    expect(searchWrapper.className).toContain('xl:w-[250px]');
    expect(searchWrapper.className).toContain('min-w-[210px]');

    // Canonical repo group displays shared group note and saves edits under repo:<lowercase>
    const repoSection = must(byAttr(host, 'data-repo-section', 'repo:acme/tools'), 'repo section');
    const repoNoteBtn = must(byAttr(repoSection, 'data-group-header-note', 'true'), 'repo note');
    expect(repoNoteBtn.textContent).toContain('Shared Acme toolkit');
    await act(async () => repoNoteBtn.click());
    const groupNoteInput = must(
      byAttr(dom.doc.body, 'data-note-edit-input', 'true'),
      'group note input',
    );
    await act(async () => invokeInputChange(groupNoteInput, 'Updated Acme toolkit note'));
    await act(async () => {
      must(byAttr(dom.doc.body, 'data-note-edit-save', 'true'), 'save group note').click();
    });
    await flush();
    expect(mocks.putSkillGroupNote).toHaveBeenCalledWith(
      'repo:acme/tools',
      'Updated Acme toolkit note',
    );
    expect(byAttr(repoSection, 'data-group-header-note', 'true')?.textContent).toContain(
      'Updated Acme toolkit note',
    );

    // Standalone header renders Uncategorized label, collapse toggle, and right-side group tri-state strip
    const standaloneSection = must(byAttr(host, 'data-repo-section', 'standalone'), 'standalone');
    const standaloneHeader = must(
      byAttr(standaloneSection, 'data-standalone-section-header', 'true'),
      'standalone header',
    );
    expect(byAttr(standaloneHeader, 'data-repo-section-label', 'standalone')?.textContent).toBe(
      'Uncategorized',
    );
    expect(byAttr(standaloneHeader, 'data-repo-skill-count', 'standalone')?.textContent).toBe('1');
    const drawerToggle = must(
      byAttr(standaloneHeader, 'data-strip-drawer-toggle', 'true'),
      'standalone strip toggle',
    );
    await act(async () => drawerToggle.click());
    const sharedBtn = must(
      byAttr(standaloneHeader, 'data-strip-shared', 'true'),
      'standalone shared btn',
    );
    await act(async () => sharedBtn.click());
    await flush();
    expect(mocks.batchInstallSkillsShared).toHaveBeenCalledWith({ skillIds: ['solo-a'] });

    const collapseToggle = must(
      byAttr(standaloneHeader, 'data-repo-collapse-toggle', 'standalone'),
      'standalone collapse',
    );
    expect(collapseToggle.getAttribute('aria-expanded')).toBe('true');
    await act(async () => collapseToggle.click());
    expect(collapseToggle.getAttribute('aria-expanded')).toBe('false');
    expect(byAttr(standaloneSection, 'data-skill-card', 'solo-a')).toBeNull();
    await act(async () => collapseToggle.click());
    expect(byAttr(standaloneSection, 'data-skill-card', 'solo-a')).not.toBeNull();
  });

  it('edits note via menu modal, renders 1-line summary slot, supports inline + tag add/toggle, and renders L2 strips', async () => {
    const initialSkill = mkSkill('alpha-doc', {
      tags: [
        { id: 't1', name: 'Work', createdAt: 1 },
        { id: 't2', name: 'Design', createdAt: 2 },
      ],
    });
    const allTags = [
      { id: 't1', name: 'Work', skillCount: 1, createdAt: 1 },
      { id: 't2', name: 'Design', skillCount: 1, createdAt: 2 },
      { id: 't3', name: 'Ops', skillCount: 0, createdAt: 3 },
    ];
    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      targets: TARGETS,
      tags: allTags,
      skills: [initialSkill],
      groupNotes: {},
    } satisfies SkillsListResponseWithGroupNotes);
    mocks.updateSkillMeta.mockImplementation(
      async (_id: string, payload: { variantNote?: string | null }) => ({
        ...initialSkill,
        variantNote: payload.variantNote?.trim() || null,
      }),
    );

    const onOpenSkill = vi.fn();
    const { dom, host, root } = setupDom();
    const renderLibrary = async (viewMode: 'grid' | 'list') => {
      await act(async () => {
        root.render(
          <LocaleProvider locale="en">
            <TooltipProvider delay={0}>
              <SkillsLibraryView viewMode={viewMode} onOpenSkill={onOpenSkill} />
              <ToastHost />
            </TooltipProvider>
          </LocaleProvider>,
        );
      });
      await flush();
    };
    await renderLibrary('grid');

    // Without note: ModelScope 3-layer card with 3-tone gradient, F1 font-[550] title, hover pencil trigger, 2-line description, and 20px tag row
    const card = must(byAttr(host, 'data-skill-card', 'alpha-doc'), 'card');
    expect(card.className).toContain('zv-ms-card');
    expect(['mint', 'sky', 'emerald']).toContain(card.getAttribute('data-card-tone'));
    const innerBox = must(byAttr(card, 'data-ms-card-inner', 'true'), 'inner box');
    const headerRow = must(byAttr(card, 'data-card-header-row', 'true'), 'header row');
    expect(byAttr(headerRow, 'data-card-tags', 'true')).toBeNull();
    expect(byAttr(headerRow, 'data-skill-title', 'alpha-doc')?.className).toContain('font-[550]');
    const cardHoverPencil = must(
      byAttr(headerRow, 'data-skill-card-note-btn', 'alpha-doc'),
      'card hover pencil btn',
    );
    expect(cardHoverPencil.className).toContain('opacity-0');
    expect(cardHoverPencil.className).toContain('group-hover:opacity-100');
    expect(byAttr(card, 'data-skill-note-pill', 'alpha-doc')).toBeNull();
    const descEl = must(byAttr(innerBox, 'data-card-description', 'true'), 'card desc');
    expect(descEl.textContent).toBe('English description for alpha-doc');
    expect(descEl.className).toContain('line-clamp-2');
    const cardTags = must(byAttr(innerBox, 'data-card-tags', 'true'), 'card tags');
    expect(cardTags.className).toContain('h-[20px]');
    expect(cardTags.className).toContain('overflow-x-clip');
    expect(cardTags.className).toContain('overflow-y-visible');
    expect(cardTags.className).not.toContain('overflow-hidden');
    expect(cardTags.findAll((el) => el.getAttribute('data-card-tag') !== null)).toHaveLength(2);
    const descWrap = descEl.parentNode as MiniElement;
    expect(innerBox.children.indexOf(cardTags)).toBeLessThan(innerBox.children.indexOf(descWrap));

    // Inline + button opens portaled z-50 popover without navigating, toggles existing tag and adds new tag on Enter
    const inlineAddBtn = must(
      byAttr(cardTags, 'data-inline-tag-add-btn', 'alpha-doc'),
      'inline add tag btn',
    );
    expect(inlineAddBtn.className).toContain('opacity-0');
    expect(inlineAddBtn.className).toContain('group-hover:opacity-100');
    await act(async () => inlineAddBtn.click());
    expect(onOpenSkill).not.toHaveBeenCalled();

    const tagPopover = must(
      byAttr(dom.doc.body, 'data-inline-tag-popover', 'alpha-doc'),
      'inline tag popover',
    );
    expect(tagPopover.className).toContain('z-50');
    const opsOption = must(byAttr(tagPopover, 'data-inline-tag-option', 't3'), 'Ops option');
    expect(opsOption.getAttribute('data-inline-tag-active')).toBe('false');
    await act(async () => opsOption.click());
    await flush();
    expect(mocks.setSkillTags).toHaveBeenCalledWith('alpha-doc', {
      tags: ['Work', 'Design', 'Ops'],
    });

    const tagInput = must(byAttr(tagPopover, 'data-inline-tag-input', 'true'), 'tag input');
    await act(async () => {
      invokeInputChange(tagInput, 'Release');
    });
    await act(async () => {
      invokeKeyDown(tagInput, 'Enter');
    });
    await flush();
    expect(mocks.setSkillTags).toHaveBeenCalledWith('alpha-doc', {
      tags: ['Work', 'Design', 'Release'],
    });
    await act(async () => {
      invokeKeyDown(tagInput, 'Escape');
    });
    expect(byAttr(dom.doc.body, 'data-inline-tag-popover', 'alpha-doc')).toBeNull();

    // Open ... menu -> Add Note -> save note in SkillNoteDialog
    const submitNoteDialog = async (text: string) => {
      const input = must(byAttr(dom.doc.body, 'data-skill-note-input', 'true'), 'note textarea');
      await act(async () => invokeInputChange(input, text));
      await act(async () => {
        must(byAttr(dom.doc.body, 'data-skill-note-save', 'true'), 'save note btn').click();
      });
      await flush();
    };
    await act(async () => {
      must(byAttr(card, 'data-skill-row-actions-trigger', 'true'), 'card menu').click();
    });
    const addNoteItem = must(
      byAttr(dom.doc.body, 'data-skill-action-item', 'edit-note'),
      'add note',
    );
    expect(addNoteItem.textContent).toContain('Add Note');
    await act(async () => addNoteItem.click());
    await submitNoteDialog('Primary Chinese summary for English skill');
    expect(mocks.updateSkillMeta).toHaveBeenCalledWith('alpha-doc', {
      variantNote: 'Primary Chinese summary for English skill',
    });

    // Note renders as a compact header-row pill (NEVER inside the white inner box) keeping inner box strictly tags + description
    const headerWithNote = must(byAttr(card, 'data-card-header-row', 'true'), 'header row');
    const notePill = must(byAttr(headerWithNote, 'data-skill-note-pill', 'alpha-doc'), 'note pill');
    expect(notePill.textContent).toContain('Primary Chinese summary for English skill');
    expect(notePill.className).toContain('zv-card-note-pill');
    const innerWithNote = must(byAttr(card, 'data-ms-card-inner', 'true'), 'inner box');
    expect(byAttr(innerWithNote, 'data-skill-note-pill', 'alpha-doc')).toBeNull();
    expect(byAttr(innerWithNote, 'data-skill-note-strip', 'alpha-doc')).toBeNull();
    expect(
      must(byAttr(innerWithNote, 'data-card-description', 'true'), 'card desc').textContent,
    ).toBe('English description for alpha-doc');

    // Clicking header note pill opens dialog without triggering card navigation
    await act(async () => notePill.click());
    expect(onOpenSkill).not.toHaveBeenCalled();
    expect(byAttr(dom.doc.body, 'data-skill-note-dialog', 'true')).not.toBeNull();
    expect(byAttr(dom.doc.body, 'data-skill-note-clear', 'true')).not.toBeNull();
    await act(async () => {
      must(byAttr(dom.doc.body, 'data-skill-note-cancel', 'true'), 'cancel note btn').click();
    });

    // Clicking trailing X on card header note pill clears note directly without opening dialog or navigating
    await act(async () => {
      must(
        byAttr(headerWithNote, 'data-skill-note-clear-btn', 'alpha-doc'),
        'clear card note',
      ).click();
    });
    await flush();
    expect(onOpenSkill).not.toHaveBeenCalled();
    expect(byAttr(dom.doc.body, 'data-skill-note-dialog', 'true')).toBeNull();
    expect(mocks.updateSkillMeta).toHaveBeenLastCalledWith('alpha-doc', { variantNote: '' });

    // Re-add note via hover pencil so list-view assertions verify list note pill + clear button
    await act(async () => {
      must(byAttr(headerWithNote, 'data-skill-card-note-btn', 'alpha-doc'), 're-add note').click();
    });
    await submitNoteDialog('Primary Chinese summary for English skill');

    // List view renders L2 independent 42px white strips with inline note pill AND original description side-by-side
    await renderLibrary('list');

    const listWrap = must(byAttr(host, 'data-skills-list', 'true'), 'list wrap');
    expect(listWrap.className).toContain('gap-1.5');
    expect(listWrap.getAttribute('data-hairline-table')).toBeNull();
    const listRow = must(byAttr(host, 'data-skill-list-row', 'alpha-doc'), 'list row');
    expect(listRow.className).toContain('zv-ms-list-row');
    expect(byAttr(listRow, 'data-skill-title', 'alpha-doc')?.className).toContain('font-[550]');
    expect(byAttr(listRow, 'data-skill-note-pill', 'alpha-doc')?.textContent).toContain(
      'Primary Chinese summary for English skill',
    );
    expect(byAttr(listRow, 'data-list-description', 'true')?.textContent).toBe(
      'English description for alpha-doc',
    );
    const listTags = must(byAttr(listRow, 'data-list-tags', 'true'), 'list tags');
    expect(listTags.findAll((el) => el.getAttribute('data-list-tag') !== null)).toHaveLength(2);

    // Trailing X button on note pill clears note directly without opening edit modal or detail view
    const clearListNoteBtn = must(
      byAttr(listRow, 'data-skill-note-clear-btn', 'alpha-doc'),
      'clear note btn',
    );
    await act(async () => clearListNoteBtn.click());
    await flush();
    expect(onOpenSkill).not.toHaveBeenCalled();
    expect(byAttr(dom.doc.body, 'data-skill-note-dialog', 'true')).toBeNull();
    expect(mocks.updateSkillMeta).toHaveBeenLastCalledWith('alpha-doc', { variantNote: '' });
  });

  it('keeps repo, prefix, and Uncategorized group headers visible when filtering by tag with grouping enabled', async () => {
    const tagPstack = { id: 'tag-pstack', name: 'pstack', createdAt: 1700000000 };
    const tagSolo = { id: 'tag-solo', name: 'solo-only', createdAt: 1700000001 };
    const skills: SkillSummaryDto[] = [
      mkSkill('repo-1', {
        sourceType: 'git',
        sourceRef: 'https://github.com/acme/toolkit',
        tags: [tagPstack],
      }),
      mkSkill('repo-2', {
        sourceType: 'git',
        sourceRef: 'https://github.com/acme/toolkit',
      }),
      mkSkill('alpha-helper', { tags: [tagPstack, tagSolo] }),
      mkSkill('zebra-helper', { tags: [tagSolo] }),
    ];

    mocks.listSkills.mockResolvedValue({
      storeDir: '/mock/library',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      skills,
      tags: [
        { id: 'tag-pstack', name: 'pstack', skillCount: 2, createdAt: 1700000000 },
        { id: 'tag-solo', name: 'solo-only', skillCount: 2, createdAt: 1700000001 },
      ],
      targets: TARGETS,
      groupNotes: {
        'repo:acme/toolkit': 'Toolkit note',
        standalone: 'Uncategorized note',
      },
    });

    const { host, root } = setupDom();
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            <SkillsLibraryView onOpenSkill={vi.fn()} />
            <ToastHost />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    // Filter by tag matching 1 repo skill + 1 standalone skill -> both group headers remain visible
    await act(async () => {
      must(byAttr(host, 'data-tag-chip', 'tag-pstack'), 'pstack tag chip').click();
    });
    expect(byAttr(host, 'data-skills-grouped', 'true')).not.toBeNull();
    const repoHeader = must(
      byAttr(host, 'data-repo-section-header', 'repo:acme/toolkit'),
      'filtered repo header',
    );
    expect(byAttr(repoHeader, 'data-repo-skill-count', 'repo:acme/toolkit')?.textContent).toBe('1');
    expect(repoHeader.textContent).toContain('Toolkit note');
    const standaloneHeader = must(
      byAttr(host, 'data-standalone-section-header', 'true'),
      'filtered standalone header',
    );
    expect(byAttr(standaloneHeader, 'data-repo-skill-count', 'standalone')?.textContent).toBe('1');
    expect(standaloneHeader.textContent).toContain('Uncategorized note');

    // Filter by tag matching only standalone skills -> Uncategorized group header still stays visible
    await act(async () => {
      must(byAttr(host, 'data-tag-chip', 'tag-solo'), 'solo tag chip').click();
    });
    expect(byAttr(host, 'data-skills-grouped', 'true')).not.toBeNull();
    expect(byAttr(host, 'data-repo-section-header', 'repo:acme/toolkit')).toBeNull();
    const soloOnlyHeader = must(
      byAttr(host, 'data-standalone-section-header', 'true'),
      'standalone-only filtered header',
    );
    expect(byAttr(soloOnlyHeader, 'data-repo-skill-count', 'standalone')?.textContent).toBe('2');

    // Turning Group toggle OFF flattens cleanly
    await act(async () =>
      must(byAttr(host, 'data-library-group-toggle', 'true'), 'group toggle').click(),
    );
    expect(byAttr(host, 'data-skills-grouped', 'true')).toBeNull();
    expect(byAttr(host, 'data-standalone-section-header', 'true')).toBeNull();
  });
});
