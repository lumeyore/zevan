import { describe, expect, it } from 'vitest';
import type {
  ClientInstalledViewDto,
  ScannedInstalledEntryDto,
  SkillClientDto,
} from '@/lib/skills-api';
import {
  ALL_LOCAL_CLIENTS_TARGET_ID,
  aggregateLocalSkillGroups,
  buildBatchMigratePlan,
  buildSkillGroupKey,
  deriveLocalScopeViewState,
  findShadowingClientLabels,
  hasBranchLibraryDiff,
  isBranchMatchingLibrary,
  matchesAggregatedSkillGroup,
  resolveCompareContextForGroup,
  resolveMigratableLocationForGroup,
  resolveTwoDifferingBranches,
} from './index';

function makeEntry(overrides: Partial<ScannedInstalledEntryDto> = {}): ScannedInstalledEntryDto {
  const dirName = overrides.dirName ?? 'demo-skill';
  const targetId = overrides.targetId ?? 'shared';
  const targetKind = overrides.targetKind ?? (targetId === 'shared' ? 'shared' : 'client');
  return {
    dirName,
    displayName: overrides.displayName ?? dirName,
    description: overrides.description ?? 'Demo description',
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
    contentHash: overrides.contentHash ?? 'hash-a',
    fileCount: overrides.fileCount ?? 2,
    totalBytes: overrides.totalBytes ?? 500,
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
  entries: ScannedInstalledEntryDto[],
  overrides: Partial<ClientInstalledViewDto> = {},
): ClientInstalledViewDto {
  const isShared = targetId === 'shared';
  return {
    targetId,
    targetKind: isShared ? 'shared' : 'client',
    displayName: overrides.displayName ?? (isShared ? 'Shared Directory' : targetId),
    iconId: overrides.iconId ?? targetId,
    rootDir: overrides.rootDir ?? `/mock/${targetId}/skills`,
    entries,
    ...overrides,
  };
}

function makeMeta(id: string, readsGlobalUniversal: boolean): SkillClientDto {
  return {
    id,
    targetKind: 'client',
    displayName: id,
    iconId: id,
    detected: true,
    isCustom: true,
    globalDir: `/mock/${id}/skills`,
    projectRelDir: `.${id}/skills`,
    defaultGlobalDir: `/mock/${id}/skills`,
    readsShared: readsGlobalUniversal,
    readsGlobalUniversal,
    hasPathOverride: false,
  };
}

describe('local-skill-aggregation unit suite', () => {
  it('classifies same_source, identical_copies, diff_versions, and single locations accurately', () => {
    const orderedClients: ClientInstalledViewDto[] = [
      makeClient('shared', [
        makeEntry({
          dirName: 'linked-skill',
          path: '/mock/.agents/skills/linked-skill',
          canonicalPath: 'D:\\Store\\linked-skill\\',
          contentHash: 'h1',
        }),
        makeEntry({
          dirName: 'solo-skill',
          canonicalPath: '/mock/.agents/skills/solo-skill',
          contentHash: 'h-solo',
        }),
      ]),
      makeClient('cursor', [
        makeEntry({
          targetId: 'cursor',
          dirName: 'linked-skill',
          path: '/mock/.cursor/skills/linked-skill',
          canonicalPath: 'd:/store/linked-skill',
          contentHash: 'h1',
        }),
        makeEntry({
          targetId: 'cursor',
          dirName: 'copied-skill',
          path: '/mock/.cursor/skills/copied-skill',
          canonicalPath: '/mock/.cursor/skills/copied-skill',
          contentHash: 'h-same',
        }),
        makeEntry({
          targetId: 'cursor',
          dirName: 'diverged-skill',
          path: '/mock/.cursor/skills/diverged-skill',
          canonicalPath: '/mock/.cursor/skills/diverged-skill',
          contentHash: 'h-v1',
          isManaged: true,
          installId: 'inst-v1',
          librarySkillId: 'lib-div',
          libraryMatchesContent: true,
          status: 'ok',
        }),
      ]),
      makeClient('claude-code', [
        makeEntry({
          targetId: 'claude-code',
          dirName: 'copied-skill',
          path: '/mock/.claude/skills/copied-skill',
          canonicalPath: '/mock/.claude/skills/copied-skill',
          contentHash: 'h-same',
        }),
        makeEntry({
          targetId: 'claude-code',
          dirName: 'diverged-skill',
          path: '/mock/.claude/skills/diverged-skill',
          canonicalPath: '/mock/.claude/skills/diverged-skill',
          contentHash: 'h-v2',
          libraryMatchesContent: false,
          status: 'unmanaged',
        }),
      ]),
    ];

    const groups = aggregateLocalSkillGroups({
      orderedClients,
      sharedClient: orderedClients[0],
      getClientLabel: (c) => c.displayName,
    });

    const byKey = new Map(groups.map((g) => [g.key, g]));
    expect(byKey.get('linked-skill')?.kind).toBe('same_source');
    expect(byKey.get('solo-skill')?.kind).toBe('single');
    expect(byKey.get('copied-skill')?.kind).toBe('identical_copies');
    expect(byKey.get('diverged-skill')?.kind).toBe('diff_versions');
    expect(byKey.get('diverged-skill')?.distinctVersionCount).toBe(2);
    expect(byKey.get('diverged-skill')?.inLibrary).toBe(false);

    const diffGroup = byKey.get('diverged-skill');
    expect(diffGroup).toBeDefined();
    if (!diffGroup) return;
    expect(isBranchMatchingLibrary(diffGroup.locations[0].entry)).toBe(true);
    expect(isBranchMatchingLibrary(diffGroup.locations[1].entry)).toBe(false);
    expect(hasBranchLibraryDiff(diffGroup.locations[1].entry, diffGroup.librarySkillId)).toBe(true);

    const compareCtx = resolveCompareContextForGroup(diffGroup);
    expect(compareCtx?.client.targetId).toBe('claude-code');
    expect(compareCtx?.entry.librarySkillId).toBe('lib-div');

    const pair = resolveTwoDifferingBranches(diffGroup);
    expect(pair?.map((loc) => loc.client.targetId)).toEqual(['cursor', 'claude-code']);
  });

  it('groups alias targets pointing to Universal Dir as same_source while blocking duplicate migration', () => {
    const shared = makeClient('shared', [
      makeEntry({
        dirName: 'alpha',
        path: '/mock/.agents/skills/alpha',
        canonicalPath: '/mock/.agents/skills/alpha',
      }),
    ]);
    const zedAlias = makeClient(
      'zed',
      [
        makeEntry({
          targetId: 'zed',
          dirName: 'alpha',
          path: '/mock/.agents/skills/alpha',
          canonicalPath: '/mock/.agents/skills/alpha',
        }),
      ],
      { rootDir: '/mock/.agents/skills', dirLinkStatus: 'shared_alias' },
    );

    const groups = aggregateLocalSkillGroups({
      orderedClients: [shared, zedAlias],
      sharedClient: shared,
      getClientLabel: (c) => c.displayName,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.locations).toHaveLength(2);
    expect(groups[0]?.kind).toBe('same_source');
    expect(resolveMigratableLocationForGroup(groups[0], shared)).toBeNull();
  });

  it('detects shadowing universal-reading clients holding differing content copies', () => {
    const cursorEntry = makeEntry({
      targetId: 'cursor',
      dirName: 'my-skill',
      contentHash: 'hash-new',
    });
    const cursor = makeClient('cursor', [cursorEntry], { displayName: 'Cursor' });
    const codexSame = makeClient(
      'codex',
      [makeEntry({ targetId: 'codex', dirName: 'my-skill', contentHash: 'hash-new' })],
      { displayName: 'Codex' },
    );
    const geminiDiff = makeClient(
      'gemini-cli',
      [makeEntry({ targetId: 'gemini-cli', dirName: 'my-skill', contentHash: 'hash-old' })],
      { displayName: 'Gemini CLI' },
    );
    const claudeDiffNonUniversal = makeClient(
      'claude-code',
      [makeEntry({ targetId: 'claude-code', dirName: 'my-skill', contentHash: 'hash-claude' })],
      { displayName: 'Claude Code' },
    );
    const customUniversalDiff = makeClient(
      'custom-agent',
      [makeEntry({ targetId: 'custom-agent', dirName: 'my-skill', contentHash: 'hash-custom' })],
      { displayName: 'Custom Agent', targetKind: 'custom' },
    );
    const metadataMap = new Map<string, SkillClientDto>([
      ['custom-agent', makeMeta('custom-agent', true)],
    ]);

    const shadowing = findShadowingClientLabels({
      targetEntry: cursorEntry,
      targetClient: cursor,
      allClients: [cursor, codexSame, geminiDiff, claudeDiffNonUniversal, customUniversalDiff],
      sharedClient: null,
      getClientLabel: (c) => c.displayName,
      metadataMap,
    });

    expect(shadowing).toEqual(['Gemini CLI', 'Custom Agent']);
  });

  it('builds safe BatchMigratePlan skipping diff_versions conflicts and separating supported vs unsupported', () => {
    const shared = makeClient('shared', [
      makeEntry({
        dirName: 'already-in-universal',
        canonicalPath: '/mock/.agents/skills/already-in-universal',
        contentHash: 'h-u',
      }),
    ]);
    const cursor = makeClient(
      'cursor',
      [
        makeEntry({
          targetId: 'cursor',
          dirName: 'already-in-universal',
          canonicalPath: '/mock/.cursor/skills/already-in-universal',
          contentHash: 'h-u',
        }),
        makeEntry({
          targetId: 'cursor',
          dirName: 'clean-move',
          canonicalPath: '/mock/.cursor/skills/clean-move',
          contentHash: 'h-cm',
        }),
        makeEntry({
          targetId: 'cursor',
          dirName: 'conflict-skill',
          canonicalPath: '/mock/.cursor/skills/conflict-skill',
          contentHash: 'h-c1',
        }),
      ],
      { displayName: 'Cursor' },
    );
    const claude = makeClient(
      'claude-code',
      [
        makeEntry({
          targetId: 'claude-code',
          dirName: 'claude-only',
          canonicalPath: '/mock/.claude/skills/claude-only',
          contentHash: 'h-co',
        }),
        makeEntry({
          targetId: 'claude-code',
          dirName: 'conflict-skill',
          canonicalPath: '/mock/.claude/skills/conflict-skill',
          contentHash: 'h-c2',
        }),
      ],
      { displayName: 'Claude Code' },
    );

    const groups = aggregateLocalSkillGroups({
      orderedClients: [shared, cursor, claude],
      sharedClient: shared,
      getClientLabel: (c) => c.displayName,
    });

    const plan = buildBatchMigratePlan({
      isAllClients: true,
      selectedGroups: groups,
      selectedItems: [],
      allClients: [shared, cursor, claude],
      sharedClient: shared,
      getClientLabel: (c) => c.displayName,
    });

    expect(plan.totalSelected).toBe(4);
    expect(plan.skippedConflictNames).toEqual(['conflict-skill']);
    expect(plan.movable.map((m) => m.dirName)).toEqual([
      'already-in-universal',
      'clean-move',
      'claude-only',
    ]);
    expect(plan.movable[0]?.hasUniversalIdentical).toBe(true);
    expect(plan.supportedClientLabels).toEqual(['Cursor']);
    expect(plan.unsupportedClientLabels).toEqual(['Claude Code']);
  });

  it('derives All-Clients deduplicated counts and strictly isolates single-client view without mixing Shared Dir', () => {
    const shared = makeClient('shared', [
      makeEntry({ dirName: 'shared-and-cursor', contentHash: 'same-hash' }),
    ]);
    const cursor = makeClient('cursor', [
      makeEntry({ targetId: 'cursor', dirName: 'shared-and-cursor', contentHash: 'same-hash' }),
      makeEntry({ targetId: 'cursor', dirName: 'cursor-local', contentHash: 'h-local' }),
    ]);

    const allState = deriveLocalScopeViewState({
      clients: [shared, cursor],
      sharedClient: shared,
      otherClients: [cursor],
      activeTargetId: ALL_LOCAL_CLIENTS_TARGET_ID,
      trimmedQuery: '',
      filter: 'all',
      getClientLabel: (c) => c.displayName,
    });

    expect(allState.isAllClients).toBe(true);
    expect(allState.allUniqueTotalCount).toBe(2);
    expect(allState.visibleGroups).toHaveLength(2);
    expect(allState.sharedSkillKeys.has(buildSkillGroupKey(shared.entries[0]))).toBe(true);

    const cursorState = deriveLocalScopeViewState({
      clients: [shared, cursor],
      sharedClient: shared,
      otherClients: [cursor],
      activeTargetId: 'cursor',
      trimmedQuery: 'cursor',
      filter: 'all',
      getClientLabel: (c) => c.displayName,
    });

    expect(cursorState.isAllClients).toBe(false);
    expect(cursorState.activeClient?.targetId).toBe('cursor');
    expect(cursorState.visibleItems.map((i) => i.entry.dirName)).toEqual([
      'shared-and-cursor',
      'cursor-local',
    ]);
    expect(matchesAggregatedSkillGroup(allState.visibleGroups[0], 'shared', 'all')).toBe(true);
  });

  it('skips diverged-from-library conflict and stale entries safely in buildBatchMigratePlan', () => {
    const shared = makeClient('shared', []);
    const cursorEntries = [
      makeEntry({
        targetId: 'cursor',
        dirName: 'conflict-entry',
        status: 'conflict',
        hasLibraryConflict: true,
        librarySkillId: 'lib-1',
        libraryMatchesContent: false,
      }),
      makeEntry({
        targetId: 'cursor',
        dirName: 'stale-entry',
        isManaged: true,
        installId: 'inst-2',
        status: 'stale',
        librarySkillId: 'lib-2',
        libraryMatchesContent: false,
      }),
      makeEntry({
        targetId: 'cursor',
        dirName: 'unlinked-lib-ref',
        status: 'unmanaged',
        librarySkillId: 'lib-3',
        libraryMatchesContent: null,
      }),
      makeEntry({
        targetId: 'cursor',
        dirName: 'matching-entry',
        isManaged: true,
        installId: 'inst-4',
        status: 'ok',
        librarySkillId: 'lib-4',
        libraryMatchesContent: true,
      }),
    ];
    const cursor = makeClient('cursor', cursorEntries, { displayName: 'Cursor' });

    const singlePlan = buildBatchMigratePlan({
      isAllClients: false,
      selectedGroups: [],
      selectedItems: cursorEntries.map((entry) => ({ client: cursor, entry })),
      allClients: [shared, cursor],
      sharedClient: shared,
      getClientLabel: (c) => c.displayName,
    });
    expect(singlePlan.skippedConflictNames).toEqual([
      'conflict-entry',
      'stale-entry',
      'unlinked-lib-ref',
    ]);
    expect(singlePlan.movable.map((m) => m.dirName)).toEqual(['matching-entry']);

    const groups = aggregateLocalSkillGroups({
      orderedClients: [shared, cursor],
      sharedClient: shared,
      getClientLabel: (c) => c.displayName,
    });
    const allPlan = buildBatchMigratePlan({
      isAllClients: true,
      selectedGroups: groups,
      selectedItems: [],
      allClients: [shared, cursor],
      sharedClient: shared,
      getClientLabel: (c) => c.displayName,
    });
    expect(allPlan.skippedConflictNames).toEqual([
      'conflict-entry',
      'stale-entry',
      'unlinked-lib-ref',
    ]);
    expect(allPlan.movable.map((m) => m.dirName)).toEqual(['matching-entry']);
  });
});

it.each([true, false])('共享目录断链或缺少摘要时保留来源，断链 %s', (broken) => {
  const shared = makeClient('shared', [
    makeEntry({
      contentHash: '',
      isLink: broken,
      isDanglingLink: broken,
      canonicalPath: '/shared/demo',
    }),
  ]);
  const entry = makeEntry({ targetId: 'cursor', canonicalPath: '/cursor/demo' });
  const client = makeClient('cursor', [entry]);
  const allClients = [shared, client];
  const getClientLabel = (c: ClientInstalledViewDto) => c.displayName;
  const selectedGroups = aggregateLocalSkillGroups({
    orderedClients: allClients,
    sharedClient: shared,
    getClientLabel,
  });
  for (const isAllClients of [true, false]) {
    const plan = buildBatchMigratePlan({
      isAllClients,
      selectedGroups,
      selectedItems: [{ entry, client }],
      allClients,
      sharedClient: shared,
      getClientLabel,
    });
    expect(plan.movable).toEqual([]);
  }
});
