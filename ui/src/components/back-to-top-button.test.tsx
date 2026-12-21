import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BACK_TO_TOP_THRESHOLD, BackToTopButton } from '@/components/back-to-top-button';
import { ZevanGlyph } from '@/components/zevan-glyph';
import { LocaleProvider } from '@/lib/i18n';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

function DirectScrollHarness() {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  return (
    <LocaleProvider>
      <div className="relative">
        <div ref={scrollRef} data-testid="scroller" />
        <BackToTopButton scrollRef={scrollRef} />
      </div>
    </LocaleProvider>
  );
}

function ScopeScrollHarness() {
  const scopeRef = useRef<HTMLDivElement | null>(null);
  return (
    <LocaleProvider>
      <div ref={scopeRef} data-testid="scope">
        <div data-testid="pane" className="overflow-y-auto" />
      </div>
      <BackToTopButton scopeRef={scopeRef} />
    </LocaleProvider>
  );
}

describe('BackToTopButton & ZevanGlyph relayCharge', () => {
  let teardownDom: (() => void) | null = null;
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  afterEach(async () => {
    if (activeRoot) {
      const rootToUnmount = activeRoot;
      activeRoot = null;
      await act(async () => {
        rootToUnmount.unmount();
        await Promise.resolve();
      });
    }
    teardownDom?.();
    teardownDom = null;
  });

  it('reveals after crossing threshold and scrolls smoothly to top on click', async () => {
    const dom = installMiniDom();
    teardownDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    activeRoot = createRoot(host as unknown as Element);

    await act(async () => {
      activeRoot?.render(<DirectScrollHarness />);
      await Promise.resolve();
    });

    const scroller = host.findFirst((el) => el.getAttribute('data-testid') === 'scroller') as
      | (MiniElement & { scrollTop: number; scrollTo?: (opts: ScrollToOptions) => void })
      | null;
    const btn = host.findFirst((el) => el.getAttribute('data-back-to-top') === 'true');
    expect(scroller).not.toBeNull();
    expect(btn).not.toBeNull();
    expect(btn?.getAttribute('aria-hidden')).toBe('true');

    const scrollTo = vi.fn();
    if (scroller) scroller.scrollTo = scrollTo;

    await act(async () => {
      if (scroller) {
        scroller.scrollTop = BACK_TO_TOP_THRESHOLD;
        scroller.dispatchEvent({ type: 'scroll', target: scroller } as unknown as Event);
      }
      await Promise.resolve();
    });
    expect(btn?.getAttribute('aria-hidden')).toBe('true');

    await act(async () => {
      if (scroller) {
        scroller.scrollTop = BACK_TO_TOP_THRESHOLD + 40;
        scroller.dispatchEvent({ type: 'scroll', target: scroller } as unknown as Event);
      }
      await Promise.resolve();
    });
    expect(btn?.getAttribute('aria-hidden')).toBe('false');

    await act(async () => {
      btn?.click();
      await Promise.resolve();
    });
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });

    await act(async () => {
      if (scroller) {
        scroller.scrollTop = 0;
        scroller.dispatchEvent({ type: 'scroll', target: scroller } as unknown as Event);
      }
      await Promise.resolve();
    });
    expect(btn?.getAttribute('aria-hidden')).toBe('true');
  });

  it('renders 4-piece relay charge overlay only when relayCharge is enabled', async () => {
    const dom = installMiniDom();
    teardownDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    activeRoot = createRoot(host as unknown as Element);

    await act(async () => {
      activeRoot?.render(
        <div>
          <div data-testid="static">
            <ZevanGlyph variant="light" framed={false} size={38} />
          </div>
          <div data-testid="live">
            <ZevanGlyph variant="light" framed={false} relayCharge size={38} />
          </div>
        </div>,
      );
      await Promise.resolve();
    });

    const staticBox = host.findFirst((el) => el.getAttribute('data-testid') === 'static');
    const liveBox = host.findFirst((el) => el.getAttribute('data-testid') === 'live');
    expect(
      staticBox?.findFirst((el) => el.getAttribute('data-zevan-relay-charge') === 'true'),
    ).toBeNull();

    const relayGroup = liveBox?.findFirst(
      (el) => el.getAttribute('data-zevan-relay-charge') === 'true',
    );
    expect(relayGroup).not.toBeNull();
    expect(
      relayGroup
        ?.findFirst((el) => el.className.includes('zv-bolt-relay-p1'))
        ?.getAttribute('fill'),
    ).toBe('#90FFF2');
    expect(
      relayGroup
        ?.findFirst((el) => el.className.includes('zv-bolt-relay-p2'))
        ?.getAttribute('fill'),
    ).toBe('#19C5B1');
    expect(
      relayGroup
        ?.findFirst((el) => el.className.includes('zv-bolt-relay-p3'))
        ?.getAttribute('fill'),
    ).toBe('#19C5B1');
    expect(
      relayGroup
        ?.findFirst((el) => el.className.includes('zv-bolt-relay-p4'))
        ?.getAttribute('fill'),
    ).toBe('#90FFF2');
  });

  it('coalesces scopeRef MutationObserver rescans to one rAF per frame, narrows attributeFilter, and cancels rAF on unmount', async () => {
    const dom = installMiniDom({ rafMode: 'manual' });
    teardownDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    activeRoot = createRoot(host as unknown as Element);

    const captured: { cb: MutationCallback | null; options?: MutationObserverInit } = {
      cb: null,
    };
    const origObserver = globalThis.MutationObserver;

    class StubMutationObserver {
      constructor(cb: MutationCallback) {
        captured.cb = cb;
      }
      observe(_target: Node, options?: MutationObserverInit) {
        captured.options = options;
      }
      disconnect() {}
      takeRecords(): MutationRecord[] {
        return [];
      }
    }

    (globalThis as Record<string, unknown>).MutationObserver = StubMutationObserver;

    try {
      await act(async () => {
        activeRoot?.render(<ScopeScrollHarness />);
        await Promise.resolve();
      });

      expect(captured.options?.attributeFilter).toEqual(['hidden', 'aria-hidden']);
      const scope = host.findFirst((el) => el.getAttribute('data-testid') === 'scope') as
        | (MiniElement & { querySelectorAll?: (selector: string) => MiniElement[] })
        | null;
      const pane = host.findFirst((el) => el.getAttribute('data-testid') === 'pane') as
        | (MiniElement & {
            scrollTop: number;
            clientWidth: number;
            clientHeight: number;
            scrollHeight: number;
          })
        | null;
      const emitMutation = captured.cb;
      if (!scope || !pane || !emitMutation) throw new Error('Expected scope, pane, and observer');

      pane.scrollTop = BACK_TO_TOP_THRESHOLD + 50;
      pane.clientWidth = 800;
      pane.clientHeight = 600;
      pane.scrollHeight = 1400;
      const qsaSpy = vi.fn(() => [pane]);
      scope.querySelectorAll = qsaSpy;

      // Burst of 5 mutations in one frame must coalesce into a single rAF rescan
      for (let i = 0; i < 5; i += 1) {
        emitMutation([], {} as MutationObserver);
      }
      expect(dom.pendingRafCount()).toBe(1);
      expect(qsaSpy).toHaveBeenCalledTimes(0);

      await act(async () => {
        dom.flushRaf(16);
        await Promise.resolve();
      });
      expect(qsaSpy).toHaveBeenCalledTimes(1);
      const btn = host.findFirst((el) => el.getAttribute('data-back-to-top') === 'true');
      expect(btn?.getAttribute('aria-hidden')).toBe('false');

      // Queue another mutation then unmount before rAF fires -> cancelAnimationFrame must run
      emitMutation([], {} as MutationObserver);
      expect(dom.pendingRafCount()).toBe(1);
      const rootToUnmount = activeRoot;
      activeRoot = null;
      await act(async () => {
        rootToUnmount?.unmount();
        await Promise.resolve();
      });
      expect(dom.cancelledRafCount()).toBe(1);
    } finally {
      (globalThis as Record<string, unknown>).MutationObserver = origObserver;
    }
  });
});
