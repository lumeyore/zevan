import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type { ClientInstalledViewDto, ScannedInstalledEntryDto } from '@/lib/skills-api';
import * as skillsApi from '@/lib/skills-api';
import { ToastHost } from '@/lib/toast';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import {
  type AggregatedSkillLocation,
  BatchAdoptModal,
  BatchMigrateToSharedModal,
  buildBatchMigratePlan,
  LocalCompareBranchesModal,
  LocalMultiRemoveModal,
  type MigrateSkillToSharedRequest,
  type MigrateSkillToSharedResult,
  MigrateToSharedModal,
} from './index';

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
    id,
    checked,
    disabled,
    onCheckedChange,
    ...rest
  }: {
    id?: string;
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (next: boolean) => void;
    [key: string]: unknown;
  }) =>
    createElement('button', {
      id,
      type: 'button',
      role: 'checkbox',
      'aria-checked': checked ? 'true' : 'false',
      disabled,
      ...rest,
      onClick: () => onCheckedChange?.(!checked),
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
    contentHash: overrides.contentHash ?? 'hash-1',
    fileCount: overrides.fileCount ?? 2,
    totalBytes: overrides.totalBytes ?? 600,
    mtimeSecs: overrides.mtimeSecs ?? 1700000000,
    updatedAt: overrides.updatedAt ?? '2026-06-01T12:00:00Z',
    isManaged: overrides.isManaged ?? false,
    installId: overrides.installId ?? null,
    installMode: overrides.installMode ?? null,
    librarySkillId: overrides.librarySkillId ?? null,
    librarySkillNote: overrides.librarySkillNote ?? null,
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
): ClientInstalledViewDto {
  return {
    targetId,
    targetKind: targetId === 'shared' ? 'shared' : 'client',
    displayName,
    iconId: targetId,
    rootDir: `/mock/${targetId}/skills`,
    entries,
  };
}

function byAttr(root: MiniElement | null, attr: string, value = 'true'): MiniElement | null {
  return root?.findFirst((el) => el.getAttribute(attr) === value) ?? null;
}

const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

describe('LocalSkillModals: multi-remove, migrate-to-shared, batch-migrate, and branch compare', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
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

  it('LocalMultiRemoveModal defaults non-universal copies checked, disables confirm at 0 checked, and removes only checked locations', async () => {
    const sharedClient = makeClient('shared', 'Shared Directory');
    const cursorClient = makeClient('cursor', 'Cursor');
    const claudeClient = makeClient('claude-code', 'Claude Code');

    const locations: AggregatedSkillLocation[] = [
      {
        client: sharedClient,
        entry: makeEntry({
          dirName: 'multi-tool',
          targetId: 'shared',
          isManaged: true,
          librarySkillId: 'lib-multi',
          status: 'ok',
        }),
        clientLabel: 'Shared Directory',
        isShared: true,
        readsGlobalUniversal: true,
      },
      {
        client: cursorClient,
        entry: makeEntry({
          dirName: 'multi-tool',
          targetId: 'cursor',
          path: '/mock/.cursor/skills/multi-tool',
          isManaged: false,
          status: 'unmanaged',
        }),
        clientLabel: 'Cursor',
        isShared: false,
        readsGlobalUniversal: true,
      },
      {
        client: claudeClient,
        entry: makeEntry({
          dirName: 'multi-tool',
          targetId: 'claude-code',
          path: '/mock/.claude/skills/multi-tool',
          isManaged: true,
          librarySkillId: 'lib-multi',
          status: 'ok',
        }),
        clientLabel: 'Claude Code',
        isShared: false,
        readsGlobalUniversal: false,
      },
    ];

    const uninstallSpy = vi.spyOn(skillsApi, 'uninstallSkill').mockResolvedValue({ ok: true });
    const removeUnmanagedSpy = vi
      .spyOn(skillsApi, 'removeUnmanagedSkill')
      .mockResolvedValue({ ok: true });
    const onRemoved = vi.fn();

    const { host, render } = mountUi(
      <LocalMultiRemoveModal
        open
        onOpenChange={vi.fn()}
        target={{ title: 'multi-tool', locations }}
        onRemoved={onRemoved}
      />,
    );
    await render();

    // Shared Directory defaults unchecked while client copies default checked
    expect(byAttr(host, 'data-multi-remove-checkbox', 'shared')?.getAttribute('aria-checked')).toBe(
      'false',
    );
    expect(byAttr(host, 'data-multi-remove-checkbox', 'cursor')?.getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(
      byAttr(host, 'data-multi-remove-checkbox', 'claude-code')?.getAttribute('aria-checked'),
    ).toBe('true');

    // Unchecking Claude leaves only Cursor -> uncheck Cursor too disables confirm button
    await act(async () => byAttr(host, 'data-multi-remove-checkbox', 'claude-code')?.click());
    await act(async () => byAttr(host, 'data-multi-remove-checkbox', 'cursor')?.click());
    expect(byAttr(host, 'data-multi-remove-confirm')?.getAttribute('disabled')).toBe('');

    // Re-check Cursor only -> confirming removes ONLY Cursor and leaves Shared & Claude intact
    await act(async () => byAttr(host, 'data-multi-remove-checkbox', 'cursor')?.click());
    await act(async () => {
      byAttr(host, 'data-multi-remove-confirm')?.click();
      await flush();
    });

    expect(removeUnmanagedSpy).toHaveBeenCalledTimes(1);
    expect(removeUnmanagedSpy).toHaveBeenCalledWith({ dir: '/mock/.cursor/skills/multi-tool' });
    expect(uninstallSpy).not.toHaveBeenCalled();
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  it('MigrateToSharedModal supports cleanup checkbox toggle, pre-confirm shadowing banner, and post-migrate shadowing toast', async () => {
    const cursorClient = makeClient('cursor', 'Cursor');
    const cursorEntry = makeEntry({ dirName: 'shadow-skill', targetId: 'cursor' });
    const onSubmitMigration = vi
      .fn<(req: MigrateSkillToSharedRequest) => Promise<MigrateSkillToSharedResult>>()
      .mockResolvedValue({
        outcome: 'migrated',
        shadowingClients: ['Codex'],
      });
    const onOpenChange = vi.fn();

    const { dom, host, render } = mountUi(
      <MigrateToSharedModal
        open
        onOpenChange={onOpenChange}
        sharedDir="/mock/.agents/skills"
        target={{
          entry: cursorEntry,
          client: cursorClient,
          clientLabel: 'Cursor',
          readsGlobalUniversal: true,
          shadowingClientLabels: ['Codex'],
        }}
        onSubmitMigration={onSubmitMigration}
      />,
    );
    await render();

    expect(byAttr(host, 'data-migrate-shadowing-warning')?.textContent).toContain('Codex');
    const removeSourceCb = byAttr(host, 'data-migrate-remove-source');
    expect(removeSourceCb?.getAttribute('aria-checked')).toBe('true');

    // Toggle cleanup checkbox off -> submits removeSource: false and displays backend shadowing toast
    await act(async () => removeSourceCb?.click());
    await act(async () => {
      byAttr(host, 'data-migrate-confirm-supported')?.click();
      await flush();
    });

    expect(onSubmitMigration).toHaveBeenCalledWith(
      expect.objectContaining({
        targetId: 'cursor',
        removeSource: false,
        forceOverwrite: false,
      }),
    );
    expect(dom.doc.body.textContent).toContain('Codex');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('BatchMigrateToSharedModal skips diff conflicts, toggles supported cleanup, warns unsupported, and executes sequentially', async () => {
    const shared = makeClient('shared', 'Shared Directory');
    const cursor = makeClient('cursor', 'Cursor', [
      makeEntry({ targetId: 'cursor', dirName: 'alpha', contentHash: 'h-a' }),
      makeEntry({ targetId: 'cursor', dirName: 'conflict-x', contentHash: 'h-x1' }),
    ]);
    const claude = makeClient('claude-code', 'Claude Code', [
      makeEntry({ targetId: 'claude-code', dirName: 'beta', contentHash: 'h-b' }),
      makeEntry({ targetId: 'claude-code', dirName: 'conflict-x', contentHash: 'h-x2' }),
    ]);

    const plan = buildBatchMigratePlan({
      isAllClients: true,
      selectedGroups: [
        {
          key: 'alpha',
          dirName: 'alpha',
          title: 'alpha',
          description: '',
          kind: 'single',
          locations: [
            {
              client: cursor,
              entry: cursor.entries[0],
              clientLabel: 'Cursor',
              isShared: false,
              readsGlobalUniversal: true,
            },
          ],
          primary: {
            client: cursor,
            entry: cursor.entries[0],
            clientLabel: 'Cursor',
            isShared: false,
            readsGlobalUniversal: true,
          },
          inLibrary: false,
          distinctVersionCount: 1,
          librarySkillId: null,
          librarySkillNote: null,
          hasUniversalLocation: false,
        },
        {
          key: 'beta',
          dirName: 'beta',
          title: 'beta',
          description: '',
          kind: 'single',
          locations: [
            {
              client: claude,
              entry: claude.entries[0],
              clientLabel: 'Claude Code',
              isShared: false,
              readsGlobalUniversal: false,
            },
          ],
          primary: {
            client: claude,
            entry: claude.entries[0],
            clientLabel: 'Claude Code',
            isShared: false,
            readsGlobalUniversal: false,
          },
          inLibrary: false,
          distinctVersionCount: 1,
          librarySkillId: null,
          librarySkillNote: null,
          hasUniversalLocation: false,
        },
        {
          key: 'conflict-x',
          dirName: 'conflict-x',
          title: 'conflict-x',
          description: '',
          kind: 'diff_versions',
          locations: [
            {
              client: cursor,
              entry: cursor.entries[1],
              clientLabel: 'Cursor',
              isShared: false,
              readsGlobalUniversal: true,
            },
            {
              client: claude,
              entry: claude.entries[1],
              clientLabel: 'Claude Code',
              isShared: false,
              readsGlobalUniversal: false,
            },
          ],
          primary: {
            client: cursor,
            entry: cursor.entries[1],
            clientLabel: 'Cursor',
            isShared: false,
            readsGlobalUniversal: true,
          },
          inLibrary: false,
          distinctVersionCount: 2,
          librarySkillId: null,
          librarySkillNote: null,
          hasUniversalLocation: false,
        },
      ],
      selectedItems: [],
      allClients: [shared, cursor, claude],
      sharedClient: shared,
      getClientLabel: (c) => c.displayName,
    });

    const onSubmitMigration = vi
      .fn<(req: MigrateSkillToSharedRequest) => Promise<MigrateSkillToSharedResult>>()
      .mockResolvedValue({ outcome: 'migrated' });
    const onMigrated = vi.fn();

    const { host, render } = mountUi(
      <BatchMigrateToSharedModal
        open
        onOpenChange={vi.fn()}
        plan={plan}
        sharedDir="/mock/.agents/skills"
        onSubmitMigration={onSubmitMigration}
        onMigrated={onMigrated}
      />,
    );
    await render();

    expect(byAttr(host, 'data-batch-migrate-conflicts')?.textContent).toContain('conflict-x');
    expect(byAttr(host, 'data-batch-migrate-unsupported')?.textContent).toContain('Claude Code');
    expect(byAttr(host, 'data-batch-migrate-clean-supported')?.getAttribute('aria-checked')).toBe(
      'true',
    );

    await act(async () => {
      byAttr(host, 'data-batch-migrate-confirm')?.click();
      await flush();
    });

    expect(onSubmitMigration).toHaveBeenCalledTimes(2);
    expect(onSubmitMigration).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ dirName: 'alpha', targetId: 'cursor', removeSource: true }),
    );
    expect(onSubmitMigration).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ dirName: 'beta', targetId: 'claude-code', removeSource: false }),
    );
    expect(onMigrated).toHaveBeenCalledTimes(1);

    const primary = plan.movable[0];
    const extra = {
      ...primary.primarySource,
      entry: makeEntry({ targetId: 'codex', dirName: 'alpha' }),
    };
    const duplicate = { ...primary, hasUniversalIdentical: true, extraSupportedCopies: [extra] };
    await render(
      <BatchMigrateToSharedModal
        open
        onOpenChange={vi.fn()}
        plan={{ ...plan, movable: [duplicate] }}
        onSubmitMigration={onSubmitMigration}
      />,
    );
    await act(async () => {
      byAttr(host, 'data-batch-migrate-confirm')?.click();
      await flush();
    });
    const requests = onSubmitMigration.mock.calls.slice(2).map(([req]) => req);
    expect(requests.map((r) => r.targetId)).toEqual(['cursor', 'codex']);
    for (const req of requests)
      expect(req).toMatchObject({ cleanupOnly: true, removeSource: true, forceOverwrite: false });
  });

  it('LocalCompareBranchesModal diffs two paths via compareSkillDirs and BatchAdoptModal shows skipped conflict notice', async () => {
    const compareSpy = vi.spyOn(skillsApi, 'compareSkillDirs').mockResolvedValue({
      leftPath: '/mock/cursor/skills/diff-tool',
      rightPath: '/mock/claude-code/skills/diff-tool',
      leftRawHash: 'a1',
      rightRawHash: 'b2',
      leftSemanticHash: 'sa1',
      rightSemanticHash: 'sb2',
      isSemanticallyEquivalent: false,
      hasFoldedMetadataDiffs: false,
      metadataOnlyDiffs: [],
      contentDiffs: [
        {
          relPath: 'SKILL.md',
          status: 'modified',
          isBinary: false,
          addedLines: 1,
          removedLines: 1,
          unifiedDiff: '@@ -1,1 +1,1 @@\n-old line\n+new line\n',
        },
      ],
    });
    const onImportLocation = vi.fn();
    const leftClient = makeClient('cursor', 'Cursor');
    const rightClient = makeClient('claude-code', 'Claude Code');

    const { host, render } = mountUi(
      <>
        <LocalCompareBranchesModal
          open
          onOpenChange={vi.fn()}
          target={{
            title: 'diff-tool',
            left: {
              client: leftClient,
              entry: makeEntry({
                targetId: 'cursor',
                dirName: 'diff-tool',
                path: '/mock/cursor/skills/diff-tool',
              }),
              clientLabel: 'Cursor',
              isShared: false,
              readsGlobalUniversal: true,
            },
            right: {
              client: rightClient,
              entry: makeEntry({
                targetId: 'claude-code',
                dirName: 'diff-tool',
                path: '/mock/claude-code/skills/diff-tool',
              }),
              clientLabel: 'Claude Code',
              isShared: false,
              readsGlobalUniversal: false,
            },
          }}
          onImportLocation={onImportLocation}
        />
        <BatchAdoptModal
          open
          onOpenChange={vi.fn()}
          candidates={[
            {
              entry: makeEntry({ dirName: 'clean-a' }),
              sourceName: 'Shared Directory',
            },
          ]}
          skippedConflictNames={['diff-tool']}
        />
      </>,
    );
    await render();

    expect(compareSpy).toHaveBeenCalledWith(
      {
        leftPath: '/mock/cursor/skills/diff-tool',
        rightPath: '/mock/claude-code/skills/diff-tool',
      },
      expect.any(Object),
    );
    expect(host.textContent).toContain('old line');
    expect(host.textContent).toContain('new line');
    expect(byAttr(host, 'data-adopt-skipped-conflicts')?.textContent).toContain('diff-tool');

    await act(async () => {
      byAttr(host, 'data-compare-import-side', 'right')?.click();
      await flush();
    });
    expect(onImportLocation).toHaveBeenCalledWith(
      expect.objectContaining({ clientLabel: 'Claude Code' }),
    );
  });
});
