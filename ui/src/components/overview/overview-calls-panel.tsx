import { ArrowsClockwise, ChartBar } from '@phosphor-icons/react';
import { lazy, Suspense, useState } from 'react';
import { SectionErrorBoundary } from '@/components/error-boundary';
import { SlidingSegmentThumb } from '@/components/motion/tab-motion';
import { getMintEmeraldPalette } from '@/components/overview/mint-emerald-palette';
import type { CallsChartStyle } from '@/components/overview/overview-calls-chart';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import type {
  OverviewStatsBucket,
  OverviewStatsRange,
  OverviewStatsResponse,
} from '@/lib/overview-stats-api';
import { cn } from '@/lib/utils';
import { useOverviewV3Text } from '@/locales/v3/overview-stats';

const LazyOverviewCallsChart = lazy(() => import('@/components/overview/overview-calls-chart'));

export interface OverviewCallsPanelProps {
  active?: boolean;
  stats: OverviewStatsResponse | null;
  range: OverviewStatsRange;
  loading: boolean;
  error: string | null;
  isDark: boolean;
  onRangeChange: (range: OverviewStatsRange) => void;
  onRetry: () => void;
}

const RANGES: readonly OverviewStatsRange[] = ['24h', '7d', '30d'];
const STYLES: readonly CallsChartStyle[] = ['histogram', 'line'];
const RANGE_LABEL_KEYS = {
  '24h': 'range24h',
  '7d': 'range7d',
  '30d': 'range30d',
} as const;
const SEG_GROUP_CLS =
  'inline-flex items-center rounded-[7px] border border-border bg-secondary p-0.5';
const SEG_BTN_CLS =
  'relative rounded-[5px] py-0.5 text-[0.71875rem] font-medium transition-colors duration-150 motion-reduce:transition-none cursor-pointer';

/** Precision call-distribution telemetry panel with lazy-loaded Chart.js v4 chart */
export function OverviewCallsPanel({
  active = true,
  stats,
  range,
  loading,
  error,
  isDark,
  onRangeChange,
  onRetry,
}: OverviewCallsPanelProps) {
  const { locale } = useI18n();
  const { t3 } = useOverviewV3Text(locale);
  const [chartStyle, setChartStyle] = useState<CallsChartStyle>('histogram');
  const [hoveredBucket, setHoveredBucket] = useState<OverviewStatsBucket | null>(null);
  const palette = getMintEmeraldPalette(isDark);

  const scopedStats = stats && stats.range === range ? stats : null;
  const buckets = scopedStats?.buckets ?? [];
  const totalCalls = scopedStats?.totals.calls ?? 0;

  const hoverSummary = hoveredBucket
    ? {
        label: hoveredBucket.label,
        ok: hoveredBucket.ok,
        error: hoveredBucket.error,
        rate:
          hoveredBucket.ok + hoveredBucket.error > 0
            ? `${((hoveredBucket.ok / (hoveredBucket.ok + hoveredBucket.error)) * 100).toFixed(0)}%`
            : '—',
      }
    : null;

  return (
    <section data-overview-calls-panel="" className="zv-surface-card px-4 py-3.5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <h3 className="text-[0.8125rem] font-semibold text-foreground">{t3('chartTitle')}</h3>
          <div
            data-overview-chart-readout=""
            className="inline-flex items-center gap-2.5 rounded-[6px] border border-border bg-card px-2.5 py-0.5 text-[0.71875rem] tabular-nums text-ink-2"
          >
            {hoverSummary ? (
              <>
                <span className="font-mono font-semibold text-foreground">
                  {hoverSummary.label}
                </span>
                <span className="font-mono">
                  {t3('readoutOk')} {hoverSummary.ok}
                </span>
                <span
                  className={cn(
                    'font-mono',
                    hoverSummary.error > 0
                      ? 'font-medium text-[#ea580c] dark:text-orange-400'
                      : 'text-ink-3',
                  )}
                >
                  {t3('readoutError')} {hoverSummary.error}
                </span>
                <span className="text-ink-3">
                  {t3('successRateLabel')} {hoverSummary.rate}
                </span>
              </>
            ) : (
              (chartStyle === 'line'
                ? ([
                    ['line', palette.lineStroke, t3('readoutOk')],
                    ['error', palette.barError, t3('legendError')],
                  ] as const)
                : ([
                    ['normal', palette.barOk, t3('legendNormal')],
                    ['peak', palette.barPeak, t3('legendPeak')],
                    ['error', palette.barError, t3('legendError')],
                  ] as const)
              ).map(([key, color, label]) => (
                <span key={key} className="inline-flex items-center gap-1">
                  <span
                    data-legend-swatch={key}
                    className="size-[7px] rounded-[2px]"
                    style={{ backgroundColor: color }}
                  />
                  {label}
                </span>
              ))
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <div role="group" aria-label={t3('chartTitle')} className={SEG_GROUP_CLS}>
            {STYLES.map((style) => {
              const active = chartStyle === style;
              return (
                <button
                  key={style}
                  type="button"
                  data-chart-style={style}
                  aria-pressed={active}
                  onClick={() => setChartStyle(style)}
                  className={cn(
                    SEG_BTN_CLS,
                    'px-2',
                    active ? 'text-foreground' : 'text-ink-3 hover:text-foreground',
                  )}
                >
                  {active ? <SlidingSegmentThumb layoutId="zv-seg-overview-chart" /> : null}
                  <span className="relative z-10">
                    {style === 'histogram' ? t3('styleHistogram') : t3('styleSharpLine')}
                  </span>
                </button>
              );
            })}
          </div>

          <div role="group" aria-label={t3('range24h')} className={SEG_GROUP_CLS}>
            {RANGES.map((r) => {
              const active = range === r;
              return (
                <button
                  key={r}
                  type="button"
                  data-stats-range={r}
                  aria-pressed={active}
                  onClick={() => {
                    setHoveredBucket(null);
                    onRangeChange(r);
                  }}
                  className={cn(
                    SEG_BTN_CLS,
                    'px-2.5 tabular-nums',
                    active ? 'text-foreground' : 'text-ink-3 hover:text-foreground',
                  )}
                >
                  {active ? <SlidingSegmentThumb layoutId="zv-seg-overview-range" /> : null}
                  <span className="relative z-10">{t3(RANGE_LABEL_KEYS[r])}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {error && !scopedStats ? (
        <div
          data-overview-chart-error=""
          className="flex h-[180px] flex-col items-center justify-center gap-2 rounded-[7px] border border-border bg-card-subtle/40 px-4 text-center"
        >
          <p className="text-[0.78125rem] font-medium text-foreground">{t3('chartLoadFailed')}</p>
          <p className="max-w-md truncate font-mono text-[0.6875rem] text-ink-3">{error}</p>
          <Button size="xs" variant="outline" onClick={onRetry}>
            <ArrowsClockwise className="size-3" />
            {t3('retryBtn')}
          </Button>
        </div>
      ) : loading && !scopedStats ? (
        <div
          data-overview-chart-loading=""
          className="h-[180px] animate-pulse rounded-[7px] bg-card-subtle"
        />
      ) : totalCalls === 0 ? (
        <div
          data-overview-chart-empty=""
          className="flex h-[180px] flex-col items-center justify-center rounded-[7px] border border-dashed border-border bg-card-subtle/35 px-4 text-center"
        >
          <ChartBar className="mb-2 size-5 text-ink-3/70" />
          <p className="text-[0.78125rem] font-medium text-foreground">{t3('chartEmptyTitle')}</p>
          <p className="mt-1 max-w-md text-[0.71875rem] text-ink-3">{t3('chartEmptyHint')}</p>
        </div>
      ) : !active ? (
        <div className="h-[180px] rounded-[7px] bg-card-subtle/20" aria-hidden="true" />
      ) : (
        <SectionErrorBoundary title={t3('chartTitle')}>
          <Suspense
            fallback={
              <div className="flex h-[180px] items-center justify-center rounded-[7px] bg-card-subtle/40 text-[0.75rem] text-ink-3">
                {t3('chartLoading')}
              </div>
            }
          >
            <LazyOverviewCallsChart
              buckets={buckets}
              range={range}
              chartStyle={chartStyle}
              isDark={isDark}
              okLabel={chartStyle === 'line' ? t3('readoutOk') : t3('legendNormal')}
              errorLabel={t3('legendError')}
              successRateLabel={t3('successRateLabel')}
              fallbackText={t3('chartCanvasFallback')}
              onHoverBucket={setHoveredBucket}
            />
          </Suspense>
        </SectionErrorBoundary>
      )}
    </section>
  );
}
