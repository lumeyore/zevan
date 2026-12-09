import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ProjectScope, UpstreamSummary } from '@/lib/api';
import { buildAppCommandItems } from '@/lib/app-commands';
import { formatPlural, translate } from '@/lib/locale-store';
import { countActiveOfflineRemoteUpstreams } from '@/lib/upstream-alerts';
import {
  aggregateRecheckOfflineResults,
  countProjectBoundServices,
  filterUpstreamsList,
  groupUpstreamsByScope,
  matchesProjectScopeFilter,
  resolveBlockingSidebarFilters,
  resolveUpstreamProjectScope,
  summarizeScopedOfflineUpstreams,
  summarizeSidebarScopeCounts,
  toggleProjectFilterChip,
  UNBOUND_FILTER_CHIP,
  type UpstreamScopeGroupMeta,
} from '@/lib/upstream-groups';
import { makeEmptyOverview } from '@/test-utils/fixtures';

function mkService(
  name: string,
  projectScope: ProjectScope,
  extra?: Partial<UpstreamSummary>,
): UpstreamSummary {
  return {
    serviceId: `global/${name}`,
    scope: 'global',
    name,
    title: null,
    description: null,
    icon: null,
    transport: 'stdio',
    share: 'global',
    enabled: true,
    managed: false,
    sleepPolicy: 'on_demand',
    idleSleepSec: 600,
    status: 'standby',
    health: 'ready',
    lifecycle: {
      state: 'stopped',
      managed: false,
      sleepPolicy: 'on_demand',
      idleSleepSec: 600,
      pid: null,
      containerName: null,
      memoryBytes: null,
      lastActiveAt: null,
      startedAt: null,
      restartCount: 0,
      lastError: null,
    },
    exposedTools: 3,
    totalTools: 3,
    estimatedTokens: 0,
    originalEstimatedTokens: 0,
    runningInstances: 0,
    calls7d: 0,
    failed7d: 0,
    agents: {},
    projectScope,
    definition: { transport: 'stdio', command: 'npx', projectScope },
    ...extra,
  };
}

describe('upstream-groups single-track model', () => {
  const projectMeta = new Map<string, UpstreamScopeGroupMeta>([
    ['alpha', { name: 'Alpha Studio', color: '#3226B5' }],
    ['beta', { name: 'Beta', color: '#2CAF42' }],
    ['empty-proj', { name: 'Empty Lab', color: '#16A8C5' }],
  ]);

  const items: UpstreamSummary[] = [
    mkService('svc-search', { mode: 'all', projects: [] }),
    mkService('github', { mode: 'selected', projects: ['alpha', 'beta'] }, { managed: true }),
    mkService('svc-query', { mode: 'selected', projects: ['beta'] }),
    mkService('draft-mcp', { mode: 'unassigned', projects: [] }),
  ];

  it('normalizes projectScope and handles chip multi-select toggling cleanly', () => {
    expect(resolveUpstreamProjectScope({ projectScope: undefined })).toEqual({
      mode: 'all',
      projects: [],
    });
    expect(
      resolveUpstreamProjectScope({
        projectScope: { mode: 'selected', projects: ['alpha', ' alpha ', 'beta', ''] },
      }),
    ).toEqual({ mode: 'selected', projects: ['alpha', 'beta'] });
    expect(
      resolveUpstreamProjectScope({
        projectScope: { mode: 'unassigned', projects: ['stale'] },
      }),
    ).toEqual({ mode: 'unassigned', projects: [] });

    const step1 = toggleProjectFilterChip([], 'alpha');
    expect(step1).toEqual(['alpha']);
    const step2 = toggleProjectFilterChip(step1, UNBOUND_FILTER_CHIP);
    expect(step2).toEqual(['alpha', UNBOUND_FILTER_CHIP]);
    const step3 = toggleProjectFilterChip(step2, 'alpha');
    expect(step3).toEqual([UNBOUND_FILTER_CHIP]);
    // Deselecting the last chip automatically returns to All Projects ([])
    expect(toggleProjectFilterChip(step3, UNBOUND_FILTER_CHIP)).toEqual([]);
  });

  it('groups All tab into Global, Selected projects, and Unbound buckets', () => {
    const groups = groupUpstreamsByScope(items, 'all', projectMeta, ['alpha', 'beta'], 'zh-CN');
    expect(
      groups.map((g) => ({
        key: g.key,
        kind: g.kind,
        label: g.label,
        showHeader: g.showHeader,
        names: g.items.map((i) => i.name),
      })),
    ).toEqual([
      { key: 'global', kind: 'global', label: '全局', showHeader: true, names: ['svc-search'] },
      {
        key: 'selected',
        kind: 'selected',
        label: '指定项目',
        showHeader: true,
        names: ['github', 'svc-query'],
      },
      {
        key: 'unassigned',
        kind: 'unassigned',
        label: '未关联',
        showHeader: true,
        names: ['draft-mcp'],
      },
    ]);
  });

  it('lists only Global services without header under Global tab', () => {
    const groups = groupUpstreamsByScope(items, 'global', projectMeta, ['alpha', 'beta'], 'zh-CN');
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      key: 'global',
      kind: 'global',
      showHeader: false,
      isProject: false,
    });
    expect(groups[0]?.items.map((i) => i.name)).toEqual(['svc-search']);
  });

  it('groups Project tab by every project in order plus Unbound at bottom, duplicating multi-project services', () => {
    const groups = groupUpstreamsByScope(
      items,
      'project',
      projectMeta,
      ['alpha', 'beta', 'empty-proj'],
      'zh-CN',
      { selectedProjectChips: [], includeEmptyGroups: true },
    );
    expect(
      groups.map((g) => ({
        key: g.key,
        label: g.label,
        isProject: g.isProject,
        names: g.items.map((i) => i.name),
      })),
    ).toEqual([
      { key: 'alpha', label: 'Alpha Studio', isProject: true, names: ['github'] },
      { key: 'beta', label: 'Beta', isProject: true, names: ['github', 'svc-query'] },
      { key: 'empty-proj', label: 'Empty Lab', isProject: true, names: [] },
      { key: UNBOUND_FILTER_CHIP, label: '未关联', isProject: false, names: ['draft-mcp'] },
    ]);
  });

  it('renders only selected project chips and Unbound when multi-selected', () => {
    const groups = groupUpstreamsByScope(
      items,
      'project',
      projectMeta,
      ['alpha', 'beta'],
      'zh-CN',
      {
        selectedProjectChips: ['beta', UNBOUND_FILTER_CHIP],
        includeEmptyGroups: true,
      },
    );
    expect(groups.map((g) => ({ key: g.key, names: g.items.map((i) => i.name) }))).toEqual([
      { key: 'beta', names: ['github', 'svc-query'] },
      { key: UNBOUND_FILTER_CHIP, names: ['draft-mcp'] },
    ]);
  });

  it('tallies sidebar counts and filters by tab, chips, managed state, and bound project query', () => {
    expect(summarizeSidebarScopeCounts(items)).toEqual({
      globalCount: 1,
      projectCount: 3,
      unboundCount: 1,
      managedCount: 1,
    });

    expect(matchesProjectScopeFilter({ mode: 'unassigned', projects: [] }, 'project', [])).toBe(
      true,
    );
    expect(
      matchesProjectScopeFilter({ mode: 'unassigned', projects: [] }, 'project', ['alpha']),
    ).toBe(false);
    expect(
      matchesProjectScopeFilter({ mode: 'unassigned', projects: [] }, 'project', [
        UNBOUND_FILTER_CHIP,
      ]),
    ).toBe(true);

    const byProjectName = filterUpstreamsList(items, {
      scopeTab: 'all',
      selectedProjectChips: [],
      managedFilter: 'all',
      query: 'alpha studio',
      projectMetaMap: projectMeta,
    });
    expect(byProjectName.map((i) => i.name)).toEqual(['github']);

    const managedInBeta = filterUpstreamsList(items, {
      scopeTab: 'project',
      selectedProjectChips: ['beta'],
      managedFilter: 'managed',
      query: '',
      projectMetaMap: projectMeta,
    });
    expect(managedInBeta.map((i) => i.name)).toEqual(['github']);
  });

  it('integrates single-track projectScope across command palette and offline alerts', () => {
    const counts = countProjectBoundServices(items);
    expect(counts.get('alpha')).toBe(1);
    expect(counts.get('beta')).toBe(2);
    expect(counts.get('empty-proj')).toBeUndefined();

    const overview = makeEmptyOverview({
      activeProjectIds: ['alpha'],
      projects: [
        {
          id: 'alpha',
          name: 'Alpha Studio',
          root: '/srv/alpha',
          rootExists: true,
          note: null,
          color: '#3226B5',
          upstreamCount: 1,
          toolCount: 3,
          onlineSessions: 1,
          toolsByAgent: {},
        },
      ],
    });

    const cmds = buildAppCommandItems({
      overview,
      upstreamsIndex: items,
      projectExclusiveCounts: counts,
      gatewayUrl: 'http://127.0.0.1:18765/gateway',
      sidebarCollapsed: false,
      modKeyLabel: 'Ctrl+',
      locale: 'en',
      languagePreference: 'en',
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

    const multiCmd = cmds.find((c) => c.id === 'up-global-github');
    const singleCmd = cmds.find((c) => c.id === 'up-global-svc-query');
    const unboundCmd = cmds.find((c) => c.id === 'up-global-draft-mcp');
    expect(multiCmd?.keywords).toContain('Alpha Studio');
    expect(singleCmd?.badge && renderToStaticMarkup(singleCmd.badge as never)).toContain('beta');
    expect(unboundCmd?.badge && renderToStaticMarkup(unboundCmd.badge as never)).toContain(
      translate('common.unbound'),
    );

    const remoteItems = [
      mkService(
        'r-global',
        { mode: 'all', projects: [] },
        { transport: 'http', status: 'failed', health: 'offline' },
      ),
      mkService(
        'r-active-proj',
        { mode: 'selected', projects: ['alpha'] },
        { transport: 'http', status: 'failed', health: 'offline' },
      ),
      mkService(
        'r-inactive-proj',
        { mode: 'selected', projects: ['beta'] },
        { transport: 'http', status: 'failed', health: 'offline' },
      ),
      mkService(
        'r-unbound',
        { mode: 'unassigned', projects: [] },
        { transport: 'http', status: 'failed', health: 'offline' },
      ),
    ];
    expect(countActiveOfflineRemoteUpstreams(remoteItems, ['alpha'])).toBe(2);
  });

  it('deduplicates multi-project offline remote rechecks without double-probing shared services', () => {
    const sharedOnly = [
      mkService(
        'shared-remote',
        { mode: 'selected', projects: ['alpha', 'beta'] },
        { transport: 'http', status: 'failed', health: 'offline' },
      ),
    ];
    // Single shared offline remote across two selected chips collapses to one scope
    expect(summarizeScopedOfflineUpstreams(sharedOnly, 'project', ['alpha', 'beta'])).toEqual({
      offlineCount: 1,
      recheckableRemoteCount: 1,
      recheckScopes: ['alpha'],
    });

    // Dominated project set picks the single covering project scope
    const dominated = [
      ...sharedOnly,
      mkService(
        'beta-only',
        { mode: 'selected', projects: ['beta'] },
        { transport: 'sse', status: 'exited', health: 'offline' },
      ),
    ];
    expect(summarizeScopedOfflineUpstreams(dominated, 'project', ['alpha', 'beta'])).toEqual({
      offlineCount: 2,
      recheckableRemoteCount: 2,
      recheckScopes: ['beta'],
    });

    // Overlapping triangle emits deduplicated per-service targets so shared-remote is probed once
    const overlapTriangle = [
      mkService(
        'alpha-only',
        { mode: 'selected', projects: ['alpha'] },
        { transport: 'http', status: 'failed', health: 'offline' },
      ),
      ...dominated,
    ];
    const summary = summarizeScopedOfflineUpstreams(overlapTriangle, 'project', ['alpha', 'beta']);
    expect(summary.offlineCount).toBe(3);
    expect(summary.recheckableRemoteCount).toBe(3);
    expect(summary.recheckScopes).toEqual(['alpha', 'beta']);
    expect(summary.dedupedTargets).toEqual([
      { scope: 'alpha', name: 'alpha-only' },
      { scope: 'alpha', name: 'shared-remote' },
      { scope: 'beta', name: 'beta-only' },
    ]);
    expect(
      aggregateRecheckOfflineResults([
        { checked: 1, recovered: 1, stillFailed: 0 },
        { checked: 1, recovered: 0, stillFailed: 1 },
        { checked: 1, recovered: 1, stillFailed: 0 },
      ]),
    ).toEqual({ checked: 3, recovered: 2, stillFailed: 1 });
  });

  it('identifies only blocking scope, managed, and search filters for focusUpstream reconciliation', () => {
    const unmanagedGlobal = mkService('svc-search', { mode: 'all', projects: [] });
    const managedProject = mkService(
      'github',
      { mode: 'selected', projects: ['alpha'] },
      { managed: true },
    );

    expect(
      resolveBlockingSidebarFilters(unmanagedGlobal, {
        scopeTab: 'project',
        selectedProjectChips: ['alpha'],
        managedFilter: 'managed',
        query: 'non-matching-term',
        projectMetaMap: projectMeta,
      }),
    ).toEqual({ resetScope: true, resetManaged: true, resetQuery: true });

    expect(
      resolveBlockingSidebarFilters(managedProject, {
        scopeTab: 'project',
        selectedProjectChips: ['alpha'],
        managedFilter: 'managed',
        query: 'alpha studio',
        projectMetaMap: projectMeta,
      }),
    ).toEqual({ resetScope: false, resetManaged: false, resetQuery: false });
  });
});
