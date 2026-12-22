import type React from 'react';
import { memo } from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import type { SidebarDualIconProps } from '@/components/sidebar-nav-icons';
import type { NavTab } from '@/components/zevan-glyph';
import { cn } from '@/lib/utils';

export interface NavGroupItem {
  // Navigation route key
  key: NavTab;
  // Display label
  title: string;
  // Dual-state outline/solid sidebar icon component
  icon: React.ComponentType<SidebarDualIconProps>;
  // Keyboard shortcut index
  shortcutIndex: number;
  // Right-aligned numeric count
  count?: number;
  // 6px amber alert dot flag
  amberDot?: boolean;
  // Tooltip text for amber alert dot
  amberDotTip?: string;
}

export interface SidebarNavButtonProps {
  item: NavGroupItem;
  active: boolean;
  sidebarCollapsed: boolean;
  modKeyLabel: string;
  sidebarLabelTransition: string;
  sidebarCollapsedDotTransition: string;
  buttonRef?: (node: HTMLButtonElement | null) => void;
  onHoverEnter?: (key: NavTab) => void;
  onSelect: (key: NavTab) => void;
  onPreload?: (key: NavTab) => void;
}

/** Standalone sidebar nav button resting at z-2 above shared gliding hover and active pills */
export const SidebarNavButton = memo(function SidebarNavButton({
  item,
  active,
  sidebarCollapsed,
  modKeyLabel,
  sidebarLabelTransition,
  sidebarCollapsedDotTransition,
  buttonRef,
  onHoverEnter,
  onSelect,
  onPreload,
}: SidebarNavButtonProps) {
  const IconComp = item.icon;
  const shortcutHint = `${modKeyLabel}${item.shortcutIndex}`;
  const tipParts = [item.title];
  if (item.amberDot && item.amberDotTip) {
    tipParts.push(item.amberDotTip);
  } else if (item.count !== undefined) {
    tipParts.push(String(item.count));
  }

  return (
    <Tooltip
      content={
        <span className="inline-flex items-center gap-2">
          {item.amberDot && <span className="size-1.5 shrink-0 rounded-full bg-amber-500" />}
          <span>{tipParts.join(' · ')}</span>
          <span className="font-mono text-[0.65625rem] opacity-65">{shortcutHint}</span>
        </span>
      }
      side="right"
      sideOffset={10}
      disabled={!sidebarCollapsed}
    >
      <button
        ref={buttonRef}
        type="button"
        data-sidebar-nav-item={item.key}
        aria-current={active ? 'page' : undefined}
        aria-label={sidebarCollapsed ? `${item.title} (${shortcutHint})` : undefined}
        onClick={() => onSelect(item.key)}
        onPointerDown={() => onPreload?.(item.key)}
        onMouseEnter={() => {
          onHoverEnter?.(item.key);
          onPreload?.(item.key);
        }}
        onFocus={() => onPreload?.(item.key)}
        className={cn(
          'zv-focus-ring group relative z-[2] flex shrink-0 items-center overflow-hidden rounded-[8px] bg-transparent text-[13px] transition-colors duration-150 cursor-pointer',
          sidebarCollapsed
            ? 'mx-auto size-[36px] justify-center px-0'
            : 'h-[34px] w-full gap-[9px] pl-3 pr-2.5',
          active
            ? 'font-medium text-sidebar-active-fg'
            : 'font-normal text-sidebar-foreground hover:text-foreground',
        )}
      >
        <IconComp
          active={active}
          className={cn(
            'relative z-20 shrink-0 transition-colors',
            sidebarCollapsed ? 'size-[21px]' : 'size-[19px]',
            active
              ? 'text-[var(--zv-sidebar-active-icon)]'
              : 'text-[#52525b] group-hover:text-foreground dark:text-[#a1a1aa]',
          )}
        />

        {!sidebarCollapsed ? (
          <span
            className={cn(
              'relative z-20 flex min-w-0 flex-1 items-center justify-between gap-2 overflow-hidden whitespace-nowrap',
              sidebarLabelTransition,
            )}
          >
            <span className="min-w-0 truncate">{item.title}</span>
            <span className="flex shrink-0 items-center gap-1.5">
              {item.amberDot && (
                <span
                  role="img"
                  title={item.amberDotTip}
                  aria-label={item.amberDotTip}
                  className="size-[6px] shrink-0 rounded-full bg-amber-500"
                />
              )}
              {item.count !== undefined && (
                <span
                  className={cn(
                    'text-[11.5px] leading-none font-medium tabular-nums',
                    !active && 'text-ink-3',
                  )}
                >
                  {item.count}
                </span>
              )}
            </span>
          </span>
        ) : null}

        {item.amberDot && sidebarCollapsed && (
          <span
            aria-hidden="true"
            className={cn(
              'absolute top-1.5 right-1.5 z-30 size-[6px] rounded-full bg-amber-500 ring-2 ring-frame-solid',
              sidebarCollapsedDotTransition,
            )}
          />
        )}
      </button>
    </Tooltip>
  );
});

/** Resolves CSS transition classes for sidebar labels and collapsed status dots */
export function resolveSidebarTransitionClasses(collapsed: boolean, reduce: boolean) {
  const sidebarLabelTransition = cn(
    'transition-[opacity,transform]',
    reduce
      ? 'duration-0 delay-0'
      : collapsed
        ? 'duration-[90ms] delay-0 ease-out'
        : 'duration-[140ms] delay-[35ms] ease-out',
    collapsed ? 'pointer-events-none -translate-x-1 opacity-0' : 'translate-x-0 opacity-100',
  );
  const sidebarCollapsedDotTransition = cn(
    'pointer-events-none transition-[opacity,transform]',
    reduce
      ? 'duration-0 delay-0'
      : collapsed
        ? 'duration-[130ms] delay-[40ms] ease-out'
        : 'duration-[80ms] delay-0 ease-out',
    collapsed ? 'scale-100 opacity-100' : 'scale-50 opacity-0',
  );
  return { sidebarLabelTransition, sidebarCollapsedDotTransition };
}
