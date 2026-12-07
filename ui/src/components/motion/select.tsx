'use client';
// beui.dev/components/motion/select/default

import { CaretDown, Check } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { MENU_ITEM_CLASS, MenuItemHighlight } from '@/components/motion/menu/menu-item-highlight';
import { EASE_OUT } from '@/lib/ease';
import { type DismissReason, useDismiss } from '@/lib/hooks/use-dismiss';
import { type ListboxRow, useListbox } from '@/lib/hooks/use-listbox';
import { cn } from '@/lib/utils';

const PANEL_OPEN = { duration: 0.145, ease: EASE_OUT } as const;
const PANEL_CLOSE = { duration: 0.105, ease: EASE_OUT } as const;
const INSTANT = { duration: 0 } as const;
const LABEL_IN = { duration: 0.11, ease: EASE_OUT } as const;
const LABEL_OUT = { duration: 0.08, ease: EASE_OUT } as const;
const GAP = 5;

type Placement = 'bottom' | 'top';

interface SelectContextValue {
  value: string | undefined;
  open: boolean;
  /** `instant` skips the unfold: the keyboard asked for it. */
  setOpen: (open: boolean, instant?: boolean) => void;
  select: (value: string, instant?: boolean) => void;
  register: (value: string, label: string, disabled: boolean) => void;
  unregister: (value: string) => void;
  labelFor: (value: string | undefined) => string | undefined;
  rows: ListboxRow[];
  /** Closes the panel; focus inside it returns to the trigger. */
  close: (instant?: boolean) => void;
  /** Whether the latest open or close skips its animation. */
  instant: boolean;
  reduce: boolean;
  triggerId: string;
  listId: string;
  disabled: boolean;
  placement: Placement;
  setPlacement: (p: Placement) => void;
}

const SelectContext = createContext<SelectContextValue | null>(null);

interface ActiveOption {
  activeId: string | undefined;
  glide: boolean;
  setActive: (id: string) => void;
}
const ActiveOptionContext = createContext<ActiveOption>({
  activeId: undefined,
  glide: true,
  setActive: () => {},
});

function useSelectContext(component: string) {
  const ctx = useContext(SelectContext);
  if (!ctx) throw new Error(`${component} must be used within <Select>`);
  return ctx;
}

export interface SelectProps {
  /** The selected value, for controlled use. */
  value?: string;
  /** The initial value when uncontrolled. */
  defaultValue?: string;
  /** Called with the new value when an option is picked. */
  onValueChange?: (value: string) => void;
  /** Controlled open state of the panel. */
  open?: boolean;
  /** Uncontrolled initial open state. Default false. */
  defaultOpen?: boolean;
  /** Fires whenever the panel opens or closes. */
  onOpenChange?: (open: boolean) => void;
  /** Disables the trigger so the panel cannot open. Default: false */
  disabled?: boolean;
  /** Classes merged onto the root element. */
  className?: string;
  children: ReactNode;
}

export function Select({
  value,
  defaultValue,
  onValueChange,
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  disabled = false,
  className,
  children,
}: SelectProps) {
  const reduce = useReducedMotion() ?? false;
  const baseId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const [internal, setInternal] = useState(defaultValue);
  const [labels, setLabels] = useState<Map<string, { label: string; disabled: boolean }>>(
    new Map(),
  );
  const [placement, setPlacement] = useState<Placement>('bottom');
  const [instant, setInstant] = useState(false);

  const controlled = value !== undefined;
  const current = controlled ? value : internal;
  const openControlled = openProp !== undefined;
  const open = openControlled ? openProp : internalOpen;

  const setOpen = useCallback(
    (next: boolean, now = false) => {
      if (next !== open) {
        setInstant(now);
      }
      if (!openControlled) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange, openControlled, open],
  );

  const close = useCallback(
    (now = false) => {
      const trigger = document.getElementById(`${baseId}-trigger`);
      if (rootRef.current?.contains(document.activeElement) && document.activeElement !== trigger)
        trigger?.focus();
      setOpen(false, now);
    },
    [baseId, setOpen],
  );

  const select = useCallback(
    (next: string, now = false) => {
      if (!controlled) setInternal(next);
      onValueChange?.(next);
      close(now);
    },
    [controlled, onValueChange, close],
  );

  const register = useCallback((v: string, label: string, disabled: boolean) => {
    setLabels((m) => {
      const entry = m.get(v);
      if (entry?.label === label && entry.disabled === disabled) return m;
      return new Map(m).set(v, { label, disabled });
    });
  }, []);
  const unregister = useCallback((v: string) => {
    setLabels((m) => {
      if (!m.has(v)) return m;
      const next = new Map(m);
      next.delete(v);
      return next;
    });
  }, []);

  const dismiss = useCallback(
    (reason: DismissReason) => (reason === 'escape' ? close(true) : setOpen(false)),
    [close, setOpen],
  );
  useDismiss(open, dismiss, rootRef);

  const rows = useMemo(
    () =>
      Array.from(labels, ([id, entry]) => ({
        id,
        label: entry.label,
        disabled: entry.disabled,
      })),
    [labels],
  );

  const ctx = useMemo<SelectContextValue>(
    () => ({
      value: current,
      open,
      setOpen,
      select,
      register,
      unregister,
      labelFor: (v) => (v === undefined ? undefined : labels.get(v)?.label),
      rows,
      close,
      instant,
      reduce,
      triggerId: `${baseId}-trigger`,
      listId: `${baseId}-list`,
      disabled,
      placement,
      setPlacement,
    }),
    [
      current,
      open,
      setOpen,
      select,
      register,
      unregister,
      labels,
      rows,
      close,
      instant,
      reduce,
      baseId,
      disabled,
      placement,
    ],
  );

  return (
    <SelectContext.Provider value={ctx}>
      <div ref={rootRef} className={cn('relative', className)}>
        {children}
      </div>
    </SelectContext.Provider>
  );
}

export interface SelectTriggerProps {
  /** Classes merged onto the trigger button. */
  className?: string;
  children: ReactNode;
}

export function SelectTrigger({ className, children }: SelectTriggerProps) {
  const ctx = useSelectContext('SelectTrigger');
  const chevronTransition =
    ctx.instant || ctx.reduce ? INSTANT : ctx.open ? PANEL_OPEN : PANEL_CLOSE;
  return (
    <button
      type="button"
      id={ctx.triggerId}
      disabled={ctx.disabled}
      aria-haspopup="listbox"
      aria-expanded={ctx.open}
      aria-controls={ctx.listId}
      onClick={(event) => ctx.setOpen(!ctx.open, event.detail === 0)}
      onKeyDown={(event) => {
        if (!ctx.open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          ctx.setOpen(true, true);
        }
      }}
      className={cn(
        'relative z-10 flex h-8 w-full items-center justify-between gap-2 rounded-[8px] border border-border-strong bg-card-subtle px-2.5 text-[0.78125rem] text-foreground outline-none transition-colors cursor-pointer',
        'hover:border-ring/40 focus-visible:ring-2 focus-visible:ring-ring/20',
        'disabled:pointer-events-none disabled:opacity-50',
        className,
      )}
    >
      {children}
      <motion.span
        aria-hidden
        initial={false}
        animate={{ rotate: ctx.open ? 180 : 0 }}
        transition={chevronTransition}
        className="shrink-0 text-ink-3"
      >
        <CaretDown className="size-3.5" />
      </motion.span>
    </button>
  );
}

export interface SelectValueProps {
  /** Text shown while nothing is selected. Default: "Select" */
  placeholder?: string;
  /** Classes merged onto the label wrapper. */
  className?: string;
}

export function SelectValue({ placeholder, className }: SelectValueProps) {
  const ctx = useSelectContext('SelectValue');
  const label = ctx.labelFor(ctx.value);
  const text = label ?? placeholder ?? 'Select';
  const still = ctx.instant || ctx.reduce;
  const swap = still ? INSTANT : LABEL_IN;
  return (
    <span className={cn('grid min-w-0 flex-1 overflow-hidden text-left', className)}>
      <AnimatePresence initial={false}>
        <motion.span
          key={text}
          initial={still ? { opacity: 1 } : { opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={
            still
              ? { opacity: 0, transition: INSTANT }
              : { opacity: 0, y: -4, transition: LABEL_OUT }
          }
          transition={swap}
          className={cn(
            'col-start-1 row-start-1 block truncate',
            label ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          {text}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

export interface SelectContentProps {
  /** Classes merged onto the options panel. */
  className?: string;
  children: ReactNode;
}

export function SelectContent({ className, children }: SelectContentProps) {
  const ctx = useSelectContext('SelectContent');
  const panelRef = useRef<HTMLDivElement>(null);
  const { open, instant, reduce, setPlacement } = ctx;
  const { activeId, onKeyDown, moveTo } = useListbox({
    open,
    rows: ctx.rows,
    selected: ctx.value,
    list: panelRef,
  });
  const [glide, setGlide] = useState(true);
  const active = useMemo<ActiveOption>(
    () => ({ activeId, glide, setActive: moveTo }),
    [activeId, glide, moveTo],
  );

  // 保持选项子节点常驻以供 SelectValue 读取标签，收起动画完成后再折叠外盒占位
  const [exiting, setExiting] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open && !instant && !reduce) setExiting(true);
    else setExiting(false);
  }
  const present = open || exiting;

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = document.getElementById(ctx.triggerId);
    const node = panelRef.current;
    if (!trigger || !node) return;
    const updatePlacement = () => {
      const rect = trigger.getBoundingClientRect();
      const h = node.offsetHeight;
      const below = window.innerHeight - rect.bottom;
      const above = rect.top;
      setPlacement(below < h + 16 && above > below ? 'top' : 'bottom');
    };
    updatePlacement();
    const observer = new ResizeObserver(updatePlacement);
    observer.observe(node);
    return () => observer.disconnect();
  }, [open, ctx.triggerId, setPlacement]);

  const isTop = ctx.placement === 'top';
  const hiddenState = reduce
    ? { opacity: 0, scale: 1, y: 0 }
    : { opacity: 0, scale: 0.97, y: isTop ? 4 : -4 };
  const panelTransition = instant || reduce ? INSTANT : open ? PANEL_OPEN : PANEL_CLOSE;

  return (
    <motion.div
      ref={panelRef}
      id={ctx.listId}
      role="listbox"
      aria-labelledby={ctx.triggerId}
      aria-hidden={!open}
      inert={!open}
      initial={false}
      animate={open ? { opacity: 1, scale: 1, y: 0 } : hiddenState}
      transition={panelTransition}
      onAnimationComplete={() => {
        if (!open) setExiting(false);
      }}
      onKeyDown={(event) => {
        setGlide(false);
        if (event.key === 'Tab') ctx.close(true);
        else onKeyDown(event);
      }}
      onPointerMove={(event) => {
        if (event.pointerType !== 'touch') setGlide(true);
      }}
      style={{
        visibility: present ? undefined : 'hidden',
        maxHeight: present ? undefined : 0,
        borderWidth: present ? undefined : 0,
        pointerEvents: open ? 'auto' : 'none',
        marginTop: isTop ? 0 : GAP,
        marginBottom: isTop ? GAP : 0,
      }}
      className={cn(
        'absolute left-0 z-50 min-w-[max(100%,8.5rem)] w-max max-w-[20rem] overflow-hidden rounded-[10px] border border-border-strong bg-popover text-popover-foreground shadow-[0_10px_28px_-8px_rgb(0_0_0/0.2)]',
        isTop ? 'bottom-full origin-bottom' : 'top-full origin-top',
        className,
      )}
    >
      <ActiveOptionContext.Provider value={active}>
        <div className="p-1">{children}</div>
      </ActiveOptionContext.Provider>
    </motion.div>
  );
}

export interface SelectItemProps {
  /** Value reported when this option is picked. */
  value: string;
  /** Prevents picking this option. Default: false */
  disabled?: boolean;
  /** Classes merged onto the option button. */
  className?: string;
  children: ReactNode;
}

export function SelectItem({ value, disabled = false, className, children }: SelectItemProps) {
  const ctx = useSelectContext('SelectItem');
  const { activeId, glide, setActive } = useContext(ActiveOptionContext);
  const selected = ctx.value === value;
  const active = activeId === value;
  const label = typeof children === 'string' ? children : value;

  useLayoutEffect(() => {
    ctx.register(value, label, disabled);
  }, [ctx.register, value, label, disabled]);
  useLayoutEffect(() => () => ctx.unregister(value), [ctx.unregister, value]);

  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      disabled={disabled}
      tabIndex={active ? 0 : -1}
      data-listbox-id={value}
      onPointerMove={(event) => {
        if (event.pointerType !== 'touch' && !disabled && !active) setActive(value);
      }}
      onClick={(event) => ctx.select(value, event.detail === 0)}
      className={cn(
        MENU_ITEM_CLASS,
        'h-8 justify-between gap-3 rounded-[6px] px-2.5 text-[0.78125rem] text-foreground whitespace-nowrap',
        'disabled:pointer-events-none disabled:opacity-50',
        className,
      )}
    >
      {active && !disabled ? (
        <MenuItemHighlight
          layoutId={`${ctx.listId}-highlight`}
          reduce={ctx.reduce}
          instant={!glide}
        />
      ) : null}
      <span className="flex min-w-0 flex-1 items-center gap-2 whitespace-nowrap">{children}</span>
      <span className="inline-flex size-4 shrink-0 items-center justify-center">
        {selected ? <Check aria-hidden="true" className="size-3.5 text-foreground" /> : null}
      </span>
    </button>
  );
}
