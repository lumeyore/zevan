import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolOverrideDialog } from '@/components/tool-override-dialog';
import { UpstreamSheet } from '@/components/upstream-sheet';
import * as api from '@/lib/api';
import {
  getCacheProtectionFooterHint,
  getCacheProtectionToastHint,
  resetCacheProtectionState,
  updateCacheProtectionState,
} from '@/lib/cache-protection';
import { ThemeProvider } from '@/lib/theme';
import { appToast, ToastHost } from '@/lib/toast';
import { installMiniDom } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    AppDrawer: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-drawer' }, children) : null,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) =>
      createElement('div', { 'data-testid': 'mock-dialog-footer' }, children),
  };
});

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: () => null,
}));

describe('prefix cache protection toast and editor footer hints', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    resetCacheProtectionState();
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  it('appends toast hint only when freezeSessionTools is enabled', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    await act(async () => {
      root.render(createElement(ToastHost));
    });

    // Disabled state: attach no prefix cache protection hint
    await act(async () => {
      appToast.toolMutationSuccess('配置已保存', '测试说明');
    });
    expect(dom.doc.body.textContent).toContain('配置已保存');
    expect(dom.doc.body.textContent).toContain('测试说明');
    expect(dom.doc.body.textContent).not.toContain(getCacheProtectionToastHint());

    // Enabled: appends hint directly or joined with a middot when description is present.
    updateCacheProtectionState({ freezeSessionTools: true });
    await act(async () => {
      appToast.toolMutationSuccess('已停用该服务');
      appToast.toolMutationSuccess('已更新客户端可见性', '仅 1 端可见');
    });
    expect(dom.doc.body.textContent).toContain(getCacheProtectionToastHint());
    expect(dom.doc.body.textContent).toContain(`仅 1 端可见 · ${getCacheProtectionToastHint()}`);

    await act(async () => {
      root.unmount();
    });
  });

  it('renders subtle footer hint in UpstreamSheet and ToolOverrideDialog only when enabled', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    vi.spyOn(api, 'fetchToolOverrides').mockResolvedValue({
      revision: 'r1',
      scope: 'global',
      originalName: 'ping',
      upstream: { name: 'ping', description: 'Ping', estimatedTokens: 12 },
      scopes: { default: null, clients: [] },
      effective: {
        exposedName: 'demo__ping',
        description: 'Ping',
        estimatedTokens: 12,
        source: 'upstream',
      },
    } as unknown as api.ToolOverridesDetailResponse);
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: 't1',
      adminToken: 'zv_adm_1',
      entryTokens: [],
    } as unknown as api.TokensResponse);

    const renderEditors = () =>
      createElement(
        ThemeProvider,
        null,
        createElement(UpstreamSheet, {
          open: true,
          onOpenChange: () => {},
          detail: null,
          projects: [],
          onSaved: () => {},
        }),
        createElement(ToolOverrideDialog, {
          open: true,
          onOpenChange: () => {},
          scope: 'global',
          upstreamName: 'demo',
          tool: {
            originalName: 'ping',
            exposedName: 'demo__ping',
            description: 'Ping',
            allowed: true,
            estimatedTokens: 12,
            originalEstimatedTokens: 12,
            overrideActive: false,
            overrideScope: null,
          } as unknown as api.UpstreamToolItem,
          onSaved: () => {},
        }),
      );

    // Disabled state: neither editor footer renders a hint
    await act(async () => {
      root.render(renderEditors());
      await Promise.resolve();
    });
    expect(host.textContent).not.toContain(getCacheProtectionFooterHint());

    // Enabled: both editor footers display the subtle grey hint.
    await act(async () => {
      updateCacheProtectionState({ freezeSessionTools: true });
    });
    const hints = host.findAll(
      (el) => el.tagName === 'P' && (el.textContent || '') === getCacheProtectionFooterHint(),
    );
    expect(hints).toHaveLength(2);
    for (const p of hints) {
      expect(p.getAttribute('class') || '').toContain('text-ink-3');
    }

    await act(async () => {
      root.unmount();
    });
  });
});
