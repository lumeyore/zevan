import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  buildOverviewClientRows,
  formatClientCallTime,
  OverviewClientsCard,
} from '@/components/overview-clients-card';
import type { ClientActivityResponse, OverviewEntryTokenSummary } from '@/lib/api';
import { OverviewPage } from '@/pages/overview-page';
import { makeEmptyOverview, makeUpstreamSummary } from '@/test-utils/fixtures';

describe('overview-clients-card helpers', () => {
  it('filters default token, keeps configured names stable across concurrent activity', () => {
    const tokens: OverviewEntryTokenSummary[] = [
      {
        id: 'default',
        name: '默认入口令牌',
        suffix: '···0000',
        color: '#2ead94',
        agent: null,
        clientKind: null,
        isDefault: true,
        online: false,
      },
      {
        id: 'cursor',
        name: 'Cursor',
        suffix: '···1111',
        color: '#3226b5',
        agent: 'cursor',
        clientKind: 'cursor',
        isDefault: false,
        online: false,
      },
      {
        id: 'codex',
        name: 'Codex',
        suffix: '···2222',
        color: '#2ead94',
        agent: 'codex',
        clientKind: 'codex',
        isDefault: false,
        online: true,
      },
      {
        id: 'claude-code',
        name: 'Claude Code',
        suffix: '···3333',
        color: '#d36e09',
        agent: 'claude-code',
        clientKind: 'claude-code',
        isDefault: false,
        online: false,
      },
    ];

    const snapshot: ClientActivityResponse = {
      clients: [],
      live: [
        {
          entry: 'cursor',
          source: 'demo-OV-Hook',
          stateful: true,
          stream: false,
          subscription: false,
          lastActiveTs: 1_700_000_600,
        },
      ],
      history: [
        { entry: 'claude-code', agent: 'claude-code', lastCallAt: 1_700_000_500 },
        { entry: 'cursor', agent: 'cursor', lastCallAt: 1_700_000_200 },
      ],
    };
    const rows = buildOverviewClientRows(tokens, snapshot);
    expect(rows.map((r) => r.id)).toEqual(['claude-code', 'codex', 'cursor']);
    expect(buildOverviewClientRows(tokens).map((r) => r.id)).toEqual(rows.map((r) => r.id));
    expect(rows[1].connections).toHaveLength(0);
    expect(rows[2].connections[0].source).toBe('demo-OV-Hook');
    expect(rows[0].call?.lastCallAt).toBe(1_700_000_500);
    expect(rows[2].call?.lastCallAt).toBe(1_700_000_200);
  });

  it('separates live subscriptions from shared agent call outcomes and hides stale dots', () => {
    const entryTokens = [
      {
        id: 'same',
        name: 'Shared',
        isDefault: false,
        agent: 'shared',
        online: true,
        clientKind: null,
        color: '#3226b5',
        suffix: 'demo',
      },
    ];
    const snapshot: ClientActivityResponse = {
      clients: [],
      live: [
        {
          entry: 'same',
          source: 'demo-client',
          subscription: true,
          stateful: false,
          stream: true,
          lastActiveTs: 123,
        },
      ],
      history: [
        {
          entry: 'same',
          agent: 'shared',
          lastCallAt: 200,
          result: 'cancelled',
          source: 'demo-OV-Hook',
        },
      ],
    };
    const render = (pending: boolean) =>
      renderToStaticMarkup(
        createElement(OverviewClientsCard, {
          entryTokens,
          activity: { pending, snapshot },
          onNavigateTokens: () => {},
        }),
      );
    const html = render(false);
    expect(html).toContain('订阅中 · 上报名称 demo-client');
    expect(html).toContain('最近调用 · shared（全部入口）');
    expect(html).toContain('已取消');
    expect(html).toContain('上报名称 demo-OV-Hook');
    expect(html).toContain('bg-[#19c5b1]');
    snapshot.history[0].result = 'failed';
    expect(render(false)).toContain('调用失败');
    expect(render(true)).not.toContain('bg-[#19c5b1]');
    expect(render(true)).toContain('状态待更新');
    snapshot.live = [];
    expect(render(false)).not.toContain('bg-[#19c5b1]');
    expect(render(false)).toContain('暂无活跃连接');
  });

  it('formats business calls into compact relative labels', () => {
    const now = 1_700_010_000;
    expect(formatClientCallTime(null, now)).toBe('暂无调用记录');
    expect(formatClientCallTime(now - 25, now)).toBe('刚刚');
    expect(formatClientCallTime(now - 5 * 60, now)).toBe('5 分钟前');
    expect(formatClientCallTime(now - 3 * 3600, now)).toBe('3 小时前');
    expect(formatClientCallTime(now - 2 * 86400, now)).toBe('2 天前');
  });

  it('uses font-normal for overview 3-column item names while keeping card titles font-semibold', () => {
    const overview = makeEmptyOverview({
      projects: [
        {
          id: 'proj-alpha',
          name: 'Alpha 工程',
          root: 'D:/Projects/alpha',
          rootExists: true,
          color: '#2ead94',
          note: null,
          upstreamCount: 1,
          toolCount: 2,
          toolsByAgent: {},
          onlineSessions: 0,
        },
      ],
      entryTokens: [
        {
          id: 'cursor',
          name: 'Cursor 主端',
          suffix: '···1111',
          color: '#3226b5',
          agent: 'cursor',
          clientKind: 'cursor',
          isDefault: false,
          online: true,
        },
      ],
    });
    const upstreams = [makeUpstreamSummary({ name: 'demo-mcp', title: 'Demo 服务' })];

    const pageHtml = renderToStaticMarkup(
      createElement(OverviewPage, {
        data: overview,
        upstreams,
        onRefresh: () => {},
        onNavigateTab: () => {},
        onOpenUpstream: () => {},
      }),
    );
    const clientsHtml = renderToStaticMarkup(
      createElement(OverviewClientsCard, {
        entryTokens: overview.entryTokens,
        activity: { pending: true },
        onNavigateTokens: () => {},
      }),
    );

    // All three card titles keep font-semibold
    for (const heading of ['MCP 服务', '项目', '客户端入口']) {
      expect(pageHtml).toMatch(new RegExp(`font-semibold[^>]*>${heading}<`));
    }
    // All three column list names consistently use font-normal (400)
    expect(pageHtml).toMatch(/font-normal[^>]*>Demo 服务</);
    expect(pageHtml).toMatch(/font-normal[^>]*>Alpha 工程</);
    expect(clientsHtml).toMatch(/font-normal[^>]*>Cursor 主端</);
  });

  it('uses explicit locale argument for tie-breaking client name collation', () => {
    const tokens: OverviewEntryTokenSummary[] = [
      {
        id: 't1',
        name: 'ä-client',
        suffix: '',
        color: '#2ead94',
        agent: null,
        clientKind: null,
        isDefault: false,
        online: false,
      },
      {
        id: 't2',
        name: 'z-client',
        suffix: '',
        color: '#3226b5',
        agent: null,
        clientKind: null,
        isDefault: false,
        online: false,
      },
    ];
    const deOrder = buildOverviewClientRows(tokens, undefined, 'de').map((r) => r.name);
    const expectedDe = ['ä-client', 'z-client'].sort((a, b) => a.localeCompare(b, 'de'));
    expect(deOrder).toEqual(expectedDe);
  });
});
