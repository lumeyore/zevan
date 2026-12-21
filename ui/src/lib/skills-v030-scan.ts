import {
  type AdminStreamPath,
  ApiError,
  apiRequest,
  fetchAdminStream,
  sendJson,
  UnauthorizedError,
} from '@/lib/api';
import type * as G from '@/lib/generated';
import { translate } from '@/lib/locale-store';
import { clearPageCache } from '@/lib/page-cache';

/** Outcome returned once a streaming skill discovery session settles. */
export interface SkillScanStreamOutcome {
  status: 'completed' | 'cancelled' | 'superseded';
  scanId: string | null;
  generation: number | null;
  completedSources: number;
  failedSources: number;
}

/** Options for `streamSkillScan` and `SkillScanSessionController.start`. */
export interface StreamSkillScanOptions {
  sourceKey?: string | null;
  signal?: AbortSignal;
  onEvent: (event: G.SkillDiscoveryEventDto) => void;
}

/** Optional target selector for cancelling a specific backend scan session. */
export interface ScanCancelPayload {
  scanId?: string | null;
  generation?: number | null;
}

/** Cancel options for active SSE skill scans. */
export interface CancelSkillScanOptions {
  notifyServer?: boolean;
}

/** Running handle returned by `streamSkillScan` or `SkillScanSessionController.start`. */
export interface SkillScanStreamHandle {
  promise: Promise<SkillScanStreamOutcome>;
  cancel: (options?: CancelSkillScanOptions) => Promise<G.ScanCancelResponse | null>;
}

/** Monotonic scan session coordinator ensuring cancelled or older streams never overwrite newer results. */
export interface SkillScanSessionController {
  start: (options: StreamSkillScanOptions) => SkillScanStreamHandle;
  cancel: (options?: CancelSkillScanOptions) => Promise<G.ScanCancelResponse | null>;
  getLatestGeneration: () => number;
}

type ParsedScanFrame =
  | { kind: 'event'; event: G.SkillDiscoveryEventDto }
  | {
      kind: 'failed';
      scanId: string;
      generation: number;
      errorCode?: string;
      errorMessage?: string;
    };

interface InternalScanGate {
  isInactive: () => boolean;
  isSuperseded: () => boolean;
  acceptGeneration: (generation: number) => boolean;
  onIdentity?: (scanId: string, generation: number) => void;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === 'object' &&
    value !== null &&
    'aborted' in value &&
    typeof (value as AbortSignal).addEventListener === 'function'
  );
}

function normalizeCancelPayload(payload?: ScanCancelPayload): ScanCancelPayload | undefined {
  if (!payload) return undefined;
  const scanId = payload.scanId?.trim() || undefined;
  const generation =
    typeof payload.generation === 'number' && Number.isFinite(payload.generation)
      ? payload.generation
      : undefined;
  if (scanId === undefined && generation === undefined) return undefined;
  return {
    ...(scanId !== undefined ? { scanId } : {}),
    ...(generation !== undefined ? { generation } : {}),
  };
}

function sendCancelBestEffort(payload?: ScanCancelPayload): Promise<G.ScanCancelResponse | null> {
  return cancelSkillScan(payload).catch(() => null);
}

function bindAbortSignal(signal: AbortSignal | undefined, listener: () => void): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    listener();
    return () => {};
  }
  signal.addEventListener('abort', listener, { once: true });
  return () => signal.removeEventListener('abort', listener);
}

async function throwHttpError(resp: Response): Promise<never> {
  if (resp.status === 401) {
    clearPageCache();
    throw new UnauthorizedError();
  }
  const text = await resp.text().catch(() => '');
  let obj: Record<string, unknown> | null = null;
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'object' && parsed !== null) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = { error: text };
    }
  }
  const msg = typeof obj?.error === 'string' ? obj.error : undefined;
  const code = typeof obj?.code === 'string' ? obj.code : undefined;
  const reqId =
    typeof obj?.requestId === 'string'
      ? obj.requestId
      : (resp.headers.get('X-Zevan-Request-Id') ?? undefined);
  const fallback = translate('common.requestFailedHttp', { status: resp.status });
  throw new ApiError(msg || fallback, resp.status, code, reqId);
}

function parseSseDataFrame(rawFrame: string): ParsedScanFrame | null {
  const dataLines: string[] = [];
  for (const line of rawFrame.split('\n')) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  try {
    const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed.type !== 'string' ||
      typeof parsed.generation !== 'number' ||
      typeof parsed.scanId !== 'string'
    ) {
      return null;
    }
    if (parsed.type === 'scan_failed') {
      return {
        kind: 'failed',
        scanId: parsed.scanId,
        generation: parsed.generation,
        errorCode: typeof parsed.errorCode === 'string' ? parsed.errorCode : undefined,
        errorMessage: typeof parsed.errorMessage === 'string' ? parsed.errorMessage : undefined,
      };
    }
    return { kind: 'event', event: parsed as unknown as G.SkillDiscoveryEventDto };
  } catch {
    return null;
  }
}

/** Cancel a running incremental skill discovery scan on the backend, optionally scoped by scan ID or generation. */
export function cancelSkillScan(signal?: AbortSignal): Promise<G.ScanCancelResponse>;
export function cancelSkillScan(
  payload?: ScanCancelPayload,
  signal?: AbortSignal,
): Promise<G.ScanCancelResponse>;
export function cancelSkillScan(
  payloadOrSignal?: ScanCancelPayload | AbortSignal,
  signalArg?: AbortSignal,
): Promise<G.ScanCancelResponse> {
  const payload = isAbortSignal(payloadOrSignal)
    ? undefined
    : normalizeCancelPayload(payloadOrSignal);
  const signal = isAbortSignal(payloadOrSignal) ? payloadOrSignal : signalArg;
  if (!signal) {
    return sendJson<G.ScanCancelResponse>('/skills/scan/cancel', 'POST', payload);
  }
  return apiRequest<G.ScanCancelResponse>('/skills/scan/cancel', {
    method: 'POST',
    signal,
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
}

function startStreamWithGate(
  options: StreamSkillScanOptions,
  gate: InternalScanGate,
): SkillScanStreamHandle {
  const internalAbort = new AbortController();
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let scanId: string | null = null;
  let generation: number | null = null;
  let settled = false;
  let cancelledLocally = false;

  const unbindAbort = bindAbortSignal(options.signal, () => {
    internalAbort.abort();
    void activeReader?.cancel().catch(() => {});
  });

  const trimmedSource = options.sourceKey?.trim() ?? '';
  const streamPath: AdminStreamPath = trimmedSource
    ? `/skills/scan/stream?${new URLSearchParams({ sourceKey: trimmedSource })}`
    : '/skills/scan/stream';

  const promise = (async (): Promise<SkillScanStreamOutcome> => {
    let completedSources = 0;
    let failedSources = 0;
    let sawCompleted = false;
    let serverCancelled = false;
    let serverFailure: Error | null = null;

    const handleFrame = (rawFrame: string) => {
      if (internalAbort.signal.aborted || gate.isInactive() || serverFailure) return;
      const frame = parseSseDataFrame(rawFrame);
      if (!frame) return;
      const frameGen = frame.kind === 'failed' ? frame.generation : frame.event.generation;
      if (!gate.acceptGeneration(frameGen)) return;

      if (frame.kind === 'failed') {
        scanId = frame.scanId;
        generation = frame.generation;
        gate.onIdentity?.(scanId, generation);
        serverFailure = new ApiError(
          frame.errorMessage || 'Skill scan failed',
          500,
          frame.errorCode,
        );
        return;
      }

      const ev = frame.event;
      scanId = ev.scanId;
      generation = ev.generation;
      gate.onIdentity?.(scanId, generation);
      if (ev.type === 'scan_completed') {
        sawCompleted = true;
        completedSources = ev.completedSources;
        failedSources = ev.failedSources;
      } else if (ev.type === 'scan_cancelled') {
        completedSources = ev.completedSources;
        serverCancelled = true;
      } else if (ev.type === 'source_failed') {
        failedSources += 1;
      }
      options.onEvent(ev);
    };

    const makeOutcome = (status: SkillScanStreamOutcome['status']): SkillScanStreamOutcome => ({
      status,
      scanId,
      generation,
      completedSources,
      failedSources,
    });

    if (internalAbort.signal.aborted || gate.isInactive()) {
      settled = true;
      unbindAbort();
      return makeOutcome(gate.isSuperseded() ? 'superseded' : 'cancelled');
    }

    try {
      const resp = await fetchAdminStream(streamPath, internalAbort.signal);
      if (!resp.ok) await throwHttpError(resp);
      if (!resp.body) throw new Error('SSE response body unavailable');

      const reader = resp.body.getReader();
      activeReader = reader;
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      const drainFrames = (flushAll: boolean) => {
        buffer = flushAll
          ? buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
          : buffer.replace(/\r\n/g, '\n').replace(/\r(?!$)/g, '\n');
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const rawFrame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          handleFrame(rawFrame);
          if (serverFailure) return;
          boundary = buffer.indexOf('\n\n');
        }
        if (flushAll && buffer.trim() && !serverFailure) {
          handleFrame(buffer);
          buffer = '';
        }
      };

      while (!internalAbort.signal.aborted && !gate.isInactive() && !serverFailure) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        drainFrames(false);
      }

      if (serverFailure) {
        void reader.cancel().catch(() => {});
      } else if (!internalAbort.signal.aborted && !gate.isInactive()) {
        buffer += decoder.decode();
        drainFrames(true);
      }

      if (gate.isSuperseded()) return makeOutcome('superseded');
      if (internalAbort.signal.aborted || gate.isInactive() || serverCancelled) {
        return makeOutcome('cancelled');
      }
      if (serverFailure) throw serverFailure;
      if (!sawCompleted) {
        throw new Error('Skill scan stream ended before scan_completed');
      }
      return makeOutcome('completed');
    } catch (err: unknown) {
      if (internalAbort.signal.aborted || gate.isInactive() || isAbortError(err)) {
        return makeOutcome(gate.isSuperseded() ? 'superseded' : 'cancelled');
      }
      throw err;
    } finally {
      settled = true;
      activeReader = null;
      unbindAbort();
    }
  })();

  return {
    promise,
    cancel: async (cancelOptions?: CancelSkillScanOptions) => {
      if (settled || cancelledLocally || gate.isInactive()) return null;
      cancelledLocally = true;
      internalAbort.abort();
      void activeReader?.cancel().catch(() => {});
      if (cancelOptions?.notifyServer === false) return null;
      return sendCancelBestEffort({ scanId, generation });
    },
  };
}

/** Stream incremental per-source skill discovery events over SSE with local generation guarding. */
export function streamSkillScan(options: StreamSkillScanOptions): SkillScanStreamHandle {
  let latestGeneration = 0;
  return startStreamWithGate(options, {
    isInactive: () => false,
    isSuperseded: () => false,
    acceptGeneration: (gen) => {
      if (gen < latestGeneration) return false;
      latestGeneration = gen;
      return true;
    },
  });
}

/** Create a session controller that supersedes prior streams and drops stale SSE generations. */
export function createSkillScanController(): SkillScanSessionController {
  interface ActiveRun {
    state: 'active' | 'settled' | 'cancelled' | 'superseded';
    scanId: string | null;
    generation: number | null;
    serverCancelSent: boolean;
    abort: () => void;
  }

  let latestGeneration = 0;
  let activeRun: ActiveRun | null = null;

  return {
    start(options: StreamSkillScanOptions): SkillScanStreamHandle {
      if (activeRun) {
        activeRun.state = 'superseded';
        activeRun.abort();
        activeRun = null;
      }

      const controller = new AbortController();
      let runGeneration = 0;
      const run: ActiveRun = {
        state: 'active',
        scanId: null,
        generation: null,
        serverCancelSent: false,
        abort: () => controller.abort(),
      };
      activeRun = run;

      const unbindExternal = bindAbortSignal(options.signal, () => {
        if (run.state === 'active') run.state = 'cancelled';
        controller.abort();
      });

      const handle = startStreamWithGate(
        { ...options, signal: controller.signal },
        {
          isInactive: () => run.state !== 'active',
          isSuperseded: () => run.state === 'superseded',
          acceptGeneration: (gen) => {
            if (run.state !== 'active' || gen < runGeneration) return false;
            runGeneration = gen;
            latestGeneration = gen;
            return true;
          },
          onIdentity: (sid, gen) => {
            run.scanId = sid;
            run.generation = gen;
          },
        },
      );

      const cleanup = () => {
        unbindExternal();
        if (run.state === 'active') run.state = 'settled';
        if (activeRun === run) activeRun = null;
      };
      void handle.promise.then(cleanup, cleanup);

      return {
        promise: handle.promise,
        cancel: async (cancelOptions?: CancelSkillScanOptions) => {
          if (run.state !== 'active') return null;
          run.state = 'cancelled';
          if (activeRun === run) activeRun = null;
          controller.abort();
          if (cancelOptions?.notifyServer === false || run.serverCancelSent) return null;
          run.serverCancelSent = true;
          return sendCancelBestEffort({ scanId: run.scanId, generation: run.generation });
        },
      };
    },

    async cancel(cancelOptions?: CancelSkillScanOptions): Promise<G.ScanCancelResponse | null> {
      const targetRun = activeRun;
      if (!targetRun) return null;
      if (targetRun.state === 'active') targetRun.state = 'cancelled';
      activeRun = null;
      targetRun.abort();
      if (cancelOptions?.notifyServer === false || targetRun.serverCancelSent) return null;
      targetRun.serverCancelSent = true;
      return sendCancelBestEffort({
        scanId: targetRun.scanId,
        generation: targetRun.generation,
      });
    },

    getLatestGeneration(): number {
      return latestGeneration;
    },
  };
}
