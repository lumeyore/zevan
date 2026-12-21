import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import type { ClientActivityResponse, ClientSetupStatus, EntryTokenItem } from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  fetchTokens: vi.fn(),
  fetchClientsStatus: vi.fn(),
  fetchClientSnapshots: vi.fn(),
  apiRequest: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    fetchTokens: mocks.fetchTokens,
    fetchClientsStatus: mocks.fetchClientsStatus,
    fetchClientSnapshots: mocks.fetchClientSnapshots,
    apiRequest: mocks.apiRequest,
  };
});

vi.mock('@/components/client-snapshots-dialog', () => ({
  ClientSnapshotsDialog: () => null,
}));

vi.mock('@/components/client-apply-dialog', () => ({
  prepareClientApplyDialogState: vi.fn(),
  ClientApplyDialog: () => null,
}));

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-mock-dialog': 'true' }, children) : null,
    DialogContent: ({ children, ...rest }: Record<string, unknown>) =>
      createElement('div', rest, children as ReactNode),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

import { TokensPage } from '@/pages/tokens-page';

const m = enBundle.messages;

function makeStatus(client: string, configured = false): ClientSetupStatus {
  return {
    client,
    supported: true,
    defaultPath: `/mock/.${client}.json`,
    candidatePaths: [`/mock/.${client}.json`],
    fileExists: true,
    zevanConfigured: configured,
    reusableOldMcps: [],
    pathStates: [
      {
        path: `/mock/.${client}.json`,
        fileExists: true,
        zevanConfigured: configured,
        reusableOldMcps: [],
      },
    ],
  };
}

async function flush(ticks = 5) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function setReactInput(el: MiniElement | null, value: string) {
  expect(el).not.toBeNull();
  const key = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  const props = (
    el as unknown as Record<string, { onChange?: (ev: { target: { value: string } }) => void }>
  )[key as string];
  props.onChange?.({ target: { value } });
}

describe('TokensPage L2 single-row strips view', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let host: MiniElement;
  let docBody: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    clearPageCache();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    docBody = dom.doc.body;
    host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    root = createRoot(host as unknown as Element);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    cleanupDom();
    vi.restoreAllMocks();
  });

  it('renders L2 single-row strips without card toggle, supports search, reveal, live activity, borderless menu, and rules strip', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const tokens: EntryTokenItem[] = [
      {
        id: 'tok_claude',
        name: 'Claude Code',
        clientKind: 'claude-code',
        token: 'zv_claude_secret_11112222',
        suffix: '2222',
        agent: 'claude-code',
        color: '#3226B5',
      },
      {
        id: 'tok_cursor',
        name: 'Cursor',
        clientKind: 'cursor',
        token: 'zv_cursor_secret_33334444',
        suffix: '4444',
        agent: 'cursor',
        color: '#2CAF42',
      },
      {
        id: 'tok_custom',
        name: 'Custom Agent',
        clientKind: null,
        token: 'zv_custom_secret_55556666',
        suffix: '6666',
        agent: 'custom-agent',
        color: '#F59E0B',
      },
    ];
    const activitySnapshot: ClientActivityResponse = {
      live: [
        {
          entry: 'tok_claude',
          source: 'claude-cli',
          stateful: true,
          subscription: false,
          stream: false,
          lastActiveTs: nowSec - 10,
        },
      ],
      history: [
        {
          entry: 'tok_claude',
          agent: 'claude-code',
          source: 'claude-cli',
          lastCallAt: nowSec - 20,
          result: 'ok',
        },
      ],
      clients: [],
    };

    mocks.fetchTokens.mockResolvedValue({
      listen: '127.0.0.1:4190',
      mcpBaseUrl: 'http://127.0.0.1:4190/gateway',
      adminToken: 'zv_adm_mock',
      revision: 'rev-1',
      entryTokens: tokens,
    });
    mocks.fetchClientsStatus.mockResolvedValue({
      items: [makeStatus('claude-code', true), makeStatus('cursor', true)],
    });
    mocks.fetchClientSnapshots.mockResolvedValue({ items: [] });
    mocks.apiRequest.mockResolvedValue(activitySnapshot);

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <ThemeProvider>
            <TooltipProvider delay={0}>
              <TokensPage refreshTrigger={0} onSaved={vi.fn()} />
            </TooltipProvider>
          </ThemeProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    // Canvas-blended borderless toolbar matches canonical MCP/Skills h-7.5 geometry
    const toolbarWrap = host.findFirst(
      (el) => el.getAttribute('data-clients-toolbar-wrap') === 'true',
    );
    expect(toolbarWrap).not.toBeNull();
    expect(toolbarWrap?.className).toContain('bg-[var(--zv-canvas)]');
    expect(toolbarWrap?.className).toContain('px-5');
    expect(toolbarWrap?.className).not.toContain('border-b');
    expect(toolbarWrap?.className).not.toContain('bg-white');
    const clientsSearch = host.findFirst((el) => el.getAttribute('data-clients-search') === 'true');
    expect(clientsSearch?.className).toContain('h-7.5');
    const clientsCount = host.findFirst((el) => el.getAttribute('data-clients-count') === 'true');
    expect(clientsCount?.textContent).toBe('3 clients · 2 connected');

    // L2 strips only: no card/list view toggle rendered
    expect(
      host.findFirst((el) => el.getAttribute('data-clients-l2-list') === 'true'),
    ).not.toBeNull();
    expect(host.findAll((el) => el.getAttribute('data-client-strip') !== null)).toHaveLength(3);
    expect(host.findFirst((el) => el.getAttribute('data-view-mode') !== null)).toBeNull();
    expect(
      host.findFirst((el) => el.getAttribute('data-projects-view-toggle') !== null),
    ).toBeNull();

    // Live activity badge & recent call hint on Claude Code; configured pill on idle Cursor
    const claudeLive = host.findFirst(
      (el) => el.getAttribute('data-client-live-badge') === 'tok_claude',
    );
    expect(claudeLive?.textContent).toContain(m['overview.clients.online']);
    const claudeHint = host.findFirst(
      (el) => el.getAttribute('data-client-activity-hint') === 'tok_claude',
    );
    expect(claudeHint?.textContent).toContain(m['time.justNow']);
    const cursorConfigured = host.findFirst(
      (el) => el.getAttribute('data-client-configured-badge') === 'tok_cursor',
    );
    expect(cursorConfigured?.textContent).toContain(m['tokens.apply.connectedBadge']);

    // Token show/hide toggle & pure borderless ghost icon buttons
    const showBtns = host.findAll(
      (el) => el.getAttribute('aria-label') === m['tokens.page.showToken'],
    );
    expect(showBtns).toHaveLength(3);
    expect(showBtns[0]?.className).toContain('border-0');
    expect(showBtns[0]?.className).toContain('bg-transparent');
    await act(async () => showBtns[0]?.click());
    expect(host.textContent).toContain('zv_claude_secret_11112222');

    // Borderless ghost overflow menu trigger opens portaled actions menu
    const moreBtns = host.findAll(
      (el) => el.getAttribute('aria-label') === m['tokens.row.moreActionsAria'],
    );
    expect(moreBtns).toHaveLength(3);
    expect(moreBtns[0]?.className).toContain('border-0');
    expect(moreBtns[0]?.className).toContain('bg-transparent');
    await act(async () => moreBtns[0]?.click());
    await flush();
    expect(docBody.textContent).toContain(m['tokens.row.menuRotate']);
    expect(docBody.textContent).toContain(m['tokens.row.menuDelete']);

    // Search filters by client name and token suffix, and clear restores all strips
    const searchInput = host.findFirst((el) => el.getAttribute('data-clients-search') === 'true');
    await act(async () => setReactInput(searchInput, '4444'));
    expect(host.findAll((el) => el.getAttribute('data-client-strip') !== null)).toHaveLength(1);
    expect(host.textContent).toContain('Cursor');
    expect(host.textContent).not.toContain('Claude Code');

    await act(async () => setReactInput(searchInput, 'non-existent-client'));
    const emptySearchBox = host.findFirst(
      (el) => el.getAttribute('data-clients-search-empty') === 'true',
    );
    expect(emptySearchBox).not.toBeNull();
    expect(emptySearchBox?.textContent).toContain(m['tokens.page.noMatchingClients']);
    const clearBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes(m['projects.tools.clearSearch']),
    );
    await act(async () => clearBtn?.click());
    expect(host.findAll((el) => el.getAttribute('data-client-strip') !== null)).toHaveLength(3);

    // Collapsible global rules strip renders below L2 strips and expands on click
    const ruleToggle = host.findFirst(
      (el) =>
        el.getAttribute('role') === 'button' &&
        el.getAttribute('aria-expanded') === 'false' &&
        el.textContent.includes(m['tokens.lazyRule.title']),
    );
    expect(ruleToggle).not.toBeNull();
    await act(async () => ruleToggle?.click());
    expect(ruleToggle?.getAttribute('aria-expanded')).toBe('true');
  });
});
