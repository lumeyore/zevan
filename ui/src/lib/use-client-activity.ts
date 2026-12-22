import { useEffect, useState } from 'react';
import {
  apiRequest,
  type ClientActivityResponse,
  type ClientPresence,
  type GatewayEvent,
} from '@/lib/api';
import type { useI18n } from '@/lib/i18n';

type Subscribe = (listener: (ev: GatewayEvent) => void) => () => void;
export interface ActivityState {
  snapshot?: ClientActivityResponse;
  pending: boolean;
}

/** Coalesce invalidations into one active read and one trailing read per mounted page. */
export function useClientActivity(
  subscribe: Subscribe | undefined,
  ready: boolean,
  scope: string,
): ActivityState {
  const [state, setState] = useState<ActivityState>({ pending: true });
  useEffect(() => {
    if (!scope || !ready) {
      setState((prev) => ({ ...prev, pending: true }));
      return;
    }
    let stopped = false;
    let busy = false;
    let dirty = false;
    let timer: number | undefined;
    let generation = 0;
    let activeAbort: AbortController | null = null;
    const visible = () => document.visibilityState !== 'hidden';
    const read = async () => {
      timer = undefined;
      if (stopped || !ready || !visible()) return;
      if (busy) {
        dirty = true;
        return;
      }
      busy = true;
      dirty = false;
      const seq = generation;
      const controller = new AbortController();
      activeAbort = controller;
      try {
        const snapshot = await apiRequest<ClientActivityResponse>('/client-activity', {
          signal: controller.signal,
        });
        if (!stopped && !controller.signal.aborted && seq === generation) {
          setState({ snapshot, pending: false });
        }
      } catch {
        if (!stopped && !controller.signal.aborted && seq === generation) {
          setState((prev) => ({ ...prev, pending: true }));
        }
      } finally {
        if (activeAbort === controller) activeAbort = null;
        busy = false;
        if (!stopped && dirty) schedule();
      }
    };
    function schedule() {
      if (!ready || stopped || !visible()) return;
      if (busy) {
        dirty = true;
        return;
      }
      timer ??= window.setTimeout(() => void read(), 220);
    }
    const resume = () => {
      generation++;
      activeAbort?.abort();
      activeAbort = null;
      setState((prev) => ({ ...prev, pending: true }));
      if (visible()) schedule();
    };
    const onVisibilityChange = () => {
      if (!visible()) {
        window.clearTimeout(timer);
        timer = undefined;
        return;
      }
      resume();
    };
    const unsubscribe = subscribe?.((ev) => {
      switch (ev.type) {
        case 'resync_required':
          resume();
          break;
        case 'client_activity_changed':
        case 'session_connected':
        case 'session_disconnected':
        case 'call_finished':
          schedule();
          break;
      }
    });
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', schedule);
    setState((prev) => ({ ...prev, pending: true }));
    void read();
    return () => {
      stopped = true;
      activeAbort?.abort();
      activeAbort = null;
      unsubscribe?.();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', schedule);
    };
  }, [subscribe, ready, scope]);
  return ready ? state : { ...state, pending: true };
}

/** Share one visible minute clock across all rows of the clients card. */
export function useVisibleMinute() {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    const sync = () => {
      clearInterval(timer);
      if (document.visibilityState !== 'hidden') {
        tick();
        timer = setInterval(tick, 60000);
      }
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
  return now;
}

/** Distinguish explicit subscriptions from standalone transport streams. */
export function presenceLabel(row: ClientPresence, t: ReturnType<typeof useI18n>['t']) {
  return [
    row.stateful && t('activity.session'),
    row.subscription && t('activity.subscription'),
    row.stream && !row.subscription && t('activity.stream'),
  ]
    .filter(Boolean)
    .join(' · ');
}
