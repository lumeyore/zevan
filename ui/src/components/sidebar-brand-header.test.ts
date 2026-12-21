import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_GATEWAY_URL,
  SIDEBAR_COLLAPSED_WIDTH_PX,
  SIDEBAR_EXPANDED_WIDTH_PX,
  SidebarBrandHeader,
  type SidebarBrandHeaderProps,
} from '@/components/sidebar-brand-header';
import { searchCommands } from '@/lib/command-search';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const capturedTooltips: Array<{ content?: ReactNode; disabled?: boolean }> = [];

vi.mock('@/components/motion/tooltip', () => ({
  TooltipProvider: ({ children }: { children?: ReactNode }) => children ?? null,
  Tooltip: ({
    content,
    disabled,
    children,
  }: {
    content?: ReactNode;
    disabled?: boolean;
    children?: ReactNode;
  }) => {
    capturedTooltips.push({ content, disabled });
    return children ?? null;
  },
}));

const Provider = (({ children }: { delay?: number; children?: ReactNode }) =>
  children ?? null) as ComponentType<{ delay?: number; children?: ReactNode }>;

describe('sidebar minimal brand header', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  function mountHeader(props: SidebarBrandHeaderProps): {
    host: MiniElement;
    tooltips: Array<{ content?: ReactNode; disabled?: boolean }>;
  } {
    capturedTooltips.length = 0;
    const env = installMiniDom({ rafMode: 'noop', canvasContext: false });
    const host = env.doc.createElement('div');
    env.doc.body.appendChild(host);
    const root = createRoot(host as unknown as HTMLElement);
    cleanups.push(() => {
      act(() => root.unmount());
      env.cleanup();
    });
    act(() => {
      root.render(createElement(SidebarBrandHeader, props));
    });
    return { host, tooltips: [...capturedTooltips] };
  }

  it('renders 44px WeChat-style brand row with 32px glyph, bold Zevan, and inline status badge in expanded state', () => {
    const html = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(SidebarBrandHeader, {
          collapsed: false,
          connected: true,
          gatewayUrl: DEFAULT_GATEWAY_URL,
          copied: false,
          collapsedDotClassName: 'opacity-0',
          onCopyGatewayUrl: () => {},
        }),
      ),
    );

    expect(SIDEBAR_EXPANDED_WIDTH_PX).toBe(216);
    expect(SIDEBAR_COLLAPSED_WIDTH_PX).toBe(56);
    expect(html).toContain('data-testid="sidebar-brand-header"');
    expect(html).toContain('h-[44px]');
    expect(html).toContain('width="32"');
    expect(html).toContain('height="32"');
    expect(html).toContain('data-testid="sidebar-brand-status-badge"');
    expect(html).toContain('data-tauri-drag-region');
    expect(html).toContain('data-tauri-no-drag');
    expect(html).toContain('>Zevan<');
    expect(html).toContain('运行中');
    expect(html).not.toContain('data-testid="sidebar-brand-address-row"');
    expect(html).not.toContain(`>${DEFAULT_GATEWAY_URL}<`);
  });

  it('shows connecting and copied transient states on status badge button', () => {
    const connectingHtml = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(SidebarBrandHeader, {
          collapsed: false,
          connected: false,
          gatewayUrl: DEFAULT_GATEWAY_URL,
          copied: false,
          collapsedDotClassName: 'opacity-0',
          onCopyGatewayUrl: () => {},
        }),
      ),
    );
    expect(connectingHtml).toContain('连接中…');
    expect(connectingHtml).not.toContain('运行中');

    const copiedHtml = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(SidebarBrandHeader, {
          collapsed: false,
          connected: true,
          gatewayUrl: DEFAULT_GATEWAY_URL,
          copied: true,
          collapsedDotClassName: 'opacity-0',
          onCopyGatewayUrl: () => {},
        }),
      ),
    );
    expect(copiedHtml).toContain('已复制');
    expect(copiedHtml).not.toContain('运行中');
  });

  it('binds gateway url copy tooltip and click handler on status badge without drag interference', () => {
    const onCopyGatewayUrl = vi.fn();
    const { host, tooltips } = mountHeader({
      collapsed: false,
      connected: true,
      gatewayUrl: DEFAULT_GATEWAY_URL,
      copied: false,
      collapsedDotClassName: 'opacity-0',
      onCopyGatewayUrl,
    });

    expect(tooltips).toHaveLength(1);
    expect(tooltips[0]?.content).toBe(`${DEFAULT_GATEWAY_URL} · 点击复制`);
    expect(tooltips[0]?.disabled).toBeUndefined();

    const badge = host.findFirst(
      (el) =>
        el.tagName === 'BUTTON' && el.getAttribute('data-testid') === 'sidebar-brand-status-badge',
    );
    expect(badge).not.toBeNull();
    expect(badge?.hasAttribute('data-tauri-no-drag')).toBe(true);
    act(() => {
      badge?.click();
    });
    expect(onCopyGatewayUrl).toHaveBeenCalledTimes(1);
  });

  it('keeps compact tooltip and optional click-to-copy cleanly when collapsed', () => {
    const onCopyGatewayUrl = vi.fn();
    const html = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(SidebarBrandHeader, {
          collapsed: true,
          connected: true,
          gatewayUrl: DEFAULT_GATEWAY_URL,
          copied: false,
          collapsedDotClassName: 'opacity-100',
          onCopyGatewayUrl,
        }),
      ),
    );

    expect(html).not.toContain('data-testid="sidebar-brand-status-badge"');
    expect(html).toContain('data-testid="sidebar-brand-collapsed-copy"');
    expect(html).toContain('h-[44px]');
    expect(html).toContain('width="32"');
    expect(html).toContain('data-sidebar-brand-status-dot="true"');
    expect(html).toContain('size-[10px]');
    expect(html).not.toContain('>Zevan<');

    const { host: connectedHost, tooltips: connectedTooltips } = mountHeader({
      collapsed: true,
      connected: true,
      gatewayUrl: DEFAULT_GATEWAY_URL,
      copied: false,
      collapsedDotClassName: 'opacity-100',
      onCopyGatewayUrl,
    });
    expect(connectedTooltips).toHaveLength(1);
    expect(connectedTooltips[0]?.disabled).toBeUndefined();
    expect(connectedTooltips[0]?.content).toBe(`Zevan · 运行中 · ${DEFAULT_GATEWAY_URL}`);

    const collapsedButton = connectedHost.findFirst(
      (el) =>
        el.tagName === 'BUTTON' &&
        el.getAttribute('data-testid') === 'sidebar-brand-collapsed-copy',
    );
    expect(collapsedButton).not.toBeNull();
    expect(collapsedButton?.hasAttribute('data-tauri-no-drag')).toBe(true);
    act(() => {
      collapsedButton?.click();
    });
    expect(onCopyGatewayUrl).toHaveBeenCalledTimes(1);

    const { tooltips: disconnectedTooltips } = mountHeader({
      collapsed: true,
      connected: false,
      gatewayUrl: DEFAULT_GATEWAY_URL,
      copied: false,
      collapsedDotClassName: 'opacity-100',
      onCopyGatewayUrl: () => {},
    });
    expect(disconnectedTooltips[0]?.content).toBe('Zevan · 正在连接本地网关');
  });

  it('matches copy gateway command across Chinese and English keywords', () => {
    const items = [
      {
        id: 'act-copy-entry',
        label: '复制网关地址',
        group: '快捷操作',
        keywords: ['复制', '网关', '地址', 'gateway', 'url', 'copy', 'mcp', '入口'],
      },
    ];
    for (const query of ['复制', '网关', '地址', 'gateway', 'url']) {
      expect(searchCommands(items, query).map((item) => item.id)).toEqual(['act-copy-entry']);
    }
  });
});
