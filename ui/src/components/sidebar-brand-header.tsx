import { Check } from '@phosphor-icons/react';
import type React from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import { ZevanGlyph } from '@/components/zevan-glyph';
import { cn } from '@/lib/utils';

export const SIDEBAR_EXPANDED_WIDTH_PX = 244;
export const SIDEBAR_COLLAPSED_WIDTH_PX = 56;
export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:18765/gateway';

export interface SidebarBrandHeaderProps {
  // 侧边栏是否处于收起态
  collapsed: boolean;
  // 本地网关是否已连接
  connected: boolean;
  // 完整本地网关地址
  gatewayUrl: string;
  // 刚复制成功瞬态标记
  copied: boolean;
  // 收起态状态圆点过渡类名
  collapsedDotClassName: string;
  // 复制完整网关地址回调
  onCopyGatewayUrl: () => void;
  // 顶栏双击切换最大化回调
  onDoubleClick?: (e: React.MouseEvent<HTMLElement>) => void;
}

/** 渲染左侧栏顶部无框单行品牌头与可点击复制的状态徽章 */
export function SidebarBrandHeader({
  collapsed,
  connected,
  gatewayUrl,
  copied,
  collapsedDotClassName,
  onCopyGatewayUrl,
  onDoubleClick,
}: SidebarBrandHeaderProps) {
  const collapsedTooltip = connected
    ? `Zevan · 运行中 · ${gatewayUrl}`
    : 'Zevan · 正在连接本地网关';
  const statusTooltip = `${gatewayUrl} · 点击复制`;

  return (
    <div data-tauri-drag-region onDoubleClick={onDoubleClick} className="mb-2.5 shrink-0">
      <div
        data-tauri-drag-region
        data-testid="sidebar-brand-header"
        className="flex h-[40px] w-full items-center gap-[8px] overflow-hidden px-[4px]"
      >
        <Tooltip content={collapsedTooltip} side="right" sideOffset={10} disabled={!collapsed}>
          <div
            data-tauri-drag-region={collapsed ? undefined : ''}
            className="relative grid size-[32px] shrink-0 place-items-center rounded-[8px] bg-[linear-gradient(180deg,#27292e_0%,#111214_100%)] shadow-[0_3px_8px_rgba(17,18,20,0.22),inset_0_0_0_1px_rgba(255,255,255,0.12),inset_0_1px_0_rgba(255,255,255,0.18)] dark:bg-none dark:bg-[#ffffff] dark:shadow-[0_3px_10px_rgba(0,0,0,0.38)]"
          >
            <ZevanGlyph variant="adaptive" className="size-full" />
            <span
              aria-hidden="true"
              className={cn(
                'absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-frame',
                connected ? 'bg-status' : 'bg-amber-500',
                collapsedDotClassName,
              )}
            />
            {collapsed && (
              <button
                type="button"
                data-tauri-no-drag
                data-testid="sidebar-brand-collapsed-copy"
                aria-label={`复制网关地址 ${gatewayUrl}`}
                onClick={onCopyGatewayUrl}
                className="absolute inset-0 rounded-[8px] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
              />
            )}
          </div>
        </Tooltip>

        {!collapsed && (
          <div
            data-tauri-drag-region
            className="flex min-w-0 flex-1 items-center justify-between gap-2"
          >
            <span
              data-tauri-drag-region
              className="min-w-0 flex-1 truncate text-[0.875rem] leading-[1.15] font-semibold tracking-[-0.01em] text-foreground"
            >
              Zevan
            </span>
            <Tooltip content={statusTooltip} side="bottom" sideOffset={6}>
              <button
                type="button"
                data-tauri-no-drag
                data-testid="sidebar-brand-status-badge"
                aria-label={`复制网关地址 ${gatewayUrl}`}
                onClick={onCopyGatewayUrl}
                className={cn(
                  'inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[6px] px-1.5 text-[0.65625rem] leading-none font-medium transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35',
                  copied
                    ? 'bg-status-soft text-status-ink'
                    : connected
                      ? 'bg-status-soft text-status-ink hover:bg-status/20'
                      : 'bg-secondary text-ink-2 hover:bg-surface-hover hover:text-foreground',
                )}
              >
                {copied ? (
                  <>
                    <Check weight="bold" className="size-2.5 shrink-0" />
                    <span>已复制</span>
                  </>
                ) : (
                  <>
                    <span
                      aria-hidden="true"
                      className={cn(
                        'size-[6px] shrink-0 rounded-full',
                        connected ? 'bg-status' : 'bg-amber-500',
                      )}
                    />
                    <span>{connected ? '运行中' : '连接中…'}</span>
                  </>
                )}
              </button>
            </Tooltip>
          </div>
        )}
      </div>
    </div>
  );
}
