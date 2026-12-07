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
import { appToast, copyWithToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

type LogFilterStream = 'all' | 'stdout' | 'stderr';

interface ServiceLogsPanelProps {
  scope: string;
  name: string;
  active: boolean;
  isRunning: boolean;
}

/** 格式化毫秒时间戳为时分秒毫秒 */
function formatLogTimestamp(tsMs: number): string {
  const date = new Date(tsMs);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

/** 解析日志流标签样式 */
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
  // 末尾日志序号
  latestSeq: number | null;
  // 当前列表条目数
  length: number;
}

export interface ServiceLogSnapshotKey {
  // 首个条目序号
  firstSeq: number | null;
  // 末尾条目序号
  latestSeq: number | null;
  // 返回条目数
  length: number;
  // 缓冲总量
  total: number;
  // 缓冲容量
  capacity: number;
  // 当前流筛选
  stream: LogFilterStream;
  // 当前关键词筛选
  keyword: string;
}

/** 构造日志快照签名用于跳过无变更轮询重渲染 */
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

/** 判断两次日志快照是否完全一致 */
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

/** 计算日志自动滚动触发键，满载缓冲时依赖末尾 seq 变化 */
export function resolveLogAutoScrollKey(entries: readonly ServiceLogEntry[]): ServiceLogScrollKey {
  return {
    latestSeq: entries.length > 0 ? entries[entries.length - 1].seq : null,
    length: entries.length,
  };
}

/** 判断新日志快照是否需要触发自动滚底 */
export function shouldAutoScrollLogs(
  prev: ServiceLogScrollKey,
  next: ServiceLogScrollKey,
  autoScroll: boolean,
): boolean {
  if (!autoScroll || next.length === 0) return false;
  return prev.latestSeq !== next.latestSeq || prev.length !== next.length;
}

/** 控制日志轮询、清空与切换服务的请求序号竞态 */
export class ServiceLogRequestGuard {
  private seq = 0;
  private clearToken: number | null = null;

  /** 签发拉取序号，清空期间跳过后台轮询 */
  beginFetch(isPoll: boolean): number | null {
    if (isPoll && this.clearToken !== null) return null;
    this.seq += 1;
    return this.seq;
  }

  /** 判断响应序号是否仍为最新有效请求 */
  isCurrent(token: number): boolean {
    return token === this.seq;
  }

  /** 标记开始清空并作废全部在途拉取响应，返回本次清空序号 */
  beginClear(): number | null {
    if (this.clearToken !== null) return null;
    this.seq += 1;
    this.clearToken = this.seq;
    return this.clearToken;
  }

  /** 结束指定清空请求并推进序号隔离并发回调 */
  endClear(token: number, succeeded: boolean): boolean {
    if (this.clearToken !== token) return false;
    this.clearToken = null;
    if (succeeded) {
      this.seq += 1;
    }
    return true;
  }

  /** 切换服务或卸载时作废旧服务在途拉取与清空请求 */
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

/** 虚拟化渲染服务日志视口，隔离搜索输入状态避免重绘 */
const VirtualizedLogViewport = memo(function VirtualizedLogViewport({
  entries,
  loading,
  loadError,
  hasFilter,
  autoScroll,
  onDisableAutoScroll,
}: VirtualizedLogViewportProps) {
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
            ? '正在加载运行日志…'
            : loadError
              ? `加载日志失败：${loadError}`
              : hasFilter
                ? '当前筛选条件下暂无匹配日志'
                : '暂无运行日志，启动托管服务或 STDIO 实例后将自动采集'}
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

  // 切换服务时立即清空旧日志与错误状态，避免短暂闪现上一个服务的日志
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
        // 静默轮询快照未变且无错误恢复时跳过状态更新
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
          appToast.error('加载运行日志失败', msg);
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
    await copyWithToast(text, `已复制 ${entries.length} 条日志`);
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
      appToast.success('已清空服务运行日志');
    } catch (err: unknown) {
      if (!requestGuardRef.current.endClear(clearToken, false) || !mountedRef.current) return;
      setClearing(false);
      appToast.error('清空日志失败', getErrorMessage(err));
    }
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="日志流筛选"
            className="inline-flex items-center gap-0.5 rounded-[7px] border border-border bg-card p-0.5 text-[0.6875rem]"
          >
            {(
              [
                { value: 'all', label: '全部' },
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
              placeholder="过滤日志关键词…"
              aria-label="过滤运行日志"
              className={cn('h-7.5 w-48 bg-card pl-7.5 text-[0.75rem]', keyword && 'pr-7')}
            />
            {keyword && (
              <button
                type="button"
                aria-label="清空日志搜索"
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
            自动滚动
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
            刷新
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
            复制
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
            清空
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
            显示 {entries.length} 条 · 缓冲总量 {total} / {capacity}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              className={cn(
                'size-[6px] rounded-full',
                isRunning ? 'bg-emerald-400' : 'bg-zinc-500',
              )}
            />
            {isRunning ? '实时轮询中' : '未在运行'}
          </span>
        </div>
      </div>

      <ConfirmDialog
        open={confirmClearOpen}
        onOpenChange={setConfirmClearOpen}
        title="确认清空运行日志"
        description={`将清空 ${name} 当前内存缓冲与本地日志文件，此操作不可撤销。`}
        confirmText="确认清空"
        busyText="清空中…"
        busy={clearing}
        onConfirm={handleClear}
      />
    </div>
  );
}
