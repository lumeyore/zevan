import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveInstanceDisplay, UpstreamInstancesList } from '@/components/upstream-runtime-panel';
import type { InstanceInfo, UpstreamSummary } from '@/lib/api';
import { groupUpstreamsByScope as sharedGroupUpstreamsByScope } from '@/lib/upstream-groups';
import {
  groupUpstreamsByScope,
  resolveRuntimeStatusLabel,
  resolveToolAnnotationBadges,
  type UpstreamScopeGroupMeta,
} from '@/pages/upstreams-page';
import { installMiniDom } from '@/test-utils/mini-dom';

function mkUpstream(scope: string, name: string): UpstreamSummary {
  return {
    serviceId: `${scope}/${name}`,
    scope,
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

  it('omits readonly badge under exception-only annotation discipline', () => {
    expect(resolveToolAnnotationBadges({ readOnlyHint: true })).toEqual([]);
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

  it('shows only modify badge when both destructiveHint and readOnlyHint are present', () => {
    const badges = resolveToolAnnotationBadges({
      destructiveHint: true,
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(badges.map((item) => item.label)).toEqual(['修改']);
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

describe('upstreams-page runtime status labels', () => {
  it('maps runtime lifecycle states cleanly without typo', () => {
    expect(resolveRuntimeStatusLabel('running', false)).toBe('运行中');
    expect(resolveRuntimeStatusLabel('ready', false)).toBe('已休眠');
    expect(resolveRuntimeStatusLabel('sleeping', false)).toBe('已休眠');
    expect(resolveRuntimeStatusLabel('starting', false)).toBe('启动中…');
    expect(resolveRuntimeStatusLabel('stopping', false)).toBe('停止中…');
    expect(resolveRuntimeStatusLabel('stopped', false)).toBe('已休眠');
    expect(resolveRuntimeStatusLabel('unprobed', false)).toBe('待连接');
    expect(resolveRuntimeStatusLabel('failed', false)).toBe('离线');
    expect(resolveRuntimeStatusLabel('exited', false)).toBe('离线');
    expect(resolveRuntimeStatusLabel('disabled', false)).toBe('已停用');
    expect(resolveRuntimeStatusLabel('running', true)).toBe('已停用');
    expect(resolveRuntimeStatusLabel('standby', false)).toBe('已休眠');
  });

  it('formats instance display without truncating client-name pool keys', () => {
    const base: InstanceInfo = {
      key: 'session:antigravity:cua-driver',
      upstream: 'cua-driver',
      definedIn: 'global',
      share: 'session',
      transport: 'stdio',
      pid: 1234,
      containerName: null,
      runtime: null,
      managed: false,
      startedAt: 1700000000,
      lastUsedAt: 1700000010,
      ownerSession: 'antigravity',
      clientName: 'Antigravity',
      running: true,
    };
    expect(resolveInstanceDisplay(base)).toEqual({
      headline: 'Antigravity',
      sessionTail: '共享实例',
    });
    expect(
      resolveInstanceDisplay({
        ...base,
        ownerSession: '550e8400-e29b-41d4-a716-446655449a3f',
      }),
    ).toEqual({
      headline: 'Antigravity',
      sessionTail: '会话 ···9a3f',
    });
    expect(
      resolveInstanceDisplay({
        ...base,
        share: 'global',
        ownerSession: null,
        clientName: null,
      }),
    ).toEqual({
      headline: '全局共享实例',
      sessionTail: null,
    });
  });
});

describe('UpstreamInstancesList countdown timer lifecycle', () => {
  let teardownDom: (() => void) | null = null;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    teardownDom?.();
    teardownDom = null;
  });

  it('skips 1s interval for always_on/manual policies and pauses countdown when document hides', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1700000100 * 1000));
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const env = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    const inst: InstanceInfo = {
      key: 'global:demo',
      upstream: 'demo',
      definedIn: 'global',
      share: 'global',
      transport: 'stdio',
      pid: 42,
      containerName: null,
      runtime: null,
      managed: false,
      startedAt: 1700000000,
      lastUsedAt: 1700000100,
      ownerSession: null,
      clientName: null,
      running: true,
    };

    const renderList = (sleepPolicy: string) =>
      act(async () => {
        root.render(
          createElement(UpstreamInstancesList, {
            instances: [inst],
            sleepPolicy,
            idleSleepSec: 120,
            active: true,
            stoppingInstanceKeys: {},
            onStopInstance: () => {},
          }),
        );
        await Promise.resolve();
      });

    // always_on and manual policies do not start a 1s countdown timer
    await renderList('always_on');
    await renderList('manual');
    expect(setIntervalSpy).not.toHaveBeenCalled();

    // on_demand starts 1s timer, pauses when hidden, and syncs live countdown immediately when visible
    await renderList('on_demand');
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('约 2m 0s 后休眠');

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('约 1m 55s 后休眠');

    env.doc.dispatchVisibility(true);
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    // Timer stays paused while hidden without extra UI updates
    expect(container.textContent).toContain('约 1m 55s 后休眠');

    // Returning to foreground syncs the real 10s elapsed immediately
    act(() => {
      env.doc.dispatchVisibility(false);
    });
    expect(container.textContent).toContain('约 1m 45s 后休眠');

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });
});
