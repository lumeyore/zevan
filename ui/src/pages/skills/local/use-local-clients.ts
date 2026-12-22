import { type MutableRefObject, useCallback, useEffect, useRef, useState } from 'react';
import { getErrorMessage } from '@/lib/format';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { clearPageCache, readPageCache, writePageCache } from '@/lib/page-cache';
import { type ClientInstalledViewDto, listInstalledSkillClients } from '@/lib/skills-api';
import { buildSkillGroupKey } from './local-skill-aggregation';
import { ALL_LOCAL_CLIENTS_TARGET_ID } from './local-skills-helpers';

const LOCAL_CLIENTS_CACHE_KEY = 'skills:local:clients';
const LOCAL_CLIENTS_CACHE_TTL_MS = 15_000;

interface LocalClientsCacheEntry {
  clients: ClientInstalledViewDto[];
  fetchedAt: number;
}

function isFreshLocalClientsCache(
  entry: LocalClientsCacheEntry | null | undefined,
): entry is LocalClientsCacheEntry {
  return (
    Boolean(entry) &&
    typeof entry?.fetchedAt === 'number' &&
    Date.now() - entry.fetchedAt < LOCAL_CLIENTS_CACHE_TTL_MS
  );
}

/** Reads cached installed clients for immediate first-paint hydration before network revalidation */
export function readInitialLocalClientsCache(): ClientInstalledViewDto[] | null {
  return readPageCache<LocalClientsCacheEntry>(LOCAL_CLIENTS_CACHE_KEY)?.clients ?? null;
}

const PENDING_KEY = 'skills:local:clients:pending';

// A tab switch can happen during the scan. Share that work, but never restore an invalidated snapshot.
function requestLocalClients() {
  const pending = readPageCache<Promise<ClientInstalledViewDto[]>>(PENDING_KEY);
  if (pending) return pending;
  const request: Promise<ClientInstalledViewDto[]> = listInstalledSkillClients()
    .then(({ clients = [] }) => {
      if (readPageCache(PENDING_KEY) === request) {
        writePageCache(LOCAL_CLIENTS_CACHE_KEY, { clients, fetchedAt: Date.now() });
      }
      return clients;
    })
    .finally(() => {
      if (readPageCache(PENDING_KEY) === request) clearPageCache(PENDING_KEY);
    });
  writePageCache(PENDING_KEY, request);
  return request;
}

function localCount(clients: ClientInstalledViewDto[]) {
  const keys = new Set<string>();
  for (const client of clients) {
    for (const entry of client.entries) {
      const key = buildSkillGroupKey(entry);
      if (key) keys.add(key);
    }
  }
  return keys.size;
}

/** Warm the badge without mounting the local pane or blocking the initial library render. */
export function useLocalTabCount(enabled: boolean, refreshTrigger: number) {
  const [count, setCount] = useState<number | null>(() => {
    const cached = readInitialLocalClientsCache();
    return cached ? localCount(cached) : null;
  });
  const lastRefresh = useRef(refreshTrigger);
  useEffect(() => {
    if (!enabled) return;
    const changed = lastRefresh.current !== refreshTrigger;
    lastRefresh.current = refreshTrigger;
    const cached = readPageCache<LocalClientsCacheEntry>(LOCAL_CLIENTS_CACHE_KEY);
    if (!changed && isFreshLocalClientsCache(cached)) {
      setCount(localCount(cached.clients));
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const clients = await requestLocalClients();
        if (!cancelled) setCount(localCount(clients));
      } catch {
        // A failed scan is not an empty list. Opening the local pane will retry.
        if (!cancelled) setCount(null);
      }
    }, 50);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, refreshTrigger]);
  return [count, setCount] as const;
}

export interface UseLocalClientsOptions {
  active: boolean;
  isVisibilityControlled: boolean;
  refreshTrigger: number;
  activeTargetIdRef: MutableRefObject<string | null>;
  setActiveTargetId: (targetId: string | null) => void;
  loadFailedMessage: string;
}

/** Manages installed skill client scanning and 15s TTL caching. */
export function useLocalClients({
  active,
  isVisibilityControlled,
  refreshTrigger,
  activeTargetIdRef,
  setActiveTargetId,
  loadFailedMessage,
}: UseLocalClientsOptions) {
  const [clients, setClients] = useState<ClientInstalledViewDto[]>(
    () => readInitialLocalClientsCache() ?? [],
  );
  const [loading, setLoading] = useState<boolean>(() => !readInitialLocalClientsCache());
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const isMounted = useIsMounted();
  const reqSeqRef = useRef(0);
  const didMountRef = useRef(false);
  const lastRefreshRef = useRef(refreshTrigger);
  const lastActiveRef = useRef(active);

  const loadClients = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setRefreshing(true);
    setLoadError(null);
    try {
      const next = await requestLocalClients();
      if (!isMounted() || seq !== reqSeqRef.current) return;
      setClients(next);
      const currentTarget = activeTargetIdRef.current;
      if (
        currentTarget !== null &&
        currentTarget !== ALL_LOCAL_CLIENTS_TARGET_ID &&
        !next.some((item) => item.targetId === currentTarget)
      ) {
        setActiveTargetId(ALL_LOCAL_CLIENTS_TARGET_ID);
      }
    } catch (err: unknown) {
      if (!isMounted() || seq !== reqSeqRef.current) return;
      setLoadError(getErrorMessage(err, loadFailedMessage));
    } finally {
      if (isMounted() && seq === reqSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [activeTargetIdRef, isMounted, loadFailedMessage, setActiveTargetId]);

  /** Bypasses the 15s TTL cache and immediately re-scans GET /skills/installed */
  const forceRefresh = useCallback(async () => {
    clearPageCache(LOCAL_CLIENTS_CACHE_KEY);
    await loadClients();
  }, [loadClients]);

  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      lastRefreshRef.current = refreshTrigger;
      lastActiveRef.current = active;
      const cached = readPageCache<LocalClientsCacheEntry>(LOCAL_CLIENTS_CACHE_KEY);
      if (!isVisibilityControlled || !isFreshLocalClientsCache(cached)) {
        void loadClients();
      }
      return;
    }

    const refreshChanged = lastRefreshRef.current !== refreshTrigger;
    lastRefreshRef.current = refreshTrigger;
    const becameActive = !lastActiveRef.current && active;
    lastActiveRef.current = active;

    // A hidden pane still owns the visible tab count after its first visit.
    if (refreshChanged) {
      void loadClients();
      return;
    }

    if (becameActive) {
      const cached = readPageCache<LocalClientsCacheEntry>(LOCAL_CLIENTS_CACHE_KEY);
      if (!isFreshLocalClientsCache(cached)) void loadClients();
    }
  }, [active, isVisibilityControlled, loadClients, refreshTrigger]);

  return { clients, loading, refreshing, loadError, loadClients, forceRefresh, isMounted };
}
