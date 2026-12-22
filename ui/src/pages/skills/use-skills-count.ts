import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiRequest } from '@/lib/api';

export interface SkillsCountObserver {
  onLibraryMount: () => () => void;
  onLibraryRead: () => void;
  onLibraryCount: (count: number) => void;
}

/** Keeps the sidebar count current while letting a visible library supply its own count. */
export function useSkillsCount(authenticated: boolean) {
  const [count, setCount] = useState(0);
  const active = useRef(false);
  const libraryMounted = useRef(false);
  const countNeedsRefresh = useRef(false);
  const request = useRef<AbortController | null>(null);

  const refreshCount = useCallback(() => {
    if (!active.current || libraryMounted.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    void apiRequest<number>('/skills/count', { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        countNeedsRefresh.current = false;
        setCount(result);
      })
      .catch(() => {})
      .finally(() => {
        if (request.current === controller) request.current = null;
      });
  }, []);

  const observer = useMemo<SkillsCountObserver>(
    () => ({
      onLibraryMount: () => {
        libraryMounted.current = true;
        request.current?.abort();
        return () => {
          libraryMounted.current = false;
          if (countNeedsRefresh.current) queueMicrotask(refreshCount);
        };
      },
      onLibraryRead: () => {
        countNeedsRefresh.current = true;
      },
      onLibraryCount: (next) => {
        countNeedsRefresh.current = false;
        setCount(next);
      },
    }),
    [refreshCount],
  );

  const adjustCount = useCallback((delta: number) => {
    if (delta === 0) return;
    setCount((prev) => Math.max(0, prev + delta));
  }, []);

  useEffect(() => {
    active.current = authenticated;
    refreshCount();
    return () => {
      active.current = false;
      request.current?.abort();
    };
  }, [authenticated, refreshCount]);

  return { count, observer, refreshCount, adjustCount };
}
