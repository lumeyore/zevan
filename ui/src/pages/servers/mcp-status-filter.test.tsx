import { act, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import type { UpstreamHealth } from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { ThemeProvider } from '@/lib/theme';
import { makeProjectSummary, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { McpServicesBrowseView } from './McpServicesBrowseView';
import type { UpstreamSummaryV3 } from './mcp-v3-api';
import { filterMcpServices, type McpStatusFilter, matchesMcpStatusFilter } from './mcp-v3-helpers';

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

async function selectStatusOption(host: MiniElement, body: MiniElement, value: McpStatusFilter) {
  const wrap = host.findFirst((el) => el.getAttribute('data-mcp-status-filter') !== null);
  const trigger = wrap?.findFirst((el) => el.getAttribute('aria-haspopup') === 'listbox');
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger?.click();
    await flushMicrotasks();
  });
  const option = body.findFirst(
    (el) => el.getAttribute('role') === 'option' && el.getAttribute('data-listbox-id') === value,
  );
  expect(option).not.toBeNull();
  await act(async () => {
    option?.click();
    await flushMicrotasks();
  });
}

describe('MCP status dropdown filter and exact state partitioning', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  it('partitions all five UpstreamHealth states across active, offline, and disabled with zero gaps or overlap', () => {
    const allStates: readonly UpstreamHealth[] = [
      'running',
      'ready',
      'unprobed',
      'offline',
      'disabled',
    ];
    for (const state of allStates) {
      expect(matchesMcpStatusFilter(state, 'all')).toBe(true);
      const bucketHits = (['active', 'offline', 'disabled'] as const).filter((filter) =>
        matchesMcpStatusFilter(state, filter),
      );
      expect(bucketHits, `state=${state}`).toHaveLength(1);
    }

    expect(matchesMcpStatusFilter('running', 'active')).toBe(true);
    expect(matchesMcpStatusFilter('ready', 'active')).toBe(true);
    expect(matchesMcpStatusFilter('offline', 'offline')).toBe(true);
    expect(matchesMcpStatusFilter('unprobed', 'offline')).toBe(true);
    expect(matchesMcpStatusFilter('disabled', 'disabled')).toBe(true);
    expect(matchesMcpStatusFilter('disabled', 'offline')).toBe(false);
    expect(matchesMcpStatusFilter('disabled', 'active')).toBe(false);
  });

  it('filters running, sleeping, unprobed, offline, and disabled services cleanly via filterMcpServices', () => {
    const services: UpstreamSummaryV3[] = [
      makeUpstreamSummary({
        name: 'svc-running',
        enabled: true,
        status: 'running',
        health: 'running',
      }),
      makeUpstreamSummary({
        name: 'svc-sleeping',
        enabled: true,
        status: 'sleeping',
        health: 'ready',
      }),
      makeUpstreamSummary({
        name: 'svc-unprobed',
        enabled: true,
        status: 'unprobed',
        health: 'unprobed',
      }),
      makeUpstreamSummary({
        name: 'svc-failed',
        enabled: true,
        status: 'failed',
        health: 'offline',
      }),
      makeUpstreamSummary({
        name: 'svc-disabled-flag',
        enabled: false,
        status: 'failed',
        health: 'offline',
      }),
      makeUpstreamSummary({
        name: 'svc-disabled-status',
        enabled: false,
        status: 'disabled',
        health: 'disabled',
      }),
    ];
    const emptyProjects = new Map();

    expect(filterMcpServices(services, '', 'all', emptyProjects).map((s) => s.name)).toEqual([
      'svc-running',
      'svc-sleeping',
      'svc-unprobed',
      'svc-failed',
      'svc-disabled-flag',
      'svc-disabled-status',
    ]);
    expect(filterMcpServices(services, '', 'active', emptyProjects).map((s) => s.name)).toEqual([
      'svc-running',
      'svc-sleeping',
    ]);
    expect(filterMcpServices(services, '', 'offline', emptyProjects).map((s) => s.name)).toEqual([
      'svc-unprobed',
      'svc-failed',
    ]);
    expect(filterMcpServices(services, '', 'disabled', emptyProjects).map((s) => s.name)).toEqual([
      'svc-disabled-flag',
      'svc-disabled-status',
    ]);
  });

  it('renders a compact status dropdown in McpServicesBrowseView with Disabled filtering and empty-state reset', async () => {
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

    const items: UpstreamSummaryV3[] = [
      makeUpstreamSummary({
        name: 'svc-active',
        enabled: true,
        status: 'running',
        health: 'running',
        projectScope: { mode: 'all', projects: [] },
      }),
      makeUpstreamSummary({
        name: 'svc-offline',
        enabled: true,
        status: 'failed',
        health: 'offline',
        projectScope: { mode: 'all', projects: [] },
      }),
      makeUpstreamSummary({
        name: 'svc-unprobed',
        enabled: true,
        status: 'unprobed',
        health: 'unprobed',
        projectScope: { mode: 'all', projects: [] },
      }),
      makeUpstreamSummary({
        name: 'svc-disabled',
        enabled: false,
        status: 'disabled',
        health: 'disabled',
        projectScope: { mode: 'unassigned', projects: [] },
      }),
    ];

    const renderView = async (list: UpstreamSummaryV3[]) => {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
            <ThemeProvider>
              <Provider delay={0}>
                <McpServicesBrowseView
                  items={list}
                  projects={[makeProjectSummary({ id: 'zevan', name: 'zevan', color: '#10b981' })]}
                  loaded={true}
                  busyNames={new Set()}
                  onOpenDetail={vi.fn()}
                  onOpenAddModal={vi.fn()}
                  onSwitchToDiscovery={vi.fn()}
                  onSleepOrWake={vi.fn()}
                  onReconnect={vi.fn()}
                  onSaveScope={vi.fn().mockResolvedValue(true)}
                  onSaveClients={vi.fn().mockResolvedValue(true)}
                  onToggleEnable={vi.fn()}
                  onMutated={vi.fn().mockResolvedValue(undefined)}
                />
              </Provider>
            </ThemeProvider>
          </LocaleProvider>,
        );
        await flushMicrotasks();
      });
    };

    await renderView(items);

    // Gray segmented filter tray is gone; unified contrasted Select trigger sits beside search input inside scrollport
    expect(host.findFirst((el) => el.getAttribute('data-mcp-filter') !== null)).toBeNull();
    const scrollEl = host.findFirst((el) => el.getAttribute('data-mcp-scroll') === 'true');
    const toolbarWrap = host.findFirst((el) => el.getAttribute('data-mcp-toolbar-wrap') === 'true');
    expect(scrollEl?.contains(toolbarWrap)).toBe(true);
    const statusWrap = host.findFirst((el) => el.getAttribute('data-mcp-status-filter') === 'all');
    expect(statusWrap).not.toBeNull();
    const trigger = statusWrap?.findFirst((el) => el.getAttribute('aria-haspopup') === 'listbox');
    expect(trigger?.className).toContain('zv-filter-idle');
    expect(trigger?.className).not.toContain('bg-white');
    expect(trigger?.className).toContain('h-7.5');
    expect(trigger?.className).not.toContain('bg-card-subtle');

    // All 4 options are mounted in the listbox with zh-CN translations
    const optionIds = dom.doc.body
      .findAll((el) => el.getAttribute('role') === 'option')
      .map((el) => el.getAttribute('data-listbox-id'));
    expect(optionIds).toEqual(['all', 'active', 'offline', 'disabled']);

    // Selecting disabled shows only disabled services and marks active state on trigger
    await selectStatusOption(host, dom.doc.body, 'disabled');
    expect(
      host.findFirst((el) => el.getAttribute('data-mcp-status-filter') === 'disabled'),
    ).not.toBeNull();
    expect(
      host.findFirst((el) => el.getAttribute('data-mcp-status-dot') === 'disabled'),
    ).not.toBeNull();
    expect(
      host
        .findAll((el) => el.getAttribute('data-mcp-card') !== null)
        .map((el) => el.getAttribute('data-mcp-card')),
    ).toEqual(['svc-disabled']);

    // Selecting offline includes offline and unprobed enabled services while excluding disabled
    await selectStatusOption(host, dom.doc.body, 'offline');
    expect(
      host
        .findAll((el) => el.getAttribute('data-mcp-card') !== null)
        .map((el) => el.getAttribute('data-mcp-card')),
    ).toEqual(['svc-offline', 'svc-unprobed']);

    // Selecting active shows only running/ready enabled services
    await selectStatusOption(host, dom.doc.body, 'active');
    expect(
      host
        .findAll((el) => el.getAttribute('data-mcp-card') !== null)
        .map((el) => el.getAttribute('data-mcp-card')),
    ).toEqual(['svc-active']);

    // When disabled filter matches 0 items, empty-state Reset Filters restores statusFilter to all
    await renderView(items.filter((s) => s.name !== 'svc-disabled'));
    await selectStatusOption(host, dom.doc.body, 'disabled');
    expect(host.findAll((el) => el.getAttribute('data-mcp-card') !== null)).toHaveLength(0);
    const resetBtn = host
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('重置筛选') || el.textContent.includes('Reset'));
    expect(resetBtn).not.toBeUndefined();
    await act(async () => {
      resetBtn?.click();
      await flushMicrotasks();
    });
    expect(
      host.findFirst((el) => el.getAttribute('data-mcp-status-filter') === 'all'),
    ).not.toBeNull();
    expect(host.findAll((el) => el.getAttribute('data-mcp-card') !== null)).toHaveLength(3);
  });
});
