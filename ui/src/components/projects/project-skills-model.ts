import type {
  AdoptSkillsPayload,
  InstallSkillResponse,
  ProjectGitExcludeReportDto,
  ProjectSkillsResponse,
  ScannedInstalledEntryDto,
  SkillInstallConflictDto,
  SkillSummaryDto,
} from '@/lib/generated';

export type ProjectSkillCountPhase = 'loading' | 'ready' | 'error';

export interface ProjectSkillCountState {
  phase: ProjectSkillCountPhase;
  count: number | null;
}

export interface ProjectSummaryWithOptionalSkills {
  id: string;
  skillCount?: number | null;
  root?: string;
}

/** Resolve project card skill count state from summary or live counts */
export function resolveProjectCardSkillCountState(
  project: ProjectSummaryWithOptionalSkills,
  liveCounts: ReadonlyMap<string, ProjectSkillCountState>,
): ProjectSkillCountState {
  if (typeof project.skillCount === 'number' && Number.isFinite(project.skillCount)) {
    return { phase: 'ready', count: Math.max(0, Math.floor(project.skillCount)) };
  }
  const tracked = liveCounts.get(project.id);
  if (tracked) {
    return tracked;
  }
  return { phase: 'loading', count: null };
}

/** Fetch per-project skill counts with bounded concurrency */
export async function loadProjectSkillsCounts(
  projectIds: readonly string[],
  fetcher: (projectId: string) => Promise<Pick<ProjectSkillsResponse, 'entries'> | number>,
  options: {
    concurrency?: number;
    onUpdate?: (projectId: string, state: ProjectSkillCountState) => void;
    isStale?: () => boolean;
  } = {},
): Promise<Map<string, ProjectSkillCountState>> {
  const uniqueIds = Array.from(new Set(projectIds.filter(Boolean)));
  const results = new Map<string, ProjectSkillCountState>();
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 8));
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < uniqueIds.length) {
      if (options.isStale?.()) return;
      const projectId = uniqueIds[cursor];
      cursor += 1;
      try {
        const res = await fetcher(projectId);
        if (options.isStale?.()) return;
        const next: ProjectSkillCountState = {
          phase: 'ready',
          count:
            typeof res === 'number' ? res : Array.isArray(res.entries) ? res.entries.length : 0,
        };
        results.set(projectId, next);
        options.onUpdate?.(projectId, next);
      } catch {
        if (options.isStale?.()) return;
        const next: ProjectSkillCountState = { phase: 'error', count: null };
        results.set(projectId, next);
        options.onUpdate?.(projectId, next);
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, uniqueIds.length) }, () => runWorker()),
  );
  return results;
}

export type ProjectSkillOrigin = 'repo_native' | 'library_installed' | 'local_added' | 'unknown';

export type ProjectSkillManagementState =
  | 'managed'
  | 'in_library_copy'
  | 'different_in_library'
  | 'unmanaged';

export type ProjectSkillHealthAlert = 'stale' | 'broken' | null;

export type ProjectSkillBackendOrigin =
  | 'repo_native'
  | 'project_native'
  | 'library_installed'
  | 'library'
  | 'local_added'
  | 'local'
  | 'unknown';

export type ProjectGitExcludeReportCompat = ProjectGitExcludeReportDto;

export interface ProjectSkillEntryInput extends ScannedInstalledEntryDto {
  origin?: ProjectSkillBackendOrigin | null;
}

export interface ProjectSkillClassification {
  origin: ProjectSkillOrigin;
  management: ProjectSkillManagementState;
  healthAlert: ProjectSkillHealthAlert;
  canRemoveFromProject: boolean;
  canImportToLibrary: boolean;
}

/** Normalize backend origin string into canonical origin kind */
function normalizeBackendOrigin(
  raw: ProjectSkillBackendOrigin | string | null | undefined,
): ProjectSkillOrigin | null {
  if (!raw) return null;
  if (raw === 'repo_native' || raw === 'project_native') return 'repo_native';
  if (raw === 'library_installed' || raw === 'library') return 'library_installed';
  if (raw === 'local_added' || raw === 'local') return 'local_added';
  if (raw === 'unknown') return 'unknown';
  return null;
}

/** Classify project skill origin and management status from recorded metadata */
export function resolveProjectSkillOriginAndStatus(
  entry: ProjectSkillEntryInput,
  options: {
    projectId: string;
    isGitRepo?: boolean | null;
    libraryContentHashes?: ReadonlySet<string>;
  },
): ProjectSkillClassification {
  const isOwnedProjectInstall =
    entry.isManaged &&
    entry.targetKind === 'project' &&
    entry.targetId === options.projectId &&
    Boolean(entry.installId || entry.librarySkillId);

  const explicitOrigin = normalizeBackendOrigin(entry.projectOrigin ?? entry.origin);
  let origin: ProjectSkillOrigin;
  if (explicitOrigin) {
    origin = explicitOrigin;
  } else if (isOwnedProjectInstall) {
    origin = 'library_installed';
  } else if (entry.gitTracked === true) {
    origin = 'repo_native';
  } else if (
    !entry.isManaged &&
    entry.gitTracked === false &&
    (entry.gitExcluded === true || options.isGitRepo === true)
  ) {
    origin = 'local_added';
  } else {
    origin = 'unknown';
  }

  const hasConflict =
    entry.hasLibraryConflict ||
    entry.status === 'conflict' ||
    entry.status === 'conflict_same_client' ||
    entry.status === 'diff_version';
  const hasMatchingLibraryCopy =
    !entry.isManaged &&
    !hasConflict &&
    entry.libraryMatchesContent !== false &&
    (entry.libraryMatchesContent === true ||
      Boolean(entry.librarySkillId) ||
      Boolean(entry.contentHash && options.libraryContentHashes?.has(entry.contentHash)));

  let management: ProjectSkillManagementState;
  if (entry.isManaged) {
    management = 'managed';
  } else if (hasConflict) {
    management = 'different_in_library';
  } else if (hasMatchingLibraryCopy) {
    management = 'in_library_copy';
  } else {
    management = 'unmanaged';
  }

  const healthAlert: ProjectSkillHealthAlert =
    entry.isDanglingLink || entry.status === 'broken'
      ? 'broken'
      : entry.isManaged && entry.status === 'stale'
        ? 'stale'
        : null;

  const canRemoveFromProject = isOwnedProjectInstall && origin !== 'repo_native';
  const canImportToLibrary = !entry.isManaged && !entry.isDanglingLink && !hasMatchingLibraryCopy;

  return {
    origin,
    management,
    healthAlert,
    canRemoveFromProject,
    canImportToLibrary,
  };
}

export interface ProjectSkillBadgeVisibility {
  showOriginBadge: boolean;
  showManagementBadge: boolean;
  isAnomalyManagement: boolean;
  healthAlert: ProjectSkillHealthAlert;
  showGitExcludeAlert: boolean;
  gitExcludeFailureReason: string | null;
  showIndependentCopyBadge: boolean;
}

/** Resolve row badge visibility while suppressing unknown origins and unambiguous states */
export function resolveVisibleProjectSkillBadges(
  classification: ProjectSkillClassification,
  options: {
    hideManagementWhenUnambiguous?: boolean;
    installMode?: string | null;
    isOwnedManaged?: boolean;
    gitExcludeReport?: ProjectGitExcludeReportDto | null;
  } = {},
): ProjectSkillBadgeVisibility {
  const hideUnambiguous = options.hideManagementWhenUnambiguous ?? true;
  const isAnomalyManagement = classification.management === 'different_in_library';
  const showOriginBadge = classification.origin !== 'unknown';
  const showManagementBadge =
    !hideUnambiguous || isAnomalyManagement || classification.management === 'in_library_copy';
  const showGitExcludeAlert =
    Boolean(options.isOwnedManaged) && options.gitExcludeReport?.state === 'failed';
  const gitExcludeFailureReason = showGitExcludeAlert
    ? options.gitExcludeReport?.failureReason?.trim() || null
    : null;
  const showIndependentCopyBadge =
    classification.management === 'managed' && options.installMode === 'copy';

  return {
    showOriginBadge,
    showManagementBadge,
    isAnomalyManagement,
    healthAlert: classification.healthAlert,
    showGitExcludeAlert,
    gitExcludeFailureReason,
    showIndependentCopyBadge,
  };
}

/** Build non-destructive adopt payload with original files preserved */
export function buildSafeProjectAdoptPayload(args: {
  entry: Pick<ScannedInstalledEntryDto, 'dirName' | 'path' | 'hasLibraryConflict'>;
  variantNote?: string;
  projectName: string;
}): AdoptSkillsPayload {
  const { entry, variantNote, projectName } = args;
  if (entry.hasLibraryConflict || variantNote !== undefined) {
    const resolvedNote = (variantNote ?? projectName).trim() || projectName;
    return {
      actions: [
        {
          strategy: 'keep_separate',
          dirName: entry.dirName,
          items: [
            {
              path: entry.path,
              variantNote: resolvedNote,
              replaceOriginalWithLink: false,
            },
          ],
        },
      ],
    };
  }
  return {
    actions: [
      {
        strategy: 'pick_source',
        dirName: entry.dirName,
        chosenPath: entry.path,
        syncOthers: false,
        replaceOriginalWithLink: false,
      },
    ],
  };
}

export type ProjectGitExcludeStatus =
  | 'excluded_active'
  | 'git_tracked'
  | 'not_git_repo'
  | 'exclude_disabled'
  | 'exclude_failed';

export interface ProjectGitExcludePresentation {
  status: ProjectGitExcludeStatus;
  showLocalOnlyBanner: boolean;
  isFailure: boolean;
  reason?: string | null;
}

/** Infer whether a project is a Git repository from response flags and entry metadata */
export function inferProjectIsGitRepo(
  data: (ProjectSkillsResponse & { isGitRepo?: boolean | null }) | null,
): boolean | null {
  if (!data) return null;
  if (typeof data.isGitRepo === 'boolean') return data.isGitRepo;
  const entries = data.entries as readonly ProjectSkillEntryInput[];
  for (const entry of entries) {
    if (entry.gitExcludeReport?.state === 'not_git_repo') return false;
  }
  for (const entry of entries) {
    if (
      entry.gitExcluded === true ||
      entry.gitTracked === true ||
      entry.gitExcludeReport?.state === 'applied' ||
      entry.gitExcludeReport?.state === 'tracked_by_git'
    ) {
      return true;
    }
  }
  return null;
}

/** Map backend `ProjectGitExcludeReportDto` directly into UI presentation state */
export function mapGitExcludeReportToPresentation(
  report: ProjectGitExcludeReportDto,
): ProjectGitExcludePresentation {
  if (report.state === 'applied' && report.showLocalOnlyHint) {
    return {
      status: 'excluded_active',
      showLocalOnlyBanner: true,
      isFailure: false,
    };
  }
  if (report.state === 'tracked_by_git') {
    return {
      status: 'git_tracked',
      showLocalOnlyBanner: false,
      isFailure: false,
    };
  }
  if (report.state === 'not_git_repo') {
    return {
      status: 'not_git_repo',
      showLocalOnlyBanner: false,
      isFailure: false,
    };
  }
  if (report.state === 'disabled') {
    return {
      status: 'exclude_disabled',
      showLocalOnlyBanner: false,
      isFailure: false,
    };
  }
  return {
    status: 'exclude_failed',
    showLocalOnlyBanner: false,
    isFailure: true,
    reason: report.failureReason ?? null,
  };
}

/** Resolve pre-install Git exclusion presentation state */
export function resolvePreInstallGitExcludeState(input: {
  gitExcludeSetting: boolean | null;
  isGitRepo?: boolean | null;
  targetGitTracked?: boolean;
  excludeError?: string | null;
}): ProjectGitExcludePresentation {
  if (input.targetGitTracked) {
    return {
      status: 'git_tracked',
      showLocalOnlyBanner: false,
      isFailure: false,
    };
  }
  if (input.excludeError?.trim()) {
    return {
      status: 'exclude_failed',
      showLocalOnlyBanner: false,
      isFailure: true,
      reason: input.excludeError.trim(),
    };
  }
  if (input.isGitRepo === false) {
    return {
      status: 'not_git_repo',
      showLocalOnlyBanner: false,
      isFailure: false,
    };
  }
  if (input.gitExcludeSetting !== true) {
    return {
      status: 'exclude_disabled',
      showLocalOnlyBanner: false,
      isFailure: false,
    };
  }
  return {
    status: 'excluded_active',
    showLocalOnlyBanner: true,
    isFailure: false,
  };
}

export interface ProjectInstallResponseExtended extends InstallSkillResponse {
  gitExcludeStatus?: 'applied' | 'not_git_repo' | 'disabled' | 'git_tracked' | 'failed' | null;
  gitExcludeError?: string | null;
  gitExcludeReport?: ProjectGitExcludeReportCompat | null;
}

export interface ProjectInstallOutcomeResult {
  outcome: 'installed' | 'installed_with_exclude_failure' | 'blocked_git_tracked' | 'conflict';
  gitState: ProjectGitExcludePresentation;
  conflict: SkillInstallConflictDto | null;
  fallbackReason: string | null;
}

/** Classify post-install Git exclusion outcome and conflict status */
export function resolvePostInstallGitExcludeOutcome(
  response: ProjectInstallResponseExtended,
  context: {
    gitExcludeSetting: boolean | null;
    isGitRepo?: boolean | null;
  },
): ProjectInstallOutcomeResult {
  if (response.conflict) {
    if (response.conflict.gitTracked) {
      return {
        outcome: 'blocked_git_tracked',
        gitState: {
          status: 'git_tracked',
          showLocalOnlyBanner: false,
          isFailure: true,
        },
        conflict: response.conflict,
        fallbackReason: null,
      };
    }
    return {
      outcome: 'conflict',
      gitState: resolvePreInstallGitExcludeState({
        gitExcludeSetting: context.gitExcludeSetting,
        isGitRepo: context.isGitRepo,
      }),
      conflict: response.conflict,
      fallbackReason: null,
    };
  }

  const install = response.install ?? null;
  const fallbackReason = response.fallbackReason ?? install?.fallbackReason ?? null;
  const report = response.gitExcludeReport ?? install?.gitExcludeReport ?? null;

  if (
    report?.state === 'tracked_by_git' ||
    response.gitExcludeStatus === 'git_tracked' ||
    install?.gitTracked === true
  ) {
    return {
      outcome: 'blocked_git_tracked',
      gitState: {
        status: 'git_tracked',
        showLocalOnlyBanner: false,
        isFailure: true,
      },
      conflict: null,
      fallbackReason,
    };
  }

  const explicitFailed =
    report?.state === 'failed' ||
    Boolean(report?.failureReason?.trim()) ||
    response.gitExcludeStatus === 'failed' ||
    Boolean(response.gitExcludeError?.trim());
  const inferredFailed =
    context.gitExcludeSetting === true &&
    context.isGitRepo === true &&
    install != null &&
    install.gitExcluded === false;

  if (explicitFailed || inferredFailed) {
    return {
      outcome: 'installed_with_exclude_failure',
      gitState: {
        status: 'exclude_failed',
        showLocalOnlyBanner: false,
        isFailure: true,
        reason: report?.failureReason?.trim() || response.gitExcludeError?.trim() || null,
      },
      conflict: null,
      fallbackReason,
    };
  }

  if (
    report?.state === 'not_git_repo' ||
    response.gitExcludeStatus === 'not_git_repo' ||
    context.isGitRepo === false
  ) {
    return {
      outcome: 'installed',
      gitState: {
        status: 'not_git_repo',
        showLocalOnlyBanner: false,
        isFailure: false,
      },
      conflict: null,
      fallbackReason,
    };
  }

  if (
    report?.state === 'applied' ||
    response.gitExcludeStatus === 'applied' ||
    (context.gitExcludeSetting === true && (install == null || install.gitExcluded === true))
  ) {
    return {
      outcome: 'installed',
      gitState: {
        status: 'excluded_active',
        showLocalOnlyBanner: true,
        isFailure: false,
      },
      conflict: null,
      fallbackReason,
    };
  }

  return {
    outcome: 'installed',
    gitState: {
      status: 'exclude_disabled',
      showLocalOnlyBanner: false,
      isFailure: false,
    },
    conflict: null,
    fallbackReason,
  };
}

export type ProjectEmptyLibrarySource = 'local' | 'git';

export interface ProjectInstallHandoffContext {
  projectId: string;
  projectName: string;
  source: ProjectEmptyLibrarySource;
  handoffToken: number;
}

export interface ProjectInstallFlowState {
  phase: 'closed' | 'open' | 'awaiting_add';
  projectId: string;
  projectName: string;
  handoff: ProjectInstallHandoffContext | null;
  selectedSkillIds: string[];
  returnedSkillIds: string[];
  nextHandoffToken: number;
}

export type ProjectInstallFlowAction =
  | { type: 'open' }
  | { type: 'close' }
  | { type: 'start_add_handoff'; source: ProjectEmptyLibrarySource }
  | {
      type: 'complete_add_handoff';
      handoffToken: number;
      projectId: string;
      addedSkills: readonly Pick<SkillSummaryDto, 'id'>[];
      installedIds?: ReadonlySet<string>;
    }
  | { type: 'cancel_add_handoff'; handoffToken: number; reopenInstallDialog?: boolean }
  | { type: 'toggle_skill'; skillId: string }
  | { type: 'set_skills_selected'; skillIds: readonly string[]; selected: boolean }
  | { type: 'clear_selection' }
  | { type: 'sync_project'; projectId: string; projectName: string };

/** Create initial project install flow state */
export function createInitialProjectInstallState(
  projectId: string,
  projectName: string,
): ProjectInstallFlowState {
  return {
    phase: 'closed',
    projectId,
    projectName,
    handoff: null,
    selectedSkillIds: [],
    returnedSkillIds: [],
    nextHandoffToken: 1,
  };
}

/** Reduce project install flow state transitions */
export function reduceProjectInstallState(
  state: ProjectInstallFlowState,
  action: ProjectInstallFlowAction,
): ProjectInstallFlowState {
  switch (action.type) {
    case 'open':
      return {
        ...state,
        phase: 'open',
        handoff: null,
      };
    case 'close':
      return {
        ...state,
        phase: 'closed',
        handoff: null,
        selectedSkillIds: [],
        returnedSkillIds: [],
      };
    case 'start_add_handoff': {
      const token = state.nextHandoffToken;
      return {
        ...state,
        phase: 'awaiting_add',
        handoff: {
          projectId: state.projectId,
          projectName: state.projectName,
          source: action.source,
          handoffToken: token,
        },
        selectedSkillIds: [],
        returnedSkillIds: [],
        nextHandoffToken: token + 1,
      };
    }
    case 'complete_add_handoff': {
      if (
        state.phase !== 'awaiting_add' ||
        !state.handoff ||
        state.handoff.handoffToken !== action.handoffToken ||
        state.handoff.projectId !== action.projectId ||
        state.projectId !== action.projectId
      ) {
        return state;
      }
      const newlyAdded = Array.from(
        new Set(
          action.addedSkills
            .map((s) => s.id)
            .filter((id) => Boolean(id) && !action.installedIds?.has(id)),
        ),
      );
      if (newlyAdded.length === 0) {
        return {
          ...state,
          phase: 'open',
          handoff: null,
          selectedSkillIds: [],
          returnedSkillIds: [],
        };
      }
      return {
        ...state,
        phase: 'open',
        handoff: null,
        selectedSkillIds: newlyAdded,
        returnedSkillIds: newlyAdded,
      };
    }
    case 'cancel_add_handoff': {
      if (
        state.phase !== 'awaiting_add' ||
        !state.handoff ||
        state.handoff.handoffToken !== action.handoffToken
      ) {
        return state;
      }
      return {
        ...state,
        phase: action.reopenInstallDialog ? 'open' : 'closed',
        handoff: null,
        selectedSkillIds: [],
        returnedSkillIds: [],
      };
    }
    case 'toggle_skill': {
      const exists = state.selectedSkillIds.includes(action.skillId);
      return {
        ...state,
        selectedSkillIds: exists
          ? state.selectedSkillIds.filter((id) => id !== action.skillId)
          : [...state.selectedSkillIds, action.skillId],
      };
    }
    case 'set_skills_selected': {
      const next = new Set(state.selectedSkillIds);
      for (const id of action.skillIds) {
        if (action.selected) next.add(id);
        else next.delete(id);
      }
      return {
        ...state,
        selectedSkillIds: Array.from(next),
      };
    }
    case 'clear_selection':
      return {
        ...state,
        selectedSkillIds: [],
      };
    case 'sync_project': {
      if (state.projectId === action.projectId && state.projectName === action.projectName) {
        return state;
      }
      if (state.projectId === action.projectId) {
        return {
          ...state,
          projectName: action.projectName,
          handoff: state.handoff ? { ...state.handoff, projectName: action.projectName } : null,
        };
      }
      return {
        phase: 'closed',
        projectId: action.projectId,
        projectName: action.projectName,
        handoff: null,
        selectedSkillIds: [],
        returnedSkillIds: [],
        nextHandoffToken: state.nextHandoffToken + 1,
      };
    }
  }
}
