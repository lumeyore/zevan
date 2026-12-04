import { describe, expect, it } from 'vitest';
import { REDACTED_MARKER, splitRedactedSegments } from '@/components/code-snippet';
import {
  buildCallListSearchParams,
  GLOBAL_PROJECT_SENTINEL,
  normalizeCallProjectQueryValue,
  type UpstreamSummary,
} from '@/lib/api';
import {
  buildPaginationTokens,
  DEFAULT_PAGE_SIZE,
  formatCallCombinedToolName,
  formatCallTimeCompact,
  PAGE_SIZE_OPTIONS,
  resolveCallDurationClassName,
  resolveCallOriginalToolName,
  resolveCallUpstreamTarget,
  shouldBlockCallListArrowNavigation,
} from '@/pages/calls-page';

function makeUpstream(overrides: Partial<UpstreamSummary>): UpstreamSummary {
  return {
    scope: 'global',
    name: 'github-mcp',
    transport: 'http',
    share: 'global',
    enabled: true,
    status: 'ready',
    exposedTools: 4,
    totalTools: 4,
    runningInstances: 0,
    calls7d: 10,
    failed7d: 0,
    definition: {
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
    },
    ...overrides,
  };
}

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
      status: 'tool_error',
      since: 1700000000,
      page: 2,
      pageSize: DEFAULT_PAGE_SIZE,
    });

    expect(qs.getAll('project')).toEqual(['acme-api', '__global__']);
    expect(qs.getAll('client')).toEqual(['claude-code', 'codex']);
    expect(qs.getAll('upstream')).toEqual(['postgres-dev', 'zevan']);
    expect(qs.get('status')).toBe('tool_error');
    expect(qs.get('since')).toBe('1700000000');
    expect(qs.get('page')).toBe('2');
    expect(qs.get('pageSize')).toBe('10');
    expect(qs.toString()).toContain('project=acme-api&project=__global__');
    expect(qs.toString()).toContain('client=claude-code&client=codex');
    expect(qs.toString()).toContain('upstream=postgres-dev&upstream=zevan');
  });

  it('defaults call log pagination to 10 items per page with accurate page tokens', () => {
    expect(DEFAULT_PAGE_SIZE).toBe(10);
    expect(PAGE_SIZE_OPTIONS[0]).toBe(10);

    const initialQs = buildCallListSearchParams({ page: 1, pageSize: DEFAULT_PAGE_SIZE });
    expect(initialQs.get('page')).toBe('1');
    expect(initialQs.get('pageSize')).toBe('10');

    // 25 条记录按每页 10 条共 3 页，页码依次展示 [1, 2, 3]
    const total = 25;
    const totalPages = Math.max(1, Math.ceil(total / DEFAULT_PAGE_SIZE));
    expect(totalPages).toBe(3);
    expect(buildPaginationTokens(1, totalPages)).toEqual([1, 2, 3]);
    expect((2 - 1) * DEFAULT_PAGE_SIZE + 1).toBe(11);
    expect((3 - 1) * DEFAULT_PAGE_SIZE + 1).toBe(21);

    // 95 条记录按每页 10 条共 10 页，中间页自动折叠两侧省略号
    expect(buildPaginationTokens(5, Math.ceil(95 / DEFAULT_PAGE_SIZE))).toEqual([
      1,
      'ellipsis-left',
      4,
      5,
      6,
      'ellipsis-right',
      10,
    ]);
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
      makeUpstream({ scope: 'acme-api', name: 'postgres-dev', enabled: true }),
      makeUpstream({ scope: 'acme-api', name: 'legacy-mcp', enabled: false }),
    ];

    const builtin = resolveCallUpstreamTarget(
      { project: 'acme-api', upstream: 'zevan' },
      upstreams,
    );
    expect(builtin.canReplay).toBe(false);
    expect(builtin.canOpenUpstream).toBe(false);
    expect(builtin.disabledReason).toContain('内置');

    // 项目会话调用全局服务时自动回退至 global 作用域
    const globalInProject = resolveCallUpstreamTarget(
      { project: 'acme-api', upstream: 'github-mcp' },
      upstreams,
    );
    expect(globalInProject).toEqual({
      canReplay: true,
      canOpenUpstream: true,
      scope: 'global',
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

    // 服务索引尚未加载或加载失败时保守禁用重放与跳转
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
    interface MockElement {
      tagName: string;
      isContentEditable: boolean;
      role?: string;
      attrs: Set<string>;
      parentElement: MockElement | null;
      children: MockElement[];
      hasAttribute: (name: string) => boolean;
      closest: (selector: string) => MockElement | null;
      querySelector: (selector: string) => MockElement | null;
    }

    const matchesToken = (node: MockElement, token: string): boolean => {
      if (token === '[role="dialog"]') return node.role === 'dialog';
      if (token === '[role="alertdialog"]') return node.role === 'alertdialog';
      if (token === '[role="listbox"]') return node.role === 'listbox';
      if (token === '[data-calls-inspector-drawer]') {
        return node.attrs.has('data-calls-inspector-drawer');
      }
      return false;
    };

    const createMockElement = (
      opts: {
        tagName?: string;
        isContentEditable?: boolean;
        role?: string;
        attrs?: string[];
        parent?: MockElement | null;
      } = {},
    ): MockElement => {
      const el: MockElement = {
        tagName: (opts.tagName ?? 'DIV').toUpperCase(),
        isContentEditable: Boolean(opts.isContentEditable),
        role: opts.role,
        attrs: new Set(opts.attrs ?? []),
        parentElement: opts.parent ?? null,
        children: [],
        hasAttribute(name: string): boolean {
          return el.attrs.has(name);
        },
        closest(selector: string): MockElement | null {
          const tokens = selector.split(',').map((s) => s.trim());
          let cur: MockElement | null = el;
          while (cur) {
            if (tokens.some((token) => matchesToken(cur as MockElement, token))) {
              return cur;
            }
            cur = cur.parentElement;
          }
          return null;
        },
        querySelector(selector: string): MockElement | null {
          const tokens = selector.split(',').map((s) => s.trim());
          const visit = (node: MockElement): MockElement | null => {
            for (const child of node.children) {
              if (tokens.some((token) => matchesToken(child, token))) {
                return child;
              }
              const nested = visit(child);
              if (nested) return nested;
            }
            return null;
          };
          return visit(el);
        },
      };
      if (opts.parent) {
        opts.parent.children.push(el);
      }
      return el;
    };

    const body = createMockElement({ tagName: 'BODY' });
    const listRowButton = createMockElement({ tagName: 'BUTTON', parent: body });

    // 窄屏 AppDrawer 外层挂载 role="dialog"，内层子容器挂载 data-calls-inspector-drawer
    const drawerDialog = createMockElement({ role: 'dialog', parent: body });
    const inspectorContainer = createMockElement({
      attrs: ['data-calls-inspector-drawer'],
      parent: drawerDialog,
    });
    const drawerCloseButton = createMockElement({ tagName: 'BUTTON', parent: inspectorContainer });
    const drawerReplayTextarea = createMockElement({
      tagName: 'TEXTAREA',
      parent: inspectorContainer,
    });
    const nestedDialogInDrawer = createMockElement({
      role: 'dialog',
      parent: inspectorContainer,
    });
    const nestedDialogButton = createMockElement({
      tagName: 'BUTTON',
      parent: nestedDialogInDrawer,
    });

    // 普通确认弹窗、命令面板与警告弹窗
    const confirmDialog = createMockElement({ role: 'dialog', parent: body });
    const confirmDialogButton = createMockElement({ tagName: 'BUTTON', parent: confirmDialog });
    const alertDialog = createMockElement({ role: 'alertdialog', parent: body });
    const alertDialogButton = createMockElement({ tagName: 'BUTTON', parent: alertDialog });
    const listbox = createMockElement({ role: 'listbox', parent: body });
    const listboxOption = createMockElement({ tagName: 'DIV', parent: listbox });

    // 焦点位于窄屏抽屉内按钮或抽屉面板本身时放行方向键切日志
    expect(shouldBlockCallListArrowNavigation(drawerCloseButton as unknown as HTMLElement)).toBe(
      false,
    );
    expect(shouldBlockCallListArrowNavigation(drawerDialog as unknown as HTMLElement)).toBe(false);
    expect(shouldBlockCallListArrowNavigation(listRowButton as unknown as HTMLElement)).toBe(false);
    expect(shouldBlockCallListArrowNavigation(null)).toBe(false);

    // 焦点位于普通模态弹窗、嵌套弹窗、抽屉内输入框或下拉列表时拦截方向键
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
