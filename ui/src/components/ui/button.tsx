import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import * as React from 'react';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'press zv-focus-ring inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-medium disabled:pointer-events-none disabled:opacity-45 cursor-pointer select-none',
  {
    variants: {
      variant: {
        default: 'zv-btn-primary shadow-none',
        destructive:
          'border border-destructive/25 bg-destructive/10 text-destructive hover:bg-destructive hover:text-destructive-foreground',
        outline: 'zv-control-flat border shadow-none',
        secondary: 'zv-control-flat border shadow-none',
        ghost: 'text-ink-2 hover:bg-surface-hover hover:text-foreground',
        link: 'text-foreground underline-offset-4 hover:underline',
      },
      size: {
        default: 'h-8 px-3 text-[13px]',
        xs: 'h-6.5 px-2.5 text-[11.5px] gap-1',
        sm: 'h-[1.875rem] px-3 text-[13px]',
        lg: 'h-9 px-4 text-[13px]',
        icon: 'size-7',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return (
      <Comp className={cn(buttonVariants({ variant, size, className }))} ref={ref} {...props} />
    );
  },
);
Button.displayName = 'Button';
