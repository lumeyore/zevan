import { act, type ReactNode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { CollapsibleAgentIconStrip, type SkillAgentStripTarget } from '@/components/skills';
import { LocaleProvider } from '@/lib/i18n';
import { SkillBatchJobProvider } from '@/lib/skill-batch-jobs';
import type { SkillClientDto, SkillSummaryDto, SkillsListResponse } from '@/lib/skills-api';
import { ToastHost } from '@/lib/toast';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  listSkills: vi.fn(),
  installSkill: vi.fn(),
  uninstallSkill: vi.fn(),
  setSkillTags: vi.fn(),
  listProjects: vi.fn(),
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
    setSkillTags: mocks.setSkillTags,
  };
});

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return {
    ...actual,
    listProjects: mocks.listProjects,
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
  };
});

import { SkillsLibraryView } from './library/SkillsLibraryView';

const CLIENT_TARGETS: SkillClientDto[] = [
  {
    id: 'shared',
    targetKind: 'shared',
    displayName: 'Universal Dir',
    iconId: 'shared',
    globalDir: '/mock/.agents/skills',
    defaultGlobalDir: '/mock/.agents/skills',
    projectRelDir: '.agents/skills',
    readsShared: true,
    readsGlobalUniversal: true,
    detected: true,
    isCustom: false,
    hasPathOverride: false,
  },
  {
    id: 'cursor',
    targetKind: 'client',
    displayName: 'Cursor',
    iconId: 'cursor',
    globalDir: '/mock/.cursor/skills',
    defaultGlobalDir: '/mock/.cursor/skills',
    projectRelDir: '.cursor/skills',
    readsShared: false,
    readsGlobalUniversal: false,
    detected: true,
    isCustom: false,
    hasPathOverride: false,
  },
];

const PROJECTS = [
  { id: 'zevan', name: 'Zevan', root: '/work/zevan', color: '#3226B5' },
  { id: 'alpha', name: 'Alpha', root: '/work/alpha', color: '#059669' },
  { id: 'beta', name: 'Beta', root: '/work/beta', color: '#D97706' },
];

function mkSkill(overrides: Partial<SkillSummaryDto> = {}): SkillSummaryDto {
  return {
    id: 'sk-1',
    dirName: 'repo-one',
    displayName: 'Repo One',
    description: 'First skill',
    variantNote: null,
    sourceType: 'git',
    sourceRef: 'https://github.com/acme/suite.git',
    sourceSubpath: 'repo-one',
    sourceCommit: 'c1',
    hasUpstreamUpdate: false,
    libraryDir: '/library/repo-one',
    contentHash: 'h1',
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    createdAt: 1700000000,
    updatedAt: 1700000100,
    ...overrides,
  };
}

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

function fireMouse(el: MiniElement, type: 'mouseenter' | 'mouseleave') {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const props = key ? (el as unknown as Record<string, Record<string, () => void>>)[key] : null;
  if (type === 'mouseenter') props?.onMouseEnter?.();
  if (type === 'mouseleave') props?.onMouseLeave?.();
}

function HoverStripHarness() {
  const [open, setOpen] = useState(false);
  const targets: SkillAgentStripTarget[] = [
    { id: 'cursor', name: 'Cursor', clientKind: 'cursor', status: 'installed' },
  ];
  return (
    <CollapsibleAgentIconStrip
      open={open}
      onOpenChange={setOpen}
      variant="item"
      expandLabel="Expand"
      collapseLabel="Collapse"
      stripProps={{
        targets,
        sharedState: 'off',
        onToggleClient: vi.fn(),
        projectTargets: [{ id: 'zevan', name: 'Zevan', color: '#3226B5', status: 'installed' }],
        onToggleProject: vi.fn(),
      }}
    />
  );
}

describe('Wave 1B Skills UX polish deliverables', () => {
  let teardown: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listProjects.mockResolvedValue({ items: PROJECTS });
    mocks.installSkill.mockResolvedValue({
      ok: true,
      install: null,
      fallbackReason: null,
      conflict: null,
    });
    mocks.uninstallSkill.mockResolvedValue({ ok: true });
    mocks.setSkillTags.mockResolvedValue(mkSkill());
  });

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function mountDom() {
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
    return { dom, host, root };
  }

  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
  };

  it('hover-slides CollapsibleAgentIconStrip open, keeps open on popover hover, and closes after grace delay', async () => {
    vi.useFakeTimers();
    const { dom, host, root } = mountDom();
    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <TooltipProvider delay={0}>
            <HoverStripHarness />
          </TooltipProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const drawer = must(byAttr(host, 'data-strip-drawer-root', 'true'), 'drawer root');
    const toggle = must(byAttr(host, 'data-strip-drawer-toggle', 'true'), 'drawer toggle');
    expect(drawer.getAttribute('data-strip-drawer-open')).toBe('false');

    // Hovering trigger opens strip immediately
    await act(async () => {
      fireMouse(toggle, 'mouseenter');
    });
    expect(drawer.getAttribute('data-strip-drawer-open')).toBe('true');

    // Open quick Projects popover and move pointer into it -> leaving drawer stays open
    const projTrigger = must(byAttr(host, 'data-strip-projects-trigger', 'true'), 'proj trigger');
    await act(async () => {
      fireMouse(projTrigger, 'mouseenter');
    });
    const projPopover = must(byAttr(dom.doc.body, 'data-strip-project-popover', 'true'), 'popover');
    await act(async () => {
      fireMouse(drawer, 'mouseleave');
      fireMouse(projPopover, 'mouseenter');
      vi.advanceTimersByTime(300);
    });
    expect(drawer.getAttribute('data-strip-drawer-open')).toBe('true');

    // Leaving popover closes drawer after ~200ms grace delay
    await act(async () => {
      fireMouse(projPopover, 'mouseleave');
      vi.advanceTimersByTime(100);
    });
    expect(drawer.getAttribute('data-strip-drawer-open')).toBe('true');
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(drawer.getAttribute('data-strip-drawer-open')).toBe('false');
  });

  it('renders bottom-bar route-color-dot project tags without false Not enabled, quick project toggle, corner tag delete + Undo, and bulk tri-state group selection', async () => {
    const projectOnlySkill = mkSkill({
      id: 'sk-proj-1',
      dirName: 'repo-one',
      tags: [{ id: 't-ops', name: 'Ops', createdAt: 1700000000 }],
      installs: [
        {
          id: 'inst-p1',
          skillId: 'sk-proj-1',
          targetKind: 'project',
          targetId: 'zevan',
          targetClientId: 'shared',
          targetName: 'Zevan',
          iconId: 'shared',
          targetPath: '/work/zevan/.agents/skills/repo-one',
          mode: 'link',
          health: 'ok',
          readsShared: true,
          gitExcluded: true,
          contentHash: 'h1',
          installedAt: 1700000000,
        },
        {
          id: 'inst-p2',
          skillId: 'sk-proj-1',
          targetKind: 'project',
          targetId: 'alpha',
          targetClientId: 'shared',
          targetName: 'Alpha',
          iconId: 'shared',
          targetPath: '/work/alpha/.agents/skills/repo-one',
          mode: 'link',
          health: 'ok',
          readsShared: true,
          gitExcluded: true,
          contentHash: 'h1',
          installedAt: 1700000000,
        },
        {
          id: 'inst-p3',
          skillId: 'sk-proj-1',
          targetKind: 'project',
          targetId: 'beta',
          targetClientId: 'shared',
          targetName: 'Beta',
          iconId: 'shared',
          targetPath: '/work/beta/.agents/skills/repo-one',
          mode: 'link',
          health: 'ok',
          readsShared: true,
          gitExcluded: true,
          contentHash: 'h1',
          installedAt: 1700000000,
        },
      ],
    });
    const secondGroupSkill = mkSkill({ id: 'sk-proj-2', dirName: 'repo-two' });

    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      targets: CLIENT_TARGETS,
      tags: [{ id: 't-ops', name: 'Ops', skillCount: 1, createdAt: 1700000000 }],
      skills: [projectOnlySkill, secondGroupSkill],
      groupNotes: {},
    } satisfies SkillsListResponse);

    const onOpenSkill = vi.fn();
    const { dom, host, root } = mountDom();
    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <TooltipProvider delay={0}>
            <SkillBatchJobProvider>
              <SkillsLibraryView projects={PROJECTS} onOpenSkill={onOpenSkill} />
              <ToastHost />
            </SkillBatchJobProvider>
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    // Deliverable 1: bottom-bar project tags (2 visible + +1 overflow) and zero false "Not enabled"
    const card1 = must(byAttr(host, 'data-skill-card', 'sk-proj-1'), 'card 1');
    const cardHeader = must(byAttr(card1, 'data-card-header-row', 'true'), 'card header');
    expect(cardHeader.textContent).not.toContain('3 projects');
    expect(byAttr(card1, 'data-strip-summary-empty', 'true')).toBeNull();
    expect(byAttr(card1, 'data-strip-summary-project', 'zevan')).not.toBeNull();
    expect(byAttr(card1, 'data-strip-summary-project', 'alpha')).not.toBeNull();
    expect(byAttr(card1, 'data-strip-summary-project-overflow', '1')?.textContent).toBe('+1');

    // Deliverable 4: Install to Project... in ... menu and quick project toggle on group header
    await act(async () => {
      must(byAttr(card1, 'data-skill-row-actions-trigger', 'true'), 'card menu').click();
    });
    expect(byAttr(dom.doc.body, 'data-skill-action-item', 'install-to-project')).not.toBeNull();

    const groupHeader = must(
      byAttr(host, 'data-repo-section-header', 'repo:acme/suite'),
      'group hdr',
    );
    expect(groupHeader.className).toContain('bg-[var(--row-surface)]');
    expect(groupHeader.className).not.toContain('bg-transparent');
    expect(groupHeader.className).toContain('rounded-[7px]');
    await act(async () => {
      must(byAttr(groupHeader, 'data-strip-drawer-toggle', 'true'), 'group toggle').click();
    });
    await act(async () => {
      must(byAttr(groupHeader, 'data-strip-projects-trigger', 'true'), 'group proj btn').click();
    });
    const projRow = must(byAttr(dom.doc.body, 'data-strip-project-id', 'zevan'), 'zevan row');
    await act(async () => projRow.click());
    await flush();
    expect(mocks.installSkill).toHaveBeenCalledWith('sk-proj-2', {
      targetKind: 'project',
      targetId: 'zevan',
      targetClientId: 'shared',
    });

    // Deliverable 5: Corner x removes tag and Toast Undo restores it
    const tagRemoveBtn = must(byAttr(card1, 'data-tag-remove-btn', 't-ops'), 'tag remove');
    await act(async () => tagRemoveBtn.click());
    await flush();
    expect(mocks.setSkillTags).toHaveBeenCalledWith('sk-proj-1', { tags: [] });
    const undoBtn = dom.doc.body.findFirst(
      (el) => el.tagName.toLowerCase() === 'button' && el.textContent.trim() === 'Undo',
    );
    expect(undoBtn).not.toBeNull();
    await act(async () => undoBtn?.click());
    await flush();
    expect(mocks.setSkillTags).toHaveBeenCalledWith('sk-proj-1', { tags: ['Ops'] });

    // Deliverable 3 & 6: Bulk mode whole-card click never navigates + tri-state group checkbox works while collapsed
    await act(async () => {
      must(byAttr(host, 'data-library-bulk-toggle', 'true'), 'bulk toggle').click();
    });
    await act(async () => card1.click());
    expect(onOpenSkill).not.toHaveBeenCalled();
    expect(byAttr(groupHeader, 'data-group-partial-selected', '1/2')).not.toBeNull();
    const groupCb = must(
      byAttr(groupHeader, 'data-group-bulk-checkbox', 'repo:acme/suite'),
      'group cb',
    );
    expect(groupCb.getAttribute('data-state')).toBe('indeterminate');

    // Collapse group, then click group checkbox to select all without expanding
    await act(async () => {
      must(byAttr(groupHeader, 'data-repo-collapse-toggle', 'repo:acme/suite'), 'collapse').click();
    });
    expect(byAttr(host, 'data-skill-card', 'sk-proj-1')).toBeNull();
    await act(async () => groupCb.click());
    expect(groupCb.getAttribute('data-state')).toBe('checked');
    expect(byAttr(host, 'data-bulk-selected-count', '2')).not.toBeNull();
    expect(byAttr(host, 'data-skill-card', 'sk-proj-1')).toBeNull();
  });
});
