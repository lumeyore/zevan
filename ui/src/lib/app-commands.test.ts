import { describe, expect, it, vi } from 'vitest';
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

  it('includes Ctrl+K quick jump items for Skills and Local Skills without duplicate Library entry', () => {
    const onNavigateTab = vi.fn();
    const onOpenSkillsView = vi.fn();
    const items = buildAppCommandItems({
      overview: makeEmptyOverview(),
      upstreamsIndex: [],
      projectExclusiveCounts: new Map(),
      gatewayUrl: 'http://127.0.0.1:18765/gateway',
      sidebarCollapsed: false,
      modKeyLabel: 'Ctrl+',
      locale: 'zh-CN',
      languagePreference: 'zh-CN',
      t: translate,
      plural: formatPlural,
      onNavigateTab,
      onOpenSkillsView,
      onOpenUpstreamDetail: () => {},
      onRecheckOffline: () => {},
      onRefresh: () => {},
      onToggleSidebar: () => {},
      onSetTheme: () => {},
      onSelectLanguage: () => {},
    });

    const skillsCmd = items.find((item) => item.id === 'nav-skills');
    const libCmd = items.find((item) => item.id === 'nav-skills-library');
    const localCmd = items.find((item) => item.id === 'nav-skills-local');
    const discoveryCmd = items.find((item) => item.id === 'nav-import');
    expect(skillsCmd?.label).toContain(translate('nav.skills'));
    expect(skillsCmd?.keywords).toContain(translate('skills.tabs.library'));
    expect(libCmd).toBeUndefined();
    expect(localCmd?.label).toContain(translate('skills.tabs.local'));
    expect(localCmd?.keywords).toContain(translate('skills.tabs.local'));
    expect(discoveryCmd?.label).toContain(translate('nav.mcpLocalDiscovery'));
    expect(discoveryCmd?.keywords).toContain(translate('nav.import'));
    skillsCmd?.onSelect();
    expect(onNavigateTab).toHaveBeenCalledWith('skills');
    localCmd?.onSelect();
    expect(onOpenSkillsView).toHaveBeenCalledWith('local');

    const fallbackNav = vi.fn();
    const fallbackItems = buildAppCommandItems({
      overview: makeEmptyOverview(),
      upstreamsIndex: [],
      projectExclusiveCounts: new Map(),
      gatewayUrl: 'http://127.0.0.1:18765/gateway',
      sidebarCollapsed: false,
      modKeyLabel: 'Ctrl+',
      locale: 'en',
      languagePreference: 'en',
      t: translate,
      plural: formatPlural,
      onNavigateTab: fallbackNav,
      onOpenUpstreamDetail: () => {},
      onRecheckOffline: () => {},
      onRefresh: () => {},
      onToggleSidebar: () => {},
      onSetTheme: () => {},
      onSelectLanguage: () => {},
    });
    fallbackItems.find((item) => item.id === 'nav-skills-local')?.onSelect();
    expect(fallbackNav).toHaveBeenCalledWith('skills');
  });
});
