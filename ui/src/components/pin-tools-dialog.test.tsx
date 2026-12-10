import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClearCallsConfirmDialog } from '@/components/clear-calls-confirm-dialog';
import { useGlobalPinToggle } from '@/components/pin-tool-controls';
import {
  computePinBillSummary,
  formatCandidateDisplayName,
  isLargePinContextJump,
  PinToolsDialog,
} from '@/components/pin-tools-dialog';
import * as api from '@/lib/api';
import { clearCallLogs } from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import type { PinRecommendationsResponse } from '@/lib/pinned-tools-api';
import * as pinnedApi from '@/lib/pinned-tools-api';
import { installMiniDom } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

vi.mock('@/components/ui/controls', () => ({
  Checkbox: ({
    id,
    checked,
    disabled,
    onCheckedChange,
    'aria-label': ariaLabel,
  }: {
    id?: string;
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (next: boolean) => void;
    'aria-label'?: string;
  }) =>
    createElement('button', {
      id,
      type: 'button',
      role: 'checkbox',
      'aria-checked': checked ? 'true' : 'false',
      'aria-label': ariaLabel,
      disabled,
      onClick: () => onCheckedChange?.(!checked),
    }),
}));

function makeRecommendations(
  overrides: Partial<PinRecommendationsResponse> = {},
): PinRecommendationsResponse {
  return {
    project: 'alpha',
    totalCalls30d: 100,
    baseAlwaysExposedCalls30d: 20,
    baseExposedTools: 6,
    baseEstimatedTokens: 1200,
    maxExposedTools: 24,
    maxRecommendedPins: 15,
    currentPinnedTools: [],
    candidates: [
      {
        toolId: 'github__list_issues',
        upstream: 'github',
        toolName: 'list_issues',
        calls30d: 50,
        estimatedTokens: 1500,
        currentlyPinned: false,
        recommended: true,
      },
      {
        toolId: 'github__get_pr',
        upstream: 'github',
        toolName: 'get_pr',
        calls30d: 15,
        estimatedTokens: 600,
        currentlyPinned: false,
        recommended: true,
      },
      {
        toolId: 'jira__search',
        upstream: 'jira',
        toolName: 'search',
        calls30d: 5,
        estimatedTokens: 310,
        currentlyPinned: false,
        recommended: false,
      },
    ],
    ...overrides,
  };
}

async function mountInMiniDom(node: ReactNode) {
  const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
  const host = dom.doc.createElement('div');
  dom.doc.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  await act(async () => {
    root.render(node);
    await Promise.resolve();
    await Promise.resolve();
  });
  return {
    host,
    root,
    teardown: () => {
      act(() => root.unmount());
      dom.cleanup();
    },
  };
}

describe('PinToolsDialog live bill, replace-apply, and clear pins', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  it('computes live 3-cell bill metrics accurately and renders abbreviated estimates without the word tokens', async () => {
    const sample = makeRecommendations();
    const initialBill = computePinBillSummary(
      sample,
      new Set(['github__list_issues', 'github__get_pr']),
    );
    expect(initialBill).toEqual({
      checkedCount: 2,
      coveredCalls: 85,
      coveragePct: 85,
      nextExposedTools: 8,
      nextEstimatedTokens: 3300,
      exceedsExposedCap: false,
    });

    vi.spyOn(pinnedApi, 'fetchPinRecommendations').mockResolvedValue(sample);
    const updateSpy = vi.spyOn(pinnedApi, 'updatePinnedTools').mockResolvedValue({
      project: 'alpha',
      pinnedTools: ['github__list_issues', 'github__get_pr', 'jira__search'],
    });
    const onSaved = vi.fn();
    const onOpenChange = vi.fn();

    const { host, teardown: unmountDom } = await mountInMiniDom(
      createElement(PinToolsDialog, {
        open: true,
        onOpenChange,
        project: 'alpha',
        projectName: 'Alpha Studio',
        onSaved,
      }),
    );
    teardown = unmountDom;

    expect(host.textContent).toContain('Alpha Studio');
    expect(host.textContent).toContain('置顶后不会被折叠');
    expect(host.textContent).toContain('85%');
    expect(host.textContent).toContain('(85 / 100)');
    expect(host.textContent).toContain('6 → 8');
    expect(host.textContent).toContain('/ 24');
    expect(host.textContent).toContain('~1.2k → ~3.3k');
    expect(host.textContent).toContain('+~0.31k');
    expect(host.textContent).not.toMatch(/\btokens\b/i);
    expect(isLargePinContextJump(1200, 3300)).toBe(true);
    expect(isLargePinContextJump(1200, 1800)).toBe(false);
    expect(isLargePinContextJump(0, 500)).toBe(false);
    const projectedSpan = host.findFirst((el) => el.hasAttribute('data-pin-projected-tokens'));
    expect(projectedSpan?.getAttribute('class') ?? '').toContain('text-amber-600');
    const scrollList = host.findFirst((el) =>
      (el.getAttribute('class') ?? '').includes('overflow-y-auto'),
    );
    expect(scrollList?.getAttribute('class') ?? '').toContain('pr-2');

    // Candidate rows strip redundant <server>__ prefix, keep full toolId in title, and localize 30d counts
    expect(host.textContent).toContain('list_issues');
    expect(host.textContent).not.toContain('github__list_issues');
    expect(host.textContent).toContain('50 次');
    expect(host.textContent).toContain('5 次');
    expect(host.textContent).not.toContain('30d 50');
    const strippedRow = host.findFirst((el) => el.getAttribute('title') === 'github__list_issues');
    expect(strippedRow?.textContent).toBe('list_issues');
    expect(
      formatCandidateDisplayName({
        toolId: 'cua-driver__get_window_state',
        upstream: 'cua-driver',
        toolName: 'cua-driver__get_window_state',
      }),
    ).toBe('get_window_state');

    // Empty currentPinnedTools hides "Clear pins" even when recommended items are pre-checked
    expect(host.textContent).not.toContain('清空已置顶');
    const unselectAllBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('取消全选'),
    );
    expect(unselectAllBtn).not.toBeNull();
    await act(async () => {
      unselectAllBtn?.click();
      await Promise.resolve();
    });
    expect(updateSpy).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(host.textContent).toContain('6 → 6');
    expect(
      host.findFirst((el) => el.hasAttribute('data-pin-projected-tokens'))?.getAttribute('class') ??
        '',
    ).not.toContain('text-amber-600');
    const restoreRecBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('恢复推荐勾选'),
    );
    await act(async () => {
      restoreRecBtn?.click();
      await Promise.resolve();
    });
    expect(host.textContent).toContain('85%');

    // Checking the third candidate updates coverage, exposed count, and context estimate live
    const jiraCheckbox = host.findFirst(
      (el) =>
        el.getAttribute('role') === 'checkbox' && el.getAttribute('aria-label') === 'jira__search',
    );
    expect(jiraCheckbox).not.toBeNull();
    await act(async () => {
      jiraCheckbox?.click();
      await Promise.resolve();
    });

    expect(host.textContent).toContain('90%');
    expect(host.textContent).toContain('6 → 9');
    expect(host.textContent).toContain('~1.2k → ~3.6k');

    const saveBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('(3)'),
    );
    expect(saveBtn).not.toBeNull();
    await act(async () => {
      saveBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateSpy).toHaveBeenCalledWith({
      project: 'alpha',
      pinnedTools: ['github__list_issues', 'github__get_pr', 'jira__search'],
    });
    expect(onSaved).toHaveBeenCalledWith(['github__list_issues', 'github__get_pr', 'jira__search']);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('initializes from currentlyPinned, supports applying recommendations, and clears persisted pins', async () => {
    const sample = makeRecommendations({
      project: null,
      currentPinnedTools: ['jira__search'],
      candidates: [
        {
          toolId: 'github__list_issues',
          upstream: 'github',
          toolName: 'list_issues',
          calls30d: 50,
          estimatedTokens: 1500,
          currentlyPinned: false,
          recommended: true,
        },
        {
          toolId: 'jira__search',
          upstream: 'jira',
          toolName: 'search',
          calls30d: 5,
          estimatedTokens: 310,
          currentlyPinned: true,
          recommended: false,
        },
      ],
    });
    vi.spyOn(pinnedApi, 'fetchPinRecommendations').mockResolvedValue(sample);
    const updateSpy = vi.spyOn(pinnedApi, 'updatePinnedTools').mockResolvedValue({
      project: null,
      pinnedTools: [],
    });
    const onSaved = vi.fn();

    const { host, teardown: unmountDom } = await mountInMiniDom(
      createElement(PinToolsDialog, {
        open: true,
        onOpenChange: () => {},
        project: null,
        onSaved,
      }),
    );
    teardown = unmountDom;

    // Initially shows only currentlyPinned (20 + 5 = 25%) and exposes one-click Apply Recommended
    expect(host.textContent).toContain('25%');
    const applyRecBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('恢复推荐勾选'),
    );
    expect(applyRecBtn).not.toBeNull();

    await act(async () => {
      applyRecBtn?.click();
      await Promise.resolve();
    });
    expect(host.textContent).toContain('70%');

    const clearBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('清空已置顶'),
    );
    expect(clearBtn).not.toBeNull();
    await act(async () => {
      clearBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateSpy).toHaveBeenCalledWith({ project: null, pinnedTools: [] });
    expect(onSaved).toHaveBeenCalledWith([]);
  });

  it('preserves unlisted persisted pins on Save while Clear removes all pins', async () => {
    vi.spyOn(pinnedApi, 'fetchPinRecommendations').mockResolvedValue(
      makeRecommendations({
        project: 'alpha',
        currentPinnedTools: ['offline-svc__hidden_tool', 'jira__search'],
      }),
    );
    const updateSpy = vi.spyOn(pinnedApi, 'updatePinnedTools').mockImplementation(async (p) => ({
      project: p.project ?? null,
      pinnedTools: p.pinnedTools,
    }));
    const { host, teardown: unmountDom } = await mountInMiniDom(
      createElement(PinToolsDialog, { open: true, onOpenChange: () => {}, project: 'alpha' }),
    );
    teardown = unmountDom;
    const saveBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('(1)'),
    );
    await act(async () => {
      saveBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updateSpy).toHaveBeenCalledWith({
      project: 'alpha',
      pinnedTools: ['jira__search', 'offline-svc__hidden_tool'],
    });
    const clearBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('清空已置顶'),
    );
    await act(async () => {
      clearBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updateSpy).toHaveBeenLastCalledWith({ project: 'alpha', pinnedTools: [] });
  });

  it('shows empty state without overwriting existing pins when candidates are empty', async () => {
    vi.spyOn(pinnedApi, 'fetchPinRecommendations').mockResolvedValue(
      makeRecommendations({
        totalCalls30d: 0,
        baseAlwaysExposedCalls30d: 0,
        currentPinnedTools: ['legacy__tool'],
        candidates: [],
      }),
    );

    const { host, teardown: unmountDom } = await mountInMiniDom(
      createElement(PinToolsDialog, { open: true, onOpenChange: () => {}, project: 'alpha' }),
    );
    teardown = unmountDom;

    expect(host.textContent).toContain(
      '近 30 天暂无工具调用记录，也可在工具列表中点击图钉手动置顶',
    );
    const saveBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('保存置顶'),
    );
    expect(saveBtn?.disabled).toBe(true);
  });

  it('renders localized English call counts and hides Clear pins when no persisted pins exist', async () => {
    vi.spyOn(pinnedApi, 'fetchPinRecommendations').mockResolvedValue(makeRecommendations());
    const { host, teardown: unmountDom } = await mountInMiniDom(
      <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
        <PinToolsDialog open onOpenChange={() => {}} project="alpha" projectName="Alpha Studio" />
      </LocaleProvider>,
    );
    teardown = unmountDom;

    expect(host.textContent).toContain('Pinned tools stay unfolded');
    expect(host.textContent).toContain('5 calls');
    expect(host.textContent).toContain('50 calls');
    expect(host.textContent).not.toContain('30d 5');
    expect(host.textContent).not.toContain('Clear pins');
    expect(host.textContent).toContain('Unselect all');
  });
});

describe('ClearCallsConfirmDialog resetUsageStats checkbox and API query', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  it('passes resetUsageStats: false by default, true when checked, and resets on close/reopen', async () => {
    const onConfirm = vi.fn();
    const renderDialog = (open: boolean) =>
      createElement(ClearCallsConfirmDialog, {
        open,
        onOpenChange: () => {},
        busy: false,
        onConfirm,
      });
    const { host, root, teardown: unmountDom } = await mountInMiniDom(renderDialog(true));
    teardown = unmountDom;

    const getCheckbox = () => host.findFirst((el) => el.getAttribute('role') === 'checkbox');
    const getConfirmBtn = () =>
      host.findFirst((el) => el.tagName === 'BUTTON' && el.textContent.includes('确认清空'));

    expect(getCheckbox()?.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      getConfirmBtn()?.click();
      await Promise.resolve();
    });
    expect(onConfirm).toHaveBeenLastCalledWith({ resetUsageStats: false });

    await act(async () => {
      getCheckbox()?.click();
      await Promise.resolve();
    });
    expect(getCheckbox()?.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      getConfirmBtn()?.click();
      await Promise.resolve();
    });
    expect(onConfirm).toHaveBeenLastCalledWith({ resetUsageStats: true });

    // Closing and reopening resets the opt-in checkbox back to false
    await act(async () => {
      root.render(renderDialog(false));
      await Promise.resolve();
    });
    await act(async () => {
      root.render(renderDialog(true));
      await Promise.resolve();
    });
    expect(getCheckbox()?.getAttribute('aria-checked')).toBe('false');
  });

  it('appends ?resetUsageStats=true to DELETE /api/v1/calls only when opted in', async () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => 'test-admin-token',
      setItem: () => {},
      removeItem: () => {},
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: true, deleted: 5 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    await clearCallLogs();
    expect(fetchSpy).toHaveBeenLastCalledWith(
      '/api/v1/calls',
      expect.objectContaining({ method: 'DELETE' }),
    );

    await clearCallLogs({ resetUsageStats: false });
    expect(fetchSpy).toHaveBeenLastCalledWith(
      '/api/v1/calls',
      expect.objectContaining({ method: 'DELETE' }),
    );

    await clearCallLogs({ resetUsageStats: true });
    expect(fetchSpy).toHaveBeenLastCalledWith(
      '/api/v1/calls?resetUsageStats=true',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });
});

function GlobalPinToggleHarness({
  onReady,
  onPinningChange,
}: {
  onReady: (fn: (upstream: string, tool: string, next: boolean) => Promise<void>) => void;
  onPinningChange?: (map: Record<string, boolean>) => void;
}) {
  const { pinningTools, toggleGlobalPin } = useGlobalPinToggle();
  onReady(toggleGlobalPin);
  onPinningChange?.(pinningTools);
  return null;
}

describe('useGlobalPinToggle serialization', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  it('serializes rapid pin toggles across distinct tools without losing earlier writes', async () => {
    let persistedPins: string[] = [];
    vi.spyOn(api, 'getSettings').mockImplementation(
      async () =>
        ({
          config: { pinnedTools: [...persistedPins] },
        }) as unknown as api.SettingsResponse,
    );
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const updateSpy = vi
      .spyOn(pinnedApi, 'updatePinnedTools')
      .mockImplementation(async (payload) => {
        if (
          payload.pinnedTools.includes('github__list_issues') &&
          payload.pinnedTools.length === 1
        ) {
          await firstGate;
        }
        persistedPins = [...payload.pinnedTools];
        return { project: null, pinnedTools: [...persistedPins] };
      });

    let toggleFn: ((upstream: string, tool: string, next: boolean) => Promise<void>) | null = null;
    const seenPinningKeys = new Set<string>();

    const { teardown: unmountDom } = await mountInMiniDom(
      createElement(GlobalPinToggleHarness, {
        onReady: (fn) => {
          toggleFn = fn;
        },
        onPinningChange: (map) => {
          for (const k of Object.keys(map)) seenPinningKeys.add(k);
        },
      }),
    );
    teardown = unmountDom;

    let pending: Promise<unknown> = Promise.resolve();
    await act(async () => {
      pending = Promise.all([
        toggleFn?.('github', 'list_issues', true),
        toggleFn?.('github', 'get_pr', true),
      ]);
      await Promise.resolve();
    });
    expect(seenPinningKeys.has('github__list_issues')).toBe(true);
    expect(seenPinningKeys.has('list_issues')).toBe(false);

    await act(async () => {
      releaseFirst();
      await pending;
    });

    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(persistedPins).toEqual(['github__list_issues', 'github__get_pr']);
  });
});
