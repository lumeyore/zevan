import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SectionErrorBoundary } from '@/components/error-boundary';
import { RouteTopology } from '@/components/route-topology';
import type { GatewayEvent, OverviewClientItem, OverviewServerItem } from '@/lib/api';
import { ThemeProvider } from '@/lib/theme';
import { makeOverviewClient, makeOverviewServer } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

const SAMPLE_CLIENT: OverviewClientItem = makeOverviewClient({
  id: 'antigravity',
  name: 'Antigravity',
  tokenId: 'antigravity',
  tokenSuffix: 'a1b2',
  clientKind: 'antigravity',
  color: '#2563eb',
  lastTool: null,
  accessibleServerKeys: ['global/cua-driver'],
});

describe('RouteTopology cold-start and real-time flight DOM reconciliation regression', () => {
  let teardownDom: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardownDom?.();
    teardownDom = null;
  });

  it('survives cold-start waking transition, rapid SSE flight pulses, theme switch, and remount without removeChild errors', () => {
    const env = installMiniDom({ rafMode: 'manual' });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);

    let sseListener: ((ev: GatewayEvent) => void) | null = null;
    const subscribe = (listener: (ev: GatewayEvent) => void) => {
      sseListener = listener;
      return () => {
        if (sseListener === listener) sseListener = null;
      };
    };

    let nowMs = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const root = createRoot(container as unknown as HTMLElement);
    const renderTopology = (
      clients: OverviewClientItem[],
      servers: OverviewServerItem[],
      mountKey = 'm1',
    ) => {
      act(() => {
        root.render(
          <ThemeProvider>
            <SectionErrorBoundary title="路由拓扑视图" resetKey={mountKey}>
              <RouteTopology
                key={mountKey}
                clients={clients}
                servers={servers}
                upstreams={[]}
                entryTokens={[]}
                recentCall={null}
                onRefresh={() => {}}
                onSubscribeGatewayEvent={subscribe}
                onNavigateTab={() => {}}
                onOpenUpstream={() => {}}
              />
            </SectionErrorBoundary>
          </ThemeProvider>,
        );
      });
    };

    // Stage 1 & 2: cold empty mount -> initial starting/waking state
    renderTopology([], []);
    expect(container.textContent).toContain('暂无客户端连接');
    expect(container.textContent).not.toContain('路由拓扑视图暂时无法显示');

    renderTopology([SAMPLE_CLIENT], [makeOverviewServer({ status: 'starting' })]);
    expect(container.textContent).toContain('启动中…');

    // Stage 3: overlay SSE upstream_waking + call_started while waking to verify FlightTextSlot isolation
    act(() => {
      sseListener?.({
        type: 'upstream_waking',
        scope: 'global',
        name: 'cua-driver',
        ts: Date.now(),
      });
      sseListener?.({
        type: 'call_started',
        callId: 'cold-call-1',
        clientId: 'antigravity',
        clientName: 'Antigravity',
        tokenId: 'antigravity',
        serverId: 'cua-driver',
        toolName: 'get_window_state',
        projectId: null,
        ts: Date.now(),
      });
    });

    nowMs = 2500;
    env.flushRaf(nowMs);
    expect(container.textContent).toContain('▶ get_window_state');
    expect(container.textContent).toContain('1.50 s');
    const firstBaseSlot = container.querySelector('[data-flight-base]');
    expect(firstBaseSlot?.style.display).toBe('none');

    // Stage 4: transition from waking to running without React removeChild errors
    act(() => {
      sseListener?.({
        type: 'upstream_status_changed',
        scope: 'global',
        name: 'cua-driver',
        status: 'running',
        ts: Date.now(),
      });
      sseListener?.({
        type: 'call_finished',
        callId: 'cold-call-1',
        clientId: 'antigravity',
        clientName: 'Antigravity',
        serverId: 'cua-driver',
        toolName: 'get_window_state',
        ok: true,
        durationMs: 68,
        ts: Date.now(),
      });
    });
    renderTopology([SAMPLE_CLIENT], [makeOverviewServer({ status: 'running' })]);
    expect(container.textContent).not.toContain('路由拓扑视图暂时无法显示');

    // Stage 5: high-frequency SSE pulse insertion, completion, blocking, and expiry cleanup
    for (let i = 0; i < 12; i += 1) {
      nowMs += 80;
      const callId = `burst-${i}`;
      act(() => {
        sseListener?.({
          type: 'call_started',
          callId,
          clientId: 'antigravity',
          clientName: 'Antigravity',
          tokenId: 'antigravity',
          serverId: 'cua-driver',
          toolName: `tool_${i}`,
          projectId: null,
          ts: Date.now(),
        });
      });
      nowMs += 40;
      env.flushRaf(nowMs);
      act(() => {
        if (i % 4 === 0) {
          sseListener?.({
            type: 'call_blocked',
            clientId: 'antigravity',
            clientName: 'Antigravity',
            tokenId: 'antigravity',
            serverId: 'cua-driver',
            toolName: `tool_${i}`,
            reason: 'denied',
            ts: Date.now(),
          });
        } else {
          sseListener?.({
            type: 'call_finished',
            callId,
            clientId: 'antigravity',
            clientName: 'Antigravity',
            serverId: 'cua-driver',
            toolName: `tool_${i}`,
            ok: i % 3 !== 0,
            durationMs: 25 + i * 7,
            ts: Date.now(),
          });
        }
      });
      nowMs += 300;
      env.flushRaf(nowMs);
    }

    nowMs += 8000;
    env.flushRaf(nowMs);
    expect(container.textContent).not.toContain('路由拓扑视图暂时无法显示');
    expect(container.textContent).toContain('68 ms');

    // Stage 6: theme toggle and full unmount/remount cycle
    act(() => {
      env.setSystemDark(true);
    });
    renderTopology([SAMPLE_CLIENT], [makeOverviewServer({ status: 'running' })], 'm2');
    expect(container.textContent).not.toContain('路由拓扑视图暂时无法显示');

    act(() => {
      root.unmount();
    });
    expect(consoleErrSpy).not.toHaveBeenCalled();
  });

  it('renders frameless single-layer canvas without duplicate title or gateway url, a stable minimum height with or without clients, disabled replay, clean server cards and clickable footer', () => {
    const env = installMiniDom({ rafMode: 'manual' });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const navigated: Array<[string, number | null | undefined]> = [];
    let sseListener: ((ev: GatewayEvent) => void) | undefined;
    const subscribe = (listener: (ev: GatewayEvent) => void) => {
      sseListener = listener;
      return () => {
        sseListener = undefined;
      };
    };

    const sampleRecentCall = {
      logId: 37,
      ts: 1_700_000_000,
      clientId: 'antigravity',
      clientName: 'Antigravity',
      clientKind: 'antigravity',
      serverId: 'cua-driver',
      projectId: null,
      toolName: 'get_window_state',
      ok: true,
      durationMs: 42,
    };

    const root = createRoot(container as unknown as HTMLElement);
    const renderWithClients = (clients: OverviewClientItem[], saved = sampleRecentCall) => {
      act(() => {
        root.render(
          <ThemeProvider>
            <RouteTopology
              clients={clients}
              servers={[makeOverviewServer({ status: 'ready' })]}
              upstreams={[]}
              entryTokens={[]}
              recentCall={saved}
              onSubscribeGatewayEvent={subscribe}
              onRefresh={() => {}}
              onNavigateTab={(tab, _projectId, options) => navigated.push([tab, options?.callId])}
              onOpenUpstream={() => {}}
            />
          </ThemeProvider>,
        );
      });
    };

    try {
      renderWithClients([]);
      const stage = container.findFirst(
        (el) => el.getAttribute('data-route-topology-stage') === 'frameless',
      );
      expect(stage).not.toBeNull();
      expect(stage?.className).not.toContain('border');
      expect(stage?.className).not.toContain('rounded-');
      expect(stage?.className).not.toContain('shadow-');
      expect(stage?.className).not.toContain('bg-white');
      expect(stage?.className).not.toContain('bg-[#131418]');
      const toolbar = container.findFirst(
        (el) => el.getAttribute('data-route-topology-toolbar') === 'true',
      );
      expect(toolbar).not.toBeNull();
      expect(
        toolbar?.findFirst((el) => el.getAttribute('data-route-topology-status-badge') === 'true')
          ?.textContent,
      ).toContain('当前入口');
      expect(container.textContent).not.toContain('实时路由');
      expect(container.textContent).not.toContain('http://127.0.0.1:18765/gateway');
      const canvasBox = container.findFirst(
        (el) => el.getAttribute('data-route-topology-canvas') === 'true',
      );
      expect(canvasBox?.className).toContain('zv-surface-card');
      expect(container.textContent).toContain('暂无客户端连接');
      expect(container.textContent).toContain('暂无活跃服务');
      expect(canvasBox?.className).toContain('min-h-[316px]');
      expect(
        container.findFirst(
          (el) => el.tagName === 'BUTTON' && el.textContent.includes('回放最近调用'),
        )?.disabled,
      ).toBe(true);
      expect(
        container.findFirst((el) => el.tagName === 'BUTTON' && el.textContent.includes('查看日志')),
      ).not.toBeNull();

      renderWithClients([SAMPLE_CLIENT]);
      expect(
        container.findFirst((el) => el.getAttribute('data-route-topology-canvas') === 'true')
          ?.className,
      ).toContain('min-h-[316px]');
      expect(
        container.findFirst(
          (el) => el.tagName === 'BUTTON' && el.textContent.includes('回放最近调用'),
        )?.disabled,
      ).toBe(false);
      expect(container.textContent).not.toContain('—');
      expect(navigated).toEqual([]);
      const recentCallButton = container.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('get_window_state'),
      );
      expect(recentCallButton).not.toBeNull();
      act(() => recentCallButton?.click());
      expect(navigated).toEqual([['calls', 37]]);

      // A transient SSE event has no saved log ID and must not relabel the live link.
      act(() =>
        sseListener?.({
          type: 'call_finished',
          callId: 'animation-only',
          clientId: 'antigravity',
          clientName: 'Antigravity',
          serverId: 'cua-driver',
          toolName: 'uncommitted',
          ok: true,
          durationMs: 12,
          ts: Date.now(),
        }),
      );
      env.flushRaf(performance.now() + 500);
      expect(recentCallButton?.textContent).toContain('get_window_state');
      expect(recentCallButton?.textContent).not.toContain('uncommitted');
      act(() => recentCallButton?.click());
      renderWithClients([SAMPLE_CLIENT], { ...sampleRecentCall, logId: 38 });
      act(() => recentCallButton?.click());
      expect(navigated).toEqual([
        ['calls', 37],
        ['calls', 37],
        ['calls', 38],
      ]);

      // Center hub circle uses subtle neutral border instead of teal stroke ring and clips tip sparks
      const hubCircle = container.findFirst(
        (el) => el.getAttribute('data-topology-hub-circle') === 'true',
      );
      expect(hubCircle).not.toBeNull();
      expect(hubCircle?.className).not.toContain('border-[#19C5B1]');
      expect(hubCircle?.className).toContain('overflow-hidden');
      expect(
        hubCircle?.findFirst((el) => el.getAttribute('data-zevan-tip-sparks') === 'true'),
      ).not.toBeNull();

      // Dark mode keeps unified zv-surface-card canvas surface and dark text theme
      act(() => {
        env.setSystemDark(true);
      });
      renderWithClients([SAMPLE_CLIENT]);
      const darkCanvas = container.findFirst(
        (el) => el.getAttribute('data-route-topology-canvas') === 'true',
      );
      expect(darkCanvas?.className).toContain('zv-surface-card');
      const darkStage = container.findFirst(
        (el) => el.getAttribute('data-route-topology-stage') === 'frameless',
      );
      expect(darkStage?.className).toContain('text-[#f2f3f5]');
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  it('keeps Scheme A per-project grouping for shared services and opens unified global detail on click', () => {
    const env = installMiniDom({ rafMode: 'manual' });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const opened: Array<[string, string]> = [];

    const client = makeOverviewClient({
      id: 'claude-code',
      name: 'Claude Code',
      scopes: [
        { scope: 'global', label: '全局', projectId: null },
        { scope: 'alpha', label: 'Alpha', projectId: 'alpha' },
        { scope: 'beta', label: 'Beta', projectId: 'beta' },
      ],
      accessibleServerKeys: [
        'global/cua-driver',
        'alpha/browser-tools',
        'alpha/db-mcp',
        'beta/browser-tools',
      ],
    });
    const sharedScope = { mode: 'selected' as const, projects: ['alpha', 'beta'] };
    const servers: OverviewServerItem[] = [
      makeOverviewServer({ scope: 'global', id: 'cua-driver' }),
      makeOverviewServer({
        scope: 'alpha',
        id: 'browser-tools',
        projectId: 'alpha',
        projectName: 'Alpha',
        projectScope: sharedScope,
      }),
      makeOverviewServer({
        scope: 'alpha',
        id: 'db-mcp',
        projectId: 'alpha',
        projectName: 'Alpha',
        projectScope: { mode: 'selected', projects: ['alpha'] },
      }),
      makeOverviewServer({
        scope: 'beta',
        id: 'browser-tools',
        projectId: 'beta',
        projectName: 'Beta',
        projectScope: sharedScope,
      }),
    ];

    const root = createRoot(container as unknown as HTMLElement);
    try {
      act(() => {
        root.render(
          <ThemeProvider>
            <RouteTopology
              clients={[client]}
              servers={servers}
              upstreams={[]}
              projects={[
                {
                  id: 'alpha',
                  name: 'Alpha',
                  root: 'D:/Workspaces/alpha',
                  rootExists: true,
                  upstreamCount: 2,
                  toolCount: 16,
                  toolsByAgent: {},
                  onlineSessions: 1,
                },
                {
                  id: 'beta',
                  name: 'Beta',
                  root: 'D:/Workspaces/beta',
                  rootExists: true,
                  upstreamCount: 1,
                  toolCount: 8,
                  toolsByAgent: {},
                  onlineSessions: 1,
                },
              ]}
              entryTokens={[]}
              recentCall={null}
              onRefresh={() => {}}
              onNavigateTab={() => {}}
              onOpenUpstream={(scope, name) => opened.push([scope, name])}
            />
          </ThemeProvider>,
        );
      });

      // Global pinned on top, multi-service project Alpha collapsed, single-service Beta shows shared browser-tools
      expect(container.textContent).toContain('cua-driver');
      expect(container.textContent).toContain('Alpha');
      expect(container.textContent).toContain('browser-tools');
      expect(container.textContent).not.toContain('按需加载');
      expect(container.textContent).not.toContain('按需发现');

      const sharedCard = container.findFirst(
        (el) =>
          el.tagName === 'DIV' &&
          el.textContent.includes('browser-tools') &&
          el.className.includes('cursor-pointer'),
      );
      act(() => {
        sharedCard?.click();
      });
      expect(opened).toEqual([['global', 'browser-tools']]);
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });
});
