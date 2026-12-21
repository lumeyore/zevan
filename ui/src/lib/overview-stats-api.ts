import { useCallback, useEffect, useRef, useState } from 'react';
import { apiRequest, type GatewayEvent, type SkillsListResponse } from '@/lib/api';
import { readPageCache, writePageCache } from '@/lib/page-cache';
import type {
  ClientInstalledViewDto,
  InstalledClientsOverviewResponse,
  ScannedInstalledEntryDto,
} from '@/lib/skills-api';

export type OverviewStatsRange = '24h' | '7d' | '30d';
export const OVERVIEW_SKILL_SUMMARY_CACHE_KEY = 'overview:skillSummary';

function overviewStatsCacheKey(range: OverviewStatsRange): string {
  return `overview:stats:${range}`;
}

function isLocalEntryConflict(entry: ScannedInstalledEntryDto): boolean {
  return (
    entry.hasLibraryConflict ||
    entry.status === 'conflict' ||
    entry.status === 'conflict_same_client' ||
    entry.status === 'diff_version'
  );
}

function isLocalEntryDangling(entry: ScannedInstalledEntryDto): boolean {
  return Boolean(entry.isDanglingLink) && !entry.isManaged;
}

function isLocalEntryInLibrary(entry: ScannedInstalledEntryDto): boolean {
  if (
    isLocalEntryConflict(entry) ||
    entry.status === 'unmanaged' ||
    entry.status === 'unimported'
  ) {
    return false;
  }
  if (!entry.isManaged && entry.libraryMatchesContent === false) {
    return false;
  }
  return (
    entry.isManaged ||
    entry.libraryMatchesContent === true ||
    (entry.status === 'ok' && Boolean(entry.librarySkillId))
  );
}

function isLocalBranchMatchingLibrary(entry: ScannedInstalledEntryDto): boolean {
  if (isLocalEntryDangling(entry) || entry.status === 'broken' || entry.status === 'stale') {
    return false;
  }
  if (entry.libraryMatchesContent === false || isLocalEntryConflict(entry)) {
    return false;
  }
  return isLocalEntryInLibrary(entry);
}

/** Count unique local skills not yet in the library using the same cross-client grouping as LocalSkillsView */
export function computeOverviewUnimportedLocalCount(
  clients: readonly ClientInstalledViewDto[],
): number {
  const buckets = new Map<string, ScannedInstalledEntryDto[]>();
  for (const client of clients) {
    for (const entry of client.entries ?? []) {
      const key = (entry.dirName || entry.displayName).trim().toLowerCase();
      if (!key) continue;
      const list = buckets.get(key);
      if (list) list.push(entry);
      else buckets.set(key, [entry]);
    }
  }

  let unimportedCount = 0;
  for (const entries of buckets.values()) {
    const hashes = new Set<string>();
    for (const entry of entries) {
      const hash = (entry.contentHash ?? '').trim();
      if (hash) hashes.add(hash);
    }
    const isDiffVersions = entries.length > 1 && hashes.size >= 2;
    const hasConflict = entries.some(
      (entry) => isLocalEntryConflict(entry) || entry.libraryMatchesContent === false,
    );
    const inLibrary = isDiffVersions
      ? entries.every(isLocalBranchMatchingLibrary)
      : !hasConflict && entries.some(isLocalEntryInLibrary);
    const allDangling = entries.every(isLocalEntryDangling);
    if (!inLibrary && !allDangling) {
      unimportedCount += 1;
    }
  }
  return unimportedCount;
}

export interface OverviewStatsBucket {
  key: string;
  label: string;
  ok: number;
  error: number;
}

export interface OverviewStatsTotals {
  calls: number;
  ok: number;
  error: number;
  successRate: number;
  todayCalls: number;
}

export interface OverviewTopServer {
  id: string;
  calls: number;
  error: number;
  sharePct: number;
  estimatedTokens: number;
}

export interface OverviewTopTool {
  serverId: string;
  toolName: string;
  calls: number;
  error: number;
  sharePct: number;
}

export interface OverviewTopClient {
  clientId: string;
  calls: number;
  error: number;
  sharePct: number;
}

export interface OverviewContextServer {
  id: string;
  toolsCount: number;
  tokens: number;
  sharePct: number;
}

export interface OverviewContextBreakdown {
  totalTokens: number;
  servers: OverviewContextServer[];
}

export interface OverviewIdleServer {
  id: string;
  estimatedTokens: number;
}

export interface OverviewStatsResponse {
  range: OverviewStatsRange;
  buckets: OverviewStatsBucket[];
  totals: OverviewStatsTotals;
  topServers: OverviewTopServer[];
  topTools: OverviewTopTool[];
  topClients: OverviewTopClient[];
  contextBreakdown: OverviewContextBreakdown;
  idleServers: OverviewIdleServer[];
}

export interface OverviewSkillSummary {
  libraryCount: number;
  updatableCount: number;
  unimportedCount: number;
  sharedCount: number;
}

/** Fetch aggregated call telemetry and MCP context breakdown for the given range */
export function fetchOverviewStats(
  range: OverviewStatsRange,
  signal?: AbortSignal,
): Promise<OverviewStatsResponse> {
  const path = `/stats/overview?range=${encodeURIComponent(range)}`;
  return signal
    ? apiRequest<OverviewStatsResponse>(path, { signal })
    : apiRequest<OverviewStatsResponse>(path);
}

/** Fetch read-only library and deduplicated local skill counts for overview strip and prompts */
export async function fetchOverviewSkillSummary(
  signal?: AbortSignal,
): Promise<OverviewSkillSummary | null> {
  const init = signal ? { signal } : {};
  const [listRes, installedRes] = await Promise.allSettled([
    apiRequest<SkillsListResponse>('/skills', init),
    apiRequest<InstalledClientsOverviewResponse>('/skills/installed', init),
  ]);

  if (listRes.status === 'rejected' && installedRes.status === 'rejected') {
    return null;
  }

  const cached = readPageCache<OverviewSkillSummary>(OVERVIEW_SKILL_SUMMARY_CACHE_KEY);
  const skills = listRes.status === 'fulfilled' ? (listRes.value.skills ?? []) : null;
  const clients = installedRes.status === 'fulfilled' ? (installedRes.value.clients ?? []) : null;

  const libraryCount = skills ? skills.length : (cached?.libraryCount ?? 0);
  const updatableCount = skills
    ? skills.filter((s) => s.hasUpstreamUpdate).length
    : (cached?.updatableCount ?? 0);
  const sharedCount = skills
    ? skills.filter((s) => s.installs.some((inst) => inst.targetKind === 'shared')).length
    : (cached?.sharedCount ?? 0);
  const unimportedCount = clients
    ? computeOverviewUnimportedLocalCount(clients)
    : (cached?.unimportedCount ?? 0);

  const summary: OverviewSkillSummary = {
    libraryCount,
    updatableCount,
    unimportedCount,
    sharedCount,
  };
  writePageCache(OVERVIEW_SKILL_SUMMARY_CACHE_KEY, summary);
  return summary;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export interface UseOverviewTelemetryResult {
  stats: OverviewStatsResponse | null;
  loading: boolean;
  error: string | null;
  skillSummary: OverviewSkillSummary | null;
  reload: () => void;
}

/** Manage range-scoped overview telemetry requests, cached snapshots, and debounced live refreshes */
export function useOverviewTelemetry(
  range: OverviewStatsRange,
  enabled: boolean,
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void,
): UseOverviewTelemetryResult {
  const [stats, setStats] = useState<OverviewStatsResponse | null>(
    () => readPageCache<OverviewStatsResponse>(overviewStatsCacheKey(range)) ?? null,
  );
  const [loading, setLoading] = useState<boolean>(
    () => enabled && !readPageCache<OverviewStatsResponse>(overviewStatsCacheKey(range)),
  );
  const [errorState, setErrorState] = useState<{
    range: OverviewStatsRange;
    message: string;
  } | null>(null);
  const [skillSummary, setSkillSummary] = useState<OverviewSkillSummary | null>(
    () => readPageCache<OverviewSkillSummary>(OVERVIEW_SKILL_SUMMARY_CACHE_KEY) ?? null,
  );
  const [statsTick, setStatsTick] = useState(0);
  const [skillTick, setSkillTick] = useState(0);

  const reqSeqRef = useRef(0);

  const reload = useCallback(() => {
    setStatsTick((v) => v + 1);
    setSkillTick((v) => v + 1);
  }, []);

  useEffect(() => {
    if (!enabled || statsTick < 0) return;
    const seq = ++reqSeqRef.current;
    const controller = new AbortController();
    const cachedStats = readPageCache<OverviewStatsResponse>(overviewStatsCacheKey(range)) ?? null;
    if (cachedStats) {
      setStats(cachedStats);
      setLoading(false);
    } else {
      setStats(null);
      setLoading(true);
    }
    setErrorState(null);

    void fetchOverviewStats(range, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || reqSeqRef.current !== seq) return;
        writePageCache(overviewStatsCacheKey(range), res);
        setStats(res);
        setErrorState(null);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || reqSeqRef.current !== seq || isAbortError(err)) return;
        setErrorState({ range, message: err instanceof Error ? err.message : String(err) });
        setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [range, enabled, statsTick]);

  useEffect(() => {
    if (!enabled || skillTick < 0) return;
    const controller = new AbortController();
    void fetchOverviewSkillSummary(controller.signal)
      .then((summary) => {
        if (!controller.signal.aborted && summary) {
          setSkillSummary(summary);
        }
      })
      .catch(() => {
        // Ignore optional skill summary failures on overview
      });
    return () => {
      controller.abort();
    };
  }, [enabled, skillTick]);

  useEffect(() => {
    if (!enabled || !onSubscribeGatewayEvent) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pendingStats = false;
    let pendingSkills = false;
    const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const flush = () => {
      if (pendingStats) {
        pendingStats = false;
        setStatsTick((v) => v + 1);
      }
      if (pendingSkills) {
        pendingSkills = false;
        setSkillTick((v) => v + 1);
      }
    };
    const schedule = (wantStats: boolean, wantSkills: boolean) => {
      pendingStats = pendingStats || wantStats;
      pendingSkills = pendingSkills || wantSkills;
      clearTimeout(timer);
      timer = undefined;
      if (isHidden()) return;
      timer = setTimeout(flush, 600);
    };
    const onVisibilityChange = () => {
      if (!isHidden() && (pendingStats || pendingSkills)) {
        schedule(false, false);
      }
    };
    const unsubscribe = onSubscribeGatewayEvent((ev) => {
      if (ev.type === 'call_finished') schedule(true, false);
      else if (ev.type === 'skills_changed') schedule(false, true);
      else if (ev.type === 'resync_required') schedule(true, true);
    });
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      unsubscribe();
    };
  }, [enabled, onSubscribeGatewayEvent]);

  const cachedForRange =
    enabled && (!stats || stats.range !== range)
      ? (readPageCache<OverviewStatsResponse>(overviewStatsCacheKey(range)) ?? null)
      : null;
  const activeStats = stats && stats.range === range ? stats : cachedForRange;
  const activeError = errorState && errorState.range === range ? errorState.message : null;
  const activeLoading = loading || (enabled && !activeStats && !activeError);

  return {
    stats: activeStats,
    loading: activeLoading,
    error: activeError,
    skillSummary,
    reload,
  };
}
