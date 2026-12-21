import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '@/lib/i18n';
import {
  type SkillBatchJobContextValue,
  SkillBatchJobProvider,
  useSkillBatchJobs,
} from '@/lib/skill-batch-jobs';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import {
  BATCH_AUTO_DISMISS_INITIAL_MS,
  BATCH_AUTO_DISMISS_RESUME_MS,
  formatGroupBatchBadge,
  SkillBatchJobCard,
} from './SkillBatchJobCard';

vi.mock('motion/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('motion/react')>()),
  AnimatePresence: ({ children }: { children?: ReactNode }) => children ?? null,
}));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

const byAttr = (root: MiniElement, attr: string, value?: string): MiniElement | null =>
  root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

function triggerHover(el: MiniElement, handler: 'onMouseEnter' | 'onMouseLeave') {
  const propsKey = Object.keys(el).find((key) => key.startsWith('__reactProps$'));
  const reactProps = propsKey
    ? (el as unknown as Record<string, Record<string, (() => void) | undefined>>)[propsKey]
    : undefined;
  const fn = reactProps?.[handler];
  if (!fn) throw new Error(`Missing ${handler} handler on element`);
  fn();
}

function ContextProbe({ onReady }: { onReady: (ctx: SkillBatchJobContextValue) => void }) {
  const ctx = useSkillBatchJobs();
  onReady(ctx);
  return null;
}

describe('SkillBatchJobCard auto-dismiss behavior', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function mountCard() {
    vi.useFakeTimers();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let latestCtx: SkillBatchJobContextValue | null = null;

    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };

    act(() => {
      root.render(
        <LocaleProvider locale="en">
          <SkillBatchJobProvider>
            <ContextProbe
              onReady={(ctx) => {
                latestCtx = ctx;
              }}
            />
            <SkillBatchJobCard />
          </SkillBatchJobProvider>
        </LocaleProvider>,
      );
    });

    return {
      dom,
      host,
      getCtx: () => must(latestCtx, 'SkillBatchJobContextValue'),
    };
  }

  it('auto-dismisses a cleanly completed job (failed === 0) after 2500ms', async () => {
    const { dom, host, getCtx } = mountCard();

    await act(async () => {
      getCtx().enqueueSkillBatchJob({
        kind: 'install',
        title: 'Installing skills',
        targetLabel: 'Universal Dir',
        items: ['skill-a', 'skill-b'],
        getItemName: String,
        runItem: async () => ({ status: 'ok' }),
      });
      await flushMicrotasks();
    });

    expect(byAttr(host, 'data-skill-batch-card', 'true')).not.toBeNull();
    expect(byAttr(host, 'data-batch-job-status', 'done')).not.toBeNull();
    expect(dom.doc.documentElement.style.getPropertyValue('--zv-batch-card-offset')).not.toBe('');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(BATCH_AUTO_DISMISS_INITIAL_MS - 1);
    });
    expect(byAttr(host, 'data-skill-batch-card', 'true')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(byAttr(host, 'data-skill-batch-card', 'true')).toBeNull();
    expect(dom.doc.documentElement.style.getPropertyValue('--zv-batch-card-offset')).toBe('');
  });

  it('pauses auto-dismiss while hovered and dismisses 1500ms after mouse leave', async () => {
    const { host, getCtx } = mountCard();

    await act(async () => {
      getCtx().enqueueSkillBatchJob({
        kind: 'install',
        title: 'Installing skills',
        items: ['skill-a'],
        getItemName: String,
        runItem: async () => ({ status: 'ok' }),
      });
      await flushMicrotasks();
    });

    const card = must(byAttr(host, 'data-skill-batch-card', 'true'), 'batch card');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      triggerHover(card, 'onMouseEnter');
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(byAttr(host, 'data-skill-batch-card', 'true')).not.toBeNull();

    await act(async () => {
      triggerHover(card, 'onMouseLeave');
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(BATCH_AUTO_DISMISS_RESUME_MS - 1);
    });
    expect(byAttr(host, 'data-skill-batch-card', 'true')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(byAttr(host, 'data-skill-batch-card', 'true')).toBeNull();
  });

  it('pauses auto-dismiss while details are expanded and resumes only when both unhovered and collapsed', async () => {
    const { host, getCtx } = mountCard();

    await act(async () => {
      getCtx().enqueueSkillBatchJob({
        kind: 'install',
        title: 'Installing skills',
        items: ['skill-a'],
        getItemName: String,
        runItem: async () => ({ status: 'ok' }),
      });
      await flushMicrotasks();
    });

    const card = must(byAttr(host, 'data-skill-batch-card', 'true'), 'batch card');
    const toggleBtn = must(byAttr(host, 'data-batch-job-toggle-logs', 'true'), 'details toggle');

    // Hover and expand details
    await act(async () => {
      triggerHover(card, 'onMouseEnter');
      toggleBtn.click();
    });
    expect(byAttr(host, 'data-batch-job-logs', 'true')).not.toBeNull();

    // Mouse leave while details stay open must keep the card visible
    await act(async () => {
      triggerHover(card, 'onMouseLeave');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(byAttr(host, 'data-skill-batch-card', 'true')).not.toBeNull();

    // Hover back and collapse details: still hovered, so must stay visible
    await act(async () => {
      triggerHover(card, 'onMouseEnter');
      toggleBtn.click();
    });
    expect(byAttr(host, 'data-batch-job-logs', 'true')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(byAttr(host, 'data-skill-batch-card', 'true')).not.toBeNull();

    // Leaving now leaves both hovered=false and expanded=false -> resumes 1500ms timer
    await act(async () => {
      triggerHover(card, 'onMouseLeave');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BATCH_AUTO_DISMISS_RESUME_MS - 1);
    });
    expect(byAttr(host, 'data-skill-batch-card', 'true')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(byAttr(host, 'data-skill-batch-card', 'true')).toBeNull();
  });

  it('keeps jobs with failed > 0 open until manually dismissed', async () => {
    const { host, getCtx } = mountCard();

    await act(async () => {
      getCtx().enqueueSkillBatchJob({
        kind: 'install',
        title: 'Installing skills',
        items: ['good', 'bad'],
        getItemName: String,
        runItem: async (item) =>
          item === 'good' ? { status: 'ok' } : { status: 'failed', message: 'EACCES' },
      });
      await flushMicrotasks();
    });

    expect(byAttr(host, 'data-batch-job-status', 'done')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(byAttr(host, 'data-skill-batch-card', 'true')).not.toBeNull();

    const dismissBtn = must(byAttr(host, 'data-batch-job-dismiss', 'true'), 'dismiss btn');
    await act(async () => {
      dismissBtn.click();
    });
    expect(byAttr(host, 'data-skill-batch-card', 'true')).toBeNull();
  });

  it('does not auto-dismiss cancelled jobs', async () => {
    const { host, getCtx } = mountCard();
    const firstGate = createDeferred<{ status: 'ok' }>();

    await act(async () => {
      const id = getCtx().enqueueSkillBatchJob({
        kind: 'adopt',
        title: 'Importing skills',
        items: ['one', 'two'],
        getItemName: String,
        runItem: () => firstGate.promise,
      });
      await flushMicrotasks();
      getCtx().cancelJob(id);
      firstGate.resolve({ status: 'ok' });
      await flushMicrotasks();
    });

    expect(byAttr(host, 'data-batch-job-status', 'cancelled')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(byAttr(host, 'data-skill-batch-card', 'true')).not.toBeNull();
  });

  it('cancels a pending auto-dismiss timer when a new job starts and clears cleanly without resurfacing prior jobs', async () => {
    const { host, getCtx } = mountCard();
    const secondGate = createDeferred<{ status: 'ok' }>();

    await act(async () => {
      getCtx().enqueueSkillBatchJob({
        kind: 'install',
        title: 'First batch',
        items: ['first'],
        getItemName: String,
        runItem: async () => ({ status: 'ok' }),
      });
      await flushMicrotasks();
    });

    const firstId = byAttr(host, 'data-skill-batch-card', 'true')?.getAttribute(
      'data-batch-job-id',
    );
    expect(firstId).toBeTruthy();

    // Advance partway through the first job's auto-dismiss countdown, then start a second job
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
      getCtx().enqueueSkillBatchJob({
        kind: 'install',
        title: 'Second batch',
        items: ['second'],
        getItemName: String,
        runItem: () => secondGate.promise,
      });
      await flushMicrotasks();
    });

    const secondId = byAttr(host, 'data-skill-batch-card', 'true')?.getAttribute(
      'data-batch-job-id',
    );
    expect(secondId).not.toBe(firstId);
    expect(byAttr(host, 'data-batch-job-status', 'running')).not.toBeNull();

    // Passing the original 2500ms mark must not dismiss the running second job
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(byAttr(host, 'data-batch-job-id', secondId ?? undefined)).not.toBeNull();

    // Finishing the second job cleanly starts a fresh 2500ms timer and closes without resurfacing job 1
    await act(async () => {
      secondGate.resolve({ status: 'ok' });
      await flushMicrotasks();
    });
    expect(byAttr(host, 'data-batch-job-status', 'done')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(BATCH_AUTO_DISMISS_INITIAL_MS);
    });
    expect(byAttr(host, 'data-skill-batch-card', 'true')).toBeNull();
  });

  it('uses dedicated delete badge key instead of remove badge key for delete jobs', () => {
    const t = ((key: string, params?: Record<string, string | number>) =>
      params ? `${key}:${params.done}/${params.total}` : key) as Parameters<
      typeof formatGroupBatchBadge
    >[1];
    expect(formatGroupBatchBadge({ kind: 'delete', status: 'running', done: 1, total: 3 }, t)).toBe(
      'skills.batch.groupBadgeDelete:1/3',
    );
    expect(
      formatGroupBatchBadge({ kind: 'disable', status: 'running', done: 1, total: 3 }, t),
    ).toBe('skills.batch.groupBadgeDisable:1/3');
  });
});
