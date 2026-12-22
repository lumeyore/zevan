const MAX_PAGE_CACHE_ENTRIES = 64;
const pageCache = new Map<string, unknown>();

/** Read an in-memory page snapshot */
export function readPageCache<T>(key: string): T | undefined {
  return pageCache.get(key) as T | undefined;
}

/** Write an in-memory page snapshot */
export function writePageCache<T>(key: string, value: T): void {
  if (pageCache.has(key)) {
    pageCache.delete(key);
  } else if (pageCache.size >= MAX_PAGE_CACHE_ENTRIES) {
    const oldest = pageCache.keys().next().value;
    if (oldest !== undefined) pageCache.delete(oldest);
  }
  pageCache.set(key, value);
}

/** Clear all in-memory page snapshots or those matching a prefix */
export function clearPageCache(prefix?: string): void {
  if (!prefix) {
    pageCache.clear();
    return;
  }
  for (const key of Array.from(pageCache.keys())) {
    if (key.startsWith(prefix)) pageCache.delete(key);
  }
}

let session = 0;
const sessionListeners = new Set<() => void>();

/** Credentials changed; mounted consumers must drop any visible snapshots. */
export function resetPageCacheSession(): void {
  clearPageCache();
  session++;
  for (const listener of sessionListeners) listener();
}

export function readPageCacheSession(): number {
  return session;
}

export function subscribePageCacheSession(listener: () => void): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}
