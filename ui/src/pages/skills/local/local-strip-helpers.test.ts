import { describe, expect, it } from 'vitest';
import type {
  ClientInstalledViewDto,
  ScannedInstalledEntryDto,
  SkillClientDto,
} from '@/lib/skills-api';
import type { AggregatedLocalSkillGroup } from './local-skill-aggregation';
import {
  buildGroupLocalStripProps,
  buildLocalStripTogglePlan,
  buildSingleLocalStripProps,
} from './local-strip-helpers';

function makeClientTarget(
  id: string,
  displayName: string,
  readsGlobalUniversal: boolean,
  overrides: Partial<SkillClientDto> = {},
): SkillClientDto {
  const isShared = id === 'shared';
  return {
    id,
    targetKind: isShared ? 'shared' : 'client',
    displayName,
    iconId: id,
    isCustom: false,
    readsShared: readsGlobalUniversal,
    readsGlobalUniversal,
    detected: true,
    globalDir: isShared ? '/mock/.agents/skills' : `/mock/.${id}/skills`,
    defaultGlobalDir: isShared ? '/mock/.agents/skills' : `/mock/.${id}/skills`,
    projectRelDir: isShared ? '.agents/skills' : `.${id}/skills`,
    hasPathOverride: false,
    ...overrides,
  };
}

function makeView(targetId: string, displayName: string): ClientInstalledViewDto {
  return {
    targetId,
    targetKind: targetId === 'shared' ? 'shared' : 'client',
    displayName,
    iconId: targetId,
    rootDir: targetId === 'shared' ? '/mock/.agents/skills' : `/mock/.${targetId}/skills`,
    entries: [],
  };
}

function makeEntry(
  dirName: string,
  targetId: string,
  overrides: Partial<ScannedInstalledEntryDto> = {},
): ScannedInstalledEntryDto {
  return {
    dirName,
    displayName: dirName,
    description: `${dirName} desc`,
    targetKind: targetId === 'shared' ? 'shared' : 'client',
    targetId,
    targetClientId: '',
    targetName: targetId,
    iconId: targetId,
    path: `/mock/${targetId === 'shared' ? '.agents' : `.${targetId}`}/skills/${dirName}`,
    canonicalPath: `/mock/real/${dirName}`,
    isLink: overrides.isLink ?? false,
    linkTarget: overrides.linkTarget ?? null,
    isDanglingLink: false,
    contentHash: overrides.contentHash ?? `hash-${dirName}`,
    fileCount: 2,
    totalBytes: 512,
    mtimeSecs: 1700000000,
    isManaged: overrides.isManaged ?? false,
    installId: overrides.installId ?? null,
    installMode: overrides.installMode ?? null,
    librarySkillId: overrides.librarySkillId ?? null,
    librarySkillNote: null,
    libraryMatchesContent: overrides.libraryMatchesContent ?? null,
    status: overrides.status ?? (overrides.isManaged ? 'ok' : 'unmanaged'),
    hasLibraryConflict: overrides.hasLibraryConflict ?? false,
    gitExcluded: false,
    warnings: [],
    ...overrides,
  };
}

function makeItem(
  dirName: string,
  locs: Array<{
    targetId: string;
    displayName?: string;
    readsGlobalUniversal?: boolean;
    entryOverrides?: Partial<ScannedInstalledEntryDto>;
  }>,
  overrides: Partial<AggregatedLocalSkillGroup> = {},
): AggregatedLocalSkillGroup {
  const locations = locs.map((loc) => {
    const label = loc.displayName ?? loc.targetId;
    const client = makeView(loc.targetId, label);
    const entry = makeEntry(dirName, loc.targetId, loc.entryOverrides);
    return {
      client,
      entry,
      clientLabel: label,
      isShared: loc.targetId === 'shared',
      readsGlobalUniversal: loc.readsGlobalUniversal ?? loc.targetId !== 'claude-code',
    };
  });
  return {
    key: dirName.toLowerCase(),
    dirName,
    title: dirName,
    description: `${dirName} desc`,
    kind: overrides.kind ?? (locations.length > 1 ? 'identical_copies' : 'single'),
    locations,
    primary: locations[0],
    inLibrary: overrides.inLibrary ?? locations.some((l) => l.entry.isManaged),
    distinctVersionCount: overrides.distinctVersionCount ?? 1,
    librarySkillId:
      overrides.librarySkillId ??
      locations.find((l) => l.entry.librarySkillId)?.entry.librarySkillId ??
      null,
    librarySkillNote: null,
    hasUniversalLocation: locations.some((l) => l.isShared),
    ...overrides,
  };
}

const ALL_CLIENTS: SkillClientDto[] = [
  makeClientTarget('shared', 'Shared Directory', true),
  makeClientTarget('codex', 'Codex', true),
  makeClientTarget('cursor', 'Cursor', true),
  makeClientTarget('claude-code', 'Claude Code', false),
  makeClientTarget('zed', 'Zed', false, { detected: false }),
];

describe('local-strip-helpers', () => {
  it('computes single-skill strip props across managed, unmanaged, via_shared, and not_installed targets', () => {
    const item = makeItem('skill-alpha', [
      { targetId: 'shared', displayName: 'Shared Directory' },
      { targetId: 'claude-code', displayName: 'Claude Code', entryOverrides: { isLink: true } },
    ]);
    const props = buildSingleLocalStripProps(item, ALL_CLIENTS, new Map());

    expect(props.sharedState).toBe('on');
    expect(props.sharedStatus).toBe('installed');
    expect(props.sharedPath).toBe('/mock/.agents/skills');

    const byId = new Map(props.clientTargets.map((t) => [t.id, t]));
    expect(byId.get('codex')?.status).toBe('via_shared');
    expect(byId.get('cursor')?.status).toBe('via_shared');
    expect(byId.get('claude-code')?.status).toBe('installed');
    expect(byId.get('claude-code')?.delivery).toBe('symlink');
    expect(byId.get('zed')?.status).toBe('not_installed');
  });

  it('computes group tri-state strip props matching LibraryRepoSectionHeader semantics', () => {
    const s1 = makeItem('g-one', [
      { targetId: 'shared' },
      {
        targetId: 'claude-code',
        entryOverrides: { isManaged: true, librarySkillId: 'lib-1', installId: 'i1' },
      },
    ]);
    const s2 = makeItem('g-two', [
      { targetId: 'shared' },
      {
        targetId: 'cursor',
        entryOverrides: { isManaged: true, librarySkillId: 'lib-2', installId: 'i2' },
      },
    ]);
    const s3 = makeItem('g-three', [{ targetId: 'cursor' }]);

    const partialGroup = buildGroupLocalStripProps([s1, s2, s3], ALL_CLIENTS, new Map());
    expect(partialGroup.sharedState).toBe('partial');
    expect(partialGroup.sharedCountText).toBe('2/3');
    const partialById = new Map(partialGroup.clientTargets.map((t) => [t.id, t]));
    expect(partialById.get('codex')?.status).toBe('partial');
    expect(partialById.get('codex')?.partialCountText).toBe('2/3');
    expect(partialById.get('cursor')?.status).toBe('installed');
    expect(partialById.get('claude-code')?.status).toBe('partial');
    expect(partialById.get('claude-code')?.partialCountText).toBe('1/3');
    expect(partialById.get('zed')?.status).toBe('not_installed');

    // All skills covered by shared only -> universal-reading clients render via_shared
    const viaSharedGroup = buildGroupLocalStripProps(
      [makeItem('u-1', [{ targetId: 'shared' }]), makeItem('u-2', [{ targetId: 'shared' }])],
      ALL_CLIENTS,
      new Map(),
    );
    expect(viaSharedGroup.sharedState).toBe('on');
    const vsById = new Map(viaSharedGroup.clientTargets.map((t) => [t.id, t]));
    expect(vsById.get('codex')?.status).toBe('via_shared');
    expect(vsById.get('cursor')?.status).toBe('via_shared');
    expect(vsById.get('claude-code')?.status).toBe('not_installed');
  });

  it('skips diff_versions and library-conflict items cleanly when building toggle plans', () => {
    const diffItem = makeItem(
      'diverged-skill',
      [
        { targetId: 'shared', entryOverrides: { contentHash: 'h1' } },
        { targetId: 'cursor', entryOverrides: { contentHash: 'h2' } },
      ],
      { kind: 'diff_versions', distinctVersionCount: 2, inLibrary: false },
    );
    const conflictItem = makeItem(
      'conflict-skill',
      [
        {
          targetId: 'cursor',
          entryOverrides: {
            isManaged: false,
            librarySkillId: 'lib-conflict',
            libraryMatchesContent: false,
          },
        },
      ],
      { inLibrary: false, librarySkillId: 'lib-conflict' },
    );
    const cleanUnimported = makeItem('clean-unimported', [
      { targetId: 'cursor' },
      { targetId: 'shared' },
    ]);

    const plan = buildLocalStripTogglePlan(
      [diffItem, conflictItem, cleanUnimported],
      { kind: 'client', clientId: 'claude-code' },
      ALL_CLIENTS,
    );

    expect(plan.direction).toBe('enable');
    expect(plan.skippedDiverged.map((i) => i.dirName)).toEqual([
      'diverged-skill',
      'conflict-skill',
    ]);
    expect(plan.alreadyImportedInstall).toHaveLength(0);
    expect(plan.autoAdoptThenInstall).toHaveLength(1);
    // Prefers shared location when present for canonical adopt source
    expect(plan.autoAdoptThenInstall[0]?.chosenPath).toBe('/mock/.agents/skills/clean-unimported');
    expect(plan.autoAdoptThenInstall[0]?.chosenTargetKind).toBe('shared');
    expect(plan.autoAdoptThenInstall[0]?.targets.map((t) => t.targetId)).toEqual(['claude-code']);
    expect(plan.needsConfirm).toBe(true);
  });

  it('requires confirm for autoAdoptThenInstall while imported-only toggles instantly and skips via_shared on All', () => {
    const imported = makeItem(
      'imported-skill',
      [
        {
          targetId: 'claude-code',
          entryOverrides: { isManaged: true, librarySkillId: 'lib-imp', installId: 'inst-1' },
        },
      ],
      { inLibrary: true, librarySkillId: 'lib-imp' },
    );
    const unimported = makeItem('raw-skill', [{ targetId: 'claude-code' }], {
      inLibrary: false,
      librarySkillId: null,
    });

    const importedAllPlan = buildLocalStripTogglePlan([imported], { kind: 'all' }, ALL_CLIENTS);
    expect(importedAllPlan.direction).toBe('enable');
    expect(importedAllPlan.needsConfirm).toBe(false);
    expect(importedAllPlan.autoAdoptThenInstall).toHaveLength(0);
    expect(importedAllPlan.alreadyImportedInstall).toHaveLength(1);
    // All skips universal-reading clients (codex, cursor) and undetected clients (zed)
    expect(importedAllPlan.alreadyImportedInstall[0]?.targets.map((t) => t.targetId)).toEqual([
      'shared',
    ]);

    const unimportedAllPlan = buildLocalStripTogglePlan([unimported], { kind: 'all' }, ALL_CLIENTS);
    expect(unimportedAllPlan.direction).toBe('enable');
    expect(unimportedAllPlan.needsConfirm).toBe(true);
    expect(unimportedAllPlan.autoAdoptThenInstall[0]?.chosenPath).toBe(
      '/mock/.claude-code/skills/raw-skill',
    );
    expect(unimportedAllPlan.autoAdoptThenInstall[0]?.targets.map((t) => t.targetId)).toEqual([
      'shared',
    ]);

    // Imported skill already enabled on shared -> instant disable with zero modal
    const importedSharedDisable = buildLocalStripTogglePlan(
      [
        makeItem(
          'imp-shared',
          [
            {
              targetId: 'shared',
              entryOverrides: { isManaged: true, librarySkillId: 'lib-s', installId: 'inst-s' },
            },
          ],
          { inLibrary: true, librarySkillId: 'lib-s' },
        ),
      ],
      { kind: 'shared' },
      ALL_CLIENTS,
    );
    expect(importedSharedDisable.direction).toBe('disable');
    expect(importedSharedDisable.needsConfirm).toBe(false);
    expect(importedSharedDisable.managedUninstalls).toHaveLength(1);
    expect(importedSharedDisable.unmanagedRemovals).toHaveLength(0);
  });

  it('guards via_shared single-client clicks and tracks soleCopyCount accurately on unmanaged removals', () => {
    const sharedOnly = makeItem('shared-only', [{ targetId: 'shared' }]);
    const viaSharedPlan = buildLocalStripTogglePlan(
      [sharedOnly],
      { kind: 'client', clientId: 'codex' },
      ALL_CLIENTS,
    );
    expect(viaSharedPlan.direction).toBe('disable');
    expect(viaSharedPlan.viaSharedBlocked).toBe(true);
    expect(viaSharedPlan.needsConfirm).toBe(false);
    expect(viaSharedPlan.unmanagedRemovals).toHaveLength(0);
    expect(viaSharedPlan.managedUninstalls).toHaveLength(0);

    // Single unimported copy on cursor -> soleCopyCount = 1, needsConfirm = true
    const soleUnmanaged = makeItem('sole-raw', [{ targetId: 'cursor' }]);
    const solePlan = buildLocalStripTogglePlan(
      [soleUnmanaged],
      { kind: 'client', clientId: 'cursor' },
      ALL_CLIENTS,
    );
    expect(solePlan.direction).toBe('disable');
    expect(solePlan.needsConfirm).toBe(true);
    expect(solePlan.unmanagedRemovals).toHaveLength(1);
    expect(solePlan.soleCopyCount).toBe(1);

    // Independent identical copies in cursor + claude-code: removing cursor leaves claude-code intact
    const twoCopies = makeItem(
      'two-copies',
      [{ targetId: 'cursor' }, { targetId: 'claude-code' }],
      { kind: 'identical_copies' },
    );
    const removeOneCopy = buildLocalStripTogglePlan(
      [twoCopies],
      { kind: 'client', clientId: 'cursor' },
      ALL_CLIENTS,
    );
    expect(removeOneCopy.direction).toBe('disable');
    expect(removeOneCopy.needsConfirm).toBe(true);
    expect(removeOneCopy.unmanagedRemovals).toHaveLength(1);
    expect(removeOneCopy.soleCopyCount).toBe(0);

    // same_source where cursor symlinks into shared: removing shared destroys the sole physical copy
    const sameSource = makeItem(
      'linked-raw',
      [
        {
          targetId: 'shared',
          entryOverrides: {
            path: '/mock/.agents/skills/linked-raw',
            canonicalPath: '/mock/.agents/skills/linked-raw',
            isLink: false,
          },
        },
        {
          targetId: 'cursor',
          entryOverrides: {
            path: '/mock/.cursor/skills/linked-raw',
            canonicalPath: '/mock/.agents/skills/linked-raw',
            linkTarget: '/mock/.agents/skills/linked-raw',
            isLink: true,
          },
        },
      ],
      { kind: 'same_source' },
    );
    const removeSharedSource = buildLocalStripTogglePlan(
      [sameSource],
      { kind: 'shared' },
      ALL_CLIENTS,
    );
    expect(removeSharedSource.direction).toBe('disable');
    expect(removeSharedSource.needsConfirm).toBe(true);
    expect(removeSharedSource.soleCopyCount).toBe(1);

    // Disabling All across an unimported multi-copy skill removes all disk copies -> soleCopyCount = 1
    const allCopiesSkill = makeItem('all-raw', [
      { targetId: 'shared' },
      { targetId: 'claude-code' },
    ]);
    const removeAllPlan = buildLocalStripTogglePlan([allCopiesSkill], { kind: 'all' }, ALL_CLIENTS);
    expect(removeAllPlan.direction).toBe('disable');
    expect(removeAllPlan.needsConfirm).toBe(true);
    expect(removeAllPlan.unmanagedRemovals).toHaveLength(2);
    expect(removeAllPlan.soleCopyCount).toBe(1);
  });

  it('preserves actual targetKind, targetId, and targetClientId on aliased managed slots when uninstalling', () => {
    const aliased = makeItem(
      'aliased-shared-slot',
      [
        {
          targetId: 'shared',
          entryOverrides: {
            targetKind: 'project',
            targetId: 'proj-alias',
            targetClientId: 'claude-code',
            isManaged: true,
            installId: 'inst-proj-alias',
            librarySkillId: 'lib-alias',
          },
        },
      ],
      { inLibrary: true, librarySkillId: 'lib-alias' },
    );

    const plan = buildLocalStripTogglePlan([aliased], { kind: 'shared' }, ALL_CLIENTS);
    expect(plan.direction).toBe('disable');
    expect(plan.managedUninstalls).toEqual([
      expect.objectContaining({
        skillId: 'lib-alias',
        targetKind: 'project',
        targetId: 'proj-alias',
        targetClientId: 'claude-code',
      }),
    ]);
  });
});
