import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ProjectSkillsTab } from '@/components/project-skills-tab';
import type {
  ProjectSkillsResponse,
  ScannedInstalledEntryDto,
  SkillSummaryDto,
} from '@/lib/generated';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import { SkillBatchJobProvider } from '@/lib/skill-batch-jobs';
import {
  fetchProjectSkills,
  installSkill,
  listSkills,
  removeUnmanagedSkill,
  uninstallSkill,
} from '@/lib/skills-api';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

vi.mock('@/lib/skills-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/skills-api')>();
  return {
    ...actual,
    fetchProjectSkills: vi.fn(),
    listSkills: vi.fn(),
    installSkill: vi.fn(),
    uninstallSkill: vi.fn(),
    removeUnmanagedSkill: vi.fn(),
    adoptSkills: vi.fn(),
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

function must<T>(v: T | null | undefined, label: string): T {
  if (v == null) throw new Error(`Missing ${label}`);
  return v;
}

function makeEntry(overrides: Partial<ScannedInstalledEntryDto> = {}): ScannedInstalledEntryDto {
  return {
    dirName: 'lark-doc',
    displayName: 'Lark Doc',
    description: 'Docs helper',
    targetKind: 'project',
    targetId: 'proj-1',
    targetClientId: 'shared',
    targetName: 'Shared',
    iconId: 'shared',
    path: 'C:\\proj\\.agents\\skills\\lark-doc',
    isLink: true,
    contentHash: 'h1',
    fileCount: 2,
    totalBytes: 256,
    mtimeSecs: 1700000000,
    isManaged: true,
    installId: 'inst-1',
    installMode: 'link',
    librarySkillId: 'lib-1',
    librarySkillNote: null,
    status: 'ok',
    hasLibraryConflict: false,
    gitExcluded: true,
    warnings: [],
    ...overrides,
  };
}

function makeLibSkill(overrides: Partial<SkillSummaryDto> = {}): SkillSummaryDto {
  return {
    id: 'lib-1',
    dirName: 'lark-doc',
    displayName: 'Lark Doc',
    variantNote: null,
    description: 'Docs helper',
    sourceType: 'git',
    sourceRef: 'https://github.com/acme/lark-skills',
    sourceSubpath: 'lark-doc',
    sourceCommit: 'c1',
    hasUpstreamUpdate: false,
    contentHash: 'h1',
    libraryDir: 'C:\\lib\\lark-doc',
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

describe('Wave 1B Project Skills grouping, Card/List view, Scheme B bulk remove, and grouped install modal', () => {
  let teardown: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(installSkill).mockResolvedValue({
      ok: true,
      install: null,
      fallbackReason: null,
      conflict: null,
    });
    vi.mocked(uninstallSkill).mockResolvedValue({ ok: true });
    vi.mocked(removeUnmanagedSkill).mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.unstubAllGlobals();
  });

  async function mountProjectTab(props: Parameters<typeof ProjectSkillsTab>[0]) {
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
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };
    await act(async () => {
      root.render(
        createElement(
          I18nProvider,
          { initialLocale: 'en', initialPreference: 'en', persist: false },
          createElement(
            Provider,
            { delay: 0 },
            createElement(SkillBatchJobProvider, null, createElement(ProjectSkillsTab, props)),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    return { dom, host };
  }

  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  };

  it('supports grouping with white headers, Card/List dual-view, whole-card bulk select, and layered bulk removal via batch queue', async () => {
    const managedEntry = makeEntry({
      dirName: 'lark-doc',
      displayName: 'Lark Doc',
      librarySkillId: 'lib-1',
      isManaged: true,
    });
    const localEntry = makeEntry({
      dirName: 'lark-im',
      displayName: 'Lark IM Local',
      path: 'C:\\proj\\.agents\\skills\\lark-im',
      isManaged: false,
      installId: null,
      librarySkillId: null,
      status: 'unmanaged',
      gitTracked: false,
    });
    const soloEntry = makeEntry({
      dirName: 'solo-tool',
      displayName: 'Solo Tool',
      path: 'C:\\proj\\.agents\\skills\\solo-tool',
      librarySkillId: 'lib-solo',
      isManaged: true,
    });

    vi.mocked(fetchProjectSkills).mockResolvedValue({
      projectId: 'proj-1',
      projectName: 'Zevan',
      projectRoot: 'C:\\proj',
      primarySkillsDir: 'C:\\proj\\.agents\\skills',
      junctionRedirection: null,
      entries: [managedEntry, localEntry, soloEntry],
    } satisfies ProjectSkillsResponse);
    vi.mocked(listSkills).mockResolvedValue({
      storeDir: 'C:\\lib',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: 'C:\\shared',
      skills: [
        makeLibSkill({ id: 'lib-1' }),
        makeLibSkill({
          id: 'lib-solo',
          dirName: 'solo-tool',
          sourceType: 'local',
          sourceRef: null,
        }),
      ],
      tags: [],
      targets: [],
      groupNotes: {},
    });

    const onOpenLibrarySkill = vi.fn();
    const onOpenExternalSkillPreview = vi.fn();
    const { host } = await mountProjectTab({
      projectId: 'proj-1',
      projectName: 'Zevan',
      onOpenLibrarySkill,
      onOpenExternalSkillPreview,
    });

    // Deliverable 9 & 10: defaults to grouped Card view with pure-white bordered group header + source summary
    expect(byAttr(host, 'data-project-skills-grouped', 'true')).not.toBeNull();
    expect(byAttr(host, 'data-project-skills-grid', 'true')).not.toBeNull();
    const prefixHdr = must(
      byAttr(host, 'data-project-section-header', 'prefix:lark'),
      'prefix hdr',
    );
    expect(prefixHdr.className).toContain('border-0');
    expect(prefixHdr.className).toContain('bg-[var(--row-surface)]');
    expect(prefixHdr.className).not.toContain('bg-transparent');
    expect(byAttr(prefixHdr, 'data-project-section-summary', 'prefix:lark')?.textContent).toContain(
      '1 Library',
    );
    expect(byAttr(prefixHdr, 'data-project-section-summary', 'prefix:lark')?.textContent).toContain(
      '1 Local',
    );

    // Toggle to List view (compact 2-line borderless rows + borderless ghost trigger) and back to Card view
    await act(async () => must(byAttr(host, 'data-view-mode', 'list'), 'list btn').click());
    const skillsList = must(byAttr(host, 'data-project-skills-list', 'true'), 'skills list');
    expect(skillsList.getAttribute('data-l2-strip-list')).toBe('true');
    const larkRow = must(byAttr(host, 'data-project-skill-list-row', 'lark-doc'), 'lark row');
    expect(larkRow.className).toContain('zv-ms-list-row');
    const larkNameWrap = must(byAttr(larkRow, 'data-project-skill-name-wrap', 'lark-doc'), 'name');
    expect(larkNameWrap.className).toContain('min-w-0');
    const rowTrigger = must(byAttr(larkRow, 'data-skill-row-actions-trigger', 'true'), 'trigger');
    expect(rowTrigger.className).toContain('border-0');
    expect(rowTrigger.className).toContain('bg-transparent');
    await act(async () => must(byAttr(host, 'data-view-mode', 'grid'), 'grid btn').click());
    const skillsGrid = must(byAttr(host, 'data-project-skills-grid', 'true'), 'skills grid');
    expect(skillsGrid.className).toContain('gap-4');
    const larkCard = must(byAttr(host, 'data-project-skill-card', 'lark-doc'), 'lark card');
    expect(larkCard.className).toContain('zv-ms-card');
    expect(larkCard.className).toContain('h-[152px]');
    expect(byAttr(larkCard, 'data-ms-card-inner', 'true')).not.toBeNull();
    expect(byAttr(larkCard, 'data-project-skill-avatar', 'github')).not.toBeNull();

    // Deliverable 6 & 7: Enter Scheme B bulk mode -> whole-card click selects without navigating
    await act(async () =>
      must(byAttr(host, 'data-project-bulk-toggle', 'true'), 'bulk btn').click(),
    );
    expect(byAttr(host, 'data-project-bulk-bar', 'true')).not.toBeNull();

    const managedCard = must(byAttr(host, 'data-project-skill-card', 'lark-doc'), 'managed card');
    await act(async () => managedCard.click());
    expect(onOpenLibrarySkill).not.toHaveBeenCalled();
    expect(byAttr(host, 'data-bulk-selected-count', '1')).not.toBeNull();

    // Only library skill selected -> ConfirmDialog has non-destructive confirm CTA (no local section)
    await act(async () =>
      must(byAttr(host, 'data-project-bulk-remove', 'true'), 'remove btn').click(),
    );
    expect(byAttr(host, 'data-bulk-remove-local-section', 'true')).toBeNull();
    const cancelBtn = host.findFirst(
      (el) =>
        el.tagName === 'BUTTON' && el.textContent.trim() === enBundle.messages['common.cancel'],
    );
    await act(async () => cancelBtn?.click());

    // Use group tri-state checkbox to select BOTH managed + local in prefix:lark
    const groupCb = must(byAttr(prefixHdr, 'data-group-bulk-checkbox', 'prefix:lark'), 'group cb');
    expect(groupCb.getAttribute('data-state')).toBe('indeterminate');
    await act(async () => groupCb.click());
    expect(groupCb.getAttribute('data-state')).toBe('checked');
    expect(byAttr(host, 'data-bulk-selected-count', '2')).not.toBeNull();

    // Mixed selection -> layered dialog lists affected local skill and danger CTA, then runs via batch queue
    await act(async () =>
      must(byAttr(host, 'data-project-bulk-remove', 'true'), 'remove btn').click(),
    );
    expect(byAttr(host, 'data-bulk-remove-library-section', 'true')).not.toBeNull();
    const localSection = must(byAttr(host, 'data-bulk-remove-local-section', 'true'), 'local warn');
    expect(localSection.textContent).toContain('Lark IM Local');

    const dangerConfirmBtn = must(
      host.findFirst(
        (el) =>
          el.tagName === 'BUTTON' &&
          el.textContent.trim() === enBundle.messages['skills.project.bulkRemoveDangerConfirm'],
      ),
      'danger confirm',
    );
    await act(async () => dangerConfirmBtn.click());
    await flush();

    expect(uninstallSkill).toHaveBeenCalledWith('lib-1', {
      targetKind: 'project',
      targetId: 'proj-1',
      targetClientId: 'shared',
    });
    expect(removeUnmanagedSkill).toHaveBeenCalledWith({
      dir: 'C:\\proj\\.agents\\skills\\lark-im',
    });
  });

  it('renders grouped Install-to-Project modal with collapsed tri-state select-all skipping installed skills and batch queue install', async () => {
    const installedEntry = makeEntry({
      dirName: 'lark-doc',
      librarySkillId: 'lib-1',
      path: 'C:\\proj\\.agents\\skills\\lark-doc',
    });
    vi.mocked(fetchProjectSkills).mockResolvedValue({
      projectId: 'proj-1',
      projectName: 'Zevan',
      projectRoot: 'C:\\proj',
      primarySkillsDir: 'C:\\proj\\.agents\\skills',
      junctionRedirection: null,
      entries: [installedEntry],
    });
    vi.mocked(listSkills).mockResolvedValue({
      storeDir: 'C:\\lib',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: 'C:\\shared',
      skills: [
        makeLibSkill({ id: 'lib-1', dirName: 'lark-doc', displayName: 'Lark Doc' }),
        makeLibSkill({ id: 'lib-2', dirName: 'lark-im', displayName: 'Lark IM' }),
        makeLibSkill({ id: 'lib-3', dirName: 'lark-cal', displayName: 'Lark Cal' }),
      ],
      tags: [],
      targets: [],
      groupNotes: {},
    });

    const { host } = await mountProjectTab({ projectId: 'proj-1', projectName: 'Zevan' });
    const openModalBtn = must(
      host.findFirst(
        (el) =>
          el.tagName === 'BUTTON' &&
          el.textContent.includes(enBundle.messages['skills.project.installFromLibrary']),
      ),
      'install btn',
    );
    await act(async () => openModalBtn.click());
    await flush();

    expect(byAttr(host, 'data-install-modal-grouped', 'true')).not.toBeNull();
    const installedBadge = must(
      byAttr(host, 'data-project-install-installed-badge', 'lib-1'),
      'installed badge',
    );
    expect(installedBadge.className).toContain('emerald');

    // Collapse repo group, then select-all via group checkbox -> selects only the 2 non-installed skills
    await act(async () =>
      must(
        byAttr(host, 'data-install-modal-group-toggle', 'repo:acme/lark-skills'),
        'toggle',
      ).click(),
    );
    expect(byAttr(host, 'data-skill-id', 'lib-2')).toBeNull();
    await act(async () =>
      must(
        byAttr(host, 'data-install-modal-group-checkbox', 'repo:acme/lark-skills'),
        'group checkbox',
      ).click(),
    );

    const installSelectedBtn = must(
      host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('Install 2 to Zevan'),
      ),
      'batch install btn',
    );
    await act(async () => installSelectedBtn.click());
    await flush();

    expect(installSkill).toHaveBeenCalledTimes(2);
    expect(installSkill).toHaveBeenCalledWith('lib-2', {
      targetKind: 'project',
      targetId: 'proj-1',
      forceOverwrite: false,
    });
    expect(installSkill).toHaveBeenCalledWith('lib-3', {
      targetKind: 'project',
      targetId: 'proj-1',
      forceOverwrite: false,
    });
  });
});
