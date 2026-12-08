import { motion } from 'motion/react';
import type React from 'react';
import { memo } from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import type { NavTab } from '@/components/zevan-glyph';
import { SPRING_LAYOUT } from '@/lib/ease';
import { cn } from '@/lib/utils';

export interface NavGroupItem {
  // Navigation route key
  key: NavTab;
  // Display label
  title: string;
  // Icon component
  icon: React.ElementType;
  // Whether to always use crisp outline stroke
  strokeOnly?: boolean;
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
  reduce: boolean;
  modKeyLabel: string;
  sidebarLabelTransition: string;
  sidebarCollapsedDotTransition: string;
  onSelect: (key: NavTab) => void;
  onPreload?: (key: NavTab) => void;
}

/** Standalone sidebar nav button using pure CSS hover to avoid root and page re-renders */
export const SidebarNavButton = memo(function SidebarNavButton({
  item,
  active,
  sidebarCollapsed,
  reduce,
  modKeyLabel,
  sidebarLabelTransition,
  sidebarCollapsedDotTransition,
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
        type="button"
        title={!sidebarCollapsed ? item.title : undefined}
        aria-label={sidebarCollapsed ? `${item.title} (${shortcutHint})` : undefined}
        onClick={() => onSelect(item.key)}
        onPointerDown={() => onPreload?.(item.key)}
        onMouseEnter={() => onPreload?.(item.key)}
        onFocus={() => onPreload?.(item.key)}
        className={cn(
          'press group relative flex h-[34px] w-full shrink-0 items-center gap-[9px] overflow-hidden rounded-[8px] pl-3 pr-2.5 text-[0.8125rem] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35 cursor-pointer',
          active
            ? 'font-semibold text-foreground'
            : 'font-medium text-ink-2 hover:bg-sidebar-hover hover:text-foreground',
        )}
      >
        {active && (
          <motion.span
            layoutId="zevan-nav-active"
            transition={reduce ? { duration: 0 } : SPRING_LAYOUT}
            className="pointer-events-none absolute inset-0 z-10 rounded-[8px] bg-sidebar-active shadow-[var(--nav-shadow)]"
          />
        )}

        <IconComp
          weight={item.strokeOnly ? (active ? 'bold' : 'regular') : active ? 'fill' : 'regular'}
          className={cn(
            'relative z-20 size-4 shrink-0 transition-opacity',
            active ? 'opacity-100 text-foreground' : 'opacity-72 group-hover:opacity-100',
          )}
        />

        <span
          aria-hidden={sidebarCollapsed}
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
              <span className="text-[0.71875rem] leading-none font-medium tabular-nums text-ink-3">
                {item.count}
              </span>
            )}
          </span>
        </span>

        {item.amberDot && (
          <span
            aria-hidden="true"
            className={cn(
              'absolute top-1.5 left-[1.625rem] z-30 size-[6px] rounded-full bg-amber-500 ring-2 ring-frame',
              sidebarCollapsedDotTransition,
            )}
          />
        )}
      </button>
    </Tooltip>
  );
});
