import {
  type ComponentType,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Tooltip, type TooltipProps, TooltipProvider } from '@/components/motion/tooltip';
import {
  DEFAULT_GATEWAY_URL,
  SIDEBAR_COLLAPSED_WIDTH_PX,
  SIDEBAR_EXPANDED_WIDTH_PX,
  SidebarBrandHeader,
} from '@/components/sidebar-brand-header';
import { searchCommands } from '@/lib/command-search';

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

/** 深度收集 React 元素树中符合断言的节点 */
function collectElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectElements(item, predicate, out);
    }
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) {
    out.push(el);
  }
  if ('children' in el.props) {
    collectElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

describe('sidebar minimal brand header', () => {
  it('renders frameless single-row header without endpoint text row in expanded state', () => {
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

    expect(SIDEBAR_EXPANDED_WIDTH_PX).toBe(244);
    expect(SIDEBAR_COLLAPSED_WIDTH_PX).toBe(56);
    expect(html).toContain('data-testid="sidebar-brand-header"');
    expect(html).toContain('data-testid="sidebar-brand-status-badge"');
    expect(html).toContain('data-tauri-drag-region');
    expect(html).toContain('data-tauri-no-drag');
    expect(html).toContain('Zevan');
    expect(html).toContain('运行中');
    expect(html).not.toContain('data-testid="sidebar-brand-address-row"');
    expect(html).not.toContain('bg-white/[0.68]');
    expect(html).not.toContain('border-black/[0.09]');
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
    const tree = SidebarBrandHeader({
      collapsed: false,
      connected: true,
      gatewayUrl: DEFAULT_GATEWAY_URL,
      copied: false,
      collapsedDotClassName: 'opacity-0',
      onCopyGatewayUrl,
    });

    const tooltips = collectElements(tree, (el) => el.type === Tooltip) as Array<
      ReactElement<TooltipProps>
    >;
    expect(tooltips).toHaveLength(2);
    expect(tooltips[0]?.props.disabled).toBe(true);
    expect(tooltips[1]?.props.content).toBe(`${DEFAULT_GATEWAY_URL} · 点击复制`);
    expect(tooltips[1]?.props.disabled).toBeUndefined();

    const badges = collectElements(
      tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'sidebar-brand-status-badge',
    );
    const badge = badges[0];
    expect(badge).toBeDefined();
    expect(badge?.props['data-tauri-no-drag']).toBe(true);
    if (!badge) throw new Error('missing status badge');
    (badge.props.onClick as () => void)();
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
    expect(html).not.toContain('>Zevan<');

    const connectedTree = SidebarBrandHeader({
      collapsed: true,
      connected: true,
      gatewayUrl: DEFAULT_GATEWAY_URL,
      copied: false,
      collapsedDotClassName: 'opacity-100',
      onCopyGatewayUrl,
    });
    const connectedTooltips = collectElements(connectedTree, (el) => el.type === Tooltip) as Array<
      ReactElement<TooltipProps>
    >;
    expect(connectedTooltips).toHaveLength(1);
    expect(connectedTooltips[0]?.props.disabled).toBe(false);
    expect(connectedTooltips[0]?.props.content).toBe(`Zevan · 运行中 · ${DEFAULT_GATEWAY_URL}`);

    const collapsedButtons = collectElements(
      connectedTree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'sidebar-brand-collapsed-copy',
    );
    const collapsedButton = collapsedButtons[0];
    expect(collapsedButton).toBeDefined();
    expect(collapsedButton?.props['data-tauri-no-drag']).toBe(true);
    if (!collapsedButton) throw new Error('missing collapsed copy button');
    (collapsedButton.props.onClick as () => void)();
    expect(onCopyGatewayUrl).toHaveBeenCalledTimes(1);

    const disconnectedTree = SidebarBrandHeader({
      collapsed: true,
      connected: false,
      gatewayUrl: DEFAULT_GATEWAY_URL,
      copied: false,
      collapsedDotClassName: 'opacity-100',
      onCopyGatewayUrl: () => {},
    });
    const disconnectedTooltips = collectElements(
      disconnectedTree,
      (el) => el.type === Tooltip,
    ) as Array<ReactElement<TooltipProps>>;
    expect(disconnectedTooltips[0]?.props.content).toBe('Zevan · 正在连接本地网关');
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
