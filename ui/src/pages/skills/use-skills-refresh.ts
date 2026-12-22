import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import type { GatewayEvent } from '@/lib/api';
import { clearPageCache } from '@/lib/page-cache';
import { isSkillBatchSuppressingSse } from '@/lib/skill-batch-jobs';
import type { SkillsCountObserver } from '@/pages/skills/use-skills-count';
import type { SkillsSubView } from '@/pages/skills-page';

const SKILLS_REFRESH_BATCH_MS = 50;
const LOCAL_WRITE_SSE_SUPPRESS_MS = 500;

export interface UseSkillsRefreshOptions {
  subViewRef: RefObject<SkillsSubView>;
  forceRefreshTrigger: number;
  batchCompletedTick: number;
  countObserver?: SkillsCountObserver;
  onSubscribeGatewayEvent?: (listener: (event: GatewayEvent) => void) => () => void;
  onChanged?: () => void;
}

/** Coordinates batched SSE reloads, echo suppression, and per-tab refresh ticks for SkillsPage. */
export function useSkillsRefreshController({
  subViewRef,
  forceRefreshTrigger,
  batchCompletedTick,
  countObserver,
  onSubscribeGatewayEvent,
  onChanged,
}: UseSkillsRefreshOptions) {
  const [libraryRefreshTick, setLibraryRefreshTick] = useState(0);
  const [localRefreshTick, setLocalRefreshTick] = useState(0);
  const [detailRefreshTick, setDetailRefreshTick] = useState(0);
  const [marketTick, setMarketTick] = useState(0);

  const lastBatchTickRef = useRef(batchCompletedTick);
  const lastForceRefreshRef = useRef(forceRefreshTrigger);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const awaitingModalEchoRef = useRef(false);
  const batchSawSseRef = useRef(false);
  const echoSuppressUntilRef = useRef<number | null>(null);

  const clearRefreshTimer = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  const armEchoSuppression = useCallback(() => {
    echoSuppressUntilRef.current = Date.now() + LOCAL_WRITE_SSE_SUPPRESS_MS;
  }, []);

  const consumeEchoSuppression = useCallback((): boolean => {
    const until = echoSuppressUntilRef.current;
    if (until === null) return false;
    echoSuppressUntilRef.current = null;
    return Date.now() < until;
  }, []);

  const resetBatchFlags = useCallback(() => {
    clearRefreshTimer();
    awaitingModalEchoRef.current = false;
    batchSawSseRef.current = false;
    echoSuppressUntilRef.current = null;
  }, [clearRefreshTimer]);

  const reloadAllViews = useCallback(() => {
    clearPageCache('skills:');
    setLibraryRefreshTick((prev) => prev + 1);
    setLocalRefreshTick((prev) => prev + 1);
    setDetailRefreshTick((prev) => prev + 1);
  }, []);

  const triggerImmediateRefresh = useCallback(() => {
    if (subViewRef.current === 'market') setMarketTick((n) => n + 1);
    resetBatchFlags();
    countObserver?.onLibraryRead();
    reloadAllViews();
  }, [countObserver, reloadAllViews, resetBatchFlags, subViewRef]);

  useEffect(() => {
    if (forceRefreshTrigger === lastForceRefreshRef.current) return;
    lastForceRefreshRef.current = forceRefreshTrigger;
    triggerImmediateRefresh();
  }, [forceRefreshTrigger, triggerImmediateRefresh]);

  useEffect(() => {
    if (batchCompletedTick === lastBatchTickRef.current) return;
    lastBatchTickRef.current = batchCompletedTick;
    triggerImmediateRefresh();
  }, [batchCompletedTick, triggerImmediateRefresh]);

  const scheduleSkillsReload = useCallback(() => {
    countObserver?.onLibraryRead();
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      const shouldSuppressTrailingEcho = awaitingModalEchoRef.current && !batchSawSseRef.current;
      awaitingModalEchoRef.current = false;
      batchSawSseRef.current = false;
      if (shouldSuppressTrailingEcho) {
        armEchoSuppression();
      } else {
        echoSuppressUntilRef.current = null;
      }
      reloadAllViews();
    }, SKILLS_REFRESH_BATCH_MS);
  }, [armEchoSuppression, countObserver, reloadAllViews]);

  useEffect(() => {
    const unsubscribe = onSubscribeGatewayEvent?.((event) => {
      if (event.type === 'skills_changed') {
        if (isSkillBatchSuppressingSse()) return;
        if (refreshTimerRef.current !== null) {
          batchSawSseRef.current = true;
          return;
        }
        if (consumeEchoSuppression()) return;
        scheduleSkillsReload();
      }
      if (event.type === 'resync_required') {
        resetBatchFlags();
        reloadAllViews();
      }
    });
    return () => {
      unsubscribe?.();
      resetBatchFlags();
    };
  }, [
    consumeEchoSuppression,
    onSubscribeGatewayEvent,
    reloadAllViews,
    resetBatchFlags,
    scheduleSkillsReload,
  ]);

  const handleSkillsChanged = useCallback(() => {
    clearPageCache('skills:');
    if (onSubscribeGatewayEvent) {
      if (refreshTimerRef.current !== null) {
        batchSawSseRef.current = true;
      } else {
        awaitingModalEchoRef.current = true;
        batchSawSseRef.current = false;
        scheduleSkillsReload();
      }
    } else {
      reloadAllViews();
    }
    onChanged?.();
  }, [onChanged, onSubscribeGatewayEvent, reloadAllViews, scheduleSkillsReload]);

  const notifyViewMutated = useCallback(
    (origin: 'library' | 'local' | 'detail') => {
      clearRefreshTimer();
      awaitingModalEchoRef.current = false;
      batchSawSseRef.current = false;
      if (onSubscribeGatewayEvent) armEchoSuppression();
      clearPageCache('skills:');
      if (origin !== 'library') setLibraryRefreshTick((prev) => prev + 1);
      if (origin !== 'local') setLocalRefreshTick((prev) => prev + 1);
      if (origin !== 'detail') setDetailRefreshTick((prev) => prev + 1);
      onChanged?.();
    },
    [armEchoSuppression, clearRefreshTimer, onChanged, onSubscribeGatewayEvent],
  );

  const handleLibraryViewMutated = useCallback(
    () => notifyViewMutated('library'),
    [notifyViewMutated],
  );
  const handleLocalViewMutated = useCallback(() => notifyViewMutated('local'), [notifyViewMutated]);
  const handleDetailViewMutated = useCallback(
    () => notifyViewMutated('detail'),
    [notifyViewMutated],
  );

  return {
    libraryRefreshTick,
    localRefreshTick,
    detailRefreshTick,
    marketTick,
    triggerImmediateRefresh,
    handleSkillsChanged,
    handleLibraryViewMutated,
    handleLocalViewMutated,
    handleDetailViewMutated,
  };
}
