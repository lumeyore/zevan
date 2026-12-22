import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import {
  buildDirectTargetKey,
  cancelSkillScan,
  createSkillScanController,
  type DirectInstallTargetInput,
  type MultiTargetInstallResponse,
  mergeMultiTargetInstallResults,
  retryFailedInstallTargets,
  type SkillDiscoveryEventDto,
  selectRetryableInstallTargets,
  streamSkillScan,
} from '@/lib/skills-v030-api';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function stubSessionStorage(token = 'test-admin-token'): void {
  const store = new Map<string, string>([['zevan_admin_token', token]]);
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  });
}

function makeSseStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(enc.encode(chunk));
      }
      controller.close();
    },
  });
}

function makeControllableSseStream(): {
  stream: ReadableStream<Uint8Array>;
  push: (chunk: string) => void;
  close: () => void;
} {
  const enc = new TextEncoder();
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
    },
    cancel() {
      closed = true;
      ctrl = null;
    },
  });
  return {
    stream,
    push(chunk: string) {
      if (!closed && ctrl) ctrl.enqueue(enc.encode(chunk));
    },
    close() {
      if (!closed && ctrl) {
        closed = true;
        ctrl.close();
      }
    },
  };
}

describe('skills-v030-scan cancellation, SSE framing, restart recovery, and retry key normalization', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('prevents stale run1.cancel() and idle controller.cancel() from cancelling run2 and forwards scoped cancel payloads', async () => {
    stubSessionStorage('tok-cancel-scope');
    const stream1 = makeControllableSseStream();
    const stream2 = makeControllableSseStream();
    let streamCalls = 0;
    const cancelBodies: Array<unknown> = [];

    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/v1/skills/scan/cancel') {
        cancelBodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, cancelled: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      streamCalls += 1;
      const body = streamCalls === 1 ? stream1.stream : stream2.stream;
      return Promise.resolve(
        new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const controller = createSkillScanController();
    // Idle cancel skips backend notification
    await expect(controller.cancel()).resolves.toBeNull();
    expect(cancelBodies).toEqual([]);

    const events: string[] = [];
    const run1 = controller.start({
      onEvent: (ev) => events.push(`r1:${ev.type}@${ev.generation}`),
    });
    await vi.waitFor(() => expect(streamCalls).toBe(1));
    stream1.push(
      'event: scan_started\ndata: {"type":"scan_started","scanId":"scan-1","generation":1,"totalSources":2}\n\n',
    );
    await vi.waitFor(() => expect(events).toEqual(['r1:scan_started@1']));

    const run2 = controller.start({
      onEvent: (ev) => events.push(`r2:${ev.type}@${ev.generation}`),
    });
    await vi.waitFor(() => expect(streamCalls).toBe(2));
    stream1.close();
    await expect(run1.promise).resolves.toMatchObject({ status: 'superseded' });

    // Stale run1.cancel() must not notify server or affect active run2
    await expect(run1.cancel()).resolves.toBeNull();
    expect(cancelBodies).toEqual([]);

    stream2.push(
      'event: scan_started\ndata: {"type":"scan_started","scanId":"scan-2","generation":2,"totalSources":1}\n\n',
    );
    stream2.push(
      'event: scan_completed\ndata: {"type":"scan_completed","scanId":"scan-2","generation":2,"completedSources":1,"failedSources":0}\n\n',
    );
    stream2.close();
    await expect(run2.promise).resolves.toMatchObject({
      status: 'completed',
      scanId: 'scan-2',
      generation: 2,
      completedSources: 1,
      failedSources: 0,
    });

    // Post-completion cancel on handle and idle controller both skip backend notification
    await expect(run2.cancel()).resolves.toBeNull();
    await expect(controller.cancel()).resolves.toBeNull();
    expect(cancelBodies).toEqual([]);
  });

  it('sends scoped scanId and generation when cancelling an active run even after external signal abort', async () => {
    stubSessionStorage('tok-abort-cancel');
    const stream = makeControllableSseStream();
    const cancelBodies: Array<unknown> = [];

    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/v1/skills/scan/cancel') {
        cancelBodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, cancelled: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(
        new Response(stream.stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const controller = createSkillScanController();
    const externalAbort = new AbortController();
    const received: SkillDiscoveryEventDto[] = [];
    const run = controller.start({
      signal: externalAbort.signal,
      onEvent: (ev) => received.push(ev),
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    stream.push(
      'data: {"type":"scan_started","scanId":"scan-7","generation":7,"totalSources":3}\n\n',
    );
    await vi.waitFor(() => expect(received).toHaveLength(1));

    // Matches workspace-discovery cancelDiscovery: abort external signal then invoke controller.cancel()
    externalAbort.abort();
    const res = await controller.cancel({ notifyServer: true });
    expect(res).toEqual({ ok: true, cancelled: true });
    expect(cancelBodies).toEqual([{ scanId: 'scan-7', generation: 7 }]);

    // Subsequent cancel is a no-op
    await expect(controller.cancel({ notifyServer: true })).resolves.toBeNull();
    expect(cancelBodies).toHaveLength(1);
    stream.close();
    await expect(run.promise).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('supports backward-compatible cancelSkillScan overloads with optional payload and AbortSignal', async () => {
    const reqSpy = vi.spyOn(api, 'apiRequest').mockResolvedValue({ ok: true, cancelled: true });
    const sendSpy = vi.spyOn(api, 'sendJson').mockResolvedValue({ ok: true, cancelled: true });
    const ac = new AbortController();

    await cancelSkillScan(ac.signal);
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/scan/cancel', {
      method: 'POST',
      signal: ac.signal,
    });

    await cancelSkillScan({ scanId: ' scan-9 ', generation: 9 });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/scan/cancel', 'POST', {
      scanId: 'scan-9',
      generation: 9,
    });

    await cancelSkillScan({ scanId: 'scan-9', generation: 9 }, ac.signal);
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/scan/cancel', {
      method: 'POST',
      signal: ac.signal,
      body: JSON.stringify({ scanId: 'scan-9', generation: 9 }),
    });
  });

  it('rejects premature SSE EOF and scan_failed frames instead of reporting completed', async () => {
    stubSessionStorage('tok-eof');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          makeSseStream([
            'data: {"type":"scan_started","scanId":"scan-1","generation":1,"totalSources":2}\n\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          makeSseStream([
            'data: {"type":"scan_started","scanId":"scan-2","generation":2,"totalSources":2}\n\n',
            'event: scan_failed\ndata: {"type":"scan_failed","scanId":"scan-2","generation":2,"errorCode":"STORAGE_ERROR","errorMessage":"db busy"}\n\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const eofHandle = streamSkillScan({ onEvent: () => {} });
    await expect(eofHandle.promise).rejects.toThrow(
      'Skill scan stream ended before scan_completed',
    );

    const failHandle = streamSkillScan({ onEvent: () => {} });
    await expect(failHandle.promise).rejects.toMatchObject({
      name: 'ApiError',
      code: 'STORAGE_ERROR',
      message: 'db busy',
    });
  });

  it('parses cross-chunk CRLF frame boundaries and accepts lower generations after backend restart', async () => {
    stubSessionStorage('tok-crlf-restart');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          makeSseStream([
            'event: scan_started\rdata: {"type":"scan_started","scanId":"scan-5","generation":5,"totalSources":1}\r',
            '\n\r',
            '\nevent: scan_completed\r\ndata: {"type":"scan_completed","scanId":"scan-5","generation":5,"completedSources":1,"failedSources":0}\r',
            '\n\r\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          makeSseStream([
            'data: {"type":"scan_started","scanId":"scan-1","generation":1,"totalSources":1}\n\n',
            'data: {"type":"scan_completed","scanId":"scan-1","generation":1,"completedSources":1,"failedSources":0}\n\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const controller = createSkillScanController();
    const firstEvents: string[] = [];
    const run1 = controller.start({
      onEvent: (ev) => firstEvents.push(`${ev.type}@${ev.generation}`),
    });
    await expect(run1.promise).resolves.toMatchObject({
      status: 'completed',
      scanId: 'scan-5',
      generation: 5,
    });
    expect(firstEvents).toEqual(['scan_started@5', 'scan_completed@5']);
    expect(controller.getLatestGeneration()).toBe(5);

    // Gateway restart resets backend generation counter back to 1
    const secondEvents: string[] = [];
    const run2 = controller.start({
      onEvent: (ev) => secondEvents.push(`${ev.type}@${ev.generation}`),
    });
    await expect(run2.promise).resolves.toMatchObject({
      status: 'completed',
      scanId: 'scan-1',
      generation: 1,
    });
    expect(secondEvents).toEqual(['scan_started@1', 'scan_completed@1']);
    expect(controller.getLatestGeneration()).toBe(1);
  });

  it('normalizes copilot alias, trimmed targetId, and non-project targetClientId so retries never rewrite installed targets', async () => {
    expect(
      buildDirectTargetKey({
        targetKind: 'project',
        targetId: ' repo ',
        targetClientId: 'copilot',
      }),
    ).toBe('project:repo:vscode');
    expect(
      buildDirectTargetKey({
        targetKind: 'client',
        targetId: ' copilot ',
        targetClientId: 'copilot',
      }),
    ).toBe('client:vscode:');
    expect(
      buildDirectTargetKey({
        targetKind: 'client',
        targetId: ' codex ',
        targetClientId: 'codex',
      }),
    ).toBe('client:codex:');
    expect(
      buildDirectTargetKey({
        targetKind: 'shared',
        targetId: ' shared ',
        targetClientId: 'claude-code',
      }),
    ).toBe('shared:shared:');

    const originalTargets: DirectInstallTargetInput[] = [
      { targetKind: 'project', targetId: ' repo ', targetClientId: 'copilot', mode: 'copy' },
      { targetKind: 'client', targetId: 'codex', targetClientId: 'codex', mode: 'copy' },
      { targetKind: 'client', targetId: ' copilot ', targetClientId: 'copilot', mode: 'copy' },
      { targetKind: 'client', targetId: 'windsurf', targetClientId: 'windsurf', mode: 'copy' },
    ];

    const previous: MultiTargetInstallResponse = {
      skillId: 'sk-norm',
      createdLibraryCopy: true,
      succeededCount: 3,
      conflictCount: 0,
      failedCount: 1,
      results: [
        {
          targetKind: 'project',
          targetId: 'repo',
          targetClientId: 'vscode',
          targetName: 'repo',
          status: 'installed',
        },
        {
          targetKind: 'client',
          targetId: 'codex',
          targetClientId: '',
          targetName: 'Codex',
          status: 'installed',
        },
        {
          targetKind: 'client',
          targetId: 'vscode',
          targetClientId: '',
          targetName: 'VS Code',
          status: 'installed',
        },
        {
          targetKind: 'client',
          targetId: 'windsurf',
          targetClientId: '',
          targetName: 'Windsurf',
          status: 'failed',
          errorCode: 'install_failed',
          errorMessage: 'transient error',
        },
      ],
    };

    expect(selectRetryableInstallTargets(previous.results, originalTargets)).toEqual([
      {
        targetKind: 'client',
        targetId: 'windsurf',
        targetClientId: 'windsurf',
        mode: 'copy',
        forceOverwrite: false,
      },
    ]);

    const sendSpy = vi.spyOn(api, 'sendJson').mockResolvedValueOnce({
      skillId: 'sk-norm',
      createdLibraryCopy: false,
      succeededCount: 1,
      conflictCount: 0,
      failedCount: 0,
      results: [
        {
          targetKind: 'client',
          targetId: 'windsurf',
          targetClientId: '',
          targetName: 'Windsurf',
          status: 'installed',
        },
      ],
    } satisfies MultiTargetInstallResponse);

    const retried = await retryFailedInstallTargets(previous, originalTargets);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(retried.retriedTargets).toHaveLength(1);
    expect(retried.outcome.results).toHaveLength(4);
    expect(retried.outcome.succeededCount).toBe(4);
    expect(retried.outcome.failedCount).toBe(0);

    const merged = mergeMultiTargetInstallResults(previous, {
      skillId: 'sk-norm',
      createdLibraryCopy: false,
      succeededCount: 1,
      conflictCount: 0,
      failedCount: 0,
      results: [
        {
          targetKind: 'project',
          targetId: ' repo ',
          targetClientId: 'copilot',
          targetName: 'repo',
          status: 'installed',
        },
      ],
    });
    expect(merged.results).toHaveLength(4);
  });

  it('declares exported v0.3.0 scan functions using standard function declarations', () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'ui', 'src', 'lib', 'skills-v030-scan.ts'),
      'utf8',
    );
    const badConstFns = Array.from(
      src.matchAll(/^\s*export\s+(?:const|let|var)\s+([A-Za-z_$]\w*)\s*=/gm),
      (m) => m[1],
    );
    expect(badConstFns).toEqual([]);
  });
});
