import { ArrowUp } from '@phosphor-icons/react';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export const BACK_TO_TOP_THRESHOLD = 240;

const IGNORED_TAG_RE = /^(?:pre|code|textarea)$/i;
const IGNORED_ROLE_RE = /^(?:dialog|listbox|menu)$/;

export interface BackToTopButtonProps {
  /** Explicit scroll container ref when bound to a single scrollable pane. */
  scrollRef?: RefObject<HTMLElement | null>;
  /** Workspace root ref to observe primary page scroll containers automatically. */
  scopeRef?: RefObject<HTMLElement | null>;
  /** Key whose change triggers immediate re-evaluation (e.g. active view/tab key). */
  resetKey?: string | number;
  /** Scroll offset threshold in pixels before showing the button. */
  threshold?: number;
  /** Extra classes merged onto the floating button. */
  className?: string;
}

function isScrollableCandidate(el: HTMLElement): boolean {
  if ('isConnected' in el && !el.isConnected) return false;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    if (
      node.hasAttribute?.('hidden') ||
      node.hasAttribute?.('data-back-to-top-ignore') ||
      node.getAttribute?.('aria-hidden') === 'true' ||
      IGNORED_TAG_RE.test(node.tagName ?? '') ||
      IGNORED_ROLE_RE.test(node.getAttribute?.('role') ?? '')
    ) {
      return false;
    }
  }
  if (el.offsetParent === null && typeof getComputedStyle === 'function') {
    if (getComputedStyle(el).display === 'none') return false;
  }
  const w = el.clientWidth ?? 0;
  const h = el.clientHeight ?? 0;
  return !((w > 0 || h > 0) && ((el.scrollHeight ?? 0) <= h || w < 300 || h < 200));
}

/** Floating bottom-right back-to-top button bound to an explicit scrollRef or workspace scopeRef. */
export function BackToTopButton({
  scrollRef,
  scopeRef,
  resetKey,
  threshold = BACK_TO_TOP_THRESHOLD,
  className,
}: BackToTopButtonProps) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  const activeRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    void resetKey;
    if (scrollRef) {
      const el = scrollRef.current;
      activeRef.current = el;
      if (!el) {
        setVisible(false);
        return;
      }
      const sync = () => setVisible((el.scrollTop ?? 0) > threshold);
      sync();
      el.addEventListener?.('scroll', sync, { passive: true });
      return () => el.removeEventListener?.('scroll', sync);
    }

    const scope = scopeRef?.current;
    if (!scope) {
      activeRef.current = null;
      setVisible(false);
      return;
    }

    const rescan = () => {
      const cur = activeRef.current;
      if (cur && isScrollableCandidate(cur) && (cur.scrollTop ?? 0) > threshold) {
        setVisible(true);
        return;
      }
      if (typeof scope.querySelectorAll === 'function') {
        for (const node of scope.querySelectorAll<HTMLElement>('[class*="overflow-y-auto"]')) {
          if ((node.scrollTop ?? 0) > threshold && isScrollableCandidate(node)) {
            activeRef.current = node;
            setVisible(true);
            return;
          }
        }
      }
      activeRef.current = null;
      setVisible(false);
    };

    const onScroll = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (!target || typeof target.scrollTop !== 'number') return;
      if (typeof scope.contains === 'function' && !scope.contains(target)) return;
      if (target.scrollTop > threshold) {
        if (!isScrollableCandidate(target)) return;
        activeRef.current = target;
        setVisible(true);
      } else if (activeRef.current === target) {
        setVisible(false);
      }
    };

    let rafId: number | null = null;
    const scheduleRescan = () => {
      if (rafId !== null) return;
      if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
        rescan();
        return;
      }
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        rescan();
      });
    };

    rescan();
    scope.addEventListener?.('scroll', onScroll, { capture: true, passive: true });
    const observer =
      typeof MutationObserver !== 'undefined' &&
      typeof Node !== 'undefined' &&
      scope instanceof Node
        ? new MutationObserver(scheduleRescan)
        : null;
    observer?.observe(scope, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['hidden', 'aria-hidden'],
    });
    return () => {
      if (
        rafId !== null &&
        typeof window !== 'undefined' &&
        typeof window.cancelAnimationFrame === 'function'
      ) {
        window.cancelAnimationFrame(rafId);
      }
      rafId = null;
      scope.removeEventListener?.('scroll', onScroll, { capture: true });
      observer?.disconnect();
    };
  }, [resetKey, scopeRef, scrollRef, threshold]);

  const handleClick = () => {
    const target = scrollRef?.current ?? activeRef.current;
    if (!target) return;
    const reduce =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof target.scrollTo === 'function') {
      target.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
    } else {
      target.scrollTop = 0;
    }
  };

  const label = t('common.backToTop');
  return (
    <button
      type="button"
      data-back-to-top="true"
      aria-label={label}
      title={label}
      tabIndex={visible ? 0 : -1}
      aria-hidden={!visible}
      onClick={handleClick}
      className={cn(
        'press zv-focus-ring zv-back-to-top',
        visible
          ? 'pointer-events-auto translate-y-0 cursor-pointer opacity-100'
          : 'pointer-events-none translate-y-2 opacity-0',
        className,
      )}
    >
      <ArrowUp weight="bold" aria-hidden="true" className="size-4" />
    </button>
  );
}
