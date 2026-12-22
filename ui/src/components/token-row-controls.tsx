import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import {
  ArrowCounterClockwise,
  ClockCounterClockwise,
  Code,
  DotsThree,
  Trash,
} from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Tooltip } from '@/components/motion/tooltip';
import { RouteColorPicker } from '@/components/route-color-picker';
import { getPopoverMotionProps, resolvePopoverTransformOrigin } from '@/components/ui/overlays';
import type { EntryTokenItem } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

/** Manage floating popover coordinates and outside-click / Escape dismissal. */
export function useFloatingPopover({
  open,
  onClose,
  triggerRef,
  panelRef,
  placement,
  offsetPx,
  strategy,
  ignoreEscapeSelector,
}: {
  open: boolean;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
  panelRef: RefObject<HTMLElement | null>;
  placement: 'bottom-start' | 'bottom-end';
  offsetPx: number;
  strategy?: 'fixed' | 'absolute';
  ignoreEscapeSelector?: string;
}) {
  const [coords, setCoords] = useState<{ x: number; y: number; placement: string } | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !panelRef.current) return;
    const referenceEl = triggerRef.current;
    const floatingEl = panelRef.current;
    const update = () => {
      void computePosition(referenceEl, floatingEl, {
        ...(strategy ? { strategy } : {}),
        placement,
        middleware: [offset(offsetPx), flip({ padding: 12 }), shift({ padding: 12 })],
      }).then(({ x, y, placement: p }) => setCoords({ x, y, placement: p }));
    };
    update();
    return autoUpdate(referenceEl, floatingEl, update);
  }, [open, triggerRef, panelRef, placement, offsetPx, strategy]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target || panelRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      onCloseRef.current();
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (ignoreEscapeSelector && panelRef.current?.querySelector(ignoreEscapeSelector)) return;
        ev.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, triggerRef, panelRef, ignoreEscapeSelector]);

  return [coords, setCoords] as const;
}

/** Render clickable route color dot popover trigger for a token row. */
export function InlineColorBadgePicker({
  entry,
  dotHex,
  disabled,
  open,
  onOpenChange,
  onSelectColor,
}: {
  entry: EntryTokenItem;
  dotHex: string;
  disabled: boolean;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onSelectColor: (hex: string) => void;
}) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useFloatingPopover({
    open,
    onClose: () => onOpenChange(false),
    triggerRef,
    panelRef,
    placement: 'bottom-start',
    offsetPx: 6,
    strategy: 'fixed',
    ignoreEscapeSelector: '.zv-color-popover',
  });

  return (
    <>
      <Tooltip content={t('tokens.row.switchColorTip')} side="top" sideOffset={5}>
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          aria-expanded={open}
          aria-label={t('tokens.row.switchColorAria', { name: entry.name })}
          onClick={() => onOpenChange(!open)}
          className={cn(
            "zv-ghost-icon-btn relative inline-grid size-5 shrink-0 place-items-center rounded-[5px] border-0 bg-transparent transition-colors hover:bg-black/[0.06] dark:hover:bg-white/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer select-none disabled:opacity-50 after:content-[''] after:absolute after:-inset-0.5",
            open && 'bg-black/[0.06] dark:bg-white/[0.08]',
          )}
        >
          <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-full ring-1 ring-black/10 dark:ring-white/15"
            style={{ backgroundColor: dotHex }}
          />
        </button>
      </Tooltip>

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence onExitComplete={() => setCoords(null)}>
            {open && (
              <motion.div
                key="token-color-popover"
                ref={panelRef}
                {...getPopoverMotionProps(reduce, Boolean(coords))}
                style={{
                  position: 'fixed',
                  left: coords ? `${coords.x}px` : 0,
                  top: coords ? `${coords.y}px` : 0,
                  visibility: coords ? 'visible' : 'hidden',
                  transformOrigin: resolvePopoverTransformOrigin(coords?.placement),
                }}
                className="z-50 w-auto max-w-[calc(100vw-24px)] rounded-[10px] border border-border-strong bg-popover px-3 py-2.5 text-popover-foreground shadow-[0_12px_30px_-8px_rgba(15,23,42,0.18)] dark:shadow-[0_14px_34px_-8px_rgba(0,0,0,0.58)]"
              >
                <RouteColorPicker
                  surface="popover"
                  value={entry.color || dotHex}
                  onChange={onSelectColor}
                />
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </>
  );
}

/** Render right-side overflow action menu for a token row. */
export function TokenRowMoreMenu({
  open,
  canDelete,
  onOpenChange,
  onViewSnippet,
  onOpenSnapshots,
  onRotate,
  onDelete,
}: {
  open: boolean;
  canDelete: boolean;
  onOpenChange: (next: boolean) => void;
  onViewSnippet: () => void;
  onOpenSnapshots: () => void;
  onRotate: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useFloatingPopover({
    open,
    onClose: () => onOpenChange(false),
    triggerRef,
    panelRef: menuRef,
    placement: 'bottom-end',
    offsetPx: 5,
    strategy: 'fixed',
  });

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={t('tokens.row.moreActionsAria')}
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        className="zv-ghost-icon-btn grid h-6 w-6 shrink-0 place-items-center rounded-[5px] border-0 bg-transparent text-ink-3 transition-colors hover:bg-black/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 dark:hover:bg-white/[0.08] cursor-pointer"
      >
        <DotsThree weight="bold" className="size-4" />
      </button>

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence onExitComplete={() => setCoords(null)}>
            {open && (
              <motion.div
                key="token-row-more-menu"
                ref={menuRef}
                role="menu"
                {...getPopoverMotionProps(reduce, Boolean(coords))}
                style={{
                  position: 'fixed',
                  left: coords ? `${coords.x}px` : 0,
                  top: coords ? `${coords.y}px` : 0,
                  visibility: coords ? 'visible' : 'hidden',
                  transformOrigin: resolvePopoverTransformOrigin(coords?.placement ?? 'bottom-end'),
                }}
                className="z-50 min-w-44 w-max max-w-[18rem] rounded-[10px] border border-border-strong bg-popover p-1 text-popover-foreground shadow-[0_12px_28px_-8px_rgba(15,23,42,0.2)] dark:shadow-[0_14px_34px_-8px_rgba(0,0,0,0.62)]"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onOpenChange(false);
                    onViewSnippet();
                  }}
                  className="flex w-full items-center gap-2 whitespace-nowrap rounded-[6px] px-2.5 py-1.5 text-left text-[0.75rem] font-medium text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:bg-surface-hover cursor-pointer"
                >
                  <Code className="size-3.5 shrink-0 text-ink-2" />
                  <span>{t('tokens.row.menuViewSnippet')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenSnapshots();
                  }}
                  className="flex w-full items-center gap-2 whitespace-nowrap rounded-[6px] px-2.5 py-1.5 text-left text-[0.75rem] font-medium text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:bg-surface-hover cursor-pointer"
                >
                  <ClockCounterClockwise className="size-3.5 shrink-0 text-ink-2" />
                  <span>{t('tokens.row.menuSnapshots')}</span>
                </button>
                <div className="my-1 h-px bg-border" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onOpenChange(false);
                    onRotate();
                  }}
                  className="flex w-full items-center gap-2 whitespace-nowrap rounded-[6px] px-2.5 py-1.5 text-left text-[0.75rem] font-medium text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:bg-surface-hover cursor-pointer"
                >
                  <ArrowCounterClockwise className="size-3.5 shrink-0 text-ink-2" />
                  <span>{t('tokens.row.menuRotate')}</span>
                </button>
                {canDelete && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onOpenChange(false);
                      onDelete();
                    }}
                    className="flex w-full items-center gap-2 whitespace-nowrap rounded-[6px] px-2.5 py-1.5 text-left text-[0.75rem] font-medium text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:bg-destructive/10 cursor-pointer"
                  >
                    <Trash className="size-3.5 shrink-0" />
                    <span>{t('tokens.row.menuDelete')}</span>
                  </button>
                )}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </>
  );
}
