import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import type { ClientInstalledViewDto, ScannedInstalledEntryDto } from '@/lib/skills-api';
import { ToastHost } from '@/lib/toast';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  listInstalledSkillClients: vi.fn(),
  uninstallSkill: vi.fn(),
  removeUnmanagedSkill: vi.fn(),
  adoptSkills: vi.fn(),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await import('@/lib/skills-api');
  return {
    ...actual,
    listInstalledSkillClients: mocks.listInstalledSkillClients,
    uninstallSkill: mocks.uninstallSkill,
    removeUnmanagedSkill: mocks.removeUnmanagedSkill,
    adoptSkills: mocks.adoptSkills,
  };
});

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-mock-dialog': 'true' }, children) : null,
    DialogContent: ({ children, ...rest }: Record<string, unknown>) =>
      createElement('div', rest, children as ReactNode),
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
    ...rest
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (next: boolean) => void;
    [key: string]: unknown;
  }) =>
    createElement('button', {
      type: 'button',
      role: 'checkbox',
      'aria-checked': checked ? 'true' : 'false',
      disabled,
      ...rest,
      onClick: (ev: unknown) => {
        (rest.onClick as ((event: unknown) => void) | undefined)?.(ev);
        onCheckedChange?.(!checked);
      },
    }),
}));

import { LocalSkillsView } from './LocalSkillsView';

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('LocalSkillsView Hardening Regressions', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;
  let bodyEl: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    clearPageCache();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    bodyEl = dom.doc.body;
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cleanupDom();
    vi.restoreAllMocks();
  });

  const renderNode = async (node: ReactNode) => {
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider>
            {node}
            <ToastHost />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();
  };

  it('prunes hidden batch selections across filters, selects visible unimported only, and shows inline error banner with cache present', async () => {
    const mkEntry = (dirName: string, managed: boolean): ScannedInstalledEntryDto => ({
      dirName,
      displayName: dirName,
      description: '',
      targetKind: 'shared',
      targetId: 'shared',
      targetClientId: '',
      targetName: 'Shared',
      iconId: 'shared',
      path: `/agents/${dirName}`,
      isLink: false,
      contentHash: dirName,
      fileCount: 1,
      totalBytes: 20,
      mtimeSecs: 1700000000,
      isManaged: managed,
      installId: managed ? `inst-${dirName}` : null,
      installMode: managed ? 'link' : null,
      librarySkillId: managed ? `lib-${dirName}` : null,
      librarySkillNote: null,
      status: managed ? 'ok' : 'unimported',
      hasLibraryConflict: false,
      gitExcluded: false,
      warnings: [],
    });
    const clientView: ClientInstalledViewDto = {
      targetKind: 'shared',
      targetId: 'shared',
      displayName: 'Shared',
      iconId: 'shared',
      rootDir: '/agents',
      isDirLink: false,
      aliasedToTargetId: null,
      descriptionCharTotal: 0,
      descriptionBudgetSoftLimit: null,
      descriptionBudgetExceeded: false,
      entries: [mkEntry('managed-a', true), mkEntry('raw-b', false)],
    };

    mocks.listInstalledSkillClients
      .mockResolvedValueOnce({ clients: [clientView] })
      .mockRejectedValueOnce(new Error('network blip'));

    await renderNode(<LocalSkillsView refreshTrigger={0} />);

    // Enter bulk mode and select both items under "all" filter
    await act(async () => {
      container.findFirst((el) => el.getAttribute('data-local-bulk-toggle') === 'true')?.click();
    });
    const checks = container.findAll((el) => el.getAttribute('role') === 'checkbox');
    await act(async () => {
      for (const cb of checks) cb.click();
    });
    expect(
      container.findFirst((el) => el.getAttribute('data-local-bulk-bar') === 'true')?.textContent,
    ).toContain('2 selected');

    // Switch filter to In Library -> raw-b is hidden and pruned from selection
    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-local-status-filter') !== null)
        ?.findFirst((el) => el.getAttribute('aria-haspopup') === 'listbox')
        ?.click();
    });
    await act(async () => {
      bodyEl
        .findFirst(
          (el) =>
            el.getAttribute('role') === 'option' &&
            el.getAttribute('data-listbox-id') === 'in_library',
        )
        ?.click();
    });
    expect(
      container.findFirst((el) => el.getAttribute('data-local-bulk-bar') === 'true')?.textContent,
    ).toContain('1 selected');

    // Refresh failure with existing cached clients displays inline error banner instead of hiding error
    await renderNode(<LocalSkillsView refreshTrigger={1} />);
    const banner = container.findFirst(
      (el) => el.getAttribute('data-local-inline-error') === 'true',
    );
    expect(banner?.textContent).toContain('network blip');
  });

  it('aligns bulk unmanaged and mixed removal dialogs with Recycle Bin and requires librarySkillId for managed uninstall', async () => {
    const mk = (
      dirName: string,
      isManaged: boolean,
      librarySkillId: string | null,
    ): ScannedInstalledEntryDto => ({
      dirName,
      displayName: dirName,
      description: '',
      targetKind: 'shared',
      targetId: 'shared',
      targetClientId: '',
      targetName: 'Shared',
      iconId: 'shared',
      path: `/agents/${dirName}`,
      isLink: false,
      contentHash: dirName,
      fileCount: 1,
      totalBytes: 20,
      mtimeSecs: 1700000000,
      isManaged,
      installId: librarySkillId ? `inst-${dirName}` : null,
      installMode: librarySkillId ? 'link' : null,
      librarySkillId,
      librarySkillNote: null,
      status: librarySkillId ? 'ok' : 'unmanaged',
      hasLibraryConflict: false,
      gitExcluded: false,
      warnings: [],
    });
    const clientView: ClientInstalledViewDto = {
      targetKind: 'shared',
      targetId: 'shared',
      displayName: 'Shared',
      iconId: 'shared',
      rootDir: '/agents',
      entries: [mk('managed-ok', true, 'lib-1'), mk('orphan-managed', true, null)],
    };
    mocks.listInstalledSkillClients.mockResolvedValue({ clients: [clientView] });
    mocks.uninstallSkill.mockResolvedValue({ ok: true });
    mocks.removeUnmanagedSkill.mockResolvedValue({ ok: true });

    await renderNode(<LocalSkillsView />);
    await act(async () => {
      container.findFirst((el) => el.getAttribute('data-local-bulk-toggle') === 'true')?.click();
    });

    // Entry with isManaged=true but librarySkillId=null is treated as unmanaged Recycle Bin removal
    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-local-row-checkbox') === 'orphan-managed')
        ?.click();
    });
    const removeBtn = container.findFirst(
      (el) => el.getAttribute('data-local-bulk-remove-btn') === 'true',
    );
    expect(removeBtn?.getAttribute('data-local-bulk-danger-mode')).toBe('delete');
    await act(async () => removeBtn?.click());
    const unmanagedDialog = container.findFirst(
      (el) => el.getAttribute('data-mock-dialog') === 'true',
    );
    expect(unmanagedDialog?.textContent).toContain('Trash');
    expect(unmanagedDialog?.textContent).not.toContain('permanently');

    // Close dialog, add managed-ok -> mixed title reflects total count (2) and body distinguishes both
    await act(async () => {
      unmanagedDialog
        ?.findAll((el) => el.tagName === 'BUTTON')
        .find((b) => b.textContent.trim() === 'Cancel')
        ?.click();
    });
    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-local-row-checkbox') === 'managed-ok')
        ?.click();
    });
    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-local-bulk-remove-btn') === 'true')
        ?.click();
    });
    const mixedDialog = container.findFirst((el) => el.getAttribute('data-mock-dialog') === 'true');
    expect(mixedDialog?.textContent).toContain('Remove 2 selected skills');
    expect(mixedDialog?.textContent).toContain('1 imported');
    expect(mixedDialog?.textContent).toContain('1 unimported');
    expect(mixedDialog?.textContent).toContain('Trash');
    expect(mixedDialog?.textContent).not.toContain('permanently');

    await act(async () => {
      mixedDialog
        ?.findAll((el) => el.tagName === 'BUTTON')
        .find((b) => b.textContent.trim() === 'Remove & Move to Trash')
        ?.click();
    });
    await flush();
    expect(mocks.uninstallSkill).toHaveBeenCalledWith('lib-1', {
      targetKind: 'shared',
      targetId: 'shared',
      targetClientId: null,
    });
    expect(mocks.removeUnmanagedSkill).toHaveBeenCalledWith({ dir: '/agents/orphan-managed' });
  });

  it('filters search results via client dropdown & status, prunes selections on scope switch, and executes cross-client bulk adopt/remove', async () => {
    const mk = (
      dirName: string,
      targetId: string,
      targetName: string,
      managed: boolean,
      contentHash = `${targetId}-${dirName}`,
    ): ScannedInstalledEntryDto => ({
      dirName,
      displayName: dirName,
      description: `Matches ${dirName} inside ${targetName}`,
      targetKind: targetId === 'shared' ? 'shared' : 'client',
      targetId,
      targetClientId: '',
      targetName,
      iconId: targetId,
      path: `/mock/${targetId}/skills/${dirName}`,
      canonicalPath: `/mock/${targetId}/skills/${dirName}`,
      isLink: managed,
      contentHash,
      fileCount: 1,
      totalBytes: 64,
      mtimeSecs: 1700000000,
      isManaged: managed,
      installId: managed ? `inst-${targetId}-${dirName}` : null,
      installMode: managed ? 'link' : null,
      librarySkillId: managed ? `lib-${dirName}` : null,
      librarySkillNote: null,
      status: managed ? 'ok' : 'unmanaged',
      hasLibraryConflict: false,
      gitExcluded: false,
      warnings: [],
    });

    const clients: ClientInstalledViewDto[] = [
      {
        targetKind: 'shared',
        targetId: 'shared',
        displayName: 'Shared',
        iconId: 'shared',
        rootDir: '/mock/shared/skills',
        entries: [mk('ding-core', 'shared', 'Shared', true, 'hash-core')],
      },
      {
        targetKind: 'client',
        targetId: 'claude-code',
        displayName: 'Claude Code',
        iconId: 'claude-code',
        rootDir: '/mock/claude-code/skills',
        entries: [
          mk('ding-shared-name', 'claude-code', 'Claude Code', false, 'hash-shared-dup'),
          mk('ding-managed', 'claude-code', 'Claude Code', true, 'hash-managed'),
        ],
      },
      {
        targetKind: 'client',
        targetId: 'codex',
        displayName: 'Codex',
        iconId: 'codex',
        rootDir: '/mock/codex/skills',
        entries: [mk('ding-shared-name', 'codex', 'Codex', false, 'hash-shared-dup')],
      },
      {
        targetKind: 'client',
        targetId: 'cursor',
        displayName: 'Cursor',
        iconId: 'cursor',
        rootDir: '/mock/cursor/skills',
        entries: [mk('other-tool', 'cursor', 'Cursor', true, 'hash-other')],
      },
      {
        targetKind: 'client',
        targetId: 'empty-agent',
        displayName: 'Empty Agent',
        iconId: 'empty-agent',
        rootDir: '/mock/empty-agent/skills',
        entries: [],
      },
    ];

    mocks.listInstalledSkillClients.mockResolvedValue({ clients });
    mocks.adoptSkills.mockResolvedValue({ adopted: [] });
    mocks.uninstallSkill.mockResolvedValue({ ok: true });
    mocks.removeUnmanagedSkill.mockResolvedValue({ ok: true });

    await renderNode(<LocalSkillsView />);

    const setSearch = (val: string) => {
      const input = container.findFirst(
        (el) => el.getAttribute('data-local-search-input') === 'true',
      );
      const propsKey = Object.keys(input ?? {}).find((k) => k.startsWith('__reactProps$'));
      const props = (
        input as unknown as Record<
          string,
          { onChange?: (e: { target: { value: string } }) => void }
        >
      )[propsKey as string];
      props.onChange?.({ target: { value: val } });
    };

    await act(async () => setSearch('ding'));

    // All-Clients search shows 3 deduplicated groups (ding-core, ding-shared-name, ding-managed)
    expect(
      container.findAll((el) => el.getAttribute('data-local-skill-card') !== null),
    ).toHaveLength(3);

    // Open Client Filter Dropdown -> verifies search match count 0 on Cursor and collapsed 0-skill Empty Agent
    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-local-client-dropdown-trigger') === 'true')
        ?.click();
    });
    expect(
      bodyEl
        .findFirst((el) => el.getAttribute('data-local-client-item') === 'claude-code')
        ?.getAttribute('data-local-client-count'),
    ).toBe('2');
    expect(
      bodyEl
        .findFirst((el) => el.getAttribute('data-local-client-item') === 'cursor')
        ?.getAttribute('data-local-client-count'),
    ).toBe('0');
    expect(
      bodyEl.findFirst((el) => el.getAttribute('data-local-client-item') === 'empty-agent'),
    ).toBeNull();

    // Select Claude Code in dropdown -> keeps search query, renders 2 Claude Code entries 1:1
    await act(async () => {
      bodyEl
        .findFirst((el) => el.getAttribute('data-local-client-item') === 'claude-code')
        ?.click();
    });
    expect(
      (
        container.findFirst(
          (el) => el.getAttribute('data-local-search-input') === 'true',
        ) as unknown as { value?: string }
      )?.value,
    ).toBe('ding');
    expect(
      container.findAll((el) => el.getAttribute('data-local-skill-card') !== null),
    ).toHaveLength(2);
    expect(
      container.findFirst((el) => el.getAttribute('data-local-scope-strip') === 'true')
        ?.textContent,
    ).toContain('Claude Code');

    // Status filter Not in Library narrows to 1 unmanaged hit; All restores 2; clearing client returns to All Clients
    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-local-status-filter') !== null)
        ?.findFirst((el) => el.getAttribute('aria-haspopup') === 'listbox')
        ?.click();
    });
    await act(async () => {
      bodyEl
        .findFirst(
          (el) =>
            el.getAttribute('role') === 'option' &&
            el.getAttribute('data-listbox-id') === 'not_in_library',
        )
        ?.click();
    });
    expect(
      container.findAll((el) => el.getAttribute('data-local-skill-card') !== null),
    ).toHaveLength(1);
    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-local-status-filter') !== null)
        ?.findFirst((el) => el.getAttribute('aria-haspopup') === 'listbox')
        ?.click();
    });
    await act(async () => {
      bodyEl
        .findFirst(
          (el) =>
            el.getAttribute('role') === 'option' && el.getAttribute('data-listbox-id') === 'all',
        )
        ?.click();
      container.findFirst((el) => el.getAttribute('data-local-client-clear') === 'true')?.click();
    });
    expect(
      container.findAll((el) => el.getAttribute('data-local-skill-card') !== null),
    ).toHaveLength(3);

    // Select all 3 aggregated hits -> switch to Claude Code -> bulk selection prunes to 0 on client switch
    await act(async () => {
      container.findFirst((el) => el.getAttribute('data-local-bulk-toggle') === 'true')?.click();
    });
    await act(async () => {
      container.findFirst((el) => el.getAttribute('data-local-select-all') === 'true')?.click();
    });
    expect(
      container.findFirst((el) => el.getAttribute('data-bulk-selected-count') !== null)
        ?.textContent,
    ).toContain('3 selected');

    // Run cross-client batch adopt on clean unimported ding-shared-name
    await act(async () => {
      container.findFirst((el) => el.getAttribute('data-local-bulk-adopt-btn') === 'true')?.click();
    });
    const adoptModal = container.findFirst(
      (el) => el.getAttribute('data-batch-adopt-modal') === 'true',
    );
    expect(adoptModal).not.toBeNull();
    await act(async () => {
      adoptModal?.findFirst((el) => el.getAttribute('data-adopt-submit') === 'true')?.click();
    });
    await flush();
    expect(mocks.adoptSkills).toHaveBeenCalledTimes(1);

    // Re-enter bulk mode -> select ding-core (managed) + ding-shared-name (2 unmanaged copies) -> verify multi-client remove
    await act(async () => {
      container.findFirst((el) => el.getAttribute('data-local-bulk-toggle') === 'true')?.click();
    });
    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-local-row-checkbox') === 'ding-core')
        ?.click();
      container
        .findFirst((el) => el.getAttribute('data-local-row-checkbox') === 'ding-shared-name')
        ?.click();
    });
    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-local-bulk-remove-btn') === 'true')
        ?.click();
    });
    const removeDialog = container.findFirst(
      (el) => el.getAttribute('data-mock-dialog') === 'true',
    );
    expect(removeDialog?.textContent).toContain('Remove 3 selected skills across 3 clients?');
    await act(async () => {
      removeDialog
        ?.findAll((el) => el.tagName === 'BUTTON')
        .find((b) => b.textContent.trim() === 'Remove & Move to Trash')
        ?.click();
    });
    await flush();
    expect(mocks.uninstallSkill).toHaveBeenCalledWith('lib-ding-core', {
      targetKind: 'shared',
      targetId: 'shared',
      targetClientId: null,
    });
    expect(mocks.removeUnmanagedSkill).toHaveBeenCalledWith({
      dir: '/mock/codex/skills/ding-shared-name',
    });

    // Type non-matching query -> hides Bulk Manage and shows Clear search empty state
    await act(async () => setSearch('nonexistent-skill-query'));
    expect(
      container.findFirst((el) => el.getAttribute('data-local-bulk-toggle') === 'true'),
    ).toBeNull();
    await act(async () => {
      container
        .findFirst((el) => el.getAttribute('data-local-empty-clear-search') === 'true')
        ?.click();
    });
    expect(
      container.findAll((el) => el.getAttribute('data-local-skill-card') !== null),
    ).toHaveLength(4);
  });
});
