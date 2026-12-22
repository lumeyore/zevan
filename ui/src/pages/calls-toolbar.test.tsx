import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallDetailRecord, CallRecord } from '@/lib/api';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import { CallsPage } from '@/pages/calls-page';
import { makeProjectSummary, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

vi.mock('motion/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('motion/react')>()),
  AnimatePresence: ({
    children,
    onExitComplete,
  }: {
    children?: ReactNode;
    onExitComplete?: () => void;
  }) => {
    void onExitComplete;
    return children ?? null;
  },
}));

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: ({ open, title }: { open: boolean; title: ReactNode }) =>
    open ? createElement('div', { 'data-testid': 'mock-confirm-dialog' }, title) : null,
}));

describe('CallsPage unified toolbar, semantic tag/icon filters & split inspector layout', () => {
  let teardownDom: (() => void) | null = null;
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  afterEach(async () => {
    if (activeRoot) {
      const rootToUnmount = activeRoot;
      activeRoot = null;
      await act(async () => {
        rootToUnmount.unmount();
        await Promise.resolve();
      });
    }
    clearPageCache();
    vi.restoreAllMocks();
    teardownDom?.();
    teardownDom = null;
  });

  function setupMocks() {
    const longDurationCall: CallRecord = {
      id: 42,
      ts: 1700000123,
      sessionId: 'sess-42',
      agent: 'claude-code',
      clientKind: 'claude-code',
      project: 'acme-web',
      upstream: 'github-mcp',
      tool: 'search_issues',
      durationMs: 18900,
      status: 'ok',
      error: null,
    };
    const detailRecord: CallDetailRecord = {
      ...longDurationCall,
      requestJson: '{"query":"zevan"}',
      responseJson: '{"items":[]}',
      requestBytes: 17,
      responseBytes: 12,
      requestTruncated: false,
      responseTruncated: false,
    };

    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: 'r1',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });
    vi.spyOn(api, 'listCalls').mockResolvedValue({
      items: [longDurationCall],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      statusCounts: { all: 1033, ok: 841, toolError: 87, failed: 0, blocked: 2, cancelled: 103 },
    });
    vi.spyOn(api, 'getCallDetail').mockResolvedValue(detailRecord);
  }

  async function mountCallsPage(initialCallId?: number | null, unavailable = false) {
    setupMocks();
    if (initialCallId != null) {
      const get = vi.mocked(api.getCallDetail);
      const listed = await get(42);
      get.mockClear().mockImplementation(async (id) => {
        if (unavailable || id !== initialCallId) throw new api.ApiError('missing', 404);
        return {
          ...listed,
          id,
          ts: 1500000000,
          sessionId: 'target-session',
          requestJson: '{"record":"exact"}',
        };
      });
    }
    const env = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    activeRoot = root;

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <ThemeProvider>
            <CallsPage
              refreshTrigger={0}
              initialCallId={initialCallId}
              projects={[
                {
                  ...makeProjectSummary({ id: 'acme-web', name: 'Acme Web', color: '#3B82F6' }),
                  toolCount: 4,
                  toolsByAgent: {},
                },
                {
                  ...makeProjectSummary({
                    id: 'mini-agent-workspace',
                    name: 'Beta API',
                    color: '#10B981',
                  }),
                  toolCount: 2,
                  toolsByAgent: {},
                },
              ]}
              sharedUpstreams={[
                makeUpstreamSummary({
                  scope: 'global',
                  name: 'github-mcp',
                  serviceId: 'global/github-mcp',
                }),
                makeUpstreamSummary({
                  scope: 'global',
                  name: 'postgres-dev',
                  serviceId: 'global/postgres-dev',
                }),
              ]}
            />
          </ThemeProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    return { env, container, root };
  }

  it('opens the exact call outside the listed page and time range, despite a newer call with the same tool', async () => {
    const { container } = await mountCallsPage(17);
    expect(api.getCallDetail).toHaveBeenCalledExactlyOnceWith(17);
    const panel = container.findFirst(
      (el) => el.getAttribute('data-calls-inspector-aside') === 'true',
    );
    expect(panel?.textContent).toContain('exact');
  });

  it('opens the latest row using its saved ID without a second detail request', async () => {
    const { container } = await mountCallsPage(42);
    expect(api.getCallDetail).toHaveBeenCalledExactlyOnceWith(42);
    expect(
      container.findFirst((el) => el.getAttribute('data-calls-inspector-aside') === 'true'),
    ).not.toBeNull();
  });

  it('leaves the log list usable when an older overview does not supply an ID', async () => {
    const { container } = await mountCallsPage(null);
    expect(api.getCallDetail).not.toHaveBeenCalled();
    expect(container.textContent).toContain('This call log is no longer available.');
    expect(container.textContent).toContain('search_issues');
  });

  it('explains an unavailable call without substituting another and keeps the recent logs visible', async () => {
    const { container } = await mountCallsPage(17, true);
    expect(api.getCallDetail).toHaveBeenCalledExactlyOnceWith(17);
    expect(container.textContent).toContain('This call log is no longer available.');
    expect(
      container.findFirst((el) => el.getAttribute('data-calls-inspector-aside') === 'true'),
    ).toBeNull();
    expect(container.textContent).toContain('search_issues');
  });

  it('uses borderless h-7.5 single-row canvas toolbar, non-clipping duration width, and padded split inspector', async () => {
    const { container } = await mountCallsPage();

    // Borderless canvas-blended toolbar with zero bottom divider and zero gray-tray status tablist
    const toolbarWrap = container.findFirst(
      (el) => el.getAttribute('data-calls-toolbar-wrap') === 'true',
    );
    expect(toolbarWrap).not.toBeNull();
    expect(toolbarWrap?.className).toContain('bg-[var(--zv-canvas)]');
    expect(toolbarWrap?.className).toContain('px-5');
    expect(toolbarWrap?.className).not.toContain('border-b');
    expect(toolbarWrap?.className).not.toContain('bg-white');
    expect(container.findFirst((el) => el.getAttribute('role') === 'tablist')).toBeNull();

    // Filter toolbar scrolls inside the main scrollport rather than staying pinned above it
    const scrollport = container.findFirst(
      (el) => el.getAttribute('data-calls-scrollport') === 'true',
    );
    expect(scrollport?.contains(toolbarWrap)).toBe(true);

    // Unified h-7.5 contrasted search input and filter dropdown triggers (zero white-on-white override)
    const searchInput = container.findFirst(
      (el) => el.getAttribute('data-calls-search') === 'true',
    );
    expect(searchInput?.className).toContain('h-7.5');
    expect(searchInput?.className).toContain('zv-search-input');
    expect(searchInput?.className).not.toContain('bg-white');

    for (const attr of [
      'data-calls-status-trigger',
      'data-calls-project-trigger',
      'data-calls-client-trigger',
      'data-calls-upstream-trigger',
    ]) {
      const trigger = container.findFirst((el) => el.getAttribute(attr) === 'true');
      expect(trigger).not.toBeNull();
      expect(trigger?.className).toContain('h-7.5');
      expect(trigger?.className).toContain('zv-filter-idle');
      expect(trigger?.className).not.toContain('bg-white');
    }

    // Duration column allocates non-shrinking width before opening split inspector, with no parroting header title
    const durationHeaderBefore = container.findFirst(
      (el) => el.getAttribute('data-calls-col') === 'duration',
    );
    expect(durationHeaderBefore?.className).toContain('w-[92px]');
    expect(durationHeaderBefore?.className).toContain('shrink-0');
    expect(durationHeaderBefore?.className).toContain('whitespace-nowrap');
    expect(durationHeaderBefore?.getAttribute('title')).toBeNull();

    // Open split inspector and verify expanded duration column width + padded overflow-isolated aside
    const rows = container.findAll((el) => el.tagName === 'TR');
    await act(async () => {
      rows[1]?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const durationHeaderSplit = container.findFirst(
      (el) => el.getAttribute('data-calls-col') === 'duration',
    );
    expect(durationHeaderSplit?.className).toContain('w-[100px]');
    expect(durationHeaderSplit?.className).toContain('pr-3');

    const durationCell = container.findFirst(
      (el) => el.getAttribute('data-calls-duration-cell') === 'true',
    );
    expect(durationCell?.textContent).toContain('18.90 s');
    expect(durationCell?.className).toContain('whitespace-nowrap');
    expect(durationCell?.className).toContain('pr-3');

    const inspectorAside = container.findFirst(
      (el) => el.getAttribute('data-calls-inspector-aside') === 'true',
    );
    expect(inspectorAside).not.toBeNull();
    expect(inspectorAside?.className).toContain('px-5');
    expect(inspectorAside?.className).toContain('overflow-hidden');
    expect(inspectorAside?.className).toContain('min-w-0');
    expect(inspectorAside?.textContent).toContain('200 OK');
  });

  it('renders semantic tag pills in status/project/service dropdowns and icon-only client trigger when selected', async () => {
    const { env, container } = await mountCallsPage();
    const body = env.doc.body;

    // 1. Status dropdown: semantic soft tag pills in menu + trigger pill on selection
    const statusTrigger = container.findFirst(
      (el) => el.getAttribute('data-calls-status-trigger') === 'true',
    );
    expect(statusTrigger?.textContent).toContain('All statuses');
    await act(async () => statusTrigger?.click());

    const statusMenu = body.findFirst((el) => el.getAttribute('data-calls-status-menu') === 'true');
    expect(statusMenu).not.toBeNull();
    const okPill = statusMenu?.findFirst(
      (el) => el.getAttribute('data-calls-status-option-pill') === 'ok',
    );
    expect(okPill?.className).toContain('emerald');
    const okOption = statusMenu?.findFirst(
      (el) => el.getAttribute('data-calls-status-option') === 'ok',
    );
    expect(okOption?.textContent).toContain('841');
    for (const [value, count] of [
      ['all', '1033'],
      ['failed', '0'],
    ]) {
      const option = statusMenu?.findFirst(
        (el) => el.getAttribute('data-calls-status-option') === value,
      );
      expect(option?.findFirst((el) => el.className.includes('tabular-nums'))?.textContent).toBe(
        count,
      );
    }
    const toolErrOption = statusMenu?.findFirst(
      (el) => el.getAttribute('data-calls-status-option') === 'tool_error',
    );
    await act(async () => {
      toolErrOption?.click();
      await Promise.resolve();
    });
    const statusTriggerPill = container.findFirst(
      (el) => el.getAttribute('data-calls-status-trigger-pill') === 'tool_error',
    );
    expect(statusTriggerPill).not.toBeNull();
    expect(statusTriggerPill?.className).toContain('rose');

    // 2. Project dropdown: colored project tag pills in menu + first pill + "+1" on trigger
    const projectTrigger = container.findFirst(
      (el) => el.getAttribute('data-calls-project-trigger') === 'true',
    );
    expect(projectTrigger?.textContent).toContain('All projects');
    await act(async () => projectTrigger?.click());

    const projectMenu = body.findFirst(
      (el) => el.getAttribute('data-calls-project-menu') === 'true',
    );
    expect(
      projectMenu?.findFirst(
        (el) => el.getAttribute('data-calls-project-option-pill') === '__global__',
      ),
    ).not.toBeNull();
    const acmeProjOpt = projectMenu?.findFirst(
      (el) => el.getAttribute('data-calls-project-option') === 'acme-web',
    );
    const projectPill = projectMenu?.findFirst(
      (el) => el.getAttribute('data-calls-project-option-pill') === 'mini-agent-workspace',
    );
    expect(projectPill?.getAttribute('title')).toBe('mini-agent-workspace');
    expect(projectPill?.className).not.toContain('max-w-[132px]');
    const betaProjOpt = projectMenu?.findFirst(
      (el) => el.getAttribute('data-calls-project-option') === 'mini-agent-workspace',
    );
    await act(async () => {
      acmeProjOpt?.click();
      await Promise.resolve();
    });
    await act(async () => {
      betaProjOpt?.click();
      await Promise.resolve();
    });
    expect(
      container.findFirst(
        (el) => el.getAttribute('data-calls-project-trigger-pill') === 'acme-web',
      ),
    ).not.toBeNull();
    expect(
      container.findFirst((el) => el.getAttribute('data-calls-project-trigger-overflow') === '1')
        ?.textContent,
    ).toBe('+1');
    // Close project menu by clicking trigger
    await act(async () => projectTrigger?.click());

    // 3. Client dropdown: icon + name in menu, ONLY icons (+N for > 3) on trigger with zero text names
    const clientTrigger = container.findFirst(
      (el) => el.getAttribute('data-calls-client-trigger') === 'true',
    );
    expect(clientTrigger?.textContent).toContain('All clients');
    await act(async () => clientTrigger?.click());

    const clientMenu = body.findFirst((el) => el.getAttribute('data-calls-client-menu') === 'true');
    expect(clientMenu).not.toBeNull();
    const claudeOpt = clientMenu?.findFirst(
      (el) => el.getAttribute('data-calls-client-option') === 'claude-code',
    );
    expect(claudeOpt?.textContent).toContain('Claude Code');

    const pickedClients = ['claude-code', 'cursor', 'codex', 'windsurf'] as const;
    for (const cid of pickedClients.slice(0, 2)) {
      const opt = clientMenu?.findFirst(
        (el) => el.getAttribute('data-calls-client-option') === cid,
      );
      await act(async () => {
        opt?.click();
        await Promise.resolve();
      });
    }

    // With 2 clients selected: icon-only strip (2 icons, zero name text on trigger, tooltip has names)
    const iconsTwo = container.findAll(
      (el) => el.getAttribute('data-calls-client-trigger-icon') !== null,
    );
    expect(iconsTwo).toHaveLength(2);
    expect(clientTrigger?.textContent?.trim()).toBe('');
    expect(clientTrigger?.getAttribute('title')).toContain('Claude Code');
    expect(clientTrigger?.getAttribute('title')).toContain('Cursor');

    // Select 2 more clients (total 4): caps at 3 icons + "+1" badge, still zero client name text
    for (const cid of pickedClients.slice(2)) {
      const opt = clientMenu?.findFirst(
        (el) => el.getAttribute('data-calls-client-option') === cid,
      );
      await act(async () => {
        opt?.click();
        await Promise.resolve();
      });
    }
    const iconsFour = container.findAll(
      (el) => el.getAttribute('data-calls-client-trigger-icon') !== null,
    );
    expect(iconsFour).toHaveLength(3);
    expect(
      container.findFirst((el) => el.getAttribute('data-calls-client-trigger-overflow') === '1')
        ?.textContent,
    ).toBe('+1');
    expect(clientTrigger?.textContent?.trim()).toBe('+1');
    await act(async () => clientTrigger?.click());

    // 4. Service dropdown: compact monospace tag pills in menu & trigger + "+1" on multi-select
    const upstreamTrigger = container.findFirst(
      (el) => el.getAttribute('data-calls-upstream-trigger') === 'true',
    );
    expect(upstreamTrigger?.textContent).toContain('All services');
    await act(async () => upstreamTrigger?.click());

    const upstreamMenu = body.findFirst(
      (el) => el.getAttribute('data-calls-upstream-menu') === 'true',
    );
    const ghPill = upstreamMenu?.findFirst(
      (el) => el.getAttribute('data-calls-upstream-option-pill') === 'github-mcp',
    );
    expect(ghPill?.className).toContain('font-mono');
    await act(async () => {
      upstreamMenu
        ?.findFirst((el) => el.getAttribute('data-calls-upstream-option') === 'github-mcp')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      upstreamMenu
        ?.findFirst((el) => el.getAttribute('data-calls-upstream-option') === 'postgres-dev')
        ?.click();
      await Promise.resolve();
    });
    const upstreamTriggerPill = container.findFirst(
      (el) => el.getAttribute('data-calls-upstream-trigger-pill') === 'github-mcp',
    );
    expect(upstreamTriggerPill?.className).toContain('font-mono');
    expect(
      container.findFirst((el) => el.getAttribute('data-calls-upstream-trigger-overflow') === '1')
        ?.textContent,
    ).toBe('+1');
  });

  it('rotates filter dropdown chevron, toggles Reset/Refresh controls, and opens/closes wide-screen split inspector', async () => {
    const { env, container } = await mountCallsPage();
    const body = env.doc.body;

    // Dropdown trigger chevron rotates 180deg while open and menu sets top-left transformOrigin
    const statusTrigger = container.findFirst(
      (el) => el.getAttribute('data-calls-status-trigger') === 'true',
    );
    const caretBefore = statusTrigger?.findFirst((el) => el.tagName.toLowerCase() === 'svg');
    expect(caretBefore?.getAttribute('class')).toContain('duration-150');
    expect(caretBefore?.getAttribute('class')).not.toContain('rotate-180');

    await act(async () => statusTrigger?.click());
    expect(caretBefore?.getAttribute('class')).toContain('rotate-180');
    const statusMenu = body.findFirst((el) => el.getAttribute('data-calls-status-menu') === 'true');
    expect(statusMenu?.style.transformOrigin).toBe('top left');

    // Selecting a status reveals the conditional Reset button; clicking Reset hides it again
    expect(
      container.findFirst((el) => el.getAttribute('data-calls-reset-btn') === 'true'),
    ).toBeNull();
    await act(async () => {
      statusMenu?.findFirst((el) => el.getAttribute('data-calls-status-option') === 'ok')?.click();
      await Promise.resolve();
    });
    const resetBtn = container.findFirst(
      (el) => el.getAttribute('data-calls-reset-btn') === 'true',
    );
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn?.click();
      await Promise.resolve();
    });
    expect(
      container.findFirst((el) => el.getAttribute('data-calls-reset-btn') === 'true'),
    ).toBeNull();

    // Turning off auto-refresh reveals the manual Refresh button
    expect(
      container.findFirst((el) => el.getAttribute('data-calls-refresh-btn') === 'true'),
    ).toBeNull();
    const autoRefreshSwitch = container.findFirst((el) => el.getAttribute('role') === 'switch');
    await act(async () => {
      autoRefreshSwitch?.click();
      await Promise.resolve();
    });
    expect(
      container.findFirst((el) => el.getAttribute('data-calls-refresh-btn') === 'true'),
    ).not.toBeNull();

    // Open then close wide-screen split inspector
    const rows = container.findAll((el) => el.tagName === 'TR');
    await act(async () => {
      rows[1]?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const aside = container.findFirst(
      (el) => el.getAttribute('data-calls-inspector-aside') === 'true',
    );
    expect(aside).not.toBeNull();
    expect(aside?.className).toContain('px-5');
    expect(aside?.className).toContain('py-4');
    const closeInspectorBtn = aside?.findFirst(
      (el) => el.getAttribute('data-calls-inspector-close') === 'true',
    );
    if (closeInspectorBtn) {
      await act(async () => {
        closeInspectorBtn.click();
        await Promise.resolve();
      });
      expect(
        container.findFirst((el) => el.getAttribute('data-calls-inspector-aside') === 'true'),
      ).toBeNull();
    }
  });

  it('distinguishes first-time empty state from filtered empty state with Reset Filters action', async () => {
    const { env, container } = await mountCallsPage();
    vi.spyOn(api, 'listCalls').mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      statusCounts: { all: 0, ok: 0, toolError: 0, failed: 0, blocked: 0, cancelled: 0 },
    });

    // Trigger filter so table enters filtered empty state with Reset Filters button
    const statusTrigger = container.findFirst(
      (el) => el.getAttribute('data-calls-status-trigger') === 'true',
    );
    await act(async () => statusTrigger?.click());
    const statusMenu = env.doc.body.findFirst(
      (el) => el.getAttribute('data-calls-status-menu') === 'true',
    );
    await act(async () => {
      statusMenu?.findFirst((el) => el.getAttribute('data-calls-status-option') === 'ok')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const filteredEmpty = container.findFirst(
      (el) => el.getAttribute('data-calls-empty') === 'filtered',
    );
    expect(filteredEmpty).not.toBeNull();
    expect(filteredEmpty?.textContent).toContain('No matching logs');
    const resetEmptyBtn = container.findFirst(
      (el) => el.getAttribute('data-calls-empty-reset') === 'true',
    );
    expect(resetEmptyBtn).not.toBeNull();

    // Clicking Reset Filters clears filters and transitions empty state to initial copy
    await act(async () => {
      resetEmptyBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const initialEmpty = container.findFirst(
      (el) => el.getAttribute('data-calls-empty') === 'initial',
    );
    expect(initialEmpty).not.toBeNull();
    expect(initialEmpty?.textContent).toContain('No call logs yet');
  });
});
