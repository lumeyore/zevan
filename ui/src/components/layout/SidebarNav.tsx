import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type NavGroupItem, SidebarNavButton } from '@/components/sidebar-nav-button';
import type { NavTab } from '@/components/zevan-glyph';
import { cn } from '@/lib/utils';

export interface SidebarNavGroup {
  /** Stable identifier for the nav group */
  id: string;
  /** Optional localized group heading shown in expanded sidebar mode */
  label?: string;
  /** Primary navigation items rendered inside this group */
  items: readonly NavGroupItem[];
}

export interface SidebarNavProps {
  /** Ordered sidebar navigation groups */
  groups: readonly SidebarNavGroup[];
  /** Currently active primary route tab */
  activeTab: NavTab;
  /** Whether the sidebar is collapsed into the 56px icon rail */
  sidebarCollapsed: boolean;
  /** Whether reduced-motion preference is active */
  reduce: boolean;
  /** Platform modifier label shown in collapsed tooltips */
  modKeyLabel: string;
  /** Shared label fade/shift classes synced with sidebar width */
  sidebarLabelTransition: string;
  /** Shared collapsed alert dot transition classes */
  sidebarCollapsedDotTransition: string;
  /** Selects a navigation tab */
  onSelect: (key: NavTab) => void;
  /** Preloads lazy route chunks on hover or focus */
  onPreload?: (key: NavTab) => void;
}

export interface PillRect {
  top: number;
  height: number;
}

interface HoverPillState {
  top: number;
  height: number;
  visible: boolean;
  animateTransform: boolean;
}

interface ActivePillState {
  top: number;
  height: number;
  visible: boolean;
  animate: boolean;
}

const GLIDE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
export const HOVER_FADE_TRANSITION = 'opacity 145ms ease-out';
export const HOVER_GLIDE_TRANSITION = `transform 230ms ${GLIDE_EASING}, height 230ms ${GLIDE_EASING}, opacity 145ms ease-out`;
export const ACTIVE_GLIDE_TRANSITION = `transform 260ms ${GLIDE_EASING}, height 260ms ${GLIDE_EASING}, opacity 145ms ease-out`;

const SIDEBAR_GROUP_CLS =
  'relative z-[2] truncate px-2.5 pt-0.5 pb-1 text-[11.5px] font-medium tracking-[0.01em] text-[#7c828d] dark:text-[#7b808c]';

/** Measures a nav button's vertical offset and height relative to the shared sliding track */
export function measureNavItemRect(
  track: HTMLElement | null,
  el: HTMLElement | null,
): PillRect | null {
  if (!track || !el) return null;
  const trackRect = track.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  if (elRect.height > 0 && trackRect.height > 0) {
    const transform =
      typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(el).transform
        : undefined;
    const isTransformed = Boolean(transform && transform !== 'none');
    if (isTransformed && el.offsetHeight > 0) {
      // Recover untransformed top and height when center-origin scale is active
      const centerY = elRect.top + elRect.height / 2;
      return {
        top: Math.round((centerY - el.offsetHeight / 2 - trackRect.top) * 100) / 100,
        height: el.offsetHeight,
      };
    }
    return {
      top: Math.round((elRect.top - trackRect.top) * 100) / 100,
      height: Math.round(elRect.height * 100) / 100,
    };
  }
  if (el.offsetHeight > 0) {
    return { top: el.offsetTop, height: el.offsetHeight };
  }
  return null;
}

/** Sidebar navigation with optional group headings and dual-layer GPU-composited sliding pills */
export function SidebarNav({
  groups,
  activeTab,
  sidebarCollapsed,
  reduce,
  modKeyLabel,
  sidebarLabelTransition,
  sidebarCollapsedDotTransition,
  onSelect,
  onPreload,
}: SidebarNavProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const buttonRefs = useRef(new Map<NavTab, HTMLButtonElement>());
  const refCallbacksRef = useRef(new Map<NavTab, (node: HTMLButtonElement | null) => void>());
  const prevActiveTabRef = useRef<NavTab | null>(null);
  const prevCollapsedRef = useRef<boolean>(sidebarCollapsed);
  const hasMeasuredActiveRef = useRef(false);
  const hoveredKeyRef = useRef<NavTab | null>(null);

  const [hoverPill, setHoverPill] = useState<HoverPillState>({
    top: 0,
    height: 34,
    visible: false,
    animateTransform: false,
  });

  const [activePill, setActivePill] = useState<ActivePillState>({
    top: 0,
    height: 34,
    visible: false,
    animate: false,
  });

  const getButtonRefCallback = useCallback((key: NavTab) => {
    let cb = refCallbacksRef.current.get(key);
    if (!cb) {
      cb = (node: HTMLButtonElement | null) => {
        if (node) {
          buttonRefs.current.set(key, node);
        } else {
          buttonRefs.current.delete(key);
        }
      };
      refCallbacksRef.current.set(key, cb);
    }
    return cb;
  }, []);

  const groupSignature = groups
    .map((g) => `${g.id}:${g.label ?? ''}:${g.items.map((i) => i.key).join(',')}`)
    .join('|');

  const syncActivePill = useCallback(
    (mode: 'animate' | 'snap' | 'resync') => {
      const btn = buttonRefs.current.get(activeTab) ?? null;
      if (!btn) {
        hasMeasuredActiveRef.current = false;
        setActivePill((prev) =>
          prev.visible || prev.animate ? { ...prev, visible: false, animate: false } : prev,
        );
        return;
      }
      const rect = measureNavItemRect(trackRef.current, btn);
      if (!rect) return;
      const shouldAnimate = mode === 'animate' && !reduce && hasMeasuredActiveRef.current;
      hasMeasuredActiveRef.current = true;
      setActivePill((prev) => {
        const sameGeometry =
          prev.visible &&
          Math.abs(prev.top - rect.top) < 0.5 &&
          Math.abs(prev.height - rect.height) < 0.5;
        if (mode === 'resync' && sameGeometry) {
          return prev;
        }
        if (sameGeometry && prev.animate === shouldAnimate) {
          return prev;
        }
        return { top: rect.top, height: rect.height, visible: true, animate: shouldAnimate };
      });
    },
    [activeTab, reduce],
  );

  const syncHoverPillInstant = useCallback(() => {
    const hoveredKey = hoveredKeyRef.current;
    if (!hoveredKey || hoveredKey === activeTab) return;
    const rect = measureNavItemRect(trackRef.current, buttonRefs.current.get(hoveredKey) ?? null);
    if (!rect) return;
    setHoverPill((prev) => {
      if (!prev.visible) return prev;
      if (Math.abs(prev.top - rect.top) < 0.5 && Math.abs(prev.height - rect.height) < 0.5) {
        return prev;
      }
      return { top: rect.top, height: rect.height, visible: true, animateTransform: false };
    });
  }, [activeTab]);

  const syncLayoutRef = useRef<() => void>(() => {});

  useLayoutEffect(() => {
    syncLayoutRef.current = () => {
      syncActivePill('resync');
      syncHoverPillInstant();
    };
  }, [syncActivePill, syncHoverPillInstant]);

  useLayoutEffect(() => {
    void groupSignature;
    const collapsedChanged = prevCollapsedRef.current !== sidebarCollapsed;
    const tabChanged = prevActiveTabRef.current !== null && prevActiveTabRef.current !== activeTab;
    syncActivePill(tabChanged && !collapsedChanged ? 'animate' : 'snap');
    prevActiveTabRef.current = activeTab;
    prevCollapsedRef.current = sidebarCollapsed;

    if (collapsedChanged) {
      hoveredKeyRef.current = null;
      setHoverPill((prev) =>
        prev.visible || prev.animateTransform
          ? { ...prev, visible: false, animateTransform: false }
          : prev,
      );
    } else if (tabChanged && hoveredKeyRef.current === activeTab) {
      setHoverPill((prev) =>
        prev.visible || prev.animateTransform
          ? { ...prev, visible: false, animateTransform: false }
          : prev,
      );
    }
  }, [activeTab, sidebarCollapsed, groupSignature, syncActivePill]);

  useEffect(() => {
    let disposed = false;
    const syncLayout = () => {
      if (disposed) return;
      syncLayoutRef.current();
    };

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && trackRef.current) {
      ro = new ResizeObserver(syncLayout);
      ro.observe(trackRef.current);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', syncLayout);
    }
    const fontSet = typeof document !== 'undefined' ? document.fonts : undefined;
    if (fontSet?.ready) {
      void fontSet.ready.then(syncLayout);
    }

    return () => {
      disposed = true;
      ro?.disconnect();
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', syncLayout);
      }
    };
  }, []);

  const handleItemHover = useCallback(
    (key: NavTab) => {
      const sameKey = hoveredKeyRef.current === key;
      hoveredKeyRef.current = key;
      if (key === activeTab) {
        setHoverPill((prev) =>
          prev.visible || prev.animateTransform
            ? { ...prev, visible: false, animateTransform: false }
            : prev,
        );
        return;
      }
      const rect = measureNavItemRect(trackRef.current, buttonRefs.current.get(key) ?? null);
      if (!rect) return;
      setHoverPill((prev) => {
        if (sameKey && prev.visible && prev.top === rect.top && prev.height === rect.height) {
          return prev;
        }
        return {
          top: rect.top,
          height: rect.height,
          visible: true,
          animateTransform: prev.visible && !reduce,
        };
      });
    },
    [activeTab, reduce],
  );

  const handleTrackLeave = useCallback(() => {
    hoveredKeyRef.current = null;
    setHoverPill((prev) =>
      prev.visible || prev.animateTransform
        ? { ...prev, visible: false, animateTransform: false }
        : prev,
    );
  }, []);

  const hoverTransition = reduce
    ? 'none'
    : hoverPill.animateTransform
      ? HOVER_GLIDE_TRANSITION
      : HOVER_FADE_TRANSITION;
  const activeTransition = reduce || !activePill.animate ? 'none' : ACTIVE_GLIDE_TRANSITION;

  return (
    <nav className="flex flex-1 flex-col overflow-x-hidden overflow-y-auto pb-2" data-tauri-no-drag>
      <div
        ref={trackRef}
        data-sidebar-nav-track="true"
        onMouseLeave={handleTrackLeave}
        className="relative flex flex-col gap-0.5"
      >
        {/* Layer z-0: gliding hover highlight pill */}
        <span
          aria-hidden="true"
          data-sidebar-hover-pill="true"
          data-hover-visible={hoverPill.visible ? 'true' : 'false'}
          data-hover-gliding={hoverPill.animateTransform ? 'true' : 'false'}
          style={{
            transform: `translate3d(0, ${hoverPill.top}px, 0)`,
            height: `${hoverPill.height}px`,
            opacity: hoverPill.visible ? 1 : 0,
            transition: hoverTransition,
          }}
          className={cn(
            'pointer-events-none absolute top-0 z-0 rounded-[8px] bg-sidebar-hover will-change-transform',
            sidebarCollapsed ? 'right-[2px] left-[2px]' : 'right-0 left-0',
          )}
        />

        {/* Layer z-1: gliding active surface card */}
        <span
          aria-hidden="true"
          data-sidebar-active-pill="true"
          data-active-visible={activePill.visible ? 'true' : 'false'}
          data-active-gliding={activePill.animate ? 'true' : 'false'}
          style={{
            transform: `translate3d(0, ${activePill.top}px, 0)`,
            height: `${activePill.height}px`,
            opacity: activePill.visible ? 1 : 0,
            transition: activeTransition,
          }}
          className={cn(
            'pointer-events-none absolute top-0 z-[1] rounded-[8px] border-0 bg-sidebar-active shadow-none will-change-transform',
            sidebarCollapsed ? 'right-[2px] left-[2px]' : 'right-0 left-0',
          )}
        />

        {groups.map((group, idx) => (
          <Fragment key={group.id}>
            {sidebarCollapsed ? (
              idx > 0 ? (
                <div
                  data-sidebar-collapsed-divider="true"
                  className="pointer-events-none relative z-[2] mx-auto my-1.5 h-px w-[20px] bg-[var(--zv-sidebar-seam)]"
                />
              ) : null
            ) : group.label ? (
              <div
                data-sidebar-group-heading={group.id}
                className={cn(idx > 0 && 'mt-3', SIDEBAR_GROUP_CLS)}
              >
                {group.label}
              </div>
            ) : null}

            <div className="flex flex-col gap-[2px]">
              {group.items.map((item) => (
                <SidebarNavButton
                  key={item.key}
                  item={item}
                  active={activeTab === item.key}
                  sidebarCollapsed={sidebarCollapsed}
                  modKeyLabel={modKeyLabel}
                  sidebarLabelTransition={sidebarLabelTransition}
                  sidebarCollapsedDotTransition={sidebarCollapsedDotTransition}
                  buttonRef={getButtonRefCallback(item.key)}
                  onHoverEnter={handleItemHover}
                  onSelect={onSelect}
                  onPreload={onPreload}
                />
              ))}
            </div>
          </Fragment>
        ))}
      </div>
    </nav>
  );
}
