import { act, type ComponentType, createElement, type ReactNode, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import type { SkillSummaryDto } from '@/lib/generated';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { ProjectSkillInstallFlowDialog } from './project-skill-install-flow-dialog';
import { ProjectSkillRow } from './project-skill-row';
import type { ProjectSkillEntryInput } from './project-skills-model';
import {
  AccessibleLineSummary,
  ProjectCardSkillsEntry,
  ProjectGitExcludeNotice,
  StableActionDialogShell,
} from './project-skills-primitives';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({
      children,
      onKeyDown,
      className,
    }: {
      children?: ReactNode;
      onKeyDown?: (ev: { key: string; stopPropagation: () => void }) => void;
      className?: string;
    }) =>
      createElement(
        'div',
        { 'data-testid': 'mock-dialog-content', className, onKeyDown },
        children,
      ),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('h2', { className }, children),
    DialogDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('p', { className }, children),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
const I18nProvider = LocaleProvider as ComponentType<Partial<LocaleProviderProps>>;
const enMessages = enBundle.messages;

function makeSummary(overrides: Partial<SkillSummaryDto> = {}): SkillSummaryDto {
  return {
    id: 'skill-alpha',
    dirName: 'alpha-helper',
    displayName: 'Alpha Helper',
    variantNote: null,
    description:
      'Long detailed description explaining when and how this skill runs across repositories',
    sourceType: 'git',
    sourceRef: 'https://github.com/example/skills',
    sourceSubpath: null,
    sourceCommit: null,
    hasUpstreamUpdate: false,
    contentHash: 'hash-alpha',
    libraryDir: '/zevan/skills/alpha-helper',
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

function makeRowEntry(overrides: Partial<ProjectSkillEntryInput> = {}): ProjectSkillEntryInput {
  return {
    dirName: 'repo-architecture-review-super-long-name-v2',
    displayName: 'Repo Architecture Review Super Long Name V2',
    description:
      'Verifies architectural boundaries across backend services and frontend components before release',
    targetKind: 'project',
    targetId: 'proj-alpha',
    targetClientId: 'shared',
    targetName: 'Shared',
    iconId: 'shared',
    path: '/workspace/alpha/.agents/skills/repo-architecture-review-super-long-name-v2',
    isLink: false,
    contentHash: 'hash-repo',
    fileCount: 3,
    totalBytes: 1024,
    mtimeSecs: 1700000000,
    isManaged: false,
    installId: null,
    installMode: null,
    librarySkillId: null,
    librarySkillNote: null,
    status: 'unmanaged',
    hasLibraryConflict: false,
    gitExcluded: false,
    gitTracked: true,
    warnings: [],
    ...overrides,
  };
}

function mountNode(node: ReactNode) {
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
    async render(nextNode: ReactNode = node) {
      await act(async () => {
        root.render(
          createElement(
            I18nProvider,
            { initialLocale: 'en', initialPreference: 'en', persist: false },
            createElement(Provider, { delay: 0 }, nextNode),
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

function StableDialogHarness({ onFocusTrigger }: { onFocusTrigger: () => void }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'git' | 'local'>('git');
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  return createElement(
    'div',
    null,
    createElement(
      'button',
      {
        type: 'button',
        ref: (el: HTMLButtonElement | null) => {
          triggerRef.current = el;
          if (el) {
            el.focus = onFocusTrigger;
          }
        },
        onClick: () => setOpen(true),
      },
      'Open Dialog',
    ),
    createElement(
      StableActionDialogShell<'git' | 'local'>,
      {
        open,
        onOpenChange: setOpen,
        title: 'Add Skill',
        activeTab: tab,
        onTabChange: setTab,
        returnFocusRef: triggerRef,
        tabs: [
          { id: 'git', label: 'GitHub' },
          { id: 'local', label: 'Local' },
        ],
        footer: createElement('span', null, 'Footer'),
      },
      createElement(
        'div',
        { 'data-testid': 'tab-body' },
        tab === 'git' ? 'Git Body' : 'Local Body',
      ),
    ),
  );
}

describe('Scenarios 27-32 project skills UI components', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.clearAllMocks();
  });

  it('Scenario 27: hides search on empty library, starts local/GitHub handoff, and preselects returned skills', async () => {
    const onStartEmptyLibraryAdd = vi.fn();
    const onInstallSelected = vi.fn();
    const view = mountNode(
      createElement(ProjectSkillInstallFlowDialog, {
        open: true,
        onOpenChange: () => {},
        projectId: 'proj-alpha',
        projectName: 'Alpha',
        librarySkills: [],
        libraryLoading: false,
        librarySearch: '',
        onLibrarySearchChange: () => {},
        installedIds: new Set<string>(),
        selectedSkillIds: [],
        installingId: null,
        gitExcludePresentation: {
          status: 'excluded_active',
          showLocalOnlyBanner: true,
          isFailure: false,
        },
        onToggleSkillSelection: () => {},
        onInstallSkill: () => {},
        onInstallSelected,
        onStartEmptyLibraryAdd,
      }),
    );
    teardown = view.teardown;
    await view.render();

    // Empty library hides search box and exposes both handoff CTAs
    expect(view.host.findFirst((el) => el.tagName === 'INPUT')).toBeNull();
    const localBtn = findButton(view.host, enMessages['skills.project.emptyLibraryFromLocal']);
    const githubBtn = findButton(view.host, enMessages['skills.project.emptyLibraryFromGitHub']);
    expect(localBtn).not.toBeNull();
    expect(githubBtn).not.toBeNull();

    await act(async () => {
      localBtn?.click();
      githubBtn?.click();
    });
    expect(onStartEmptyLibraryAdd).toHaveBeenNthCalledWith(1, {
      projectId: 'proj-alpha',
      projectName: 'Alpha',
      source: 'local',
    });
    expect(onStartEmptyLibraryAdd).toHaveBeenNthCalledWith(2, {
      projectId: 'proj-alpha',
      projectName: 'Alpha',
      source: 'git',
    });

    // Returning with a newly added skill shows preselected row and destination-explicit install CTA
    const added = makeSummary({ id: 'skill-new', displayName: 'New GitHub Skill' });
    await view.render(
      createElement(ProjectSkillInstallFlowDialog, {
        open: true,
        onOpenChange: () => {},
        projectId: 'proj-alpha',
        projectName: 'Alpha',
        librarySkills: [makeSummary(), added],
        libraryLoading: false,
        librarySearch: '',
        onLibrarySearchChange: () => {},
        installedIds: new Set<string>(),
        selectedSkillIds: ['skill-new'],
        returnedSkillIds: ['skill-new'],
        installingId: null,
        gitExcludePresentation: {
          status: 'excluded_active',
          showLocalOnlyBanner: true,
          isFailure: false,
        },
        onToggleSkillSelection: () => {},
        onInstallSkill: () => {},
        onInstallSelected,
        onStartEmptyLibraryAdd,
      }),
    );

    expect(
      view.host.findFirst(
        (el) => el.getAttribute('data-testid') === 'project-install-return-banner',
      ),
    ).not.toBeNull();
    const preselectedRow = view.host.findFirst(
      (el) => el.getAttribute('data-skill-id') === 'skill-new',
    );
    expect(preselectedRow?.getAttribute('data-preselected')).toBe('true');

    const batchInstallBtn = findButton(view.host, 'Install 1 to Alpha');
    expect(batchInstallBtn).not.toBeNull();
    await act(async () => {
      batchInstallBtn?.click();
    });
    expect(onInstallSelected).toHaveBeenCalledWith([added]);
  });

  it('Scenario 28: renders loading without fake zero, allows clicking zero-skill entry, and stops card bubbling', async () => {
    const onCardClick = vi.fn();
    const onOpenProjectSkills = vi.fn();

    const view = mountNode(
      createElement(
        'div',
        { onClick: onCardClick },
        createElement(ProjectCardSkillsEntry, {
          projectId: 'proj-alpha',
          projectName: 'Alpha',
          countState: { phase: 'loading', count: null },
          onOpenProjectSkills,
        }),
      ),
    );
    teardown = view.teardown;
    await view.render();

    const loadingBtn = view.host.findFirst((el) => el.tagName === 'BUTTON');
    expect(loadingBtn?.getAttribute('aria-busy')).toBe('true');
    expect(loadingBtn?.textContent).not.toContain('0');

    await view.render(
      createElement(
        'div',
        { onClick: onCardClick },
        createElement(ProjectCardSkillsEntry, {
          projectId: 'proj-alpha',
          projectName: 'Alpha',
          countState: { phase: 'ready', count: 0 },
          onOpenProjectSkills,
        }),
      ),
    );
    const zeroBtn = view.host.findFirst((el) => el.tagName === 'BUTTON');
    expect(zeroBtn?.textContent).toContain('0 skills');
    await act(async () => {
      zeroBtn?.click();
    });
    expect(onOpenProjectSkills).toHaveBeenCalledWith('proj-alpha');
    expect(onCardClick).not.toHaveBeenCalled();
  });

  it('Scenario 29 & 31: separates origin/status, protects repo-native from remove, and toggles path on demand', async () => {
    const onImportToLibrary = vi.fn();
    const onRemove = vi.fn();
    const entry = makeRowEntry();

    const view = mountNode(
      createElement(ProjectSkillRow, {
        entry,
        projectId: 'proj-alpha',
        isGitRepo: true,
        onViewDetails: () => {},
        onOpenDirectory: () => {},
        onImportToLibrary,
        onRemove,
      }),
    );
    teardown = view.teardown;
    await view.render();

    const row = view.host.findFirst((el) => el.getAttribute('data-origin') === 'repo_native');
    expect(row).not.toBeNull();
    expect(row?.getAttribute('data-management')).toBe('unmanaged');
    expect(view.host.textContent).toContain('Repo-native');
    expect(view.host.textContent).not.toContain('Unmanaged');
    expect(view.host.textContent).toContain(enMessages['skills.common.adoptToLibrary']);
    // Path stays hidden until requested on demand
    expect(
      view.host.findFirst((el) => el.getAttribute('data-testid') === 'project-skill-row-path'),
    ).toBeNull();

    // Summary button exposes full description via title & aria-label for hover/keyboard users
    const summaryBtn = view.host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('title') === entry.description,
    );
    expect(summaryBtn).not.toBeNull();
    expect(summaryBtn?.getAttribute('aria-label')).toContain(entry.description);

    // Open menu: no Remove for repo-native; Show path reveals monospace path on demand
    const menuTrigger = view.host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-haspopup') === 'menu',
    );
    await act(async () => {
      menuTrigger?.click();
      await Promise.resolve();
    });
    const menuItems = view.dom.doc.body.findAll((el) => el.getAttribute('role') === 'menuitem');
    expect(menuItems.map((m) => m.textContent).join('|')).not.toContain('Remove');
    const showPathItem = menuItems.find((m) =>
      m.textContent.includes(enMessages['skills.project.showPathAction']),
    );
    expect(showPathItem).toBeDefined();
    await act(async () => {
      showPathItem?.click();
      await Promise.resolve();
    });
    const pathEl = view.host.findFirst(
      (el) => el.getAttribute('data-testid') === 'project-skill-row-path',
    );
    expect(pathEl?.textContent).toContain(entry.path);
  });

  it('hides unknown origin and unambiguous unmanaged badges while highlighting real anomalies', async () => {
    const entries: ProjectSkillEntryInput[] = [
      makeRowEntry({
        dirName: 'clean-unknown',
        displayName: 'Clean Unknown',
        projectOrigin: 'unknown',
        gitTracked: false,
      }),
      makeRowEntry({
        dirName: 'dangling-skill',
        displayName: 'Dangling Skill',
        projectOrigin: 'unknown',
        gitTracked: false,
        isDanglingLink: true,
      }),
      makeRowEntry({
        dirName: 'exclude-fail',
        displayName: 'Exclude Fail',
        isManaged: true,
        targetKind: 'project',
        targetId: 'proj-alpha',
        installId: 'inst-1',
        librarySkillId: 'lib-1',
        status: 'stale',
        gitExcludeReport: {
          state: 'failed',
          showLocalOnlyHint: false,
          failureReason: 'Git exclude file is read-only',
        },
      }),
      makeRowEntry({
        dirName: 'conflict-skill',
        displayName: 'Conflict Skill',
        projectOrigin: 'unknown',
        gitTracked: false,
        hasLibraryConflict: true,
      }),
    ];

    const view = mountNode(
      createElement(
        'div',
        null,
        ...entries.map((item) =>
          createElement(ProjectSkillRow, {
            key: item.dirName,
            entry: item,
            projectId: 'proj-alpha',
            isGitRepo: false,
            onViewDetails: () => {},
            onOpenDirectory: () => {},
            onImportToLibrary: () => {},
            onSync: () => {},
          }),
        ),
      ),
    );
    teardown = view.teardown;
    await view.render();

    const cleanRow = view.host.findFirst(
      (el) => el.getAttribute('data-testid') === 'project-skill-row-clean-unknown',
    );
    expect(cleanRow?.textContent).not.toContain(enMessages['skills.project.originUnknown']);
    expect(cleanRow?.textContent).not.toContain(enMessages['skills.project.statusUnmanaged']);
    expect(view.host.textContent).toContain(enMessages['skills.project.statusBroken']);
    expect(view.host.textContent).toContain(enMessages['skills.project.statusStale']);
    expect(view.host.textContent).toContain(enMessages['skills.project.gitExcludeFailedNotice']);
    expect(view.host.textContent).toContain(enMessages['skills.project.statusDiffersFromLibrary']);
  });

  it('Scenario 30: renders local-only notice only when active, hides .git/info/exclude in tooltip, and shows failures honestly', async () => {
    const view = mountNode(
      createElement(ProjectGitExcludeNotice, {
        presentation: {
          status: 'excluded_active',
          showLocalOnlyBanner: true,
          isFailure: false,
        },
      }),
    );
    teardown = view.teardown;
    await view.render();

    expect(view.host.textContent).toContain(enMessages['skills.project.gitLocalOnlyNotice']);
    expect(view.host.textContent).not.toContain('.git/info/exclude');

    await view.render(
      createElement(ProjectGitExcludeNotice, {
        presentation: {
          status: 'not_git_repo',
          showLocalOnlyBanner: false,
          isFailure: false,
        },
      }),
    );
    expect(view.host.textContent.trim()).toBe('');

    await view.render(
      createElement(ProjectGitExcludeNotice, {
        presentation: {
          status: 'git_tracked',
          showLocalOnlyBanner: false,
          isFailure: true,
        },
      }),
    );
    expect(view.host.textContent).toContain(enMessages['skills.project.gitTrackedNotice']);
    expect(view.host.textContent).not.toContain(enMessages['skills.project.gitLocalOnlyNotice']);

    await view.render(
      createElement(ProjectGitExcludeNotice, {
        presentation: {
          status: 'exclude_failed',
          showLocalOnlyBanner: false,
          isFailure: true,
          reason: 'read-only exclude file',
        },
      }),
    );
    expect(view.host.textContent).toContain('read-only exclude file');
    expect(view.host.textContent).not.toContain(enMessages['skills.project.gitLocalOnlyNotice']);
  });

  it('Scenario 32: keeps header/tabs pinned on tab switch and restores focus on Escape', async () => {
    const focusSpy = vi.fn();

    const view = mountNode(createElement(StableDialogHarness, { onFocusTrigger: focusSpy }));
    teardown = view.teardown;
    await view.render();

    await act(async () => {
      findButton(view.host, 'Open Dialog')?.click();
    });
    expect(
      view.host.findFirst((el) => el.getAttribute('data-dialog-region') === 'header'),
    ).not.toBeNull();
    expect(
      view.host.findFirst((el) => el.getAttribute('data-dialog-region') === 'tabs'),
    ).not.toBeNull();
    expect(
      view.host.findFirst((el) => el.getAttribute('data-dialog-region') === 'body'),
    ).not.toBeNull();

    // Switching tabs updates body while keeping header and tablist mounted in place
    await act(async () => {
      findButton(view.host, 'Local')?.click();
    });
    expect(view.host.textContent).toContain('Local Body');

    // Pressing Escape closes the dialog and restores focus to trigger button
    const dialogContent = view.host.findFirst(
      (el) => el.getAttribute('data-testid') === 'mock-dialog-content',
    );
    const propsKey = dialogContent
      ? Object.keys(dialogContent).find((k) => k.startsWith('__reactProps$'))
      : undefined;
    const onKeyDown = propsKey
      ? (
          dialogContent as unknown as Record<
            string,
            { onKeyDown?: (ev: { key: string; stopPropagation: () => void }) => void }
          >
        )[propsKey]?.onKeyDown
      : undefined;
    await act(async () => {
      onKeyDown?.({ key: 'Escape', stopPropagation: () => {} });
      await Promise.resolve();
    });
    expect(
      view.host.findFirst((el) => el.getAttribute('data-testid') === 'mock-dialog'),
    ).toBeNull();
    expect(focusSpy).toHaveBeenCalledTimes(1);
  });

  it('Scenario 31: AccessibleLineSummary renders plain fallback when description is blank', async () => {
    const view = mountNode(
      createElement(AccessibleLineSummary, {
        text: '   ',
        fallbackText: 'No description',
      }),
    );
    teardown = view.teardown;
    await view.render();
    expect(view.host.textContent).toContain('No description');
    expect(view.host.findFirst((el) => el.tagName === 'BUTTON')).toBeNull();
  });
});
