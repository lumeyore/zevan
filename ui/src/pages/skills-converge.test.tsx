import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import { clearPageCache, readPageCache, writePageCache } from '@/lib/page-cache';
import * as skillsApi from '@/lib/skills-api';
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

function findByAttr(root: MiniElement, attr: string, value?: string): MiniElement | null {
  return root.findFirst((el) =>
    value === undefined ? el.hasAttribute(attr) : el.getAttribute(attr) === value,
  );
}

function setInputValue(el: MiniElement | null, value: string) {
  if (!el) throw new Error('Missing input element');
  el.value = value;
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const props = key
    ? (el as unknown as Record<string, { onChange?: (ev: { target: { value: string } }) => void }>)[
        key
      ]
    : null;
  props?.onChange?.({ target: { value } });
}

async function flush(ticks = 12) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeFixtureData() {
  const sharedClient: skillsApi.SkillClientDto = {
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
  const claudeClient: skillsApi.SkillClientDto = {
    ...sharedClient,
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
  const libSkill: skillsApi.SkillSummaryDto = {
    id: 'lib-1',
    dirName: 'code-review',
    displayName: 'Code Review',
    variantNote: null,
    description: 'Reviews diffs carefully',
    sourceType: 'manual',
    sourceRef: null,
    sourceSubpath: null,
    sourceCommit: null,
    hasUpstreamUpdate: false,
    contentHash: 'h-lib-1',
    libraryDir: '/mock/library/code-review',
    createdAt: 1700000000,
    updatedAt: 1700000000,
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
  };
  const grillEntry: skillsApi.ScannedInstalledEntryDto = {
    dirName: 'grill-me',
    displayName: 'Grill Me',
    description: 'Stress-test plans interactively',
    targetKind: 'client',
    targetId: 'claude-code',
    targetClientId: 'claude-code',
    targetName: 'Claude Code',
    iconId: 'claude-code',
    path: '/mock/.claude/skills/grill-me',
    isLink: false,
    contentHash: 'h-grill',
    fileCount: 2,
    totalBytes: 512,
    mtimeSecs: 1700000000,
    isManaged: false,
    installId: null,
    installMode: null,
    librarySkillId: null,
    librarySkillNote: null,
    status: 'unmanaged',
    hasLibraryConflict: false,
    gitExcluded: false,
    gitTracked: false,
    scopeConflict: null,
    shadowWarning: null,
    warnings: [],
  };
  return { sharedClient, claudeClient, libSkill, grillEntry };
}

describe('SkillsPage Wave 3 integration and cross-view convergence', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  function mountSkills(onChanged = vi.fn()) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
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
    cleanupDom = () => {
      act(() => root.unmount());
      dom.cleanup();
      vi.unstubAllGlobals();
    };
    const render = async () => {
      await act(async () => {
        root.render(
          createElement(
            I18nProvider,
            { initialLocale: 'en', initialPreference: 'en', persist: false },
            createElement(Provider, { delay: 0 }, createElement(SkillsPage, { onChanged })),
          ),
        );
      });
      await flush();
    };
    return { host, doc: dom.doc, onChanged, render };
  }

  function setupSkills() {
    const { sharedClient, claudeClient, libSkill, grillEntry } = makeFixtureData();
    const listSkillsSpy = vi.spyOn(skillsApi, 'listSkills').mockResolvedValue({
      storeDir: '/mock/library',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      skills: [libSkill],
      tags: [],
      targets: [sharedClient, claudeClient],
      groupNotes: {},
    });
    vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({
      targets: [sharedClient, claudeClient],
    });
    const clients: skillsApi.ClientInstalledViewDto[] = [
      {
        targetId: 'shared',
        targetKind: 'shared',
        displayName: 'Shared',
        iconId: 'shared',
        rootDir: '/mock/.agents/skills',
        entries: [],
      },
      {
        targetId: 'claude-code',
        targetKind: 'client',
        displayName: 'Claude Code',
        iconId: 'claude-code',
        rootDir: '/mock/.claude/skills',
        entries: [grillEntry],
      },
    ];
    const scan = vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({ clients });
    return { clients, scan, listSkillsSpy, grillEntry, sharedClient, claudeClient };
  }

  async function settleBadge() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
  }

  it('shows distinct local skills on Library before opening Local and reuses that scan', async () => {
    vi.useFakeTimers();
    const { clients, scan, grillEntry } = setupSkills();
    clients[0].entries = [
      { ...grillEntry, dirName: 'GRILL-ME' },
      { ...grillEntry, dirName: 'other' },
    ];
    const { host, render } = mountSkills();
    await render();
    expect(scan).not.toHaveBeenCalled();
    await settleBadge();
    const badge = () => findByAttr(host, 'data-skills-tab-count', 'local')?.textContent;
    expect(badge()).toBe('2');
    expect(findByAttr(host, 'data-skills-pane', 'local')).toBeNull();
    await act(async () => findByAttr(host, 'data-skills-tab', 'local')?.click());
    expect(badge()).toBe('2');
    expect(scan).toHaveBeenCalledTimes(1);
    await act(async () => findByAttr(host, 'data-skills-tab', 'library')?.click());
    scan.mockResolvedValue({ clients: [] });
    await act(async () => findByAttr(host, 'data-skills-refresh-btn', 'true')?.click());
    await settleBadge();
    expect(badge()).toBe('0');
  });

  it('shares a pending scan when switching tabs, and does not count failures as zero', async () => {
    vi.useFakeTimers();
    const { scan } = setupSkills();
    let fail!: (error: Error) => void;
    scan.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const { host, render } = mountSkills();
    await render();
    await settleBadge();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(findByAttr(host, 'data-skills-tab-count', 'library')?.textContent).toBe('1');
    await act(async () => findByAttr(host, 'data-skills-tab', 'local')?.click());
    expect(scan).toHaveBeenCalledTimes(1);
    await act(async () => fail(new Error('offline')));
    expect(findByAttr(host, 'data-skills-tab-count', 'local')).toBeNull();
    await act(async () => findByAttr(host, 'data-skills-refresh-btn', 'true')?.click());
    expect(findByAttr(host, 'data-skills-tab-count', 'local')?.textContent).toBe('1');
  });

  it('omits legacy scan button, switches empty Library search to Local All Clients, and switches via empty CTA', async () => {
    const { listSkillsSpy, sharedClient, claudeClient } = setupSkills();
    const { host, doc, render } = mountSkills();
    await render();

    expect(findByAttr(host, 'data-skills-scan-btn', 'true')).toBeNull();
    expect(findByAttr(host, 'data-skills-refresh-btn', 'true')).not.toBeNull();

    // Scope Local Skills to Claude Code first so search-in-local proves it resets target to __all__
    await act(async () => findByAttr(host, 'data-skills-tab', 'local')?.click());
    await flush();
    await act(async () => {
      findByAttr(host, 'data-local-client-dropdown-trigger', 'true')?.click();
    });
    await flush();
    await act(async () => {
      findByAttr(doc.body, 'data-local-client-item', 'claude-code')?.click();
    });
    await flush();
    expect(
      findByAttr(host, 'data-local-client-dropdown-trigger', 'true')?.getAttribute(
        'data-local-active-target',
      ),
    ).toBe('claude-code');

    await act(async () => findByAttr(host, 'data-skills-tab', 'library')?.click());
    await flush();
    await act(async () => {
      setInputValue(findByAttr(host, 'data-library-search', 'true'), 'grill');
    });
    await flush();

    await act(async () => findByAttr(host, 'data-library-search-in-local', 'true')?.click());
    await flush();

    expect(findByAttr(host, 'data-skills-tab', 'local')?.getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(
      findByAttr(host, 'data-local-client-dropdown-trigger', 'true')?.getAttribute(
        'data-local-active-target',
      ),
    ).toBe('__all__');
    expect(findByAttr(host, 'data-local-search-input', 'true')?.value).toBe('grill');
    expect(findByAttr(host, 'data-local-skill-card', 'grill-me')).not.toBeNull();

    // Empty Library secondary CTA switches directly to Local Skills
    listSkillsSpy.mockResolvedValue({
      storeDir: '/mock/library',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      skills: [],
      tags: [],
      targets: [sharedClient, claudeClient],
      groupNotes: {},
    });
    await act(async () => findByAttr(host, 'data-skills-tab', 'library')?.click());
    await flush();
    await act(async () => findByAttr(host, 'data-skills-refresh-btn', 'true')?.click());
    await flush();

    const emptyLocalBtn = findByAttr(host, 'data-library-empty-local', 'true');
    expect(emptyLocalBtn).not.toBeNull();
    await act(async () => emptyLocalBtn?.click());
    await flush();
    expect(findByAttr(host, 'data-skills-tab', 'local')?.getAttribute('aria-selected')).toBe(
      'true',
    );
  });

  it('wires LocalSkillsView onMigrateToShared end-to-end to migrateSkillToShared and invalidates caches', async () => {
    const { sharedClient, claudeClient, libSkill, grillEntry } = makeFixtureData();
    const listSkillsSpy = vi.spyOn(skillsApi, 'listSkills').mockResolvedValue({
      storeDir: '/mock/library',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      skills: [libSkill],
      tags: [],
      targets: [sharedClient, claudeClient],
      groupNotes: {},
    });
    vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({
      targets: [sharedClient, claudeClient],
    });
    const installedSpy = vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({
      clients: [
        {
          targetId: 'shared',
          targetKind: 'shared',
          displayName: 'Shared',
          iconId: 'shared',
          rootDir: '/mock/.agents/skills',
          entries: [],
        },
        {
          targetId: 'claude-code',
          targetKind: 'client',
          displayName: 'Claude Code',
          iconId: 'claude-code',
          rootDir: '/mock/.claude/skills',
          entries: [grillEntry],
        },
      ],
    });
    const migrateSpy = vi.spyOn(skillsApi, 'migrateSkillToShared').mockResolvedValue({
      outcome: 'migrated',
      sharedPath: '/mock/.agents/skills/grill-me',
      removedSource: false,
      conflictSameContent: null,
      shadowingClients: [],
    });

    const { host, doc, onChanged, render } = mountSkills();
    await render();
    await act(async () => findByAttr(host, 'data-skills-tab', 'local')?.click());
    await flush();

    const row = findByAttr(host, 'data-local-skill-card', 'grill-me');
    const moreBtn = row ? findByAttr(row, 'data-skill-row-actions-trigger', 'true') : null;
    expect(moreBtn).not.toBeNull();
    await act(async () => moreBtn?.click());
    await flush();

    const migrateItem = findByAttr(doc.body, 'data-skill-action-item', 'migrate-to-shared');
    expect(migrateItem).not.toBeNull();
    await act(async () => migrateItem?.click());
    await flush();

    writePageCache('skills:local:clients', { clients: [], fetchedAt: 1 });
    const confirmBtn = findByAttr(doc.body, 'data-migrate-keep-source', 'true');
    expect(confirmBtn).not.toBeNull();
    await act(async () => confirmBtn?.click());
    await flush();

    expect(migrateSpy).toHaveBeenCalledWith({
      sourceTargetId: 'claude-code',
      dirPath: '/mock/.claude/skills/grill-me',
      skillId: null,
      removeSource: false,
      forceOverwrite: false,
    });
    expect(readPageCache<{ fetchedAt: number }>('skills:local:clients')?.fetchedAt).toBeGreaterThan(
      1,
    );
    expect(installedSpy).toHaveBeenCalledTimes(2);
    expect(listSkillsSpy).toHaveBeenCalledTimes(2);
    expect(onChanged).toHaveBeenCalled();
  });
});
