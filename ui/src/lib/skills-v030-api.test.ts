import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import {
  adoptAndInstallTargets,
  applyPlannedAdopt,
  buildDirectTargetKey,
  cancelSkillScan,
  commitImportAndInstall,
  compareSkillDirs,
  createLatestRequestGuard,
  createSkillScanController,
  type DirectInstallTargetInput,
  fetchSelectionConflictPlan,
  fetchSkillCatalog,
  installSkillTargets,
  type MultiTargetInstallResponse,
  mergeMultiTargetInstallResults,
  previewAdoptPlan,
  previewProjectGitExclude,
  recognizeGitSkillSource,
  retryDiscoverySource,
  retryFailedInstallTargets,
  type SkillDiscoveryEventDto,
  selectRetryableInstallTargets,
  streamSkillScan,
} from '@/lib/skills-api';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function stubSessionStorage(token = 'test-admin-token'): Map<string, string> {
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
  return store;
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

describe('skills-v030-api HTTP contracts, SSE cancellation, stale guards, and safe retry', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('routes all v0.3.0 HTTP endpoints with normalized defaults and AbortSignal support', async () => {
    const reqSpy = vi.spyOn(api, 'apiRequest').mockResolvedValue({});
    const sendSpy = vi.spyOn(api, 'sendJson').mockResolvedValue({});
    const ac = new AbortController();

    await fetchSkillCatalog();
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/catalog');

    await fetchSkillCatalog(ac.signal);
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/catalog', { signal: ac.signal });

    await cancelSkillScan();
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/scan/cancel', 'POST', undefined);

    await retryDiscoverySource({ sourceKey: 'client:windsurf' }, ac.signal);
    expect(reqSpy).toHaveBeenLastCalledWith('/skills/scan/retry-source', {
      method: 'POST',
      signal: ac.signal,
      body: JSON.stringify({ sourceKey: 'client:windsurf' }),
    });

    await fetchSelectionConflictPlan({ selectedDirNames: ['clean-one'] });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/scan/selection-plan', 'POST', {
      selectedDirNames: ['clean-one'],
    });

    await compareSkillDirs({ leftPath: 'D:/a', rightPath: 'D:/b' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/compare-dirs', 'POST', {
      leftPath: 'D:/a',
      rightPath: 'D:/b',
    });

    await previewAdoptPlan({
      actions: [
        { strategy: 'import_selected', dirName: 'demo', chosenPath: 'D:/claude/demo' },
        { strategy: 'keep_versions', dirName: 'duo', items: [{ path: 'D:/cursor/duo' }] },
        { strategy: 'skip' },
      ],
    });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/adopt/preview', 'POST', {
      actions: [
        {
          strategy: 'import_selected',
          dirName: 'demo',
          chosenPath: 'D:/claude/demo',
          variantNote: undefined,
          syncTargets: [],
          replaceOriginalWithLink: false,
        },
        {
          strategy: 'keep_versions',
          dirName: 'duo',
          items: [
            { path: 'D:/cursor/duo', variantNote: undefined, replaceOriginalWithLink: false },
          ],
        },
        { strategy: 'skip' },
      ],
    });

    await applyPlannedAdopt({ actions: [{ strategy: 'skip' }] });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/adopt/planned', 'POST', {
      actions: [{ strategy: 'skip' }],
    });

    await recognizeGitSkillSource({ source: 'owner/repo' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/inspect/git/recognize', 'POST', {
      source: 'owner/repo',
    });

    await installSkillTargets('sk/1', {
      targets: [{ targetKind: 'client', targetId: 'codex' }],
    });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/sk%2F1/install-targets', 'POST', {
      targets: [
        {
          targetKind: 'client',
          targetId: 'codex',
          targetClientId: undefined,
          mode: undefined,
          forceOverwrite: false,
        },
      ],
    });

    await commitImportAndInstall({
      stagingId: 'stg-1',
      selections: [{ subpath: '.' }],
      targets: [{ targetKind: 'client', targetId: 'codex' }],
    });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/import/commit-and-install', 'POST', {
      stagingId: 'stg-1',
      selections: [
        { subpath: '.', dirNameOverride: undefined, variantNote: undefined, extraTags: [] },
      ],
      targets: [
        {
          targetKind: 'client',
          targetId: 'codex',
          targetClientId: undefined,
          mode: undefined,
          forceOverwrite: false,
        },
      ],
    });

    await adoptAndInstallTargets({
      sourcePath: 'D:/claude/handoff',
      targets: [{ targetKind: 'client', targetId: 'codex' }],
    });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/adopt-and-install', 'POST', {
      sourcePath: 'D:/claude/handoff',
      variantNote: undefined,
      targets: [
        {
          targetKind: 'client',
          targetId: 'codex',
          targetClientId: undefined,
          mode: undefined,
          forceOverwrite: false,
        },
      ],
    });

    await previewProjectGitExclude({ projectId: 'proj-1', dirName: 'demo' });
    expect(sendSpy).toHaveBeenLastCalledWith('/skills/git-exclude/preview', 'POST', {
      projectId: 'proj-1',
      dirName: 'demo',
    });
  });

  it('streams multi-chunk SSE discovery frames, handles keepalives, and drops lower generations', async () => {
    stubSessionStorage('tok-sse');
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(
          makeSseStream([
            ': keepalive\r\n\r\nevent: scan_started\r\ndata: {"type":"scan_started","scanId":"scan-2","generation":2,"totalSources":1}\r\n',
            '\r\nevent: source_batch\r\ndata: {"type":"source_batch","scanId":"scan-1","generation":1,"source":{"sourceKey":"shared","targetKind":"shared","targetId":"shared","targetClientId":"","displayName":"Shared","iconId":"shared","rootDir":"/s"},"entries":[]}\r\n\r\n',
            'event: scan_completed\ndata: {"type":"scan_completed","scanId":"scan-2","generation":2,"completedSources":1,"failedSources":0}\n\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const received: SkillDiscoveryEventDto[] = [];
    const handle = streamSkillScan({
      sourceKey: 'client:claude-code',
      onEvent: (ev) => received.push(ev),
    });
    const outcome = await handle.promise;

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/skills/scan/stream?sourceKey=client%3Aclaude-code',
      expect.objectContaining({ method: 'GET', cache: 'no-store' }),
    );
    expect(received.map((e) => `${e.type}@${e.generation}`)).toEqual([
      'scan_started@2',
      'scan_completed@2',
    ]);
    expect(outcome).toEqual({
      status: 'completed',
      scanId: 'scan-2',
      generation: 2,
      completedSources: 1,
      failedSources: 0,
    });
  });

  it('supersedes older scans and notifies backend cancel on explicit cancellation without leaking stale frames', async () => {
    stubSessionStorage('tok-ctrl');
    const stream1 = makeControllableSseStream();
    const stream2 = makeControllableSseStream();
    let streamCalls = 0;

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === '/api/v1/skills/scan/cancel') {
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
    const events: string[] = [];

    const run1 = controller.start({
      onEvent: (ev) => events.push(`r1:${ev.type}@${ev.generation}`),
    });
    await vi.waitFor(() => expect(streamCalls).toBe(1));
    stream1.push(
      'event: scan_started\ndata: {"type":"scan_started","scanId":"scan-1","generation":1,"totalSources":2}\n\n',
    );
    await vi.waitFor(() => expect(events).toEqual(['r1:scan_started@1']));

    // Starting run2 supersedes run1 and discards late run1 frames
    const run2 = controller.start({
      onEvent: (ev) => events.push(`r2:${ev.type}@${ev.generation}`),
    });
    stream1.push(
      'event: scan_completed\ndata: {"type":"scan_completed","scanId":"scan-1","generation":1,"completedSources":2,"failedSources":0}\n\n',
    );
    stream1.close();
    const out1 = await run1.promise;
    expect(out1.status).toBe('superseded');

    await vi.waitFor(() => expect(streamCalls).toBe(2));
    stream2.push(
      'event: scan_started\ndata: {"type":"scan_started","scanId":"scan-2","generation":2,"totalSources":3}\n\n',
    );
    await vi.waitFor(() => expect(controller.getLatestGeneration()).toBe(2));

    // Explicit cancel notifies server and drops subsequent frames
    const cancelResp = await controller.cancel();
    expect(cancelResp).toEqual({ ok: true, cancelled: true });
    stream2.push(
      'event: scan_completed\ndata: {"type":"scan_completed","scanId":"scan-2","generation":2,"completedSources":3,"failedSources":0}\n\n',
    );
    stream2.close();
    const out2 = await run2.promise;
    expect(out2.status).toBe('cancelled');
    expect(events).toEqual(['r1:scan_started@1', 'r2:scan_started@2']);
  });

  it('aborts superseded latest-only requests and discards stale results', async () => {
    const guard = createLatestRequestGuard();
    const resolvers: Array<(v: string) => void> = [];
    let firstAborted = false;

    const firstPromise = guard.run(
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => {
            firstAborted = true;
          });
          resolvers.push(resolve);
        }),
    );

    const secondPromise = guard.run(async () => 'latest-value');
    resolvers[0]?.('stale-value');

    expect(firstAborted).toBe(true);
    await expect(firstPromise).resolves.toEqual({ stale: true, data: null });
    await expect(secondPromise).resolves.toEqual({ stale: false, data: 'latest-value' });
  });

  it('retries only failed or explicitly confirmed conflict targets without rewriting installed or git-tracked targets', async () => {
    const makeRes = (
      targetKind: string,
      targetId: string,
      status: string,
      extra: Partial<MultiTargetInstallResponse['results'][number]> = {},
    ): MultiTargetInstallResponse['results'][number] => ({
      targetKind,
      targetId,
      targetClientId: targetKind === 'project' ? 'shared' : '',
      targetName: targetId,
      targetPath: `/tmp/mock-${targetKind}/${targetId}/handoff`,
      status,
      ...extra,
    });
    const makeConflict = (targetKind: string, targetId: string, gitTracked: boolean) => ({
      skillId: 'sk-handoff',
      targetKind,
      targetId,
      targetClientId: targetKind === 'project' ? 'shared' : '',
      targetPath: `/tmp/mock-${targetKind}/${targetId}/handoff`,
      dirName: 'handoff',
      existingFileCount: 1,
      gitTracked,
    });

    const targets: DirectInstallTargetInput[] = [
      { targetKind: 'client', targetId: 'codex', mode: 'copy' },
      { targetKind: 'client', targetId: 'cursor', mode: 'copy' },
      { targetKind: 'client', targetId: 'windsurf', mode: 'copy' },
      { targetKind: 'project', targetId: 'repo', targetClientId: 'shared', mode: 'copy' },
    ];

    const previous: MultiTargetInstallResponse = {
      skillId: 'sk-handoff',
      createdLibraryCopy: true,
      succeededCount: 1,
      conflictCount: 2,
      failedCount: 1,
      results: [
        makeRes('client', 'codex', 'installed'),
        makeRes('client', 'cursor', 'conflict', {
          conflict: makeConflict('client', 'cursor', false),
        }),
        makeRes('client', 'windsurf', 'failed', {
          errorCode: 'io_error',
          errorMessage: 'permission denied',
        }),
        makeRes('project', 'repo', 'conflict', {
          conflict: makeConflict('project', 'repo', true),
        }),
      ],
    };

    const cursorKey = buildDirectTargetKey(targets[1]);
    const trackedProjectKey = buildDirectTargetKey(targets[3]);

    // Default retry only selects failed windsurf; skips installed codex and unconfirmed conflicts
    expect(selectRetryableInstallTargets(previous.results, targets)).toEqual([
      { targetKind: 'client', targetId: 'windsurf', mode: 'copy', forceOverwrite: false },
    ]);

    // Confirmed conflict adds forceOverwrite: true for cursor, while git-tracked conflict remains blocked
    const sendSpy = vi.spyOn(api, 'sendJson').mockResolvedValueOnce({
      skillId: 'sk-handoff',
      createdLibraryCopy: false,
      succeededCount: 2,
      conflictCount: 0,
      failedCount: 0,
      results: [
        makeRes('client', 'cursor', 'installed'),
        makeRes('client', 'windsurf', 'installed'),
      ],
    } satisfies MultiTargetInstallResponse);

    const retried = await retryFailedInstallTargets(previous, targets, {
      confirmedConflictKeys: [cursorKey, trackedProjectKey],
    });

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith('/skills/sk-handoff/install-targets', 'POST', {
      targets: [
        {
          targetKind: 'client',
          targetId: 'cursor',
          targetClientId: undefined,
          mode: 'copy',
          forceOverwrite: true,
        },
        {
          targetKind: 'client',
          targetId: 'windsurf',
          targetClientId: undefined,
          mode: 'copy',
          forceOverwrite: false,
        },
      ],
    });
    expect(retried.outcome.createdLibraryCopy).toBe(true);
    expect(retried.outcome.succeededCount).toBe(3);
    expect(retried.outcome.conflictCount).toBe(1);
    expect(retried.outcome.failedCount).toBe(0);

    // Retrying again when only git-tracked conflict remains makes zero HTTP requests
    const noop = await retryFailedInstallTargets(retried.outcome, targets, {
      confirmedConflictKeys: [trackedProjectKey],
    });
    expect(noop.retriedTargets).toEqual([]);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Omitted project targetClientId normalizes to 'shared' to match backend response keys
    expect(buildDirectTargetKey({ targetKind: 'project', targetId: 'repo' })).toBe(
      'project:repo:shared',
    );
    expect(
      selectRetryableInstallTargets(
        [makeRes('project', 'repo', 'installed')],
        [{ targetKind: 'project', targetId: 'repo', mode: 'copy' }],
      ),
    ).toEqual([]);

    // Direct merge helper preserves untouched installed records
    const merged = mergeMultiTargetInstallResults(previous, {
      skillId: 'sk-handoff',
      createdLibraryCopy: false,
      succeededCount: 1,
      conflictCount: 0,
      failedCount: 0,
      results: [makeRes('client', 'windsurf', 'installed')],
    });
    expect(merged.results[0].status).toBe('installed');
    expect(merged.succeededCount).toBe(2);
    expect(merged.failedCount).toBe(0);
  });

  it('keeps gateway event subscription isolated when cancelling a skill scan stream and blocks non-allowlisted paths', async () => {
    stubSessionStorage('tok-iso');
    const gatewayStream = makeControllableSseStream();
    const scanStream = makeControllableSseStream();
    const abortSignals = new Map<string, AbortSignal | undefined>();

    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      abortSignals.set(url, init?.signal ?? undefined);
      if (url === '/api/v1/events') {
        return Promise.resolve(
          new Response(gatewayStream.stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
        );
      }
      if (url === '/api/v1/skills/scan/stream') {
        return Promise.resolve(
          new Response(scanStream.stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
        );
      }
      if (url === '/api/v1/skills/scan/cancel') {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, cancelled: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const gwEvents: string[] = [];
    const gwStatuses: boolean[] = [];
    const unsubscribeGw = api.subscribeGatewayEvents(
      (ev) => gwEvents.push(ev.type),
      (connected) => gwStatuses.push(connected),
    );
    await vi.waitFor(() => expect(gwStatuses).toContain(true));

    const scanCtrl = createSkillScanController();
    const scanHandle = scanCtrl.start({ onEvent: () => {} });
    await vi.waitFor(() => expect(abortSignals.has('/api/v1/skills/scan/stream')).toBe(true));

    // Cancelling the skill scan aborts only the scan signal and leaves gateway events connected
    await scanCtrl.cancel();
    scanStream.close();
    await expect(scanHandle.promise).resolves.toMatchObject({ status: 'cancelled' });
    expect(abortSignals.get('/api/v1/skills/scan/stream')?.aborted).toBe(true);
    expect(abortSignals.get('/api/v1/events')?.aborted).toBe(false);

    gatewayStream.push('data: {"type":"skills_changed","timestamp":1}\n\n');
    await vi.waitFor(() => expect(gwEvents).toEqual(['skills_changed']));
    unsubscribeGw();
    gatewayStream.close();

    // Non-allowlisted paths are rejected by fetchAdminStream
    await expect(
      api.fetchAdminStream('/upstreams' as unknown as api.AdminStreamPath),
    ).rejects.toThrow('Unsupported admin stream path');
  });

  it('declares exported v0.3.0 skills API functions using standard function declarations', () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'ui', 'src', 'lib', 'skills-v030-api.ts'),
      'utf8',
    );
    const badConstFns = Array.from(
      src.matchAll(/^\s*export\s+(?:const|let|var)\s+([A-Za-z_$]\w*)\s*=/gm),
      (m) => m[1],
    );
    expect(badConstFns).toEqual([]);
  });
});
