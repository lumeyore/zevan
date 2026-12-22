import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatGroupBatchBadge, SkillBatchJobCard } from '@/components/skills/SkillBatchJobCard';
import * as api from '@/lib/api';
import { LocaleProvider, useI18n } from '@/lib/i18n';
import { useGatewayEvents } from '@/lib/use-gateway-events';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import {
  isSkillBatchSuppressingSse,
  type SkillBatchJobContextValue,
  SkillBatchJobProvider,
  useSkillBatchJobs,
} from './skill-batch-jobs';

vi.mock('motion/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('motion/react')>()),
  AnimatePresence: ({ children }: { children?: ReactNode }) => children ?? null,
}));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

const byAttr = (root: MiniElement, attr: string, value?: string): MiniElement | null =>
  root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function Harness({ onReady }: { onReady: (ctx: SkillBatchJobContextValue) => void }) {
  const ctx = useSkillBatchJobs();
  onReady(ctx);
  return null;
}

function GatewayHarness({
  count,
  onGateway,
  onReady,
}: {
  count: () => void;
  onGateway: (gateway: ReturnType<typeof useGatewayEvents>) => void;
  onReady: (jobs: SkillBatchJobContextValue) => void;
}) {
  const gateway = useGatewayEvents(true, count);
  onGateway(gateway);
  return (
    <SkillBatchJobProvider onBatchSettled={gateway.publishSkillChange}>
      <Harness onReady={onReady} />
    </SkillBatchJobProvider>
  );
}

function GroupBadgeProbe() {
  const { t } = useI18n();
  return (
    <div
      data-badge-queued={formatGroupBatchBadge(
        { kind: 'adopt', status: 'queued', done: 0, total: 5 },
        t,
      )}
      data-badge-adopt={formatGroupBatchBadge(
        { kind: 'adopt', status: 'running', done: 14, total: 28 },
        t,
      )}
      data-badge-enable={formatGroupBatchBadge(
        { kind: 'enable', status: 'running', done: 6, total: 16 },
        t,
      )}
      data-badge-disable={formatGroupBatchBadge(
        { kind: 'disable', status: 'running', done: 3, total: 8 },
        t,
      )}
      data-badge-update={formatGroupBatchBadge(
        { kind: 'update', status: 'running', done: 2, total: 4 },
        t,
      )}
    />
  );
}

describe('skill-batch-jobs queue and floating progress card', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function mountRunner(opts?: {
    onSkillCountDelta?: (delta: number) => void;
    onBatchSettled?: () => void;
  }) {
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
          <SkillBatchJobProvider
            onSkillCountDelta={opts?.onSkillCountDelta}
            onBatchSettled={opts?.onBatchSettled}
          >
            <Harness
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

  it('executes queued jobs FIFO sequentially and keeps SSE suppressed through the trailing window', async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const onSkillCountDelta = vi.fn();
    const onBatchSettled = vi.fn();
    const { host, getCtx } = mountRunner({ onSkillCountDelta, onBatchSettled });

    expect(isSkillBatchSuppressingSse()).toBe(false);
    expect(byAttr(host, 'data-skill-batch-card', 'true')).toBeNull();

    const started: string[] = [];
    const gates: Record<string, Deferred<{ status: 'ok' | 'skipped' | 'failed' }>> = {
      a: createDeferred(),
      b: createDeferred(),
      c: createDeferred(),
    };

    await act(async () => {
      getCtx().enqueueSkillBatchJob({
        kind: 'adopt',
        groupKey: 'prefix:lark',
        title: 'Importing lark',
        items: ['a', 'b'],
        getItemName: (x) => `lark-${x}`,
        bumpSkillCountOnOk: true,
        runItem: async (x) => {
          started.push(x);
          return gates[x].promise;
        },
      });
      getCtx().enqueueSkillBatchJob({
        kind: 'enable',
        groupKey: 'prefix:dingtalk',
        title: 'Enabling dingtalk for Codex',
        items: ['c'],
        getItemName: (x) => `dingtalk-${x}`,
        runItem: async (x) => {
          started.push(x);
          return gates[x].promise;
        },
      });
      await flush();
    });

    expect(started).toEqual(['a']);
    expect(isSkillBatchSuppressingSse()).toBe(true);
    expect(getCtx().queuedCount).toBe(1);
    expect(getCtx().getActiveGroupJob('prefix:lark')?.status).toBe('running');
    expect(getCtx().getActiveGroupJob('prefix:dingtalk')?.status).toBe('queued');
    expect(byAttr(host, 'data-batch-queued-count', '1')).not.toBeNull();
    expect(byAttr(host, 'data-batch-job-title', 'true')?.textContent).toBe('Importing lark (0/2)');
    expect(byAttr(host, 'data-batch-job-current', 'true')?.textContent).toContain('lark-a');

    await act(async () => {
      gates.a.resolve({ status: 'ok' });
      await flush();
    });

    expect(started).toEqual(['a', 'b']);
    expect(onSkillCountDelta).toHaveBeenCalledTimes(1);
    expect(onSkillCountDelta).toHaveBeenCalledWith(1);
    expect(onBatchSettled).not.toHaveBeenCalled();

    await act(async () => {
      gates.b.resolve({ status: 'ok' });
      await flush();
    });

    expect(onSkillCountDelta).toHaveBeenCalledTimes(2);
    expect(onBatchSettled).toHaveBeenCalledTimes(1);
    expect(started).toEqual(['a', 'b', 'c']);
    expect(byAttr(host, 'data-batch-job-title', 'true')?.textContent).toBe(
      'Enabling dingtalk for Codex (0/1)',
    );

    await act(async () => {
      gates.c.resolve({ status: 'ok' });
      await flush();
    });

    expect(onBatchSettled).toHaveBeenCalledTimes(2);
    expect(getCtx().completedTick).toBe(2);
    expect(getCtx().getActiveGroupJob('prefix:lark')).toBeNull();
    // Stays suppressed within 500ms trailing echo window, then resumes
    now += 400;
    expect(isSkillBatchSuppressingSse()).toBe(true);
    now += 200;
    expect(isSkillBatchSuppressingSse()).toBe(false);
  });

  it('切页后向当前订阅方通知取消结果，尾窗内的新事件合并重发', async () => {
    vi.useFakeTimers();
    const events = vi.spyOn(api, 'subscribeGatewayEvents').mockReturnValue(() => {});
    const count = vi.fn();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const root = createRoot(dom.doc.createElement('div') as unknown as Element);
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };
    let gateway!: ReturnType<typeof useGatewayEvents>;
    let jobs!: SkillBatchJobContextValue;
    act(() =>
      root.render(
        <LocaleProvider locale="en">
          <GatewayHarness
            count={count}
            onGateway={(value) => {
              gateway = value;
            }}
            onReady={(value) => {
              jobs = value;
            }}
          />
        </LocaleProvider>,
      ),
    );
    const old = vi.fn();
    const current = vi.fn();
    const leave = gateway.subscribeGatewayEvent(old);
    const gate = createDeferred<{ status: 'ok' }>();
    const emit = () => events.mock.calls[0][0]({ type: 'skills_changed', ts: 1 });
    await act(async () => {
      const id = jobs.enqueueSkillBatchJob({
        kind: 'delete',
        title: '删除',
        items: ['a', 'b'],
        getItemName: String,
        runItem: () => gate.promise,
      });
      emit();
      leave();
      gateway.subscribeGatewayEvent(current);
      emit();
      jobs.cancelJob(id);
      gate.resolve({ status: 'ok' });
      await flush();
    });
    expect(old).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'skills_changed' }),
    );
    expect(count).toHaveBeenCalledTimes(1);
    emit();
    emit();
    await act(async () => vi.advanceTimersByTimeAsync(501));
    expect(current).toHaveBeenCalledTimes(2);
    expect(count).toHaveBeenCalledTimes(2);
  });

  it('连续取消排队任务后仍按顺序保留完整日志', async () => {
    const { getCtx } = mountRunner();
    const gate = createDeferred<{ status: 'ok' }>();
    const skipped = vi.fn(async () => ({ status: 'ok' as const }));
    const items = Array.from({ length: 512 }, (_, i) => String(i));
    await act(async () => {
      const options = {
        kind: 'adopt' as const,
        title: '批量',
        items,
        getItemName: String,
        runItem: () => gate.promise,
      };
      getCtx().enqueueSkillBatchJob(options);
      for (let i = 0; i < 20; i++) {
        const id = getCtx().enqueueSkillBatchJob({ ...options, runItem: skipped });
        getCtx().cancelJob(id);
        getCtx().cancelJob(id);
      }
      gate.resolve({ status: 'ok' });
      await flush();
    });
    expect(skipped).not.toHaveBeenCalled();
    expect(getCtx().queuedCount).toBe(0);
    expect(getCtx().jobs.length).toBeLessThanOrEqual(7);
    expect(
      getCtx()
        .jobs.find((j) => j.status === 'done')
        ?.logs.map((l) => l.name),
    ).toEqual(items);
  });

  it('cancels remaining items cleanly mid-flight when user clicks Cancel remaining', async () => {
    const { host, getCtx } = mountRunner();
    const gates: Record<string, Deferred<{ status: 'ok' }>> = {
      first: createDeferred(),
      second: createDeferred(),
      third: createDeferred(),
    };
    const started: string[] = [];

    await act(async () => {
      getCtx().enqueueSkillBatchJob({
        kind: 'adopt',
        title: 'Importing lark',
        items: ['first', 'second', 'third'],
        getItemName: (x) => `lark-${x}`,
        runItem: async (x) => {
          started.push(x);
          return gates[x].promise;
        },
      });
      await flush();
    });

    await act(async () => {
      gates.first.resolve({ status: 'ok' });
      await flush();
    });
    expect(started).toEqual(['first', 'second']);

    const cancelBtn = must(byAttr(host, 'data-batch-job-cancel', 'true'), 'cancel btn');
    await act(async () => {
      cancelBtn.click();
      await flush();
    });

    await act(async () => {
      gates.second.resolve({ status: 'ok' });
      await flush();
    });

    expect(started).toEqual(['first', 'second']);
    expect(byAttr(host, 'data-batch-job-status', 'cancelled')).not.toBeNull();
    expect(byAttr(host, 'data-batch-job-title', 'true')?.textContent).toBe(
      'Cancelled remaining (2/3 completed)',
    );
  });

  it('isolates failures and skips, renders expandable detail logs, and dismisses cleanly', async () => {
    const onSkillCountDelta = vi.fn();
    const onBatchSettled = vi.fn();
    const { dom, host, getCtx } = mountRunner({ onSkillCountDelta, onBatchSettled });

    await act(async () => {
      getCtx().enqueueSkillBatchJob({
        kind: 'adopt',
        title: 'Importing mixed',
        targetLabel: 'Cursor',
        items: ['good', 'conflict', 'broken'],
        getItemName: (x) => `skill-${x}`,
        bumpSkillCountOnOk: true,
        runItem: async (x) => {
          if (x === 'good') return { status: 'ok' };
          if (x === 'conflict') return { status: 'skipped', message: 'Already exists' };
          throw new Error('Permission denied');
        },
      });
      await flush();
    });

    expect(onSkillCountDelta).toHaveBeenCalledTimes(1);
    expect(onBatchSettled).toHaveBeenCalledTimes(1);
    expect(byAttr(host, 'data-batch-job-title', 'true')?.textContent).toBe(
      'Import complete: 1 succeeded, 1 skipped, 1 failed',
    );
    expect(byAttr(host, 'data-batch-job-logs', 'true')).toBeNull();

    const detailsBtn = must(byAttr(host, 'data-batch-job-toggle-logs', 'true'), 'details toggle');
    await act(async () => {
      detailsBtn.click();
    });

    const logsBox = must(byAttr(host, 'data-batch-job-logs', 'true'), 'logs panel');
    expect(byAttr(logsBox, 'data-batch-log-item', 'skill-good')?.textContent).toContain('Imported');
    expect(byAttr(logsBox, 'data-batch-log-item', 'skill-conflict')?.textContent).toContain(
      'Already exists',
    );
    expect(byAttr(logsBox, 'data-batch-log-item', 'skill-broken')?.textContent).toContain(
      'Permission denied',
    );
    expect(dom.doc.documentElement.style.getPropertyValue('--zv-batch-card-offset')).not.toBe('');

    const dismissBtn = must(byAttr(host, 'data-batch-job-dismiss', 'true'), 'dismiss btn');
    await act(async () => {
      dismissBtn.click();
    });

    expect(byAttr(host, 'data-skill-batch-card', 'true')).toBeNull();
    expect(dom.doc.documentElement.style.getPropertyValue('--zv-batch-card-offset')).toBe('');
  });

  it('formats inline section header micro-badges consistently', () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const host = dom.doc.createElement('div');
    const root = createRoot(host as unknown as Element);
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };

    act(() => {
      root.render(
        <LocaleProvider locale="en">
          <GroupBadgeProbe />
        </LocaleProvider>,
      );
    });

    const node = must(byAttr(host, 'data-badge-queued'), 'probe');
    expect(node.getAttribute('data-badge-queued')).toBe('Queued');
    expect(node.getAttribute('data-badge-adopt')).toBe('Importing 14/28');
    expect(node.getAttribute('data-badge-enable')).toBe('Enabling 6/16');
    expect(node.getAttribute('data-badge-disable')).toBe('Removing 3/8');
    expect(node.getAttribute('data-badge-update')).toBe('Updating 2/4');
  });
});
