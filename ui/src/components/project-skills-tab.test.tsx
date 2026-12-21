import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ProjectSkillsTab } from '@/components/project-skills-tab';
import type {
  ProjectSkillsResponse,
  ScannedInstalledEntryDto,
  SkillSummaryDto,
} from '@/lib/generated';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import {
  adoptSkills,
  fetchProjectSkills,
  installSkill,
  listSkills,
  openSkillPath,
  repairSkillInstall,
  revealDirectory,
  syncSkillInstall,
  uninstallSkill,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  const div = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: div,
    DialogHeader: div,
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: div,
  };
});

vi.mock('@/lib/skills-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/skills-api')>();
  return {
    openLocalPathWithFallback: actual.openLocalPathWithFallback,
    fetchProjectSkills: vi.fn(),
    listSkills: vi.fn(),
    installSkill: vi.fn(),
    uninstallSkill: vi.fn(),
    adoptSkills: vi.fn(),
    syncSkillInstall: vi.fn(),
    repairSkillInstall: vi.fn(),
    openSkillPath: vi.fn(),
    revealDirectory: vi.fn(),
    fetchSkillDetail: vi.fn(),
    readSkillFile: vi.fn(),
    listUnmanagedSkillFiles: vi.fn(),
    readUnmanagedSkillFile: vi.fn(),
  };
});

vi.mock('@/lib/toast', () => ({ appToast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
const I18nProvider = LocaleProvider as ComponentType<Partial<LocaleProviderProps>>;

function makeEntry(overrides: Partial<ScannedInstalledEntryDto> = {}): ScannedInstalledEntryDto {
  return {
    dirName: 'code-review',
    displayName: 'Code Review',
    description: 'Reviews diffs carefully',
    targetKind: 'project',
    targetId: 'proj-alpha',
    targetClientId: 'claude-code',
    targetName: 'Claude Code',
    iconId: 'claude',
    path: 'C:\\repo\\.claude\\skills\\code-review',
    isLink: true,
    contentHash: 'hash-1',
    fileCount: 2,
    totalBytes: 512,
    mtimeSecs: 1700000000,
    isManaged: true,
    installId: 'inst-1',
    installMode: 'link',
    librarySkillId: 'lib-skill-1',
    librarySkillNote: null,
    status: 'ok',
    hasLibraryConflict: false,
    gitExcluded: true,
    warnings: [],
    ...overrides,
  };
}

function makeSummary(overrides: Partial<SkillSummaryDto> = {}): SkillSummaryDto {
  return {
    id: 'lib-skill-2',
    dirName: 'docs-writer',
    displayName: 'Docs Writer',
    variantNote: null,
    description: 'Drafts concise docs',
    sourceType: 'local',
    sourceRef: null,
    sourceSubpath: null,
    sourceCommit: null,
    hasUpstreamUpdate: false,
    contentHash: 'hash-2',
    libraryDir: 'C:\\zevan\\skills\\docs-writer',
    createdAt: 1700000000,
    updatedAt: 1700000000,
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    ...overrides,
  };
}

function makeProjectResponse(
  entries: ScannedInstalledEntryDto[],
  junctionRedirection: string | null = null,
): ProjectSkillsResponse {
  return {
    projectId: 'proj-alpha',
    projectName: 'Alpha',
    projectRoot: 'C:\\repo',
    primarySkillsDir: 'C:\\repo\\.agents\\skills',
    junctionRedirection,
    entries,
  };
}

const OK_INSTALL_RES = { ok: true, install: null, fallbackReason: null, conflict: null };
const EMPTY_LIST_RES = {
  storeDir: 'C:\\zevan\\skills',
  defaultInstallMode: 'link' as const,
  gitExclude: true,
  sharedDir: 'C:\\mock\\agents\\skills',
  tags: [],
  targets: [],
  groupNotes: {},
};

function setupDefaults() {
  vi.clearAllMocks();
  vi.mocked(revealDirectory).mockResolvedValue('C:\\repo\\.agents\\skills');
  vi.mocked(openSkillPath).mockResolvedValue('C:\\repo\\.claude\\skills\\code-review');
  vi.mocked(uninstallSkill).mockResolvedValue({ ok: true });
  vi.mocked(syncSkillInstall).mockResolvedValue(OK_INSTALL_RES);
  vi.mocked(repairSkillInstall).mockResolvedValue(OK_INSTALL_RES);
  vi.mocked(adoptSkills).mockResolvedValue({ adopted: [] });
  vi.mocked(listSkills).mockResolvedValue({ ...EMPTY_LIST_RES, skills: [makeSummary()] });
}

function mountTab(props: Parameters<typeof ProjectSkillsTab>[0]) {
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
  return {
    dom,
    host,
    async render() {
      await act(async () => {
        root.render(
          createElement(
            I18nProvider,
            { initialLocale: 'en', initialPreference: 'en', persist: false },
            createElement(Provider, { delay: 0 }, createElement(ProjectSkillsTab, props)),
          ),
        );
        await Promise.resolve();
      });
    },
    teardown() {
      act(() => root.unmount());
      dom.cleanup();
      vi.unstubAllGlobals();
    },
  };
}

function findButton(root: MiniElement, text: string): MiniElement | null {
  return root.findFirst((el) => el.tagName === 'BUTTON' && el.textContent.includes(text));
}

const clickAndFlush = (el: MiniElement | null | undefined) =>
  act(async () => {
    el?.click();
    await Promise.resolve();
  });

describe('ProjectSkillsTab', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
  });

  it('renders NTFS junction callout, opens project dir, and reports skills count', async () => {
    setupDefaults();
    const counts: number[] = [];
    vi.mocked(fetchProjectSkills).mockResolvedValue(
      makeProjectResponse([makeEntry()], 'main\\.agents -> _config\\.agents'),
    );

    const view = mountTab({
      projectId: 'proj-alpha',
      projectName: 'Alpha',
      onSkillsCountChange: (c) => counts.push(c),
    });
    teardown = view.teardown;
    await view.render();

    expect(view.host.textContent).toContain('C:\\repo\\.agents\\skills');
    expect(view.host.textContent).toContain(enBundle.messages['skills.project.junctionBadge']);
    expect(view.host.textContent).toContain('main\\.agents -> _config\\.agents');
    expect(counts).toContain(1);

    const openBtn = findButton(view.host, enBundle.messages['skills.common.openDir']);
    expect(openBtn).not.toBeNull();
    await clickAndFlush(openBtn);
    expect(revealDirectory).toHaveBeenCalledWith('C:\\repo\\.agents\\skills');
  });

  it('enforces Option A managed boundary with Sync/Repair and Remove confirmation without pause switch', async () => {
    setupDefaults();
    const staleManaged = makeEntry({ status: 'stale', installMode: 'copy' });
    const brokenManaged = makeEntry({
      dirName: 'broken-skill',
      displayName: 'Broken Skill',
      path: 'C:\\repo\\.claude\\skills\\broken-skill',
      installId: 'inst-broken',
      librarySkillId: 'lib-broken',
      status: 'broken',
    });
    vi.mocked(fetchProjectSkills).mockResolvedValue(
      makeProjectResponse([staleManaged, brokenManaged]),
    );
    const onOpenLibrarySkill = vi.fn();

    const view = mountTab({
      projectId: 'proj-alpha',
      projectName: 'Alpha',
      onOpenLibrarySkill,
    });
    teardown = view.teardown;
    await view.render();

    // No pause switches allowed on Project Skills tab
    expect(view.host.findAll((el) => el.getAttribute('role') === 'switch')).toHaveLength(0);

    await clickAndFlush(findButton(view.host, enBundle.messages['skills.common.syncLatest']));
    expect(syncSkillInstall).toHaveBeenCalledWith('inst-1');

    await clickAndFlush(findButton(view.host, enBundle.messages['skills.common.fixLink']));
    expect(repairSkillInstall).toHaveBeenCalledWith('inst-broken');

    await clickAndFlush(findButton(view.host, 'Code Review'));
    expect(onOpenLibrarySkill).toHaveBeenCalledWith('lib-skill-1');

    const menuBtn = view.host.findAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-haspopup') === 'menu',
    )[0];
    expect(menuBtn?.className).toContain('border-0');
    expect(menuBtn?.className).toContain('zv-ghost-icon-btn');
    expect(
      view.host.findFirst((el) => el.hasAttribute('data-project-skills-scroll'))?.className,
    ).toContain('bg-[var(--zv-canvas)]');
    await clickAndFlush(menuBtn);
    const removeMenuItem = view.dom.doc.body.findFirst(
      (el) =>
        el.getAttribute('role') === 'menuitem' &&
        el.textContent.includes(enBundle.messages['skills.common.remove']),
    );
    expect(removeMenuItem).not.toBeNull();
    await clickAndFlush(removeMenuItem);

    const confirmBtn = view.host.findFirst(
      (el) =>
        el.tagName === 'BUTTON' &&
        el.textContent.trim() === enBundle.messages['skills.common.remove'],
    );
    await clickAndFlush(confirmBtn);
    expect(uninstallSkill).toHaveBeenCalledWith('lib-skill-1', {
      targetKind: 'project',
      targetId: 'proj-alpha',
      targetClientId: 'claude-code',
    });
  });

  it('enforces Option A repo-native boundary with Import to Library and omits Remove item', async () => {
    setupDefaults();
    const repoSkill = makeEntry({
      dirName: 'repo-workflow',
      displayName: 'Repo Workflow',
      path: 'C:\\repo\\.agents\\skills\\repo-workflow',
      isManaged: false,
      installId: null,
      librarySkillId: null,
      hasLibraryConflict: true,
    });
    vi.mocked(fetchProjectSkills).mockResolvedValue(makeProjectResponse([repoSkill]));
    const onOpenExternalSkillPreview = vi.fn();

    const view = mountTab({
      projectId: 'proj-alpha',
      projectName: 'Alpha',
      onOpenExternalSkillPreview,
    });
    teardown = view.teardown;
    await view.render();

    await clickAndFlush(findButton(view.host, 'Repo Workflow'));
    expect(onOpenExternalSkillPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        dirName: 'repo-workflow',
        displayName: 'Repo Workflow',
        path: repoSkill.path,
      }),
    );

    const menuBtn = view.host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-haspopup') === 'menu',
    );
    await clickAndFlush(menuBtn);
    const menuTexts = view.dom.doc.body
      .findAll((el) => el.getAttribute('role') === 'menuitem')
      .map((el) => el.textContent);
    expect(menuTexts).toContain(enBundle.messages['skills.common.viewDetails']);
    expect(menuTexts).toContain(enBundle.messages['skills.common.openSkillDir']);
    expect(menuTexts.join('|')).not.toContain(enBundle.messages['skills.common.remove']);

    expect(view.host.textContent).not.toContain(enBundle.messages['skills.project.originUnknown']);
    expect(view.host.textContent).not.toContain(
      enBundle.messages['skills.project.statusUnmanaged'],
    );

    await clickAndFlush(findButton(view.host, enBundle.messages['skills.common.adoptToLibrary']));
    const adoptDialog = view.host.findFirst(
      (el) => el.getAttribute('data-testid') === 'mock-dialog',
    );
    expect(adoptDialog).not.toBeNull();
    await clickAndFlush(
      adoptDialog
        ? findButton(adoptDialog, enBundle.messages['skills.common.adoptToLibrary'])
        : null,
    );
    expect(adoptSkills).toHaveBeenCalledWith({
      actions: [
        {
          strategy: 'keep_separate',
          dirName: 'repo-workflow',
          items: [
            {
              path: 'C:\\repo\\.agents\\skills\\repo-workflow',
              variantNote: 'Alpha',
              replaceOriginalWithLink: false,
            },
          ],
        },
      ],
    });
  });

  it('installs library skill and retries with forceOverwrite on directory conflict', async () => {
    setupDefaults();
    vi.mocked(fetchProjectSkills).mockResolvedValue(makeProjectResponse([]));
    vi.mocked(installSkill)
      .mockResolvedValueOnce({
        ok: false,
        install: null,
        fallbackReason: null,
        conflict: {
          skillId: 'lib-skill-2',
          targetKind: 'project',
          targetId: 'proj-alpha',
          targetClientId: 'shared',
          dirName: 'docs-writer',
          targetPath: 'C:\\repo\\.agents\\skills\\docs-writer',
          existingFileCount: 3,
        },
      })
      .mockResolvedValueOnce({ ...OK_INSTALL_RES });

    const view = mountTab({ projectId: 'proj-alpha', projectName: 'Alpha' });
    teardown = view.teardown;
    await view.render();

    await clickAndFlush(
      findButton(view.host, enBundle.messages['skills.project.installFromLibrary']),
    );

    const installBtn = view.host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Install to Alpha',
    );
    await clickAndFlush(installBtn);
    expect(installSkill).toHaveBeenNthCalledWith(1, 'lib-skill-2', {
      targetKind: 'project',
      targetId: 'proj-alpha',
      forceOverwrite: false,
    });

    const overwriteBtn = view.host.findFirst(
      (el) =>
        el.tagName === 'BUTTON' &&
        el.textContent.trim() === enBundle.messages['skills.project.conflictConfirm'],
    );
    await clickAndFlush(overwriteBtn);
    expect(installSkill).toHaveBeenNthCalledWith(2, 'lib-skill-2', {
      targetKind: 'project',
      targetId: 'proj-alpha',
      forceOverwrite: true,
    });
  });

  it('allows reinstalling at the new shared directory while an alias still shows the old copy', async () => {
    setupDefaults();
    const oldEntry = makeEntry({
      librarySkillId: 'lib-skill-2',
      targetClientId: 'shared',
      dirName: 'docs-writer',
      path: 'C:\\repo\\.agents\\skills\\docs-writer',
    });
    const response = {
      ...makeProjectResponse([oldEntry]),
      primarySkillsDir: 'C:/repo/.relocated/skills',
    };
    vi.mocked(fetchProjectSkills).mockResolvedValue(response);
    vi.mocked(installSkill).mockImplementation(async () => {
      vi.mocked(fetchProjectSkills).mockResolvedValue({
        ...response,
        entries: [{ ...oldEntry, path: 'C:/repo/.relocated/skills/docs-writer' }],
      });
      return { ...OK_INSTALL_RES };
    });

    const view = mountTab({ projectId: 'proj-alpha', projectName: 'Alpha' });
    teardown = view.teardown;
    await view.render();

    const openInstallDialog = () =>
      findButton(view.host, enBundle.messages['skills.project.installFromLibrary'])?.click();
    const installButton = () =>
      view.host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Install to Alpha',
      );
    await act(async () => openInstallDialog());
    expect(installButton()?.disabled).toBe(false);
    await act(async () => installButton()?.click());
    expect(installSkill).toHaveBeenCalledWith('lib-skill-2', {
      targetKind: 'project',
      targetId: 'proj-alpha',
      forceOverwrite: false,
    });
    await act(async () => openInstallDialog());
    expect(installButton()?.disabled).toBe(true);
  });

  it('omits removal and sync for a row owned by a different project', async () => {
    setupDefaults();
    vi.mocked(fetchProjectSkills).mockResolvedValue(
      makeProjectResponse([makeEntry({ targetId: 'proj-beta', status: 'stale' })]),
    );
    const view = mountTab({ projectId: 'proj-alpha', projectName: 'Alpha' });
    teardown = view.teardown;
    await view.render();

    const menu = view.host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-haspopup') === 'menu',
    );
    expect(menu).not.toBeNull();
    await act(async () => menu?.click());
    expect(view.dom.doc.body.textContent).toContain(enBundle.messages['skills.common.openDir']);
    expect(view.dom.doc.body.textContent).not.toContain(enBundle.messages['skills.common.remove']);
    expect(findButton(view.host, enBundle.messages['skills.common.syncLatest'])).toBeNull();
    expect(uninstallSkill).not.toHaveBeenCalled();
  });

  it('renders scopeConflict InfoTooltip only when present and maps fallbackReason on project install', async () => {
    setupDefaults();
    const cleanEntry = makeEntry({
      dirName: 'clean-proj-skill',
      displayName: 'Clean Skill',
      scopeConflict: null,
    });
    const conflictEntry = makeEntry({
      dirName: 'shadowed-skill',
      displayName: 'Shadowed Skill',
      path: 'C:\\repo\\.claude\\skills\\shadowed-skill',
      scopeConflict: {
        scopePrecedence: 'user_over_project',
        conflictingScope: 'global',
      },
    });
    vi.mocked(fetchProjectSkills).mockResolvedValue(
      makeProjectResponse([cleanEntry, conflictEntry]),
    );
    vi.mocked(installSkill).mockResolvedValueOnce({
      ...OK_INSTALL_RES,
      fallbackReason: 'windows_junction_incompatible',
    });

    const view = mountTab({ projectId: 'proj-alpha', projectName: 'Alpha' });
    teardown = view.teardown;
    await view.render();

    const conflictTriggers = view.host.findAll(
      (el) => el.getAttribute('aria-label') === enBundle.messages['skills.scopeConflict.aria'],
    );
    expect(conflictTriggers).toHaveLength(1);

    await clickAndFlush(conflictTriggers[0]);
    expect(view.dom.doc.body.textContent).toContain('prefers the global version');
    expect(view.dom.doc.body.textContent).not.toContain('user_over_project');

    await clickAndFlush(
      findButton(view.host, enBundle.messages['skills.project.installFromLibrary']),
    );
    const installBtn = view.host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Install to Alpha',
    );
    await clickAndFlush(installBtn);
    expect(appToast.info).toHaveBeenCalledWith(
      expect.stringContaining('Docs Writer'),
      enBundle.messages['skills.fallback.windowsJunctionIncompatible'],
    );
  });

  it('replaces Import to Library CTA with In Library badge after adopting a standalone local skill', async () => {
    setupDefaults();
    const localSkill = makeEntry({
      dirName: 'api-data-flow-tracer',
      displayName: 'api-data-flow-tracer',
      path: 'C:\\repo\\.agents\\skills\\api-data-flow-tracer',
      isLink: false,
      contentHash: 'hash-tracer',
      isManaged: false,
      installId: null,
      installMode: null,
      librarySkillId: null,
      libraryMatchesContent: null,
      status: 'unmanaged',
      gitExcluded: false,
      gitTracked: true,
    });
    const adoptedLib = makeSummary({
      id: 'api-data-flow-tracer',
      dirName: 'api-data-flow-tracer',
      contentHash: 'hash-tracer',
    });
    vi.mocked(fetchProjectSkills).mockResolvedValue(makeProjectResponse([localSkill]));
    vi.mocked(adoptSkills).mockImplementation(async () => {
      vi.mocked(fetchProjectSkills).mockResolvedValue(
        makeProjectResponse([
          {
            ...localSkill,
            librarySkillId: adoptedLib.id,
            libraryMatchesContent: true,
            status: 'ok',
          },
        ]),
      );
      vi.mocked(listSkills).mockResolvedValue({
        ...EMPTY_LIST_RES,
        skills: [makeSummary(), adoptedLib],
      });
      return { adopted: [adoptedLib] };
    });

    const view = mountTab({ projectId: 'proj-alpha', projectName: 'Alpha' });
    teardown = view.teardown;
    await view.render();

    const adoptBtn = findButton(view.host, enBundle.messages['skills.common.adoptToLibrary']);
    expect(adoptBtn).not.toBeNull();
    await act(async () => {
      adoptBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(findButton(view.host, enBundle.messages['skills.common.adoptToLibrary'])).toBeNull();
    expect(view.host.textContent).toContain(enBundle.messages['skills.project.statusInLibrary']);
  });
});
