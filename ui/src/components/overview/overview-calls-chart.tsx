import {
  BarController,
  BarElement,
  CategoryScale,
  Chart,
  type ChartConfiguration,
  Filler,
  LinearScale,
  LineController,
  LineElement,
  type Plugin,
  PointElement,
  Tooltip,
} from 'chart.js';
import { useEffect, useRef, useState } from 'react';
import {
  getMintEmeraldPalette,
  resolvePeakOkThreshold,
} from '@/components/overview/mint-emerald-palette';
import type { OverviewStatsBucket, OverviewStatsRange } from '@/lib/overview-stats-api';

Chart.register(
  BarController,
  BarElement,
  CategoryScale,
  LinearScale,
  Tooltip,
  LineController,
  LineElement,
  PointElement,
  Filler,
);

export type CallsChartStyle = 'histogram' | 'line';

export interface OverviewCallsChartProps {
  buckets: readonly OverviewStatsBucket[];
  range: OverviewStatsRange;
  chartStyle: CallsChartStyle;
  isDark: boolean;
  okLabel: string;
  errorLabel: string;
  successRateLabel: string;
  fallbackText: string;
  onHoverBucket?: (bucket: OverviewStatsBucket | null) => void;
}

const MONO_FONT = '"JetBrains Mono", "Cascadia Mono", ui-monospace, SFMono-Regular, monospace';

/** Compute a clean integer ceiling for Y-axis ticks */
function resolveAxisCeiling(buckets: readonly OverviewStatsBucket[]): number {
  let rawMax = 0;
  for (const b of buckets) rawMax = Math.max(rawMax, b.ok + b.error);
  if (rawMax <= 4) return 4;
  const step = rawMax <= 20 ? 5 : rawMax <= 50 ? 10 : rawMax <= 200 ? 25 : 50;
  return Math.ceil(rawMax / step) * step;
}

/** Draw subtle 1.5px baseline ticks for zero-call histogram buckets */
function createZeroFloorPlugin(
  buckets: readonly OverviewStatsBucket[],
  floorColor: string,
): Plugin<'bar'> {
  return {
    id: 'zevanZeroCallFloor',
    afterDatasetsDraw(chart) {
      const xScale = chart.scales.x;
      const yScale = chart.scales.y;
      if (!xScale || !yScale) return;
      const meta = chart.getDatasetMeta(0);
      const count = buckets.length;
      if (count === 0) return;

      const ctx = chart.ctx;
      const slotW = (xScale.right - xScale.left) / count;
      const fallbackWidth = Math.max(4, Math.min(28, slotW * 0.68));
      const baseY = yScale.getPixelForValue(0);

      ctx.save();
      ctx.fillStyle = floorColor;
      for (let i = 0; i < count; i += 1) {
        const b = buckets[i];
        if (b.ok > 0 || b.error > 0) continue;
        const elem = meta.data[i] as unknown as { x?: number; width?: number } | undefined;
        const cx = elem?.x ?? xScale.getPixelForValue(i);
        const w = elem?.width && elem.width > 0 ? elem.width : fallbackWidth;
        ctx.fillRect(cx - w / 2, baseY - 1.5, w, 1.5);
      }
      ctx.restore();
    },
  };
}

/** Lazy-loaded Chart.js v4 precision histogram and sharp line renderer */
export default function OverviewCallsChart({
  buckets,
  range,
  chartStyle,
  isDark,
  okLabel,
  errorLabel,
  successRateLabel,
  fallbackText,
  onHoverBucket,
}: OverviewCallsChartProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hoverCbRef = useRef(onHoverBucket);
  hoverCbRef.current = onHoverBucket;
  const [canvasUnavailable, setCanvasUnavailable] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (!ctx) {
      setCanvasUnavailable(true);
      return;
    }
    setCanvasUnavailable(false);

    const palette = getMintEmeraldPalette(isDark);
    const labels = buckets.map((b) => b.label);
    const okData = buckets.map((b) => b.ok);
    const errData = buckets.map((b) => b.error);
    const peakThreshold = resolvePeakOkThreshold(buckets);
    const maxY = resolveAxisCeiling(buckets);
    const bucketCount = buckets.length;

    const shouldShowXTick = (index: number): boolean => {
      if (bucketCount <= 8) return true;
      if (index === 0 || index === bucketCount - 1) return true;
      const step = range === '24h' ? 4 : 5;
      return index % step === 0;
    };

    const tickFont = { family: MONO_FONT, size: 10 };
    const tooltipOptions = {
      enabled: true,
      mode: 'index' as const,
      intersect: false,
      backgroundColor: palette.tooltipBg,
      borderColor: palette.tooltipBorder,
      borderWidth: 1,
      cornerRadius: 7,
      padding: 8,
      titleColor: palette.tooltipTitle,
      bodyColor: palette.tooltipBody,
      titleFont: { family: MONO_FONT, size: 11, weight: 600 as const },
      bodyFont: { family: MONO_FONT, size: 11 },
      displayColors: true,
      boxWidth: 7,
      boxHeight: 7,
      callbacks: {
        title: (items: { dataIndex: number }[]) => {
          const idx = items[0]?.dataIndex;
          return idx !== undefined ? (buckets[idx]?.label ?? '') : '';
        },
        labelColor: (item: { datasetIndex: number; dataIndex: number }) => {
          const color =
            item.datasetIndex === 1
              ? palette.barError
              : chartStyle === 'line'
                ? palette.lineStroke
                : (buckets[item.dataIndex]?.ok ?? 0) >= peakThreshold
                  ? palette.barPeak
                  : palette.barOk;
          return { borderColor: color, backgroundColor: color };
        },
        afterBody: (items: { dataIndex: number }[]) => {
          const idx = items[0]?.dataIndex;
          const b = idx !== undefined ? buckets[idx] : undefined;
          if (!b) return '';
          const total = b.ok + b.error;
          return `${successRateLabel}: ${total > 0 ? `${((b.ok / total) * 100).toFixed(1)}%` : '—'}`;
        },
      },
    };

    const sharedScales = {
      x: {
        stacked: chartStyle === 'histogram',
        grid: { display: false },
        border: { color: palette.axisBorder },
        ticks: {
          color: palette.tickText,
          autoSkip: false,
          maxRotation: 0,
          font: tickFont,
          callback: (_value: string | number, index: number) =>
            shouldShowXTick(index) ? (labels[index] ?? '') : '',
        },
      },
      y: {
        stacked: chartStyle === 'histogram',
        beginAtZero: true,
        suggestedMax: maxY,
        border: { display: false },
        grid: {
          color: palette.grid,
          lineWidth: 1,
        },
        ticks: {
          color: palette.tickText,
          precision: 0,
          maxTicksLimit: 5,
          font: tickFont,
        },
      },
    };

    const onHover = (_event: unknown, elements: { index: number }[]) => {
      const idx = elements[0]?.index;
      if (idx === undefined) {
        hoverCbRef.current?.(null);
        return;
      }
      hoverCbRef.current?.(buckets[idx] ?? null);
    };

    const sharedOptions = {
      responsive: true,
      maintainAspectRatio: false,
      animation: false as const,
      interaction: { mode: 'index' as const, intersect: false },
      onHover,
      plugins: {
        legend: { display: false },
        tooltip: tooltipOptions,
      },
      scales: sharedScales,
    };

    let chart: Chart<'bar' | 'line'>;
    if (chartStyle === 'histogram') {
      const okColors = buckets.map((b) =>
        b.ok >= peakThreshold ? palette.barPeak : palette.barOk,
      );
      const barShape = {
        borderRadius: 2,
        borderSkipped: false as const,
        barPercentage: bucketCount > 20 ? 0.78 : bucketCount > 10 ? 0.72 : 0.46,
        categoryPercentage: 0.88,
        maxBarThickness: 32,
      };
      const config: ChartConfiguration<'bar'> = {
        type: 'bar',
        data: {
          labels,
          datasets: [
            {
              label: okLabel,
              data: okData,
              backgroundColor: okColors,
              hoverBackgroundColor: palette.barPeak,
              ...barShape,
            },
            {
              label: errorLabel,
              data: errData,
              backgroundColor: palette.barError,
              hoverBackgroundColor: palette.barError,
              ...barShape,
            },
          ],
        },
        options: sharedOptions,
        plugins: [createZeroFloorPlugin(buckets, palette.barFloor)],
      };
      chart = new Chart(ctx, config) as unknown as Chart<'bar' | 'line'>;
    } else {
      const lineShape = { tension: 0, pointHoverRadius: 4, pointStyle: 'rect' as const };
      const config: ChartConfiguration<'line'> = {
        type: 'line',
        data: {
          labels,
          datasets: [
            {
              ...lineShape,
              label: okLabel,
              data: okData,
              borderColor: palette.lineStroke,
              backgroundColor: (scriptCtx) => {
                const area = scriptCtx.chart.chartArea;
                if (!area) return palette.lineFill;
                const grad = scriptCtx.chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
                grad.addColorStop(0, palette.lineFillTop);
                grad.addColorStop(1, palette.lineFillBottom);
                return grad;
              },
              borderWidth: 1.8,
              fill: true,
              pointRadius: bucketCount <= 8 ? 3 : 0,
              pointBackgroundColor: palette.lineStroke,
              pointBorderColor: palette.lineStroke,
            },
            {
              ...lineShape,
              label: errorLabel,
              data: errData,
              borderColor: palette.barError,
              backgroundColor: 'transparent',
              borderWidth: 1.5,
              fill: false,
              pointRadius: errData.map((v) => (v > 0 ? 3 : 0)),
              pointBackgroundColor: palette.barError,
              pointBorderColor: palette.barError,
            },
          ],
        },
        options: sharedOptions,
      };
      chart = new Chart(ctx, config) as unknown as Chart<'bar' | 'line'>;
    }

    return () => {
      hoverCbRef.current?.(null);
      chart.destroy();
    };
  }, [buckets, range, chartStyle, isDark, okLabel, errorLabel, successRateLabel]);

  if (canvasUnavailable) {
    return (
      <div
        data-overview-chart-fallback=""
        className="flex h-[180px] flex-col items-center justify-center rounded-[7px] border border-dashed border-border bg-card-subtle/40 px-4 text-center"
      >
        <span className="text-[0.75rem] text-ink-3">{fallbackText}</span>
        <span className="mt-1 font-mono text-[0.6875rem] tabular-nums text-ink-3">
          {buckets.length} · {chartStyle}
        </span>
      </div>
    );
  }

  return (
    <div
      className="relative h-[180px] w-full"
      onMouseLeave={() => {
        hoverCbRef.current?.(null);
      }}
    >
      <canvas ref={canvasRef} data-overview-calls-canvas={chartStyle} />
    </div>
  );
}
