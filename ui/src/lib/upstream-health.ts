import type { ResolvedLanguage, TransportKind, UpstreamHealth, UpstreamStatus } from '@/lib/api';
import { translate, translateForLocale } from '@/lib/locale-store';
import type { MessageKey } from '@/locales/types';

/** Unified strict five-state health model shared across frontend and backend */
export type UpstreamHealthState = UpstreamHealth;

/** Health state summary counts */
export interface UpstreamHealthCounts {
  running: number;
  ready: number;
  unprobed: number;
  offline: number;
  disabled: number;
}

/** Minimal service shape required for health classification */
export interface UpstreamHealthLike {
  enabled?: boolean;
  status?: UpstreamStatus | string | null;
  health?: UpstreamHealthState | string | null;
  transport?: string | null;
  managed?: boolean | null;
}

export interface UpstreamHealthMeta {
  // Concise five-state label
  label: string;
  // Five-state status dot style class
  dotClass: string;
}

export interface UpstreamStatusMeta {
  // Status badge display label
  label: string;
  // Badge semantic variant
  variant: 'success' | 'warning' | 'danger' | 'secondary' | 'info';
  // Compact list status dot color class
  dotClass: string;
  // Hover tooltip description
  tip?: string;
}

interface UpstreamStatusSpec {
  label: string;
  variant: UpstreamStatusMeta['variant'];
  dotClass: string;
  health: UpstreamHealth;
  tip: string | ((isUnmanagedRemote: boolean) => string);
}

const getSleepingTip = (): string => translate('upstreams.health.tip.sleeping');
const getRemoteReadyTip = (): string => translate('upstreams.health.tip.remoteReady');

/** Exhaustive 5-state health metadata with dynamic localized labels */
export const UPSTREAM_HEALTH_META: Record<UpstreamHealth, UpstreamHealthMeta> = {
  running: {
    get label() {
      return translate('status.running');
    },
    dotClass: 'bg-emerald-500',
  },
  ready: {
    get label() {
      return translate('status.ready');
    },
    dotClass: 'border-[1.8px] border-emerald-500 bg-card dark:border-emerald-400',
  },
  unprobed: {
    get label() {
      return translate('status.unprobed');
    },
    dotClass: 'bg-zinc-400/75 dark:bg-zinc-500',
  },
  offline: {
    get label() {
      return translate('status.offline');
    },
    dotClass: 'bg-[#ea580c] dark:bg-orange-500',
  },
  disabled: {
    get label() {
      return translate('status.disabled');
    },
    dotClass: 'bg-zinc-300 dark:bg-zinc-600',
  },
};

/** Exhaustive 11-state display status metadata with dynamic localized copy */
export const UPSTREAM_STATUS_META: Record<UpstreamStatus, UpstreamStatusSpec> = {
  running: {
    get label() {
      return translate('status.running');
    },
    variant: 'success',
    dotClass: UPSTREAM_HEALTH_META.running.dotClass,
    health: 'running',
    get tip() {
      return translate('upstreams.health.tip.running');
    },
  },
  ready: {
    get label() {
      return translate('status.ready');
    },
    variant: 'success',
    dotClass: UPSTREAM_HEALTH_META.ready.dotClass,
    health: 'ready',
    get tip() {
      return getRemoteReadyTip();
    },
  },
  standby: {
    get label() {
      return translate('status.sleeping');
    },
    variant: 'secondary',
    dotClass: UPSTREAM_HEALTH_META.ready.dotClass,
    health: 'ready',
    get tip() {
      return getSleepingTip();
    },
  },
  unprobed: {
    get label() {
      return translate('status.unprobed');
    },
    variant: 'secondary',
    dotClass: UPSTREAM_HEALTH_META.unprobed.dotClass,
    health: 'unprobed',
    get tip() {
      return translate('upstreams.health.tip.unprobed');
    },
  },
  starting: {
    get label() {
      return translate('status.starting');
    },
    variant: 'warning',
    dotClass: 'bg-amber-500 animate-pulse',
    health: 'ready',
    get tip() {
      return translate('upstreams.health.tip.starting');
    },
  },
  sleeping: {
    get label() {
      return translate('status.sleeping');
    },
    variant: 'secondary',
    dotClass: UPSTREAM_HEALTH_META.ready.dotClass,
    health: 'ready',
    get tip() {
      return getSleepingTip();
    },
  },
  stopping: {
    get label() {
      return translate('status.stopping');
    },
    variant: 'secondary',
    dotClass: UPSTREAM_HEALTH_META.ready.dotClass,
    health: 'ready',
    get tip() {
      return translate('upstreams.health.tip.stopping');
    },
  },
  stopped: {
    get label() {
      return translate('status.sleeping');
    },
    variant: 'secondary',
    dotClass: UPSTREAM_HEALTH_META.ready.dotClass,
    health: 'ready',
    get tip() {
      return getSleepingTip();
    },
  },
  failed: {
    get label() {
      return translate('status.offline');
    },
    variant: 'danger',
    dotClass: UPSTREAM_HEALTH_META.offline.dotClass,
    health: 'offline',
    tip: (isUnmanagedRemote) =>
      translate(
        isUnmanagedRemote
          ? 'upstreams.health.tip.failedRemote'
          : 'upstreams.health.tip.failedLocal',
      ),
  },
  exited: {
    get label() {
      return translate('status.offline');
    },
    variant: 'danger',
    dotClass: UPSTREAM_HEALTH_META.offline.dotClass,
    health: 'offline',
    tip: (isUnmanagedRemote) =>
      translate(
        isUnmanagedRemote
          ? 'upstreams.health.tip.exitedRemote'
          : 'upstreams.health.tip.exitedLocal',
      ),
  },
  disabled: {
    get label() {
      return translate('status.disabled');
    },
    variant: 'secondary',
    dotClass: UPSTREAM_HEALTH_META.disabled.dotClass,
    health: 'disabled',
    get tip() {
      return translate('upstreams.health.tip.disabled');
    },
  },
};

/** Validate whether a value is a valid five-state health enum */
function isUpstreamHealthState(value: unknown): value is UpstreamHealthState {
  return typeof value === 'string' && Object.hasOwn(UPSTREAM_HEALTH_META, value);
}

/** Validate whether a value is a valid eleven-state display status enum */
function isUpstreamStatus(value: unknown): value is UpstreamStatus {
  return typeof value === 'string' && Object.hasOwn(UPSTREAM_STATUS_META, value);
}

const STATUS_LABEL_KEYS: Record<UpstreamStatus, MessageKey> = {
  running: 'status.running',
  ready: 'status.ready',
  standby: 'status.sleeping',
  unprobed: 'status.unprobed',
  starting: 'status.starting',
  sleeping: 'status.sleeping',
  stopping: 'status.stopping',
  stopped: 'status.sleeping',
  failed: 'status.offline',
  exited: 'status.offline',
  disabled: 'status.disabled',
};

const STATUS_TIP_KEYS: Record<UpstreamStatus, (isUnmanagedRemote: boolean) => MessageKey> = {
  running: () => 'upstreams.health.tip.running',
  ready: () => 'upstreams.health.tip.remoteReady',
  standby: () => 'upstreams.health.tip.sleeping',
  unprobed: () => 'upstreams.health.tip.unprobed',
  starting: () => 'upstreams.health.tip.starting',
  sleeping: () => 'upstreams.health.tip.sleeping',
  stopping: () => 'upstreams.health.tip.stopping',
  stopped: () => 'upstreams.health.tip.sleeping',
  failed: (remote) =>
    remote ? 'upstreams.health.tip.failedRemote' : 'upstreams.health.tip.failedLocal',
  exited: (remote) =>
    remote ? 'upstreams.health.tip.exitedRemote' : 'upstreams.health.tip.exitedLocal',
  disabled: () => 'upstreams.health.tip.disabled',
};

/** Resolve status badge metadata from runtime status, transport, and managed flag */
export function getUpstreamStatusMeta(
  status: UpstreamStatus,
  transport?: TransportKind,
  managed?: boolean,
  locale?: ResolvedLanguage,
): UpstreamStatusMeta {
  const isUnmanagedRemote = (transport === 'http' || transport === 'sse') && !managed;
  const isStandbyRemote = status === 'standby' && isUnmanagedRemote;
  const resolvedStatus: UpstreamStatus =
    status === 'ready' && (transport === 'stdio' || Boolean(managed))
      ? 'sleeping'
      : isStandbyRemote
        ? 'ready'
        : status;
  const spec = UPSTREAM_STATUS_META[resolvedStatus];
  const label = translateForLocale(STATUS_LABEL_KEYS[resolvedStatus], undefined, locale);
  const tipKey = isStandbyRemote
    ? 'upstreams.health.tip.remoteCached'
    : STATUS_TIP_KEYS[resolvedStatus](isUnmanagedRemote);
  const tip = translateForLocale(tipKey, undefined, locale);
  return { label, variant: spec.variant, dotClass: spec.dotClass, tip };
}

/** Return concise runtime status label for managed and local processes */
export function resolveRuntimeStatusLabel(status: UpstreamStatus, isDisabled: boolean): string {
  return getUpstreamStatusMeta(isDisabled ? 'disabled' : status, 'stdio', true).label;
}

/** Normalize enabled flag and runtime status into the mutually exclusive five-state model */
export function resolveUpstreamHealth(item: UpstreamHealthLike): UpstreamHealthState {
  if (item.enabled === false || item.status === 'disabled' || item.health === 'disabled') {
    return 'disabled';
  }
  if (isUpstreamHealthState(item.health)) {
    return item.health;
  }
  if (isUpstreamStatus(item.status)) {
    return UPSTREAM_STATUS_META[item.status].health;
  }
  return 'unprobed';
}

/** Check whether a service is in a genuine offline fault state */
export function isTrueOfflineUpstream(item: UpstreamHealthLike): boolean {
  return resolveUpstreamHealth(item) === 'offline';
}

/** Check whether an unmanaged remote service is in a genuine offline fault state */
export function isTrueOfflineRemoteUpstream(item: UpstreamHealthLike): boolean {
  if (item.managed) return false;
  if (item.transport !== 'http' && item.transport !== 'sse') return false;
  return isTrueOfflineUpstream(item);
}

export interface ScopedOfflineSummary {
  // Total offline services within the filtered scope
  offlineCount: number;
  // Recheckable offline unmanaged remote services within the filtered scope
  recheckableRemoteCount: number;
  // Target scopes to recheck; undefined means all scopes
  recheckScopes: Array<string | undefined>;
}

/** Summarize offline totals, recheckable remotes, and target recheck scopes for a scope filter */
export function summarizeScopedOfflineUpstreams(
  items: ReadonlyArray<UpstreamHealthLike & { scope: string }>,
  scopeFilter: string,
): ScopedOfflineSummary {
  let offlineCount = 0;
  let recheckableRemoteCount = 0;
  const projectRemoteScopes = new Set<string>();

  for (const item of items) {
    const inScope =
      scopeFilter === 'all'
        ? true
        : scopeFilter === 'global'
          ? item.scope === 'global'
          : scopeFilter === 'project'
            ? item.scope !== 'global'
            : item.scope === scopeFilter;
    if (!inScope) continue;
    if (isTrueOfflineUpstream(item)) {
      offlineCount += 1;
    }
    if (isTrueOfflineRemoteUpstream(item)) {
      recheckableRemoteCount += 1;
      if (item.scope !== 'global') {
        projectRemoteScopes.add(item.scope);
      }
    }
  }

  let recheckScopes: Array<string | undefined> = [];
  if (recheckableRemoteCount > 0) {
    if (scopeFilter === 'all') {
      recheckScopes = [undefined];
    } else if (scopeFilter === 'project') {
      recheckScopes = Array.from(projectRemoteScopes);
    } else {
      recheckScopes = [scopeFilter];
    }
  }

  return { offlineCount, recheckableRemoteCount, recheckScopes };
}

/** Merge results returned from multiple scoped remote rechecks */
export function aggregateRecheckOfflineResults<
  T extends { checked: number; recovered: number; stillFailed: number },
>(results: readonly T[]): { checked: number; recovered: number; stillFailed: number } {
  return results.reduce(
    (acc, item) => ({
      checked: acc.checked + item.checked,
      recovered: acc.recovered + item.recovered,
      stillFailed: acc.stillFailed + item.stillFailed,
    }),
    { checked: 0, recovered: 0, stillFailed: 0 },
  );
}

/** Return the dot style class for a five-state health bucket */
export function getHealthDotClass(health: UpstreamHealthState): string {
  return UPSTREAM_HEALTH_META[health].dotClass;
}

/** Return the localized concise label for a five-state health bucket */
export function getHealthLabel(health: UpstreamHealthState): string {
  return UPSTREAM_HEALTH_META[health].label;
}

/** Tally five-state health distribution across a service list */
export function summarizeUpstreamHealthCounts(
  items: readonly UpstreamHealthLike[],
): UpstreamHealthCounts {
  const counts: UpstreamHealthCounts = {
    running: 0,
    ready: 0,
    unprobed: 0,
    offline: 0,
    disabled: 0,
  };
  for (const item of items) {
    const h = resolveUpstreamHealth(item);
    counts[h] += 1;
  }
  return counts;
}
