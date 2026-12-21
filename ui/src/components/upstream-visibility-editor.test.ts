import fs from 'node:fs';
import path from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveUpstreamVisibilityMeta,
  resolveVisibilityIconSummary,
  UpstreamVisibilityBadge,
} from '@/components/upstream-status-badge';
import {
  areAgentVisibilityStatesEqual,
  buildAgentVisibilityRules,
  buildVisibilityClientOptions,
  deriveAgentVisibilityState,
  UpstreamVisibilityPopover,
  validateAgentVisibilityState,
} from '@/components/upstream-visibility-editor';
import type { TokensResponse } from '@/lib/api';
import * as api from '@/lib/api';
import { parseSingleUpstreamJson, serializeUpstreamToJson } from '@/lib/upstream-json';
import { zhCNUpstreams } from '@/locales/zh-CN/upstreams';
import { installMiniDom } from '@/test-utils/mini-dom';

function mkToken(
  overrides: Partial<TokensResponse['entryTokens'][number]>,
): TokensResponse['entryTokens'][number] {
  return {
    id: 'tok_demo',
    name: 'Claude Code',
    token: 'zv_ent_test_placeholder',
    suffix: 'lder',
    agent: null,
    clientKind: 'claude-code',
    color: 'indigo',
    ...overrides,
  };
}

describe('upstream-visibility', () => {
  it('derives, builds and validates two-state visibility rules', () => {
    expect(deriveAgentVisibilityState()).toEqual({ mode: 'all', items: [] });
    expect(deriveAgentVisibilityState([' Claude Code ', 'claude-code', 'Kiro CLI'])).toEqual({
      mode: 'only',
      items: ['claude-code', 'kiro-cli'],
    });

    expect(buildAgentVisibilityRules({ mode: 'all', items: ['claude-code'] })).toEqual({
      only: [],
    });
    expect(buildAgentVisibilityRules({ mode: 'only', items: ['Cursor CLI', 'cursor'] })).toEqual({
      only: ['cursor'],
    });

    expect(validateAgentVisibilityState({ mode: 'all', items: [] })).toBeNull();
    expect(validateAgentVisibilityState({ mode: 'only', items: [] })).toContain('至少选择 1 个');
    expect(validateAgentVisibilityState({ mode: 'only', items: ['cursor'] })).toBeNull();

    expect(
      areAgentVisibilityStatesEqual(
        { mode: 'only', items: ['cursor', 'claude-code'] },
        { mode: 'only', items: ['Claude Code', 'cursor'] },
      ),
    ).toBe(true);
  });

  it('lists only registered tokens plus orphan selected fallback without unused presets', () => {
    const tokens = [
      mkToken({ id: 'default', name: 'default', clientKind: null }),
      mkToken({ id: 'tok_cc_1', name: 'Claude Code', clientKind: 'claude-code' }),
      mkToken({ id: 'tok_cc_2', name: 'Work Claude', clientKind: 'claude-code' }),
      mkToken({ id: 'tok_custom', name: 'MyCustomIDE', clientKind: null, agent: null }),
    ];

    const opts = buildVisibilityClientOptions(tokens, ['claude-code', 'windsurf']);
    expect(opts).toEqual([
      {
        id: 'claude-code',
        label: 'Claude Code',
        clientKind: 'claude-code',
        isRegistered: true,
      },
      {
        id: 'mycustomide',
        label: 'MyCustomIDE',
        clientKind: 'mycustomide',
        isRegistered: true,
      },
      {
        id: 'windsurf',
        label: 'Windsurf',
        clientKind: 'windsurf',
        isRegistered: false,
      },
    ]);

    expect(
      buildVisibilityClientOptions(
        [mkToken({ id: 'default', name: 'default', clientKind: null })],
        [],
      ),
    ).toEqual([]);
  });

  it('resolves badge metadata and json roundtrip without exclude', () => {
    expect(resolveUpstreamVisibilityMeta()).toMatchObject({
      kind: 'all',
      label: '全部客户端',
      tooltip: '对所有已接入客户端可见',
      clients: [],
    });
    expect(resolveUpstreamVisibilityMeta({ only: ['claude-code', 'cursor'] })).toMatchObject({
      kind: 'only',
      label: '仅 2 端可见',
      compactLabel: '仅 2 端可见',
      tooltip: '指定客户端：Claude Code、Cursor',
      clients: ['claude-code', 'cursor'],
    });

    const parsed = parseSingleUpstreamJson(
      JSON.stringify({
        mcpServers: {
          demo: {
            type: 'http',
            url: 'http://127.0.0.1:19888/mcp',
            agents: { only: ['Claude Code', 'cursor'], exclude: ['codex'] },
          },
        },
      }),
    );
    expect(parsed.kind).toBe('single');
    if (parsed.kind === 'single') {
      expect(parsed.item.fieldError).toBeNull();
      expect(parsed.item.draft.agentsOnly).toEqual(['claude-code', 'cursor']);
    }

    const jsonText = serializeUpstreamToJson('demo', {
      transport: 'http',
      url: 'http://127.0.0.1:19888/mcp',
      agents: { only: ['Claude Code', 'cursor'] },
    });
    const parsedOut = JSON.parse(jsonText) as {
      mcpServers: { demo: { agents?: { only?: string[]; exclude?: string[] } } };
    };
    expect(parsedOut.mcpServers.demo.agents).toEqual({ only: ['claude-code', 'cursor'] });
  });

  it('summarizes visibility client icons with +N overflow and renders detail radio choices & compact list strip', () => {
    const allSummary = resolveVisibilityIconSummary(undefined, 4);
    expect(allSummary).toMatchObject({
      kind: 'all',
      visible: [],
      overflow: 0,
      total: 0,
    });

    const sixClients = ['claude-code', 'cursor', 'antigravity', 'codex', 'windsurf', 'my-ide'];
    const headerSummary = resolveVisibilityIconSummary({ only: sixClients }, 4);
    expect(headerSummary.kind).toBe('only');
    expect(headerSummary.visible.map((item) => item.id)).toEqual([
      'claude-code',
      'cursor',
      'antigravity',
      'codex',
    ]);
    expect(headerSummary.overflow).toBe(2);
    expect(headerSummary.tooltip).toBe(
      '指定客户端：Claude Code、Cursor、Antigravity、Codex、Windsurf、my-ide',
    );
    expect(headerSummary.items[5]?.iconId).toBeNull();

    const listSummary = resolveVisibilityIconSummary({ only: sixClients }, 3);
    expect(listSummary.visible).toHaveLength(3);
    expect(listSummary.overflow).toBe(3);

    const allTriggerHtml = renderToStaticMarkup(
      createElement(UpstreamVisibilityPopover, {
        upstreamKey: 'global/demo',
        agents: undefined,
        isDark: false,
        onSave: async () => {},
      }),
    );
    expect(allTriggerHtml).toContain('全部客户端');
    expect(allTriggerHtml).toContain('data-mcp-detail-visibility-trigger="true"');
    expect(allTriggerHtml).toContain('data-visibility-mode="all"');
    expect(allTriggerHtml).not.toContain('role="radiogroup"');

    const onlyTriggerHtml = renderToStaticMarkup(
      createElement(UpstreamVisibilityPopover, {
        upstreamKey: 'global/demo',
        agents: { only: sixClients },
        isDark: false,
        onSave: async () => {},
      }),
    );
    expect(onlyTriggerHtml).toContain('data-mcp-detail-visibility-trigger="true"');
    expect(onlyTriggerHtml).toContain('data-visibility-mode="only"');
    expect(onlyTriggerHtml).not.toContain('role="radiogroup"');
    expect(onlyTriggerHtml).toContain('rounded-lg');
    expect(onlyTriggerHtml).toContain(headerSummary.tooltip);
    expect(onlyTriggerHtml).not.toContain('仅 6 端可见');
    expect(onlyTriggerHtml).not.toContain('>Claude Code<');

    const compactAllHtml = renderToStaticMarkup(
      createElement(UpstreamVisibilityBadge, { agents: undefined, compact: true }),
    );
    expect(compactAllHtml).toBe('');

    const compactOnlyHtml = renderToStaticMarkup(
      createElement(UpstreamVisibilityBadge, {
        agents: { only: ['claude-code', 'cursor', 'antigravity', 'codex', 'my-ide'] },
        compact: true,
      }),
    );
    expect(compactOnlyHtml).toContain('data-visibility-icons="compact"');
    expect(compactOnlyHtml).toContain('+2');
    expect(compactOnlyHtml).not.toContain('仅 5 端可见');

    const customOnlyHtml = renderToStaticMarkup(
      createElement(UpstreamVisibilityBadge, {
        agents: { only: ['my-custom-ide'] },
        compact: true,
      }),
    );
    expect(customOnlyHtml).toContain('data-client-monogram="true"');
  });

  it('uses updated 客户端 copy without legacy 访问令牌 term in visibility editor', () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/upstream-visibility-editor.tsx'),
      'utf8',
    );
    expect(src).toContain("t('upstreams.visibility.noTokensHint')");
    expect(zhCNUpstreams['upstreams.visibility.noTokensHint']).toContain('「客户端」');
    expect(zhCNUpstreams['upstreams.visibility.noTokensHint']).not.toContain('访问令牌');
  });
});

describe('UpstreamVisibilityPopover SSE refresh stability', () => {
  let teardownDom: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardownDom?.();
    teardownDom = null;
  });

  it('keeps popover open and preserves draft across SSE rerenders with new agents array refs, closing only on upstream switch', async () => {
    const fetchTokensSpy = vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [
        mkToken({ id: 'tok_cc', name: 'Claude Code', clientKind: 'claude-code' }),
        mkToken({ id: 'tok_cur', name: 'Cursor', clientKind: 'cursor' }),
      ],
    });
    const env = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    const renderPopover = (upstreamKey: string, only: string[]) =>
      act(async () => {
        root.render(
          createElement(UpstreamVisibilityPopover, {
            upstreamKey,
            agents: { only: [...only] },
            isDark: false,
            onSave: async () => {},
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

    await renderPopover('global/demo', ['claude-code']);
    const trigger = container.findFirst((el) => el.getAttribute('aria-haspopup') === 'dialog');
    await act(async () => {
      trigger?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const getDialog = () =>
      env.doc.body.findFirst((el) => el.getAttribute('aria-label') === '快速配置可见客户端');
    expect(getDialog()).not.toBeNull();
    expect(getDialog()?.className).toContain('w-[228px]');
    expect(getDialog()?.findFirst((el) => el.getAttribute('role') === 'radiogroup')).toBeNull();
    expect(fetchTokensSpy).toHaveBeenCalledTimes(1);

    // Already in 'only' mode -> starts expanded with 5-col pure icon grid and selected/unselected visual states
    const grid = getDialog()?.findFirst(
      (el) => el.getAttribute('data-mcp-clients-grid') === 'true',
    );
    expect(grid?.className).toContain('grid-cols-5');
    const claudeBtn = getDialog()?.findFirst(
      (el) => el.getAttribute('data-client-id') === 'claude-code',
    );
    const cursorBtn = getDialog()?.findFirst(
      (el) => el.getAttribute('data-client-id') === 'cursor',
    );
    expect(claudeBtn?.getAttribute('aria-label')).toBe('Claude Code');
    expect(claudeBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(claudeBtn?.className).toContain('opacity-100');
    expect(cursorBtn?.getAttribute('aria-label')).toBe('Cursor');
    expect(cursorBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(cursorBtn?.className).toContain('opacity-35');
    expect(cursorBtn?.className).toContain('grayscale-[0.85]');
    expect(
      getDialog()?.findFirst((el) => el.getAttribute('data-mcp-clients-count') === '1'),
    ).not.toBeNull();
    expect(
      getDialog()
        ?.findFirst((el) => el.getAttribute('data-mcp-clients-apply') === 'true')
        ?.hasAttribute('disabled'),
    ).toBe(true);

    // Toggle second client to form an unsaved draft inside the 5-column pure client icon grid
    act(() => {
      cursorBtn?.click();
    });
    expect(cursorBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(cursorBtn?.className).toContain('opacity-100');
    expect(
      cursorBtn?.findFirst((el) => el.getAttribute('data-mcp-client-active-dot') === 'true'),
    ).not.toBeNull();
    expect(
      getDialog()?.findFirst((el) => el.getAttribute('data-mcp-clients-count') === '2'),
    ).not.toBeNull();
    expect(
      getDialog()
        ?.findFirst((el) => el.getAttribute('data-mcp-clients-apply') === 'true')
        ?.hasAttribute('disabled'),
    ).toBe(false);

    // Simulate SSE refresh passing a fresh agents.only array reference: popover stays open, draft preserved, no refetch
    await renderPopover('global/demo', ['claude-code']);
    expect(getDialog()).not.toBeNull();
    expect(
      getDialog()
        ?.findFirst((el) => el.getAttribute('data-client-id') === 'cursor')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(fetchTokensSpy).toHaveBeenCalledTimes(1);

    // Switching to another service closes the popover automatically
    await renderPopover('global/other', []);
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });

  it('supports instant All Clients switch and Apply submit with zero-selection guard in UpstreamVisibilityPopover', async () => {
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [
        mkToken({ id: 'tok_cc', name: 'Claude Code', clientKind: 'claude-code' }),
        mkToken({ id: 'tok_cx', name: 'Codex', clientKind: 'codex' }),
      ],
    });
    const onSave = vi.fn().mockResolvedValue(undefined);
    const env = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    let mounted = true;
    teardownDom = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      env.cleanup();
    };

    await act(async () => {
      root.render(
        createElement(UpstreamVisibilityPopover, {
          upstreamKey: 'global/demo',
          agents: { only: [] },
          isDark: false,
          onSave,
        }),
      );
      await Promise.resolve();
    });

    const getTrigger = () =>
      container.findFirst((el) => el.getAttribute('aria-haspopup') === 'dialog');
    await act(async () => {
      getTrigger()?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const dialog = env.doc.body.findFirst(
      (el) => el.getAttribute('data-mcp-compact-popover') === 'clients',
    );
    expect(dialog?.findFirst((el) => el.hasAttribute('data-mcp-clients-option'))).not.toBeNull();
    // Expand "Selected Clients" section inside compact popover
    await act(async () => {
      dialog?.findFirst((el) => el.getAttribute('data-mcp-clients-option') === 'only')?.click();
      await Promise.resolve();
    });
    expect(
      dialog?.findFirst((el) => el.getAttribute('data-mcp-clients-grid') === 'true'),
    ).not.toBeNull();
    expect(onSave).not.toHaveBeenCalled();
    const applyBtn = dialog?.findFirst(
      (el) => el.getAttribute('data-mcp-clients-apply') === 'true',
    );
    expect(applyBtn?.hasAttribute('disabled')).toBe(true);

    // Select Codex icon tile and click Apply
    await act(async () => {
      dialog?.findFirst((el) => el.getAttribute('data-client-id') === 'codex')?.click();
      await Promise.resolve();
    });
    expect(applyBtn?.hasAttribute('disabled')).toBe(false);
    await act(async () => {
      applyBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSave).toHaveBeenCalledWith({ only: ['codex'] });
    expect(getTrigger()?.getAttribute('aria-expanded')).toBe('false');

    // Reopen in 'only' mode and single-click All Clients inside compact popover for immediate switch
    await act(async () => {
      root.render(
        createElement(UpstreamVisibilityPopover, {
          upstreamKey: 'global/demo',
          agents: { only: ['codex'] },
          isDark: false,
          onSave,
        }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      getTrigger()?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const reopened = env.doc.body.findFirst(
      (el) => el.getAttribute('data-mcp-compact-popover') === 'clients',
    );
    expect(reopened).not.toBeNull();
    await act(async () => {
      reopened?.findFirst((el) => el.getAttribute('data-mcp-clients-option') === 'all')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSave).toHaveBeenLastCalledWith({ only: [] });
  });
});
