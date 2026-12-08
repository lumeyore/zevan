import { Check, Copy } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';

export interface CopyStateIconProps {
  // Transient copied state flag
  copied: boolean;
  // Icon container size class name
  className?: string;
  // Extra class name for copy icon
  copyClassName?: string;
  // Extra class name for copied check icon
  checkClassName?: string;
}

/** Render copy state icon toggle with subtle fade-scale transition */
export function CopyStateIcon({
  copied,
  className = 'size-3',
  copyClassName,
  checkClassName,
}: CopyStateIconProps) {
  return (
    <span
      aria-hidden="true"
      data-copy-state={copied ? 'copied' : 'idle'}
      className={cn('relative inline-grid shrink-0 place-items-center', className)}
    >
      <Copy
        className={cn(
          'col-start-1 row-start-1 size-full transition-[opacity,transform] duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
          copied ? 'scale-75 opacity-0' : 'scale-100 opacity-100',
          copyClassName,
        )}
      />
      <Check
        weight="bold"
        className={cn(
          'col-start-1 row-start-1 size-full transition-[opacity,transform] duration-150 ease-[var(--ease-out)] motion-reduce:transition-none',
          copied ? 'scale-100 opacity-100' : 'scale-75 opacity-0',
          checkClassName,
        )}
      />
    </span>
  );
}
