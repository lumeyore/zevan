import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  buildOverviewClientRows,
  formatClientLastSeenLabel,
  OverviewClientsCard,
} from '@/components/overview-clients-card';
import type { OverviewClientItem, OverviewEntryTokenSummary } from '@/lib/api';
import { OverviewPage } from '@/pages/overview-page';
import { makeEmptyOverview, makeUpstreamSummary } from '@/test-utils/fixtures';

describe('overview-clients-card helpers', () => {
  it('filters default token, merges active client status and sorts online then lastSeenAt desc', () => {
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

    const activeClients: OverviewClientItem[] = [
      {
        id: 'cursor',
        name: 'Cursor',
        clientKind: 'cursor',
        tokenId: 'cursor',
        tokenSuffix: '···1111',
        color: '#3226b5',
        scopes: [{ scope: 'global', label: '全局', projectId: null }],
        status: 'recent',
        online: false,
        lastSeenAt: 1_700_000_200,
        lastTool: null,
        lastLatencyMs: null,
        accessibleServerKeys: [],
      },
      {
        id: 'claude-code',
        name: 'Claude Code',
        clientKind: 'claude-code',
        tokenId: 'claude-code',
        tokenSuffix: '···3333',
        color: '#d36e09',
        scopes: [{ scope: 'global', label: '全局', projectId: null }],
        status: 'recent',
        online: false,
        lastSeenAt: 1_700_000_500,
        lastTool: null,
        lastLatencyMs: null,
        accessibleServerKeys: [],
      },
    ];

    const rows = buildOverviewClientRows(tokens, activeClients);
    expect(rows.map((r) => r.id)).toEqual(['codex', 'claude-code', 'cursor']);
    expect(rows[0].online).toBe(true);
    expect(rows[1].lastSeenAt).toBe(1_700_000_500);
    expect(rows[2].lastSeenAt).toBe(1_700_000_200);
  });

  it('formats offline client lastSeenAt into compact relative labels', () => {
    const now = 1_700_010_000;
    expect(formatClientLastSeenLabel(null, now)).toBe('已接入');
    expect(formatClientLastSeenLabel(now - 25, now)).toBe('刚刚活跃');
    expect(formatClientLastSeenLabel(now - 5 * 60, now)).toBe('5 分钟前');
    expect(formatClientLastSeenLabel(now - 3 * 3600, now)).toBe('3 小时前');
    expect(formatClientLastSeenLabel(now - 2 * 86400, now)).toBe('2 天前');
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
        activeClients: [],
        onNavigateTokens: () => {},
      }),
    );

    // All three card titles keep font-semibold
    for (const heading of ['MCP 服务', '项目管理', '已接入客户端']) {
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
    const deOrder = buildOverviewClientRows(tokens, [], 'de').map((r) => r.name);
    const expectedDe = ['ä-client', 'z-client'].sort((a, b) => a.localeCompare(b, 'de'));
    expect(deOrder).toEqual(expectedDe);
  });
});
