import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type { SkillsListResponse } from '@/lib/skills-api';
import { ToastHost } from '@/lib/toast';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  listSkills: vi.fn(),
  installSkill: vi.fn(),
  uninstallSkill: vi.fn(),
  syncSkillInstall: vi.fn(),
  repairSkillInstall: vi.fn(),
  toggleAllSkillClients: vi.fn(),
  openSkillPath: vi.fn(),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    listSkills: mocks.listSkills,
    installSkill: mocks.installSkill,
    uninstallSkill: mocks.uninstallSkill,
    syncSkillInstall: mocks.syncSkillInstall,
    repairSkillInstall: mocks.repairSkillInstall,
    toggleAllSkillClients: mocks.toggleAllSkillClients,
    openSkillPath: mocks.openSkillPath,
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

const allByAttr = (root: MiniElement, attr: string, value?: string): MiniElement[] =>
  root.findAll((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );

describe('SkillsLibraryView controlled props and bulk select-all controls', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    cleanupDom = dom.cleanup;
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    const payload: SkillsListResponse = {
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/workspace/.agents/skills',
      tags: [],
      groupNotes: {},
      targets: [
        {
          id: 'shared',
          targetKind: 'shared',
          displayName: 'Shared Dir',
          iconId: 'shared',
          isCustom: false,
          readsShared: true,
          detected: true,
          globalDir: '/mock/workspace/.agents/skills',
          defaultGlobalDir: '/mock/workspace/.agents/skills',
          projectRelDir: '.agents/skills',
          hasPathOverride: false,
        },
      ],
      skills: [
        {
          id: 'skill-alpha',
          dirName: 'alpha-reviewer',
          displayName: 'Alpha Reviewer',
          description: 'Reviews code diffs.',
          variantNote: null,
          sourceType: 'manual',
          sourceRef: null,
          sourceSubpath: null,
          sourceCommit: null,
          hasUpstreamUpdate: false,
          libraryDir: '/library/alpha-reviewer',
          contentHash: 'h1',
          tags: [],
          installs: [],
          indirectClients: [],
          hasStaleCopy: false,
          hasBrokenLink: false,
          createdAt: 1700000000,
          updatedAt: 1700000100,
        },
        {
          id: 'skill-beta',
          dirName: 'beta-planner',
          displayName: 'Beta Planner',
          description: 'Plans releases.',
          variantNote: null,
          sourceType: 'manual',
          sourceRef: null,
          sourceSubpath: null,
          sourceCommit: null,
          hasUpstreamUpdate: false,
          libraryDir: '/library/beta-planner',
          contentHash: 'h2',
          tags: [],
          installs: [],
          indirectClients: [],
          hasStaleCopy: false,
          hasBrokenLink: false,
          createdAt: 1700000000,
          updatedAt: 1700000100,
        },
      ],
    };
    mocks.listSkills.mockResolvedValue(payload);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cleanupDom();
  });

  it('honors controlled search/viewMode/bulkMode props and invokes callbacks plus bulk select-all and clear', async () => {
    const onOpenSkill = vi.fn();
    const onSearchChange = vi.fn();
    const onViewModeChange = vi.fn();
    const onBulkModeChange = vi.fn();

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider>
            <SkillsLibraryView
              search="alpha"
              onSearchChange={onSearchChange}
              viewMode="grid"
              onViewModeChange={onViewModeChange}
              bulkMode
              onBulkModeChange={onBulkModeChange}
              onOpenSkill={onOpenSkill}
            />
            <ToastHost />
          </TooltipProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(allByAttr(container, 'data-skill-card').length).toBe(1);

    // Row 1 stays clean with primary Done button; select-all lives in Scheme B Row-2 bulk bar
    const row1 = must(byAttr(container, 'data-library-toolbar', 'true'), 'library toolbar');
    expect(byAttr(row1, 'data-library-select-all', 'true')).toBeNull();
    const bulkToggle = must(byAttr(row1, 'data-library-bulk-toggle', 'true'), 'bulk done toggle');
    expect(bulkToggle.className).toContain('zv-btn-primary');
    expect(byAttr(container, 'data-library-bulk-bar', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-bulk-selected-count', '0')).not.toBeNull();
    expect(byAttr(container, 'data-bulk-install-shared', 'true')?.disabled).toBe(true);
    expect(byAttr(container, 'data-bulk-tag-btn', 'true')?.disabled).toBe(true);
    expect(byAttr(container, 'data-bulk-delete-btn', 'true')?.disabled).toBe(true);

    await act(async () => {
      must(byAttr(container, 'data-library-select-all', 'true'), 'select all').click();
    });
    expect(byAttr(container, 'data-library-bulk-bar', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-bulk-selected-count', '1')).not.toBeNull();
    expect(byAttr(container, 'data-bulk-install-shared', 'true')?.disabled).toBe(false);

    expect(byAttr(container, 'data-bulk-clear-selection', 'true')).toBeNull();
    await act(async () => {
      must(byAttr(container, 'data-library-select-all', 'true'), 'deselect all').click();
    });
    expect(byAttr(container, 'data-library-bulk-bar', 'true')).not.toBeNull();
    expect(byAttr(container, 'data-bulk-selected-count', '0')).not.toBeNull();
    expect(byAttr(container, 'data-bulk-delete-btn', 'true')?.disabled).toBe(true);

    await act(async () => {
      must(byAttr(container, 'data-view-mode', 'list'), 'list toggle').click();
      bulkToggle.click();
    });
    expect(onViewModeChange).toHaveBeenCalledWith('list');
    expect(onBulkModeChange).toHaveBeenCalledWith(false);
  });
});
