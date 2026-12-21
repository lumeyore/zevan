import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import type { ClientInstalledViewDto, ScannedInstalledEntryDto } from '@/lib/skills-api';
import * as skillsApi from '@/lib/skills-api';
import { enBundle } from '@/locales/en';
import { installMiniDom } from '@/test-utils/mini-dom';
import { LocalSkillsView } from './index';
import { findDuplicateClientLabels, normalizeLocalDirPath } from './local-skills-helpers';

function makeEntry(overrides: Partial<ScannedInstalledEntryDto> = {}): ScannedInstalledEntryDto {
  const dirName = overrides.dirName ?? 'demo-skill';
  const targetId = overrides.targetId ?? 'shared';
  return {
    dirName,
    displayName: overrides.displayName ?? dirName,
    description: overrides.description ?? 'Demo skill description',
    targetKind: overrides.targetKind ?? (targetId === 'shared' ? 'shared' : 'client'),
    targetId,
    targetClientId: overrides.targetClientId ?? '',
    targetName: overrides.targetName ?? 'Shared Directory',
    iconId: overrides.iconId ?? targetId,
    path: overrides.path ?? `/mock/workspace/.agents/skills/${dirName}`,
    isLink: overrides.isLink ?? true,
    linkTarget: overrides.linkTarget ?? null,
    contentHash: overrides.contentHash ?? 'hash-1',
    fileCount: overrides.fileCount ?? 2,
    totalBytes: overrides.totalBytes ?? 1200,
    mtimeSecs: overrides.mtimeSecs ?? 1700000000,
    isManaged: overrides.isManaged ?? true,
    installId: overrides.installId ?? 'inst-1',
    installMode: overrides.installMode ?? 'link',
    librarySkillId: overrides.librarySkillId ?? 'lib-1',
    librarySkillNote: overrides.librarySkillNote ?? null,
    status: overrides.status ?? 'ok',
    hasLibraryConflict: overrides.hasLibraryConflict ?? false,
    gitExcluded: overrides.gitExcluded ?? false,
    scopeConflict: overrides.scopeConflict ?? null,
    warnings: overrides.warnings ?? [],
  };
}

describe('LocalSkillsView conditional boundary InfoTooltips', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    teardown?.();
    teardown = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mountUi(node: ReactNode) {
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
            <TooltipProvider delay={0}>{next}</TooltipProvider>
          </LocaleProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };
    return { dom, host, render };
  }

  it('shows isDirLink and scopeConflict tooltips only when triggered while omitting description budget warnings', async () => {
    const clients: ClientInstalledViewDto[] = [
      {
        targetId: 'shared',
        targetKind: 'shared',
        displayName: 'Shared Directory',
        iconId: 'shared',
        rootDir: '/mock/.agents/skills',
        descriptionCharTotal: 200,
        descriptionBudgetSoftLimit: null,
        descriptionBudgetExceeded: false,
        isDirLink: false,
        aliasedToTargetId: null,
        entries: [makeEntry({ dirName: 'clean-skill', scopeConflict: null })],
      },
      {
        targetId: 'codex',
        targetKind: 'client',
        displayName: 'Codex',
        iconId: 'codex',
        rootDir: '/mock/.codex/skills',
        descriptionCharTotal: 13500,
        descriptionBudgetSoftLimit: 12000,
        descriptionBudgetExceeded: true,
        isDirLink: true,
        aliasedToTargetId: 'shared',
        entries: [
          makeEntry({
            dirName: 'shadowed-skill',
            targetKind: 'client',
            targetId: 'codex',
            targetName: 'Codex',
            iconId: 'codex',
            path: '/mock/.codex/skills/shadowed-skill',
            scopeConflict: {
              scopePrecedence: 'project_over_user',
              conflictingScope: 'project',
            },
          }),
        ],
      },
    ];
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({ clients });
    const onOpenLibrarySkill = vi.fn();

    const { dom, host, render } = mountUi(
      <LocalSkillsView onOpenLibrarySkill={onOpenLibrarySkill} />,
    );
    await render();

    // Switch to clean Shared client first -> shows zero boundary tooltips
    await act(async () => {
      host
        .findFirst((el) => el.getAttribute('data-local-client-dropdown-trigger') === 'true')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      dom.doc.body
        .findFirst((el) => el.getAttribute('data-local-client-item') === 'shared')
        ?.click();
      await Promise.resolve();
    });

    expect(
      host.findFirst((el) => el.getAttribute('data-local-budget-warning') === 'true'),
    ).toBeNull();
    expect(
      host.findFirst(
        (el) => el.getAttribute('aria-label') === enBundle.messages['skills.local.dirLinkAria'],
      ),
    ).toBeNull();
    expect(
      host.findFirst(
        (el) => el.getAttribute('aria-label') === enBundle.messages['skills.scopeConflict.aria'],
      ),
    ).toBeNull();

    // Switch to Codex via Client Filter Dropdown where dirLink and scopeConflict are active
    await act(async () => {
      host
        .findFirst((el) => el.getAttribute('data-local-client-dropdown-trigger') === 'true')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      dom.doc.body
        .findFirst((el) => el.getAttribute('data-local-client-item') === 'codex')
        ?.click();
      await Promise.resolve();
    });

    const dirLinkBtn = host.findFirst(
      (el) => el.getAttribute('aria-label') === enBundle.messages['skills.local.dirLinkAria'],
    );
    const conflictBtn = host.findFirst(
      (el) => el.getAttribute('aria-label') === enBundle.messages['skills.scopeConflict.aria'],
    );
    expect(
      host.findFirst((el) => /description.*budget/i.test(el.getAttribute('aria-label') ?? '')),
    ).toBeNull();
    expect(
      host.findFirst((el) => el.getAttribute('data-local-budget-warning') === 'true'),
    ).toBeNull();
    expect(dirLinkBtn).not.toBeNull();
    expect(conflictBtn).not.toBeNull();

    // Clicking scopeConflict InfoTooltip stops propagation instead of opening skill detail
    await act(async () => {
      conflictBtn?.click();
      await Promise.resolve();
    });
    expect(onOpenLibrarySkill).not.toHaveBeenCalled();
    expect(dom.doc.body.textContent).toContain('prefers the project version');

    await act(async () => {
      dirLinkBtn?.click();
      await Promise.resolve();
    });
    expect(dom.doc.body.textContent).toContain('Shared Directory');
  });

  it('deduplicates aliased and Windows case-variant clients and omits fallback shadow warning when none conflict', async () => {
    expect(normalizeLocalDirPath('D:\\MockWorkspace\\.agents\\skills\\')).toBe(
      normalizeLocalDirPath('d:/mockworkspace/.AGENTS/skills'),
    );

    const clients: ClientInstalledViewDto[] = [
      {
        targetId: 'shared',
        targetKind: 'shared',
        displayName: 'Shared Directory',
        iconId: 'shared',
        rootDir: 'D:\\MockWorkspace\\.agents\\skills',
        isDirLink: false,
        aliasedToTargetId: null,
        entries: [
          makeEntry({
            dirName: 'alias-skill',
            path: 'D:\\MockWorkspace\\.agents\\skills\\alias-skill',
            shadowWarning: 'stale backend shadow notice',
          }),
        ],
      },
      {
        targetId: 'codex',
        targetKind: 'client',
        displayName: 'Codex',
        iconId: 'codex',
        rootDir: 'D:\\MockWorkspace\\.codex\\skills',
        isDirLink: true,
        aliasedToTargetId: 'shared',
        entries: [makeEntry({ dirName: 'alias-skill', targetId: 'codex' })],
      },
      {
        targetId: 'zed',
        targetKind: 'client',
        displayName: 'Zed',
        iconId: 'zed',
        rootDir: 'd:/mockworkspace/.AGENTS/skills/',
        isDirLink: false,
        aliasedToTargetId: null,
        entries: [makeEntry({ dirName: 'alias-skill', targetId: 'zed' })],
      },
    ];

    expect(
      findDuplicateClientLabels(clients[0].entries[0], clients[0], clients, (c) => c.displayName),
    ).toEqual([]);
    expect(
      findDuplicateClientLabels(clients[1].entries[0], clients[1], clients, (c) => c.displayName),
    ).toEqual([]);

    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({ clients });
    const { host, render } = mountUi(<LocalSkillsView />);
    await render();
    expect(
      host.findFirst(
        (el) => el.getAttribute('aria-label') === enBundle.messages['skills.shadowWarning.aria'],
      ),
    ).toBeNull();
  });

  it('renders symlink linkTarget in a dedicated secondary row separate from skill description', async () => {
    const clients: ClientInstalledViewDto[] = [
      {
        targetId: 'claude-code',
        targetKind: 'client',
        displayName: 'Claude Code',
        iconId: 'claude-code',
        rootDir: '/mock/workspace/.claude/skills',
        isDirLink: false,
        aliasedToTargetId: null,
        entries: [
          makeEntry({
            dirName: 'linked-external',
            description: 'Analyze architecture and dependencies cleanly.',
            targetKind: 'client',
            targetId: 'claude-code',
            targetName: 'Claude Code',
            path: '/mock/workspace/.claude/skills/linked-external',
            isManaged: false,
            installId: null,
            installMode: null,
            librarySkillId: null,
            isLink: true,
            linkTarget: '/external/custom/linked-external',
            status: 'unmanaged',
          }),
        ],
      },
    ];
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({ clients });
    const { host, render } = mountUi(<LocalSkillsView />);
    await render();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    const row = host.findFirst(
      (el) => el.getAttribute('data-local-skill-card') === 'linked-external',
    );
    expect(row).not.toBeNull();
    const linkRow = row?.findFirst(
      (el) => el.getAttribute('data-local-row-link-target') === 'true',
    );
    expect(linkRow).not.toBeNull();
    expect(linkRow?.textContent).toContain('/external/custom/linked-external');
    expect(linkRow?.textContent).not.toContain('Analyze architecture');
  });
});
