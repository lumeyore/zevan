const DISMISSED_PENDING_STORAGE_KEY = 'zevan_overview_dismissed_pending';
const MAX_DISMISSED_PENDING_KEYS = 200;

/** Read dismissed overview alerts set, returning empty set on storage errors */
export function readDismissedPendingKeys(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(DISMISSED_PENDING_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((item): item is string => typeof item === 'string' && item.length > 0),
    );
  } catch {
    return new Set();
  }
}

/** Persist dismissed overview alert keys while keeping only recent entries */
export function writeDismissedPendingKeys(keys: Set<string>): void {
  if (typeof window === 'undefined') return;
  try {
    const list = Array.from(keys).slice(-MAX_DISMISSED_PENDING_KEYS);
    window.localStorage.setItem(DISMISSED_PENDING_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // Fall back to in-memory state in private browsing or restricted storage
  }
}

export const getReloadErrorKey = (err: string) => `reload:${err}`;
export const getUnregisteredProjectKey = (detail: string) => `unregistered:${detail}`;
export const getFailedInstanceKey = (scope: string, name: string) => `failed:${scope}:${name}`;
