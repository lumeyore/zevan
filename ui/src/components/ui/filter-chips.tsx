import { cn } from '@/lib/utils';

export type FilterChipIdleVariant = 'neutral' | 'subtle' | 'dashed';

/** Flat tray hosting single-select segmented filter buttons. */
export const FILTER_SEGMENT_TRAY_CLS = 'zv-filter-tray';

const FILTER_SEGMENT_ITEM_BASE_CLS = 'zv-filter-seg-item';

const FILTER_SEGMENT_ITEM_ACTIVE_CLS = 'zv-filter-seg-active';

const FILTER_SEGMENT_ITEM_IDLE_CLS = 'zv-filter-seg-idle';

const FILTER_CHIP_BASE_CLS = 'zv-filter-chip';

const FILTER_CHIP_ACTIVE_CLS = 'zv-control-flat-active font-medium';

const FILTER_CHIP_IDLE_CLS = 'zv-control-flat';

const FILTER_CHIP_IDLE_VARIANTS: Record<FilterChipIdleVariant, string> = {
  neutral: FILTER_CHIP_IDLE_CLS,
  subtle: FILTER_CHIP_IDLE_CLS,
  dashed:
    'border-dashed border-border-strong bg-transparent font-medium text-ink-3 hover:border-foreground/40 hover:text-foreground',
};

/** Returns unified class names for an item inside a soft segmented filter tray. */
export function getFilterSegmentItemClass(active: boolean, className?: string): string {
  return cn(
    FILTER_SEGMENT_ITEM_BASE_CLS,
    active ? FILTER_SEGMENT_ITEM_ACTIVE_CLS : FILTER_SEGMENT_ITEM_IDLE_CLS,
    className,
  );
}

/** Returns unified class names for standalone single- or multi-select filter chips. */
export function getFilterChipClass(
  active: boolean,
  options?: { idleVariant?: FilterChipIdleVariant; className?: string },
): string {
  const idleClass = FILTER_CHIP_IDLE_VARIANTS[options?.idleVariant ?? 'neutral'];
  return cn(FILTER_CHIP_BASE_CLS, active ? FILTER_CHIP_ACTIVE_CLS : idleClass, options?.className);
}
