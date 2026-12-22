'use client';
// beui.dev/components/motion/tabs

import { CaretLeft, CaretRight } from '@phosphor-icons/react';
import { motion, useReducedMotion } from 'motion/react';
import {
  type ButtonHTMLAttributes,
  createContext,
  type HTMLAttributes,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { EASE_OUT_CSS, SPRING_SWAP } from '@/lib/ease';
import { useMessages } from '@/lib/i18n';
import { cn } from '@/lib/utils';

/** English defaults. Override per instance with `labels`, or app-wide with `LocaleProvider`. */
export const tabsMessages = {
  scrollLeft: 'Scroll tabs left',
  scrollRight: 'Scroll tabs right',
};

export type TabsMessages = typeof tabsMessages;

type Variant = 'pill' | 'underline' | 'segment';
/** Whether trigger icons show on every tab or only on the selected one. */
type IconDisplay = 'always' | 'selected';

type Ctx = {
  value: string;
  setValue: (v: string) => void;
  variant: Variant;
  icons: IconDisplay;
  tabElementsRef: MutableRefObject<Map<string, HTMLButtonElement>>;
  registerTabElement: (value: string, el: HTMLButtonElement | null) => void;
  activeIndicatorClassName?: string;
  registerIndicatorClass: (value: string, className?: string) => void;
  tabStop: string | null;
  registerTab: (value: string, disabled: boolean) => void;
  unregisterTab: (value: string) => void;
  panels: ReadonlySet<string>;
  registerPanel: (value: string) => void;
  unregisterPanel: (value: string) => void;
  tabId: (value: string) => string;
  panelId: (value: string) => string;
  t: (key: keyof TabsMessages) => string;
};

const TabsCtx = createContext<Ctx | null>(null);

function useTabs() {
  const ctx = useContext(TabsCtx);
  if (!ctx) throw new Error('Tabs.* must be used inside <Tabs>');
  return ctx;
}

/**
 * Pass a union of tab values as `T` (or let `value` infer it) and
 * `onValueChange` receives that union. Every trigger's `value` must be one of
 * them.
 */
export function Tabs<T extends string = string>({
  defaultValue,
  value,
  onValueChange,
  variant = 'pill',
  icons = 'always',
  labels,
  children,
  className,
}: {
  /** The tab selected at first when uncontrolled. */
  defaultValue?: T;
  /** The selected tab's value, for controlled use. */
  value?: T;
  /** Called with the tab's value when a tab is picked. */
  onValueChange?: (v: T) => void;
  /** Selection style: "pill", "underline" or "segment". Default: "pill" */
  variant?: Variant;
  /**
   * With "selected", a trigger's icon springs open only on the selected tab
   * and folds away when another is chosen. Defaults to "always".
   */
  icons?: IconDisplay;
  /** Override any built-in string. */
  labels?: Partial<TabsMessages>;
  children?: ReactNode;
  className?: string;
}) {
  const t = useMessages('tabs', tabsMessages, labels);
  const [internal, setInternal] = useState<string>(defaultValue ?? '');
  const controlled = value !== undefined;
  const current = controlled ? value : internal;
  const setValue = useCallback(
    (v: string) => {
      if (!controlled) setInternal(v);
      onValueChange?.(v as T);
    },
    [controlled, onValueChange],
  );

  const tabElementsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const registerTabElement = useCallback((tab: string, el: HTMLButtonElement | null) => {
    if (el) {
      tabElementsRef.current.set(tab, el);
    } else {
      tabElementsRef.current.delete(tab);
    }
  }, []);

  const [indicatorClasses, setIndicatorClasses] = useState<Map<string, string>>(new Map());
  const registerIndicatorClass = useCallback((tab: string, cls?: string) => {
    setIndicatorClasses((prev) => {
      const existing = prev.get(tab);
      if (!cls) {
        if (existing === undefined) return prev;
        const next = new Map(prev);
        next.delete(tab);
        return next;
      }
      if (existing === cls) return prev;
      return new Map(prev).set(tab, cls);
    });
  }, []);

  const [tabs, setTabs] = useState<Map<string, boolean>>(new Map());
  const registerTab = useCallback((tab: string, disabled: boolean) => {
    setTabs((map) => (map.get(tab) === disabled ? map : new Map(map).set(tab, disabled)));
  }, []);
  const unregisterTab = useCallback((tab: string) => {
    setTabs((map) => {
      if (!map.has(tab)) return map;
      const next = new Map(map);
      next.delete(tab);
      return next;
    });
  }, []);

  const [panels, setPanels] = useState<ReadonlySet<string>>(new Set());
  const registerPanel = useCallback((panel: string) => {
    setPanels((set) => (set.has(panel) ? set : new Set(set).add(panel)));
  }, []);
  const unregisterPanel = useCallback((panel: string) => {
    setPanels((set) => {
      if (!set.has(panel)) return set;
      const next = new Set(set);
      next.delete(panel);
      return next;
    });
  }, []);

  let tabStop: string | null = null;
  if (tabs.size > 0) {
    const enabled = Array.from(tabs).filter(([, disabled]) => !disabled);
    tabStop = enabled.some(([tab]) => tab === current) ? current : (enabled[0]?.[0] ?? '');
  }

  const baseId = useId();
  const tabId = useCallback(
    (tab: string) => `${baseId}-tab-${tab.replace(/[^\w-]/g, '_')}`,
    [baseId],
  );
  const panelId = useCallback(
    (tab: string) => `${baseId}-panel-${tab.replace(/[^\w-]/g, '_')}`,
    [baseId],
  );
  const activeIndicatorClassName = indicatorClasses.get(current);

  const contextValue = useMemo(
    () => ({
      value: current,
      setValue,
      variant,
      icons,
      tabElementsRef,
      registerTabElement,
      activeIndicatorClassName,
      registerIndicatorClass,
      tabStop,
      registerTab,
      unregisterTab,
      panels,
      registerPanel,
      unregisterPanel,
      tabId,
      panelId,
      t,
    }),
    [
      current,
      setValue,
      variant,
      icons,
      registerTabElement,
      activeIndicatorClassName,
      registerIndicatorClass,
      tabStop,
      registerTab,
      unregisterTab,
      panels,
      registerPanel,
      unregisterPanel,
      tabId,
      panelId,
      t,
    ],
  );

  return (
    <TabsCtx.Provider value={contextValue}>
      <div className={className}>{children}</div>
    </TabsCtx.Provider>
  );
}

const listClasses: Record<Variant, string> = {
  pill: 'inline-flex items-center gap-1 rounded-lg border border-border bg-card-subtle p-1 dark:bg-[#0f1015]',
  underline: 'inline-flex items-center gap-1 border-b border-[var(--zv-header-border)]',
  segment: 'inline-flex items-center rounded-lg border bg-card-subtle p-0.5 dark:bg-[#0f1015]',
};

interface IndicatorMetrics {
  left: number;
  width: number;
  animated: boolean;
}

export function TabsList({
  children,
  className,
  wrapperClassName,
  onKeyDown,
  ...props
}: {
  wrapperClassName?: string;
} & HTMLAttributes<HTMLDivElement>) {
  const { variant, value, tabElementsRef, activeIndicatorClassName, t } = useTabs();
  const reduce = useReducedMotion() ?? false;
  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const viewportId = useId();
  const [edges, setEdges] = useState({ overflow: false, left: false, right: false });
  const [indicator, setIndicator] = useState<IndicatorMetrics | null>(null);
  const hasMeasuredRef = useRef(false);
  const lastValueRef = useRef(value);

  const resolveActiveTab = useCallback((): HTMLElement | null => {
    const byRef = tabElementsRef.current.get(value);
    if (byRef) return byRef;
    return (
      listRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? null
    );
  }, [tabElementsRef, value]);

  const syncIndicator = useCallback(
    (allowAnimate: boolean) => {
      const activeTab = resolveActiveTab();
      if (!activeTab || activeTab.offsetWidth <= 0) {
        hasMeasuredRef.current = false;
        setIndicator((prev) => (prev === null ? prev : null));
        return;
      }
      const left = activeTab.offsetLeft;
      const width = activeTab.offsetWidth;
      const shouldAnimate = allowAnimate && hasMeasuredRef.current && !reduce;
      hasMeasuredRef.current = true;
      setIndicator((prev) => {
        if (prev && prev.left === left && prev.width === width) {
          return prev;
        }
        return { left, width, animated: shouldAnimate };
      });
    },
    [resolveActiveTab, reduce],
  );

  const measure = useCallback(() => {
    const root = rootRef.current;
    const viewport = viewportRef.current;
    if (!root || !viewport) return;
    const overflow = viewport.scrollWidth > root.clientWidth + 1;
    const max = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
    const rtl = getComputedStyle(viewport).direction === 'rtl';
    const fromLeft = Math.max(
      0,
      Math.min(max, rtl ? max + viewport.scrollLeft : viewport.scrollLeft),
    );
    const next = { overflow, left: fromLeft > 1, right: fromLeft < max - 1 };
    setEdges((previous) =>
      previous.overflow === next.overflow &&
      previous.left === next.left &&
      previous.right === next.right
        ? previous
        : next,
    );
  }, []);

  const reveal = useCallback(
    (tab: HTMLElement | null) => {
      const viewport = viewportRef.current;
      if (!viewport || !tab) return;
      const frame = viewport.getBoundingClientRect();
      const item = tab.getBoundingClientRect();
      const max = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
      const rtl = getComputedStyle(viewport).direction === 'rtl';
      const fromLeft = Math.max(
        0,
        Math.min(max, rtl ? max + viewport.scrollLeft : viewport.scrollLeft),
      );
      const left = frame.left + (fromLeft > 1 ? 36 : 0);
      const right = frame.right - (fromLeft < max - 1 ? 36 : 0);
      const delta =
        item.left < left ? item.left - left : item.right > right ? item.right - right : 0;
      if (delta) viewport.scrollBy({ left: delta, behavior: reduce ? 'instant' : 'smooth' });
    },
    [reduce],
  );

  useLayoutEffect(() => {
    const root = rootRef.current;
    const viewport = viewportRef.current;
    const list = listRef.current;
    if (!root || !viewport || !list) return;
    void children;

    const valueChanged = lastValueRef.current !== value;
    lastValueRef.current = value;

    const updateLayout = () => {
      measure();
      syncIndicator(false);
      reveal(resolveActiveTab());
    };

    const observer = new ResizeObserver(updateLayout);
    observer.observe(root);
    observer.observe(viewport);
    observer.observe(list);
    for (const tabEl of tabElementsRef.current.values()) {
      observer.observe(tabEl);
    }
    viewport.addEventListener('scroll', measure, { passive: true });

    measure();
    syncIndicator(valueChanged);
    reveal(resolveActiveTab());

    return () => {
      observer.disconnect();
      viewport.removeEventListener('scroll', measure);
    };
  }, [children, value, measure, reveal, syncIndicator, resolveActiveTab, tabElementsRef]);

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    const list = listRef.current;
    if (!list || !(event.target instanceof HTMLElement)) return;
    const queried = Array.from(list.querySelectorAll<HTMLButtonElement>('[role="tab"]')).filter(
      (tab) => !tab.disabled && tab.closest('[role="tablist"]') === list,
    );
    const tabs =
      queried.length > 0
        ? queried
        : Array.from(tabElementsRef.current.values()).filter((tab) => !tab.disabled);
    const at = tabs.indexOf(event.target as HTMLButtonElement);
    if (at < 0) return;
    const rtl = getComputedStyle(list).direction === 'rtl';
    const forward = rtl ? 'ArrowLeft' : 'ArrowRight';
    const back = rtl ? 'ArrowRight' : 'ArrowLeft';
    const next =
      event.key === forward
        ? tabs[(at + 1) % tabs.length]
        : event.key === back
          ? tabs[(at - 1 + tabs.length) % tabs.length]
          : event.key === 'Home'
            ? tabs[0]
            : event.key === 'End'
              ? tabs[tabs.length - 1]
              : null;
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.click();
  };

  const scroll = (direction: number) => {
    const viewport = viewportRef.current;
    if (viewport)
      viewport.scrollBy({
        left: direction * viewport.clientWidth * 0.8,
        behavior: reduce ? 'instant' : 'smooth',
      });
  };

  const controlClass =
    'absolute inset-y-0 z-20 inline-flex w-9 items-center justify-center text-foreground transition-opacity hover:opacity-70 focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-0';
  const surfaceClass =
    variant === 'pill' ? 'rounded-lg bg-card' : variant === 'segment' ? 'rounded-lg bg-card' : '';

  return (
    <div
      ref={rootRef}
      className={cn(
        'relative isolate flex w-full max-w-full min-w-0 items-center',
        edges.overflow && surfaceClass,
        wrapperClassName,
      )}
    >
      {edges.overflow && (
        <button
          type="button"
          aria-label={t('scrollLeft')}
          aria-controls={viewportId}
          disabled={!edges.left}
          onClick={() => scroll(-1)}
          className={cn(controlClass, 'left-0 rounded-l-lg')}
        >
          <CaretLeft size={20} aria-hidden="true" />
        </button>
      )}
      <div
        ref={viewportRef}
        id={viewportId}
        className={cn(
          'w-full min-w-0 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
          edges.overflow && '[border-radius:inherit]',
        )}
        style={
          edges.overflow
            ? {
                maskImage: `linear-gradient(to right, ${edges.left ? 'transparent, black 40px' : 'black, black 0px'}, ${edges.right ? 'black calc(100% - 40px), transparent' : 'black 100%'})`,
              }
            : undefined
        }
        onFocusCapture={(event) => {
          if (event.target instanceof HTMLElement && event.target.getAttribute('role') === 'tab')
            reveal(event.target);
        }}
      >
        <div
          {...props}
          ref={listRef}
          role="tablist"
          onKeyDown={onListKeyDown}
          className={cn(listClasses[variant], 'relative w-max', className)}
        >
          {indicator &&
            (variant === 'underline' ? (
              <span
                aria-hidden="true"
                data-tabs-indicator=""
                style={{
                  transform: `translate3d(${indicator.left}px, 0, 0) scaleX(${indicator.width})`,
                  transformOrigin: 'left center',
                  transition: indicator.animated ? `transform 150ms ${EASE_OUT_CSS}` : 'none',
                }}
                className={cn(
                  'pointer-events-none absolute bottom-0 left-0 h-[2px] w-[1px] rounded-t-[2px] bg-[var(--zv-accent-steel)]',
                  activeIndicatorClassName,
                )}
              />
            ) : (
              <span
                aria-hidden="true"
                data-tabs-indicator=""
                style={{
                  transform: `translate3d(${indicator.left}px, 0, 0)`,
                  width: `${indicator.width}px`,
                  transition: indicator.animated
                    ? `transform 150ms ${EASE_OUT_CSS}, width 150ms ${EASE_OUT_CSS}`
                    : 'none',
                }}
                className={cn(
                  'pointer-events-none absolute left-0 rounded-md bg-primary',
                  variant === 'pill' ? 'inset-y-1' : 'inset-y-0.5',
                  activeIndicatorClassName,
                )}
              />
            ))}
          {children}
        </div>
      </div>
      {edges.overflow && edges.left && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 z-10 w-10 rounded-l-[inherit] backdrop-blur-[2px] [mask-image:linear-gradient(to_right,black,transparent)]"
        />
      )}
      {edges.overflow && edges.right && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 z-10 w-10 rounded-r-[inherit] backdrop-blur-[2px] [mask-image:linear-gradient(to_left,black,transparent)]"
        />
      )}
      {edges.overflow && (
        <button
          type="button"
          aria-label={t('scrollRight')}
          aria-controls={viewportId}
          disabled={!edges.right}
          onClick={() => scroll(1)}
          className={cn(controlClass, 'right-0 rounded-r-lg')}
        >
          <CaretRight size={20} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/** Space between a selected-only icon and its label, in pixels. */
const ICON_GAP = 6;

/**
 * A trigger's icon before its label. Shown on every tab, or with
 * `icons="selected"` springing open on the selected tab only.
 */
function TriggerIcon({ icon, active }: { icon: ReactNode; active: boolean }) {
  const { icons } = useTabs();
  const reduce = useReducedMotion();
  if (icons === 'always') {
    return (
      <span aria-hidden="true" className="mr-1.5 inline-flex shrink-0 items-center">
        {icon}
      </span>
    );
  }
  return (
    <motion.span
      aria-hidden="true"
      data-tabs-icon=""
      initial={false}
      animate={{
        width: active ? 'auto' : 0,
        marginRight: active ? ICON_GAP : 0,
        opacity: active ? 1 : 0,
        scale: active ? 1 : 0.6,
      }}
      transition={reduce ? { duration: 0 } : SPRING_SWAP}
      className="inline-flex shrink-0 items-center justify-center overflow-hidden"
    >
      {icon}
    </motion.span>
  );
}

export function TabsTrigger({
  value,
  icon,
  children,
  className,
  indicatorClassName,
  onClick,
  ...props
}: {
  value: string;
  /** An icon before the label, such as a Phosphor icon element. */
  icon?: ReactNode;
  indicatorClassName?: string;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'value'>) {
  const {
    value: current,
    setValue,
    variant,
    registerTabElement,
    registerIndicatorClass,
    tabStop,
    registerTab,
    unregisterTab,
    panels,
    tabId,
    panelId,
  } = useTabs();
  const active = current === value;
  const disabled = Boolean(props.disabled);

  useLayoutEffect(() => {
    registerTab(value, disabled);
  }, [registerTab, value, disabled]);
  useLayoutEffect(() => () => unregisterTab(value), [unregisterTab, value]);
  useLayoutEffect(() => {
    if (indicatorClassName) {
      registerIndicatorClass(value, indicatorClassName);
      return () => registerIndicatorClass(value, undefined);
    }
    registerIndicatorClass(value, undefined);
    return undefined;
  }, [registerIndicatorClass, value, indicatorClassName]);

  const setButtonRef = useCallback(
    (node: HTMLButtonElement | null) => {
      registerTabElement(value, node);
    },
    [registerTabElement, value],
  );

  const a11y = {
    id: tabId(value),
    'aria-controls': panels.has(value) ? panelId(value) : undefined,
    tabIndex: !disabled && (tabStop === null || tabStop === value) ? 0 : -1,
  };
  const content = icon ? (
    <>
      <TriggerIcon icon={icon} active={active} />
      {children}
    </>
  ) : (
    children
  );

  return (
    <button
      {...a11y}
      {...props}
      ref={setButtonRef}
      type="button"
      role="tab"
      aria-selected={active}
      data-tabs-value={value}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) setValue(value);
      }}
      className={cn(
        variant === 'underline'
          ? 'group relative z-10 px-3 pb-2.5 pt-1 text-sm font-medium transition-colors min-h-[44px] inline-flex items-center whitespace-nowrap shrink-0 disabled:pointer-events-none disabled:opacity-50 cursor-pointer'
          : 'group relative z-10 inline-flex shrink-0 items-center justify-center whitespace-nowrap bg-transparent px-3.5 py-1.5 text-sm font-medium outline-none transition-colors rounded-md disabled:pointer-events-none disabled:opacity-50 cursor-pointer',
        variant === 'underline'
          ? active
            ? 'font-semibold text-[var(--zv-active-tab-fg)]'
            : 'text-muted-foreground hover:text-foreground'
          : active
            ? 'text-primary-foreground'
            : 'text-muted-foreground hover:text-foreground',
        className,
      )}
    >
      {content}
    </button>
  );
}

export function TabsContent({
  value,
  children,
  className,
  forceMount = false,
}: {
  /** The trigger value that shows this panel. */
  value: string;
  children?: ReactNode;
  className?: string;
  forceMount?: boolean;
}) {
  const { value: current, registerPanel, unregisterPanel, tabId, panelId } = useTabs();
  const reduce = useReducedMotion();
  const active = current === value;
  useLayoutEffect(() => {
    registerPanel(value);
    return () => unregisterPanel(value);
  }, [registerPanel, unregisterPanel, value]);
  const id = panelId(value);
  const labelledBy = tabId(value);
  if (!active) {
    if (!forceMount) return null;
    return (
      <div id={id} role="tabpanel" aria-labelledby={labelledBy} hidden className={className}>
        {children}
      </div>
    );
  }
  return (
    <div
      id={id}
      role="tabpanel"
      aria-labelledby={labelledBy}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: preserve keyboard-reachable focus for WAI-ARIA tabpanel
      tabIndex={0}
      key={value}
      className={cn(
        'mt-4 outline-none focus-visible:ring-2 focus-visible:ring-ring/40 rounded-md',
        !reduce && 'zv-tab-enter',
        className,
      )}
    >
      {children}
    </div>
  );
}
