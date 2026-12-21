import { useMemo, useState } from 'react';
import { SlidingSegmentThumb } from '@/components/motion/tab-motion';
import { getMintEmeraldPalette } from '@/components/overview/mint-emerald-palette';
import type { NavTab } from '@/components/zevan-glyph';
import type { UpstreamSummary } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type {
  OverviewTopClient,
  OverviewTopServer,
  OverviewTopTool,
} from '@/lib/overview-stats-api';
import { cn } from '@/lib/utils';
import { useOverviewV3Text } from '@/locales/v3/overview-stats';

export type LeaderboardDimension = 'server' | 'tool' | 'client';

export interface OverviewLeaderboardCardProps {
  topServers: readonly OverviewTopServer[];
  topTools: readonly OverviewTopTool[];
  topClients: readonly OverviewTopClient[];
  upstreams?: readonly UpstreamSummary[];
  isDark: boolean;
  loading?: boolean;
  onOpenUpstream: (scope: string, name: string) => void;
  onNavigateTab: (tab: NavTab) => void;
}

interface NormalizedRow {
  key: string;
  label: string;
  secondary?: string;
  calls: number;
  sharePct: number;
  error: number;
  serverId?: string;
}

const DIMENSIONS: readonly LeaderboardDimension[] = ['server', 'tool', 'client'];
const DIM_KEYS = {
  server: ['dimServer', 'colNameServer'],
  tool: ['dimTool', 'colNameTool'],
  client: ['dimClient', 'colNameClient'],
} as const;
const TH_NUM_CLS = 'whitespace-nowrap px-1.5 pb-2 text-right font-medium';
const TD_NUM_CLS = 'whitespace-nowrap px-1.5 py-2 text-right font-mono tabular-nums';

/** Top 5 call telemetry leaderboard switching between services, tools, and clients */
export function OverviewLeaderboardCard({
  topServers,
  topTools,
  topClients,
  upstreams = [],
  isDark,
  loading = false,
  onOpenUpstream,
  onNavigateTab,
}: OverviewLeaderboardCardProps) {
  const { locale } = useI18n();
  const { t3 } = useOverviewV3Text(locale);
  const [dimension, setDimension] = useState<LeaderboardDimension>('server');
  const palette = getMintEmeraldPalette(isDark);

  const rows = useMemo<NormalizedRow[]>(() => {
    const toRow = (
      key: string,
      label: string,
      item: { calls: number; sharePct: number; error: number },
      serverId?: string,
    ): NormalizedRow => ({
      key,
      label,
      calls: item.calls,
      sharePct: item.sharePct,
      error: item.error,
      serverId,
    });
    if (dimension === 'server') {
      return topServers.slice(0, 5).map((item) => toRow(`srv:${item.id}`, item.id, item, item.id));
    }
    if (dimension === 'tool') {
      return topTools
        .slice(0, 5)
        .map((item) =>
          toRow(
            `tool:${item.serverId}:${item.toolName}`,
            `${item.serverId}.${item.toolName}`,
            item,
            item.serverId,
          ),
        );
    }
    return topClients
      .slice(0, 5)
      .map((item) => toRow(`client:${item.clientId}`, item.clientId, item));
  }, [dimension, topServers, topTools, topClients]);

  const maxCalls = Math.max(1, ...rows.map((r) => r.calls));
  const nameColHeader = t3(DIM_KEYS[dimension][1]);

  const handleRowClick = (row: NormalizedRow) => {
    if (row.serverId) {
      const matched = upstreams.find((u) => u.name === row.serverId);
      onOpenUpstream(matched?.scope || 'global', row.serverId);
    } else if (dimension === 'client') {
      onNavigateTab('tokens');
    }
  };

  return (
    <section
      data-overview-leaderboard=""
      className="zv-surface-card flex h-full min-w-0 flex-col px-4 py-3.5"
    >
      <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
        <h3 className="text-[0.8125rem] font-semibold text-foreground">{t3('leaderboardTitle')}</h3>
        <div
          role="group"
          aria-label={t3('leaderboardTitle')}
          className="inline-flex items-center rounded-[7px] border border-border bg-secondary p-0.5"
        >
          {DIMENSIONS.map((dim) => {
            const active = dimension === dim;
            return (
              <button
                key={dim}
                type="button"
                data-leaderboard-dim={dim}
                aria-pressed={active}
                onClick={() => setDimension(dim)}
                className={cn(
                  'relative rounded-[5px] px-2 py-0.5 text-[0.71875rem] font-medium transition-colors duration-150 motion-reduce:transition-none cursor-pointer',
                  active ? 'text-foreground' : 'text-ink-3 hover:text-foreground',
                )}
              >
                {active ? <SlidingSegmentThumb layoutId="zv-seg-overview-top" /> : null}
                <span className="relative z-10">{t3(DIM_KEYS[dim][0])}</span>
              </button>
            );
          })}
        </div>
      </div>

      {loading && rows.length === 0 ? (
        <div className="space-y-2 py-2">
          <div className="h-6 animate-pulse rounded-[6px] bg-card-subtle" />
          <div className="h-6 animate-pulse rounded-[6px] bg-card-subtle" />
          <div className="h-6 animate-pulse rounded-[6px] bg-card-subtle" />
        </div>
      ) : rows.length === 0 ? (
        <div
          data-overview-leaderboard-empty=""
          className="flex min-h-[156px] flex-1 items-center justify-center rounded-[7px] border border-dashed border-border bg-card-subtle/35 px-4 text-center text-[0.75rem] text-ink-3"
        >
          {t3('leaderboardEmpty')}
        </div>
      ) : (
        <div className="min-w-0 overflow-x-auto">
          <table className="w-full table-fixed border-collapse text-[0.75rem]">
            <thead>
              <tr className="border-b border-border text-left text-[0.6875rem] font-medium text-ink-3">
                <th className="w-6 px-1.5 pb-2 font-medium">#</th>
                <th className="px-1.5 pb-2 font-medium">{nameColHeader}</th>
                <th className="w-[74px] whitespace-nowrap px-1.5 pb-2 font-medium">
                  {t3('colDist')}
                </th>
                <th className={cn('w-[50px]', TH_NUM_CLS)}>{t3('colCalls')}</th>
                <th className={cn('w-[56px]', TH_NUM_CLS)}>{t3('colShare')}</th>
                <th className={cn('w-[42px]', TH_NUM_CLS)}>{t3('colErrors')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {rows.map((row, idx) => {
                const widthPct = Math.max(4, Math.round((row.calls / maxCalls) * 100));
                const barColor =
                  palette.leaderboardRanks[Math.min(idx, palette.leaderboardRanks.length - 1)];
                return (
                  <tr
                    key={row.key}
                    role="button"
                    tabIndex={0}
                    data-leaderboard-row={row.label}
                    onClick={() => handleRowClick(row)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleRowClick(row);
                      }
                    }}
                    className="zv-focus-ring transition-colors hover:bg-surface-hover cursor-pointer"
                  >
                    <td className="px-1.5 py-2 font-mono text-[0.6875rem] tabular-nums text-ink-3">
                      {idx + 1}
                    </td>
                    <td className="truncate px-1.5 py-2 font-mono text-[0.75rem] font-medium text-foreground">
                      <span title={row.label} className="block truncate">
                        {row.label}
                      </span>
                    </td>
                    <td className="px-1.5 py-2">
                      <div className="h-[6px] w-full overflow-hidden rounded-[2px] bg-black/[0.06] dark:bg-white/[0.08]">
                        <div
                          data-leaderboard-bar={idx}
                          className="h-full rounded-[2px]"
                          style={{ width: `${widthPct}%`, backgroundColor: barColor }}
                        />
                      </div>
                    </td>
                    <td className={cn(TD_NUM_CLS, 'font-medium text-foreground')}>{row.calls}</td>
                    <td className={cn(TD_NUM_CLS, 'text-ink-3')}>{row.sharePct.toFixed(1)}%</td>
                    <td
                      className={cn(
                        TD_NUM_CLS,
                        row.error > 0
                          ? 'font-medium text-[#ea580c] dark:text-orange-400'
                          : 'text-ink-3',
                      )}
                    >
                      {row.error}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
