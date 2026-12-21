import { describe, expect, it, vi } from 'vitest';
import type { ScannedInstalledEntryDto } from '@/lib/generated';
import {
  buildSafeProjectAdoptPayload,
  createInitialProjectInstallState,
  loadProjectSkillsCounts,
  type ProjectSkillEntryInput,
  reduceProjectInstallState,
  resolvePostInstallGitExcludeOutcome,
  resolvePreInstallGitExcludeState,
  resolveProjectCardSkillCountState,
  resolveProjectSkillOriginAndStatus,
  resolveVisibleProjectSkillBadges,
} from './project-skills-model';

function makeEntry(overrides: Partial<ProjectSkillEntryInput> = {}): ProjectSkillEntryInput {
  return {
    dirName: 'code-review',
    displayName: 'Code Review',
    description: 'Reviews pull requests thoroughly',
    targetKind: 'project',
    targetId: 'proj-a',
    targetClientId: 'shared',
    targetName: 'Shared',
    iconId: 'shared',
    path: '/repo/.agents/skills/code-review',
    isLink: false,
    contentHash: 'hash-a',
    fileCount: 2,
    totalBytes: 256,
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
    ...overrides,
  };
}

describe('Scenario 27: project install return & handoff state machine', () => {
  it('preserves project context across empty-library handoff and preselects newly added skills', () => {
    let state = createInitialProjectInstallState('proj-a', 'Alpha');
    state = reduceProjectInstallState(state, { type: 'open' });
    expect(state.phase).toBe('open');

    state = reduceProjectInstallState(state, { type: 'start_add_handoff', source: 'git' });
    expect(state.phase).toBe('awaiting_add');
    expect(state.handoff).toEqual({
      projectId: 'proj-a',
      projectName: 'Alpha',
      source: 'git',
      handoffToken: 1,
    });

    state = reduceProjectInstallState(state, {
      type: 'complete_add_handoff',
      handoffToken: 1,
      projectId: 'proj-a',
      addedSkills: [{ id: 'skill-1' }, { id: 'skill-2' }, { id: 'skill-1' }],
      installedIds: new Set(['skill-2']),
    });
    expect(state.phase).toBe('open');
    expect(state.handoff).toBeNull();
    expect(state.selectedSkillIds).toEqual(['skill-1']);
    expect(state.returnedSkillIds).toEqual(['skill-1']);
  });

  it('prevents cross-project or stale handoff installs when switching projects or canceling', () => {
    let state = createInitialProjectInstallState('proj-a', 'Alpha');
    state = reduceProjectInstallState(state, { type: 'start_add_handoff', source: 'local' });
    const oldToken = state.handoff?.handoffToken ?? 0;

    // Switching projects invalidates the pending handoff cleanly
    state = reduceProjectInstallState(state, {
      type: 'sync_project',
      projectId: 'proj-b',
      projectName: 'Beta',
    });
    expect(state.phase).toBe('closed');
    expect(state.handoff).toBeNull();
    expect(state.selectedSkillIds).toEqual([]);

    // Late completion from old project must be ignored
    const afterLateComplete = reduceProjectInstallState(state, {
      type: 'complete_add_handoff',
      handoffToken: oldToken,
      projectId: 'proj-a',
      addedSkills: [{ id: 'skill-9' }],
    });
    expect(afterLateComplete.phase).toBe('closed');
    expect(afterLateComplete.selectedSkillIds).toEqual([]);

    // Canceling handoff leaves zero selections and respects reopen flag
    let cancelState = createInitialProjectInstallState('proj-b', 'Beta');
    cancelState = reduceProjectInstallState(cancelState, {
      type: 'start_add_handoff',
      source: 'git',
    });
    cancelState = reduceProjectInstallState(cancelState, {
      type: 'cancel_add_handoff',
      handoffToken: cancelState.handoff?.handoffToken ?? 0,
      reopenInstallDialog: false,
    });
    expect(cancelState.phase).toBe('closed');
    expect(cancelState.selectedSkillIds).toEqual([]);
  });
});

describe('Scenario 28: project card skill count resolution & batch loader', () => {
  it('reports loading instead of fake zero before counts resolve and honors server counts', () => {
    const emptyMap = new Map();
    expect(resolveProjectCardSkillCountState({ id: 'p1' }, emptyMap)).toEqual({
      phase: 'loading',
      count: null,
    });
    expect(resolveProjectCardSkillCountState({ id: 'p1', skillCount: 0 }, emptyMap)).toEqual({
      phase: 'ready',
      count: 0,
    });
    expect(resolveProjectCardSkillCountState({ id: 'p1', skillCount: 13 }, emptyMap)).toEqual({
      phase: 'ready',
      count: 13,
    });
  });

  it('loads per-project counts matching detail length and isolates errors and stale runs', async () => {
    const updates: Array<[string, string, number | null]> = [];
    const fetcher = vi.fn(async (projectId: string) => {
      if (projectId === 'broken') throw new Error('offline');
      if (projectId === 'zero') return { entries: [] as ScannedInstalledEntryDto[] };
      return { entries: [makeEntry(), makeEntry({ dirName: 'second' })] };
    });

    const result = await loadProjectSkillsCounts(['zero', 'two', 'broken', 'two'], fetcher, {
      concurrency: 2,
      onUpdate: (id, state) => updates.push([id, state.phase, state.count]),
    });

    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(result.get('zero')).toEqual({ phase: 'ready', count: 0 });
    expect(result.get('two')).toEqual({ phase: 'ready', count: 2 });
    expect(result.get('broken')).toEqual({ phase: 'error', count: null });
    expect(updates).toHaveLength(3);

    let stale = true;
    const staleResult = await loadProjectSkillsCounts(['zero'], fetcher, {
      isStale: () => stale,
    });
    expect(staleResult.size).toBe(0);
    stale = false;
    expect(stale).toBe(false);
  });
});

describe('Scenario 29: reliable skill origin vs management status & non-destructive adopt', () => {
  it('separates origin from management status across all four origin categories', () => {
    const libraryInstalled = resolveProjectSkillOriginAndStatus(
      makeEntry({
        isManaged: true,
        installId: 'inst-1',
        librarySkillId: 'lib-1',
        status: 'ok',
      }),
      { projectId: 'proj-a', isGitRepo: true },
    );
    expect(libraryInstalled.origin).toBe('library_installed');
    expect(libraryInstalled.management).toBe('managed');
    expect(libraryInstalled.canRemoveFromProject).toBe(true);

    const repoNativeInLibrary = resolveProjectSkillOriginAndStatus(
      makeEntry({
        isManaged: false,
        gitTracked: true,
        contentHash: 'shared-hash',
      }),
      {
        projectId: 'proj-a',
        isGitRepo: true,
        libraryContentHashes: new Set(['shared-hash']),
      },
    );
    expect(repoNativeInLibrary.origin).toBe('repo_native');
    expect(repoNativeInLibrary.management).toBe('in_library_copy');
    expect(repoNativeInLibrary.canRemoveFromProject).toBe(false);
    expect(repoNativeInLibrary.canImportToLibrary).toBe(false);

    const matchedByBackendFlag = resolveProjectSkillOriginAndStatus(
      makeEntry({
        isManaged: false,
        gitTracked: true,
        librarySkillId: 'lib-adopted',
        libraryMatchesContent: true,
        status: 'ok',
        hasLibraryConflict: false,
      }),
      { projectId: 'proj-a', isGitRepo: true },
    );
    expect(matchedByBackendFlag.management).toBe('in_library_copy');
    expect(matchedByBackendFlag.canImportToLibrary).toBe(false);

    const divergedWithLibraryId = resolveProjectSkillOriginAndStatus(
      makeEntry({
        isManaged: false,
        gitTracked: true,
        librarySkillId: 'lib-other',
        libraryMatchesContent: false,
        status: 'unmanaged',
      }),
      { projectId: 'proj-a', isGitRepo: true },
    );
    expect(divergedWithLibraryId.management).toBe('unmanaged');
    expect(divergedWithLibraryId.canImportToLibrary).toBe(true);

    const localAdded = resolveProjectSkillOriginAndStatus(
      makeEntry({
        isManaged: false,
        gitTracked: false,
        gitExcluded: true,
        hasLibraryConflict: true,
      }),
      { projectId: 'proj-a', isGitRepo: true },
    );
    expect(localAdded.origin).toBe('local_added');
    expect(localAdded.management).toBe('different_in_library');
    expect(localAdded.canRemoveFromProject).toBe(false);
    expect(localAdded.canImportToLibrary).toBe(true);

    const unknownOrigin = resolveProjectSkillOriginAndStatus(
      makeEntry({
        isManaged: false,
        gitTracked: undefined,
        gitExcluded: false,
      }),
      { projectId: 'proj-a', isGitRepo: false },
    );
    expect(unknownOrigin.origin).toBe('unknown');
    expect(unknownOrigin.management).toBe('unmanaged');

    // Badge visibility suppresses unknown origin and unambiguous management while keeping anomalies
    expect(resolveVisibleProjectSkillBadges(unknownOrigin)).toEqual({
      showOriginBadge: false,
      showManagementBadge: false,
      isAnomalyManagement: false,
      healthAlert: null,
      showGitExcludeAlert: false,
      gitExcludeFailureReason: null,
      showIndependentCopyBadge: false,
    });
    expect(resolveVisibleProjectSkillBadges(repoNativeInLibrary)).toMatchObject({
      showOriginBadge: true,
      showManagementBadge: true,
    });
    expect(
      resolveVisibleProjectSkillBadges(localAdded, {
        isOwnedManaged: false,
        gitExcludeReport: {
          state: 'failed',
          showLocalOnlyHint: false,
          failureReason: 'Git exclude rule is missing',
        },
      }),
    ).toMatchObject({
      showOriginBadge: true,
      showManagementBadge: true,
      isAnomalyManagement: true,
      showGitExcludeAlert: false,
    });
    expect(
      resolveVisibleProjectSkillBadges(libraryInstalled, {
        isOwnedManaged: true,
        installMode: 'copy',
        gitExcludeReport: {
          state: 'failed',
          showLocalOnlyHint: false,
          failureReason: 'Git exclude file is read-only',
        },
      }),
    ).toEqual({
      showOriginBadge: true,
      showManagementBadge: false,
      isAnomalyManagement: false,
      healthAlert: null,
      showGitExcludeAlert: true,
      gitExcludeFailureReason: 'Git exclude file is read-only',
      showIndependentCopyBadge: true,
    });
  });

  it('always sets replaceOriginalWithLink=false so repo-native skills are never moved on import', () => {
    const directPayload = buildSafeProjectAdoptPayload({
      entry: makeEntry({ dirName: 'repo-skill', hasLibraryConflict: false }),
      projectName: 'Alpha',
    });
    expect(directPayload.actions).toEqual([
      {
        strategy: 'pick_source',
        dirName: 'repo-skill',
        chosenPath: '/repo/.agents/skills/code-review',
        syncOthers: false,
        replaceOriginalWithLink: false,
      },
    ]);

    const conflictPayload = buildSafeProjectAdoptPayload({
      entry: makeEntry({ dirName: 'repo-skill', hasLibraryConflict: true }),
      projectName: 'Alpha',
    });
    expect(conflictPayload.actions).toEqual([
      {
        strategy: 'keep_separate',
        dirName: 'repo-skill',
        items: [
          {
            path: '/repo/.agents/skills/code-review',
            variantNote: 'Alpha',
            replaceOriginalWithLink: false,
          },
        ],
      },
    ]);
  });
});

describe('Scenario 30: Git exclusion pre-install and post-install state coverage', () => {
  it('covers untracked active, git-tracked, non-repo, disabled, and failure pre-install states', () => {
    expect(resolvePreInstallGitExcludeState({ gitExcludeSetting: true, isGitRepo: true })).toEqual({
      status: 'excluded_active',
      showLocalOnlyBanner: true,
      isFailure: false,
    });

    expect(
      resolvePreInstallGitExcludeState({
        gitExcludeSetting: true,
        isGitRepo: true,
        targetGitTracked: true,
      }),
    ).toEqual({
      status: 'git_tracked',
      showLocalOnlyBanner: false,
      isFailure: false,
    });

    expect(resolvePreInstallGitExcludeState({ gitExcludeSetting: true, isGitRepo: false })).toEqual(
      {
        status: 'not_git_repo',
        showLocalOnlyBanner: false,
        isFailure: false,
      },
    );

    expect(resolvePreInstallGitExcludeState({ gitExcludeSetting: false, isGitRepo: true })).toEqual(
      {
        status: 'exclude_disabled',
        showLocalOnlyBanner: false,
        isFailure: false,
      },
    );

    expect(
      resolvePreInstallGitExcludeState({
        gitExcludeSetting: true,
        isGitRepo: true,
        excludeError: 'permission denied',
      }),
    ).toEqual({
      status: 'exclude_failed',
      showLocalOnlyBanner: false,
      isFailure: true,
      reason: 'permission denied',
    });
  });

  it('never reports clean success when Git exclusion fails or target is tracked', () => {
    const failedOutcome = resolvePostInstallGitExcludeOutcome(
      {
        ok: true,
        install: {
          id: 'inst-1',
          skillId: 's1',
          targetKind: 'project',
          targetId: 'proj-a',
          targetClientId: 'shared',
          targetName: 'Shared',
          iconId: 'shared',
          targetPath: '/repo/.agents/skills/s1',
          mode: 'link',
          health: 'ok',
          readsShared: true,
          gitExcluded: false,
          contentHash: 'h1',
          installedAt: 1,
        },
      },
      { gitExcludeSetting: true, isGitRepo: true },
    );
    expect(failedOutcome.outcome).toBe('installed_with_exclude_failure');
    expect(failedOutcome.gitState.status).toBe('exclude_failed');
    expect(failedOutcome.gitState.showLocalOnlyBanner).toBe(false);
    expect(failedOutcome.gitState.isFailure).toBe(true);

    const trackedOutcome = resolvePostInstallGitExcludeOutcome(
      {
        ok: false,
        conflict: {
          skillId: 's1',
          targetKind: 'project',
          targetId: 'proj-a',
          targetClientId: 'shared',
          targetPath: '/repo/.agents/skills/s1',
          dirName: 's1',
          existingFileCount: 2,
          gitTracked: true,
        },
      },
      { gitExcludeSetting: true, isGitRepo: true },
    );
    expect(trackedOutcome.outcome).toBe('blocked_git_tracked');
    expect(trackedOutcome.gitState.status).toBe('git_tracked');

    const nonRepoOutcome = resolvePostInstallGitExcludeOutcome(
      { ok: true, install: null },
      { gitExcludeSetting: true, isGitRepo: false },
    );
    expect(nonRepoOutcome.outcome).toBe('installed');
    expect(nonRepoOutcome.gitState.status).toBe('not_git_repo');
    expect(nonRepoOutcome.gitState.showLocalOnlyBanner).toBe(false);
  });
});
