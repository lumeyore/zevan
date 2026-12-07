import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  fetchOverview,
  fetchProjectDetail,
  type GatewayEvent,
  resolveAdminToken,
  subscribeGatewayEvents,
} from './api';
import { fetchDesktopAdminToken } from './tauri';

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
});
