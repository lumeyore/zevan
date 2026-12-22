import { act, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { ThemeProvider } from '@/lib/theme';
import { makeProjectSummary, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { computeMcpStripVisibleCount, McpQuickActionStrip } from './McpQuickActionStrip';
import { McpServiceCard, McpServiceRow } from './McpServiceItem';
import type { UpstreamSummaryV3 } from './mcp-v3-api';
import { formatConciseMcpTargetSummary } from './mcp-v3-helpers';

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

describe('MCP compact 3-column card polish & floating strip', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  it('formats concise fallback targets without raw OS paths', () => {
    expect(
      formatConciseMcpTargetSummary({
        transport: 'stdio',
        command: 'D:\\opt\\programs\\cua-driver\\cua-driver.exe',
        args: ['--port', '8080', 'D:\\opt\\workspace\\config.json'],
      }),
    ).toBe('cua-driver 8080 config.json');

    expect(
      formatConciseMcpTargetSummary({
        transport: 'http',
        url: 'https://mcp.example.com/v1/sse?token=secret',
      }),
    ).toBe('mcp.example.com/v1/sse');
  });

  it('renders airy 4-row card with 1-line description, clean fallback, left footer metrics, and borderless ghost floating drawer', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    teardown = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };

    const withDesc: UpstreamSummaryV3 = {
      ...makeUpstreamSummary({
        name: 'openviking',
        description: 'Persistent agent memory and cross-session retrieval server',
        status: 'running',
        health: 'running',
        exposedTools: 28,
        estimatedTokens: 8400,
        projectScope: { mode: 'all', projects: [] },
      }),
    };
    const withoutDesc: UpstreamSummaryV3 = {
      ...makeUpstreamSummary({
        name: 'cua-driver',
        description: null,
        status: 'running',
        health: 'running',
        exposedTools: 16,
        estimatedTokens: 4200,
        projectScope: { mode: 'all', projects: [] },
        definition: {
          transport: 'stdio',
          enabled: true,
          command: 'D:\\opt\\appdata\\cua\\cua-driver.exe',
          args: ['serve'],
        },
      }),
    };

    const projectMap = new Map([
      ['zevan', makeProjectSummary({ id: 'zevan', name: 'zevan', color: '#10b981' })],
    ]);

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <ThemeProvider>
            <Provider delay={0}>
              <McpServiceCard
                service={withDesc}
                projects={[...projectMap.values()]}
                projectMetaMap={projectMap}
                bulkMode={false}
                selected={false}
                stripOpen={true}
                onStripOpenChange={vi.fn()}
                onToggleSelect={vi.fn()}
                onOpenDetail={vi.fn()}
                onSleepOrWake={vi.fn()}
                onReconnect={vi.fn()}
                onSaveScope={vi.fn().mockResolvedValue(true)}
                onSaveClients={vi.fn().mockResolvedValue(true)}
                onToggleEnable={vi.fn()}
              />
              <McpServiceCard
                service={withoutDesc}
                projects={[...projectMap.values()]}
                projectMetaMap={projectMap}
                bulkMode={false}
                selected={false}
                stripOpen={false}
                onStripOpenChange={vi.fn()}
                onToggleSelect={vi.fn()}
                onOpenDetail={vi.fn()}
                onSleepOrWake={vi.fn()}
                onReconnect={vi.fn()}
                onSaveScope={vi.fn().mockResolvedValue(true)}
                onSaveClients={vi.fn().mockResolvedValue(true)}
                onToggleEnable={vi.fn()}
              />
            </Provider>
          </ThemeProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const withDescCard = host.findFirst((el) => el.getAttribute('data-mcp-card') === 'openviking');
    expect(withDescCard?.className).toContain('zv-mcp-card');
    expect(withDescCard?.className).toContain('shadow-none');
    expect(withDescCard?.className).toContain('relative');
    expect(withDescCard?.className).toContain('z-0');
    expect(withDescCard?.className).not.toContain('zv-ms-card');
    expect(withDescCard?.getAttribute('data-card-tone')).toBeNull();
    // ModelScope original single-layer card: top-right 34px icon tile with corner status dot, no inner white box
    const iconTile = withDescCard?.findFirst((el) => el.hasAttribute('data-mcp-semantic-icon'));
    expect(iconTile?.className).toContain('size-[34px]');
    expect(iconTile?.className).toContain('rounded-[8px]');
    const protocolPill = withDescCard?.findFirst(
      (el) => el.getAttribute('data-mcp-protocol-pill') === 'openviking',
    );
    expect(protocolPill?.className).toContain('zv-mcp-proto-pill');
    const runningStatusEl = withDescCard?.findFirst(
      (el) => el.getAttribute('data-mcp-card-status') === 'openviking',
    );
    expect(runningStatusEl?.getAttribute('data-mcp-icon-status-dot')).toBe('true');
    expect(runningStatusEl?.getAttribute('data-mcp-card-status-mode')).toBe('dot-only');
    expect(runningStatusEl?.getAttribute('aria-label')).toBeTruthy();
    expect(withDescCard?.findFirst((el) => el.hasAttribute('data-ms-card-inner'))).toBeNull();
    const footerEl = withDescCard?.findFirst((el) => el.hasAttribute('data-mcp-card-footer'));
    expect(footerEl?.className).toContain('zv-card-footer');
    expect(footerEl?.className).toContain('h-[24px]');

    const descEl = withDescCard?.findFirst((el) => el.hasAttribute('data-mcp-card-description'));
    expect(descEl?.textContent).toContain('Persistent agent memory');
    expect(descEl?.className).toContain('line-clamp-2');

    const metricsEl = withDescCard?.findFirst((el) => el.hasAttribute('data-mcp-card-metrics'));
    expect(metricsEl?.textContent).toContain('28');
    expect(metricsEl?.textContent).toContain('~8.4k');
    const summary = footerEl?.findFirst((el) => el.className.includes('text-[11.5px]'));
    expect(summary?.findFirst((el) => el.hasAttribute('data-mcp-card-metrics'))).toBe(metricsEl);
    expect(metricsEl?.className).not.toContain('text-xs');

    // Slide-out drawer sits flush inside a width-bounded absolute left-0 right-[30px] z-[1] track below the borderless ghost z-[2] toggle
    const toggleBtn = withDescCard?.findFirst((el) => el.hasAttribute('data-mcp-strip-trigger'));
    expect(toggleBtn?.className).toContain('relative');
    expect(toggleBtn?.className).toContain('z-[2]');
    expect(toggleBtn?.className).not.toContain('z-30');
    expect(toggleBtn?.className).toContain('h-[24px]');
    expect(toggleBtn?.className).toContain('w-[24px]');
    expect(toggleBtn?.className).toContain('border-0');
    expect(toggleBtn?.className).toContain('bg-black/[0.06]');
    expect(toggleBtn?.className).not.toContain('bg-card');

    const drawer = withDescCard?.findFirst((el) => el.hasAttribute('data-mcp-strip-drawer'));
    expect(drawer).not.toBeNull();
    expect(drawer?.className).toContain('h-full');
    expect(drawer?.className).toContain('w-full');
    expect(drawer?.className).toContain('zv-strip-surface');
    expect(drawer?.className).toContain('pointer-events-auto');
    expect(drawer?.className).toContain('after:-right-1.5');
    expect(drawer?.className).toContain('after:w-1.5');
    expect(drawer?.getAttribute('data-strip-surface-match')).toBe('true');
    expect(drawer?.className).not.toContain('bg-card');
    expect(drawer?.className).not.toContain('shadow-md');
    expect(drawer?.className).not.toContain('border-border-strong');
    const drawerParent = drawer?.parentNode as MiniElement | null;
    expect(drawerParent?.getAttribute('class') ?? '').toContain('absolute');
    expect(drawerParent?.getAttribute('class') ?? '').toContain('inset-y-0');
    expect(drawerParent?.getAttribute('class') ?? '').toContain('left-0');
    expect(drawerParent?.getAttribute('class') ?? '').toContain('right-[30px]');
    expect(drawerParent?.getAttribute('class') ?? '').toContain('z-[1]');
    expect(drawerParent?.getAttribute('class') ?? '').not.toContain('z-20');

    // Quick action buttons use clean 24px borderless ghost styling with no rest gray fill and no pipe dividers
    expect(
      drawer?.findAll((el) => el.tagName === 'SPAN' && el.className.includes('w-px')),
    ).toHaveLength(0);
    const reconnectBtn = withDescCard?.findFirst(
      (el) => el.getAttribute('data-mcp-action') === 'reconnect',
    );
    expect(reconnectBtn?.className).toContain('h-[24px]');
    expect(reconnectBtn?.className).toContain('text-[12px]');
    expect(reconnectBtn?.className).toContain('rounded-[6px]');
    expect(reconnectBtn?.className).toContain('border-0');
    expect(reconnectBtn?.className).not.toContain('bg-card-subtle');
    const disableBtn = withDescCard?.findFirst(
      (el) => el.getAttribute('data-mcp-action') === 'toggle-enable',
    );
    expect(disableBtn?.className).toContain('hover:text-destructive');
    expect(disableBtn?.className).not.toContain('bg-card-subtle');

    // Service without description uses concise basename fallback instead of raw absolute path and keeps borderless transparent closed trigger
    const fallbackCard = host.findFirst((el) => el.getAttribute('data-mcp-card') === 'cua-driver');
    const closedToggleBtn = fallbackCard?.findFirst((el) =>
      el.hasAttribute('data-mcp-strip-trigger'),
    );
    expect(closedToggleBtn?.className).toContain('border-0');
    expect(closedToggleBtn?.className).toContain('bg-transparent');
    const fallbackEl = fallbackCard?.findFirst((el) => el.hasAttribute('data-mcp-card-fallback'));
    expect(fallbackEl?.textContent).toBe('cua-driver serve');
    expect(fallbackCard?.textContent).not.toContain('appdata');
  });

  it('renders L2 42px white strip McpServiceRow with Option A hug-width name, instant surface sync, and compact popovers', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    teardown = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };

    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [
        {
          id: 'tok_cc',
          name: 'Claude Code',
          token: 'zv_ent_1',
          suffix: '0001',
          agent: null,
          clientKind: 'claude-code',
          color: 'indigo',
        },
        {
          id: 'tok_cur',
          name: 'Cursor',
          token: 'zv_ent_2',
          suffix: '0002',
          agent: null,
          clientKind: 'cursor',
          color: 'emerald',
        },
      ],
    });

    const onSaveScope = vi.fn().mockResolvedValue(true);
    const onSaveClients = vi.fn().mockResolvedValue(true);
    const svc: UpstreamSummaryV3 = {
      ...makeUpstreamSummary({
        name: 'openviking',
        description: 'Persistent agent memory server',
        status: 'running',
        health: 'running',
        exposedTools: 12,
        totalTools: 12,
        estimatedTokens: 3200,
        projectScope: { mode: 'selected', projects: ['zevan'] },
      }),
    };
    const projectMap = new Map([
      ['zevan', makeProjectSummary({ id: 'zevan', name: 'zevan', color: '#10b981' })],
      ['orca', makeProjectSummary({ id: 'orca', name: 'orca', color: '#3b82f6' })],
    ]);

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
          <ThemeProvider>
            <Provider delay={0}>
              <McpServiceRow
                service={svc}
                projects={[...projectMap.values()]}
                projectMetaMap={projectMap}
                bulkMode={false}
                selected={false}
                stripOpen={true}
                onStripOpenChange={vi.fn()}
                onToggleSelect={vi.fn()}
                onOpenDetail={vi.fn()}
                onSleepOrWake={vi.fn()}
                onReconnect={vi.fn()}
                onSaveScope={onSaveScope}
                onSaveClients={onSaveClients}
                onToggleEnable={vi.fn()}
              />
            </Provider>
          </ThemeProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const row = host.findFirst((el) => el.getAttribute('data-mcp-row') === 'openviking');
    expect(row?.className).toContain('zv-ms-list-row');
    expect(row?.className).toContain('relative');
    expect(row?.className).toContain('z-0');
    expect(row?.className).not.toContain('transition-colors');
    expect(row?.findFirst((el) => el.hasAttribute('data-mcp-semantic-icon'))?.className).toContain(
      'size-[32px]',
    );
    expect(
      row?.findFirst((el) => el.getAttribute('data-mcp-icon-status-dot') === 'true'),
    ).not.toBeNull();
    const nameWrap = row?.findFirst(
      (el) => el.getAttribute('data-mcp-row-name-wrap') === 'openviking',
    );
    expect(nameWrap).not.toBeNull();
    expect(
      row?.findFirst((el) => el.getAttribute('data-mcp-row-description') === 'openviking')
        ?.textContent,
    ).toBe('Persistent agent memory server');

    // Open compact 224px Scope popover and single-click Global for immediate apply
    const scopeBtn = row?.findFirst((el) => el.getAttribute('data-mcp-action') === 'scope');
    await act(async () => {
      scopeBtn?.click();
      await Promise.resolve();
    });
    const scopeDialog = dom.doc.body.findFirst(
      (el) => el.getAttribute('data-mcp-compact-popover') === 'scope',
    );
    expect(scopeDialog?.className).toContain('w-[224px]');
    expect(
      scopeDialog?.findFirst((el) => el.getAttribute('data-mcp-scope-checklist') === 'true'),
    ).not.toBeNull();

    await act(async () => {
      scopeDialog?.findFirst((el) => el.getAttribute('data-mcp-scope-option') === 'all')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSaveScope).toHaveBeenCalledWith(svc, { mode: 'all', projects: [] });

    // Open compact 228px Scope-style Clients popover, expand Selected Clients, pick Cursor, and click Apply
    const clientsBtn = row?.findFirst((el) => el.getAttribute('data-mcp-action') === 'clients');
    await act(async () => {
      clientsBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const clientsDialog = dom.doc.body.findFirst(
      (el) => el.getAttribute('data-mcp-compact-popover') === 'clients',
    );
    expect(clientsDialog?.className).toContain('w-[228px]');
    expect(clientsDialog?.findFirst((el) => el.getAttribute('role') === 'radiogroup')).toBeNull();

    await act(async () => {
      clientsDialog
        ?.findFirst((el) => el.getAttribute('data-mcp-clients-option') === 'only')
        ?.click();
      await Promise.resolve();
    });
    const grid = clientsDialog?.findFirst(
      (el) => el.getAttribute('data-mcp-clients-grid') === 'true',
    );
    expect(grid?.className).toContain('grid-cols-5');

    const cursorTile = clientsDialog?.findFirst(
      (el) => el.getAttribute('data-mcp-client-option') === 'cursor',
    );
    expect(cursorTile?.getAttribute('aria-label')).toBe('Cursor');
    expect(cursorTile?.className).toContain('opacity-35');
    await act(async () => {
      cursorTile?.click();
      await Promise.resolve();
    });
    expect(cursorTile?.getAttribute('aria-pressed')).toBe('true');
    expect(cursorTile?.className).toContain('opacity-100');
    expect(
      cursorTile?.findFirst((el) => el.getAttribute('data-mcp-client-active-dot') === 'true'),
    ).not.toBeNull();
    expect(
      clientsDialog?.findFirst((el) => el.getAttribute('data-mcp-clients-count') === '1'),
    ).not.toBeNull();
    await act(async () => {
      clientsDialog
        ?.findFirst((el) => el.getAttribute('data-mcp-clients-apply') === 'true')
        ?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSaveClients).toHaveBeenCalledWith(svc, { only: ['cursor'] });
  });

  it('folds overflow quick actions into a portaled z-50 more menu on narrow 3-col cards and long locales', async () => {
    // 5 compact Chinese actions fit in ~232px (300px 3-col card) and fold cleanly at 195px (270px 3-col card)
    const zhLabels = ['Wake', 'Reconnect', 'Scope', 'Clients', 'Disable'];
    expect(computeMcpStripVisibleCount(zhLabels, 340)).toBe(5);
    expect(computeMcpStripVisibleCount(zhLabels, 200)).toBeLessThan(5);
    expect(computeMcpStripVisibleCount(['a', 'b', 'c', 'd', 'e'], 232)).toBe(5);

    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    teardown = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };

    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });

    const svc: UpstreamSummaryV3 = {
      ...makeUpstreamSummary({
        name: 'mcp-jobs',
        status: 'running',
        health: 'running',
        projectScope: { mode: 'all', projects: [] },
      }),
    };

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <ThemeProvider>
            <Provider delay={0}>
              <div className="relative h-[26px] w-[232px]">
                <McpQuickActionStrip
                  service={svc}
                  projects={[]}
                  open={true}
                  availableWidthPx={195}
                  onOpenChange={vi.fn()}
                  onSleepOrWake={vi.fn()}
                  onReconnect={vi.fn()}
                  onSaveScope={vi.fn().mockResolvedValue(true)}
                  onSaveClients={vi.fn().mockResolvedValue(true)}
                  onToggleEnable={vi.fn()}
                />
              </div>
            </Provider>
          </ThemeProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const moreBtn = host.findFirst((el) => el.getAttribute('data-mcp-strip-more') === 'mcp-jobs');
    expect(moreBtn).not.toBeNull();
    expect(moreBtn?.className).toContain('h-[24px]');
    expect(moreBtn?.className).toContain('w-[24px]');
    expect(moreBtn?.className).toContain('border-0');
    expect(moreBtn?.className).toContain('bg-transparent');

    // Inline drawer must not render folded trailing actions until the portaled menu opens
    const inlineDrawer = host.findFirst(
      (el) => el.getAttribute('data-mcp-strip-drawer') === 'mcp-jobs',
    );
    expect(
      inlineDrawer?.findFirst((el) => el.getAttribute('data-mcp-action') === 'toggle-enable'),
    ).toBeNull();

    await act(async () => {
      moreBtn?.click();
      await Promise.resolve();
    });

    const moreMenu = dom.doc.body.findFirst(
      (el) => el.getAttribute('data-mcp-strip-more-menu') === 'mcp-jobs',
    );
    expect(moreMenu).not.toBeNull();
    expect(moreMenu?.className).toContain('z-50');
    expect(
      moreMenu?.findFirst((el) => el.getAttribute('data-mcp-action') === 'toggle-enable'),
    ).not.toBeNull();

    // Clicking a folded popover action (Clients) closes the menu and opens the compact clients popover
    const foldedClients = moreMenu?.findFirst(
      (el) => el.getAttribute('data-mcp-action') === 'clients',
    );
    expect(foldedClients).not.toBeNull();
    await act(async () => {
      foldedClients?.click();
      await Promise.resolve();
    });
    expect(
      dom.doc.body.findFirst((el) => el.getAttribute('data-mcp-compact-popover') === 'clients'),
    ).not.toBeNull();
  });
});
