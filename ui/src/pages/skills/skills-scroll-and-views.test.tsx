import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import * as skillsApi from '@/lib/skills-api';
import { enBundle } from '@/locales/en';
import zhCnBundle from '@/locales/zh-CN';
import { SkillsPage } from '@/pages/skills-page';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children, ...rest }: Record<string, unknown>) =>
      createElement('div', rest, children as ReactNode),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children, ...rest }: Record<string, unknown>) =>
      createElement('div', rest, children as ReactNode),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
const I18nProvider = LocaleProvider as ComponentType<Partial<LocaleProviderProps>>;

function byAttr(root: MiniElement | null, attr: string, value?: string): MiniElement | null {
  return (
    root?.findFirst((el) =>
      value === undefined ? el.hasAttribute(attr) : el.getAttribute(attr) === value,
    ) ?? null
  );
}

function allByAttr(root: MiniElement | null, attr: string, value?: string): MiniElement[] {
  return (
    root?.findAll((el) =>
      value === undefined ? el.hasAttribute(attr) : el.getAttribute(attr) === value,
    ) ?? []
  );
}

function must<T>(val: T | null | undefined, label: string): T {
  if (val === null || val === undefined) throw new Error(`Missing ${label}`);
  return val;
}

async function flush(ticks = 12) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => Promise.resolve());
  }
}

function setupFixtures() {
  const sharedTarget: skillsApi.SkillClientDto = {
    id: 'shared',
    targetKind: 'shared',
    displayName: 'Shared',
    iconId: 'shared',
    isCustom: false,
    readsShared: true,
    readsGlobalUniversal: true,
    detected: true,
    globalDir: '/mock/.agents/skills',
    defaultGlobalDir: '/mock/.agents/skills',
    projectRelDir: '.agents/skills',
    hasPathOverride: false,
  };
  const claudeTarget: skillsApi.SkillClientDto = {
    ...sharedTarget,
    id: 'claude-code',
    targetKind: 'client',
    displayName: 'Claude Code',
    iconId: 'claude-code',
    readsShared: false,
    readsGlobalUniversal: false,
    globalDir: '/mock/.claude/skills',
    defaultGlobalDir: '/mock/.claude/skills',
    projectRelDir: '.claude/skills',
  };

  const gitSkill: skillsApi.SkillSummaryDto = {
    id: 'lib-git-1',
    dirName: 'magpie-review',
    displayName: 'Magpie Review',
    variantNote: null,
    description: 'GitHub-sourced code reviewer.',
    sourceType: 'git',
    sourceRef: 'https://github.com/yetone/magpie',
    sourceSubpath: null,
    sourceCommit: 'abc123',
    hasUpstreamUpdate: false,
    contentHash: 'h-git-1',
    libraryDir: '/mock/library/magpie-review',
    createdAt: 1700000000,
    updatedAt: 1700000000,
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
  };

  const localSkill: skillsApi.SkillSummaryDto = {
    ...gitSkill,
    id: 'lib-local-1',
    dirName: 'local-helper',
    displayName: 'Local Helper',
    description: 'Local helper skill.',
    sourceType: 'local',
    sourceRef: '/tmp/local-helper',
    sourceCommit: null,
    libraryDir: '/mock/library/local-helper',
    contentHash: 'h-local-1',
  };

  const localManagedEntry: skillsApi.ScannedInstalledEntryDto = {
    dirName: 'magpie-review',
    displayName: 'Magpie Review',
    description: 'GitHub-sourced code reviewer.',
    targetKind: 'shared',
    targetId: 'shared',
    targetClientId: 'shared',
    targetName: 'Shared',
    iconId: 'shared',
    path: '/mock/.agents/skills/magpie-review',
    canonicalPath: '/mock/.agents/skills/magpie-review',
    isLink: true,
    contentHash: 'h-git-1',
    fileCount: 1,
    totalBytes: 120,
    mtimeSecs: 1700000000,
    isManaged: true,
    installId: 'inst-1',
    installMode: 'link',
    librarySkillId: 'lib-git-1',
    librarySkillNote: null,
    status: 'ok',
    hasLibraryConflict: false,
    gitExcluded: false,
    warnings: [],
  };

  const localUnmanagedEntry: skillsApi.ScannedInstalledEntryDto = {
    ...localManagedEntry,
    dirName: 'scratch-local',
    displayName: 'Scratch Local',
    description: 'Unmanaged local skill.',
    targetKind: 'client',
    targetId: 'claude-code',
    targetClientId: 'claude-code',
    targetName: 'Claude Code',
    iconId: 'claude-code',
    path: '/mock/.claude/skills/scratch-local',
    canonicalPath: '/mock/.claude/skills/scratch-local',
    isLink: false,
    isManaged: false,
    installId: null,
    installMode: null,
    librarySkillId: null,
    status: 'unmanaged',
    contentHash: 'h-scratch',
  };

  vi.spyOn(skillsApi, 'listSkills').mockResolvedValue({
    storeDir: '/mock/library',
    defaultInstallMode: 'link',
    gitExclude: true,
    sharedDir: '/mock/.agents/skills',
    skills: [gitSkill, localSkill],
    tags: [],
    targets: [sharedTarget, claudeTarget],
    groupNotes: {},
  });
  vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({
    targets: [sharedTarget, claudeTarget],
  });
  vi.spyOn(skillsApi, 'listSkillTags').mockResolvedValue({ tags: [] });
  vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({
    clients: [
      {
        targetId: 'shared',
        targetKind: 'shared',
        displayName: 'Shared',
        iconId: 'shared',
        rootDir: '/mock/.agents/skills',
        entries: [localManagedEntry],
      },
      {
        targetId: 'claude-code',
        targetKind: 'client',
        displayName: 'Claude Code',
        iconId: 'claude-code',
        rootDir: '/mock/.claude/skills',
        entries: [localUnmanagedEntry],
      },
    ],
  });
  vi.spyOn(skillsApi, 'fetchSkillDetail').mockResolvedValue({
    skill: gitSkill,
    files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 42, contentHash: 'h-git-1' }],
    versions: [],
  });
  vi.spyOn(skillsApi, 'readSkillFile').mockResolvedValue({
    relPath: 'SKILL.md',
    isBinary: false,
    isTooLarge: false,
    sizeBytes: 42,
    contentHash: 'h-git-1',
    text: '# Magpie Review',
  });
  vi.spyOn(skillsApi, 'listUnmanagedSkillFiles').mockResolvedValue({
    dir: '/mock/.claude/skills/scratch-local',
    files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 30, contentHash: 'h-scratch' }],
  });
  vi.spyOn(skillsApi, 'readUnmanagedSkillFile').mockResolvedValue({
    relPath: 'SKILL.md',
    isBinary: false,
    isTooLarge: false,
    sizeBytes: 30,
    contentHash: 'h-scratch',
    text: '# Scratch Local',
  });
}

describe('Skills fast-lane UX polish: scroll restoration, detail back alignment, card/list default & SkillIcon', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  function mountSkills(wrapInMainScroll = false) {
    const dom = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    const keydownHandlers: Array<(e: KeyboardEvent) => void> = [];
    const win = dom.win as unknown as Window;
    const origAdd = win.addEventListener.bind(win);
    win.addEventListener = ((type: string, handler: EventListenerOrEventListenerObject) => {
      if (type === 'keydown' && typeof handler === 'function') {
        keydownHandlers.push(handler as (e: KeyboardEvent) => void);
      }
      return origAdd(type, handler);
    }) as typeof win.addEventListener;

    vi.stubGlobal('sessionStorage', { getItem: () => 'zv_adm_test' });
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
      vi.unstubAllGlobals();
    };

    const render = async () => {
      await act(async () => {
        const page = createElement(SkillsPage, {});
        root.render(
          createElement(
            I18nProvider,
            { initialLocale: 'en', initialPreference: 'en', persist: false },
            createElement(
              Provider,
              { delay: 0 },
              wrapInMainScroll
                ? createElement(
                    'main',
                    { 'data-testid': 'scroll-main', className: 'overflow-y-auto' },
                    page,
                  )
                : page,
            ),
          ),
        );
      });
      await flush();
    };

    const pressEscape = async () => {
      await act(async () => {
        for (const h of [...keydownHandlers]) {
          h({ key: 'Escape', defaultPrevented: false, preventDefault: () => {} } as KeyboardEvent);
        }
      });
      await flush();
    };

    const flushRaf = async () => {
      await act(async () => {
        dom.flushRaf(16);
      });
      await flush(4);
    };

    return { host, render, pressEscape, flushRaf };
  }

  it('preserves and restores scrollTop for Library and Local Skills across detail navigation and tab switches', async () => {
    setupFixtures();
    const { host, render, pressEscape, flushRaf } = mountSkills(true);
    await render();

    const mainEl = must(
      byAttr(host, 'data-testid', 'scroll-main'),
      'main scroll parent',
    ) as MiniElement & {
      scrollTop: number;
    };
    mainEl.scrollTop = 0;

    // 1. Scroll Library container + <main> ancestor, open detail, return via Back -> both restore
    const libScroll = must(
      byAttr(host, 'data-library-scroll', 'true'),
      'library scroll',
    ) as MiniElement & {
      scrollTop: number;
    };
    libScroll.scrollTop = 340;
    mainEl.scrollTop = 90;
    await act(async () => {
      libScroll.dispatchEvent({ type: 'scroll' });
    });

    await act(async () => {
      must(byAttr(host, 'data-skill-card', 'lib-git-1'), 'library git card').click();
    });
    await flush();
    mainEl.scrollTop = 0;

    await act(async () => {
      must(byAttr(host, 'data-detail-back', 'true'), 'library detail back').click();
    });
    await flush();
    await flushRaf();

    const restoredLibScroll = must(
      byAttr(host, 'data-library-scroll', 'true'),
      'restored library scroll',
    ) as MiniElement & { scrollTop: number };
    expect(restoredLibScroll.scrollTop).toBe(340);
    expect(mainEl.scrollTop).toBe(90);

    // 2. Switch to Local Skills, scroll down, open external detail, return via Esc -> restores scrollTop
    await act(async () => {
      must(byAttr(host, 'data-skills-tab', 'local'), 'local tab').click();
    });
    await flush();

    const localScroll = must(
      byAttr(host, 'data-local-scroll', 'true'),
      'local scroll',
    ) as MiniElement & {
      scrollTop: number;
    };
    localScroll.scrollTop = 510;
    mainEl.scrollTop = 45;
    await act(async () => {
      localScroll.dispatchEvent({ type: 'scroll' });
    });

    await act(async () => {
      must(byAttr(host, 'data-local-skill-card', 'scratch-local'), 'local external card').click();
    });
    await flush();
    mainEl.scrollTop = 0;

    await pressEscape();
    await flushRaf();

    const restoredLocalScroll = must(
      byAttr(host, 'data-local-scroll', 'true'),
      'restored local scroll',
    ) as MiniElement & { scrollTop: number };
    expect(restoredLocalScroll.scrollTop).toBe(510);
    expect(mainEl.scrollTop).toBe(45);

    // 3. Simulate display:none wiping DOM scrollTop when switching Library <-> Local tabs
    await act(async () => {
      must(byAttr(host, 'data-skills-tab', 'library'), 'library tab').click();
    });
    await flush();
    await flushRaf();
    restoredLocalScroll.scrollTop = 0;
    expect(
      (
        must(
          byAttr(host, 'data-library-scroll', 'true'),
          'lib scroll after tab switch',
        ) as MiniElement & {
          scrollTop: number;
        }
      ).scrollTop,
    ).toBe(340);

    await act(async () => {
      must(byAttr(host, 'data-skills-tab', 'local'), 'local tab back').click();
    });
    await flush();
    await flushRaf();
    expect(restoredLocalScroll.scrollTop).toBe(510);
    expect(mainEl.scrollTop).toBe(45);

    // 4. Subsequent user wheel/scroll cancels rAF override and updates saved offset cleanly
    restoredLocalScroll.scrollTop = 120;
    await act(async () => {
      restoredLocalScroll.dispatchEvent({ type: 'wheel' });
      restoredLocalScroll.dispatchEvent({ type: 'scroll' });
    });
    await act(async () => {
      must(byAttr(host, 'data-skills-tab', 'library'), 'library tab 2').click();
    });
    await flush();
    await act(async () => {
      must(byAttr(host, 'data-skills-tab', 'local'), 'local tab 2').click();
    });
    await flush();
    await flushRaf();
    expect(restoredLocalScroll.scrollTop).toBe(120);
  });

  it('defaults Library and Local to Card view with Card-left / List-right toggles, preserves viewMode, aligns detail back button, and renders SkillIcons', async () => {
    setupFixtures();
    const { host, render } = mountSkills(false);
    await render();

    // Frameless 36px underline tab bar, borderless canvas filter strip, and p-0 scrollport
    const skillsTabBar = must(byAttr(host, 'data-skills-tab-bar', 'true'), 'skills tab bar');
    const skillsTabList = must(byAttr(skillsTabBar, 'role', 'tablist'), 'skills tablist');
    const libTab = must(byAttr(skillsTabList, 'data-skills-tab', 'library'), 'library tab');
    expect(skillsTabBar.className).toContain('h-[44px]');
    expect(skillsTabList.className).not.toContain('bg-card-subtle');
    expect(skillsTabList.className).not.toContain('rounded-');
    expect(libTab.getAttribute('aria-selected')).toBe('true');
    expect(byAttr(libTab, 'data-tab-indicator', 'active')).not.toBeNull();
    expect(byAttr(libTab, 'data-skills-tab-count', 'library')?.textContent).toBe('2');
    const libScroll = must(byAttr(host, 'data-library-scroll', 'true'), 'lib scroll');
    const libFilterStrip = must(byAttr(host, 'data-library-filter-strip', 'true'), 'lib filter');
    const libSearchCls = byAttr(libFilterStrip, 'data-library-search', 'true')?.className ?? '';
    expect(libScroll.contains(libFilterStrip)).toBe(true);
    expect(libFilterStrip.className).toContain('bg-[var(--zv-canvas)]');
    expect(libFilterStrip.className).not.toContain('border-b');
    expect(libSearchCls).toContain('zv-control-field');
    expect(libSearchCls).not.toContain('bg-white');
    expect(libScroll.className).toContain('p-0');

    // Library defaults to Card view with Card-left / List-right order and renders Magpie SkillIcons
    expect(byAttr(host, 'data-skills-grid', 'true')).not.toBeNull();
    expect(
      allByAttr(host, 'data-view-mode').map((el) => el.getAttribute('data-view-mode')),
    ).toEqual(['grid', 'list']);
    const gitCard = must(byAttr(host, 'data-skill-card', 'lib-git-1'), 'git card');
    expect(byAttr(gitCard, 'data-skill-icon')?.getAttribute('data-skill-icon-owner')).toBe(
      'yetone',
    );
    const localCard = must(byAttr(host, 'data-skill-card', 'lib-local-1'), 'local card');
    expect(byAttr(localCard, 'data-skill-status-dot', 'true')).toBeNull();
    expect(['semantic', 'fallback']).toContain(
      byAttr(localCard, 'data-skill-icon')?.getAttribute('data-skill-icon'),
    );

    // Open Library Detail -> verify outline Project-style back button + GitHub SkillIcon in header
    await act(async () => gitCard.click());
    await flush();
    const libBackBtn = must(byAttr(host, 'data-detail-back', 'true'), 'library back btn');
    expect(libBackBtn.className).toContain('border');
    expect(libBackBtn.className).toContain('h-7');
    expect(libBackBtn.className).toContain('rounded-[7px]');
    expect(
      byAttr(host, 'data-skill-detail-view', 'library')
        ?.findFirst((el) => el.getAttribute('data-skill-icon') === 'github')
        ?.getAttribute('data-skill-icon-owner'),
    ).toBe('yetone');
    await act(async () => libBackBtn.click());
    await flush();

    // Switch to Local Skills -> verify Card view default, Card-left/List-right toggle, and SkillIcons
    await act(async () => must(byAttr(host, 'data-skills-tab', 'local'), 'local tab').click());
    await flush();
    const localPane = must(byAttr(host, 'data-skills-pane', 'local'), 'local pane');
    const localFilter = must(byAttr(localPane, 'data-local-filter-strip', 'true'), 'local filter');
    const localScroll = must(byAttr(localPane, 'data-local-scroll', 'true'), 'local scroll');
    const locHdr = must(byAttr(localPane, 'data-local-directory-header', 'true'), 'local header');
    const locSearchCls = byAttr(localFilter, 'data-local-search-input', 'true')?.className ?? '';
    expect(localScroll.contains(locHdr)).toBe(true);
    expect(locHdr.className).toContain('bg-[var(--zv-canvas)]');
    expect(localFilter.className).not.toContain('border-b');
    expect(locSearchCls).toContain('zv-control-field');
    expect(locSearchCls).not.toContain('bg-white');
    expect(localScroll.className).toContain('p-0');
    const localToggle = must(
      byAttr(localPane, 'data-skills-view-toggle', 'true'),
      'local view toggle',
    );
    expect(
      allByAttr(localToggle, 'data-view-mode').map((el) => el.getAttribute('data-view-mode')),
    ).toEqual(['grid', 'list']);
    expect(byAttr(host, 'data-local-skills-grid', 'true')?.className).toContain(
      '@[560px]:grid-cols-2',
    );
    expect(byAttr(host, 'data-local-skills-grid', 'true')?.className).toContain(
      '@[840px]:grid-cols-3',
    );

    const localGitCard = must(
      byAttr(host, 'data-local-skill-card', 'magpie-review'),
      'local git card',
    );
    expect(byAttr(localGitCard, 'data-skill-icon')?.getAttribute('data-skill-icon-owner')).toBe(
      'yetone',
    );
    const localRawCard = must(
      byAttr(host, 'data-local-skill-card', 'scratch-local'),
      'local raw card',
    );
    expect(byAttr(localRawCard, 'data-skill-status-dot', 'true')).not.toBeNull();
    expect(['semantic', 'fallback']).toContain(
      byAttr(localRawCard, 'data-skill-icon')?.getAttribute('data-skill-icon'),
    );

    // Switch Local Skills to List view -> verify list mode persists across external detail & Library tab switch
    await act(async () =>
      must(byAttr(localToggle, 'data-view-mode', 'list'), 'list toggle').click(),
    );
    await flush();
    expect(byAttr(host, 'data-local-skills-list', 'true')).not.toBeNull();
    const localRawRow = must(
      byAttr(host, 'data-local-skill-row', 'scratch-local'),
      'local raw row',
    );
    expect(byAttr(localRawRow, 'data-skill-status-dot', 'true')).not.toBeNull();
    expect(['semantic', 'fallback']).toContain(
      byAttr(localRawRow, 'data-skill-icon')?.getAttribute('data-skill-icon'),
    );

    await act(async () => localRawRow.click());
    await flush();
    const extBackBtn = must(byAttr(host, 'data-detail-back', 'true'), 'external back btn');
    expect(extBackBtn.className).toContain('border');
    expect(extBackBtn.className).toContain('h-7');
    expect(extBackBtn.className).toContain('rounded-[7px]');
    expect(byAttr(host, 'data-skill-detail-view', 'external')).not.toBeNull();
    expect(
      byAttr(host, 'data-skill-detail-view', 'external')?.findFirst(
        (el) => el.getAttribute('data-skill-icon') === 'fallback',
      ),
    ).not.toBeNull();

    await act(async () => extBackBtn.click());
    await flush();
    expect(byAttr(host, 'data-local-skills-list', 'true')).not.toBeNull();

    await act(async () => must(byAttr(host, 'data-skills-tab', 'library'), 'library tab').click());
    await flush();
    await act(async () =>
      must(byAttr(host, 'data-skills-tab', 'local'), 'local tab again').click(),
    );
    await flush();
    expect(byAttr(host, 'data-local-skills-list', 'true')).not.toBeNull();

    // Verify copy-only and symlink-replace adopt valueExplain copy in en & zh-CN
    expect(zhCnBundle.messages['skills.adopt.valueExplain']).toBe(
      '导入后可管理历史版本并安装到其他客户端。',
    );
    expect(zhCnBundle.messages['skills.adopt.valueExplainLink']).toBe(
      '导入后可管理历史版本并安装到其他客户端。',
    );
    expect(enBundle.messages['skills.adopt.valueExplain']).toBe(
      'Manage version history and install to other clients after import.',
    );
    expect(enBundle.messages['skills.adopt.valueExplainLink']).toBe(
      'Manage version history and install to other clients after import.',
    );
  });
});
