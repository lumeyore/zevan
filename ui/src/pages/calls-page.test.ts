import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REDACTED_MARKER, splitRedactedSegments } from '@/components/code-snippet';
import * as api from '@/lib/api';
import {
  buildCallListSearchParams,
  type CallDetailRecord,
  type CallRecord,
  GLOBAL_PROJECT_SENTINEL,
  normalizeCallProjectQueryValue,
  type UpstreamDetail,
  type UpstreamSummary,
} from '@/lib/api';
import {
  buildPaginationTokens,
  DEFAULT_PAGE_SIZE,
  formatCallCombinedToolName,
  formatCallTimeCompact,
  isWriteReplayTool,
  PAGE_SIZE_OPTIONS,
  resolveCallDurationClassName,
  resolveCallOriginalToolName,
  resolveCallUpstreamTarget,
  resolveDrilldownErrorStatus,
  shouldBlockCallListArrowNavigation,
} from '@/lib/call-helpers';
import { clearPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import { CallsPage } from '@/pages/calls-page';
import { makeLifecycle, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: ({ open, title }: { open: boolean; title: ReactNode }) =>
    open ? createElement('div', { 'data-testid': 'mock-confirm-dialog' }, title) : null,
}));

const makeUpstream = (overrides: Partial<UpstreamSummary>) =>
  makeUpstreamSummary({
    scope: 'global',
    name: 'github-mcp',
    transport: 'http',
    status: 'ready',
    health: 'ready',
    exposedTools: 4,
    totalTools: 4,
    calls7d: 10,
    ...overrides,
  });

describe('calls-page query builders, redaction segments and replay resolution', () => {
  it('normalizes global project sentinel and serializes repeated multi-value query params', () => {
    expect(normalizeCallProjectQueryValue('全局')).toBe(GLOBAL_PROJECT_SENTINEL);
    expect(normalizeCallProjectQueryValue('Global')).toBe(GLOBAL_PROJECT_SENTINEL);
    expect(normalizeCallProjectQueryValue('__global__')).toBe(GLOBAL_PROJECT_SENTINEL);
    expect(normalizeCallProjectQueryValue('acme-api')).toBe('acme-api');

    const qs = buildCallListSearchParams({
      project: ['acme-api', '全局', 'acme-api'],
      client: ['claude-code', 'codex'],
      upstream: ['postgres-dev', 'zevan'],
      keyword: 'timeout',
      status: 'tool_error',
      since: 1700000000,
      page: 2,
      pageSize: DEFAULT_PAGE_SIZE,
    });

    expect(qs.getAll('project')).toEqual(['acme-api', '__global__']);
    expect(qs.getAll('client')).toEqual(['claude-code', 'codex']);
    expect(qs.getAll('upstream')).toEqual(['postgres-dev', 'zevan']);
    expect(qs.get('keyword')).toBe('timeout');
    expect(qs.get('status')).toBe('tool_error');
    expect(qs.get('since')).toBe('1700000000');
    expect(qs.get('page')).toBe('2');
    expect(qs.get('pageSize')).toBe('20');
    expect(qs.toString()).toContain('project=acme-api&project=__global__');
    expect(qs.toString()).toContain('client=claude-code&client=codex');
    expect(qs.toString()).toContain('upstream=postgres-dev&upstream=zevan');
  });

  it('defaults call log pagination to 20 items per page with [10, 20, 50] options', () => {
    expect(DEFAULT_PAGE_SIZE).toBe(20);
    expect([...PAGE_SIZE_OPTIONS]).toEqual([10, 20, 50]);

    const initialQs = buildCallListSearchParams({ page: 1, pageSize: DEFAULT_PAGE_SIZE });
    expect(initialQs.get('page')).toBe('1');
    expect(initialQs.get('pageSize')).toBe('20');

    // 45 records at 20 per page yields 3 pages rendered as [1, 2, 3]
    const total = 45;
    const totalPages = Math.max(1, Math.ceil(total / DEFAULT_PAGE_SIZE));
    expect(totalPages).toBe(3);
    expect(buildPaginationTokens(1, totalPages)).toEqual([1, 2, 3]);
    expect((2 - 1) * DEFAULT_PAGE_SIZE + 1).toBe(21);
    expect((3 - 1) * DEFAULT_PAGE_SIZE + 1).toBe(41);

    // 190 records at 20 per page yields 10 pages with ellipses on both sides for middle pages
    expect(buildPaginationTokens(5, Math.ceil(190 / DEFAULT_PAGE_SIZE))).toEqual([
      1,
      'ellipsis-left',
      4,
      5,
      6,
      'ellipsis-right',
      10,
    ]);
  });

  it('identifies write replay tools from annotations and mutating tool names', () => {
    expect(isWriteReplayTool('list_items', { destructiveHint: true })).toBe(true);
    expect(isWriteReplayTool('delete_issue', { readOnlyHint: true })).toBe(false);
    expect(isWriteReplayTool('create_issue')).toBe(true);
    expect(isWriteReplayTool('get_issue')).toBe(false);
  });

  it('resolves drilldown error status from latest failure item or backend statusCounts', () => {
    expect(
      resolveDrilldownErrorStatus([{ status: 'ok' }, { status: 'failed' }], {
        all: 10,
        ok: 8,
        toolError: 1,
        failed: 1,
        blocked: 0,
        cancelled: 0,
      }),
    ).toBe('failed');
    // Auto-select tool error status using backend cross-page counts when page 1 is all ok
    expect(
      resolveDrilldownErrorStatus([{ status: 'ok' }], {
        all: 76,
        ok: 72,
        toolError: 4,
        failed: 0,
        blocked: 0,
        cancelled: 0,
      }),
    ).toBe('tool_error');
    expect(
      resolveDrilldownErrorStatus([{ status: 'ok' }], {
        all: 5,
        ok: 4,
        toolError: 0,
        failed: 0,
        blocked: 1,
        cancelled: 0,
      }),
    ).toBe('blocked');
    expect(
      resolveDrilldownErrorStatus([{ status: 'ok' }], {
        all: 5,
        ok: 5,
        toolError: 0,
        failed: 0,
        blocked: 0,
        cancelled: 0,
      }),
    ).toBeNull();
  });

  it('splits [REDACTED] tokens cleanly while preserving exact raw text upon join', () => {
    expect(splitRedactedSegments('')).toEqual([]);
    expect(splitRedactedSegments('{"sql":"SELECT 1"}')).toEqual([
      { text: '{"sql":"SELECT 1"}', redacted: false },
    ]);

    const raw = `{"dsn":"postgresql://app:${REDACTED_MARKER}@127.0.0.1/acme","token":"${REDACTED_MARKER}${REDACTED_MARKER}"}`;
    const segments = splitRedactedSegments(raw);
    expect(segments.filter((s) => s.redacted)).toHaveLength(3);
    expect(segments.map((s) => s.text).join('')).toBe(raw);
  });

  it('passes through original tool names including namespaced prefixes and avoids double prefixing in display', () => {
    expect(resolveCallOriginalToolName('postgres-dev', 'query_rows')).toBe('query_rows');
    expect(resolveCallOriginalToolName('github', 'github__create_issue')).toBe(
      'github__create_issue',
    );
    expect(resolveCallOriginalToolName('postgres-dev', 'postgres-dev__drop_table')).toBe(
      'postgres-dev__drop_table',
    );
    expect(resolveCallOriginalToolName('zevan', 'zevan__use_project')).toBe('zevan__use_project');

    expect(formatCallCombinedToolName('postgres-dev', 'query_rows')).toBe(
      'postgres-dev__query_rows',
    );
    expect(formatCallCombinedToolName('postgres-dev', 'postgres-dev__drop_table')).toBe(
      'postgres-dev__drop_table',
    );
    expect(formatCallCombinedToolName('zevan', 'zevan__use_project')).toBe('zevan__use_project');
  });

  it('guards replay and upstream jump for builtin, deleted, disabled and global-fallback services', () => {
    const upstreams = [
      makeUpstream({ scope: 'global', name: 'github-mcp', enabled: true }),
      makeUpstream({
        scope: 'global',
        name: 'postgres-dev',
        enabled: true,
        projectScope: { mode: 'selected', projects: ['acme-api'] },
      }),
      makeUpstream({
        scope: 'global',
        name: 'legacy-mcp',
        enabled: false,
        projectScope: { mode: 'selected', projects: ['acme-api'] },
      }),
    ];

    const builtin = resolveCallUpstreamTarget(
      { project: 'acme-api', upstream: 'zevan' },
      upstreams,
    );
    expect(builtin.canReplay).toBe(false);
    expect(builtin.canOpenUpstream).toBe(false);
    expect(builtin.disabledReason).toContain('内置');

    // Project session calling a global service falls back to the global scope automatically
    const globalInProject = resolveCallUpstreamTarget(
      { project: 'acme-api', upstream: 'github-mcp' },
      upstreams,
    );
    expect(globalInProject).toEqual({
      canReplay: true,
      canOpenUpstream: true,
      scope: 'global',
    });
    expect(
      resolveCallUpstreamTarget({ project: 'acme-api', upstream: 'postgres-dev' }, upstreams),
    ).toEqual({
      canReplay: true,
      canOpenUpstream: true,
      scope: 'acme-api',
    });

    const disabledTarget = resolveCallUpstreamTarget(
      { project: 'acme-api', upstream: 'legacy-mcp' },
      upstreams,
    );
    expect(disabledTarget.canReplay).toBe(false);
    expect(disabledTarget.canOpenUpstream).toBe(true);
    expect(disabledTarget.disabledReason).toContain('已停用');

    const deletedTarget = resolveCallUpstreamTarget(
      { project: 'acme-api', upstream: 'removed-mcp' },
      upstreams,
    );
    expect(deletedTarget.canReplay).toBe(false);
    expect(deletedTarget.canOpenUpstream).toBe(false);
    expect(deletedTarget.disabledReason).toContain('已删除');

    // Conservatively disable replay and navigation when service index is unloaded or failed
    const loadingTarget = resolveCallUpstreamTarget(
      { project: 'acme-api', upstream: 'github-mcp' },
      [],
      false,
    );
    expect(loadingTarget.canReplay).toBe(false);
    expect(loadingTarget.canOpenUpstream).toBe(false);
    expect(loadingTarget.disabledReason).toContain('加载');

    const failedIndexTarget = resolveCallUpstreamTarget(
      { project: 'acme-api', upstream: 'github-mcp' },
      [],
      false,
      'network error',
    );
    expect(failedIndexTarget.canReplay).toBe(false);
    expect(failedIndexTarget.canOpenUpstream).toBe(false);
    expect(failedIndexTarget.disabledReason).toContain('重试');
  });

  it('formats compact HH:mm:ss timestamps cleanly for split inspector mode', () => {
    expect(formatCallTimeCompact(null)).toBe('—');
    expect(formatCallTimeCompact(0)).toBe('—');
    expect(formatCallTimeCompact(1_700_000_000)).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });

  it('uses bright OK emerald color with normal font weight for ok call durations', () => {
    const okClass = resolveCallDurationClassName('ok');
    expect(okClass).toBe('font-normal text-emerald-500 dark:text-emerald-400');
    expect(okClass).not.toContain('font-medium');
    expect(okClass).not.toContain('font-semibold');
    expect(okClass).not.toContain('text-status-ink');
    expect(okClass).not.toContain('text-emerald-700');

    for (const nonOk of ['tool_error', 'failed', 'blocked', 'cancelled']) {
      expect(resolveCallDurationClassName(nonOk)).toBe('font-normal text-ink-2');
    }
  });

  it('allows arrow navigation inside narrow-screen inspector drawer while blocking other dialogs', () => {
    interface MockEl {
      tagName: string;
      isContentEditable: boolean;
      role?: string;
      attrs: Set<string>;
      parentElement: MockEl | null;
      children: MockEl[];
      hasAttribute: (name: string) => boolean;
      closest: (selector: string) => MockEl | null;
      querySelector: (selector: string) => MockEl | null;
    }

    const matchTok = (n: MockEl, tok: string) =>
      tok === '[role="dialog"]'
        ? n.role === 'dialog'
        : tok === '[role="alertdialog"]'
          ? n.role === 'alertdialog'
          : tok === '[role="listbox"]'
            ? n.role === 'listbox'
            : tok === '[data-calls-inspector-drawer]' && n.attrs.has('data-calls-inspector-drawer');

    const mkEl = (
      opts: { tagName?: string; role?: string; attrs?: string[]; parent?: MockEl | null } = {},
    ): MockEl => {
      const el: MockEl = {
        tagName: (opts.tagName ?? 'DIV').toUpperCase(),
        isContentEditable: false,
        role: opts.role,
        attrs: new Set(opts.attrs ?? []),
        parentElement: opts.parent ?? null,
        children: [],
        hasAttribute: (name) => el.attrs.has(name),
        closest(selector) {
          const toks = selector.split(',').map((s) => s.trim());
          for (let cur: MockEl | null = el; cur; cur = cur.parentElement) {
            if (toks.some((t) => matchTok(cur, t))) return cur;
          }
          return null;
        },
        querySelector(selector) {
          const toks = selector.split(',').map((s) => s.trim());
          const visit = (n: MockEl): MockEl | null => {
            for (const c of n.children) {
              if (toks.some((t) => matchTok(c, t))) return c;
              const hit = visit(c);
              if (hit) return hit;
            }
            return null;
          };
          return visit(el);
        },
      };
      opts.parent?.children.push(el);
      return el;
    };

    const body = mkEl({ tagName: 'BODY' });
    const listRowButton = mkEl({ tagName: 'BUTTON', parent: body });

    // Narrow AppDrawer mounts role="dialog" on outer wrapper and data-calls-inspector-drawer on inner container
    const drawerDialog = mkEl({ role: 'dialog', parent: body });
    const inspectorContainer = mkEl({
      attrs: ['data-calls-inspector-drawer'],
      parent: drawerDialog,
    });
    const drawerCloseButton = mkEl({ tagName: 'BUTTON', parent: inspectorContainer });
    const drawerReplayTextarea = mkEl({ tagName: 'TEXTAREA', parent: inspectorContainer });
    const nestedDialogInDrawer = mkEl({ role: 'dialog', parent: inspectorContainer });
    const nestedDialogButton = mkEl({ tagName: 'BUTTON', parent: nestedDialogInDrawer });

    // Standard confirmation dialogs, command palette, and alert dialogs
    const confirmDialog = mkEl({ role: 'dialog', parent: body });
    const confirmDialogButton = mkEl({ tagName: 'BUTTON', parent: confirmDialog });
    const alertDialog = mkEl({ role: 'alertdialog', parent: body });
    const alertDialogButton = mkEl({ tagName: 'BUTTON', parent: alertDialog });
    const listbox = mkEl({ role: 'listbox', parent: body });
    const listboxOption = mkEl({ tagName: 'DIV', parent: listbox });

    // Allow arrow-key log switching when focus is on a button inside the narrow drawer or on the drawer itself
    expect(shouldBlockCallListArrowNavigation(drawerCloseButton as unknown as HTMLElement)).toBe(
      false,
    );
    expect(shouldBlockCallListArrowNavigation(drawerDialog as unknown as HTMLElement)).toBe(false);
    expect(shouldBlockCallListArrowNavigation(listRowButton as unknown as HTMLElement)).toBe(false);
    expect(shouldBlockCallListArrowNavigation(null)).toBe(false);

    // Block arrow keys when focus is inside modals, nested dialogs, drawer inputs, or dropdowns
    expect(shouldBlockCallListArrowNavigation(confirmDialogButton as unknown as HTMLElement)).toBe(
      true,
    );
    expect(shouldBlockCallListArrowNavigation(alertDialogButton as unknown as HTMLElement)).toBe(
      true,
    );
    expect(shouldBlockCallListArrowNavigation(nestedDialogButton as unknown as HTMLElement)).toBe(
      true,
    );
    expect(shouldBlockCallListArrowNavigation(drawerReplayTextarea as unknown as HTMLElement)).toBe(
      true,
    );
    expect(shouldBlockCallListArrowNavigation(listboxOption as unknown as HTMLElement)).toBe(true);
  });
});

describe('CallsPage handleEnterReplay annotations sequence guard', () => {
  let teardownDom: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    vi.restoreAllMocks();
    teardownDom?.();
    teardownDom = null;
  });

  it('discards stale fetchUpstreamDetail annotations when switching records before response arrives', async () => {
    const mkCall = (id: number, upstream: string): CallRecord => ({
      id,
      ts: 1700000000 + id * 100,
      sessionId: `sess-${id}`,
      agent: 'claude-code',
      clientKind: 'claude-code',
      project: '',
      upstream,
      tool: 'delete_item',
      durationMs: 12,
      status: 'ok',
      error: null,
    });
    const [recA, recB] = [mkCall(1, 'svc-a'), mkCall(2, 'svc-b')];
    const detailOf = (r: CallRecord): CallDetailRecord => ({
      ...r,
      requestJson: '{}',
      responseJson: '{}',
      requestBytes: 2,
      responseBytes: 2,
      requestTruncated: false,
      responseTruncated: false,
    });
    let resolveDetailA!: (d: UpstreamDetail) => void;
    const pendingDetailA = new Promise<UpstreamDetail>((res) => {
      resolveDetailA = res;
    });

    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });
    vi.spyOn(api, 'listCalls').mockResolvedValue({
      items: [recA, recB],
      total: 2,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      statusCounts: { all: 2, ok: 2, toolError: 0, failed: 0, blocked: 0, cancelled: 0 },
    });
    vi.spyOn(api, 'getCallDetail').mockImplementation(async (id) =>
      detailOf(id === 1 ? recA : recB),
    );
    const upstreamDetailSpy = vi
      .spyOn(api, 'fetchUpstreamDetail')
      .mockReturnValueOnce(pendingDetailA)
      .mockReturnValueOnce(new Promise(() => {}));
    const callToolSpy = vi.spyOn(api, 'callUpstreamTool');

    const env = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    await act(async () => {
      root.render(
        createElement(
          ThemeProvider,
          null,
          createElement(CallsPage, {
            refreshTrigger: 0,
            projects: [],
            sharedUpstreams: [
              makeUpstream({ name: 'svc-a', serviceId: 'global/svc-a' }),
              makeUpstream({ name: 'svc-b', serviceId: 'global/svc-b' }),
            ],
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Toolbar omits redundant total count next to auto-refresh (pagination retains it)
    expect(container.textContent).toContain('自动刷新清空日志');
    expect(
      container.findFirst((el) => el.getAttribute('data-calls-layout') === 'full-bleed'),
    ).not.toBeNull();
    const scrollport = container.findFirst(
      (el) => el.getAttribute('data-calls-scrollport') === 'true',
    );
    expect(scrollport?.className).toContain('zv-canvas-surface');
    expect(container.findFirst((el) => el.tagName === 'SECTION')?.className).toContain('zv-panel');
    const rows = () => container.findAll((el) => el.tagName === 'TR');
    expect(container.findFirst((el) => el.tagName === 'TH')?.className).toContain('w-[9.5rem]');
    const firstTimeCell = rows()[1]?.findFirst((el) => el.tagName === 'TD');
    expect(firstTimeCell?.className).toContain('overflow-hidden');
    expect(firstTimeCell?.className).toContain('truncate');

    // Select record A and enter replay mode (triggering slow detail fetch for svc-a)
    await act(async () => {
      rows()[1]?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.findFirst((el) => el.tagName === 'TH')?.className).toContain('w-[5rem]');
    const clickReplayEnter = () =>
      container
        .findFirst((el) => el.tagName === 'BUTTON' && el.textContent.includes('重新调用'))
        ?.click();
    act(() => {
      clickReplayEnter();
    });
    expect(upstreamDetailSpy).toHaveBeenCalledTimes(1);

    // Switch to record B and enter replay mode
    await act(async () => {
      rows()[2]?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      clickReplayEnter();
    });
    expect(upstreamDetailSpy).toHaveBeenCalledTimes(2);

    // Record A's slow detail arriving with readOnlyHint: true must be dropped by sequence guard without tainting record B
    await act(async () => {
      resolveDetailA({
        serviceId: 'global/svc-a',
        scope: 'global',
        name: 'svc-a',
        icon: null,
        revision: 'r1',
        status: 'ready',
        health: 'ready',
        lifecycle: makeLifecycle(),
        estimatedTokens: 0,
        originalEstimatedTokens: 0,
        failure: null,
        projectScope: { mode: 'all', projects: [] },
        definition: { transport: 'http', url: 'https://mcp.example.com/mcp' },
        redactedDefinition: { transport: 'http', url: 'https://mcp.example.com/mcp' },
        catalogFetchedAt: null,
        instructions: null,
        instances: [],
        tools: [
          {
            originalName: 'delete_item',
            exposedName: 'svc-a__delete_item',
            effectiveName: 'svc-a__delete_item',
            aliasSuffix: null,
            description: 'safe',
            effectiveDescription: 'safe',
            overrideSource: 'upstream',
            aliasSource: 'upstream',
            descriptionSource: 'upstream',
            allowed: true,
            projectDisabled: false,
            calls7d: 0,
            failed7d: 0,
            inputSchema: null,
            estimatedTokens: 0,
            originalEstimatedTokens: 0,
            annotations: { readOnlyHint: true },
          },
        ],
        whereUsed: {
          scope: 'global',
          configuredProjects: [],
          visibleAgents: [],
          actualCalls7d: [],
        },
        recentErrors: [],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Clicking replay on record B must prompt write confirmation instead of executing directly since it is not read-only
    act(() => {
      container
        .findFirst((el) => el.tagName === 'BUTTON' && el.textContent.includes('发起调用'))
        ?.click();
    });
    expect(callToolSpy).not.toHaveBeenCalled();
    expect(
      container.findFirst((el) => el.getAttribute('data-testid') === 'mock-confirm-dialog'),
    ).not.toBeNull();

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });
});
