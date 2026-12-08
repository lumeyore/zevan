import { describe, expect, it } from 'vitest';
import { createSerialWriteQueue } from '@/lib/serial-queue';

describe('createSerialWriteQueue', () => {
  it('runs concurrent writes strictly in order against updated state and recovers after errors', async () => {
    let state: { rev: number; value: string } | null = { rev: 1, value: 'init' };
    const enqueue = createSerialWriteQueue(() => state);
    const trace: string[] = [];

    const first = enqueue(async (latest) => {
      trace.push(`start-1:${latest.rev}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
      state = { rev: latest.rev + 1, value: 'first' };
      trace.push(`end-1:${state.rev}`);
      return state.rev;
    });

    const second = enqueue(async (latest) => {
      trace.push(`start-2:${latest.rev}`);
      throw new Error(`boom:${latest.rev}`);
    });

    const third = enqueue(async (latest) => {
      trace.push(`start-3:${latest.rev}`);
      state = { rev: latest.rev + 1, value: 'third' };
      trace.push(`end-3:${state.rev}`);
      return state.value;
    });

    expect(await first).toBe(2);
    await expect(second).rejects.toThrow('boom:2');
    expect(await third).toBe('third');
    expect(trace).toEqual(['start-1:1', 'end-1:2', 'start-2:2', 'start-3:2', 'end-3:3']);

    // Safely no-ops when state is empty
    state = null;
    expect(await enqueue(async () => 'never')).toBeUndefined();
  });
});
