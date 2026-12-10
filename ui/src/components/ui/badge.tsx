import { cva, type VariantProps } from 'class-variance-authority';
import type * as React from 'react';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-md border px-1.5 py-0.5 text-[0.6875rem] font-medium leading-snug transition-colors select-none',
  {
    variants: {
      variant: {
        default: 'border-border-strong/70 bg-foreground/8 text-foreground',
        secondary: 'border-border bg-secondary text-secondary-foreground',
        outline: 'border-border text-muted-foreground bg-transparent',
        success:
          'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/14 dark:text-emerald-300',
        warning:
          'border-amber-500/25 bg-amber-500/10 text-amber-800 dark:bg-amber-500/14 dark:text-amber-300',
        blocked:
          'border-orange-500/30 bg-orange-500/10 text-orange-700 dark:border-orange-400/30 dark:bg-orange-500/16 dark:text-orange-300',
        danger: 'border-red-500/25 bg-red-500/10 text-red-700 dark:bg-red-500/16 dark:text-red-300',
        info: 'border-teal-600/25 bg-teal-600/10 text-teal-800 dark:border-teal-400/25 dark:bg-teal-400/12 dark:text-teal-300',
      },
    },
    defaultVariants: {
      variant: 'secondary',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {
  dot?: boolean;
}

export function Badge({ className, variant, dot, children, ...props }: BadgeProps) {
  return (
    <div className={cn(badgeVariants({ variant }), className)} {...props}>
      {dot && (
        <span
          className={cn(
            'size-1.5 rounded-full shrink-0',
            variant === 'success' && 'bg-emerald-500',
            variant === 'warning' && 'bg-amber-500',
            variant === 'blocked' && 'bg-orange-500',
            variant === 'danger' && 'bg-red-500',
            variant === 'info' && 'bg-accent-indicator',
            variant === 'default' && 'bg-foreground',
            (!variant || variant === 'secondary' || variant === 'outline') && 'bg-muted-foreground',
          )}
        />
      )}
      {children}
    </div>
  );
}
