import { ArrowCounterClockwise } from '@phosphor-icons/react';
import type { RefObject } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { FlightTextSlot } from '@/components/flight-text-slot';
import { Tooltip } from '@/components/motion/tooltip';
import type { RecentCallSummary } from '@/lib/api';
import { useCopyFeedback } from '@/lib/toast';
import { cn } from '@/lib/utils';

interface RouteTopologyHeaderProps {
  onlineCount: number;
  mcpBaseUrl?: string;
  isDark: boolean;
  reducedMotion: boolean;
  hasRecentCall: boolean;
  canReplayOrPreview: boolean;
  onReplayOrPreview: () => void;
}

/** 渲染实时路由卡片顶栏：标题、连接数、可复制网关地址与回放按钮 */
export function RouteTopologyHeader({
  onlineCount,
  mcpBaseUrl,
  isDark,
  reducedMotion,
  hasRecentCall,
  canReplayOrPreview,
  onReplayOrPreview,
}: RouteTopologyHeaderProps) {
  const { copied, copy } = useCopyFeedback();

  return (
    <header className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-[9px]">
        <span className="shrink-0 text-[0.78125rem] font-semibold tracking-[-0.01em]">
          实时路由
        </span>
        <span
          className={cn(
            'inline-flex shrink-0 items-center gap-[5px] rounded-[6px] px-2 py-[2px] text-[0.65625rem] font-medium tabular-nums',
            onlineCount > 0
              ? isDark
                ? 'bg-[#10b981]/[0.14] text-[#34d399]'
                : 'bg-[#059669]/[0.11] text-[#047857]'
              : isDark
                ? 'bg-white/[0.07] text-[#b0b7c6]'
                : 'bg-[#f1f2f5] text-[#4b505c]',
          )}
        >
          <span
            className={cn(
              'size-[6px] rounded-full bg-current',
              onlineCount > 0 && !reducedMotion && 'animate-pulse',
            )}
          />
          {onlineCount} 已连接
        </span>
        {mcpBaseUrl && (
          <Tooltip
            content={copied ? '已复制网关地址' : '点击复制网关地址'}
            side="top"
            sideOffset={5}
          >
            <button
              type="button"
              aria-label={`复制网关地址 ${mcpBaseUrl}`}
              onClick={() => void copy(mcpBaseUrl, '已复制网关地址')}
              className={cn(
                'inline-flex min-h-[22px] max-w-[260px] items-center gap-1 rounded-[6px] border px-2 py-0.5 font-mono text-[0.625rem] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
                isDark
                  ? 'border-white/[0.08] bg-white/[0.03] text-[#8f97a8] hover:border-white/[0.16] hover:bg-white/[0.06] hover:text-[#e5e7eb]'
                  : 'border-[#111214]/[0.08] bg-[#f8f9fa] text-[#6b7280] hover:border-[#111214]/[0.16] hover:bg-[#f1f2f5] hover:text-[#111214]',
              )}
            >
              <span className="truncate">{mcpBaseUrl}</span>
              <CopyStateIcon
                copied={copied}
                className="size-3 shrink-0"
                copyClassName="opacity-75"
                checkClassName="text-emerald-500"
              />
            </button>
          </Tooltip>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2.5">
        <Tooltip content="客户端连接后可回放" side="top" sideOffset={6} disabled={onlineCount > 0}>
          <span className="inline-flex">
            <button
              type="button"
              disabled={!canReplayOrPreview}
              onClick={onReplayOrPreview}
              className={cn(
                'inline-flex min-h-[26px] items-center gap-1.5 rounded-[7px] border px-2.5 py-0.5 text-[0.6875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed',
                isDark
                  ? 'border-white/[0.11] bg-[#1b1d25] text-[#f3f4f6] hover:bg-[#232631] disabled:hover:bg-[#1b1d25]'
                  : 'border-[#111214]/[0.11] bg-white text-[#111214] hover:bg-[#f4f4f5] disabled:hover:bg-white',
              )}
            >
              <ArrowCounterClockwise className="size-3" />
              {hasRecentCall ? '回放最近调用' : '路由预览'}
            </button>
          </span>
        </Tooltip>
      </div>
    </header>
  );
}

interface RouteTopologyFooterProps {
  effectiveRecentCall: RecentCallSummary | null;
  recentCallSummaryText: string;
  recentCallSummaryTitle?: string;
  isDark: boolean;
  footLogRef: RefObject<HTMLSpanElement | null>;
  onOpenCalls: () => void;
}

/** 渲染实时路由底栏最近调用摘要，存在记录时可点击直达调用日志 */
export function RouteTopologyFooter({
  effectiveRecentCall,
  recentCallSummaryText,
  recentCallSummaryTitle,
  isDark,
  footLogRef,
  onOpenCalls,
}: RouteTopologyFooterProps) {
  const summarySpan = (
    <span
      ref={footLogRef}
      title={recentCallSummaryTitle}
      className={cn(
        'min-w-0 truncate font-mono text-[0.65625rem] tabular-nums',
        effectiveRecentCall
          ? isDark
            ? 'text-[#b0b7c6]'
            : 'text-[#4b505c]'
          : isDark
            ? 'text-[#757e91]'
            : 'text-[#7d8494]',
      )}
    >
      <FlightTextSlot>{recentCallSummaryText || '暂无最近调用'}</FlightTextSlot>
    </span>
  );

  return (
    <footer
      className={cn(
        'mt-3 flex min-w-0 items-center justify-between border-t pt-2.5 text-[0.6875rem]',
        isDark ? 'border-white/[0.085] text-[#b0b7c6]' : 'border-[#111214]/[0.085] text-[#4b505c]',
      )}
    >
      {effectiveRecentCall ? (
        <button
          type="button"
          onClick={onOpenCalls}
          className={cn(
            'group -mx-1.5 flex min-h-[22px] w-[calc(100%+12px)] min-w-0 items-center justify-between gap-2 rounded-[7px] px-1.5 py-0.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
            isDark ? 'hover:bg-white/[0.05]' : 'hover:bg-[#f4f4f5]',
          )}
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <ClientAvatar
              name={effectiveRecentCall.clientName}
              clientKind={effectiveRecentCall.clientKind}
              isDark={isDark}
              size="xs"
            />
            {summarySpan}
          </span>
          <span
            className={cn(
              'shrink-0 text-[0.65625rem] font-medium transition-colors',
              isDark
                ? 'text-[#757e91] group-hover:text-[#e5e7eb]'
                : 'text-[#7d8494] group-hover:text-[#111214]',
            )}
          >
            查看日志 ›
          </span>
        </button>
      ) : (
        <div className="flex min-h-[18px] min-w-0 max-w-full items-center gap-1.5">
          {summarySpan}
        </div>
      )}
    </footer>
  );
}
