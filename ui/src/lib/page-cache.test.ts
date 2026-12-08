import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bootstrapTokenFromHash,
  clearAdminToken,
  fetchOverview,
  getAdminToken,
  setAdminToken,
  UnauthorizedError,
} from '@/lib/api';
import { clearPageCache, readPageCache, writePageCache } from '@/lib/page-cache';

describe('page-cache storage and auth invalidation', () => {
  const sessionStore = new Map<string, string>();

  beforeEach(() => {
    clearPageCache();
    sessionStore.clear();
    sessionStore.set('zevan_admin_token', 'zv_adm_test_initial');
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => sessionStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        sessionStore.set(k, v);
      },
      removeItem: (k: string) => {
        sessionStore.delete(k);
      },
    });
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/ui/', search: '' },
      history: { replaceState: vi.fn() },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
  });

  afterEach(() => {
    clearPageCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('supports read, overwrite, prefix clear, full clear, and bounded eviction', () => {
    expect(readPageCache('missing')).toBeUndefined();

    writePageCache('tokens:data', { revision: 'r1' });
    writePageCache('calls:all', [1, 2]);
    writePageCache('calls:failed', [3]);
    expect(readPageCache('tokens:data')).toEqual({ revision: 'r1' });

    writePageCache('tokens:data', { revision: 'r2' });
    expect(readPageCache('tokens:data')).toEqual({ revision: 'r2' });

    clearPageCache('calls:');
    expect(readPageCache('calls:all')).toBeUndefined();
    expect(readPageCache('calls:failed')).toBeUndefined();
    expect(readPageCache('tokens:data')).toEqual({ revision: 'r2' });

    for (let i = 0; i < 70; i += 1) {
      writePageCache(`k-${i}`, i);
    }
    expect(readPageCache('tokens:data')).toBeUndefined();
    expect(readPageCache('k-69')).toBe(69);

    clearPageCache();
    expect(readPageCache('k-69')).toBeUndefined();
  });

  it('clears cache on token change, clearAdminToken, hash bootstrap, and 401 response', async () => {
    writePageCache('tokens:data', { revision: 'r1' });

    // Setting the same token preserves cached entries
    setAdminToken('zv_adm_test_initial');
    expect(readPageCache('tokens:data')).toEqual({ revision: 'r1' });

    // Switching tokens clears cache immediately
    setAdminToken('zv_adm_test_rotated');
    expect(getAdminToken()).toBe('zv_adm_test_rotated');
    expect(readPageCache('tokens:data')).toBeUndefined();

    // clearAdminToken clears both token and cache
    writePageCache('settings:data', { revision: 's1' });
    clearAdminToken();
    expect(getAdminToken()).toBe('');
    expect(readPageCache('settings:data')).toBeUndefined();

    // Bootstrapping a new token from URL hash clears cache
    writePageCache('projects:list', { projects: [], upstreams: [] });
    (window as unknown as { location: { hash: string } }).location.hash = '#token=zv_adm_test_hash';
    bootstrapTokenFromHash();
    expect(getAdminToken()).toBe('zv_adm_test_hash');
    expect(readPageCache('projects:list')).toBeUndefined();

    // 401 response clears cache and throws UnauthorizedError
    writePageCache('tokens:data', { revision: 'r2' });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }),
        ),
    );
    await expect(fetchOverview()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(readPageCache('tokens:data')).toBeUndefined();
  });
});
