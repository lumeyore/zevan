import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useRef,
  useState,
} from 'react';
import {
  fetchUpstreamDetail,
  type ProjectSummary,
  type ServiceOverridesListResponse,
  type UpstreamDef,
  type UpstreamDetail,
  type UpstreamSummary,
  updateUpstream,
} from '@/lib/api';
import { isFreezeSessionToolsEnabled } from '@/lib/cache-protection';
import { getErrorMessage } from '@/lib/format';
import { translate } from '@/lib/locale-store';
import { readPageCache, writePageCache } from '@/lib/page-cache';
import { appToast } from '@/lib/toast';
import { areToolMapsEqual, buildCheckedMapFromDetail, buildToolFilterRules } from '@/lib/tool-trim';

const TOOL_SAVE_DEBOUNCE_MS = 300;

interface PendingToolSave {
  key: string;
  scope: string;
  name: string;
  rev: string;
  def: UpstreamDef;
  names: string[];
  disabled: ReadonlySet<string>;
  server: Record<string, boolean>;
  target: Record<string, boolean>;
}

export interface LatestUpstreamMeta {
  revision: string;
  definition: UpstreamDef;
  serverCheckedMap: Record<string, boolean>;
}

export interface UpstreamDetailCache {
  detail: UpstreamDetail;
  overrides: ServiceOverridesListResponse | null;
}

export interface UpstreamsListCache {
  items: UpstreamSummary[];
  projects: Array<Pick<ProjectSummary, 'id' | 'name' | 'color'>>;
}

/** Resolve service detail header tokens from backend truth unless unsaved local tool toggles exist */
export function resolveLiveServiceTokens(
  detail: Pick<UpstreamDetail, 'estimatedTokens' | 'tools'> | null,
  checkedTools: Readonly<Record<string, boolean>>,
): number {
  if (!detail) return 0;
  const { tools, estimatedTokens } = detail;
  if (!tools.length || tools.every((t) => Boolean(checkedTools[t.originalName]) === t.allowed)) {
    return estimatedTokens ?? 0;
  }
  return tools.reduce(
    (sum, t) =>
      !checkedTools[t.originalName] || t.projectDisabled ? sum : sum + (t.estimatedTokens ?? 0),
    0,
  );
}

/** Persist upstream detail snapshot to page cache while preserving existing overrides when omitted */
export function writeUpstreamDetailCache(
  key: string,
  detail: UpstreamDetail,
  overrides?: ServiceOverridesListResponse | null,
): void {
  const cacheKey = `upstreams:detail:${key}`;
  writePageCache<UpstreamDetailCache>(cacheKey, {
    detail,
    overrides:
      overrides !== undefined
        ? overrides
        : (readPageCache<UpstreamDetailCache>(cacheKey)?.overrides ?? null),
  });
}

export interface UpstreamToolAutosaveRefs {
  mounted: MutableRefObject<boolean>;
  selectedKey: MutableRefObject<string | null>;
  latestMeta: MutableRefObject<Map<string, LatestUpstreamMeta>>;
  detailSeq: MutableRefObject<number>;
  skipReload: MutableRefObject<number>;
  onChanged: MutableRefObject<(() => void) | undefined>;
  reloadDetail: MutableRefObject<(scope: string, name: string) => Promise<void>>;
}

/** Manage debounced, serialized tool enablement persistence and post-save token synchronization */
export function useUpstreamToolAutosave(
  initialDetail: UpstreamDetail | null,
  selectedDetail: UpstreamDetail | null,
  refs: UpstreamToolAutosaveRefs,
  loadList: (forceFetchAll?: boolean) => Promise<UpstreamSummary[] | null>,
  setItems: Dispatch<SetStateAction<UpstreamSummary[]>>,
  setSelectedDetail: Dispatch<SetStateAction<UpstreamDetail | null>>,
) {
  const [checkedTools, setCheckedTools] = useState<Record<string, boolean>>(() =>
    initialDetail ? buildCheckedMapFromDetail(initialDetail) : {},
  );
  const [syncState, setSyncState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [hasPending, setHasPending] = useState(false);

  const pendingRef = useRef<PendingToolSave | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const inFlightRef = useRef<string | null>(null);
  const bannerTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const hasLocalEdits = useCallback(
    (key: string) => pendingRef.current?.key === key || inFlightRef.current === key,
    [],
  );

  const resetSync = useCallback(() => {
    clearTimeout(bannerTimerRef.current);
    bannerTimerRef.current = undefined;
    setSyncState('idle');
  }, []);

  /**
   * Flush pending tool enablement changes to disk immediately
   * - Writes back to the original upstream using snapshot-bound `scope`, `name`, and `revision`
   * - Serializes via Promise chain and coalesces queued edits for the same upstream
   */
  const flush = useCallback((): Promise<void> => {
    clearTimeout(debounceRef.current);
    debounceRef.current = undefined;

    const job = pendingRef.current;
    if (!job) {
      if (refs.mounted.current) setHasPending(false);
      return chainRef.current;
    }
    pendingRef.current = null;
    if (refs.mounted.current) setHasPending(false);

    const run = async () => {
      let targetMap = job.target;
      // Merge additional pending edits queued for the same upstream while flushing
      if (pendingRef.current?.key === job.key) {
        clearTimeout(debounceRef.current);
        debounceRef.current = undefined;
        targetMap = pendingRef.current.target;
        pendingRef.current = null;
        if (refs.mounted.current) setHasPending(false);
      }

      const latest = refs.latestMeta.current.get(job.key);
      const rev = latest?.revision ?? job.rev;
      const baseDef = latest?.definition ?? job.def;
      const serverMap = latest?.serverCheckedMap ?? job.server;
      if (areToolMapsEqual(job.names, serverMap, targetMap)) return;

      const nextTools = buildToolFilterRules(job.names, targetMap, baseDef.tools?.deny || []);
      const nextDef: UpstreamDef = { ...baseDef, tools: nextTools };
      const enabledCount = job.names.filter(
        (n) => Boolean(targetMap[n]) && !job.disabled.has(n),
      ).length;

      inFlightRef.current = job.key;
      if (refs.mounted.current && refs.selectedKey.current === job.key) {
        clearTimeout(bannerTimerRef.current);
        setSyncState('saving');
      }

      const patchList = (patch: Partial<UpstreamSummary>, syncCache: boolean) => {
        setItems((prev) => {
          const next = prev.map((it) =>
            `${it.scope}/${it.name}` === job.key ? { ...it, ...patch } : it,
          );
          if (syncCache) {
            const cached = readPageCache<UpstreamsListCache>('upstreams:list');
            if (cached) writePageCache('upstreams:list', { ...cached, items: next });
          }
          return next;
        });
      };

      try {
        const res = await updateUpstream(job.scope, job.name, {
          revision: rev,
          definition: nextDef,
        });
        const synced = await fetchUpstreamDetail(job.scope, job.name).catch(() => null);
        const nextRev = synced?.revision || res?.revision || rev;
        refs.latestMeta.current.set(job.key, {
          revision: nextRev,
          definition: synced?.definition ?? nextDef,
          serverCheckedMap: synced ? buildCheckedMapFromDetail(synced) : targetMap,
        });
        if (synced) writeUpstreamDetailCache(job.key, synced);

        if (refs.mounted.current) {
          patchList(
            synced
              ? {
                  exposedTools: synced.tools.filter((t) => t.allowed && !t.projectDisabled).length,
                  estimatedTokens: synced.estimatedTokens,
                  originalEstimatedTokens: synced.originalEstimatedTokens,
                  definition: synced.definition,
                }
              : { exposedTools: enabledCount, definition: nextDef },
            Boolean(synced),
          );
          if (synced && refs.selectedKey.current === job.key) {
            refs.detailSeq.current += 1;
          }
          if (!synced || refs.selectedKey.current === job.key) {
            setSelectedDetail((prev) => {
              if (!prev || `${prev.scope}/${prev.name}` !== job.key) return prev;
              if (synced) return synced;
              const nextDetail: UpstreamDetail = {
                ...prev,
                revision: nextRev,
                definition: nextDef,
                redactedDefinition: { ...prev.redactedDefinition, tools: nextTools },
                tools: prev.tools.map((t) => ({
                  ...t,
                  allowed: Boolean(targetMap[t.originalName]),
                })),
              };
              writeUpstreamDetailCache(job.key, nextDetail);
              return nextDetail;
            });
          }
        }

        if (refs.mounted.current) {
          if (refs.selectedKey.current === job.key) {
            if (pendingRef.current?.key === job.key) {
              setSyncState('saving');
            } else {
              setSyncState('saved');
              if (isFreezeSessionToolsEnabled()) {
                appToast.toolMutationSuccess(translate('upstreams.page.toolsSavedToast'));
              }
              clearTimeout(bannerTimerRef.current);
              bannerTimerRef.current = setTimeout(() => {
                if (refs.mounted.current) setSyncState('idle');
              }, 1600);
            }
          }
          // Refresh overview and sidebar stats; skip redundant local reload only when synced detail succeeded
          if (refs.onChanged.current) {
            if (synced) refs.skipReload.current += 1;
            refs.onChanged.current();
          } else if (!synced) {
            void loadList(true);
            if (refs.selectedKey.current === job.key) {
              void refs.reloadDetail.current(job.scope, job.name);
            }
          }
        }
      } catch (err: unknown) {
        appToast.error(translate('upstreams.page.toolsSaveFailed'), getErrorMessage(err));
        if (
          refs.mounted.current &&
          refs.selectedKey.current === job.key &&
          pendingRef.current?.key !== job.key
        ) {
          setCheckedTools(serverMap);
          setSyncState('idle');
          void refs.reloadDetail.current(job.scope, job.name);
        }
      } finally {
        if (inFlightRef.current === job.key) inFlightRef.current = null;
        if (refs.mounted.current) setHasPending(Boolean(pendingRef.current));
      }
    };

    chainRef.current = chainRef.current.then(run, run);
    return chainRef.current;
  }, [loadList, refs, setItems, setSelectedDetail]);

  const schedule = useCallback(
    (nextMap: Record<string, boolean>, immediate: boolean) => {
      if (!selectedDetail) return;
      const names = (selectedDetail.tools || []).map((t) => t.originalName);
      if (!names.length) return;

      const key = `${selectedDetail.scope}/${selectedDetail.name}`;
      const latest = refs.latestMeta.current.get(key);
      const server =
        pendingRef.current?.key === key
          ? pendingRef.current.server
          : (latest?.serverCheckedMap ?? buildCheckedMapFromDetail(selectedDetail));

      clearTimeout(debounceRef.current);
      debounceRef.current = undefined;

      if (inFlightRef.current !== key && areToolMapsEqual(names, server, nextMap)) {
        pendingRef.current = null;
        setHasPending(false);
        setSyncState('idle');
        return;
      }

      pendingRef.current = {
        key,
        scope: selectedDetail.scope,
        name: selectedDetail.name,
        rev: latest?.revision ?? selectedDetail.revision,
        def: latest?.definition ?? selectedDetail.definition,
        names,
        disabled: new Set(
          (selectedDetail.tools || []).filter((t) => t.projectDisabled).map((t) => t.originalName),
        ),
        server,
        target: nextMap,
      };
      setHasPending(true);

      if (immediate) {
        void flush();
        return;
      }
      debounceRef.current = setTimeout(() => {
        debounceRef.current = undefined;
        void flush();
      }, TOOL_SAVE_DEBOUNCE_MS);
    },
    [selectedDetail, flush, refs],
  );

  const toggleTool = useCallback(
    (toolName: string, nextChecked: boolean) => {
      setCheckedTools((prev) => {
        const nextMap = { ...prev, [toolName]: nextChecked };
        schedule(nextMap, false);
        return nextMap;
      });
    },
    [schedule],
  );

  const bulkToggle = useCallback(
    (enableAll: boolean) => {
      if (!selectedDetail?.tools.length) return;
      const names = selectedDetail.tools.map((t) => t.originalName);
      const nextMap = Object.fromEntries(names.map((n) => [n, enableAll]));
      const key = `${selectedDetail.scope}/${selectedDetail.name}`;
      if (areToolMapsEqual(names, checkedTools, nextMap) && !hasLocalEdits(key)) return;
      setCheckedTools(nextMap);
      schedule(nextMap, true);
    },
    [selectedDetail, checkedTools, hasLocalEdits, schedule],
  );

  const disableTools = useCallback(
    (toolNames: string[]) => {
      if (!selectedDetail || !toolNames.length) return;
      const disableSet = new Set(toolNames);
      const nextMap: Record<string, boolean> = { ...checkedTools };
      for (const t of selectedDetail.tools) {
        if (disableSet.has(t.originalName)) nextMap[t.originalName] = false;
      }
      setCheckedTools(nextMap);
      schedule(nextMap, true);
    },
    [selectedDetail, checkedTools, schedule],
  );

  const cleanup = useCallback(() => {
    clearTimeout(bannerTimerRef.current);
    bannerTimerRef.current = undefined;
    void flush();
  }, [flush]);

  return {
    checkedTools,
    setCheckedTools,
    syncState,
    hasPending,
    hasLocalEdits,
    resetSync,
    flush,
    toggleTool,
    bulkToggle,
    disableTools,
    cleanup,
  };
}
