import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { EASE_OUT, EASE_OUT_CSS, SPRING_LAYOUT } from '@/lib/ease';
import { cn } from '@/lib/utils';

const ZERO_TRANSITION = { duration: 0 } as const;
const COLLAPSE_ENTER = { duration: 0.18, ease: EASE_OUT } as const;
const COLLAPSE_EXIT = { duration: 0.14, ease: EASE_OUT } as const;

export interface SchemeCTabIndicatorProps {
  layoutId: string;
  className?: string;
  'data-tab-indicator'?: string;
}

/** Shared animated bottom underline indicator for Scheme C frameless tab bars */
export function SchemeCTabIndicator({
  layoutId,
  className,
  'data-tab-indicator': dataTabIndicator = 'active',
}: SchemeCTabIndicatorProps) {
  const reduce = useReducedMotion() ?? false;
  return (
    <motion.span
      layoutId={layoutId}
      transition={reduce ? ZERO_TRANSITION : SPRING_LAYOUT}
      aria-hidden="true"
      data-tab-indicator={dataTabIndicator}
      className={cn(
        'pointer-events-none absolute inset-x-0 -bottom-px h-[2px] rounded-t-[2px] bg-[var(--zv-accent-steel)]',
        className,
      )}
    />
  );
}

export interface SlidingSegmentThumbProps {
  layoutId: string;
  className?: string;
}

/** Shared sliding active thumb for non-uniform inline segmented buttons */
export function SlidingSegmentThumb({ layoutId, className }: SlidingSegmentThumbProps) {
  const reduce = useReducedMotion() ?? false;
  return (
    <motion.span
      layoutId={layoutId}
      transition={reduce ? ZERO_TRANSITION : SPRING_LAYOUT}
      aria-hidden="true"
      data-segment-thumb="true"
      className={cn(
        'pointer-events-none absolute inset-0 rounded-[6px] bg-white shadow-[0_1px_2px_rgba(15,23,42,0.08)] dark:bg-[#2b2e36] dark:shadow-none',
        className,
      )}
    />
  );
}

export interface SegmentedIconOption<T extends string> {
  value: T;
  label: string;
  icon: React.ReactNode;
  buttonAttrs?: Record<string, string | undefined>;
}

export interface SegmentedIconSwitchProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: readonly [SegmentedIconOption<T>, SegmentedIconOption<T>, ...SegmentedIconOption<T>[]];
  ariaLabel: string;
  groupAttrs?: Record<string, string | undefined>;
  className?: string;
  buttonClassName?: string;
  thumbClassName?: string;
}

/** Equal-width icon segmented switch with GPU translate3d sliding thumb */
export function SegmentedIconSwitch<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  groupAttrs,
  className,
  buttonClassName,
  thumbClassName,
}: SegmentedIconSwitchProps<T>) {
  const reduce = useReducedMotion() ?? false;
  const count = options.length;
  const activeIndex = Math.max(
    0,
    options.findIndex((opt) => opt.value === value),
  );

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      {...groupAttrs}
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
      className={cn('zv-seg-switch h-7.5', className)}
    >
      <span
        aria-hidden="true"
        data-segment-thumb="true"
        style={{
          width: `calc((100% - 0.25rem) / ${count})`,
          transform: `translate3d(${activeIndex * 100}%, 0, 0)`,
          transition: reduce ? 'none' : `transform 150ms ${EASE_OUT_CSS}`,
        }}
        className={cn('zv-seg-thumb', thumbClassName)}
      />
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            aria-label={opt.label}
            title={opt.label}
            {...opt.buttonAttrs}
            onClick={() => onChange(opt.value)}
            className={cn(
              'relative z-10 inline-flex size-6 cursor-pointer items-center justify-center rounded-[6px] transition-colors duration-150 motion-reduce:transition-none select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35',
              active
                ? 'text-[#0f172a] dark:text-foreground'
                : 'text-[#475569] hover:text-[#0f172a] dark:text-ink-3 dark:hover:text-foreground',
              buttonClassName,
            )}
          >
            {opt.icon}
          </button>
        );
      })}
    </div>
  );
}

export interface CollapsibleSectionBodyProps {
  open: boolean;
  children: React.ReactNode;
  className?: string;
  innerClassName?: string;
}

function CollapsibleBodyPanel(
  props: Omit<CollapsibleSectionBodyProps, 'open'> & { startedOpen: boolean; reduce: boolean },
) {
  const { startedOpen, reduce, className, innerClassName, children } = props;
  const isPresent = useIsPresent();
  const isPresentRef = useRef(isPresent);
  isPresentRef.current = isPresent;
  const skipInitialStartRef = useRef(startedOpen);
  const [settled, setSettled] = useState(startedOpen || reduce);

  useEffect(() => {
    skipInitialStartRef.current = false;
  }, []);
  useEffect(() => {
    if (!isPresent) setSettled(false);
  }, [isPresent]);

  const overflow = isPresent && (reduce || settled) ? 'visible' : 'hidden';
  return (
    <motion.div
      data-collapsible-body="true"
      initial={reduce ? false : { height: 0, opacity: 0 }}
      animate={{
        height: 'auto',
        opacity: 1,
        transition: reduce ? ZERO_TRANSITION : COLLAPSE_ENTER,
      }}
      exit={{ height: 0, opacity: 0, transition: reduce ? ZERO_TRANSITION : COLLAPSE_EXIT }}
      onAnimationStart={() => {
        if (!reduce && !skipInitialStartRef.current) setSettled(false);
      }}
      onAnimationComplete={() => {
        if (isPresentRef.current) setSettled(true);
      }}
      style={{ overflow }}
      className={className}
    >
      {innerClassName ? <div className={innerClassName}>{children}</div> : children}
    </motion.div>
  );
}

/** Smooth height/opacity collapsible sibling body that keeps overflow visible when settled */
export function CollapsibleSectionBody({ open, ...rest }: CollapsibleSectionBodyProps) {
  const reduce = useReducedMotion() ?? false;
  const hasMountedRef = useRef(false);
  useEffect(() => {
    hasMountedRef.current = true;
  }, []);
  return (
    <AnimatePresence initial={false}>
      {open ? (
        <CollapsibleBodyPanel
          key="body"
          startedOpen={!hasMountedRef.current && open}
          reduce={reduce}
          {...rest}
        />
      ) : null}
    </AnimatePresence>
  );
}
