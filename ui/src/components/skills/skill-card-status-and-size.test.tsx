import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SidebarNav, type SidebarNavGroup } from '@/components/layout/SidebarNav';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ProjectSkillCard } from '@/components/projects/project-skill-card';
import { SidebarMcpIcon, SidebarSkillsIcon } from '@/components/sidebar-nav-icons';
import { SkillFileWorkbench } from '@/components/skills/SkillFileWorkbench';
import type { ScannedInstalledEntryDto } from '@/lib/generated';
import type { SkillSummaryDto } from '@/lib/skills-api';
import { LibrarySkillGridCard } from '@/pages/skills/library/LibrarySkillItems';
import type { useSkillLibraryActions } from '@/pages/skills/library/use-skill-library-actions';
import { LocalSkillCard } from '@/pages/skills/local/LocalSkillCard';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

type SkillActionsController = ReturnType<typeof useSkillLibraryActions>;

function makeStubActions(): SkillActionsController {
  return {
    isSkillBusy: () => false,
    isSkillGitUpdating: () => false,
    isSharedBusy: () => false,
    openDirectory: vi.fn(),
    openSourceUrl: vi.fn(),
    pullSingleSkillUpdate: vi.fn(),
    checkSingleSkillUpdate: vi.fn(),
    toggleShared: vi.fn(),
    toggleClient: vi.fn(),
    toggleAllClients: vi.fn(),
    toggleProject: vi.fn(),
  } as unknown as SkillActionsController;
}

function makeLibrarySkill(overrides: Partial<SkillSummaryDto> = {}): SkillSummaryDto {
  return {
    id: 'skill-1',
    dirName: 'alpha-skill',
    displayName: 'Alpha Skill',
    description: 'Sample skill description',
    sourceType: 'local',
    sourceRef: null,
    sourceSubpath: null,
    sourceCommit: null,
    hasUpstreamUpdate: false,
    contentHash: 'hash-1',
    libraryDir: '/mock/skills/alpha-skill',
    createdAt: 1,
    updatedAt: 1,
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    ...overrides,
  };
}

function byAttr(root: MiniElement, attr: string, value?: string): MiniElement | null {
  return root.findFirst((el) =>
    value === undefined ? el.hasAttribute(attr) : el.getAttribute(attr) === value,
  );
}

describe('SkillFileWorkbench total directory size, Skill card Scheme-1 dots, and nav jump prevention', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.restoreAllMocks();
  });

  function mountDom() {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };
    return { dom, host, root };
  }

  it('displays formatted total directory size beside the tree header and per-file size in node titles', () => {
    const { host, root } = mountDom();
    const render = (
      totalSizeBytes: number,
      files: Array<{ path: string; name: string; sizeBytes: number }>,
    ) => {
      act(() => {
        root.render(
          <TooltipProvider delay={0} closeDelay={0}>
            <SkillFileWorkbench
              files={files}
              totalSizeBytes={totalSizeBytes}
              activeFilePath="SKILL.md"
              activeFileContent="# Hello"
              onSelectFile={() => {}}
              onCreateFile={async () => true}
            />
          </TooltipProvider>,
        );
      });
    };

    render(4301, [
      { path: 'SKILL.md', name: 'SKILL.md', sizeBytes: 1200 },
      { path: 'refs/guide.md', name: 'guide.md', sizeBytes: 3101 },
    ]);

    const totalSizeEl = byAttr(host, 'data-workbench-total-size', 'true');
    expect(totalSizeEl).not.toBeNull();
    expect(totalSizeEl?.textContent).toBe('4.2 KB');
    expect(totalSizeEl?.className).toContain('tabular-nums');
    expect(totalSizeEl?.className).toContain('font-mono');

    const skillMdBtn = byAttr(host, 'data-file-tree-file', 'SKILL.md');
    expect(skillMdBtn?.getAttribute('title')).toBe('SKILL.md · 1.2 KB');

    // Updating totalSizeBytes after file mutations refreshes the displayed size immediately
    render(1887437, [
      { path: 'SKILL.md', name: 'SKILL.md', sizeBytes: 1200 },
      { path: 'assets/data.bin', name: 'data.bin', sizeBytes: 1886237 },
    ]);
    expect(byAttr(host, 'data-workbench-total-size', 'true')?.textContent).toBe('1.8 MB');
  });

  it('anchors Library, Local, and Project skill card status dots at the top-left icon bottom-right corner and removes top-right dots', () => {
    const { host, root } = mountDom();
    const actions = makeStubActions();

    const activeLibSkill = makeLibrarySkill({
      id: 'lib-active',
      dirName: 'active-skill',
      indirectClients: ['claude-code'],
    });
    const inactiveLibSkill = makeLibrarySkill({
      id: 'lib-idle',
      dirName: 'idle-skill',
    });

    const localEntry: ScannedInstalledEntryDto = {
      dirName: 'local-active',
      displayName: 'Local Active',
      description: 'Installed locally',
      path: '/mock/.agents/skills/local-active',
      targetKind: 'shared',
      targetId: 'shared',
      targetClientId: 'shared',
      targetName: 'Universal',
      iconId: 'shared',
      contentHash: 'h1',
      fileCount: 1,
      totalBytes: 120,
      mtimeSecs: 1,
      isLink: false,
      isManaged: false,
      librarySkillId: null,
      librarySkillNote: null,
      isDanglingLink: false,
      status: 'unmanaged',
      hasLibraryConflict: false,
      gitExcluded: false,
      warnings: [],
    };

    const projectManagedEntry: ScannedInstalledEntryDto = {
      ...localEntry,
      dirName: 'proj-managed',
      displayName: 'Proj Managed',
      targetKind: 'project',
      targetClientId: 'proj-1',
      targetName: 'Proj 1',
      targetId: 'proj-1',
      isManaged: true,
      librarySkillId: 'lib-active',
      installHealth: 'healthy',
    } as ScannedInstalledEntryDto;

    const projectLocalEntry: ScannedInstalledEntryDto = {
      ...localEntry,
      dirName: 'proj-local',
      displayName: 'Proj Local',
      targetKind: 'project',
      targetClientId: 'proj-1',
      targetName: 'Proj 1',
      targetId: 'proj-1',
      isManaged: false,
      librarySkillId: null,
    } as ScannedInstalledEntryDto;

    act(() => {
      root.render(
        <TooltipProvider delay={0} closeDelay={0}>
          <div>
            <LibrarySkillGridCard
              skill={activeLibSkill}
              targets={[]}
              sharedTargetPath={null}
              bulkMode={false}
              checked={false}
              actions={actions}
              onToggleSelect={() => {}}
              onOpenSkill={() => {}}
              onEditNote={() => {}}
            />
            <LibrarySkillGridCard
              skill={inactiveLibSkill}
              targets={[]}
              sharedTargetPath={null}
              bulkMode={false}
              checked={false}
              actions={actions}
              onToggleSelect={() => {}}
              onOpenSkill={() => {}}
            />
            <LocalSkillCard
              entry={localEntry}
              client={{
                targetId: 'shared',
                targetKind: 'shared',
                displayName: 'Universal',
                iconId: 'shared',
                rootDir: '/mock/.agents/skills',
                entries: [localEntry],
              }}
              onOpenDetail={() => {}}
              onAdoptEntry={() => {}}
              onSync={() => {}}
              onRepair={() => {}}
              onRequestRemoveSingle={() => {}}
              onOpenFolder={() => {}}
            />
            <ProjectSkillCard
              entry={projectManagedEntry}
              projectId="proj-1"
              onViewDetails={() => {}}
              onOpenDirectory={() => {}}
              onImportToLibrary={() => {}}
            />
            <ProjectSkillCard
              entry={projectLocalEntry}
              projectId="proj-1"
              onViewDetails={() => {}}
              onOpenDirectory={() => {}}
              onImportToLibrary={() => {}}
            />
          </div>
        </TooltipProvider>,
      );
    });

    // Active library skill anchors corner status dot on the top-left icon tile, leaving top-right for edit/menu only
    const activeLibCard = byAttr(host, 'data-skill-card', 'lib-active');
    const activeLibHeader = activeLibCard
      ? byAttr(activeLibCard, 'data-card-header-row', 'true')
      : null;
    const activeLibLeft = activeLibHeader?.children[0] ?? null;
    const activeLibRight = activeLibHeader?.children[1] ?? null;
    expect(
      activeLibLeft && byAttr(activeLibLeft, 'data-skill-icon-status-dot', 'true'),
    ).not.toBeNull();
    expect(activeLibRight && byAttr(activeLibRight, 'data-skill-status-dot')).toBeNull();

    // Inactive library skill omits status dot noise completely
    const idleLibCard = byAttr(host, 'data-skill-card', 'lib-idle');
    expect(idleLibCard && byAttr(idleLibCard, 'data-skill-status-dot')).toBeNull();

    // Local active skill anchors corner dot on the top-left icon tile and removes top-right dot
    const localCard = byAttr(host, 'data-local-skill-card', 'local-active');
    const localHeader = localCard ? byAttr(localCard, 'data-local-card-header', 'true') : null;
    expect(
      localHeader?.children[0] &&
        byAttr(localHeader.children[0], 'data-skill-icon-status-dot', 'true'),
    ).not.toBeNull();
    expect(
      localHeader?.children[1] && byAttr(localHeader.children[1], 'data-skill-status-dot'),
    ).toBeNull();

    // Project managed skill anchors teal corner dot on the icon tile; unmanaged local project skill omits idle gray dot
    const projManagedCard = byAttr(host, 'data-project-skill-card', 'proj-managed');
    expect(
      projManagedCard && byAttr(projManagedCard, 'data-skill-icon-status-dot', 'true'),
    ).not.toBeNull();
    const projLocalCard = byAttr(host, 'data-project-skill-card', 'proj-local');
    expect(projLocalCard && byAttr(projLocalCard, 'data-skill-status-dot')).toBeNull();
  });

  it('removes press scale jitter from sidebar nav items', () => {
    const { host, root } = mountDom();
    const groups: readonly SidebarNavGroup[] = [
      {
        id: 'manage',
        label: 'Manage',
        items: [
          {
            key: 'upstreams',
            title: 'MCP',
            icon: SidebarMcpIcon,
            shortcutIndex: 2,
          },
          { key: 'skills', title: 'Skills', icon: SidebarSkillsIcon, shortcutIndex: 3 },
        ],
      },
    ];

    act(() => {
      root.render(
        <TooltipProvider delay={0} closeDelay={0}>
          <SidebarNav
            groups={groups}
            activeTab="upstreams"
            sidebarCollapsed={false}
            reduce={false}
            modKeyLabel="Ctrl+"
            sidebarLabelTransition=""
            sidebarCollapsedDotTransition=""
            onSelect={() => {}}
          />
        </TooltipProvider>,
      );
    });

    const skillsBtn = byAttr(host, 'data-sidebar-nav-item', 'skills');
    expect(skillsBtn).not.toBeNull();
    expect((skillsBtn?.className ?? '').split(/\s+/)).not.toContain('press');
  });
});
