import { useCallback, useEffect, useRef, useState } from 'react';
import { type GatewayEvent, subscribeGatewayEvents } from '@/lib/api';
import { updateCacheProtectionState } from '@/lib/cache-protection';
import { useI18n } from '@/lib/i18n';
import { hasPendingLocalLanguageWrite } from '@/lib/locale-store';
import {
  isSkillBatchRunning,
  isSkillBatchSuppressingSse,
  SSE_TRAILING_SUPPRESS_MS,
} from '@/lib/skill-batch-jobs';

const SSE_REFRESH_EVENTS = new Set<GatewayEvent['type']>([
  'resync_required',
  'upstream_status_changed',
  'upstream_waking',
  'tool_overrides_changed',
  'sessions_sync_changed',
  'skills_changed',
]);
const LOCAL_MUTATION_SSE_COLLAPSE_MS = 500;

/** Coalesces gateway notifications and publishes settled batches to current subscribers. */
export function useGatewayEvents(isAuthenticated: boolean, refreshCount: () => void) {
  const { syncFromServer } = useI18n();
  const [streamReady, setStreamReady] = useState(false);
  const [projectSkillVersion, bumpProjectSkills] = useState(0);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const lastLocalRefreshAtRef = useRef(0);
  const gatewayListenersRef = useRef<Set<(ev: GatewayEvent) => void>>(new Set());
  const statusRefreshTimerRef = useRef<number | null>(null);
  const triggerGlobalRefresh = useCallback((source: 'local' | 'sse' = 'local') => {
    if (source === 'local') {
      bumpProjectSkills((v) => v + 1);
      lastLocalRefreshAtRef.current = Date.now();
      if (statusRefreshTimerRef.current !== null) {
        window.clearTimeout(statusRefreshTimerRef.current);
        statusRefreshTimerRef.current = null;
      }
    }
    setRefreshSeq((n) => n + 1);
  }, []);
  const subscribeGatewayEvent = useCallback((listener: (ev: GatewayEvent) => void) => {
    gatewayListenersRef.current.add(listener);
    return () => void gatewayListenersRef.current.delete(listener);
  }, []);
  const publishSkillChange = useCallback(() => {
    bumpProjectSkills((v) => v + 1);
    refreshCount();
    const event: GatewayEvent = { type: 'skills_changed', ts: Math.floor(Date.now() / 1000) };
    for (const listener of gatewayListenersRef.current) listener(event);
  }, [refreshCount]);

  useEffect(() => {
    if (!isAuthenticated) {
      setStreamReady(false);
      return;
    }
    let needsResync = false;
    let stopped = false;
    const scheduleStatusRefresh = (force = false) => {
      if (!force && Date.now() - lastLocalRefreshAtRef.current < LOCAL_MUTATION_SSE_COLLAPSE_MS)
        return;
      if (statusRefreshTimerRef.current !== null) return;
      statusRefreshTimerRef.current = window.setTimeout(() => {
        statusRefreshTimerRef.current = null;
        if (!force && Date.now() - lastLocalRefreshAtRef.current < LOCAL_MUTATION_SSE_COLLAPSE_MS)
          return;
        triggerGlobalRefresh('sse');
      }, 220);
    };

    let trailing: ReturnType<typeof setTimeout> | undefined;
    const flushTrailing = () => {
      trailing = undefined;
      if (!stopped && !isSkillBatchRunning()) publishSkillChange();
    };

    const handleEvent = (ev: GatewayEvent) => {
      if (stopped) return;
      if (ev.type === 'skills_changed' && isSkillBatchSuppressingSse()) {
        if (!isSkillBatchRunning())
          trailing ??= setTimeout(flushTrailing, SSE_TRAILING_SUPPRESS_MS);
        return;
      }
      if (ev.type === 'resync_required' || ev.type === 'skills_changed') {
        bumpProjectSkills((v) => v + 1);
        clearTimeout(trailing);
        trailing = undefined;
        refreshCount();
      }
      if (ev.type === 'sessions_sync_changed') updateCacheProtectionState(ev);
      if (ev.type === 'locale_changed') {
        if (!hasPendingLocalLanguageWrite()) void syncFromServer(ev.language, ev.resolvedLanguage);
        scheduleStatusRefresh(false);
      } else if (SSE_REFRESH_EVENTS.has(ev.type)) {
        scheduleStatusRefresh(ev.type === 'resync_required');
      }
      for (const listener of gatewayListenersRef.current) listener(ev);
    };
    const unsubscribe = subscribeGatewayEvents(handleEvent, (connected) => {
      if (stopped) return;
      setStreamReady(connected);
      if (connected && needsResync) handleEvent({ type: 'resync_required', skipped: 0 });
      needsResync = !connected;
    });
    return () => {
      stopped = true;
      clearTimeout(trailing);
      if (statusRefreshTimerRef.current !== null) {
        window.clearTimeout(statusRefreshTimerRef.current);
        statusRefreshTimerRef.current = null;
      }
      unsubscribe();
    };
  }, [isAuthenticated, triggerGlobalRefresh, syncFromServer, refreshCount, publishSkillChange]);

  return {
    streamReady,
    refreshSeq,
    projectSkillVersion,
    triggerGlobalRefresh,
    subscribeGatewayEvent,
    publishSkillChange,
  };
}
