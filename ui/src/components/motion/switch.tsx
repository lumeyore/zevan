'use client';
// beui.dev/components/motion/switch

import { animate, motion, useReducedMotion } from 'motion/react';
import { useEffect, useId, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

// 水平滑动弹簧参数
const THUMB_SPRING = { type: 'spring', stiffness: 700, damping: 38, mass: 1 } as const;

export interface SwitchProps {
  /** Whether the switch is on. */
  checked: boolean;
  /** Called with the new state when the switch is toggled. */
  onCheckedChange: (checked: boolean) => void;
  /** Dims the switch and stops it from toggling. */
  disabled?: boolean;
  /** Visible text beside the switch, also its accessible name. */
  label?: string;
  /** Accessible name when there is no visible `label`. */
  ariaLabel?: string;
  /** Classes merged onto the root element. */
  className?: string;
}

export function Switch({
  checked,
  onCheckedChange,
  disabled,
  label,
  ariaLabel,
  className,
}: SwitchProps) {
  const id = useId();
  const thumbRef = useRef<HTMLSpanElement>(null);
  const reduce = useReducedMotion();
  const [isPressed, setIsPressed] = useState(false);

  // Disabled shake feedback when pressed.
  useEffect(() => {
    if (!thumbRef.current || reduce) return;
    if (disabled && isPressed) {
      animate(thumbRef.current, { x: [0, -2, 2, -1, 0] }, { delay: 0.2, duration: 0.6 });
    }
  }, [disabled, isPressed, reduce]);

  const squish = !disabled && isPressed && !reduce;
  const thumbTransition = reduce ? { duration: 0 } : THUMB_SPRING;

  return (
    <span className={cn('inline-flex items-center gap-3', className)}>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          onCheckedChange(!checked);
        }}
        onPointerDown={() => setIsPressed(true)}
        onPointerUp={() => setIsPressed(false)}
        onPointerLeave={() => setIsPressed(false)}
        data-state={checked ? 'checked' : 'unchecked'}
        className={cn(
          'group peer inline-flex h-7 w-12 shrink-0 cursor-pointer items-center justify-start px-1 rounded-full outline-none transition-colors duration-200',
          'focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
          'disabled:cursor-not-allowed disabled:opacity-60',
          checked ? 'bg-primary' : 'bg-muted-foreground/60',
        )}
      >
        <motion.span
          initial={false}
          animate={{ x: checked ? '100%' : '0%' }}
          transition={thumbTransition}
          className="pointer-events-none block h-5 w-5"
        >
          <motion.span
            ref={thumbRef}
            initial={false}
            animate={{ scale: squish ? 0.9 : 1 }}
            transition={thumbTransition}
            className="block h-5 w-5 rounded-full bg-background shadow-md"
          />
        </motion.span>
      </button>
      {label ? (
        <label htmlFor={id} className="cursor-pointer text-sm text-foreground">
          {label}
        </label>
      ) : null}
    </span>
  );
}
