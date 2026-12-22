import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { UpstreamSheet } from '@/components/upstream-sheet';
import type { ProjectScope, UpstreamDetail } from '@/lib/api';
import * as api from '@/lib/api';
import { ThemeProvider } from '@/lib/theme';
import { makeLifecycle } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    AppDrawer: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-app-drawer' }, children) : null,
  };
});

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    description,
    cancelText = '取消',
    confirmText,
    onOpenChange,
    onConfirm,
  }: {
    open: boolean;
    title: ReactNode;
    description?: ReactNode;
    cancelText?: string;
    confirmText: string;
    onOpenChange: (next: boolean) => void;
    onConfirm: () => void;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-testid': 'mock-confirm-dialog' },
          createElement('span', null, title),
          description
            ? createElement('div', { 'data-testid': 'mock-confirm-desc' }, description)
            : null,
          createElement(
            'button',
            { type: 'button', onClick: () => onOpenChange(false) },
            cancelText,
          ),
          createElement('button', { type: 'button', onClick: () => onConfirm() }, confirmText),
        )
      : null,
}));

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
const byTestId = (root: MiniElement, id: string) =>
  root.findFirst((el) => el.getAttribute('data-testid') === id);

function makeScopedDetail(projectScope: ProjectScope): UpstreamDetail {
  return {
    serviceId: 'global/svc-query',
    scope: 'global',
    name: 'svc-query',
    icon: null,
    revision: 'rev-1',
    status: 'running',
    health: 'ready',
    lifecycle: makeLifecycle({ managed: false }),
    estimatedTokens: 0,
    originalEstimatedTokens: 0,
    failure: null,
    projectScope,
    definition: {
      transport: 'stdio',
      enabled: true,
      command: 'npx',
      args: ['-y', '@example/svc-query'],
      projectScope,
    },
    redactedDefinition: {
      transport: 'stdio',
      enabled: true,
      command: 'npx',
      args: ['-y', '@example/svc-query'],
      projectScope,
    },
    catalogFetchedAt: null,
    instructions: null,
    instances: [],
    tools: [],
    whereUsed: {
      scope: 'global',
      configuredProjects: projectScope.projects,
      visibleAgents: [],
      actualCalls7d: [],
    },
    recentErrors: [],
  };
}

describe('UpstreamSheet scope header deduplication, JSON tab parity, and delete pluralization', () => {
  let teardownDom: (() => Promise<void>) | null = null;

  afterEach(async () => {
    try {
      await teardownDom?.();
    } finally {
      teardownDom = null;
      vi.restoreAllMocks();
    }
  });

  it('shows single-project badge in header, singular zh-CN delete wording, and compact JSON tab with scope count', async () => {
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });

    const env = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    teardownDom = async () => {
      try {
        await act(async () => root.unmount());
      } finally {
        env.cleanup();
      }
    };

    const projects = [
      { id: 'alpha', name: 'Alpha', color: '#2CAF42' },
      { id: 'beta', name: 'Beta', color: '#3B82F6' },
    ];

    const renderSheet = (detail: UpstreamDetail) =>
      act(async () => {
        root.render(
          createElement(
            ThemeProvider,
            null,
            createElement(
              Provider,
              { delay: 0 },
              createElement(UpstreamSheet, {
                open: true,
                onOpenChange: () => {},
                detail,
                projects,
                onSaved: () => {},
              }),
            ),
          ),
        );
        await Promise.resolve();
      });

    // Single-project edit shows direct project badge in header and singular delete wording in zh-CN
    await renderSheet(makeScopedDetail({ mode: 'selected', projects: ['alpha'] }));
    const headerBadge = byTestId(container, 'sheet-header-project-badge');
    expect(headerBadge?.textContent).toContain('Alpha');
    expect(headerBadge?.textContent).not.toContain('已选 1 项目');

    // JSON tab mirrors selected count badge and uses compact height
    const jsonTab = container.findFirst(
      (el) => el.getAttribute('role') === 'tab' && el.textContent.includes('JSON 配置'),
    );
    await act(async () => {
      jsonTab?.click();
    });
    expect(byTestId(container, 'json-project-scope-count')?.textContent.trim()).toBe('已选 1 项目');
    expect(container.findFirst((el) => el.tagName === 'TEXTAREA')?.className).toContain(
      'h-[210px]',
    );

    const deleteBtn = container.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('删除服务'),
    );
    await act(async () => {
      deleteBtn?.click();
    });
    const singleDesc = byTestId(container, 'mock-confirm-desc');
    expect(singleDesc?.textContent).toContain('1 个项目（Alpha）');
    expect(singleDesc?.textContent).toContain('从该项目中移除');
    expect(singleDesc?.textContent).not.toContain('从这些项目中移除');

    await act(async () => {
      byTestId(container, 'mock-confirm-dialog')
        ?.findFirst((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '取消')
        ?.click();
    });

    // Multi-project edit omits duplicate header counter badge and uses plural delete copy
    await renderSheet(makeScopedDetail({ mode: 'selected', projects: ['alpha', 'beta'] }));
    expect(byTestId(container, 'sheet-header-project-badge')).toBeNull();
    await act(async () => {
      container
        .findFirst((el) => el.tagName === 'BUTTON' && el.textContent.includes('删除服务'))
        ?.click();
    });
    const multiDesc = byTestId(container, 'mock-confirm-desc');
    expect(multiDesc?.textContent).toContain('2 个项目（Alpha、Beta）');
    expect(multiDesc?.textContent).toContain('从这些项目中移除');
  });
});
