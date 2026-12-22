import type { RefObject } from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

/** Returns a stable predicate reporting whether the component is currently mounted. */
export function useIsMounted(): () => boolean {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return useCallback(() => mountedRef.current, []);
}

/** Measures initially when opened and re-runs positioning on window resize or captured scroll. */
export function useWindowReposition(active: boolean, updatePosition: () => void): void {
  useLayoutEffect(() => {
    if (active) updatePosition();
  }, [active, updatePosition]);

  useEffect(() => {
    if (!active) return;
    const onReposition = () => updatePosition();
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    return () => {
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [active, updatePosition]);
}

/** Measures an element's width via layout effect and `ResizeObserver` when enabled. */
export function useObservedWidth(
  ref: RefObject<HTMLElement | null>,
  disabled: boolean,
  onWidth: (width: number, el: HTMLElement) => void,
): void {
  useLayoutEffect(() => {
    if (disabled) return;
    const node = ref.current;
    if (!node) return;

    const rectW = Math.round(node.getBoundingClientRect().width);
    onWidth(rectW > 0 ? rectW : node.clientWidth, node);

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect.width ?? 0);
      if (w > 0) onWidth(w, node);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [disabled, onWidth, ref]);
}
