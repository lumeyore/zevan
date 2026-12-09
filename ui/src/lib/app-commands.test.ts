import { describe, expect, it } from 'vitest';
import { buildAppCommandItems } from '@/lib/app-commands';
import { formatPlural, translate } from '@/lib/locale-store';
import { makeEmptyOverview, makeProjectSummary } from '@/test-utils/fixtures';

describe('buildAppCommandItems project label deduplication', () => {
  it('omits parenthesized ID when project name matches ID or is blank', () => {
    const overview = makeEmptyOverview({
      projects: [
        { ...makeProjectSummary({ id: 'demo', name: 'demo' }), toolCount: 0, toolsByAgent: {} },
        {
          ...makeProjectSummary({ id: 'alpha', name: 'Alpha Studio' }),
          toolCount: 0,
          toolsByAgent: {},
        },
        {
          ...makeProjectSummary({ id: 'bare-id', name: '   ' }),
          toolCount: 0,
          toolsByAgent: {},
        },
      ],
    });

    const items = buildAppCommandItems({
      overview,
      upstreamsIndex: [],
      projectExclusiveCounts: new Map([
        ['demo', 2],
        ['alpha', 1],
      ]),
      gatewayUrl: 'http://127.0.0.1:18765/gateway',
      sidebarCollapsed: false,
      modKeyLabel: 'Ctrl+',
      locale: 'zh-CN',
      languagePreference: 'zh-CN',
      t: translate,
      plural: formatPlural,
      onNavigateTab: () => {},
      onOpenUpstreamDetail: () => {},
      onRecheckOffline: () => {},
      onRefresh: () => {},
      onToggleSidebar: () => {},
      onSetTheme: () => {},
      onSelectLanguage: () => {},
    });

    const projectItems = items.filter((item) => item.id.startsWith('proj-'));
    expect(projectItems.map((item) => ({ id: item.id, label: item.label }))).toEqual([
      { id: 'proj-demo', label: 'demo' },
      { id: 'proj-alpha', label: 'Alpha Studio (alpha)' },
      { id: 'proj-bare-id', label: 'bare-id' },
    ]);
  });
});
