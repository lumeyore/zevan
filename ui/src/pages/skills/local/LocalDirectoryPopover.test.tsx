import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import type { ClientInstalledViewDto, ScannedInstalledEntryDto } from '@/lib/skills-api';
import * as skillsApi from '@/lib/skills-api';
import { installMiniDom } from '@/test-utils/mini-dom';
import { LocalSkillsView } from './index';

function makeEntry(dirName: string, targetId: string): ScannedInstalledEntryDto {
  return {
    dirName,
    displayName: dirName,
    description: 'Entry description',
    targetKind: targetId === 'shared' ? 'shared' : 'client',
    targetId,
    targetClientId: targetId,
    targetName: targetId === 'shared' ? 'Shared Directory' : 'Claude Code',
    iconId: targetId,
    path: `/mock/workspace/${targetId === 'shared' ? '.agents' : '.claude'}/skills/${dirName}`,
    isLink: true,
    contentHash: `h-${dirName}`,
    fileCount: 2,
    totalBytes: 500,
    mtimeSecs: 1700000000,
    isManaged: false,
    installId: null,
    installMode: null,
    librarySkillId: null,
    librarySkillNote: null,
    status: 'unmanaged',
    hasLibraryConflict: false,
    gitExcluded: false,
    warnings: [],
  };
}

describe('LocalDirectoryHeader slim scope strip, dropdown filter, and 15s TTL cache', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    teardown?.();
    teardown = null;
    vi.restoreAllMocks();
  });

  it('omits Directory/Edit-Path controls, shows slim 1-line scope strip with Open folder, non-checkbox Select all, and controlled filter props', async () => {
    const clients: ClientInstalledViewDto[] = [
      {
        targetId: 'shared',
        targetKind: 'shared',
        displayName: 'Shared Directory',
        iconId: 'shared',
        rootDir: '/mock/workspace/.agents/skills',
        entries: [],
      },
      {
        targetId: 'claude-code',
        targetKind: 'client',
        displayName: 'Claude Code',
        iconId: 'claude-code',
        rootDir: '/mock/workspace/.claude/skills',
        dirLinkStatus: 'dangling',
        isDirLink: true,
        entries: [makeEntry('alpha', 'claude-code'), makeEntry('beta', 'claude-code')],
      },
    ];
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({ clients });
    const revealSpy = vi
      .spyOn(skillsApi, 'revealDirectory')
      .mockResolvedValue('/mock/workspace/.claude/skills');
    const onFilterChange = vi.fn();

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

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <TooltipProvider delay={0}>
            <LocalSkillsView
              activeTargetId="claude-code"
              filter="all"
              onFilterChange={onFilterChange}
            />
          </TooltipProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Old path editing popover and edit-path controls are completely removed
    expect(
      host.findFirst((el) => el.getAttribute('data-local-dir-menu-trigger') !== null),
    ).toBeNull();
    expect(host.findFirst((el) => el.getAttribute('data-local-edit-path-btn') !== null)).toBeNull();

    const scopeStrip = host.findFirst((el) => el.getAttribute('data-local-scope-strip') === 'true');
    expect(scopeStrip).not.toBeNull();
    expect(
      scopeStrip?.findFirst((el) => el.getAttribute('data-local-client-path') === 'true')
        ?.textContent,
    ).toBe('/mock/workspace/.claude/skills');

    const openDirBtn = scopeStrip?.findFirst(
      (el) => el.getAttribute('data-local-open-dir-btn') === 'true',
    );
    expect(openDirBtn).not.toBeNull();
    await act(async () => {
      openDirBtn?.click();
      await Promise.resolve();
    });
    expect(revealSpy).toHaveBeenCalledWith('/mock/workspace/.claude/skills');

    expect(host.findFirst((el) => el.getAttribute('data-local-filter-tray') !== null)).toBeNull();
    const statusFilterWrap = host.findFirst(
      (el) => el.getAttribute('data-local-status-filter') === 'all',
    );
    expect(statusFilterWrap).not.toBeNull();
    const statusTrigger = statusFilterWrap?.findFirst(
      (el) => el.getAttribute('aria-haspopup') === 'listbox',
    );
    expect(statusTrigger?.className).toContain('zv-filter-idle');
    expect(statusTrigger?.className).not.toContain('bg-white');
    expect(statusTrigger?.className).toContain('h-7.5');

    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-local-bulk-toggle') === 'true')?.click();
      await Promise.resolve();
    });
    const selectAllBtn = host.findFirst(
      (el) => el.getAttribute('data-local-select-all') === 'true',
    );
    expect(selectAllBtn?.getAttribute('role')).not.toBe('checkbox');
    await act(async () => {
      selectAllBtn?.click();
      await Promise.resolve();
    });
    expect(
      host.findFirst((el) => el.getAttribute('data-bulk-selected-count') === '2'),
    ).not.toBeNull();

    await act(async () => {
      statusTrigger?.click();
      await Promise.resolve();
    });
    await act(async () => {
      dom.doc.body
        .findFirst(
          (el) =>
            el.getAttribute('role') === 'option' &&
            el.getAttribute('data-listbox-id') === 'in_library',
        )
        ?.click();
    });
    expect(onFilterChange).toHaveBeenCalledWith('in_library');
  });

  it('hits 15s TTL cache on normal re-activation and bypasses TTL when refreshTrigger increments', async () => {
    const baseClients: ClientInstalledViewDto[] = [
      {
        targetId: 'shared',
        targetKind: 'shared',
        displayName: 'Shared Directory',
        iconId: 'shared',
        rootDir: '/mock/workspace/.agents/skills',
        entries: [makeEntry('initial-skill', 'shared')],
      },
    ];
    const refreshedClients: ClientInstalledViewDto[] = [
      {
        ...baseClients[0],
        entries: [makeEntry('initial-skill', 'shared'), makeEntry('external-added', 'shared')],
      },
    ];
    const listSpy = vi
      .spyOn(skillsApi, 'listInstalledSkillClients')
      .mockResolvedValueOnce({ clients: baseClients })
      .mockResolvedValueOnce({ clients: refreshedClients });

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

    const renderWithState = async (active: boolean, refreshTrigger: number) => {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <TooltipProvider delay={0}>
              <LocalSkillsView active={active} refreshTrigger={refreshTrigger} />
            </TooltipProvider>
          </LocaleProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await renderWithState(true, 0);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(
      host.findFirst((el) => el.getAttribute('data-local-skill-card') === 'initial-skill'),
    ).not.toBeNull();
    // Duplicate local toolbar refresh button was moved into SkillsPage header
    expect(host.findFirst((el) => el.getAttribute('data-local-refresh-btn') === 'true')).toBeNull();

    // Switching away and back within the 15s TTL reuses cached clients without re-scanning
    await renderWithState(false, 0);
    await renderWithState(true, 0);
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Incrementing refreshTrigger (driven by SkillsPage header refresh button / Ctrl+K) bypasses 15s TTL cache
    await renderWithState(true, 1);
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(
      host.findFirst((el) => el.getAttribute('data-local-skill-card') === 'external-added'),
    ).not.toBeNull();
  });
});
