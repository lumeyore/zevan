import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import { installMiniDom } from '@/test-utils/mini-dom';
import { type ActivityState, useClientActivity, useVisibleMinute } from './use-client-activity';

function Probe({
  ready,
  scope,
  subscribe,
  update,
}: {
  ready: boolean;
  scope: string;
  subscribe: Parameters<typeof useClientActivity>[0];
  update: (value: ActivityState, tick: number) => void;
}) {
  update(useClientActivity(subscribe, ready, scope), useVisibleMinute());
  return null;
}

it('coalesces bursts and trailing updates, ignores stale reads, and recalibrates after reconnect or visibility changes', async () => {
  vi.useFakeTimers();
  const dom = installMiniDom();
  const root = createRoot(dom.doc.createElement('div') as unknown as Element);
  const reads: Array<(value: api.ClientActivityResponse) => void> = [];
  const request = vi
    .spyOn(api, 'apiRequest')
    .mockImplementation(() => new Promise((resolve) => reads.push(resolve)));
  let notify!: (ev: api.GatewayEvent) => void;
  const subscribe = (listener: typeof notify) => {
    notify = listener;
    return () => {};
  };
  let state!: ActivityState;
  let now = 0;
  const render = (ready: boolean, scope = 'A') =>
    act(() =>
      root.render(
        <Probe
          subscribe={subscribe}
          update={(value, tick) => {
            state = value;
            now = tick;
          }}
          ready={ready}
          scope={scope}
        />,
      ),
    );
  const finish = async (i: number, agent: string) =>
    act(async () => {
      reads[i]({ history: [{ entry: agent, agent }], clients: [], live: [] });
    });
  const burst = () => {
    for (let i = 0; i < 30; i++) notify({ type: 'client_activity_changed' });
  };
  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  try {
    render(true);
    burst();
    advance(500);
    expect(request).toHaveBeenCalledTimes(1);
    await finish(0, 'first');
    burst();
    advance(220);
    expect(request).toHaveBeenCalledTimes(2);
    render(false);
    expect(state.pending).toBe(true);
    render(true, 'B');
    await finish(2, 'B');
    await finish(1, 'stale');
    expect(state.snapshot?.history[0].agent).toBe('B');
    expect(state.pending).toBe(false);
    const start = now;
    advance(60000);
    expect(now).toBe(start + 60);
    expect(request).toHaveBeenCalledTimes(3);
    act(() => dom.doc.dispatchVisibility(true));
    burst();
    advance(60000);
    expect(now).toBe(start + 60);
    expect(request).toHaveBeenCalledTimes(3);
    act(() => dom.doc.dispatchVisibility(false));
    advance(220);
    expect(request).toHaveBeenCalledTimes(4);
    act(() => notify({ type: 'resync_required', skipped: 2 }));
    await finish(3, 'invalid');
    expect(state.pending).toBe(true);
    advance(220);
    await finish(4, 'fresh');
    expect(state.snapshot?.history[0].agent).toBe('fresh');
  } finally {
    act(() => root.unmount());
    dom.cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
