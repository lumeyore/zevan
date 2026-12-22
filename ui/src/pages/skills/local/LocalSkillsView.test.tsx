import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import type { ClientInstalledViewDto, ScannedInstalledEntryDto } from '@/lib/skills-api';
import * as skillsApi from '@/lib/skills-api';
import { ToastHost } from '@/lib/toast';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { LocalLocationCluster, LocalSkillsView } from './index';

vi.mock('motion/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('motion/react')>();
  return { ...actual, AnimatePresence: ({ children }: { children?: ReactNode }) => children };
});

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
      createElement('div', rest, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

vi.mock('@/components/ui/controls', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
    onClick,
    'aria-label': ariaLabel,
    ...rest
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (next: boolean) => void;
    onClick?: (e: unknown) => void;
    'aria-label'?: string;
    [key: string]: unknown;
  }) =>
    createElement('button', {
      type: 'button',
      role: 'checkbox',
      'aria-checked': checked ? 'true' : 'false',
      'aria-label': ariaLabel,
      disabled,
      ...rest,
      onClick: (e: unknown) => {
        onClick?.(e);
        onCheckedChange?.(!checked);
      },
    }),
}));

function makeEntry(overrides: Partial<ScannedInstalledEntryDto> = {}): ScannedInstalledEntryDto {
  const dirName = overrides.dirName ?? 'demo-skill';
  const targetId = overrides.targetId ?? 'shared';
  const targetKind = overrides.targetKind ?? (targetId === 'shared' ? 'shared' : 'client');
  return {
    dirName,
    displayName: overrides.displayName ?? dirName,
    description: overrides.description ?? 'Demo skill description',
    targetKind,
    targetId,
    targetClientId: overrides.targetClientId ?? '',
    targetName: overrides.targetName ?? targetId,
    iconId: overrides.iconId ?? targetId,
    path: overrides.path ?? `/mock/${targetId}/skills/${dirName}`,
    canonicalPath: overrides.canonicalPath ?? `/mock/real/${dirName}`,
    isLink: overrides.isLink ?? false,
    linkTarget: overrides.linkTarget ?? null,
    isDanglingLink: overrides.isDanglingLink ?? false,
    contentHash: overrides.contentHash ?? 'hash-1',
    fileCount: overrides.fileCount ?? 2,
    totalBytes: overrides.totalBytes ?? 1200,
    mtimeSecs: overrides.mtimeSecs ?? 1700000000,
    updatedAt: overrides.updatedAt ?? '2026-06-01T12:00:00Z',
    isManaged: overrides.isManaged ?? false,
    installId: overrides.installId ?? null,
    installMode: overrides.installMode ?? null,
    librarySkillId: overrides.librarySkillId ?? null,
    librarySkillNote: overrides.librarySkillNote ?? null,
    libraryMatchesContent: overrides.libraryMatchesContent ?? null,
    status: overrides.status ?? 'unmanaged',
    hasLibraryConflict: overrides.hasLibraryConflict ?? false,
    gitExcluded: overrides.gitExcluded ?? false,
    warnings: overrides.warnings ?? [],
  };
}

function makeClient(
  targetId: string,
  displayName: string,
  entries: ScannedInstalledEntryDto[] = [],
  overrides: Partial<ClientInstalledViewDto> = {},
): ClientInstalledViewDto {
  return {
    targetId,
    targetKind: targetId === 'shared' ? 'shared' : 'client',
    displayName,
    iconId: targetId,
    rootDir: `/mock/${targetId === 'shared' ? '.agents' : `.${targetId}`}/skills`,
    entries,
    ...overrides,
  };
}

function byAttr(root: MiniElement | null, attr: string, value = 'true'): MiniElement | null {
  return root?.findFirst((el) => el.getAttribute(attr) === value) ?? null;
}

const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

describe('LocalSkillsView full-width refactor, dropdown filter, 3-case aggregation, and quiet rows', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    teardown?.();
    teardown = null;
    vi.restoreAllMocks();
  });

  function mountUi(node: ReactNode) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    teardown = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };
    const render = async (next: ReactNode = node) => {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <TooltipProvider delay={0}>
              {next}
              <ToastHost />
            </TooltipProvider>
          </LocaleProvider>,
        );
        await flush();
      });
    };
    return { dom, host, render };
  }

  it('eliminates 2nd sidebar, shows dropdown populated clients with collapsed empty clients, and exposes inline reset without edit-path chrome', async () => {
    const clients: ClientInstalledViewDto[] = [
      makeClient('shared', 'Shared Directory', [
        makeEntry({
          dirName: 'alpha-shared',
          canonicalPath: '/mock/real/alpha-shared',
          contentHash: 'h-alpha',
          isManaged: true,
          librarySkillId: 'lib-alpha',
          status: 'ok',
        }),
      ]),
      makeClient('cursor', 'Cursor', [
        makeEntry({
          targetId: 'cursor',
          dirName: 'alpha-shared',
          canonicalPath: '/mock/real/alpha-shared',
          contentHash: 'h-alpha',
          isManaged: true,
          librarySkillId: 'lib-alpha',
          status: 'ok',
        }),
      ]),
      makeClient('claude-code', 'Claude Code', []),
      makeClient('codex', 'Codex', []),
    ];
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({ clients });
    const revealSpy = vi
      .spyOn(skillsApi, 'revealDirectory')
      .mockResolvedValue('/mock/.cursor/skills');

    const { dom, host, render } = mountUi(<LocalSkillsView />);
    await render();

    // No 2nd sidebar, no Directory/Edit-Path controls, and no separate Clear Search header button
    expect(byAttr(host, 'data-local-client-sidebar')).toBeNull();
    expect(byAttr(host, 'data-local-dir-menu-trigger')).toBeNull();
    expect(byAttr(host, 'data-local-edit-path-btn')).toBeNull();
    expect(byAttr(host, 'data-local-clear-search')).toBeNull();
    expect(byAttr(host, 'data-local-scope-strip')).toBeNull();

    // Trigger shows deduplicated All clients count (1 unique skill instead of 2 entries)
    const trigger = byAttr(host, 'data-local-client-dropdown-trigger');
    expect(trigger?.textContent).toContain('All clients');
    expect(trigger?.textContent).toContain('1');

    // Open dropdown -> Shared + populated Cursor visible; 0-skill clients collapsed until expanded
    await act(async () => trigger?.click());
    const menu = byAttr(dom.doc.body, 'data-local-client-dropdown-menu');
    expect(byAttr(menu, 'data-local-client-all')?.getAttribute('data-local-client-count')).toBe(
      '1',
    );
    expect(byAttr(menu, 'data-local-client-item', 'cursor')).not.toBeNull();
    expect(byAttr(menu, 'data-local-client-item', 'claude-code')).toBeNull();
    expect(byAttr(menu, 'data-local-empty-clients-list')).toBeNull();

    // Expand empty clients
    await act(async () => byAttr(menu, 'data-local-toggle-empty-clients')?.click());
    expect(byAttr(dom.doc.body, 'data-local-client-item', 'claude-code')).not.toBeNull();

    // Quick hover Open directory icon on Cursor opens dir without selecting
    await act(async () => {
      byAttr(dom.doc.body, 'data-local-client-open-dir', 'cursor')?.click();
      await flush();
    });
    expect(revealSpy).toHaveBeenCalledWith('/mock/.cursor/skills');

    // Selecting Cursor closes dropdown, shows slim 1-line scope strip + subtle In Universal Dir hint
    await act(async () => {
      byAttr(dom.doc.body, 'data-local-client-item', 'cursor')?.click();
    });
    expect(byAttr(dom.doc.body, 'data-local-client-dropdown-menu')).toBeNull();
    const strip = byAttr(host, 'data-local-scope-strip');
    expect(strip?.textContent).toContain('Reads Universal Dir automatically');
    expect(byAttr(host, 'data-local-row-in-universal')?.textContent).toBe('In Universal Dir');
    expect(byAttr(host, 'data-local-location-cluster')).toBeNull();

    // Clicking inside-chip × clears scoped client without opening dropdown or propagating
    const clearBtn = byAttr(host, 'data-local-client-clear');
    expect(clearBtn?.className).not.toContain('border-l');
    await act(async () => clearBtn?.click());
    expect(byAttr(dom.doc.body, 'data-local-client-dropdown-menu')).toBeNull();
    expect(
      byAttr(host, 'data-local-client-dropdown-trigger')?.getAttribute('data-local-active-target'),
    ).toBe('__all__');
    expect(byAttr(host, 'data-local-scope-strip')).toBeNull();
  });

  it('renders interactive AgentIconStrip on clean identical_copies cards without gray text pills', async () => {
    const identicalTargets = ['cursor', 'codex', 'opencode', 'gemini-cli', 'claude-code'];
    const clients: ClientInstalledViewDto[] = [
      makeClient('shared', 'Shared Directory', [
        makeEntry({
          dirName: 'multi-loc',
          canonicalPath: '/mock/.agents/skills/multi-loc',
          contentHash: 'h-same',
          isManaged: true,
          librarySkillId: 'lib-m',
          status: 'ok',
        }),
      ]),
      ...identicalTargets.map((tid) =>
        makeClient(tid, tid, [
          makeEntry({
            targetId: tid,
            dirName: 'multi-loc',
            canonicalPath: `/mock/.${tid}/skills/multi-loc`,
            contentHash: 'h-same',
            isManaged: true,
            librarySkillId: 'lib-m',
            status: 'ok',
          }),
        ]),
      ),
    ];
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({ clients });

    const { host, render } = mountUi(<LocalSkillsView />);
    await render();

    const row = byAttr(host, 'data-local-skill-card', 'multi-loc');
    expect(row).not.toBeNull();
    expect(row?.getAttribute('data-local-skill-kind')).toBe('identical_copies');
    // Zero row-level Import button, zero Not imported text, zero 6 identical copies pill box
    expect(byAttr(row, 'data-local-row-cta', 'import')).toBeNull();
    expect(row?.textContent).not.toContain('identical copies');
    expect(row?.textContent).not.toContain('Not imported');
    expect(byAttr(row, 'data-local-row-imported')?.getAttribute('title')).toBe(
      'Imported into library',
    );

    // Clean cards start collapsed with up to 4 bare mini-icons (Universal + 3 clients) and +N overflow, then expand into AgentIconStrip
    expect(byAttr(row, 'data-local-location-cluster')).toBeNull();
    expect(byAttr(row, 'data-agent-icon-strip', 'true')).toBeNull();
    expect(byAttr(row, 'data-strip-summary-shared', 'true')).not.toBeNull();
    for (const tid of identicalTargets.slice(0, 3)) {
      expect(byAttr(row, 'data-strip-summary-client', tid)).not.toBeNull();
    }
    expect(
      byAttr(row, 'data-strip-summary-overflow', String(identicalTargets.length - 3))?.textContent,
    ).toBe(`+${identicalTargets.length - 3}`);
    await act(async () => byAttr(row, 'data-strip-drawer-toggle', 'true')?.click());
    const strip = byAttr(row, 'data-agent-icon-strip', 'true');
    expect(strip).not.toBeNull();
    expect(byAttr(strip, 'data-strip-all', 'true')).not.toBeNull();
    expect(byAttr(strip, 'data-strip-shared', 'true')?.getAttribute('data-shared-state')).toBe(
      'on',
    );
    for (const tid of identicalTargets) {
      expect(byAttr(strip, 'data-strip-client-id', tid)?.getAttribute('data-client-status')).toBe(
        'installed',
      );
    }
  });

  it('expands diff_versions branch sub-rows for individual View / Import this, compares via Compare button, and opens multi-location remove modal', async () => {
    const clients: ClientInstalledViewDto[] = [
      makeClient('shared', 'Shared Directory', [
        makeEntry({
          dirName: 'branchy-skill',
          path: '/mock/.agents/skills/branchy-skill',
          canonicalPath: '/mock/.agents/skills/branchy-skill',
          contentHash: 'hash-u1',
          isManaged: true,
          installId: 'inst-u1',
          librarySkillId: 'lib-branchy',
          libraryMatchesContent: true,
          status: 'ok',
        }),
      ]),
      makeClient('cursor', 'Cursor', [
        makeEntry({
          targetId: 'cursor',
          dirName: 'branchy-skill',
          path: '/mock/.cursor/skills/branchy-skill',
          canonicalPath: '/mock/.cursor/skills/branchy-skill',
          contentHash: 'hash-c2',
          libraryMatchesContent: false,
          status: 'unmanaged',
        }),
      ]),
    ];
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({ clients });
    const adoptSpy = vi
      .spyOn(skillsApi, 'adoptSkills')
      .mockResolvedValue({ adopted: [{ dirName: 'branchy-skill' }] as never });
    const removeUnmanagedSpy = vi
      .spyOn(skillsApi, 'removeUnmanagedSkill')
      .mockResolvedValue({ ok: true });
    const onCompareVersion = vi.fn();
    const onOpenExternalPreview = vi.fn();

    const { dom, host, render } = mountUi(
      <LocalSkillsView
        onCompareVersion={onCompareVersion}
        onOpenExternalPreview={onOpenExternalPreview}
      />,
    );
    await render();

    const row = byAttr(host, 'data-local-skill-card', 'branchy-skill');
    expect(row?.getAttribute('data-local-skill-kind')).toBe('diff_versions');
    expect(byAttr(row, 'data-local-row-diff-versions', '2')?.textContent).toContain('2 versions');
    expect(byAttr(row, 'data-local-location-cluster')).not.toBeNull();

    // Compare button calls parent Drift comparison modal for the differing branch
    await act(async () => byAttr(row, 'data-local-row-cta', 'compare')?.click());
    expect(onCompareVersion).toHaveBeenCalledWith(
      expect.objectContaining({
        client: expect.objectContaining({ targetId: 'cursor' }),
        entry: expect.objectContaining({
          path: '/mock/.cursor/skills/branchy-skill',
          librarySkillId: 'lib-branchy',
        }),
      }),
    );

    // Clicking the row toggles indented branch sub-rows
    await act(async () => row?.click());
    const branches = byAttr(host, 'data-local-diff-branches');
    expect(branches).not.toBeNull();
    const cursorBranch = byAttr(branches, 'data-local-branch-target', 'cursor');
    expect(byAttr(cursorBranch, 'data-local-branch-diff-library')?.textContent).toBe(
      'Differs from library',
    );

    // View opens read-only external preview for that branch; Import this adopts ONLY that branch
    await act(async () => byAttr(cursorBranch, 'data-local-branch-view')?.click());
    expect(onOpenExternalPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        dirPath: '/mock/.cursor/skills/branchy-skill',
        sourceClientId: 'cursor',
      }),
    );

    await act(async () => {
      byAttr(cursorBranch, 'data-local-branch-import')?.click();
      await flush();
    });
    expect(adoptSpy).toHaveBeenCalledWith({
      actions: [
        {
          strategy: 'pick_source',
          dirName: 'branchy-skill',
          chosenPath: '/mock/.cursor/skills/branchy-skill',
          variantNote: null,
          syncOthers: false,
          replaceOriginalWithLink: true,
        },
      ],
    });

    // Triggering Remove from aggregated multi-location ··· menu opens Multi-Location Remove Modal
    await act(async () => byAttr(row, 'data-skill-row-actions-trigger')?.click());
    await act(async () => {
      byAttr(dom.doc.body, 'data-skill-action-item', 'remove')?.click();
    });
    const multiModal = byAttr(dom.doc.body, 'data-local-multi-remove-modal');
    expect(multiModal).not.toBeNull();
    await act(async () => {
      byAttr(multiModal, 'data-multi-remove-confirm')?.click();
      await flush();
    });
    expect(removeUnmanagedSpy).toHaveBeenCalledTimes(1);
    expect(removeUnmanagedSpy).toHaveBeenCalledWith({
      dir: '/mock/.cursor/skills/branchy-skill',
    });
  });

  it('anchors upward LocalLocationCluster popover via bottom when space below is tight', async () => {
    const shared = makeClient('shared', 'Shared Directory', [makeEntry({ dirName: 'hover-a' })]);
    const { dom, host, render } = mountUi(
      <LocalLocationCluster
        kind="single"
        locations={[
          {
            client: shared,
            entry: shared.entries[0],
            clientLabel: 'Shared Directory',
            isShared: true,
            readsGlobalUniversal: true,
          },
        ]}
      />,
    );
    dom.win.innerWidth = 1280;
    dom.win.innerHeight = 780;
    await render();
    const trigger = byAttr(host, 'data-local-location-cluster');
    expect(trigger).not.toBeNull();
    if (trigger) {
      trigger.getBoundingClientRect = () =>
        ({
          x: 900,
          y: 720,
          left: 900,
          top: 720,
          right: 980,
          bottom: 744,
          width: 80,
          height: 24,
          toJSON: () => ({}),
        }) as DOMRect;
    }
    await act(async () => trigger?.click());
    const card = byAttr(dom.doc.body, 'data-local-location-hover-card');
    expect(card).not.toBeNull();
    expect(card?.style.bottom).toBe('66px');
    expect(card?.style.top ?? '').toBe('');
  });

  it('keeps Row 1 slim with primary Done and renders Scheme B Row-2 bulk bar with select-all, unimported shortcut, and disabled-at-zero actions', async () => {
    const clients: ClientInstalledViewDto[] = [
      makeClient('shared', 'Shared Directory', [
        makeEntry({
          dirName: 'managed-one',
          isManaged: true,
          librarySkillId: 'lib-1',
          status: 'ok',
        }),
        makeEntry({ dirName: 'raw-one', status: 'unmanaged' }),
        makeEntry({ dirName: 'raw-two', status: 'unmanaged' }),
      ]),
    ];
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({ clients });

    const { host, render } = mountUi(<LocalSkillsView />);
    await render();

    const row1 = byAttr(host, 'data-local-toolbar');
    const bulkToggle = byAttr(row1, 'data-local-bulk-toggle');
    expect(bulkToggle?.textContent).toBe('Bulk Manage');
    expect(byAttr(host, 'data-local-bulk-bar')).toBeNull();

    // Enter bulk mode -> Row 1 switches to primary Done without Select all / Select not imported
    await act(async () => bulkToggle?.click());
    expect(bulkToggle?.textContent).toBe('Done');
    expect(bulkToggle?.className).toContain('zv-btn-primary');
    expect(byAttr(row1, 'data-local-select-all')).toBeNull();
    expect(byAttr(row1, 'data-local-select-unimported')).toBeNull();

    // Row 2 bulk bar renders inside header directly beneath Row 1
    const header = byAttr(host, 'data-local-directory-header');
    const bulkBar = byAttr(header, 'data-local-bulk-bar');
    expect(bulkBar).not.toBeNull();
    expect(byAttr(bulkBar, 'data-bulk-selected-count', '0')).not.toBeNull();
    expect(byAttr(bulkBar, 'data-local-bulk-adopt-btn')?.disabled).toBe(true);
    expect(byAttr(bulkBar, 'data-local-bulk-migrate-btn')?.disabled).toBe(true);
    expect(byAttr(bulkBar, 'data-local-bulk-remove-btn')?.disabled).toBe(true);

    // Click Select not imported (2) -> selects only unmanaged skills and enables Import
    const unimportedBtn = byAttr(bulkBar, 'data-local-select-unimported');
    expect(unimportedBtn?.textContent).toBe('Select not imported (2)');
    await act(async () => unimportedBtn?.click());
    expect(byAttr(bulkBar, 'data-bulk-selected-count', '2')).not.toBeNull();
    expect(byAttr(bulkBar, 'data-local-bulk-adopt-btn')?.disabled).toBe(false);
    expect(byAttr(bulkBar, 'data-local-bulk-remove-btn')?.disabled).toBe(false);

    // Click Select all -> selects all 3; click again -> deselects back to 0
    const selectAllBtn = byAttr(bulkBar, 'data-local-select-all');
    await act(async () => selectAllBtn?.click());
    expect(byAttr(bulkBar, 'data-bulk-selected-count', '3')).not.toBeNull();
    expect(selectAllBtn?.textContent).toBe('Deselect all');
    await act(async () => selectAllBtn?.click());
    expect(byAttr(bulkBar, 'data-bulk-selected-count', '0')).not.toBeNull();
    expect(byAttr(bulkBar, 'data-local-bulk-remove-btn')?.disabled).toBe(true);

    // Done exits bulk mode and hides Row 2
    await act(async () => bulkToggle?.click());
    expect(byAttr(host, 'data-local-bulk-bar')).toBeNull();
  });
});
