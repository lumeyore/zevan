import { DotsThree } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type React from 'react';
import { type ReactNode, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  DialogPortalContainerContext,
  getPopoverMotionProps,
  resolvePopoverTransformOrigin,
} from '@/components/ui/overlays';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { useWindowReposition } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export interface SkillRowActionItem {
  /** Optional stable identifier; falls back to item index when omitted. */
  id?: string;
  /** Visible action label inside the dropdown menu. */
  label: string;
  /** Optional leading icon rendered at 14px beside the label. */
  icon?: ReactNode;
  /** Invoked after closing the menu when an enabled item is selected. */
  onClick: () => void;
  /** Applies destructive red text and hover surface tokens. */
  danger?: boolean;
  /** Renders a 1px hairline divider immediately above this item. */
  dividerBefore?: boolean;
  /** Disables interaction and skips keyboard focus movement. */
  disabled?: boolean;
}

export interface SkillRowActionsMenuProps {
  /** Ordered menu actions rendered inside the dropdown menu. */
  items: readonly SkillRowActionItem[];
  /** Accessible label for the `···` trigger button. Defaults to localized `skills.actions.more`. */
  ariaLabel?: string;
  /** Disables opening the menu. */
  disabled?: boolean;
  /** Stops click/pointer/keyboard events from bubbling to parent clickable rows. Defaults to `true`. */
  stopPropagation?: boolean;
  /** Horizontal alignment of the dropdown panel relative to the trigger button. Defaults to `'end'`. */
  align?: 'start' | 'end';
  /** Extra utility classes merged onto the `···` trigger button. */
  triggerClassName?: string;
  /** Extra utility classes merged onto the floating menu panel. */
  menuClassName?: string;
}

export interface RowActionsMenuLayout {
  left: number;
  top: number;
  maxHeight: number;
  placement: string;
  transformOrigin: string;
}

const DEFAULT_MENU_WIDTH_PX = 188;
const MAX_MENU_WIDTH_PX = 288;
const MENU_ESTIMATED_HEIGHT_PX = 240;
const MENU_GAP_PX = 5;
const VIEWPORT_PADDING_PX = 8;

/** Computes viewport-clamped fixed coordinates and flip placement for `SkillRowActionsMenu`. */
export function computeRowActionsMenuLayout(
  triggerRect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'>,
  viewport: { width: number; height: number },
  align: 'start' | 'end' = 'end',
  menuSize: { width?: number; height?: number } = {},
): RowActionsMenuLayout {
  const rawWidth = menuSize.width ?? DEFAULT_MENU_WIDTH_PX;
  const width = Math.min(
    MAX_MENU_WIDTH_PX,
    Math.max(152, Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : DEFAULT_MENU_WIDTH_PX),
  );
  const rawHeight = menuSize.height ?? MENU_ESTIMATED_HEIGHT_PX;
  const estHeight = Math.max(
    44,
    Math.min(
      MENU_ESTIMATED_HEIGHT_PX,
      Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : MENU_ESTIMATED_HEIGHT_PX,
    ),
  );

  const rawLeft = align === 'start' ? triggerRect.left : triggerRect.right - width;
  const maxLeft = Math.max(VIEWPORT_PADDING_PX, viewport.width - width - VIEWPORT_PADDING_PX);
  const left = Math.max(VIEWPORT_PADDING_PX, Math.min(rawLeft, maxLeft));

  const spaceBelow = viewport.height - triggerRect.bottom - MENU_GAP_PX - VIEWPORT_PADDING_PX;
  const spaceAbove = triggerRect.top - MENU_GAP_PX - VIEWPORT_PADDING_PX;
  const openAbove = spaceBelow < Math.min(estHeight, 160) && spaceAbove > spaceBelow;
  const maxHeight = Math.max(
    88,
    Math.min(MENU_ESTIMATED_HEIGHT_PX, openAbove ? spaceAbove : spaceBelow),
  );
  const renderedHeight = Math.min(estHeight, maxHeight);
  const top = openAbove
    ? Math.max(VIEWPORT_PADDING_PX, triggerRect.top - MENU_GAP_PX - renderedHeight)
    : Math.min(
        Math.max(VIEWPORT_PADDING_PX, triggerRect.bottom + MENU_GAP_PX),
        Math.max(VIEWPORT_PADDING_PX, viewport.height - renderedHeight - VIEWPORT_PADDING_PX),
      );
  const placement = `${openAbove ? 'top' : 'bottom'}-${align}` as RowActionsMenuLayout['placement'];
  return {
    left,
    top,
    maxHeight,
    placement,
    transformOrigin: resolvePopoverTransformOrigin(placement),
  };
}

/** Shared `···` More Actions dropdown menu used across Local Skills, Project Skills, and Install Targets rows. */
export function SkillRowActionsMenu({
  items,
  ariaLabel,
  disabled = false,
  stopPropagation = true,
  align = 'end',
  triggerClassName,
  menuClassName,
}: SkillRowActionsMenuProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const portalContainer = useContext(DialogPortalContainerContext);
  const menuId = useId();

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const focusFirstOnOpenRef = useRef(false);

  const [open, setOpen] = useState(false);
  const [layout, setLayout] = useState<RowActionsMenuLayout | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const triggerRect = trigger.getBoundingClientRect();
    const rawMenuRect = menuRef.current?.getBoundingClientRect();
    const measuredWidth =
      rawMenuRect && rawMenuRect.width > 0 && rawMenuRect.width <= MAX_MENU_WIDTH_PX
        ? rawMenuRect.width
        : undefined;
    const measuredHeight =
      rawMenuRect && rawMenuRect.height > 0 && rawMenuRect.height <= MENU_ESTIMATED_HEIGHT_PX
        ? rawMenuRect.height
        : undefined;
    const viewport = {
      width: Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1280,
      height:
        Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : 800,
    };
    setLayout(
      computeRowActionsMenuLayout(triggerRect, viewport, align, {
        width: measuredWidth,
        height: measuredHeight,
      }),
    );
  }, [align]);

  useWindowReposition(open, updatePosition);

  useEffect(() => {
    if (!open) return;
    const shouldFocusFirst = focusFirstOnOpenRef.current;
    focusFirstOnOpenRef.current = false;
    const runFocus = () => {
      if (shouldFocusFirst) {
        const firstEnabled = itemRefs.current.find((el) => el && !el.disabled);
        if (firstEnabled) {
          firstEnabled.focus({ preventScroll: true });
          return;
        }
      }
      menuRef.current?.focus({ preventScroll: true });
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const frame = window.requestAnimationFrame(runFocus);
      return () => window.cancelAnimationFrame(frame);
    }
    const timer = setTimeout(runFocus, 0);
    return () => clearTimeout(timer);
  }, [open]);

  const handleDismiss = useCallback((reason: 'escape' | 'pointer' | 'focus') => {
    setOpen(false);
    if (reason === 'escape') {
      triggerRef.current?.focus();
    }
  }, []);

  useDismiss(open, handleDismiss, menuRef, {
    behavior: 'consume',
    ignore: (target) => Boolean(triggerRef.current?.contains(target)),
  });

  if (items.length === 0) {
    return null;
  }

  const resolvedAriaLabel = ariaLabel ?? t('skills.actions.more');

  const stopIfNeeded = (event: React.SyntheticEvent) => {
    if (stopPropagation) {
      event.stopPropagation();
    }
  };

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (stopPropagation && event.key !== 'Escape') {
      event.stopPropagation();
    }
    if (disabled) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusFirstOnOpenRef.current = true;
      setOpen(true);
    } else if (event.key === 'Enter' || event.key === ' ') {
      focusFirstOnOpenRef.current = true;
    }
  };

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (stopPropagation && event.key !== 'Escape') {
      event.stopPropagation();
    }
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }
    const enabled = itemRefs.current.filter((el): el is HTMLButtonElement =>
      Boolean(el && !el.disabled),
    );
    if (enabled.length === 0) return;

    const currentIndex = enabled.indexOf(document.activeElement as HTMLButtonElement);
    const delta = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (delta !== 0) {
      event.preventDefault();
      const nextIndex =
        currentIndex < 0
          ? delta > 0
            ? 0
            : enabled.length - 1
          : (currentIndex + delta + enabled.length) % enabled.length;
      enabled[nextIndex]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      enabled[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      enabled[enabled.length - 1]?.focus();
    }
  };

  const renderMenu = () => {
    if (typeof document === 'undefined') return null;
    const mountHost = portalContainer ?? document.body;
    const motionProps = getPopoverMotionProps(reduce, Boolean(layout));

    return createPortal(
      <AnimatePresence
        onExitComplete={() => {
          if (!openRef.current) setLayout(null);
        }}
      >
        {open ? (
          <motion.div
            key="skill-row-actions-menu"
            ref={menuRef}
            id={menuId}
            role="menu"
            tabIndex={-1}
            aria-label={resolvedAriaLabel}
            data-skill-row-actions-menu="true"
            {...motionProps}
            onClick={stopIfNeeded}
            onPointerDown={stopIfNeeded}
            onMouseDown={stopIfNeeded}
            onKeyDown={handleMenuKeyDown}
            style={{
              position: 'fixed',
              left: layout ? `${layout.left}px` : 0,
              top: layout ? `${layout.top}px` : 0,
              maxHeight: layout ? `${layout.maxHeight}px` : undefined,
              visibility: layout ? 'visible' : 'hidden',
              transformOrigin: layout?.transformOrigin ?? 'top right',
              zIndex: 70,
            }}
            className={cn(
              'min-w-[11rem] w-max max-w-[18rem] overflow-y-auto rounded-[10px] border border-border-strong/90 bg-popover p-1 text-popover-foreground shadow-[0_12px_28px_-8px_rgba(15,23,42,0.2)] dark:shadow-[0_14px_34px_-8px_rgba(0,0,0,0.62)] focus:outline-none',
              menuClassName,
            )}
          >
            {items.map((item, idx) => {
              const itemKey = item.id ?? `${idx}-${item.label}`;
              return (
                <div key={itemKey}>
                  {item.dividerBefore ? (
                    <div role="separator" className="-mx-1 my-1 h-px bg-border" />
                  ) : null}
                  <button
                    ref={(node) => {
                      itemRefs.current[idx] = node;
                    }}
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    disabled={item.disabled}
                    data-skill-action-item={item.id ?? String(idx)}
                    data-danger={item.danger ? 'true' : undefined}
                    onClick={(event) => {
                      stopIfNeeded(event);
                      if (item.disabled) return;
                      setOpen(false);
                      item.onClick();
                    }}
                    className={cn(
                      'flex w-full items-center gap-2 whitespace-nowrap rounded-[6px] px-2.5 py-1.5 text-left text-[0.75rem] font-medium transition-colors focus-visible:outline-none',
                      item.disabled
                        ? 'pointer-events-none opacity-45 cursor-default'
                        : 'cursor-pointer',
                      item.danger
                        ? 'text-destructive hover:bg-destructive/10 focus-visible:bg-destructive/10'
                        : 'text-foreground hover:bg-surface-hover focus-visible:bg-surface-hover',
                    )}
                  >
                    {item.icon ? (
                      <span
                        aria-hidden="true"
                        className={cn(
                          'inline-flex size-3.5 shrink-0 items-center justify-center [&>svg]:size-3.5',
                          item.danger ? 'text-destructive' : 'text-ink-2',
                        )}
                      >
                        {item.icon}
                      </span>
                    ) : null}
                    <span className="truncate">{item.label}</span>
                  </button>
                </div>
              );
            })}
          </motion.div>
        ) : null}
      </AnimatePresence>,
      mountHost,
    );
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={resolvedAriaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-skill-row-actions-trigger="true"
        onPointerDown={stopIfNeeded}
        onMouseDown={stopIfNeeded}
        onClick={(event) => {
          stopIfNeeded(event);
          if (disabled) return;
          setOpen((prev) => !prev);
        }}
        onKeyDown={handleTriggerKeyDown}
        className={cn(
          'zv-ghost-icon-btn inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-45',
          triggerClassName,
        )}
      >
        <DotsThree weight="bold" className="size-4" />
      </button>

      {renderMenu()}
    </>
  );
}
