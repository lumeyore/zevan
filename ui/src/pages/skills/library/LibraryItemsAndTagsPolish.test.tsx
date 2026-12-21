import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import { resolveSkillTagTone } from '@/lib/skill-tag-palette';
import type { SkillClientDto, SkillSummaryDto, SkillsListResponse } from '@/lib/skills-api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  listSkills: vi.fn(),
  deleteSkill: vi.fn(),
  openSkillPath: vi.fn(),
  checkSkillUpdates: vi.fn(),
  pullSkillUpdate: vi.fn(),
  openWebUrl: vi.fn(),
  copyWithToast: vi.fn(),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    listSkills: mocks.listSkills,
    deleteSkill: mocks.deleteSkill,
    openSkillPath: mocks.openSkillPath,
    checkSkillUpdates: mocks.checkSkillUpdates,
    pullSkillUpdate: mocks.pullSkillUpdate,
  };
});

vi.mock('@/lib/git-url', async () => {
  const actual = await vi.importActual<typeof import('@/lib/git-url')>('@/lib/git-url');
  return {
    ...actual,
    openWebUrl: mocks.openWebUrl,
  };
});

vi.mock('@/lib/toast', async () => {
  const actual = await vi.importActual<typeof import('@/lib/toast')>('@/lib/toast');
  return { ...actual, copyWithToast: mocks.copyWithToast };
});

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: (p: {
    open: boolean;
    onConfirm: () => Promise<void> | void;
    onOpenChange: (open: boolean) => void;
  }) =>
    p.open ? (
      <div data-mock-confirm="true">
        <button type="button" data-confirm-ok="true" onClick={() => void p.onConfirm()}>
          Confirm
        </button>
      </div>
    ) : null,
}));

vi.mock('@/components/ui/overlays', async () => {
  const actual = await vi.importActual<typeof import('@/components/ui/overlays')>(
    '@/components/ui/overlays',
  );
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? <div data-mock-dialog="true">{children}</div> : null,
  };
});

import { LibraryTagBar } from './LibraryTagBar';
import { SkillsLibraryView } from './SkillsLibraryView';

const CLIENT_TARGET: SkillClientDto = {
  id: 'codex',
  targetKind: 'client',
  displayName: 'Codex',
  iconId: 'codex',
  globalDir: '/mock/workspace/.codex/skills',
  defaultGlobalDir: '/mock/workspace/.codex/skills',
  projectRelDir: '.codex/skills',
  readsShared: true,
  readsGlobalUniversal: true,
  detected: true,
  isCustom: false,
  hasPathOverride: false,
};

const SKILL_ITEM: SkillSummaryDto = {
  id: 'skill-alpha',
  dirName: 'alpha-reviewer',
  displayName: 'Alpha Reviewer',
  description: 'Reviews diffs concisely.',
  variantNote: null,
  sourceType: 'manual',
  sourceRef: null,
  sourceSubpath: null,
  sourceCommit: null,
  hasUpstreamUpdate: false,
  libraryDir: '/library/alpha-reviewer',
  contentHash: 'abc',
  tags: [],
  installs: [],
  indirectClients: [],
  hasStaleCopy: false,
  hasBrokenLink: false,
  createdAt: 1700000000,
  updatedAt: 1700000100,
};

const byAttr = (root: MiniElement, attr: string, value?: string): MiniElement | null =>
  root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

describe('LibraryTagBar and unified LibrarySkillItems actions', () => {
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
    mocks.deleteSkill.mockResolvedValue({ ok: true });
    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/workspace/.agents/skills',
      skills: [SKILL_ITEM],
      tags: [],
      targets: [CLIENT_TARGET],
      groupNotes: {},
    } satisfies SkillsListResponse);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cleanupDom();
  });

  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  };

  it('hides standalone All tag chip when library has 0 tags and unifies List + Card delete actions in menu', async () => {
    // 1. Standalone LibraryTagBar with 0 tags returns null
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <LibraryTagBar
            tags={[]}
            selectedTagId={null}
            onSelectTag={vi.fn()}
            onTagsMutated={vi.fn()}
          />
        </LocaleProvider>,
      );
    });
    expect(byAttr(container, 'data-library-tag-bar', 'true')).toBeNull();
    expect(byAttr(container, 'data-tag-chip', 'all')).toBeNull();

    // 2. SkillsLibraryView with 0 tags hides All chip and keeps Trash out of list client strip
    const onOpenSkill = vi.fn();
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            <SkillsLibraryView onOpenSkill={onOpenSkill} />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    expect(byAttr(container, 'data-library-tag-bar', 'true')).toBeNull();
    expect(byAttr(container, 'data-tag-chip', 'all')).toBeNull();
    expect(byAttr(container, 'data-delete-skill')).toBeNull();

    // 3. Card Grid mode exposes View Details, Open Directory, and Delete Skill in unified menu
    await act(async () => {
      byAttr(container, 'data-view-mode', 'grid')?.click();
    });
    await flush();

    const card = must(byAttr(container, 'data-skill-card', 'skill-alpha'), 'skill card');
    const cardMenuWrap = must(byAttr(card, 'data-skill-row-actions', 'skill-alpha'), 'menu wrap');
    await act(async () => {
      must(byAttr(cardMenuWrap, 'data-skill-row-actions-trigger', 'true'), 'menu trigger').click();
    });

    const viewItem = must(byAttr(docBody, 'data-skill-action-item', 'view-details'), 'view item');
    await act(async () => viewItem.click());
    expect(onOpenSkill).toHaveBeenCalledWith('skill-alpha', 'files');

    await act(async () => {
      must(byAttr(cardMenuWrap, 'data-skill-row-actions-trigger', 'true'), 'menu trigger').click();
    });
    const deleteItem = must(byAttr(docBody, 'data-skill-action-item', 'delete'), 'delete item');
    await act(async () => deleteItem.click());
    await act(async () => byAttr(docBody, 'data-confirm-ok', 'true')?.click());
    await flush();
    expect(mocks.deleteSkill).toHaveBeenCalledWith('skill-alpha');
  });

  it('renders dedicated 22px paired hash-colored tag filter chips without All button or manual color pickers', async () => {
    const onSelectTag = vi.fn();
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <LibraryTagBar
            tags={[
              { id: 'tag-eng', name: 'Engineering', skillCount: 2, createdAt: 1700000000 },
              { id: 'tag-qa', name: 'QA', skillCount: 1, createdAt: 1700000001 },
            ]}
            selectedTagId="tag-eng"
            onSelectTag={onSelectTag}
            onTagsMutated={vi.fn()}
            availableWidthPx={480}
          />
        </LocaleProvider>,
      );
    });

    expect(byAttr(container, 'data-tag-chip', 'all')).toBeNull();
    const activeChip = must(byAttr(container, 'data-tag-chip', 'tag-eng'), 'active tag chip');
    const idleChip = must(byAttr(container, 'data-tag-chip', 'tag-qa'), 'idle tag chip');
    const manageBtn = must(byAttr(container, 'data-more-tags-trigger', 'true'), 'manage tags btn');
    expect(activeChip.className).toContain('rounded-[6px]');
    expect(activeChip.className).toContain('h-[22px]');
    expect(activeChip.className).toContain('zv-skill-filter-chip-active');
    expect(activeChip.getAttribute('data-tag-tone')).toBe(resolveSkillTagTone('Engineering'));
    expect(activeChip.className).toContain(
      `zv-tag-tone-${activeChip.getAttribute('data-tag-tone')}`,
    );
    expect(activeChip.className).not.toContain('rounded-full');
    expect(idleChip.className).toContain('h-[22px]');
    expect(idleChip.className).toContain('zv-skill-filter-chip-idle');
    expect(idleChip.getAttribute('data-tag-tone')).toBe(resolveSkillTagTone('QA'));
    expect(idleChip.className).toContain(`zv-tag-tone-${idleChip.getAttribute('data-tag-tone')}`);
    expect(idleChip.className).not.toContain('rounded-full');
    expect(manageBtn.className).toContain('h-[22px]');
    expect(manageBtn.className).toContain('zv-control-flat');
    expect(manageBtn.className).toContain('shadow-none');

    // Clicking active tag toggles filter back to null (unfiltered all)
    await act(async () => activeChip.click());
    expect(onSelectTag).toHaveBeenCalledWith(null);

    // Manage popover preserves rename/delete controls without manual color swatches
    await act(async () => manageBtn.click());
    const popover = must(byAttr(docBody, 'data-more-tags-popover', 'true'), 'manage popover');
    expect(byAttr(popover, 'data-tag-tone-swatches', 'true')).toBeNull();
    expect(byAttr(docBody, 'data-tag-color-context-menu')).toBeNull();
  });

  it('places custom tags below description and above footer without crowding card header row', async () => {
    mocks.listSkills.mockResolvedValueOnce({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/workspace/.agents/skills',
      targets: [],
      tags: [
        { id: 'tag-eng', name: 'Engineering', skillCount: 1, createdAt: 1700000000 },
        { id: 'tag-qa', name: 'QA', skillCount: 1, createdAt: 1700000001 },
        { id: 'tag-ops', name: 'Ops', skillCount: 1, createdAt: 1700000002 },
      ],
      skills: [
        {
          id: 'skill-alpha',
          dirName: 'alpha-reviewer',
          displayName: 'Alpha Reviewer',
          description: 'Reviews diffs.',
          variantNote: null,
          sourceType: 'manual',
          sourceRef: null,
          sourceSubpath: null,
          sourceCommit: null,
          hasUpstreamUpdate: false,
          libraryDir: '/library/alpha-reviewer',
          contentHash: 'h1',
          tags: [
            { id: 'tag-eng', name: 'Engineering', createdAt: 1700000000 },
            { id: 'tag-qa', name: 'QA', createdAt: 1700000001 },
            { id: 'tag-ops', name: 'Ops', createdAt: 1700000002 },
          ],
          installs: [],
          indirectClients: [],
          hasStaleCopy: false,
          hasBrokenLink: false,
          createdAt: 1700000000,
          updatedAt: 1700000100,
        },
      ],
    });
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            <SkillsLibraryView viewMode="grid" onOpenSkill={vi.fn()} />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    const card = must(byAttr(container, 'data-skill-card', 'skill-alpha'), 'skill card');
    expect(byAttr(card, 'data-card-shared-slot', 'true')).toBeNull();
    const headerRow = must(byAttr(card, 'data-card-header-row', 'true'), 'header row');
    const description = must(byAttr(card, 'data-card-description', 'true'), 'description');
    const footer = must(byAttr(card, 'data-card-footer', 'true'), 'footer');
    expect(byAttr(headerRow, 'data-card-tags', 'true')).toBeNull();
    const cardTags = must(byAttr(card, 'data-card-tags', 'true'), 'card tags below description');
    const cardTagEls = cardTags.findAll((el) => el.getAttribute('data-card-tag') !== null);
    expect(cardTagEls).toHaveLength(3);
    const barEngChip = must(byAttr(container, 'data-tag-chip', 'tag-eng'), 'top eng filter chip');
    const cardEngChip = must(byAttr(cardTags, 'data-card-tag', 'tag-eng'), 'card eng chip');
    expect(cardEngChip.getAttribute('data-tag-tone')).toBe(
      barEngChip.getAttribute('data-tag-tone'),
    );
    const innerBox = must(byAttr(card, 'data-ms-card-inner', 'true'), 'inner box');
    expect(cardEngChip.className).toContain('zv-skill-tag');
    expect(innerBox.children.indexOf(description)).toBeLessThan(
      innerBox.children.indexOf(cardTags),
    );
    expect(card.children.indexOf(innerBox)).toBeLessThan(card.children.indexOf(footer));
    expect(byAttr(headerRow, 'data-skill-row-actions-trigger', 'true')).not.toBeNull();
    expect(byAttr(card, 'data-strip-summary-empty', 'true')).not.toBeNull();
    await act(async () => byAttr(card, 'data-strip-drawer-toggle', 'true')?.click());
    expect(byAttr(card, 'data-strip-shared', 'true')).not.toBeNull();
  });

  it('exposes Git source link and check/pull actions strictly for Git skills inside row/card actions menu', async () => {
    mocks.openWebUrl.mockResolvedValue(undefined);
    mocks.checkSkillUpdates.mockResolvedValue({
      updates: [
        {
          skillId: 'git-idle',
          sourceCommit: 'c1',
          upstreamCommit: 'c1',
          hasUpstreamUpdate: false,
          hasLocalEdits: false,
          contentHash: 'h1',
        },
      ],
    });
    const gitIdleSkill: SkillSummaryDto = {
      ...SKILL_ITEM,
      id: 'git-idle',
      dirName: 'git-idle',
      displayName: 'Git Idle',
      sourceType: 'git',
      sourceRef: 'https://github.com/acme/agent-skills',
      sourceSubpath: 'skills/my-skill',
      sourceCommit: 'c1',
      hasUpstreamUpdate: false,
    };
    const gitReadySkill: SkillSummaryDto = {
      ...SKILL_ITEM,
      id: 'git-ready',
      dirName: 'git-ready',
      displayName: 'Git Ready',
      sourceType: 'git',
      sourceRef: 'https://github.com/acme/agent-skills',
      sourceSubpath: 'skills/ready-skill',
      sourceCommit: 'c1',
      hasUpstreamUpdate: true,
    };
    mocks.pullSkillUpdate.mockResolvedValue({
      skill: { ...gitReadySkill, hasUpstreamUpdate: false },
      fallbackReason: null,
      warnings: [],
    });
    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/workspace/.agents/skills',
      targets: [CLIENT_TARGET],
      tags: [],
      skills: [SKILL_ITEM, gitIdleSkill, gitReadySkill],
    });

    const flush = async () => {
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
            <SkillsLibraryView viewMode="grid" onOpenSkill={vi.fn()} />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    // Local manual skill has zero Git actions in its menu
    const localCard = must(byAttr(container, 'data-skill-card', 'skill-alpha'), 'local card');
    await act(async () => {
      must(byAttr(localCard, 'data-skill-row-actions-trigger', 'true'), 'local menu').click();
    });
    expect(byAttr(docBody, 'data-skill-action-item', 'open-source-repo')).toBeNull();
    expect(byAttr(docBody, 'data-skill-action-item', 'check-upstream-updates')).toBeNull();
    expect(byAttr(docBody, 'data-skill-action-item', 'pull-upstream-update')).toBeNull();

    // Idle Git skill opens subpath URL and checks upstream updates
    const idleCard = must(byAttr(container, 'data-skill-card', 'git-idle'), 'idle git card');
    await act(async () => {
      must(byAttr(idleCard, 'data-skill-row-actions-trigger', 'true'), 'idle menu').click();
    });
    await act(async () => {
      must(byAttr(docBody, 'data-skill-action-item', 'open-source-repo'), 'open repo item').click();
    });
    await flush();
    expect(mocks.openWebUrl).toHaveBeenCalledWith(
      'https://github.com/acme/agent-skills/tree/HEAD/skills/my-skill',
    );

    await act(async () => {
      must(byAttr(idleCard, 'data-skill-row-actions-trigger', 'true'), 'idle menu').click();
    });
    await act(async () => {
      must(
        byAttr(docBody, 'data-skill-action-item', 'check-upstream-updates'),
        'check updates item',
      ).click();
    });
    await flush();
    expect(mocks.checkSkillUpdates).toHaveBeenCalledTimes(1);

    // Updatable Git skill renders pull-upstream-update item and pulls cleanly
    const readyCard = must(byAttr(container, 'data-skill-card', 'git-ready'), 'ready git card');
    await act(async () => {
      must(byAttr(readyCard, 'data-skill-row-actions-trigger', 'true'), 'ready menu').click();
    });
    await act(async () => {
      must(byAttr(docBody, 'data-skill-action-item', 'pull-upstream-update'), 'pull item').click();
    });
    await flush();
    expect(mocks.pullSkillUpdate).toHaveBeenCalledWith('git-ready');
  });
});
