import { describe, expect, it } from 'vitest';
import type { UpstreamSummary } from '@/lib/api';
import { groupUpstreamsByScope as sharedGroupUpstreamsByScope } from '@/lib/upstream-groups';
import {
  groupUpstreamsByScope,
  resolveToolAnnotationBadges,
  type UpstreamScopeGroupMeta,
} from '@/pages/upstreams-page';

function mkUpstream(scope: string, name: string): UpstreamSummary {
  return {
    scope,
    name,
    transport: 'stdio',
    share: 'global',
    enabled: true,
    status: 'standby',
    exposedTools: 3,
    totalTools: 3,
    runningInstances: 0,
    calls7d: 0,
    failed7d: 0,
    definition: { transport: 'stdio', command: 'npx' },
  };
}

describe('upstreams-page tool annotation badges', () => {
  it('renders soft amber modify badge with calm tooltip for destructiveHint', () => {
    const badges = resolveToolAnnotationBadges({ destructiveHint: true });
    expect(badges).toHaveLength(1);
    expect(badges[0]).toMatchObject({
      key: 'modify',
      label: '修改',
      title: '可能修改外部数据或状态',
    });
    expect(badges[0].className).toContain('amber');
    expect(badges[0].className).not.toMatch(/red-|destructive|danger/);
  });

  it('renders neutral readonly badge for readOnlyHint', () => {
    const badges = resolveToolAnnotationBadges({ readOnlyHint: true });
    expect(badges).toHaveLength(1);
    expect(badges[0]).toMatchObject({
      key: 'readonly',
      label: '只读',
    });
    expect(badges[0].className).toContain('bg-secondary');
  });

  it('ignores non-display hints and empty annotations without extra badge noise', () => {
    expect(resolveToolAnnotationBadges(null)).toEqual([]);
    expect(resolveToolAnnotationBadges(undefined)).toEqual([]);
    expect(
      resolveToolAnnotationBadges({
        destructiveHint: false,
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: true,
      }),
    ).toEqual([]);
  });

  it('keeps modify before readonly when both hints are present', () => {
    const badges = resolveToolAnnotationBadges({
      destructiveHint: true,
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(badges.map((item) => item.label)).toEqual(['修改', '只读']);
  });
});

describe('upstreams-page scoped list grouping', () => {
  const sampleItems: UpstreamSummary[] = [
    mkUpstream('sds', 'dbx'),
    mkUpstream('global', 'openviking'),
    mkUpstream('alpha', 'figma'),
    mkUpstream('global', 'cua-driver'),
    mkUpstream('sds', 'lanhu'),
  ];

  const projectMeta = new Map<string, UpstreamScopeGroupMeta>([
    ['sds', { name: 'SDS', color: 'emerald' }],
    ['alpha', { name: 'Alpha Studio', color: 'indigo' }],
  ]);

  it('groups global first followed by ordered project groups in all view', () => {
    const groups = groupUpstreamsByScope(sampleItems, 'all', projectMeta, ['alpha', 'sds']);
    expect(
      groups.map((g) => ({
        key: g.key,
        label: g.label,
        showHeader: g.showHeader,
        count: g.items.length,
      })),
    ).toEqual([
      { key: 'global', label: '全局', showHeader: true, count: 2 },
      { key: 'alpha', label: 'Alpha Studio', showHeader: true, count: 1 },
      { key: 'sds', label: 'SDS', showHeader: true, count: 2 },
    ]);
    expect(groups[0]?.isProject).toBe(false);
    expect(groups[0]?.colorHex).toBeUndefined();
    expect(groups[1]?.isProject).toBe(true);
    expect(groups[1]?.colorHex).toMatch(/^#/);
  });

  it('groups by project name with headers in project view', () => {
    const projectItemsOnly = sampleItems.filter((item) => item.scope !== 'global');
    const groups = groupUpstreamsByScope(projectItemsOnly, 'project', projectMeta, [
      'sds',
      'alpha',
    ]);
    expect(groups.map((g) => g.label)).toEqual(['SDS', 'Alpha Studio']);
    expect(groups.every((g) => g.showHeader && g.isProject && Boolean(g.colorHex))).toBe(true);
  });

  it('omits redundant group header in global view and single-project filter view', () => {
    const globalOnly = sampleItems.filter((item) => item.scope === 'global');
    const globalGroups = groupUpstreamsByScope(globalOnly, 'global', projectMeta, ['sds']);
    expect(globalGroups).toHaveLength(1);
    expect(globalGroups[0]).toMatchObject({
      key: 'global',
      showHeader: false,
      isProject: false,
    });
    expect(globalGroups[0]?.items).toHaveLength(2);

    const sdsOnly = sampleItems.filter((item) => item.scope === 'sds');
    const singleProjectGroups = groupUpstreamsByScope(sdsOnly, 'sds', projectMeta, ['sds']);
    expect(singleProjectGroups).toHaveLength(1);
    expect(singleProjectGroups[0]).toMatchObject({
      key: 'sds',
      label: 'SDS',
      showHeader: false,
      isProject: true,
    });

    expect(groupUpstreamsByScope([], 'all', projectMeta, ['sds'])).toEqual([]);
  });

  it('appends unregistered fallback scopes after ordered projects and matches shared export', () => {
    const withUnregistered = [...sampleItems, mkUpstream('orphan-scope', 'local-tool')];
    const groups = groupUpstreamsByScope(withUnregistered, 'all', projectMeta, ['sds', 'alpha']);
    expect(groups).toEqual(
      sharedGroupUpstreamsByScope(withUnregistered, 'all', projectMeta, ['sds', 'alpha']),
    );
    expect(groups.map((g) => ({ scope: g.scope, label: g.label, isProject: g.isProject }))).toEqual(
      [
        { scope: 'global', label: '全局', isProject: false },
        { scope: 'sds', label: 'SDS', isProject: true },
        { scope: 'alpha', label: 'Alpha Studio', isProject: true },
        { scope: 'orphan-scope', label: 'orphan-scope', isProject: true },
      ],
    );
    expect(groups[3]?.colorHex).toMatch(/^#/);
  });
});
