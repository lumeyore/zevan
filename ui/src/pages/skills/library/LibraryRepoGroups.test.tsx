import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import { SkillBatchJobProvider } from '@/lib/skill-batch-jobs';
import type { SkillClientDto, SkillSummaryDto, SkillsListResponse } from '@/lib/skills-api';
import { ToastHost } from '@/lib/toast';
import { LocalClientGlyph } from '@/pages/skills/local/LocalClientGlyph';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  listSkills: vi.fn(),
  installSkill: vi.fn(),
  uninstallSkill: vi.fn(),
  batchInstallSkillsShared: vi.fn(),
  toggleAllSkillClients: vi.fn(),
  checkSkillUpdates: vi.fn(),
  pullSkillUpdate: vi.fn(),
  openWebUrl: vi.fn(),
}));

vi.mock('motion/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('motion/react')>();
  return { ...actual, AnimatePresence: ({ children }: { children?: ReactNode }) => children };
});

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    listSkills: mocks.listSkills,
    installSkill: mocks.installSkill,
    uninstallSkill: mocks.uninstallSkill,
    batchInstallSkillsShared: mocks.batchInstallSkillsShared,
    toggleAllSkillClients: mocks.toggleAllSkillClients,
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

import { SkillsLibraryView } from './SkillsLibraryView';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

const byAttr = (root: MiniElement, attr: string, value?: string): MiniElement | null =>
  root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );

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

function mkGitSkill(
  id: string,
  repoUrl: string,
  opts: { hasUpdate?: boolean; cursorInstalled?: boolean; sharedInstalled?: boolean } = {},
): SkillSummaryDto {
  const installs = [];
  if (opts.sharedInstalled) {
    installs.push({
      id: `${id}-shared`,
      skillId: id,
      targetKind: 'shared' as const,
      targetId: 'shared',
      targetClientId: 'shared',
      targetName: 'Shared Dir',
      iconId: 'shared',
      targetPath: `/mock/.agents/skills/${id}`,
      mode: 'link' as const,
      health: 'ok' as const,
      readsShared: true,
      gitExcluded: false,
      contentHash: 'h1',
      installedAt: 1700000000,
    });
  }
  if (opts.cursorInstalled) {
    installs.push({
      id: `${id}-cursor`,
      skillId: id,
      targetKind: 'client' as const,
      targetId: 'cursor',
      targetClientId: 'cursor',
      targetName: 'Cursor',
      iconId: 'cursor',
      targetPath: `/mock/.cursor/skills/${id}`,
      mode: 'link' as const,
      health: 'ok' as const,
      readsShared: false,
      gitExcluded: false,
      contentHash: 'h1',
      installedAt: 1700000000,
    });
  }
  return {
    id,
    dirName: id,
    displayName: id,
    description: `${id} description`,
    variantNote: null,
    sourceType: 'git',
    sourceRef: repoUrl,
    sourceSubpath: id,
    sourceCommit: 'abc123',
    hasUpstreamUpdate: Boolean(opts.hasUpdate),
    libraryDir: `/library/${id}`,
    contentHash: 'h1',
    tags: [],
    installs,
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    createdAt: 1700000000,
    updatedAt: 1700000100,
  };
}

describe('Library frameless repo grouping, group actions, and Local FolderStar glyph', () => {
  let teardown: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.installSkill.mockResolvedValue({
      ok: true,
      install: null,
      fallbackReason: null,
      conflict: null,
    });
    mocks.uninstallSkill.mockResolvedValue({ ok: true });
    mocks.batchInstallSkillsShared.mockResolvedValue({
      installedSkillIds: ['r1-b'],
      conflicts: [],
      fallbackReasons: [],
    });
    mocks.pullSkillUpdate.mockResolvedValue({
      skill: mkGitSkill('r1-b', 'https://github.com/acme/toolkit'),
      fallbackReason: null,
      warnings: [],
    });
    mocks.checkSkillUpdates.mockResolvedValue({ updates: [] });
    mocks.openWebUrl.mockResolvedValue(undefined);
    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      targets: TARGETS,
      tags: [],
      skills: [
        mkGitSkill('r1-a', 'https://github.com/acme/toolkit.git', {
          sharedInstalled: true,
          cursorInstalled: true,
        }),
        mkGitSkill('r1-b', 'git@github.com:acme/toolkit.git', { hasUpdate: true }),
        mkGitSkill('solo-1', 'https://github.com/solo/one-tool'),
      ],
      groupNotes: {},
    } satisfies SkillsListResponse);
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
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };
    return { dom, host, root };
  }

  it('renders frameless repo section + standalone section, collapses cleanly, triggers ArrowCircleUp update and tri-state actions, and toggles flat view', async () => {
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

    const repoSection = must(
      byAttr(host, 'data-repo-section', 'repo:acme/toolkit'),
      'repo section',
    );
    const standaloneSection = must(byAttr(host, 'data-repo-section', 'standalone'), 'standalone');
    expect(byAttr(repoSection, 'data-repo-section-label', 'repo:acme/toolkit')?.textContent).toBe(
      'acme/toolkit',
    );
    expect(byAttr(standaloneSection, 'data-standalone-section-header', 'true')).not.toBeNull();
    expect(
      byAttr(standaloneSection, 'data-standalone-section-header', 'true')?.className,
    ).toContain('rounded-[7px]');
    expect(byAttr(standaloneSection, 'data-repo-section-label', 'standalone')?.textContent).toBe(
      'Uncategorized',
    );
    expect(byAttr(standaloneSection, 'data-skill-card', 'solo-1')).not.toBeNull();

    // Group header shows Palette A cool-blue ArrowCircleUp update button and default-collapsed tri-state strip
    const header = must(
      byAttr(repoSection, 'data-repo-section-header', 'repo:acme/toolkit'),
      'header',
    );
    const updateBtn = must(
      byAttr(header, 'data-repo-group-update', 'repo:acme/toolkit'),
      'update btn',
    );
    expect(updateBtn.className).toContain('text-blue-600');
    expect(updateBtn.className).not.toContain('emerald');

    await act(async () => updateBtn.click());
    await flush();
    expect(mocks.pullSkillUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.pullSkillUpdate).toHaveBeenCalledWith('r1-b');

    const groupDrawerToggle = must(
      byAttr(header, 'data-strip-drawer-toggle', 'true'),
      'group drawer toggle',
    );
    expect(groupDrawerToggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => groupDrawerToggle.click());
    expect(groupDrawerToggle.getAttribute('aria-expanded')).toBe('true');

    // Partial FolderStar installs remaining skill r1-b into shared
    const groupSharedBtn = must(byAttr(header, 'data-strip-shared', 'true'), 'group shared btn');
    expect(groupSharedBtn.getAttribute('data-shared-state')).toBe('partial');
    await act(async () => groupSharedBtn.click());
    await flush();
    expect(mocks.batchInstallSkillsShared).toHaveBeenCalledWith({ skillIds: ['r1-b'] });

    // Partial Cursor client installs missing skill r1-b to Cursor
    const groupCursorBtn = must(byAttr(header, 'data-strip-client-id', 'cursor'), 'group cursor');
    expect(groupCursorBtn.getAttribute('data-client-status')).toBe('partial');
    await act(async () => groupCursorBtn.click());
    await flush();
    expect(mocks.installSkill).toHaveBeenCalledWith('r1-b', {
      targetKind: 'client',
      targetId: 'cursor',
    });

    // Collapse repo section hides its cards, re-clicking expands
    const collapseBtn = must(
      byAttr(header, 'data-repo-collapse-toggle', 'repo:acme/toolkit'),
      'collapse btn',
    );
    await act(async () => collapseBtn.click());
    expect(byAttr(repoSection, 'data-skill-card', 'r1-a')).toBeNull();
    await act(async () => collapseBtn.click());
    expect(byAttr(repoSection, 'data-skill-card', 'r1-a')).not.toBeNull();

    // Toggling Group by repo OFF flattens layout cleanly
    const groupToggle = must(byAttr(host, 'data-library-group-toggle', 'true'), 'group toggle');
    await act(async () => groupToggle.click());
    expect(byAttr(host, 'data-skills-grouped', 'true')).toBeNull();
    expect(byAttr(host, 'data-standalone-section-header', 'true')).toBeNull();
    expect(byAttr(host, 'data-skill-card', 'r1-a')).not.toBeNull();
    expect(byAttr(host, 'data-skill-card', 'solo-1')).not.toBeNull();
  });

  it('renders LocalClientGlyph Universal Dir as neutral dark-ink FolderStar chip without emerald', async () => {
    const { host, root } = setupDom();

    await act(async () => {
      root.render(
        <LocalClientGlyph
          client={{
            targetKind: 'shared',
            targetId: 'shared',
            iconId: 'shared',
            displayName: 'Shared Directory',
          }}
          size={18}
        />,
      );
    });

    const glyph = must(byAttr(host, 'data-shared-glyph', 'universal-dir'), 'universal-dir glyph');
    expect(glyph.className).toContain('text-foreground');
    expect(glyph.className).not.toContain('emerald');
    expect(glyph.className).not.toContain('border');
    expect(glyph.className).not.toContain('bg-card-subtle');
    expect(glyph.findAll((el) => el.tagName.toLowerCase() === 'path')).toHaveLength(4);
  });

  it('opens source repo without collapsing, checks idle group updates, and pulls single standalone Git skill updates cleanly', async () => {
    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      targets: TARGETS,
      tags: [],
      skills: [
        mkGitSkill('idle-a', 'https://github.com/acme/toolkit.git'),
        mkGitSkill('idle-b', 'git@github.com:acme/toolkit.git'),
        mkGitSkill('solo-upd', 'https://github.com/solo/one-tool', { hasUpdate: true }),
      ],
      groupNotes: {},
    } satisfies SkillsListResponse);
    mocks.checkSkillUpdates.mockResolvedValue({
      updates: [
        {
          skillId: 'idle-a',
          sourceCommit: 'c1',
          upstreamCommit: 'c1',
          hasUpstreamUpdate: false,
          hasLocalEdits: false,
          contentHash: 'h1',
        },
        {
          skillId: 'idle-b',
          sourceCommit: 'c1',
          upstreamCommit: 'c2',
          hasUpstreamUpdate: true,
          hasLocalEdits: false,
          contentHash: 'h1',
        },
        {
          skillId: 'solo-upd',
          sourceCommit: 'c1',
          upstreamCommit: 'c2',
          hasUpstreamUpdate: true,
          hasLocalEdits: false,
          contentHash: 'h1',
        },
      ],
    });
    mocks.pullSkillUpdate.mockResolvedValue({
      skill: mkGitSkill('solo-upd', 'https://github.com/solo/one-tool'),
      fallbackReason: null,
      warnings: [],
    });

    const onOpenSkill = vi.fn();
    const { dom, host, root } = setupDom();

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            <SkillsLibraryView onOpenSkill={onOpenSkill} />
            <ToastHost />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    const repoSection = must(
      byAttr(host, 'data-repo-section', 'repo:acme/toolkit'),
      'repo section',
    );
    const header = must(
      byAttr(repoSection, 'data-repo-section-header', 'repo:acme/toolkit'),
      'header',
    );
    const openRepoBtn = must(
      byAttr(header, 'data-repo-open-source', 'repo:acme/toolkit'),
      'open repo btn',
    );
    await act(async () => openRepoBtn.click());
    await flush();
    expect(mocks.openWebUrl).toHaveBeenCalledWith('https://github.com/acme/toolkit');
    expect(byAttr(repoSection, 'data-skill-card', 'idle-a')).not.toBeNull();

    expect(byAttr(header, 'data-repo-group-update', 'repo:acme/toolkit')).toBeNull();
    const checkBtn = must(
      byAttr(header, 'data-repo-group-check-updates', 'repo:acme/toolkit'),
      'check updates btn',
    );
    await act(async () => checkBtn.click());
    await flush();
    expect(mocks.checkSkillUpdates).toHaveBeenCalledTimes(1);
    expect(dom.doc.body.textContent).toContain('1 upstream update(s) found');

    const soloCard = must(byAttr(host, 'data-skill-card', 'solo-upd'), 'solo card');
    const singleUpdateBtn = must(
      byAttr(soloCard, 'data-skill-single-update', 'solo-upd'),
      'single update btn',
    );
    expect(singleUpdateBtn.className).toContain('text-blue-600');
    await act(async () => singleUpdateBtn.click());
    await flush();
    expect(mocks.pullSkillUpdate).toHaveBeenCalledWith('solo-upd');
    expect(onOpenSkill).not.toHaveBeenCalled();
  });

  it('groups prefix-family local skills alongside Git repos and enqueues multi-skill group updates into batch runner', async () => {
    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      targets: TARGETS,
      tags: [],
      skills: [
        mkGitSkill('repo-u1', 'https://github.com/acme/toolkit.git', { hasUpdate: true }),
        mkGitSkill('repo-u2', 'https://github.com/acme/toolkit/tree/main/u2', { hasUpdate: true }),
        {
          ...mkGitSkill('dingtalk-docs', ''),
          sourceType: 'manual',
          sourceRef: null,
        },
        {
          ...mkGitSkill('dingtalk-mail', ''),
          sourceType: 'manual',
          sourceRef: null,
        },
      ],
      groupNotes: {},
    } satisfies SkillsListResponse);
    let resolveFirstUpdate!: (v: Awaited<ReturnType<typeof mocks.pullSkillUpdate>>) => void;
    const firstUpdatePromise = new Promise<Awaited<ReturnType<typeof mocks.pullSkillUpdate>>>(
      (res) => {
        resolveFirstUpdate = res;
      },
    );
    mocks.pullSkillUpdate
      .mockImplementationOnce(() => firstUpdatePromise)
      .mockImplementation(async (id: string) => ({
        skill: mkGitSkill(id, 'https://github.com/acme/toolkit.git'),
        fallbackReason: null,
        warnings: [],
      }));

    const { dom, host, root } = setupDom();

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>
            <SkillBatchJobProvider>
              <SkillsLibraryView onOpenSkill={vi.fn()} />
              <ToastHost />
            </SkillBatchJobProvider>
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    // Unified icon-only grouping toggle carries accessible label and instant tooltip across Library & Local Skills
    const libGroupToggle = must(
      byAttr(host, 'data-library-group-toggle', 'true'),
      'library group toggle',
    );
    expect(libGroupToggle.getAttribute('aria-label')).toBe('Group by skill');
    expect(libGroupToggle.getAttribute('aria-pressed')).toBe('true');
    expect(libGroupToggle.textContent).toBe('');
    await act(async () => {
      libGroupToggle.dispatchEvent({
        type: 'pointerenter',
        pointerId: 1,
        pointerType: 'mouse',
        buttons: 0,
      } as never);
      await flush();
    });
    expect(dom.doc.body.textContent).toContain('Group by skill (On)');
    await act(async () => {
      libGroupToggle.click();
      libGroupToggle.dispatchEvent({
        type: 'pointerenter',
        pointerId: 1,
        pointerType: 'mouse',
        buttons: 0,
      } as never);
      await flush();
    });
    expect(libGroupToggle.getAttribute('aria-pressed')).toBe('false');
    expect(dom.doc.body.textContent).toContain('Group by skill (Off)');
    await act(async () => {
      libGroupToggle.click();
      await flush();
    });

    // Prefix family section omits Git-only controls while keeping strip and collapse toggle
    const prefixSection = must(
      byAttr(host, 'data-repo-section', 'prefix:dingtalk'),
      'prefix section',
    );
    const prefixHeader = must(
      byAttr(prefixSection, 'data-repo-section-header', 'prefix:dingtalk'),
      'prefix header',
    );
    expect(byAttr(prefixHeader, 'data-repo-section-label', 'prefix:dingtalk')?.textContent).toBe(
      'dingtalk',
    );
    expect(byAttr(prefixHeader, 'data-repo-open-source', 'prefix:dingtalk')).toBeNull();
    expect(byAttr(prefixHeader, 'data-repo-group-check-updates', 'prefix:dingtalk')).toBeNull();
    expect(byAttr(prefixHeader, 'data-repo-group-update', 'prefix:dingtalk')).toBeNull();

    // Multi-skill group Git pull runs via global async queue and renders inline section badge
    const repoHeader = must(
      byAttr(host, 'data-repo-section-header', 'repo:acme/toolkit'),
      'repo header',
    );
    const groupUpdateBtn = must(
      byAttr(repoHeader, 'data-repo-group-update', 'repo:acme/toolkit'),
      'group update btn',
    );
    await act(async () => {
      groupUpdateBtn.click();
      await flush();
    });
    expect(
      byAttr(repoHeader, 'data-repo-section-job-badge', 'repo:acme/toolkit')?.textContent,
    ).toBe('Updating 0/2');
    await act(async () => {
      resolveFirstUpdate({
        skill: mkGitSkill('repo-u1', 'https://github.com/acme/toolkit.git'),
        fallbackReason: null,
        warnings: [],
      });
      await flush();
    });
    expect(byAttr(repoHeader, 'data-repo-section-job-badge', 'repo:acme/toolkit')).toBeNull();
    expect(mocks.pullSkillUpdate).toHaveBeenCalledTimes(2);
    expect(mocks.pullSkillUpdate).toHaveBeenCalledWith('repo-u1');
    expect(mocks.pullSkillUpdate).toHaveBeenCalledWith('repo-u2');
  });
});
