import { useRef, useState } from 'react';
import {
  OverviewContextUsagePopover,
  type OverviewProjectMetaMap,
} from '@/components/overview-context-popover';
import type { NavTab } from '@/components/zevan-glyph';
import type { UpstreamSummary } from '@/lib/api';
import { formatTokensK } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import type {
  OverviewSkillSummary,
  OverviewStatsRange,
  OverviewStatsResponse,
} from '@/lib/overview-stats-api';
import { resolveUpstreamScopeMode } from '@/lib/project-scope';
import { resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';
import { useOverviewV3Text } from '@/locales/v3/overview-stats';

export interface OverviewTelemetryStripProps {
  upstreams: UpstreamSummary[];
  activeEnabledCount: number;
  totalExposedTools: number;
  globalEnabledTokens: number;
  projectEnabledTokens: number;
  enabledGlobalCount: number;
  enabledProjectCount: number;
  enabledGlobalRanked: UpstreamSummary[];
  enabledProjectRanked: UpstreamSummary[];
  unboundCount: number;
  zeroTokenUpstreams: UpstreamSummary[];
  maxGlobalTokens: number;
  maxProjectTokens: number;
  projectMetaMap: OverviewProjectMetaMap;
  onDemandToolDiscovery: boolean;
  stats: OverviewStatsResponse | null;
  range: OverviewStatsRange;
  skillSummary: OverviewSkillSummary | null;
  formatToolCount: (count: number) => string;
  formatUnboundCount: (count: number) => string;
  onNavigateTab: (tab: NavTab) => void;
  onOpenUpstream: (scope: string, name: string) => void;
}

/** Unified 4-cell compact telemetry strip across MCP, skills, MCP context, and call stats */
export function OverviewTelemetryStrip({
  upstreams,
  activeEnabledCount,
  totalExposedTools,
  globalEnabledTokens,
  projectEnabledTokens,
  enabledGlobalCount,
  enabledProjectCount,
  enabledGlobalRanked,
  enabledProjectRanked,
  unboundCount,
  zeroTokenUpstreams,
  maxGlobalTokens,
  maxProjectTokens,
  projectMetaMap,
  onDemandToolDiscovery,
  stats,
  range,
  skillSummary,
  formatToolCount,
  formatUnboundCount,
  onNavigateTab,
  onOpenUpstream,
}: OverviewTelemetryStripProps) {
  const { locale } = useI18n();
  const { t3 } = useOverviewV3Text(locale);
  const contextTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [contextPopoverOpen, setContextPopoverOpen] = useState(false);

  let runningCount = 0;
  let readyCount = 0;
  let sleepingCount = 0;
  let offlineCount = 0;

  for (const u of upstreams) {
    if (resolveUpstreamScopeMode(u) === 'unassigned') continue;
    const health = resolveUpstreamHealth(u);
    if (health === 'running') {
      runningCount += 1;
    } else if (health === 'offline') {
      offlineCount += 1;
    } else if (health === 'ready') {
      const isUnmanagedRemote = (u.transport === 'http' || u.transport === 'sse') && !u.managed;
      if (isUnmanagedRemote) readyCount += 1;
      else sleepingCount += 1;
    }
  }

  const scopedStats = stats && stats.range === range ? stats : null;
  const totalMcpTokens =
    scopedStats?.contextBreakdown?.totalTokens ?? globalEnabledTokens + projectEnabledTokens;
  const totalCalls = scopedStats?.totals.calls ?? 0;
  const okCalls = scopedStats?.totals.ok ?? 0;
  const errCalls = scopedStats?.totals.error ?? 0;
  const successRate =
    totalCalls > 0
      ? `${(scopedStats?.totals.successRate ?? 100).toFixed(1)}%`
      : t3('stripCallsNoData');

  const callsTitle =
    range === '24h'
      ? t3('stripCallsTitle24h')
      : range === '7d'
        ? t3('stripCallsTitle7d')
        : t3('stripCallsTitle30d');

  const skillSubParts: string[] = [];
  if (skillSummary) {
    if (skillSummary.unimportedCount > 0) {
      skillSubParts.push(t3('stripSkillsUnimported', { count: skillSummary.unimportedCount }));
    }
    if (skillSummary.sharedCount > 0) {
      skillSubParts.push(t3('stripSkillsShared', { count: skillSummary.sharedCount }));
    }
  }
  const skillSubText = !skillSummary
    ? '—'
    : skillSubParts.length > 0
      ? skillSubParts.join(' · ')
      : skillSummary.libraryCount > 0
        ? t3('stripSkillsAllSynced')
        : t3('stripSkillsEmpty');

  const toggleContextPopover = () => setContextPopoverOpen((prev) => !prev);

  return (
    <div
      data-overview-telemetry-strip=""
      className="zv-surface-card grid grid-cols-1 divide-y divide-border sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4"
    >
      <button
        type="button"
        data-telemetry-cell="mcp"
        onClick={() => onNavigateTab('upstreams')}
        className="flex min-w-0 flex-col justify-between overflow-hidden rounded-t-[10px] px-3.5 py-2.5 text-left transition-colors hover:bg-surface-hover sm:rounded-tl-[10px] sm:rounded-tr-none sm:border-r sm:border-b sm:border-border lg:rounded-l-[10px] lg:rounded-tr-none lg:border-b-0 cursor-pointer"
      >
        <div className="flex min-w-0 items-center justify-between gap-2 text-[0.6875rem] text-ink-3">
          <span className="truncate">{t3('stripMcpTitle')}</span>
          {offlineCount > 0 ? (
            <span className="shrink-0 rounded-[5px] bg-[#fb923c]/15 px-1.5 py-[1px] text-[0.65625rem] font-medium tabular-nums text-[#ea580c] dark:text-orange-300">
              {t3('stripMcpOffline', { count: offlineCount })}
            </span>
          ) : (
            <span className="shrink-0 rounded-[5px] bg-status-soft px-1.5 py-[1px] text-[0.65625rem] font-medium text-status-ink">
              {t3('stripMcpHealthy')}
            </span>
          )}
        </div>
        <div className="mt-1 truncate text-[1.1875rem] font-semibold leading-tight tracking-tight tabular-nums text-foreground">
          {activeEnabledCount} <span className="text-[0.875rem] font-normal text-ink-3">/</span>{' '}
          {upstreams.length}
        </div>
        <div className="mt-1 truncate text-[0.6875rem] tabular-nums text-ink-3">
          {t3('stripMcpBreakdown', {
            running: runningCount,
            ready: readyCount,
            sleeping: sleepingCount,
          })}
        </div>
      </button>

      <button
        type="button"
        data-telemetry-cell="skills"
        onClick={() => onNavigateTab('skills')}
        className="flex min-w-0 flex-col justify-between overflow-hidden px-3.5 py-2.5 text-left transition-colors hover:bg-surface-hover sm:border-b sm:border-border lg:border-r lg:border-b-0 cursor-pointer"
      >
        <div className="flex min-w-0 items-center justify-between gap-2 text-[0.6875rem] text-ink-3">
          <span className="truncate">{t3('stripSkillsTitle')}</span>
          {skillSummary && skillSummary.updatableCount > 0 && (
            <span className="shrink-0 rounded-[5px] bg-status-soft px-1.5 py-[1px] text-[0.65625rem] font-medium tabular-nums text-status-ink">
              {t3('stripSkillsUpdates', { count: skillSummary.updatableCount })}
            </span>
          )}
        </div>
        <div className="mt-1 truncate text-[1.1875rem] font-semibold leading-tight tracking-tight tabular-nums text-foreground">
          {skillSummary ? skillSummary.libraryCount : '—'}
        </div>
        <div className="mt-1 truncate text-[0.6875rem] tabular-nums text-ink-3">{skillSubText}</div>
      </button>

      <div
        data-telemetry-cell="context"
        className="flex min-w-0 flex-col justify-between px-3.5 py-2.5 text-left transition-colors hover:bg-surface-hover sm:border-r sm:border-border"
      >
        <div className="flex min-w-0 items-center justify-between gap-2 text-[0.6875rem] text-ink-3">
          <span className="truncate">{t3('stripContextTitle')}</span>
          <span className="shrink-0 rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium text-ink-2">
            {onDemandToolDiscovery ? t3('stripContextModeOnDemand') : t3('stripContextModeFull')}
          </span>
        </div>
        <div className="mt-1 flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <button
            ref={contextTriggerRef}
            type="button"
            aria-expanded={contextPopoverOpen}
            onClick={toggleContextPopover}
            className="min-w-0 shrink-0 text-[1.1875rem] font-semibold leading-tight tracking-tight tabular-nums text-foreground cursor-pointer"
          >
            {formatTokensK(totalMcpTokens)}
          </button>
          <div className="shrink-0">
            <OverviewContextUsagePopover
              open={contextPopoverOpen}
              onOpenChange={setContextPopoverOpen}
              externalTriggerRef={contextTriggerRef}
              globalEnabledTokens={globalEnabledTokens}
              projectEnabledTokens={projectEnabledTokens}
              enabledGlobalCount={enabledGlobalCount}
              enabledProjectCount={enabledProjectCount}
              enabledGlobalRanked={enabledGlobalRanked}
              enabledProjectRanked={enabledProjectRanked}
              unboundCount={unboundCount}
              zeroTokenUpstreams={zeroTokenUpstreams}
              maxGlobalTokens={maxGlobalTokens}
              maxProjectTokens={maxProjectTokens}
              projectMetaMap={projectMetaMap}
              onDemandToolDiscovery={onDemandToolDiscovery}
              formatUnboundCount={formatUnboundCount}
              onOpenUpstream={onOpenUpstream}
            />
          </div>
        </div>
        <div className="mt-1 min-w-0 truncate text-[0.6875rem] tabular-nums text-ink-3">
          {t3('stripContextSub', {
            services: activeEnabledCount,
            tools: formatToolCount(totalExposedTools),
          })}
        </div>
      </div>

      <button
        type="button"
        data-telemetry-cell="calls"
        onClick={() => onNavigateTab('calls')}
        className="flex min-w-0 flex-col justify-between overflow-hidden rounded-b-[10px] px-3.5 py-2.5 text-left transition-colors hover:bg-surface-hover sm:rounded-bl-none sm:rounded-br-[10px] lg:rounded-r-[10px] lg:rounded-bl-none cursor-pointer"
      >
        <div className="flex min-w-0 items-center justify-between gap-2 text-[0.6875rem] text-ink-3">
          <span className="truncate">{callsTitle}</span>
          <span
            className={cn(
              'shrink-0 rounded-[5px] px-1.5 py-[1px] text-[0.65625rem] font-medium tabular-nums',
              totalCalls === 0
                ? 'bg-secondary text-ink-3'
                : errCalls > 0 && (scopedStats?.totals.successRate ?? 100) < 95
                  ? 'bg-[#fb923c]/15 text-[#ea580c] dark:text-orange-300'
                  : 'bg-status-soft text-status-ink',
            )}
          >
            {successRate}
          </span>
        </div>
        <div className="mt-1 truncate text-[1.1875rem] font-semibold leading-tight tracking-tight tabular-nums text-foreground">
          {totalCalls}
        </div>
        <div className="mt-1 truncate font-mono text-[0.6875rem] tabular-nums text-ink-3">
          {t3('stripCallsOkErr', { ok: okCalls, error: errCalls })}
        </div>
      </button>
    </div>
  );
}
