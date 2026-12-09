import { describe, expect, it } from 'vitest';
import type { ProjectDetail, TransportKind, UpstreamStatus } from '@/lib/api';
import { countOfflineProjectRemotes } from '@/lib/project-helpers';
import {
  aggregateRecheckOfflineResults,
  summarizeScopedOfflineUpstreams,
} from '@/lib/upstream-groups';
import {
  getHealthDotClass,
  getHealthLabel,
  getUpstreamStatusMeta,
  isTrueOfflineRemoteUpstream,
  isTrueOfflineUpstream,
  resolveRuntimeStatusLabel,
  resolveUpstreamHealth,
  summarizeUpstreamHealthCounts,
} from '@/lib/upstream-health';
import { makeUpstreamSummary } from '@/test-utils/fixtures';

describe('upstream-health 5-state model', () => {
  it('resolves five mutually exclusive health states accurately', () => {
    expect(resolveUpstreamHealth({ enabled: false, status: 'running' })).toBe('disabled');
    expect(resolveUpstreamHealth({ enabled: true, status: 'running' })).toBe('running');
    expect(resolveUpstreamHealth({ enabled: true, status: 'ready' })).toBe('ready');
    expect(resolveUpstreamHealth({ enabled: true, status: 'standby' })).toBe('ready');
    expect(resolveUpstreamHealth({ enabled: true, status: 'sleeping' })).toBe('ready');
    expect(resolveUpstreamHealth({ enabled: true, status: 'unprobed' })).toBe('unprobed');
    expect(resolveUpstreamHealth({ enabled: true, status: 'failed' })).toBe('offline');
    expect(resolveUpstreamHealth({ enabled: true, status: 'exited' })).toBe('offline');
  });

  it('prefers explicit backend health field unless disabled', () => {
    expect(resolveUpstreamHealth({ enabled: true, status: 'standby', health: 'running' })).toBe(
      'running',
    );
    expect(resolveUpstreamHealth({ enabled: false, status: 'failed', health: 'offline' })).toBe(
      'disabled',
    );
  });

  it('keeps offline counts strictly aligned with true failures', () => {
    expect(isTrueOfflineUpstream({ enabled: true, status: 'failed' })).toBe(true);
    expect(isTrueOfflineUpstream({ enabled: true, status: 'unprobed' })).toBe(false);
    expect(isTrueOfflineUpstream({ enabled: true, status: 'standby' })).toBe(false);
    expect(
      isTrueOfflineRemoteUpstream({ enabled: true, transport: 'http', status: 'failed' }),
    ).toBe(true);
    expect(isTrueOfflineRemoteUpstream({ enabled: true, transport: 'sse', status: 'exited' })).toBe(
      true,
    );
    expect(
      isTrueOfflineRemoteUpstream({ enabled: true, transport: 'http', status: 'unprobed' }),
    ).toBe(false);
    expect(
      isTrueOfflineRemoteUpstream({ enabled: true, transport: 'http', status: 'standby' }),
    ).toBe(false);
    expect(
      isTrueOfflineRemoteUpstream({ enabled: false, transport: 'http', status: 'failed' }),
    ).toBe(false);
    expect(
      isTrueOfflineRemoteUpstream({
        enabled: true,
        transport: 'http',
        status: 'failed',
        managed: true,
      }),
    ).toBe(false);
    expect(
      isTrueOfflineRemoteUpstream({ enabled: true, transport: 'stdio', status: 'failed' }),
    ).toBe(false);
  });

  it('scopes recheckable remote upstreams accurately and excludes managed/stdio/global leaks', () => {
    const items = [
      { scope: 'global', enabled: true, transport: 'http', managed: false, status: 'failed' },
      { scope: 'alpha', enabled: true, transport: 'stdio', managed: false, status: 'failed' },
      { scope: 'alpha', enabled: true, transport: 'http', managed: true, status: 'failed' },
      { scope: 'beta', enabled: true, transport: 'sse', managed: false, status: 'exited' },
      { scope: 'gamma', enabled: true, transport: 'http', managed: false, status: 'failed' },
    ] as const;

    // When only stdio / managed remotes are offline, still report offlineCount with recheckableRemoteCount = 0
    expect(summarizeScopedOfflineUpstreams(items, 'alpha')).toEqual({
      offlineCount: 2,
      recheckableRemoteCount: 0,
      recheckScopes: [],
    });

    // Project filter rechecks only project scopes with offline unmanaged remotes and never includes global
    expect(summarizeScopedOfflineUpstreams(items, 'project')).toEqual({
      offlineCount: 4,
      recheckableRemoteCount: 2,
      recheckScopes: ['beta', 'gamma'],
    });

    // All filter sends [undefined] for global backend recheck; global sends ['global'] only
    expect(summarizeScopedOfflineUpstreams(items, 'all')).toEqual({
      offlineCount: 5,
      recheckableRemoteCount: 3,
      recheckScopes: [undefined],
    });
    expect(summarizeScopedOfflineUpstreams(items, 'global')).toEqual({
      offlineCount: 1,
      recheckableRemoteCount: 1,
      recheckScopes: ['global'],
    });

    // Single-track projectScope filtering excludes unassigned services from remote rechecks
    const singleTrackItems = [
      {
        scope: 'global',
        projectScope: { mode: 'all' as const, projects: [] },
        enabled: true,
        transport: 'http',
        managed: false,
        status: 'failed',
      },
      {
        scope: 'global',
        projectScope: { mode: 'selected' as const, projects: ['beta', 'gamma'] },
        enabled: true,
        transport: 'sse',
        managed: false,
        status: 'exited',
      },
      {
        scope: 'global',
        projectScope: { mode: 'unassigned' as const, projects: [] },
        enabled: true,
        transport: 'http',
        managed: false,
        status: 'failed',
      },
    ];
    expect(summarizeScopedOfflineUpstreams(singleTrackItems, 'project', ['gamma'])).toEqual({
      offlineCount: 1,
      recheckableRemoteCount: 1,
      recheckScopes: ['gamma'],
    });
    expect(
      summarizeScopedOfflineUpstreams(singleTrackItems, 'project', ['__unassigned__']),
    ).toEqual({
      offlineCount: 1,
      recheckableRemoteCount: 0,
      recheckScopes: [],
    });

    expect(
      aggregateRecheckOfflineResults([
        { checked: 1, recovered: 1, stillFailed: 0 },
        { checked: 2, recovered: 0, stillFailed: 2 },
      ]),
    ).toEqual({ checked: 3, recovered: 1, stillFailed: 2 });

    // countOfflineProjectRemotes forwards managed flag so managed remotes are excluded from recheck count
    const detail = {
      id: 'alpha',
      manifest: {
        upstreams: {
          managedHttp: {
            transport: 'http',
            url: 'http://127.0.0.1:19001/mcp',
            enabled: true,
            managed: { enabled: true, runtime: 'local', command: 'node' },
          },
          plainHttp: {
            transport: 'http',
            url: 'http://127.0.0.1:19002/mcp',
            enabled: true,
          },
        },
      },
    } as unknown as ProjectDetail;
    expect(
      countOfflineProjectRemotes(detail, {
        managedHttp: makeUpstreamSummary({
          scope: 'alpha',
          name: 'managedHttp',
          transport: 'http',
          managed: true,
          status: 'failed',
          health: 'offline',
        }),
        plainHttp: makeUpstreamSummary({
          scope: 'alpha',
          name: 'plainHttp',
          transport: 'http',
          managed: false,
          status: 'failed',
          health: 'offline',
        }),
      }),
    ).toBe(1);
  });

  it('summarizes health counts and dot styles consistently', () => {
    const summary = summarizeUpstreamHealthCounts([
      { enabled: true, status: 'running' },
      { enabled: true, status: 'standby' },
      { enabled: true, status: 'unprobed' },
      { enabled: true, status: 'failed' },
      { enabled: false, status: 'failed' },
    ]);
    expect(summary).toEqual({ running: 1, ready: 1, unprobed: 1, offline: 1, disabled: 1 });
    expect(getHealthDotClass('ready')).toContain('border-emerald-500');
    expect(getHealthDotClass('offline')).toContain('#ea580c');
    expect(getHealthLabel('ready')).toBe('已就绪');
    expect(getHealthLabel('unprobed')).toBe('待连接');
    expect(getHealthLabel('disabled')).toBe('已停用');
    expect(getHealthLabel('offline')).toBe('离线');
  });

  it.each<[UpstreamStatus, TransportKind | undefined, boolean | undefined, string, string, string]>(
    [
      ['running', 'stdio', false, '运行中', 'success', 'bg-emerald-500'],
      ['running', 'http', true, '运行中', 'success', 'bg-emerald-500'],
      ['ready', 'stdio', false, '已休眠', 'secondary', 'border-emerald-500'],
      ['standby', 'stdio', false, '已休眠', 'secondary', 'border-emerald-500'],
      ['sleeping', 'stdio', false, '已休眠', 'secondary', 'border-emerald-500'],
      ['stopped', 'stdio', false, '已休眠', 'secondary', 'border-emerald-500'],
      ['ready', 'http', true, '已休眠', 'secondary', 'border-emerald-500'],
      ['standby', 'http', true, '已休眠', 'secondary', 'border-emerald-500'],
      ['sleeping', 'http', true, '已休眠', 'secondary', 'border-emerald-500'],
      ['stopped', 'sse', true, '已休眠', 'secondary', 'border-emerald-500'],
      ['ready', 'http', false, '已就绪', 'success', 'border-emerald-500'],
      ['ready', 'sse', undefined, '已就绪', 'success', 'border-emerald-500'],
      ['standby', 'http', false, '已就绪', 'success', 'border-emerald-500'],
      ['starting', 'stdio', false, '启动中…', 'warning', 'bg-amber-500'],
      ['stopping', 'http', true, '停止中…', 'secondary', 'border-emerald-500'],
      ['unprobed', 'http', false, '待连接', 'secondary', 'bg-zinc-400'],
      ['failed', 'http', false, '离线', 'danger', '#ea580c'],
      ['exited', 'stdio', false, '离线', 'danger', '#ea580c'],
      ['disabled', 'stdio', false, '已停用', 'secondary', 'bg-zinc-300'],
    ],
  )(
    'maps %s (transport=%s, managed=%s) -> %s',
    (status, transport, managed, expectedLabel, expectedVariant, expectedDotToken) => {
      const meta = getUpstreamStatusMeta(status, transport, managed);
      expect(meta.label).toBe(expectedLabel);
      expect(meta.variant).toBe(expectedVariant);
      expect(meta.dotClass).toContain(expectedDotToken);
      expect(meta.label).not.toBe(`${'待'}${'机'}`);
      expect(meta.label).not.toBe(`${'已'}${'停止'}`);
      expect(meta.label).not.toBe(`${'休眠'}${'中'}`);
      expect(meta.label).not.toBe(`${'唤醒'}${'中'}`);
    },
  );

  it('keeps runtime status labels aligned for local and managed processes', () => {
    expect(resolveRuntimeStatusLabel('ready', false)).toBe('已休眠');
    expect(resolveRuntimeStatusLabel('standby', false)).toBe('已休眠');
    expect(resolveRuntimeStatusLabel('sleeping', false)).toBe('已休眠');
    expect(resolveRuntimeStatusLabel('stopped', false)).toBe('已休眠');
    expect(resolveRuntimeStatusLabel('starting', false)).toBe('启动中…');
    expect(resolveRuntimeStatusLabel('stopping', false)).toBe('停止中…');
    expect(resolveRuntimeStatusLabel('running', true)).toBe('已停用');
  });
});
