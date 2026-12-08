import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SectionErrorBoundary } from '@/components/error-boundary';
import {
  type ProjectCanvasServerItem,
  ProjectRouteCanvas,
} from '@/components/project-route-canvas';
import type { GatewayEvent, OverviewClientItem } from '@/lib/api';
import { ThemeProvider } from '@/lib/theme';
import { makeOverviewClient } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

const SAMPLE_CLIENT: OverviewClientItem = makeOverviewClient({
  id: 'cursor',
  name: 'Cursor',
  tokenId: 'cursor',
  tokenSuffix: 'c1d2',
  clientKind: 'cursor',
  color: '#2563eb',
  lastTool: null,
  lastLatencyMs: 32,
  scopes: [{ scope: 'project', projectId: 'alpha', label: 'Alpha' }],
  accessibleServerKeys: ['alpha/pg-mcp'],
});

function makeProjectServer(lastLatencyMs: number | null = 48): ProjectCanvasServerItem {
  return {
    rawName: 'pg-mcp',
    name: 'pg-mcp',
    icon: null,
    transport: 'stdio',
    enabled: true,
    toolCount: 8,
    sampleTool: 'query',
    lastLatencyMs,
    status: 'running',
  };
}

describe('ProjectRouteCanvas MiniDOM flight pulse and cleanup regression', () => {
  let teardownDom: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardownDom?.();
    teardownDom = null;
  });

  it('renders SSE flight pulses safely, cancels rAF on hidden/project-switch, and cleans listeners on unmount', () => {
    const env = installMiniDom({
      rafMode: 'manual',
      rect: { x: 24, y: 24, left: 24, top: 24, right: 784, bottom: 304, width: 760, height: 280 },
    });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);

    let sseListener: ((ev: GatewayEvent) => void) | null = null;
    let unsubscribeCalls = 0;
    const subscribe = (listener: (ev: GatewayEvent) => void) => {
      sseListener = listener;
      return () => {
        unsubscribeCalls += 1;
        if (sseListener === listener) sseListener = null;
      };
    };

    let nowMs = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const root = createRoot(container as unknown as HTMLElement);
    const renderCanvas = (projectId: string, servers: ProjectCanvasServerItem[]) => {
      act(() => {
        root.render(
          <ThemeProvider>
            <SectionErrorBoundary title="项目路由画布" resetKey={projectId}>
              <ProjectRouteCanvas
                projectId={projectId}
                projectColor="#2563eb"
                onlineClients={[SAMPLE_CLIENT]}
                boundClientIds={new Set(['cursor'])}
                projectServers={servers}
                otherProjectsCount={1}
                otherUpstreamsCount={2}
                latestProjectCall={null}
                onSubscribeGatewayEvent={subscribe}
              />
            </SectionErrorBoundary>
          </ThemeProvider>,
        );
      });
    };

    const emitStart = (
      callId: string,
      toolName: string,
      projectId = 'alpha',
      clientId = 'cursor@alpha',
    ) => {
      act(() => {
        sseListener?.({
          type: 'call_started',
          callId,
          clientId,
          clientName: 'Cursor',
          tokenId: 'cursor',
          serverId: 'pg-mcp',
          toolName,
          projectId,
          ts: Date.now(),
        });
      });
    };

    renderCanvas('alpha', [makeProjectServer(48)]);
    expect(container.textContent).toContain('暂无最近调用');
    expect(env.visibilityListenerCount()).toBe(1);
    expect(env.resizeObserversAlive()).toBe(1);

    // Ignore events from other projects
    emitStart('other-proj-call', 'other_tool', 'beta', 'cursor');
    expect(container.textContent).not.toContain('other_tool');

    // Current project call_started writes live text into FlightTextSlot
    emitStart('alpha-call-1', 'run_sql');
    expect(env.pendingRafCount()).toBeGreaterThan(0);

    nowMs = 2400;
    env.flushRaf(nowMs);
    expect(container.textContent).toContain('run_sql');
    expect(container.textContent).not.toContain('项目路由画布暂时无法显示');
    expect(
      container
        .querySelectorAll('[data-flight-live]')
        .some((el) => el.textContent.includes('run_sql')),
    ).toBe(true);

    // Concurrent React refreshes on latency and completion preserve FlightTextSlot
    act(() => {
      sseListener?.({
        type: 'call_finished',
        callId: 'alpha-call-1',
        clientId: 'cursor@alpha',
        clientName: 'Cursor',
        serverId: 'pg-mcp',
        toolName: 'run_sql',
        ok: true,
        durationMs: 75,
        ts: Date.now(),
      });
    });
    renderCanvas('alpha', [makeProjectServer(75)]);
    nowMs = 2600;
    env.flushRaf(nowMs);
    expect(container.textContent).not.toContain('项目路由画布暂时无法显示');

    // Advance past flight expiration and restore baseline text
    nowMs = 9000;
    env.flushRaf(nowMs);
    expect(container.textContent).toContain('8 工具 · 75 ms');
    expect(
      container.querySelectorAll('[data-flight-base]').every((el) => el.style.display === ''),
    ).toBe(true);

    // Hiding the tab immediately cancels rAF
    emitStart('alpha-call-2', 'inspect_table');
    expect(env.pendingRafCount()).toBeGreaterThan(0);
    env.doc.dispatchVisibility(true);
    expect(env.pendingRafCount()).toBe(0);
    expect(env.cancelledRafCount()).toBeGreaterThan(0);

    // Switching projectId after becoming visible cancels active rAF and restores footer text
    env.doc.dispatchVisibility(false);
    emitStart('alpha-call-3', 'vacuum_db');
    nowMs = 9800;
    env.flushRaf(nowMs);
    expect(container.textContent).toContain('vacuum_db');

    renderCanvas('beta', [makeProjectServer(19)]);
    expect(env.pendingRafCount()).toBe(0);
    expect(container.textContent).toContain('暂无最近调用');
    expect(container.textContent).not.toContain('vacuum_db');

    // Unmounting releases all listeners, ResizeObserver, SSE, and rAF
    act(() => {
      root.unmount();
    });
    expect(env.pendingRafCount()).toBe(0);
    expect(env.visibilityListenerCount()).toBe(0);
    expect(env.resizeObserversAlive()).toBe(0);
    expect(unsubscribeCalls).toBeGreaterThan(0);
    expect(sseListener).toBeNull();
    expect(consoleErrSpy).not.toHaveBeenCalled();
  });
});
