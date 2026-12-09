import { describe, expect, it } from 'vitest';
import type { OverviewResponse } from '@/lib/api';
import {
  countActiveOfflineRemoteUpstreams,
  countActiveOfflineUpstreams,
  countActiveOverviewPending,
  filterActiveOverviewPending,
} from '@/lib/upstream-alerts';
import { makeUpstreamSummary } from '@/test-utils/fixtures';

describe('upstream-alerts single-track projectScope filtering', () => {
  const upstreams = [
    makeUpstreamSummary({
      name: 'global-svc',
      transport: 'http',
      status: 'failed',
      health: 'offline',
      projectScope: { mode: 'all', projects: [] },
    }),
    makeUpstreamSummary({
      name: 'active-proj-svc',
      transport: 'http',
      status: 'failed',
      health: 'offline',
      projectScope: { mode: 'selected', projects: ['alpha', 'beta'] },
    }),
    makeUpstreamSummary({
      name: 'inactive-proj-svc',
      transport: 'http',
      status: 'failed',
      health: 'offline',
      projectScope: { mode: 'selected', projects: ['gamma'] },
    }),
    makeUpstreamSummary({
      name: 'unbound-svc',
      transport: 'http',
      status: 'failed',
      health: 'offline',
      projectScope: { mode: 'unassigned', projects: [] },
    }),
    makeUpstreamSummary({
      name: 'disabled-svc',
      enabled: false,
      transport: 'http',
      status: 'disabled',
      health: 'disabled',
      projectScope: { mode: 'all', projects: [] },
    }),
  ];

  const pending: OverviewResponse['pending'] = {
    unprobedUpstreams: [
      { scope: 'global', name: 'global-svc' },
      { scope: 'global', name: 'active-proj-svc' },
      { scope: 'global', name: 'inactive-proj-svc' },
      { scope: 'global', name: 'unbound-svc' },
    ],
    failedInstances: [
      {
        scope: 'global',
        name: 'global-svc',
        kind: 'failed',
        ts: 1700000000,
        message: 'err',
        transport: 'http',
      },
      {
        scope: 'global',
        name: 'active-proj-svc',
        kind: 'failed',
        ts: 1700000000,
        message: 'err',
        transport: 'http',
      },
      {
        scope: 'beta',
        name: 'active-proj-svc',
        kind: 'failed',
        ts: 1700000000,
        message: 'err-beta',
        transport: 'http',
      },
      {
        scope: 'global',
        name: 'inactive-proj-svc',
        kind: 'failed',
        ts: 1700000000,
        message: 'err',
        transport: 'http',
      },
      {
        scope: 'global',
        name: 'unbound-svc',
        kind: 'failed',
        ts: 1700000000,
        message: 'err',
        transport: 'http',
      },
    ],
    unregisteredProjects: [],
    unmappedClientInfos: [],
    reloadErrors: ['bad config'],
    compatibilityNotices: [],
  };

  it('filters unprobedUpstreams and failedInstances by projectScope and excludes unassigned/inactive scopes', () => {
    const filtered = filterActiveOverviewPending(pending, ['Alpha'], upstreams);
    expect(filtered.unprobedUpstreams.map((u) => u.name)).toEqual([
      'global-svc',
      'active-proj-svc',
    ]);
    // Excludes inactive-proj-svc, unbound-svc, and project-expanded beta failure when only alpha is active
    expect(filtered.failedInstances.map((f) => `${f.scope}/${f.name}`)).toEqual([
      'global/global-svc',
      'global/active-proj-svc',
    ]);
    expect(countActiveOverviewPending(pending, ['Alpha'], upstreams)).toBe(3);

    // Falls back to entry.scope when upstreams metadata is omitted
    const fallback = filterActiveOverviewPending(pending, ['beta']);
    expect(fallback.failedInstances).toHaveLength(5);
  });

  it('excludes unassigned services from sidebar fault badge and active remote offline counts', () => {
    // global-svc + active-proj-svc + inactive-proj-svc are offline; unbound-svc & disabled-svc excluded
    expect(countActiveOfflineUpstreams(upstreams)).toBe(3);
    // Only global-svc + active-proj-svc intersect activeProjectIds=['alpha']
    expect(countActiveOfflineRemoteUpstreams(upstreams, ['alpha'])).toBe(2);
  });
});
