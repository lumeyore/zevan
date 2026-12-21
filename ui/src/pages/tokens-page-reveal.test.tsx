import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import type { ClientSetupStatus, EntryTokenItem, TokensResponse } from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  fetchTokens: vi.fn(),
  fetchClientsStatus: vi.fn(),
  fetchClientSnapshots: vi.fn(),
  createEntryToken: vi.fn(),
  prepareClientApplyDialogState: vi.fn(),
  applyProps: null as null | { onOpenChange: (next: boolean) => void; onApplied: () => void },
  snippetOpenChange: null as null | ((open: boolean) => void),
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    fetchTokens: mocks.fetchTokens,
    fetchClientsStatus: mocks.fetchClientsStatus,
    fetchClientSnapshots: mocks.fetchClientSnapshots,
    createEntryToken: mocks.createEntryToken,
  };
});

vi.mock('@/components/client-snapshots-dialog', () => ({
  ClientSnapshotsDialog: () => null,
}));

vi.mock('@/components/client-apply-dialog', () => ({
  prepareClientApplyDialogState: mocks.prepareClientApplyDialogState,
  ClientApplyDialog: (props: {
    open: boolean;
    onOpenChange: (next: boolean) => void;
    onApplied: () => void;
  }) => {
    mocks.applyProps = props;
    return props.open
      ? createElement(
          'div',
          { 'data-mock-apply': 'true' },
          createElement(
            'button',
            {
              type: 'button',
              'data-mock-apply-close': 'true',
              onClick: () => props.onOpenChange(false),
            },
            'Close apply',
          ),
          createElement(
            'button',
            { type: 'button', 'data-mock-apply-done': 'true', onClick: () => props.onApplied() },
            'Applied',
          ),
        )
      : null;
  },
}));

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      if (open && onOpenChange) mocks.snippetOpenChange = onOpenChange;
      return open
        ? createElement(
            'div',
            { 'data-mock-dialog': 'true' },
            children,
            onOpenChange
              ? createElement(
                  'button',
                  {
                    type: 'button',
                    'data-mock-dialog-close': 'true',
                    onClick: () => onOpenChange(false),
                  },
                  'Close dialog',
                )
              : null,
          )
        : null;
    },
    DialogContent: ({ children, ...rest }: Record<string, unknown>) =>
      createElement('div', rest, children as ReactNode),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

import { TokensPage } from './tokens-page';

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

async function flush() {
  for (let i = 0; i < 4; i += 1) {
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

describe('TokensPage auto vs manual reveal lifecycle', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let host: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    clearPageCache();
    mocks.applyProps = null;
    mocks.snippetOpenChange = null;
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    root = createRoot(host as unknown as Element);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    cleanupDom();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps manually revealed tokens visible across apply/snippet close while re-masking auto-revealed new tokens', async () => {
    vi.useFakeTimers();
    const tokens: EntryTokenItem[] = [
      {
        id: 'tok_old',
        name: 'Claude Code',
        clientKind: 'claude-code',
        token: 'zv_old_secret_123456',
        suffix: '3456',
        agent: 'claude-code',
        color: '#3226B5',
      },
    ];
    const response = (): TokensResponse => ({
      listen: '127.0.0.1:4190',
      mcpBaseUrl: 'http://127.0.0.1:4190/gateway',
      adminToken: 'zv_adm_mock',
      revision: `rev-${tokens.length}`,
      entryTokens: [...tokens],
    });
    mocks.fetchTokens.mockImplementation(async () => response());
    mocks.fetchClientsStatus.mockResolvedValue({
      items: [makeStatus('claude-code'), makeStatus('cursor')],
    });
    mocks.fetchClientSnapshots.mockResolvedValue({ items: [] });
    mocks.prepareClientApplyDialogState.mockResolvedValue({
      initialPath: '/mock/config.json',
      initialCheckedArchive: {},
      initialPreview: null,
    });
    mocks.createEntryToken.mockImplementation(
      async ({ name, clientKind }: { name: string; clientKind?: string }) => {
        const secret = name === 'Cursor' ? 'zv_cursor_secret_9876' : 'zv_custom_secret_5555';
        tokens.push({
          id: `tok_${name.toLowerCase()}`,
          name,
          clientKind: clientKind ?? null,
          token: secret,
          suffix: secret.slice(-4),
          agent: clientKind ?? name.toLowerCase(),
          color: '#2CAF42',
        });
        return { ok: true, revision: `rev-${tokens.length}` };
      },
    );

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

    // 1. Manually reveal old Claude Code token -> open & close One-Click Connect -> stays plaintext
    const showOldBtn = host.findFirst(
      (el) => el.getAttribute('aria-label') === m['tokens.page.showToken'],
    );
    expect(showOldBtn).not.toBeNull();
    await act(async () => showOldBtn?.click());
    expect(host.textContent).toContain('zv_old_secret_123456');

    const connectBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes(m['tokens.page.oneClickBtn']),
    );
    await act(async () => connectBtn?.click());
    await flush();
    await act(async () =>
      host.findFirst((el) => el.getAttribute('data-mock-apply-done') === 'true')?.click(),
    );
    await act(async () =>
      host.findFirst((el) => el.getAttribute('data-mock-apply-close') === 'true')?.click(),
    );
    await flush();
    expect(host.textContent).toContain('zv_old_secret_123456');

    // 2. Create preset token (Cursor) -> auto-revealed -> closing One-Click Connect masks it
    const genBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes(m['tokens.page.generateBtn']),
    );
    await act(async () => genBtn?.click());
    await act(async () =>
      host.findFirst((el) => el.getAttribute('data-preset-client') === 'cursor')?.click(),
    );
    const dialog = host.findFirst((el) => el.getAttribute('data-mock-dialog') === 'true');
    const saveBtn = dialog?.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes(m['tokens.page.generateBtn']),
    );
    expect(saveBtn).not.toBeNull();
    await act(async () => saveBtn?.click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    await flush();
    expect(host.textContent).toContain('zv_cursor_secret_9876');

    const connectBtns = host.findAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes(m['tokens.page.oneClickBtn']),
    );
    await act(async () => connectBtns[1]?.click());
    await flush();
    await act(async () =>
      host.findFirst((el) => el.getAttribute('data-mock-apply-close') === 'true')?.click(),
    );
    await flush();
    expect(host.textContent).not.toContain('zv_cursor_secret_9876');
    expect(host.textContent).toContain('zv_old_secret_123456');

    // 3. Create custom token -> auto-revealed -> closing snippet dialog masks it
    await act(async () => genBtn?.click());
    const nameInput = host.findFirst((el) => el.getAttribute('id') === 'new-token-client-name');
    await act(async () => setReactInput(nameInput, 'MyAgent'));
    const dialog2 = host.findFirst((el) => el.getAttribute('data-mock-dialog') === 'true');
    const saveBtn2 = dialog2?.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes(m['tokens.page.generateBtn']),
    );
    expect(saveBtn2).not.toBeNull();
    await act(async () => saveBtn2?.click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    await flush();
    expect(host.textContent).toContain('zv_custom_secret_5555');

    const snippetBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes(m['tokens.page.snippetBtn']),
    );
    await act(async () => snippetBtn?.click());
    await flush();
    await act(async () =>
      host.findFirst((el) => el.getAttribute('data-mock-dialog-close') === 'true')?.click(),
    );
    await flush();
    expect(host.textContent).not.toContain('zv_custom_secret_5555');
    expect(host.textContent).toContain('zv_old_secret_123456');
  });

  it('renders MCP gateway connection controls without any skill-directory configuration section', async () => {
    mocks.fetchTokens.mockResolvedValue({
      listen: '127.0.0.1:4190',
      mcpBaseUrl: 'http://127.0.0.1:4190/gateway',
      adminToken: 'zv_adm_mock',
      revision: 'rev-1',
      entryTokens: [
        {
          id: 'tok_claude',
          name: 'Claude Code',
          clientKind: 'claude-code',
          token: 'zv_claude_secret_1234',
          suffix: '1234',
          agent: 'claude-code',
          color: '#3226B5',
        },
      ],
    });
    mocks.fetchClientsStatus.mockResolvedValue({
      items: [makeStatus('claude-code', true)],
    });
    mocks.fetchClientSnapshots.mockResolvedValue({ items: [] });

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

    expect(
      host.findFirst((el) => el.getAttribute('id') === 'clients-tokens-section'),
    ).not.toBeNull();
    expect(host.findFirst((el) => el.getAttribute('id') === 'clients-skills-section')).toBeNull();
    expect(host.textContent).toContain('Claude Code');
    expect(host.textContent).toContain(m['tokens.apply.connectedBadge']);
    expect(host.textContent).not.toContain('Shared Directory');
    expect(host.textContent).not.toContain('Detected Clients');
  });
});
