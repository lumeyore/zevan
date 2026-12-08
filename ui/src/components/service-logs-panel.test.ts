import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLogSnapshotKey,
  isLogSnapshotUnchanged,
  resolveLogAutoScrollKey,
  ServiceLogRequestGuard,
  ServiceLogsPanel,
  shouldAutoScrollLogs,
} from '@/components/service-logs-panel';
import type { ServiceLogEntry } from '@/lib/api';
import * as api from '@/lib/api';
import { installMiniDom } from '@/test-utils/mini-dom';

function makeEntries(startSeq: number, count: number): ServiceLogEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    seq: startSeq + idx,
    ts: 1700000000000 + (startSeq + idx) * 10,
    stream: idx % 2 === 0 ? 'stdout' : 'stderr',
    line: `log-line-${startSeq + idx}`,
  }));
}

describe('service logs panel clear race and full-buffer auto-scroll regressions (P1-16)', () => {
  it('invalidates in-flight 2s poll responses when clear begins and skips polls during clear', () => {
    const guard = new ServiceLogRequestGuard();

    // Simulate a 2s polling request issued before clearing logs
    const inFlightPollSeq = guard.beginFetch(true);
    expect(inFlightPollSeq).not.toBeNull();
    expect(guard.isCurrent(inFlightPollSeq as number)).toBe(true);

    // User clicks Clear Logs: immediately invalidate old polls and block new polls while clearing
    const clearToken = guard.beginClear();
    expect(clearToken).not.toBeNull();
    expect(guard.beginClear()).toBeNull();
    expect(guard.isCurrent(inFlightPollSeq as number)).toBe(false);
    expect(guard.beginFetch(true)).toBeNull();

    // Stale pre-clear poll arriving out of order after clear completes must still be rejected
    expect(guard.endClear(clearToken as number, true)).toBe(true);
    expect(guard.isCurrent(inFlightPollSeq as number)).toBe(false);

    // Subsequent polls issued after clear finishes apply normally
    const nextPollSeq = guard.beginFetch(true);
    expect(nextPollSeq).not.toBeNull();
    expect(guard.isCurrent(nextPollSeq as number)).toBe(true);
  });

  it('ignores stale clear completion after switching to another service', () => {
    const guard = new ServiceLogRequestGuard();
    const clearTokenA = guard.beginClear();
    expect(clearTokenA).not.toBeNull();

    // Switch to service B and fetch its logs while service A clear is still in flight
    guard.resetTarget();
    const fetchTokenB = guard.beginFetch(false);
    expect(fetchTokenB).not.toBeNull();

    // Late clear completion for service A must be ignored without invalidating service B sequence
    expect(guard.endClear(clearTokenA as number, true)).toBe(false);
    expect(guard.isCurrent(fetchTokenB as number)).toBe(true);
  });

  it('invalidates previous service requests immediately when switching scope or name', () => {
    const guard = new ServiceLogRequestGuard();
    const prevServiceFetch = guard.beginFetch(false);
    expect(prevServiceFetch).not.toBeNull();

    guard.resetTarget();
    expect(guard.isCurrent(prevServiceFetch as number)).toBe(false);

    const nextServiceFetch = guard.beginFetch(false);
    expect(nextServiceFetch).not.toBeNull();
    expect(guard.isCurrent(nextServiceFetch as number)).toBe(true);
  });

  it('keeps auto-scrolling when 500-entry ring buffer is full and latest seq advances', () => {
    const firstFullWindow = makeEntries(1, 500);
    const secondFullWindow = makeEntries(2, 500);
    const identicalWindow = makeEntries(2, 500);

    const initialKey = { latestSeq: null, length: 0 };
    const key1 = resolveLogAutoScrollKey(firstFullWindow);
    const key2 = resolveLogAutoScrollKey(secondFullWindow);
    const key3 = resolveLogAutoScrollKey(identicalWindow);

    expect(key1).toEqual({ latestSeq: 500, length: 500 });
    expect(key2).toEqual({ latestSeq: 501, length: 500 });

    // Filling the buffer the first time triggers auto-scroll to bottom
    expect(shouldAutoScrollLogs(initialKey, key1, true)).toBe(true);
    // At 500-entry cap length stays 500, but advancing tail seq from 500 to 501 still triggers auto-scroll
    expect(shouldAutoScrollLogs(key1, key2, true)).toBe(true);
    // Do not scroll again when the batch has no new entries
    expect(shouldAutoScrollLogs(key2, key3, true)).toBe(false);
    // Never auto-scroll when the user disabled auto-scroll
    expect(shouldAutoScrollLogs(key1, key2, false)).toBe(false);
  });

  it('detects identical log poll snapshots to skip idle rerenders (P-05)', () => {
    const entries = makeEntries(10, 5);
    const snap1 = buildLogSnapshotKey(entries, 15, 500, 'all', '');
    const snapSame = buildLogSnapshotKey(makeEntries(10, 5), 15, 500, 'all', '');
    const snapAdvanced = buildLogSnapshotKey(makeEntries(11, 5), 16, 500, 'all', '');
    const snapFiltered = buildLogSnapshotKey(entries, 15, 500, 'stderr', '');

    expect(isLogSnapshotUnchanged(null, snap1)).toBe(false);
    expect(isLogSnapshotUnchanged(snap1, snapSame)).toBe(true);
    expect(isLogSnapshotUnchanged(snap1, snapAdvanced)).toBe(false);
    expect(isLogSnapshotUnchanged(snap1, snapFiltered)).toBe(false);
  });
});

describe('ServiceLogsPanel visibility polling pause/resume', () => {
  let teardownDom: (() => void) | null = null;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    teardownDom?.();
    teardownDom = null;
  });

  it('pauses 2s log polling when window hides and resyncs immediately when visible again', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(api, 'fetchUpstreamLogs').mockResolvedValue({
      scope: 'global',
      name: 'demo',
      entries: [],
      lines: [],
      total: 0,
      capacity: 500,
    });
    const env = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    await act(async () => {
      root.render(
        createElement(ServiceLogsPanel, {
          scope: 'global',
          name: 'demo',
          active: true,
          isRunning: true,
        }),
      );
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Pause background 2s polling while the window is hidden
    env.doc.dispatchVisibility(true);
    await act(async () => {
      vi.advanceTimersByTime(6000);
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Fetch immediately and resume 2s polling when returning to foreground
    env.doc.dispatchVisibility(false);
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });
});
