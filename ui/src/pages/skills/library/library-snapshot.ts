import { UnauthorizedError } from '@/lib/api';
import { clearPageCache, readPageCache, writePageCache } from '@/lib/page-cache';
import { listSkills, type SkillsListResponse } from '@/lib/skills-api';

const SNAPSHOT_KEY = 'skills:library-snapshot';
const REQUEST_KEY = 'skills:library-request';
const MAX_AGE_MS = 60_000;
type Snapshot = { response: SkillsListResponse; expiresAt: number };

export function readLibrarySnapshot(): SkillsListResponse | undefined {
  const snapshot = readPageCache<Snapshot>(SNAPSHOT_KEY);
  if (snapshot && snapshot.expiresAt > Date.now()) return snapshot.response;
  if (snapshot) clearPageCache(SNAPSHOT_KEY);
}

/** /skills is same-origin and global. Cache invalidation also retires the associated read. */
export function refreshLibrarySnapshot(): Promise<SkillsListResponse | null> {
  const pending = readPageCache<Promise<SkillsListResponse | null>>(REQUEST_KEY);
  if (pending) return pending;
  const current = () => readPageCache(REQUEST_KEY) === request;
  const request = Promise.resolve().then(async () => {
    if (!current()) return null;
    try {
      const response = await listSkills(current);
      if (!current()) return null;
      writePageCache(SNAPSHOT_KEY, { response, expiresAt: Date.now() + MAX_AGE_MS });
      return response;
    } catch (error) {
      if (current() || error instanceof UnauthorizedError) throw error;
      return null;
    } finally {
      if (current()) clearPageCache(REQUEST_KEY);
    }
  });
  writePageCache(REQUEST_KEY, request);
  return request;
}
