import { Check, Minus } from '@phosphor-icons/react';
import * as CheckboxPrimitive from '@radix-ui/react-checkbox';
import type * as React from 'react';
import { cn } from '@/lib/utils';

export type TriStateChecked = boolean | 'indeterminate';

export interface TriStateCheckboxProps
  extends Omit<
    React.ComponentPropsWithoutRef<typeof CheckboxPrimitive.Root>,
    'checked' | 'onCheckedChange'
  > {
  checked: TriStateChecked;
  onCheckedChange: () => void;
}

/** Accessible tri-state checkbox supporting unchecked, indeterminate, and checked states */
export function TriStateCheckbox({
  checked,
  onCheckedChange,
  onClick,
  className,
  ...props
}: TriStateCheckboxProps) {
  return (
    <CheckboxPrimitive.Root
      checked={checked}
      onClick={(event) => {
        event.stopPropagation();
        onClick?.(event);
      }}
      onCheckedChange={() => onCheckedChange()}
      className={cn(
        'peer inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-[4px] border-[1.5px] border-ink-3/70 bg-card transition-colors hover:border-foreground/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground data-[state=indeterminate]:border-primary data-[state=indeterminate]:bg-primary data-[state=indeterminate]:text-primary-foreground dark:border-ink-3/80 dark:hover:border-foreground/80',
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator className="flex items-center justify-center text-current">
        {checked === 'indeterminate' ? (
          <Minus weight="bold" className="h-3 w-3" aria-hidden="true" />
        ) : (
          <Check weight="bold" className="h-3 w-3" aria-hidden="true" />
        )}
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}
