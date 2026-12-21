import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  apiRequest,
  bootstrapTokenFromHash,
  fetchOverview,
  fetchProjectDetail,
  type GatewayEvent,
  getAdminToken,
  resolveAdminToken,
  subscribeGatewayEvents,
} from './api';
import { fetchDesktopAdminToken } from './tauri';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('T-08 structured errors and SSE resync_required', () => {
  beforeEach(() => {
    const store = new Map<string, string>([['zevan_admin_token', 'test-admin-token']]);
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('parses code, error and requestId into ApiError with header fallback', async () => {
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'NOT_FOUND',
            error: '目标不存在: missing',
            requestId: 'req-body-123',
          }),
          {
            status: 404,
            headers: {
              'Content-Type': 'application/json',
              'X-Zevan-Request-Id': 'req-body-123',
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'fallback msg' }), {
          status: 500,
          headers: {
            'Content-Type': 'application/json',
            'X-Zevan-Request-Id': 'req-hdr-456',
          },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    try {
      await fetchProjectDetail('missing');
      expect.unreachable('should throw ApiError');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(404);
      expect(apiErr.code).toBe('NOT_FOUND');
      expect(apiErr.requestId).toBe('req-body-123');
      expect(apiErr.message).toBe('目标不存在: missing');
    }

    try {
      await fetchOverview();
      expect.unreachable('should throw ApiError');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(500);
      expect(apiErr.requestId).toBe('req-hdr-456');
    }
  });

  it('delivers resync_required SSE frames to subscribers', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'event: resync_required\ndata: {"type":"resync_required","skipped":17}\n\n',
          ),
        );
      },
    });
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValue(
        new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const received: GatewayEvent[] = [];
    const unsubscribe = subscribeGatewayEvents((ev) => {
      received.push(ev);
    });

    await vi.waitFor(() => {
      expect(received).toHaveLength(1);
    });
    unsubscribe();

    expect(received[0]).toEqual({ type: 'resync_required', skipped: 17 });
  });

  it('deduplicates concurrent desktop admin token IPC requests', async () => {
    sessionStorage.removeItem('zevan_admin_token');
    let resolveInvoke!: (val: string) => void;
    const invokeMock = vi.fn().mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveInvoke = resolve;
        }),
    );
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      __TAURI__: {
        core: {
          invoke: invokeMock,
        },
      },
    });

    const p1 = resolveAdminToken();
    const p2 = resolveAdminToken();
    const p3 = fetchDesktopAdminToken();

    resolveInvoke('zv_adm_single_flight_123');
    const [t1, t2, t3] = await Promise.all([p1, p2, p3]);
    expect(t1).toBe('zv_adm_single_flight_123');
    expect(t2).toBe('zv_adm_single_flight_123');
    expect(t3).toBe('zv_adm_single_flight_123');
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('keeps Rust GatewayEvent::event_name() in exact parity with generated GatewayEvent union', () => {
    const rustDto = fs.readFileSync(
      path.join(REPO_ROOT, 'crates', 'zevan-core', 'src', 'api', 'dto', 'mod.rs'),
      'utf8',
    );
    const tsEvent = fs.readFileSync(
      path.join(REPO_ROOT, 'ui', 'src', 'lib', 'generated', 'GatewayEvent.ts'),
      'utf8',
    );

    const fnMatch = rustDto.match(
      /pub fn event_name\(&self\)\s*->\s*&'static str\s*\{([\s\S]*?)\n\s*\}/,
    );
    expect(fnMatch).not.toBeNull();
    const rustNames = Array.from(
      (fnMatch?.[1] ?? '').matchAll(/=>\s*"([a-z0-9_]+)"/g),
      (m) => m[1],
    ).sort();
    const tsNames = Array.from(tsEvent.matchAll(/"type":\s*"([a-z0-9_]+)"/g), (m) => m[1]).sort();

    expect(rustNames.length).toBeGreaterThanOrEqual(11);
    expect(tsNames).toEqual(rustNames);
  });

  it('declares all exported API verb methods with standard function declarations', async () => {
    const apiSrc = fs.readFileSync(path.join(REPO_ROOT, 'ui', 'src', 'lib', 'api.ts'), 'utf8');
    const verbPrefixRe =
      /^(?:fetch|create|update|delete|list|clear|sync|import|export|preview|start|stop|restart|probe|test)(?:[A-Z]|$)/;
    const fnDecls = new Set(
      Array.from(
        apiSrc.matchAll(/^\s*export\s+(?:async\s+)?function\s+([A-Za-z_$]\w*)\b/gm),
        (m) => m[1],
      ),
    );
    const badConstDecls = Array.from(
      apiSrc.matchAll(/^\s*export\s+(?:const|let|var)\s+([A-Za-z_$]\w*)\b/gm),
      (m) => m[1],
    ).filter((name) => verbPrefixRe.test(name));
    expect(badConstDecls).toEqual([]);

    const apiModule = await import('./api');
    const exportedVerbMethods = Object.entries(apiModule)
      .filter(([name, value]) => typeof value === 'function' && verbPrefixRe.test(name))
      .map(([name]) => name)
      .sort();
    expect(exportedVerbMethods.length).toBeGreaterThanOrEqual(20);
    expect(exportedVerbMethods.filter((name) => !fnDecls.has(name))).toEqual([]);
  });

  it('rejects unsafe admin API paths before fetch and survives malformed #token hash encoding', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const badPath of ['//evil.example/steal', '/../gateway', 'https://evil.example/api']) {
      await expect(apiRequest(badPath)).rejects.toThrow('Invalid admin API path');
    }
    expect(fetchMock).not.toHaveBeenCalled();

    const replaceState = vi.fn();
    vi.stubGlobal('window', {
      location: { hash: '#token=%E0%A4%A', pathname: '/ui/', search: '' },
      history: { replaceState },
    });
    expect(() => bootstrapTokenFromHash()).not.toThrow();
    expect(replaceState).toHaveBeenCalledWith(null, '', '/ui/');
    expect(getAdminToken()).toBe('%E0%A4%A');
  });
});
