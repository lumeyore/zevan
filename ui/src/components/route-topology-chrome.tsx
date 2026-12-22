import { ArrowCounterClockwise, CaretDown } from '@phosphor-icons/react';
import type { RefObject } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { FlightTextSlot } from '@/components/flight-text-slot';
import { Tooltip } from '@/components/motion/tooltip';
import { UpstreamIcon } from '@/components/upstream-icon';
import type { RecentCallSummary } from '@/lib/api';
import { formatDuration, formatDurationExactMs } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import type { ProjectTagStyle } from '@/lib/palette';
import { cn } from '@/lib/utils';

interface RouteTopologyHeaderProps {
  onlineCount: number;
  isDark: boolean;
  reducedMotion: boolean;
  hasRecentCall: boolean;
  canReplayOrPreview: boolean;
  onReplayOrPreview: () => void;
}

/** Render frameless live route status toolbar with connection count and replay button */
export function RouteTopologyHeader({
  onlineCount,
  isDark,
  reducedMotion,
  hasRecentCall,
  canReplayOrPreview,
  onReplayOrPreview,
}: RouteTopologyHeaderProps) {
  const { t } = useI18n();

  return (
    <header
      data-route-topology-toolbar="true"
      className="mb-2.5 flex flex-wrap items-center justify-between gap-2.5"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span
          data-route-topology-status-badge="true"
          className={cn(
            'inline-flex shrink-0 items-center gap-[5px] rounded-[6px] px-2 py-[2px] text-[0.65625rem] font-medium tabular-nums',
            onlineCount > 0
              ? 'bg-status-soft text-status-ink'
              : isDark
                ? 'bg-[#23252a] text-[#b8bdc7]'
                : 'bg-[#eceff6] text-[#4b525c]',
          )}
        >
          <span
            className={cn(
              'size-[6px] rounded-full',
              onlineCount > 0 ? 'bg-[#19c5b1]' : 'bg-current',
              onlineCount > 0 && !reducedMotion && 'animate-pulse',
            )}
          />
          {t('overview.topology.connectedCount', { count: onlineCount })}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-2.5">
        <Tooltip
          content={t('overview.topology.replayConnectHint')}
          side="top"
          sideOffset={6}
          disabled={onlineCount > 0}
        >
          <span className="inline-flex">
            <button
              type="button"
              disabled={!canReplayOrPreview}
              onClick={onReplayOrPreview}
              className={cn(
                'inline-flex min-h-[26px] items-center gap-1.5 rounded-[7px] border px-2.5 py-0.5 text-[0.6875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed',
                isDark
                  ? 'border-[#343740] bg-[#23252a] text-[#f2f3f5] hover:bg-[#2b2e36] disabled:hover:bg-[#23252a]'
                  : 'border-[#dadfe6] bg-white text-[#1c1f24] hover:bg-[#eceff6] disabled:hover:bg-white',
              )}
            >
              <ArrowCounterClockwise className="size-3" />
              {hasRecentCall
                ? t('overview.topology.replayRecent')
                : t('overview.topology.noRecentCall')}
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

/** Render live route footer with latest call summary linking directly to call logs */
export function RouteTopologyFooter({
  effectiveRecentCall,
  recentCallSummaryText,
  recentCallSummaryTitle,
  isDark,
  footLogRef,
  onOpenCalls,
}: RouteTopologyFooterProps) {
  const { t } = useI18n();
  // Animated preview/live text must never overwrite an audit link's label.
  const summarySpan = (
    <span
      ref={effectiveRecentCall ? undefined : footLogRef}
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
      <FlightTextSlot>
        {recentCallSummaryText || t('overview.topology.noRecentCall')}
      </FlightTextSlot>
    </span>
  );

  return (
    <footer
      className={cn(
        'mt-2 flex min-w-0 items-center justify-between px-0.5 text-[0.6875rem]',
        isDark ? 'text-[#b0b7c6]' : 'text-[#4b505c]',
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
            {t('overview.topology.viewLogs')}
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

export interface RouteTopologyEmptyPlaceholderProps {
  side: 'left' | 'right';
  buttonRef: RefObject<HTMLButtonElement | null>;
  label: string;
  isDark: boolean;
  onClick: () => void;
}

/** Empty-column placeholder button with a muted port dot for the live routing canvas. */
export function RouteTopologyEmptyPlaceholder({
  side,
  buttonRef,
  label,
  isDark,
  onClick,
}: RouteTopologyEmptyPlaceholderProps) {
  const isLeft = side === 'left';
  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onClick}
      className={cn(
        'relative flex min-h-[46px] w-full items-center justify-center rounded-[9px] border px-3.5 py-2 text-[0.71875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
        isLeft ? 'gap-2' : 'border-dashed',
        isLeft
          ? isDark
            ? 'border-white/[0.11] bg-[#1b1d25]/85 text-[#c7cdd9] hover:border-white/[0.2] hover:bg-[#20232d]'
            : 'border-[#111214]/[0.11] bg-white/95 text-[#4b505c] hover:border-[#111214]/[0.2] hover:bg-white'
          : isDark
            ? 'border-white/[0.13] bg-[#1b1d25]/55 text-[#8f97a8] hover:border-white/[0.24] hover:bg-[#1f222c] hover:text-[#d1d5db]'
            : 'border-[#111214]/[0.14] bg-white/65 text-[#6b7280] hover:border-[#111214]/[0.26] hover:bg-white hover:text-[#374151]',
      )}
    >
      {isLeft && (
        <span
          className={cn(
            'size-[6px] shrink-0 rounded-full',
            isDark ? 'bg-[#6b7280]' : 'bg-[#9ca3af]',
          )}
        />
      )}
      <span>{label}</span>
      <span
        className={cn(
          'pointer-events-none absolute top-1/2 size-[6px] -translate-y-1/2 rounded-full border-[1.5px]',
          isLeft ? 'right-[-3.5px]' : 'left-[-3.5px]',
          isDark ? 'border-white/[0.18] bg-[#1b1d25]' : 'border-[#111214]/[0.18] bg-white',
        )}
      />
    </button>
  );
}

export interface RouteTopologyCollapsedProjectCardProps {
  projectId: string;
  projectName: string;
  projTone: ProjectTagStyle;
  groupIcon?: string | null;
  serviceCountLabel: string;
  collapsedStatText: string;
  latestCallLabel: string;
  latestLatencyMs: number | null;
  readyCount: number;
  serverCount: number;
  groupHoverBorder: string;
  groupDimmed: boolean;
  isDark: boolean;
  reducedMotion: boolean;
  onCardRef: (el: HTMLDivElement | null) => void;
  onPortRef: (el: HTMLSpanElement | null) => void;
  onChipRef: (el: HTMLSpanElement | null) => void;
  onStatRef: (el: HTMLSpanElement | null) => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onToggle: () => void;
}

/** Collapsed project group card on the right column of the live routing topology canvas. */
export function RouteTopologyCollapsedProjectCard({
  projectName,
  projTone,
  groupIcon,
  serviceCountLabel,
  collapsedStatText,
  latestCallLabel,
  latestLatencyMs,
  readyCount,
  serverCount,
  groupHoverBorder,
  groupDimmed,
  isDark,
  reducedMotion,
  onCardRef,
  onPortRef,
  onChipRef,
  onStatRef,
  onMouseEnter,
  onMouseLeave,
  onToggle,
}: RouteTopologyCollapsedProjectCardProps) {
  const { t } = useI18n();
  return (
    <div className="w-full">
      <div
        ref={onCardRef}
        role="button"
        tabIndex={0}
        aria-expanded={false}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle();
          }
        }}
        data-hover-border={groupHoverBorder}
        style={groupHoverBorder ? { borderColor: groupHoverBorder } : undefined}
        className={cn(
          'zv-route-node-card zv-focus-ring cursor-pointer select-none',
          groupDimmed && 'border-dashed opacity-[0.28]',
        )}
      >
        <span
          ref={onPortRef}
          className={cn(
            'absolute top-1/2 left-[-3.5px] size-[6px] -translate-y-1/2 rounded-full border-[1.5px] transition-colors',
            isDark ? 'border-white/[0.19] bg-[#1b1d25]' : 'border-[#111214]/[0.18] bg-white',
          )}
        />

        <div className="flex items-center gap-2">
          <UpstreamIcon icon={groupIcon} size="xs" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-[0.75rem] leading-[1.2] font-semibold">
                  {projectName}
                </span>
                <span
                  className="size-[6px] shrink-0 rounded-full"
                  style={{ backgroundColor: projTone.hex }}
                />
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <span
                  className="rounded-[6px] border px-1.5 py-[1px] text-[0.59375rem] leading-[1.2] font-medium tabular-nums"
                  style={{
                    backgroundColor: projTone.backgroundColor,
                    borderColor: projTone.borderColor,
                    color: projTone.color,
                  }}
                >
                  {serviceCountLabel}
                </span>
                <CaretDown
                  weight="bold"
                  className={cn(
                    'size-3 shrink-0 transition-transform',
                    reducedMotion ? 'duration-0' : 'duration-200',
                    isDark ? 'text-[#8f97a8]' : 'text-[#6b7280]',
                  )}
                />
              </div>
            </div>
            <div
              className={cn(
                'mt-[3px] truncate text-[0.625rem] leading-[1.2] tabular-nums',
                isDark ? 'text-[#757e91]' : 'text-[#7d8494]',
              )}
            >
              {collapsedStatText}
            </div>
          </div>
        </div>

        <div
          className={cn(
            'mt-[7px] flex min-h-[22px] items-center justify-between gap-1.5 border-t border-dashed pt-[5px] text-[0.625rem]',
            isDark ? 'border-white/[0.085]' : 'border-[#111214]/[0.085]',
          )}
        >
          <span
            ref={onChipRef}
            title={latestCallLabel || undefined}
            className={cn(
              'max-w-[132px] truncate rounded-[4px] border border-transparent px-[6px] py-[1px] font-mono text-[0.59375rem] transition-colors',
              latestCallLabel &&
                (isDark ? 'bg-white/[0.07] text-[#b0b7c6]' : 'bg-[#f1f2f5] text-[#4b505c]'),
            )}
          >
            <FlightTextSlot>{latestCallLabel}</FlightTextSlot>
          </span>
          <span
            ref={onStatRef}
            title={latestLatencyMs != null ? formatDurationExactMs(latestLatencyMs) : undefined}
            className={cn(
              'shrink-0 whitespace-nowrap text-[0.625rem] tabular-nums',
              isDark ? 'text-[#757e91]' : 'text-[#7d8494]',
            )}
          >
            <FlightTextSlot>
              {latestLatencyMs != null
                ? formatDuration(latestLatencyMs)
                : t('overview.topology.readyRatio', {
                    ready: readyCount,
                    total: serverCount,
                  })}
            </FlightTextSlot>
          </span>
        </div>
      </div>
    </div>
  );
}
