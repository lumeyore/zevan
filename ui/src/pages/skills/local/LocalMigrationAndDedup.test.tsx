import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import type {
  ClientInstalledViewDto,
  ScannedInstalledEntryDto,
  SkillClientDto,
} from '@/lib/skills-api';
import * as skillsApi from '@/lib/skills-api';
import { ToastHost } from '@/lib/toast';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import {
  ALL_LOCAL_CLIENTS_TARGET_ID,
  type BatchMigratePlan,
  BatchMigrateToSharedModal,
  LocalSkillsView,
  type MigrateSkillToSharedRequest,
  type MigrateSkillToSharedResult,
  MigrateToSharedModal,
} from './index';

vi.mock('motion/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('motion/react')>();
  return { ...actual, AnimatePresence: ({ children }: { children?: ReactNode }) => children };
});

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  const div = ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('div', rest, children);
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

const DEFAULT_CLIENT_NAMES: Record<string, string> = {
  shared: 'Shared Directory',
  cursor: 'Cursor',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  zed: 'Zed',
};

function makeEntry(overrides: Partial<ScannedInstalledEntryDto> = {}): ScannedInstalledEntryDto {
  const dirName = overrides.dirName ?? 'demo-skill';
  const targetId = overrides.targetId ?? 'shared';
  return {
    dirName,
    displayName: dirName,
    description: 'Demo skill description',
    targetKind: targetId === 'shared' ? 'shared' : 'client',
    targetId,
    targetClientId: '',
    targetName: 'Shared Directory',
    iconId: targetId,
    path: `/mock/${targetId}/skills/${dirName}`,
    canonicalPath: `/mock/real/${targetId}/${dirName}`,
    isLink: false,
    linkTarget: null,
    isDanglingLink: false,
    contentHash: `hash-${dirName}`,
    fileCount: 2,
    totalBytes: 1024,
    mtimeSecs: 1700000000,
    updatedAt: '2026-06-01T12:00:00Z',
    isManaged: false,
    installId: null,
    installMode: null,
    librarySkillId: null,
    librarySkillNote: null,
    libraryMatchesContent: null,
    status: 'unmanaged',
    hasLibraryConflict: false,
    gitExcluded: false,
    warnings: [],
    ...overrides,
  };
}

function makeClientView(
  targetId: string,
  entries: ScannedInstalledEntryDto[],
  overrides: Partial<ClientInstalledViewDto> = {},
): ClientInstalledViewDto {
  const isShared = targetId === 'shared';
  return {
    targetId,
    targetKind: isShared ? 'shared' : 'client',
    displayName: DEFAULT_CLIENT_NAMES[targetId] ?? targetId,
    iconId: targetId,
    rootDir: `/mock/${isShared ? '.agents' : `.${targetId}`}/skills`,
    entries,
    ...overrides,
  };
}

function makeClientMeta(
  id: string,
  displayName: string,
  readsGlobalUniversal: boolean,
): SkillClientDto {
  return {
    id,
    targetKind: 'client',
    displayName,
    iconId: id,
    detected: true,
    isCustom: false,
    globalDir: `/mock/.${id}/skills`,
    projectRelDir: `.${id}/skills`,
    defaultGlobalDir: `/mock/.${id}/skills`,
    readsShared: readsGlobalUniversal,
    readsGlobalUniversal,
    hasPathOverride: false,
  };
}

function byAttr(root: MiniElement | null, attr: string, value = 'true'): MiniElement | null {
  return root?.findFirst((el) => el.getAttribute(attr) === value) ?? null;
}

const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

describe('LocalSkillsView deduplication, quiet status, more-menu adopt, and Universal Dir migrations', () => {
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

  it('shows quiet imported checkmark without Not imported badges and puts Import to Library inside ··· menu', async () => {
    const clients: ClientInstalledViewDto[] = [
      makeClientView('shared', [
        makeEntry({
          dirName: 'managed-clean',
          isManaged: true,
          installId: 'inst-clean',
          librarySkillId: 'lib-clean',
          status: 'ok',
        }),
        makeEntry({ dirName: 'direct-folder', path: '/mock/.agents/skills/direct-folder' }),
        makeEntry({
          dirName: 'external-link-skill',
          path: '/mock/.agents/skills/external-link-skill',
          isLink: true,
          linkTarget: 'D:/external/custom-skill',
        }),
      ]),
    ];
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({ clients });
    const adoptSpy = vi
      .spyOn(skillsApi, 'adoptSkills')
      .mockResolvedValue({ adopted: [{ dirName: 'direct-folder' }] as never });

    const { dom, host, render } = mountUi(<LocalSkillsView />);
    await render();

    const managedRow = byAttr(host, 'data-local-skill-card', 'managed-clean');
    expect(byAttr(managedRow, 'data-local-row-imported')?.getAttribute('title')).toBe(
      'Imported into library',
    );
    expect(byAttr(managedRow, 'data-local-row-imported')?.className).not.toContain('border');

    // No row-level Import buttons exist anywhere; unmanaged rows omit gray Not imported text
    const directRow = byAttr(host, 'data-local-skill-card', 'direct-folder');
    expect(directRow?.textContent).not.toContain('Not imported');
    expect(byAttr(directRow, 'data-local-row-cta', 'import')).toBeNull();
    expect(byAttr(directRow, 'data-local-row-imported')).toBeNull();

    // Opening ··· menu -> Import to Library adopts regular folder in 1 step with symlink takeover
    await act(async () => byAttr(directRow, 'data-skill-row-actions-trigger')?.click());
    await act(async () => {
      byAttr(dom.doc.body, 'data-skill-action-item', 'adopt-to-library')?.click();
      await flush();
    });
    expect(byAttr(dom.doc.body, 'data-batch-adopt-modal')).toBeNull();
    expect(adoptSpy).toHaveBeenCalledWith({
      actions: [
        {
          strategy: 'pick_source',
          dirName: 'direct-folder',
          chosenPath: '/mock/.agents/skills/direct-folder',
          variantNote: null,
          syncOthers: false,
          replaceOriginalWithLink: true,
        },
      ],
    });

    // Importing external symlink via ··· opens BatchAdoptModal with link warning checked
    const linkRow = byAttr(host, 'data-local-skill-card', 'external-link-skill');
    await act(async () => byAttr(linkRow, 'data-skill-row-actions-trigger')?.click());
    await act(async () => {
      byAttr(dom.doc.body, 'data-skill-action-item', 'adopt-to-library')?.click();
    });
    const modal = byAttr(dom.doc.body, 'data-batch-adopt-modal');
    expect(modal).not.toBeNull();
    expect(byAttr(modal, 'data-adopt-replace-link')?.getAttribute('aria-checked')).toBe('true');
    expect(byAttr(modal, 'data-adopt-link-warning')).not.toBeNull();
  });

  it('deduplicates identical cross-client copies in All-Clients bulk adopt and batch-migrates cleanly with conflict skip', async () => {
    const clients: ClientInstalledViewDto[] = [
      makeClientView('shared', [
        makeEntry({
          dirName: 'dup-skill',
          path: '/mock/.agents/skills/dup-skill',
          canonicalPath: '/mock/.agents/skills/dup-skill',
          contentHash: 'sha-identical',
        }),
      ]),
      makeClientView('claude-code', [
        makeEntry({
          targetId: 'claude-code',
          targetName: 'Claude Code',
          dirName: 'dup-skill',
          path: '/mock/.claude/skills/dup-skill',
          canonicalPath: '/mock/.claude/skills/dup-skill',
          contentHash: 'sha-identical',
        }),
      ]),
      makeClientView('codex', [
        makeEntry({
          targetId: 'codex',
          targetName: 'Codex',
          dirName: 'dup-skill',
          path: '/mock/.codex/skills/dup-skill',
          canonicalPath: '/mock/.codex/skills/dup-skill',
          contentHash: 'sha-identical',
        }),
        makeEntry({
          targetId: 'codex',
          targetName: 'Codex',
          dirName: 'dup-extra',
          description: 'Companion dup-skill',
          path: '/mock/.codex/skills/dup-extra',
          canonicalPath: '/mock/.codex/skills/dup-extra',
          contentHash: 'sha-extra',
        }),
      ]),
    ];
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({ clients });
    vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({
      targets: [
        makeClientMeta('claude-code', 'Claude Code', false),
        makeClientMeta('codex', 'Codex', true),
      ],
    });
    const adoptSpy = vi.spyOn(skillsApi, 'adoptSkills').mockResolvedValue({ adopted: [] });
    const migrateApiSpy = vi.spyOn(skillsApi, 'migrateSkillToShared').mockResolvedValue({
      outcome: 'migrated',
      sharedPath: '/mock/.agents/skills/dup-extra',
      removedSource: true,
      conflictSameContent: null,
      shadowingClients: [],
    });

    const { dom, host, render } = mountUi(
      <LocalSkillsView activeTargetId={null} searchQuery="dup" />,
    );
    await render();

    // All Clients aggregates the 3 identical dup-skill copies + dup-extra into 2 clean rows
    expect(host.findAll((el) => el.getAttribute('data-local-skill-card') !== null)).toHaveLength(2);

    await act(async () => byAttr(host, 'data-local-bulk-toggle')?.click());
    await act(async () => byAttr(host, 'data-local-select-all')?.click());

    expect(byAttr(host, 'data-bulk-selected-count', '2')?.textContent).toContain('2 selected');
    expect(byAttr(host, 'data-local-bulk-adopt-btn')?.textContent).toBe('Import to library (2)');

    // Batch Adopt receives all 4 underlying entries and deduplicates to 2 groups
    await act(async () => byAttr(host, 'data-local-bulk-adopt-btn')?.click());
    const modal = byAttr(dom.doc.body, 'data-batch-adopt-modal');
    expect(modal).not.toBeNull();
    expect(byAttr(modal, 'data-adopt-dedup-note')?.textContent).toContain('4');
    expect(byAttr(modal, 'data-adopt-dedup-note')?.textContent).toContain('2');
    expect(modal?.findAll((el) => el.hasAttribute('data-adopt-candidate-row'))).toHaveLength(2);

    await act(async () => {
      byAttr(modal, 'data-adopt-submit')?.click();
      await flush();
    });
    expect(adoptSpy).toHaveBeenCalledWith({
      actions: [
        {
          strategy: 'pick_source',
          dirName: 'dup-skill',
          chosenPath: '/mock/.agents/skills/dup-skill',
          variantNote: null,
          syncOthers: false,
          replaceOriginalWithLink: false,
        },
        {
          strategy: 'pick_source',
          dirName: 'dup-extra',
          chosenPath: '/mock/.codex/skills/dup-extra',
          variantNote: null,
          syncOthers: false,
          replaceOriginalWithLink: false,
        },
      ],
    });

    // Re-enter bulk mode and run Batch Migrate to Universal Dir via default API adapter
    await act(async () => byAttr(host, 'data-local-bulk-toggle')?.click());
    await act(async () => byAttr(host, 'data-local-select-all')?.click());
    await act(async () => {
      byAttr(host, 'data-local-bulk-migrate-btn')?.click();
      await flush();
    });
    const batchMigrateModal = byAttr(dom.doc.body, 'data-batch-migrate-modal');
    expect(batchMigrateModal).not.toBeNull();
    await act(async () => {
      byAttr(batchMigrateModal, 'data-batch-migrate-confirm')?.click();
      await flush();
    });
    expect(migrateApiSpy).toHaveBeenCalledWith({
      sourceTargetId: 'codex',
      dirPath: '/mock/.codex/skills/dup-extra',
      skillId: null,
      removeSource: true,
      forceOverwrite: false,
    });
  });

  it('gates migrate-to-shared visibility and runs supported, unsupported two-choice, and conflict flows', async () => {
    const clients: ClientInstalledViewDto[] = [
      makeClientView('shared', [makeEntry({ dirName: 'in-shared' })]),
      makeClientView(
        'zed',
        [makeEntry({ targetId: 'zed', targetName: 'Zed', dirName: 'in-zed-alias' })],
        { rootDir: '/mock/.agents/skills', dirLinkStatus: 'shared_alias' },
      ),
      makeClientView('cursor', [
        makeEntry({ targetId: 'cursor', targetName: 'Cursor', dirName: 'cursor-skill' }),
      ]),
      makeClientView('claude-code', [
        makeEntry({ targetId: 'claude-code', targetName: 'Claude Code', dirName: 'claude-skill' }),
        makeEntry({
          targetId: 'claude-code',
          targetName: 'Claude Code',
          dirName: 'dangling-skill',
          isLink: true,
          isDanglingLink: true,
          linkTarget: '/missing/target',
        }),
      ]),
    ];
    vi.spyOn(skillsApi, 'listInstalledSkillClients').mockResolvedValue({ clients });
    vi.spyOn(skillsApi, 'listSkillClients').mockResolvedValue({
      targets: [
        makeClientMeta('cursor', 'Cursor', true),
        makeClientMeta('claude-code', 'Claude Code', false),
      ],
    });
    const onMigrateToShared = vi
      .fn<(req: MigrateSkillToSharedRequest) => Promise<MigrateSkillToSharedResult>>()
      .mockResolvedValueOnce({ outcome: 'migrated' })
      .mockResolvedValueOnce({ outcome: 'migrated' })
      .mockResolvedValueOnce({ outcome: 'conflict', conflictExistingFileCount: 2 })
      .mockResolvedValueOnce({ outcome: 'migrated' });

    const { dom, host, render } = mountUi(
      <LocalSkillsView
        activeTargetId={ALL_LOCAL_CLIENTS_TARGET_ID}
        onMigrateToShared={onMigrateToShared}
      />,
    );
    await render();

    const openMigrateModalFor = async (dirName: string) => {
      const row = byAttr(host, 'data-local-skill-card', dirName);
      const trigger = byAttr(row, 'data-skill-row-actions-trigger');
      await act(async () => trigger?.click());
      const menu = byAttr(dom.doc.body, 'data-skill-row-actions-menu');
      const migrateItem = byAttr(menu, 'data-skill-action-item', 'migrate-to-shared');
      if (!migrateItem) {
        await act(async () => trigger?.click());
        return null;
      }
      await act(async () => {
        migrateItem.click();
        await flush();
      });
      return byAttr(dom.doc.body, 'data-migrate-shared-modal');
    };

    expect(await openMigrateModalFor('in-shared')).toBeNull();
    expect(await openMigrateModalFor('in-zed-alias')).toBeNull();
    expect(await openMigrateModalFor('dangling-skill')).toBeNull();

    const clickEl = (el: MiniElement | null) =>
      act(async () => {
        el?.click();
        await flush();
      });

    // Cursor (readsGlobalUniversal: true) -> standard confirm with cleanup checkbox default checked
    const modal1 = await openMigrateModalFor('cursor-skill');
    expect(byAttr(modal1, 'data-migrate-confirm-supported')).not.toBeNull();
    expect(byAttr(modal1, 'data-migrate-remove-source')?.getAttribute('aria-checked')).toBe('true');
    expect(byAttr(modal1, 'data-migrate-unsupported-warning')).toBeNull();
    await clickEl(byAttr(modal1, 'data-migrate-confirm-supported'));
    expect(onMigrateToShared).toHaveBeenNthCalledWith(1, {
      sourcePath: '/mock/cursor/skills/cursor-skill',
      targetKind: 'client',
      targetId: 'cursor',
      dirName: 'cursor-skill',
      removeSource: true,
      forceOverwrite: false,
      isManaged: false,
      installId: null,
      librarySkillId: undefined,
    });

    // Claude Code (readsGlobalUniversal: false) -> Keep Source vs Move & Remove with conflict overwrite
    const modal2 = await openMigrateModalFor('claude-skill');
    expect(byAttr(modal2, 'data-migrate-unsupported-warning')).not.toBeNull();
    await clickEl(byAttr(modal2, 'data-migrate-keep-source'));
    expect(onMigrateToShared).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        targetId: 'claude-code',
        removeSource: false,
        forceOverwrite: false,
      }),
    );

    await openMigrateModalFor('claude-skill');
    await clickEl(byAttr(dom.doc.body, 'data-migrate-move-remove'));
    expect(byAttr(dom.doc.body, 'data-migrate-conflict-banner')).not.toBeNull();
    await clickEl(byAttr(dom.doc.body, 'data-migrate-conflict-confirm'));
    expect(onMigrateToShared).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        targetId: 'claude-code',
        removeSource: true,
        forceOverwrite: true,
      }),
    );
  });

  it('omits librarySkillId in MigrateToSharedModal and BatchMigrateToSharedModal for diverged conflict/stale entries', async () => {
    const cursor = makeClientView('cursor', []);
    const onSubmit = vi
      .fn<(req: MigrateSkillToSharedRequest) => Promise<MigrateSkillToSharedResult>>()
      .mockResolvedValue({ outcome: 'migrated' });
    const mk = (dirName: string, status: string, matches: boolean, managed = false) =>
      makeEntry({
        targetId: 'cursor',
        dirName,
        isManaged: managed,
        installId: managed ? `i-${dirName}` : null,
        librarySkillId: `lib-${dirName}`,
        libraryMatchesContent: matches,
        hasLibraryConflict: status === 'conflict',
        status,
      });
    const click = (attr: string) =>
      act(async () => {
        byAttr(host, attr)?.click();
        await flush();
      });

    const conflict = mk('c', 'conflict', false);
    const { host, render } = mountUi(
      <MigrateToSharedModal
        open
        onOpenChange={vi.fn()}
        target={{
          entry: conflict,
          client: cursor,
          clientLabel: 'Cursor',
          readsGlobalUniversal: true,
        }}
        onSubmitMigration={onSubmit}
      />,
    );
    await render();
    await click('data-migrate-confirm-supported');

    const unit = (entry: ScannedInstalledEntryDto) => ({
      dirName: entry.dirName,
      title: entry.dirName,
      primarySource: {
        client: cursor,
        entry,
        clientLabel: 'Cursor',
        isShared: false,
        readsGlobalUniversal: true,
      },
      extraSupportedCopies: [],
      hasUniversalIdentical: false,
      supportedLabels: ['Cursor'],
      unsupportedLabels: [],
      shadowingLabels: [],
    });
    const plan: BatchMigratePlan = {
      totalSelected: 2,
      movable: [unit(mk('s', 'stale', false, true)), unit(mk('k', 'ok', true, true))],
      skippedConflictNames: [],
      skippedAlreadyCleanCount: 0,
      skippedDanglingCount: 0,
      supportedClientLabels: ['Cursor'],
      unsupportedClientLabels: [],
      shadowingClientLabels: [],
    };
    await render(
      <BatchMigrateToSharedModal
        open
        onOpenChange={vi.fn()}
        plan={plan}
        onSubmitMigration={onSubmit}
      />,
    );
    await click('data-batch-migrate-confirm');

    expect(onSubmit).toHaveBeenCalledTimes(3);
    expect(onSubmit.mock.calls[0]?.[0].librarySkillId).toBeUndefined();
    expect(onSubmit.mock.calls[1]?.[0].librarySkillId).toBeUndefined();
    expect(onSubmit.mock.calls[2]?.[0].librarySkillId).toBe('lib-k');
  });
});
