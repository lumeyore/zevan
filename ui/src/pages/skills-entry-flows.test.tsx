import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import * as api from '@/lib/api';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import * as skillsApi from '@/lib/skills-api';
import * as v030Api from '@/lib/skills-v030-api';
import { SkillsPage } from '@/pages/skills-page';
import { makeProjectSummary } from '@/test-utils/fixtures';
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
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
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

async function clickAndFlush(root: MiniElement, attr: string, value: string) {
  const target = findByAttr(root, attr, value);
  if (!target) throw new Error(`Missing click target: ${attr}=${value}`);
  await act(async () => target.click());
  await flush();
}

async function selectLocalClient(host: MiniElement, doc: { body: MiniElement }, targetId: string) {
  await clickAndFlush(host, 'data-local-client-dropdown-trigger', 'true');
  if (!findByAttr(doc.body, 'data-local-client-item', targetId)) {
    await clickAndFlush(doc.body, 'data-local-toggle-empty-clients', 'true');
  }
  await clickAndFlush(doc.body, 'data-local-client-item', targetId);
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
    await act(async () => Promise.resolve());
  }
}

function setupSkillsFixtures() {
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
    id: 'claude-code',
    targetKind: 'client',
    displayName: 'Claude Code',
    iconId: 'claude-code',
    isCustom: false,
    readsShared: false,
    readsGlobalUniversal: false,
    detected: true,
    globalDir: '/mock/.claude/skills',
    defaultGlobalDir: '/mock/.claude/skills',
    projectRelDir: '.claude/skills',
    hasPathOverride: false,
  };
  const codexClient: skillsApi.SkillClientDto = {
    ...claudeClient,
    id: 'codex',
    displayName: 'Codex',
    iconId: 'codex',
    globalDir: '/mock/.codex/skills',
    defaultGlobalDir: '/mock/.codex/skills',
    projectRelDir: '.codex/skills',
  };

  const qaTag: skillsApi.SkillTagWithCountDto = {
    id: 'tag-qa',
    name: 'QA',
    skillCount: 1,
    createdAt: 1700000000,
  };
  const opsTag: skillsApi.SkillTagWithCountDto = {
    id: 'tag-ops',
    name: 'Ops',
    skillCount: 1,
    createdAt: 1700000000,
  };

  const reviewSkill: skillsApi.SkillSummaryDto = {
    id: 'lib-managed-1',
    dirName: 'code-review',
    displayName: 'Code Review',
    variantNote: null,
    description: 'Reviews code diffs thoroughly',
    sourceType: 'manual',
    sourceRef: null,
    sourceSubpath: null,
    sourceCommit: null,
    hasUpstreamUpdate: false,
    contentHash: 'hash-review',
    libraryDir: '/mock/library/code-review',
    createdAt: 1700000000,
    updatedAt: 1700000000,
    tags: [{ id: 'tag-qa', name: 'QA', createdAt: 1700000000 }],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
  };
  const deploySkill: skillsApi.SkillSummaryDto = {
    ...reviewSkill,
    id: 'lib-managed-2',
    dirName: 'deploy-helper',
    displayName: 'Deploy Helper',
    description: 'Assists with release deployments',
    libraryDir: '/mock/library/deploy-helper',
    tags: [{ id: 'tag-ops', name: 'Ops', createdAt: 1700000000 }],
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
    contentHash: 'hash-grill',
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
  const claudeManagedEntry: skillsApi.ScannedInstalledEntryDto = {
    ...grillEntry,
    dirName: 'code-review',
    displayName: 'Code Review',
    description: 'Reviews code diffs thoroughly',
    path: '/mock/.claude/skills/code-review',
    isLink: true,
    isManaged: true,
    installId: 'inst-review-claude',
    installMode: 'link',
    librarySkillId: 'lib-managed-1',
    status: 'ok',
  };

  vi.spyOn(skillsApi, 'listSkills').mockResolvedValue({
    storeDir: '/mock/library',
    defaultInstallMode: 'link',
    gitExclude: true,
    sharedDir: '/mock/.agents/skills',
    skills: [reviewSkill, deploySkill],
    tags: [qaTag, opsTag],
    targets: [sharedClient, claudeClient, codexClient],
    groupNotes: {},
  });
  vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({
    targets: [sharedClient, claudeClient, codexClient],
  });
  vi.spyOn(skillsApi, 'listSkillTags').mockResolvedValue({ tags: [qaTag, opsTag] });
  const installedClientsSpy = vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({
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
        entries: [claudeManagedEntry, grillEntry],
      },
      {
        targetId: 'codex',
        targetKind: 'client',
        displayName: 'Codex',
        iconId: 'codex',
        rootDir: '/mock/.codex/skills',
        entries: [],
      },
    ],
  });
  vi.spyOn(api, 'listProjects').mockResolvedValue({
    items: [makeProjectSummary({ id: 'proj-1', name: 'Demo Repo' })],
  });
  vi.spyOn(skillsApi, 'fetchSkillDetail').mockResolvedValue({
    skill: reviewSkill,
    files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 42, contentHash: 'h1' }],
    versions: [],
  });
  vi.spyOn(skillsApi, 'readSkillFile').mockResolvedValue({
    relPath: 'SKILL.md',
    isBinary: false,
    isTooLarge: false,
    sizeBytes: 42,
    contentHash: 'h1',
    text: '---\nname: code-review\ndescription: Reviews code diffs thoroughly\n---\n\n# Code Review\nInspect carefully.',
  });
  vi.spyOn(skillsApi, 'listUnmanagedSkillFiles').mockResolvedValue({
    dir: '/mock/.claude/skills/grill-me',
    files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 48, contentHash: 'hg1' }],
  });
  vi.spyOn(skillsApi, 'readUnmanagedSkillFile').mockResolvedValue({
    relPath: 'SKILL.md',
    isBinary: false,
    isTooLarge: false,
    sizeBytes: 48,
    contentHash: 'hg1',
    text: '# Grill Me\nAsk clarifying questions.',
  });
  return { installedClientsSpy };
}

describe('SkillsPage real end-to-end dual-tab entry and state preservation', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  function mountSkillsPage(pageProps: Record<string, unknown> = {}) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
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
            createElement(Provider, { delay: 0 }, createElement(SkillsPage, pageProps)),
          ),
        );
      });
      await flush();
    };
    const pressEscape = async () => {
      await act(async () => {
        for (const h of [...keydownHandlers]) {
          h({
            key: 'Escape',
            defaultPrevented: false,
            preventDefault: () => {},
          } as unknown as KeyboardEvent);
        }
      });
      await flush();
    };
    return { host, doc: dom.doc, render, pressEscape };
  }

  it('navigates Library Files-first detail and Local Skills unmanaged install cleanly', async () => {
    setupSkillsFixtures();
    const adoptAndInstallSpy = vi.spyOn(v030Api, 'adoptAndInstallTargets').mockResolvedValue({
      skillId: 'lib-grill-1',
      createdLibraryCopy: true,
      succeededCount: 1,
      conflictCount: 0,
      failedCount: 0,
      results: [
        {
          targetKind: 'client',
          targetId: 'codex',
          targetClientId: '',
          targetName: 'Codex',
          status: 'installed',
        },
      ],
    });

    const { host, doc, render } = mountSkillsPage();
    await render();

    // Library renders managed rows without write calls; clicking opens Files-first detail with SKILL.md preview and expanded frontmatter
    expect(adoptAndInstallSpy).not.toHaveBeenCalled();
    expect(findByAttr(host, 'data-skill-card', 'lib-managed-1')).not.toBeNull();
    await clickAndFlush(host, 'data-skill-card', 'lib-managed-1');
    expect(findByAttr(host, 'data-detail-overview-tab', 'true')).toBeNull();
    expect(findByAttr(host, 'data-detail-tab', 'files')?.getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(findByAttr(host, 'data-skill-file-workbench', 'true')).not.toBeNull();
    expect(findByAttr(host, 'data-frontmatter-collapse-toggle', 'true')).not.toBeNull();
    expect(findByAttr(host, 'data-frontmatter-collapse-body', 'true')?.textContent).toContain(
      'code-review',
    );
    await clickAndFlush(host, 'data-frontmatter-collapse-toggle', 'true');
    expect(findByAttr(host, 'data-frontmatter-collapse-body', 'true')).toBeNull();
    expect(findByAttr(host, 'data-detail-add-location', 'true')).not.toBeNull();
    expect(findByAttr(host, 'data-detail-install-project', 'true')).toBeNull();
    expect(findByAttr(host, 'data-detail-back', 'true')?.textContent).toContain('Back');

    await clickAndFlush(host, 'data-detail-back', 'true');

    // Switch to Local Skills -> select Claude Code -> open unmanaged skill -> install to Codex
    await clickAndFlush(host, 'data-skills-tab', 'local');
    await selectLocalClient(host, doc, 'claude-code');

    await clickAndFlush(host, 'data-local-skill-card', 'grill-me');
    expect(findByAttr(host, 'data-skill-detail-view', 'external')).not.toBeNull();
    expect(findByAttr(host, 'data-detail-back', 'true')?.textContent).toContain('Back');

    await act(async () => findByAttr(host, 'data-skill-row-actions-trigger', 'true')?.click());
    await flush();
    await act(async () => findByAttr(doc.body, 'data-skill-action-item', 'install-to')?.click());
    await flush();
    expect(findByAttr(host, 'data-skill-install-modal', 'true')).not.toBeNull();
    expect(findByAttr(host, 'data-install-unmanaged-note', 'true')).not.toBeNull();

    await act(async () => {
      findByAttr(host, 'data-install-target-check', 'client:codex')?.click();
    });
    await clickAndFlush(host, 'data-skill-install-submit', 'true');

    expect(adoptAndInstallSpy).toHaveBeenCalledWith({
      sourcePath: '/mock/.claude/skills/grill-me',
      variantNote: null,
      targets: [
        {
          targetKind: 'client',
          targetId: 'codex',
          targetClientId: null,
          mode: null,
          forceOverwrite: false,
        },
      ],
    });
  });

  it('preserves search, tag, view mode, bulk mode, client, and filter state when returning from detail via Esc or Back', async () => {
    const { installedClientsSpy } = setupSkillsFixtures();
    const { host, doc, render, pressEscape } = mountSkillsPage();
    // Control the count warm-up independently of how long React takes to render under load.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await render();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(49);
      });
      expect(installedClientsSpy).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(installedClientsSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    // Library: apply search, tag chip, and Grid view -> open card detail -> press Esc -> state remains intact
    await act(async () => {
      setInputValue(findByAttr(host, 'data-library-search', 'true'), 'review');
      findByAttr(host, 'data-tag-chip', 'tag-qa')?.click();
      findByAttr(host, 'data-view-mode', 'grid')?.click();
    });
    await flush();
    expect(findByAttr(host, 'data-skills-grid', 'true')).not.toBeNull();
    expect(findByAttr(host, 'data-skill-card', 'lib-managed-1')).not.toBeNull();
    expect(findByAttr(host, 'data-skill-card', 'lib-managed-2')).toBeNull();

    await clickAndFlush(host, 'data-skill-card', 'lib-managed-1');
    expect(findByAttr(host, 'data-skill-detail-view', 'library')).not.toBeNull();

    await pressEscape();
    expect(findByAttr(host, 'data-skill-detail-view', 'library')).toBeNull();
    expect(findByAttr(host, 'data-library-search', 'true')?.value).toBe('review');
    expect(findByAttr(host, 'data-tag-chip', 'tag-qa')?.getAttribute('aria-pressed')).toBe('true');
    expect(findByAttr(host, 'data-view-mode', 'grid')?.getAttribute('aria-pressed')).toBe('true');
    expect(findByAttr(host, 'data-skills-grid', 'true')).not.toBeNull();

    // Toggle Library bulk mode and confirm it survives tab switch to Local Skills and back
    await act(async () => {
      findByAttr(host, 'data-library-bulk-toggle', 'true')?.click();
    });
    expect(findByAttr(host, 'data-bulk-checkbox', 'lib-managed-1')).not.toBeNull();

    // Local Skills: choose Claude Code + Not in Library filter -> open detail -> Esc preserves client & filter
    await clickAndFlush(host, 'data-skills-tab', 'local');
    await selectLocalClient(host, doc, 'claude-code');
    await act(async () => {
      findByAttr(host, 'aria-haspopup', 'listbox')?.click();
      findByAttr(doc.body, 'data-listbox-id', 'not_in_library')?.click();
    });
    await flush();
    expect(findByAttr(host, 'data-local-skill-card', 'grill-me')).not.toBeNull();
    expect(findByAttr(host, 'data-local-skill-card', 'code-review')).toBeNull();

    await clickAndFlush(host, 'data-local-skill-card', 'grill-me');
    expect(findByAttr(host, 'data-skill-detail-view', 'external')).not.toBeNull();

    await pressEscape();
    expect(findByAttr(host, 'data-skill-detail-view', 'external')).toBeNull();
    expect(
      findByAttr(host, 'data-local-client-dropdown-trigger', 'true')?.getAttribute(
        'data-local-active-target',
      ),
    ).toBe('claude-code');
    expect(findByAttr(host, 'data-local-status-filter', 'not_in_library')).not.toBeNull();
    expect(findByAttr(host, 'data-local-skill-card', 'grill-me')).not.toBeNull();

    // Cross-client search in Local Skills also survives detail Back navigation
    await act(async () => {
      setInputValue(findByAttr(host, 'data-local-search-input', 'true'), 'Grill');
    });
    await flush();
    await clickAndFlush(host, 'data-local-skill-card', 'grill-me');
    await clickAndFlush(host, 'data-detail-back', 'true');
    expect(findByAttr(host, 'data-local-search-input', 'true')?.value).toBe('Grill');

    // Switching back to Library retains search, tag, grid mode, and bulk mode while keeping LocalSkillsView alive
    await clickAndFlush(host, 'data-skills-tab', 'library');
    expect(findByAttr(host, 'data-library-search', 'true')?.value).toBe('review');
    expect(findByAttr(host, 'data-bulk-checkbox', 'lib-managed-1')).not.toBeNull();
    expect(findByAttr(host, 'data-skills-pane', 'local')?.getAttribute('aria-hidden')).toBe('true');

    // Switching back to Local Skills hits fresh TTL cache without re-scanning GET /skills/installed
    await clickAndFlush(host, 'data-skills-tab', 'local');
    expect(findByAttr(host, 'data-local-search-input', 'true')?.value).toBe('Grill');
    expect(installedClientsSpy).toHaveBeenCalledTimes(1);
  });

  it('saves external SKILL.md edits, refreshes LocalSkillsView after cache invalidation, and guards unsaved leave', async () => {
    const { installedClientsSpy } = setupSkillsFixtures();
    const newDesc = 'Updated interactive prompt guide';
    const updatedMd = `---\nname: grill-me\ndescription: ${newDesc}\n---\n\n# Grill Me`;
    const fileDto = {
      relPath: 'SKILL.md',
      isBinary: false,
      isTooLarge: false,
      sizeBytes: updatedMd.length,
      contentHash: 'hg2',
      text: updatedMd,
    };
    const writeSpy = vi.spyOn(skillsApi, 'writeExternalSkillFile').mockResolvedValue(fileDto);
    const readUnmanagedSpy = vi.spyOn(skillsApi, 'readUnmanagedSkillFile');
    const onDirtyChange = vi.fn();
    const { host, doc, render } = mountSkillsPage({ onDirtyChange });
    await render();

    await act(async () => findByAttr(host, 'data-skills-tab', 'local')?.click());
    await flush();
    await selectLocalClient(host, doc, 'claude-code');
    await act(async () => findByAttr(host, 'data-local-skill-card', 'grill-me')?.click());
    await flush();

    expect(findByAttr(host, 'data-skill-detail-view', 'external')?.className).toContain(
      'overflow-hidden',
    );
    await act(async () => findByAttr(host, 'data-workbench-mode', 'edit')?.click());
    await act(async () => {
      setInputValue(findByAttr(host, 'data-workbench-editor', 'true'), updatedMd);
    });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    // Back opens the unsaved-leave confirm dialog without dropping edits
    await act(async () => findByAttr(host, 'data-detail-back', 'true')?.click());
    const leaveDialog = findByAttr(host, 'data-testid', 'mock-dialog');
    expect(leaveDialog).not.toBeNull();
    await act(async () => leaveDialog?.findAll((el) => el.tagName === 'BUTTON')[0]?.click());
    expect(findByAttr(host, 'data-skill-detail-view', 'external')).not.toBeNull();

    const firstResp = await installedClientsSpy.mock.results[0].value;
    readUnmanagedSpy.mockResolvedValue(fileDto);
    installedClientsSpy.mockResolvedValue({
      clients: firstResp.clients.map((c: skillsApi.ClientInstalledViewDto) => ({
        ...c,
        entries: c.entries.map((e) =>
          e.dirName === 'grill-me' ? { ...e, description: newDesc } : e,
        ),
      })),
    });
    await act(async () => findByAttr(host, 'data-workbench-save', 'true')?.click());
    await flush();
    expect(writeSpy).toHaveBeenCalledWith('/mock/.claude/skills/grill-me', 'SKILL.md', updatedMd);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(findByAttr(host, 'data-workbench-editor', 'true')?.value).toContain(newDesc);
    await act(async () => findByAttr(host, 'data-workbench-mode', 'preview')?.click());
    expect(findByAttr(host, 'data-skill-detail-view', 'external')?.textContent).toContain(newDesc);

    await act(async () => findByAttr(host, 'data-detail-back', 'true')?.click());
    await flush();
    expect(findByAttr(host, 'data-testid', 'mock-dialog')).toBeNull();
    expect(installedClientsSpy).toHaveBeenCalledTimes(2);
    expect(findByAttr(host, 'data-local-skill-card', 'grill-me')?.textContent).toContain(newDesc);
  });
});
