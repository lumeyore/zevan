import { describe, expect, it } from 'vitest';
import { DEFAULT_FLIGHT_TIMING, type FlightJobBase } from '@/lib/route-ripples';
import {
  createStyledDomTracker,
  pruneExpiredFlightJobs,
  resetStyledDomNodes,
} from '@/lib/topology-layout';

function makeFlightJob(start: number): FlightJobBase {
  return {
    id: `job-${start}`,
    clientId: 'codex',
    clientName: 'Codex',
    clientColorHex: '#2563eb',
    serverLabel: 'demo',
    toolName: 'ping',
    start,
    ...DEFAULT_FLIGHT_TIMING,
    blocked: false,
    preview: false,
    finished: true,
    ok: true,
    durationMs: 120,
    finishedElapsed: 200,
  };
}

describe('topology-layout helpers', () => {
  it('prunes expired flight jobs and preserves active ones in both motion modes', () => {
    const now = 20_000;
    const jobs = [makeFlightJob(1_000), makeFlightJob(19_800), makeFlightJob(2_000)];
    expect(pruneExpiredFlightJobs(jobs, now, false)).toBe(1);
    expect(jobs.map((j) => j.start)).toEqual([19_800]);

    const reducedJobs = [makeFlightJob(18_000), makeFlightJob(19_900)];
    expect(pruneExpiredFlightJobs(reducedJobs, now, true)).toBe(1);
    expect(reducedJobs.map((j) => j.start)).toEqual([19_900]);
  });

  it('resets only tracked DOM nodes and restores group hover border dataset', () => {
    const tracker = createStyledDomTracker();
    const card = {
      style: { borderColor: '#ff0000', boxShadow: '0 0 8px red' },
    } as unknown as HTMLElement;
    const group = {
      dataset: { hoverBorder: 'rgba(1,2,3,0.4)' },
      style: { borderColor: '#00ff00', boxShadow: '0 0 4px green' },
    } as unknown as HTMLElement;
    const hub = {
      style: { transform: 'scale(1.1)', boxShadow: '0 0 12px blue' },
    } as unknown as HTMLElement;

    tracker.cards.add(card);
    tracker.groups.add(group);
    tracker.hub = true;

    resetStyledDomNodes(tracker, hub);

    expect(card.style.borderColor).toBe('');
    expect(card.style.boxShadow).toBe('');
    expect(group.style.borderColor).toBe('rgba(1,2,3,0.4)');
    expect(group.style.boxShadow).toBe('');
    expect(hub.style.transform).toBe('');
    expect(hub.style.boxShadow).toBe('');
    expect(tracker.cards.size).toBe(0);
    expect(tracker.groups.size).toBe(0);
    expect(tracker.hub).toBe(false);
  });
});
