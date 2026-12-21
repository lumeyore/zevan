import { apiRequest, sendJson } from '@/lib/api';
import type * as G from '@/lib/generated';

export type {
  AdoptActionPlanDto,
  AdoptAndInstallPayload,
  AdoptKeepVersionItemDto,
  AdoptOverwritePreviewItemDto,
  AdoptPlanPayload,
  AdoptPlanPreviewResponse,
  AdoptSkippedTargetPreviewDto,
  AdoptSyncTargetSpecDto,
  AggregatedSkillRowDto,
  AggregatedSkillVariantDto,
  ClearSkillVersionsResponse,
  CommitAndInstallPayload,
  CommitAndInstallResponse,
  CompareSkillDirsPayload,
  DirectInstallTargetSpecDto,
  DiscoveredSkillLocationDto,
  DiscoverySourceDescriptorDto,
  IncompleteComparisonItemDto,
  InstallSkillTargetsPayload,
  MultiTargetInstallResponse,
  PerTargetInstallResultDto,
  PreviewProjectGitExcludePayload,
  ProjectGitExcludeReportDto,
  ReadyAdoptItemDto,
  RecognizeGitSourcePayload,
  RecognizeGitSourceResponse,
  RetryDiscoverySourcePayload,
  RetryDiscoverySourceResponse,
  ScanCancelResponse,
  SelectionConflictPlanPayload,
  SelectionConflictPlanResponse,
  SkillClientAttributionDto,
  SkillDiscoveryEventDto,
  SkillSemanticCompareResponse,
  SkillShadowDiagnosticDto,
  SkillVersionStatsResponse,
  SourceScanFailureDto,
  UnifiedSkillCatalogResponse,
  UniversalClientEntryDto,
  UniversalDirectorySummaryDto,
} from '@/lib/generated';
export {
  type CancelSkillScanOptions,
  cancelSkillScan,
  createSkillScanController,
  type ScanCancelPayload,
  type SkillScanSessionController,
  type SkillScanStreamHandle,
  type SkillScanStreamOutcome,
  type StreamSkillScanOptions,
  streamSkillScan,
} from '@/lib/skills-v030-scan';

/** Direct multi-target install spec with `forceOverwrite` defaulting to `false`. */
export type DirectInstallTargetInput = Omit<G.DirectInstallTargetSpecDto, 'forceOverwrite'> & {
  forceOverwrite?: boolean;
};

/** Input accepted by `installSkillTargets`. */
export interface InstallSkillTargetsInput {
  targets: readonly DirectInstallTargetInput[];
}

/** Selection item accepted by `commitImportAndInstall` with `extraTags` defaulting to empty array. */
export type CommitAndInstallSelectionInput = Omit<G.CommitSkillSelectionDto, 'extraTags'> & {
  extraTags?: string[];
};

/** Input accepted by `commitImportAndInstall`. */
export interface CommitAndInstallInput {
  stagingId: string;
  selections: readonly CommitAndInstallSelectionInput[];
  targets?: readonly DirectInstallTargetInput[];
}

/** Input accepted by `adoptAndInstallTargets`. */
export interface AdoptAndInstallInput {
  sourcePath: string;
  variantNote?: string | null;
  targets: readonly DirectInstallTargetInput[];
}

/** Keep-version item input with `replaceOriginalWithLink` defaulting to `false`. */
export type AdoptKeepVersionItemInput = Omit<
  G.AdoptKeepVersionItemDto,
  'replaceOriginalWithLink'
> & {
  replaceOriginalWithLink?: boolean;
};

/** Planned adopt action input with opt-in `syncTargets` defaulting to empty array. */
export type AdoptActionPlanInput =
  | {
      strategy: 'import_selected';
      dirName: string;
      chosenPath: string;
      variantNote?: string | null;
      syncTargets?: readonly G.AdoptSyncTargetSpecDto[];
      replaceOriginalWithLink?: boolean;
    }
  | {
      strategy: 'keep_versions';
      dirName: string;
      items: readonly AdoptKeepVersionItemInput[];
    }
  | { strategy: 'skip' };

/** Input accepted by `previewAdoptPlan` and `applyPlannedAdopt`. */
export interface AdoptPlanInput {
  actions: readonly AdoptActionPlanInput[];
}

/** Result returned by `LatestRequestGuard.run` indicating whether the response is stale. */
export type LatestRequestResult<T> = { stale: true; data: null } | { stale: false; data: T };

/** Guard that aborts superseded async requests and discards late responses. */
export interface LatestRequestGuard {
  run: <T>(task: (signal: AbortSignal) => Promise<T>) => Promise<LatestRequestResult<T>>;
  cancel: () => void;
}

/** Options controlling which failed or explicitly confirmed conflict targets are retried. */
export interface RetryInstallTargetsOptions {
  onlyTargetKeys?: ReadonlySet<string> | readonly string[];
  confirmedConflictKeys?: ReadonlySet<string> | readonly string[];
  signal?: AbortSignal;
}

/** Merged result returned by `retryFailedInstallTargets`. */
export interface RetryInstallTargetsResult {
  outcome: G.MultiTargetInstallResponse;
  retriedTargets: DirectInstallTargetInput[];
}

function postJson<T>(path: string, payload?: unknown, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return sendJson<T>(path, 'POST', payload);
  }
  return apiRequest<T>(path, {
    method: 'POST',
    signal,
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
}

function normalizeDirectTarget(t: DirectInstallTargetInput): G.DirectInstallTargetSpecDto {
  return {
    targetKind: t.targetKind,
    targetId: t.targetId,
    targetClientId: t.targetClientId,
    mode: t.mode,
    forceOverwrite: t.forceOverwrite ?? false,
  };
}

function normalizeAdoptPlan(payload: AdoptPlanInput): G.AdoptPlanPayload {
  return {
    actions: payload.actions.map((action): G.AdoptActionPlanDto => {
      if (action.strategy === 'skip') {
        return { strategy: 'skip' };
      }
      if (action.strategy === 'keep_versions') {
        return {
          strategy: 'keep_versions',
          dirName: action.dirName,
          items: action.items.map((item) => ({
            path: item.path,
            variantNote: item.variantNote,
            replaceOriginalWithLink: item.replaceOriginalWithLink ?? false,
          })),
        };
      }
      return {
        strategy: 'import_selected',
        dirName: action.dirName,
        chosenPath: action.chosenPath,
        variantNote: action.variantNote,
        syncTargets: action.syncTargets ? [...action.syncTargets] : [],
        replaceOriginalWithLink: action.replaceOriginalWithLink ?? false,
      };
    }),
  };
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function toKeySet(keys?: ReadonlySet<string> | readonly string[]): ReadonlySet<string> | null {
  if (!keys) return null;
  return keys instanceof Set ? keys : new Set(keys);
}

function canonicalSkillClientId(raw: string): string {
  const trimmed = raw.trim();
  return trimmed === 'copilot' ? 'vscode' : trimmed;
}

/** Build a stable key identifying one direct install destination across retries. */
export function buildDirectTargetKey(
  target: Pick<G.DirectInstallTargetSpecDto, 'targetKind' | 'targetId' | 'targetClientId'>,
): string {
  const kind = target.targetKind.trim().toLowerCase();
  const targetId =
    kind === 'shared'
      ? 'shared'
      : kind === 'client'
        ? canonicalSkillClientId(target.targetId)
        : target.targetId.trim();
  const clientId =
    kind === 'project' ? canonicalSkillClientId(target.targetClientId ?? '') || 'shared' : '';
  return `${kind}:${targetId}:${clientId}`;
}

/** Fetch the unified read-only skill catalog across library, shared directory, clients, and projects. */
export function fetchSkillCatalog(signal?: AbortSignal): Promise<G.UnifiedSkillCatalogResponse> {
  return signal
    ? apiRequest<G.UnifiedSkillCatalogResponse>('/skills/catalog', { signal })
    : apiRequest<G.UnifiedSkillCatalogResponse>('/skills/catalog');
}

/** Retry discovery for a single source root identified by `sourceKey`. */
export function retryDiscoverySource(
  payload: G.RetryDiscoverySourcePayload,
  signal?: AbortSignal,
): Promise<G.RetryDiscoverySourceResponse> {
  return postJson<G.RetryDiscoverySourceResponse>('/skills/scan/retry-source', payload, signal);
}

/** Evaluate conflicts strictly for the selected skill directory names. */
export function fetchSelectionConflictPlan(
  payload: G.SelectionConflictPlanPayload,
  signal?: AbortSignal,
): Promise<G.SelectionConflictPlanResponse> {
  return postJson<G.SelectionConflictPlanResponse>('/skills/scan/selection-plan', payload, signal);
}

/** Compare two bounded skill directories semantically with `.magpie-library` metadata folding. */
export function compareSkillDirs(
  payload: G.CompareSkillDirsPayload,
  signal?: AbortSignal,
): Promise<G.SkillSemanticCompareResponse> {
  return postJson<G.SkillSemanticCompareResponse>('/skills/compare-dirs', payload, signal);
}

/** Preview library copies, overwrite paths, and affected clients before planned adoption. */
export function previewAdoptPlan(
  payload: AdoptPlanInput,
  signal?: AbortSignal,
): Promise<G.AdoptPlanPreviewResponse> {
  return postJson<G.AdoptPlanPreviewResponse>(
    '/skills/adopt/preview',
    normalizeAdoptPlan(payload),
    signal,
  );
}

/** Apply opt-in planned adoption actions without modifying unselected targets. */
export function applyPlannedAdopt(
  payload: AdoptPlanInput,
  signal?: AbortSignal,
): Promise<G.AdoptSkillsResponse> {
  return postJson<G.AdoptSkillsResponse>(
    '/skills/adopt/planned',
    normalizeAdoptPlan(payload),
    signal,
  );
}

/** Synchronously recognize a GitHub repository, shorthand, subdirectory, or `SKILL.md` link without network I/O. */
export function recognizeGitSkillSource(
  payload: G.RecognizeGitSourcePayload,
  signal?: AbortSignal,
): Promise<G.RecognizeGitSourceResponse> {
  return postJson<G.RecognizeGitSourceResponse>('/skills/inspect/git/recognize', payload, signal);
}

/** Install an existing library skill across multiple targets and return per-target outcomes for isolated retry. */
export function installSkillTargets(
  skillId: string,
  payload: InstallSkillTargetsInput,
  signal?: AbortSignal,
): Promise<G.MultiTargetInstallResponse> {
  const body: G.InstallSkillTargetsPayload = {
    targets: payload.targets.map(normalizeDirectTarget),
  };
  return postJson<G.MultiTargetInstallResponse>(
    `/skills/${encodeURIComponent(skillId)}/install-targets`,
    body,
    signal,
  );
}

/** Commit staged candidates into the library and install them directly to any selected targets. */
export function commitImportAndInstall(
  payload: CommitAndInstallInput,
  signal?: AbortSignal,
): Promise<G.CommitAndInstallResponse> {
  const body: G.CommitAndInstallPayload = {
    stagingId: payload.stagingId,
    selections: payload.selections.map((item) => ({
      subpath: item.subpath,
      dirNameOverride: item.dirNameOverride,
      variantNote: item.variantNote,
      extraTags: item.extraTags ?? [],
    })),
    targets: (payload.targets ?? []).map(normalizeDirectTarget),
  };
  return postJson<G.CommitAndInstallResponse>('/skills/import/commit-and-install', body, signal);
}

/** Adopt or reuse an identical library copy of a local skill and install it directly to selected targets. */
export function adoptAndInstallTargets(
  payload: AdoptAndInstallInput,
  signal?: AbortSignal,
): Promise<G.MultiTargetInstallResponse> {
  const body: G.AdoptAndInstallPayload = {
    sourcePath: payload.sourcePath,
    variantNote: payload.variantNote,
    targets: payload.targets.map(normalizeDirectTarget),
  };
  return postJson<G.MultiTargetInstallResponse>('/skills/adopt-and-install', body, signal);
}

/** Preview expected `.git/info/exclude` protection state before installing a skill into a project. */
export function previewProjectGitExclude(
  payload: G.PreviewProjectGitExcludePayload,
  signal?: AbortSignal,
): Promise<G.ProjectGitExcludeReportDto> {
  return postJson<G.ProjectGitExcludeReportDto>('/skills/git-exclude/preview', payload, signal);
}

/** Create an async guard that cancels superseded requests and drops stale resolutions. */
export function createLatestRequestGuard(): LatestRequestGuard {
  let seq = 0;
  let activeAbort: AbortController | null = null;

  return {
    async run<T>(task: (signal: AbortSignal) => Promise<T>): Promise<LatestRequestResult<T>> {
      activeAbort?.abort();
      const controller = new AbortController();
      activeAbort = controller;
      const runSeq = ++seq;
      try {
        const data = await task(controller.signal);
        if (runSeq !== seq || controller.signal.aborted) {
          return { stale: true, data: null };
        }
        return { stale: false, data };
      } catch (err: unknown) {
        if (runSeq !== seq || controller.signal.aborted || isAbortError(err)) {
          return { stale: true, data: null };
        }
        throw err;
      } finally {
        if (activeAbort === controller) {
          activeAbort = null;
        }
      }
    },

    cancel(): void {
      seq += 1;
      activeAbort?.abort();
      activeAbort = null;
    },
  };
}

/** Select only failed or explicitly confirmed conflict targets, skipping already installed targets. */
export function selectRetryableInstallTargets(
  previousResults: readonly G.PerTargetInstallResultDto[],
  originalTargets: readonly DirectInstallTargetInput[],
  options?: RetryInstallTargetsOptions,
): DirectInstallTargetInput[] {
  const onlyKeys = toKeySet(options?.onlyTargetKeys);
  const confirmedConflicts = toKeySet(options?.confirmedConflictKeys);
  const resultByKey = new Map<string, G.PerTargetInstallResultDto>();
  for (const item of previousResults) {
    resultByKey.set(buildDirectTargetKey(item), item);
  }

  const retryable: DirectInstallTargetInput[] = [];
  for (const target of originalTargets) {
    const key = buildDirectTargetKey(target);
    if (onlyKeys && !onlyKeys.has(key)) continue;

    const prev = resultByKey.get(key);
    if (prev?.status === 'installed') continue;

    if (prev?.status === 'conflict') {
      if (prev.conflict?.gitTracked) continue;
      if (!confirmedConflicts?.has(key)) continue;
      retryable.push({ ...target, forceOverwrite: true });
      continue;
    }

    retryable.push({ ...target, forceOverwrite: target.forceOverwrite ?? false });
  }
  return retryable;
}

/** Merge a partial retry outcome into a previous multi-target install response without losing succeeded entries. */
export function mergeMultiTargetInstallResults(
  previous: G.MultiTargetInstallResponse,
  retryOutcome: G.MultiTargetInstallResponse,
): G.MultiTargetInstallResponse {
  const retryByKey = new Map<string, G.PerTargetInstallResultDto>();
  for (const item of retryOutcome.results) {
    retryByKey.set(buildDirectTargetKey(item), item);
  }

  const seen = new Set<string>();
  const merged: G.PerTargetInstallResultDto[] = previous.results.map((item) => {
    const key = buildDirectTargetKey(item);
    seen.add(key);
    return retryByKey.get(key) ?? item;
  });
  for (const item of retryOutcome.results) {
    const key = buildDirectTargetKey(item);
    if (!seen.has(key)) {
      merged.push(item);
    }
  }

  let succeededCount = 0;
  let conflictCount = 0;
  let failedCount = 0;
  for (const item of merged) {
    if (item.status === 'installed') succeededCount += 1;
    else if (item.status === 'conflict') conflictCount += 1;
    else failedCount += 1;
  }

  return {
    skillId: previous.skillId,
    createdLibraryCopy: previous.createdLibraryCopy,
    results: merged,
    succeededCount,
    conflictCount,
    failedCount,
  };
}

/** Allowed per-skill historical snapshot retention caps. */
export type SkillVersionRetentionLimit = 10 | 20 | 50;

/** Global skills config shape including per-skill snapshot retention cap. */
export type SkillsConfigWithRetention = G.SkillsConfig;

/** Global historical skill version snapshot statistics. */
export type SkillVersionStats = G.SkillVersionStatsResponse;

/** Fetch global skill version snapshot count and deduplicated disk footprint. */
export function getSkillVersionStats(signal?: AbortSignal): Promise<SkillVersionStats> {
  return signal
    ? apiRequest<SkillVersionStats>('/skills/versions/stats', { signal })
    : apiRequest<SkillVersionStats>('/skills/versions/stats');
}

/** Clear all historical skill snapshots and orphan blobs without touching live skill files. */
export function clearAllSkillVersions(): Promise<G.ClearSkillVersionsResponse> {
  return apiRequest<G.ClearSkillVersionsResponse>('/skills/versions', { method: 'DELETE' });
}

/** Retry only failed or confirmed conflict targets for an existing library skill without touching succeeded targets. */
export async function retryFailedInstallTargets(
  previous: G.MultiTargetInstallResponse,
  originalTargets: readonly DirectInstallTargetInput[],
  options?: RetryInstallTargetsOptions,
): Promise<RetryInstallTargetsResult> {
  const retriedTargets = selectRetryableInstallTargets(previous.results, originalTargets, options);
  if (retriedTargets.length === 0) {
    return { outcome: previous, retriedTargets: [] };
  }
  const retryOutcome = await installSkillTargets(
    previous.skillId,
    { targets: retriedTargets },
    options?.signal,
  );
  return {
    outcome: mergeMultiTargetInstallResults(previous, retryOutcome),
    retriedTargets,
  };
}
