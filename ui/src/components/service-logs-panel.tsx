import { ArrowDown, ArrowsClockwise, Copy, MagnifyingGlass, Trash, X } from '@phosphor-icons/react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  clearUpstreamLogs,
  fetchUpstreamLogs,
  type LogStreamKind,
  type ServiceLogEntry,
} from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { appToast, copyWithToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

type LogFilterStream = 'all' | 'stdout' | 'stderr';

interface ServiceLogsPanelProps {
  scope: string;
  name: string;
  active: boolean;
  isRunning: boolean;
}

/** Format millisecond timestamp as HH:mm:ss.SSS */
function formatLogTimestamp(tsMs: number): string {
  const date = new Date(tsMs);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

/** Resolve styling classes for log stream badges */
function resolveStreamMeta(stream: LogStreamKind): {
  label: string;
  badgeClass: string;
  textClass: string;
} {
  if (stream === 'stderr') {
    return {
      label: 'ERR',
      badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/30',
      textClass: 'text-rose-200',
    };
  }
  return {
    label: 'OUT',
    badgeClass: 'bg-white/10 text-zinc-300 border-white/15',
    textClass: 'text-zinc-200',
  };
}

export interface ServiceLogScrollKey {
  // Tail log sequence number
  latestSeq: number | null;
  // Current visible entry count
  length: number;
}

export interface ServiceLogSnapshotKey {
  // First entry sequence number
  firstSeq: number | null;
  // Last entry sequence number
  latestSeq: number | null;
  // Returned entry count
  length: number;
  // Total entries in buffer
  total: number;
  // Buffer capacity
  capacity: number;
  // Active stream filter
  stream: LogFilterStream;
  // Active keyword filter
  keyword: string;
}

/** Build log snapshot signature to skip redundant re-renders on unchanged polls */
export function buildLogSnapshotKey(
  entries: readonly ServiceLogEntry[],
  total: number,
  capacity: number,
  stream: LogFilterStream,
  keyword: string,
): ServiceLogSnapshotKey {
  return {
    firstSeq: entries.length > 0 ? entries[0].seq : null,
    latestSeq: entries.length > 0 ? entries[entries.length - 1].seq : null,
    length: entries.length,
    total,
    capacity,
    stream,
    keyword,
  };
}

/** Check whether two log snapshots are identical */
export function isLogSnapshotUnchanged(
  prev: ServiceLogSnapshotKey | null,
  next: ServiceLogSnapshotKey,
): boolean {
  if (!prev) return false;
  return (
    prev.firstSeq === next.firstSeq &&
    prev.latestSeq === next.latestSeq &&
    prev.length === next.length &&
    prev.total === next.total &&
    prev.capacity === next.capacity &&
    prev.stream === next.stream &&
    prev.keyword === next.keyword
  );
}

/** Compute auto-scroll trigger key using tail seq when the ring buffer is full */
export function resolveLogAutoScrollKey(entries: readonly ServiceLogEntry[]): ServiceLogScrollKey {
  return {
    latestSeq: entries.length > 0 ? entries[entries.length - 1].seq : null,
    length: entries.length,
  };
}

/** Determine whether a new log snapshot should trigger auto-scroll to bottom */
export function shouldAutoScrollLogs(
  prev: ServiceLogScrollKey,
  next: ServiceLogScrollKey,
  autoScroll: boolean,
): boolean {
  if (!autoScroll || next.length === 0) return false;
  return prev.latestSeq !== next.latestSeq || prev.length !== next.length;
}

/** Coordinate sequence races across log polling, clearing, and service switching */
export class ServiceLogRequestGuard {
  private seq = 0;
  private clearToken: number | null = null;

  /** Issue a fetch sequence number, skipping background polls while clearing */
  beginFetch(isPoll: boolean): number | null {
    if (isPoll && this.clearToken !== null) return null;
    this.seq += 1;
    return this.seq;
  }

  /** Check whether a response sequence number still matches the latest active request */
  isCurrent(token: number): boolean {
    return token === this.seq;
  }

  /** Mark clear start, invalidate all in-flight fetches, and return the clear sequence number */
  beginClear(): number | null {
    if (this.clearToken !== null) return null;
    this.seq += 1;
    this.clearToken = this.seq;
    return this.clearToken;
  }

  /** Finish a clear request and advance sequence to isolate concurrent callbacks */
  endClear(token: number, succeeded: boolean): boolean {
    if (this.clearToken !== token) return false;
    this.clearToken = null;
    if (succeeded) {
      this.seq += 1;
    }
    return true;
  }

  /** Invalidate in-flight fetches and clears when switching services or unmounting */
  resetTarget(): void {
    this.seq += 1;
    this.clearToken = null;
  }
}

interface VirtualizedLogViewportProps {
  entries: ServiceLogEntry[];
  loading: boolean;
  loadError: string | null;
  hasFilter: boolean;
  autoScroll: boolean;
  onDisableAutoScroll: () => void;
}

/** Virtualized service log viewport isolating search input state from log re-renders */
const VirtualizedLogViewport = memo(function VirtualizedLogViewport({
  entries,
  loading,
  loadError,
  hasFilter,
  autoScroll,
  onDisableAutoScroll,
}: VirtualizedLogViewportProps) {
  const { t } = useI18n();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const prevScrollKeyRef = useRef<ServiceLogScrollKey>({ latestSeq: null, length: 0 });

  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => 24,
    getItemKey: (idx) => {
      const entry = entries[idx];
      return entry ? `${entry.seq}-${entry.ts}` : idx;
    },
    overscan: 12,
  });

  const latestEntrySeq = entries.length > 0 ? entries[entries.length - 1].seq : null;
  const entryCount = entries.length;

  useEffect(() => {
    const nextKey: ServiceLogScrollKey = { latestSeq: latestEntrySeq, length: entryCount };
    const shouldScroll = shouldAutoScrollLogs(prevScrollKeyRef.current, nextKey, autoScroll);
    prevScrollKeyRef.current = nextKey;
    if (!shouldScroll || entryCount === 0) return;
    virtualizer.scrollToIndex(entryCount - 1, { align: 'end' });
    const el = viewportRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [latestEntrySeq, entryCount, autoScroll, virtualizer]);

  return (
    <div
      ref={viewportRef}
      onScroll={(e) => {
        const el = e.currentTarget;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
        if (!atBottom && autoScroll) {
          onDisableAutoScroll();
        }
      }}
      className="h-[340px] max-h-[380px] min-h-[200px] overflow-y-auto px-3 py-2.5 font-mono text-[0.71875rem] leading-[1.55] text-zinc-200"
    >
      {entries.length === 0 ? (
        <div className="flex h-full items-center justify-center text-[0.75rem] text-zinc-400">
          {loading
            ? t('upstreams.logs.loading')
            : loadError
              ? t('upstreams.logs.loadFailedInline', { error: loadError })
              : hasFilter
                ? t('upstreams.logs.noMatch')
                : t('upstreams.logs.empty')}
        </div>
      ) : (
        <div
          style={{
            height: `${virtualizer.getTotalSize()}px`,
            width: '100%',
            position: 'relative',
          }}
        >
          {virtualizer.getVirtualItems().map((vRow) => {
            const entry = entries[vRow.index];
            if (!entry) return null;
            const meta = resolveStreamMeta(entry.stream);
            return (
              <div
                key={vRow.key}
                data-index={vRow.index}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${vRow.start}px)`,
                }}
                className="flex items-start gap-2 rounded-[4px] px-1 py-0.5 hover:bg-white/[0.04]"
              >
                <span className="shrink-0 select-none text-[0.65625rem] tabular-nums text-zinc-500">
                  {formatLogTimestamp(entry.ts)}
                </span>
                <span
                  className={cn(
                    'mt-[1px] inline-flex shrink-0 items-center rounded-[4px] border px-1 py-0 text-[0.59375rem] font-semibold tracking-wide select-none',
                    meta.badgeClass,
                  )}
                >
                  {meta.label}
                </span>
                <span
                  className={cn('min-w-0 flex-1 whitespace-pre-wrap break-all', meta.textClass)}
                >
                  {entry.line}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});

export function ServiceLogsPanel({ scope, name, active, isRunning }: ServiceLogsPanelProps) {
  const { t, plural } = useI18n();
  const [stream, setStream] = useState<LogFilterStream>('all');
  const [keyword, setKeyword] = useState('');
  const [debouncedKeyword, setDebouncedKeyword] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const [entries, setEntries] = useState<ServiceLogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [capacity, setCapacity] = useState(500);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);

  const mountedRef = useRef(true);
  const requestGuardRef = useRef(new ServiceLogRequestGuard());
  const snapshotKeyRef = useRef<ServiceLogSnapshotKey | null>(null);
  const loadErrorRef = useRef<string | null>(null);
  loadErrorRef.current = loadError;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestGuardRef.current.resetTarget();
    };
  }, []);

  // Clear stale logs and error state immediately on service switch to prevent flashing previous logs
  useEffect(() => {
    void scope;
    void name;
    requestGuardRef.current.resetTarget();
    snapshotKeyRef.current = null;
    setEntries([]);
    setTotal(0);
    setLoadError(null);
    setClearing(false);
    setConfirmClearOpen(false);
  }, [scope, name]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedKeyword(keyword.trim());
    }, 200);
    return () => clearTimeout(timer);
  }, [keyword]);

  const loadLogs = useCallback(
    async (silent = false) => {
      const seq = requestGuardRef.current.beginFetch(silent);
      if (seq === null) return;
      if (!silent) {
        setLoading(true);
      }
      try {
        const res = await fetchUpstreamLogs(scope, name, {
          lines: 500,
          stream: stream === 'all' ? undefined : stream,
          keyword: debouncedKeyword || undefined,
        });
        if (!mountedRef.current || !requestGuardRef.current.isCurrent(seq)) return;
        const nextEntries = res.entries || [];
        const nextTotal = res.total ?? 0;
        const nextCapacity = res.capacity ?? 500;
        const nextSnapshot = buildLogSnapshotKey(
          nextEntries,
          nextTotal,
          nextCapacity,
          stream,
          debouncedKeyword,
        );
        // Skip state updates when a silent poll returns an unchanged snapshot with no error recovery
        if (
          silent &&
          loadErrorRef.current === null &&
          isLogSnapshotUnchanged(snapshotKeyRef.current, nextSnapshot)
        ) {
          return;
        }
        snapshotKeyRef.current = nextSnapshot;
        setEntries(nextEntries);
        setTotal(nextTotal);
        setCapacity(nextCapacity);
        if (loadErrorRef.current !== null) {
          setLoadError(null);
        }
      } catch (err: unknown) {
        if (!mountedRef.current || !requestGuardRef.current.isCurrent(seq)) return;
        const msg = getErrorMessage(err);
        setLoadError(msg);
        if (!silent) {
          appToast.error(translate('upstreams.logs.loadFailedToast'), msg);
        }
      } finally {
        if (mountedRef.current && requestGuardRef.current.isCurrent(seq) && !silent) {
          setLoading(false);
        }
      }
    },
    [scope, name, stream, debouncedKeyword],
  );

  useEffect(() => {
    if (!active) return;
    void loadLogs(false);
  }, [active, loadLogs]);

  useEffect(() => {
    if (!active || !isRunning) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const startTimer = () => {
      if (timer !== null || document.hidden) return;
      timer = setInterval(() => {
        if (document.hidden) {
          stopTimer();
          return;
        }
        void loadLogs(true);
      }, 2000);
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        stopTimer();
      } else {
        void loadLogs(true);
        startTimer();
      }
    };
    startTimer();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      stopTimer();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [active, isRunning, loadLogs]);

  const disableAutoScroll = useCallback(() => {
    setAutoScroll(false);
  }, []);

  const handleCopyAll = async () => {
    if (entries.length === 0) return;
    const text = entries
      .map((entry) => `[${formatLogTimestamp(entry.ts)}] [${entry.stream}] ${entry.line}`)
      .join('\n');
    await copyWithToast(
      text,
      plural(
        entries.length,
        {
          one: t('upstreams.logs.copiedCountOne'),
          other: t('upstreams.logs.copiedCountOther'),
        },
        { count: entries.length },
      ),
    );
  };

  const handleClear = async () => {
    if (clearing) return;
    const clearToken = requestGuardRef.current.beginClear();
    if (clearToken === null) return;
    setClearing(true);
    try {
      await clearUpstreamLogs(scope, name);
      if (!requestGuardRef.current.endClear(clearToken, true) || !mountedRef.current) return;
      snapshotKeyRef.current = null;
      setEntries([]);
      setTotal(0);
      setLoadError(null);
      setConfirmClearOpen(false);
      setClearing(false);
      appToast.success(t('upstreams.logs.clearedToast'));
    } catch (err: unknown) {
      if (!requestGuardRef.current.endClear(clearToken, false) || !mountedRef.current) return;
      setClearing(false);
      appToast.error(t('upstreams.logs.clearFailedToast'), getErrorMessage(err));
    }
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label={t('upstreams.logs.streamFilterAria')}
            className="inline-flex items-center gap-0.5 rounded-[7px] border border-border bg-card p-0.5 text-[0.6875rem]"
          >
            {(
              [
                { value: 'all', label: t('upstreams.logs.streamAll') },
                { value: 'stdout', label: 'stdout' },
                { value: 'stderr', label: 'stderr' },
              ] as const
            ).map((opt) => {
              const selected = stream === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setStream(opt.value)}
                  className={cn(
                    'h-6 rounded-[5px] px-2 transition-colors cursor-pointer select-none',
                    selected
                      ? 'bg-card-subtle font-semibold text-foreground shadow-[var(--nav-shadow)]'
                      : 'font-medium text-ink-2 hover:text-foreground',
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div className="relative">
            <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-ink-3" />
            <Input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder={t('upstreams.logs.keywordPlaceholder')}
              aria-label={t('upstreams.logs.keywordAria')}
              className={cn('h-7.5 w-48 bg-card pl-7.5 text-[0.75rem]', keyword && 'pr-7')}
            />
            {keyword && (
              <button
                type="button"
                aria-label={t('upstreams.logs.clearKeywordAria')}
                onClick={() => setKeyword('')}
                className="absolute right-1.5 top-1.5 inline-flex size-4.5 items-center justify-center rounded-[5px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-[7px]"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant={autoScroll ? 'secondary' : 'outline'}
            size="xs"
            onClick={() => setAutoScroll((v) => !v)}
            className="h-7 rounded-[6px] px-2 text-[0.6875rem]"
          >
            <ArrowDown className="size-3" />
            {t('upstreams.logs.autoScroll')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={loading}
            onClick={() => void loadLogs(false)}
            className="h-7 rounded-[6px] px-2 text-[0.6875rem]"
          >
            <ArrowsClockwise className={cn('size-3', loading && 'animate-spin')} />
            {t('upstreams.logs.refresh')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={entries.length === 0}
            onClick={() => void handleCopyAll()}
            className="h-7 rounded-[6px] px-2 text-[0.6875rem]"
          >
            <Copy className="size-3" />
            {t('common.copy')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={total === 0 && entries.length === 0}
            onClick={() => setConfirmClearOpen(true)}
            className="h-7 rounded-[6px] px-2 text-[0.6875rem] text-destructive hover:text-destructive"
          >
            <Trash className="size-3" />
            {t('upstreams.logs.clear')}
          </Button>
        </div>
      </div>

      <div className="overflow-hidden rounded-[9px] border border-border bg-[#12141a]">
        <VirtualizedLogViewport
          entries={entries}
          loading={loading}
          loadError={loadError}
          hasFilter={Boolean(debouncedKeyword) || stream !== 'all'}
          autoScroll={autoScroll}
          onDisableAutoScroll={disableAutoScroll}
        />

        <div className="flex items-center justify-between border-t border-white/[0.08] bg-[#161922] px-3 py-1.5 text-[0.6875rem] tabular-nums text-zinc-400">
          <span>
            {t('upstreams.logs.footerCount', {
              shown: entries.length,
              total,
              capacity,
            })}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              className={cn(
                'size-[6px] rounded-full',
                isRunning ? 'bg-emerald-400' : 'bg-zinc-500',
              )}
            />
            {isRunning ? t('upstreams.logs.polling') : t('upstreams.logs.notRunning')}
          </span>
        </div>
      </div>

      <ConfirmDialog
        open={confirmClearOpen}
        onOpenChange={setConfirmClearOpen}
        title={t('upstreams.logs.confirmClearTitle')}
        description={t('upstreams.logs.confirmClearDesc', { name })}
        confirmText={t('upstreams.logs.confirmClearBtn')}
        busyText={t('upstreams.logs.clearingBtn')}
        busy={clearing}
        onConfirm={handleClear}
      />
    </div>
  );
}
