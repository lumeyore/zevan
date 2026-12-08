import { Info } from '@phosphor-icons/react';
import type React from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import { cn } from '@/lib/utils';

export interface InfoTooltipProps {
  // Tooltip content
  content: React.ReactNode;
  // Accessible button label
  ariaLabel: string;
  // Tooltip placement side
  side?: 'top' | 'right' | 'bottom' | 'left';
  // Offset between tooltip and trigger
  sideOffset?: number;
  // Stop click and key event propagation
  stopPropagation?: boolean;
  // Disable window drag region flag
  noDrag?: boolean;
  // Extra class name for trigger button
  className?: string;
}

/** Render unified circular info tooltip trigger icon */
export function InfoTooltip({
  content,
  ariaLabel,
  side = 'top',
  sideOffset = 6,
  stopPropagation = false,
  noDrag = false,
  className,
}: InfoTooltipProps) {
  return (
    <Tooltip content={content} side={side} sideOffset={sideOffset}>
      <button
        type="button"
        aria-label={ariaLabel}
        data-tauri-no-drag={noDrag ? '' : undefined}
        onClick={stopPropagation ? (e) => e.stopPropagation() : undefined}
        onKeyDown={stopPropagation ? (e) => e.stopPropagation() : undefined}
        className={cn(
          "relative inline-flex size-4 shrink-0 items-center justify-center rounded-[6px] text-ink-3 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-help after:content-[''] after:absolute after:-inset-2",
          className,
        )}
      >
        <Info className="size-3.5" />
      </button>
    </Tooltip>
  );
}
