import { Info } from '@phosphor-icons/react';
import type React from 'react';
import { useState } from 'react';
import { Tooltip, type TooltipAlign } from '@/components/motion/tooltip';
import { cn } from '@/lib/utils';

export interface InfoTooltipProps {
  // Tooltip content
  content: React.ReactNode;
  // Accessible button label
  ariaLabel: string;
  // Tooltip placement side
  side?: 'top' | 'right' | 'bottom' | 'left';
  // Alignment along the chosen side
  align?: TooltipAlign;
  // Offset between tooltip and trigger
  sideOffset?: number;
  // Stop click and activation key event propagation
  stopPropagation?: boolean;
  // Disable window drag region flag
  noDrag?: boolean;
  // Extra class name for trigger button
  className?: string;
}

/** Render unified circular info tooltip trigger icon with hover and click-to-pin support */
export function InfoTooltip({
  content,
  ariaLabel,
  side = 'top',
  align,
  sideOffset = 6,
  stopPropagation = false,
  noDrag = false,
  className,
}: InfoTooltipProps) {
  const [open, setOpen] = useState(false);

  return (
    <Tooltip
      content={content}
      side={side}
      align={align}
      sideOffset={sideOffset}
      toggleOnClick
      onOpenChange={setOpen}
    >
      <button
        type="button"
        aria-label={ariaLabel}
        aria-expanded={open}
        data-tauri-no-drag={noDrag ? '' : undefined}
        onClick={stopPropagation ? (e) => e.stopPropagation() : undefined}
        onKeyDown={
          stopPropagation
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation();
                }
              }
            : undefined
        }
        className={cn(
          "relative inline-flex size-4 shrink-0 items-center justify-center rounded-[6px] text-ink-3 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-2",
          open && 'text-foreground',
          className,
        )}
      >
        <Info className="size-3.5" />
      </button>
    </Tooltip>
  );
}
