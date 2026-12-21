import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';

export interface SkillsScrollOffset {
  container: number;
  ancestor: number;
}

export interface SkillsScrollBridge {
  getSaved: () => SkillsScrollOffset;
  save: (next: SkillsScrollOffset) => void;
  bindContainer: (el: HTMLDivElement | null) => void;
  rememberSkill?: (id: string) => void;
  consumeSkill?: () => string | null;
  collapsed?: Set<string>;
}

function isScrollableElement(el: HTMLElement): boolean {
  if ((el.scrollTop || 0) > 0) return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const overflowY = (window.getComputedStyle(el) as CSSStyleDeclaration).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll') return true;
  }
  return typeof el.className === 'string' && /\boverflow-y-(?:auto|scroll)\b/.test(el.className);
}

function getParentElement(node: Node | null): HTMLElement | null {
  if (!node) return null;
  const parent = node.parentNode;
  return parent && parent.nodeType === 1 ? (parent as HTMLElement) : null;
}

/** Finds the nearest scrollable ancestor (such as `<main>` or App mainScrollRef when non-full-bleed) */
export function findScrollableAncestor(node: HTMLElement | null): HTMLElement | null {
  let cur = getParentElement(node);
  while (cur) {
    if (isScrollableElement(cur)) return cur;
    cur = getParentElement(cur);
  }
  return null;
}

function setScrollTopSafely(el: HTMLElement, top: number) {
  el.scrollTop = top;
}

export interface UseRestoreSkillsScrollParams {
  active: boolean;
  ready: boolean;
  bridge?: SkillsScrollBridge;
}

/** Tracks and restores container + scrollable ancestor scrollTop across detail navigation and tab switches */
export function useRestoreSkillsScroll({ active, ready, bridge }: UseRestoreSkillsScrollParams) {
  const containerElRef = useRef<HTMLDivElement | null>(null);
  const wasActiveRef = useRef(false);
  const pendingRestoreRef = useRef<SkillsScrollOffset | null>(null);
  const userInteractedRef = useRef(false);
  const isRestoringRef = useRef(false);
  const rafIdRef = useRef<number | null>(null);

  const activeRef = useRef(active);
  activeRef.current = active;
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;

  const cancelPendingRaf = useCallback(() => {
    if (rafIdRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame?.(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const markUserInteraction = useCallback(() => {
    if (isRestoringRef.current) return;
    userInteractedRef.current = true;
    cancelPendingRaf();
  }, [cancelPendingRaf]);

  const setContainerRef = useCallback((node: HTMLDivElement | null) => {
    containerElRef.current = node;
    bridgeRef.current?.bindContainer(node);
  }, []);

  const saveCurrentPositions = useCallback(() => {
    const activeBridge = bridgeRef.current;
    const containerEl = containerElRef.current;
    if (!activeBridge || !containerEl) return;
    if (!activeRef.current || !readyRef.current || isRestoringRef.current) return;
    const ancestorEl = findScrollableAncestor(containerEl);
    activeBridge.save({
      container: containerEl.scrollTop || 0,
      ancestor: ancestorEl ? ancestorEl.scrollTop || 0 : 0,
    });
  }, []);

  const handleScroll = useCallback(() => {
    if (isRestoringRef.current) return;
    userInteractedRef.current = true;
    cancelPendingRaf();
    saveCurrentPositions();
  }, [cancelPendingRaf, saveCurrentPositions]);

  // Listen passively to scrollable ancestor (e.g. `<main>`) while active
  useEffect(() => {
    if (!active || !ready || !bridge) return;
    const ancestorEl = findScrollableAncestor(containerElRef.current);
    if (!ancestorEl) return;
    const onAncestorScroll = () => {
      if (isRestoringRef.current) return;
      userInteractedRef.current = true;
      cancelPendingRaf();
      saveCurrentPositions();
    };
    ancestorEl.addEventListener('scroll', onAncestorScroll, { passive: true });
    return () => ancestorEl.removeEventListener('scroll', onAncestorScroll);
  }, [active, ready, bridge, cancelPendingRaf, saveCurrentPositions]);

  // Capture activation transitions and restore once content is ready
  useLayoutEffect(() => {
    if (!active) {
      wasActiveRef.current = false;
      pendingRestoreRef.current = null;
      cancelPendingRaf();
      return;
    }

    if (!wasActiveRef.current) {
      wasActiveRef.current = true;
      userInteractedRef.current = false;
      pendingRestoreRef.current = bridge?.getSaved() ?? null;
    }

    if (!ready || !pendingRestoreRef.current) return;

    const target = pendingRestoreRef.current;
    pendingRestoreRef.current = null;

    const containerEl = containerElRef.current;
    const ancestorEl = findScrollableAncestor(containerEl);

    const applyOffsets = () => {
      isRestoringRef.current = true;
      try {
        if (containerEl && (containerEl.scrollTop || 0) !== target.container) {
          setScrollTopSafely(containerEl, target.container);
        }
        if (ancestorEl && (ancestorEl.scrollTop || 0) !== target.ancestor) {
          setScrollTopSafely(ancestorEl, target.ancestor);
        }
      } finally {
        isRestoringRef.current = false;
      }
    };

    applyOffsets();

    if (
      (target.container > 0 || target.ancestor > 0) &&
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      cancelPendingRaf();
      rafIdRef.current = window.requestAnimationFrame(() => {
        rafIdRef.current = null;
        if (!activeRef.current || !readyRef.current || userInteractedRef.current) return;
        applyOffsets();
      });
    }
  }, [active, ready, bridge, cancelPendingRaf]);

  useEffect(() => () => cancelPendingRaf(), [cancelPendingRaf]);

  return {
    containerElRef,
    setContainerRef,
    handleScroll,
    markUserInteraction,
  };
}

/** Coordinates independent scroll offset bridges for library and local sub-views */
export function useSkillsScrollBridges<TView extends string>(
  keys: readonly [TView, TView],
  pageRootRef: RefObject<HTMLDivElement | null>,
) {
  const [firstKey, secondKey] = keys;
  const scrollOffsetsRef = useRef<Record<string, SkillsScrollOffset>>({
    [firstKey]: { container: 0, ancestor: 0 },
    [secondKey]: { container: 0, ancestor: 0 },
  });
  const scrollContainersRef = useRef<Record<string, HTMLDivElement | null>>({
    [firstKey]: null,
    [secondKey]: null,
  });

  const snapshotScroll = useCallback(
    (view: TView) => {
      const containerEl = scrollContainersRef.current[view];
      if (containerEl) scrollOffsetsRef.current[view].container = containerEl.scrollTop || 0;
      const ancestorEl = findScrollableAncestor(containerEl ?? pageRootRef.current);
      if (ancestorEl) scrollOffsetsRef.current[view].ancestor = ancestorEl.scrollTop || 0;
    },
    [pageRootRef],
  );

  const collapsedRef = useRef(new Set<string>());
  const resumeSkillRef = useRef<string | null>(null);
  const firstBridge = useMemo<SkillsScrollBridge>(
    () => ({
      getSaved: () => scrollOffsetsRef.current[firstKey],
      collapsed: collapsedRef.current,
      rememberSkill: (id) => {
        resumeSkillRef.current = id;
      },
      consumeSkill: () => {
        const id = resumeSkillRef.current;
        resumeSkillRef.current = null;
        return id;
      },
      save: (next) => {
        scrollOffsetsRef.current[firstKey] = next;
      },
      bindContainer: (el) => {
        scrollContainersRef.current[firstKey] = el;
      },
    }),
    [firstKey],
  );

  const secondBridge = useMemo<SkillsScrollBridge>(
    () => ({
      getSaved: () => scrollOffsetsRef.current[secondKey],
      save: (next) => {
        scrollOffsetsRef.current[secondKey] = next;
      },
      bindContainer: (el) => {
        scrollContainersRef.current[secondKey] = el;
      },
    }),
    [secondKey],
  );

  return { snapshotScroll, firstBridge, secondBridge };
}
