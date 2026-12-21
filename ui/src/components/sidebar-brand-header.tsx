import { Check } from '@phosphor-icons/react';
import type React from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import { ZevanGlyph } from '@/components/zevan-glyph';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export const SIDEBAR_EXPANDED_WIDTH_PX = 216;
export const SIDEBAR_COLLAPSED_WIDTH_PX = 56;
export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:18765/gateway';

export interface SidebarBrandHeaderProps {
  /** Whether the sidebar is collapsed to icon rail mode. */
  collapsed: boolean;
  /** Whether the local gateway API is reachable. */
  connected: boolean;
  /** Full local MCP gateway endpoint URL. */
  gatewayUrl: string;
  /** Transient copied feedback flag. */
  copied: boolean;
  /** Transition classes for the collapsed status indicator dot. */
  collapsedDotClassName: string;
  /** Callback to copy the full gateway URL. */
  onCopyGatewayUrl: () => void;
  /** Optional double-click handler to toggle desktop window maximize. */
  onDoubleClick?: (e: React.MouseEvent<HTMLElement>) => void;
}

/** 44px sidebar brand row horizontally aligned with the right 44px panel header */
export function SidebarBrandHeader({
  collapsed,
  connected,
  gatewayUrl,
  copied,
  onCopyGatewayUrl,
  onDoubleClick,
}: SidebarBrandHeaderProps) {
  const { t } = useI18n();
  const collapsedTooltip = connected
    ? t('shell.brand.collapsedConnected', { url: gatewayUrl })
    : t('shell.brand.collapsedConnecting');
  const statusTooltip = t('shell.brand.statusTooltip', { url: gatewayUrl });
  const copyAriaLabel = t('shell.brand.copyGatewayUrlAria', { url: gatewayUrl });

  return (
    <div data-tauri-drag-region onDoubleClick={onDoubleClick} className="mb-1.5 shrink-0">
      <div
        data-tauri-drag-region
        data-testid="sidebar-brand-header"
        className={cn(
          'flex h-[44px] w-full items-center overflow-hidden',
          collapsed ? 'justify-center px-0' : 'justify-between gap-2 px-1',
        )}
      >
        {collapsed ? (
          <Tooltip content={collapsedTooltip} side="right" sideOffset={10}>
            <button
              type="button"
              data-tauri-no-drag
              data-testid="sidebar-brand-collapsed-copy"
              aria-label={copyAriaLabel}
              onClick={onCopyGatewayUrl}
              className="zv-focus-ring relative mx-auto grid size-[36px] shrink-0 place-items-center rounded-[8px] transition-colors hover:bg-sidebar-hover cursor-pointer"
            >
              <span className="relative inline-flex size-8 shrink-0 items-center justify-center">
                <ZevanGlyph variant="adaptive" size={32} className="size-8 shrink-0" />
                <span
                  aria-hidden="true"
                  data-sidebar-brand-status-dot="true"
                  className={cn(
                    'absolute -right-[2px] -bottom-[2px] flex size-[10px] items-center justify-center rounded-full border-[2px] border-[var(--frame-solid)]',
                    copied || connected ? 'bg-[#19c5b1]' : 'bg-amber-500',
                  )}
                />
              </span>
            </button>
          </Tooltip>
        ) : (
          <>
            <div data-tauri-drag-region className="flex min-w-0 items-center gap-2">
              <ZevanGlyph variant="adaptive" size={32} className="size-8 shrink-0" />
              <span
                data-tauri-drag-region
                className="truncate text-[15px] leading-none font-bold tracking-[-0.015em] text-foreground"
              >
                Zevan
              </span>
            </div>

            <Tooltip content={statusTooltip} side="bottom" sideOffset={6}>
              <button
                type="button"
                data-tauri-no-drag
                data-testid="sidebar-brand-status-badge"
                aria-label={copyAriaLabel}
                onClick={onCopyGatewayUrl}
                className={cn(
                  'zv-sidebar-status-btn',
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
                    <span>{t('shell.brand.copied')}</span>
                  </>
                ) : (
                  <>
                    <span
                      aria-hidden="true"
                      className={cn(
                        'size-[6px] shrink-0 rounded-full',
                        connected ? 'bg-[#19c5b1]' : 'bg-amber-500',
                      )}
                    />
                    <span>
                      {connected ? t('shell.brand.running') : t('shell.brand.connecting')}
                    </span>
                  </>
                )}
              </button>
            </Tooltip>
          </>
        )}
      </div>
    </div>
  );
}
