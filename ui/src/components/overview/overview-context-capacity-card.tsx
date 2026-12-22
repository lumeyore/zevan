import { type KeyboardEvent, useMemo, useState } from 'react';
import { getMintEmeraldPalette } from '@/components/overview/mint-emerald-palette';
import type { UpstreamSummary } from '@/lib/api';
import { formatTokensK, formatTokensTooltip } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import type { OverviewContextBreakdown, OverviewContextServer } from '@/lib/overview-stats-api';
import { resolveUpstreamScopeMode } from '@/lib/project-scope';
import { cn } from '@/lib/utils';
import { useOverviewV3Text } from '@/locales/v3/overview-stats';

export interface OverviewContextCapacityCardProps {
  contextBreakdown: OverviewContextBreakdown | null;
  upstreams: UpstreamSummary[];
  isDark: boolean;
  onOpenUpstream: (scope: string, name: string) => void;
}

interface CapacitySlice {
  key: string;
  serverId: string | null;
  label: string;
  toolsCount: number;
  tokens: number;
  sharePct: number;
  color: string;
}

const CX = 80;
const R = 58;
const BASE_SW = 18;
const ACTIVE_SW = 22;
const GAP_RAD = 2.6 / R;
const MIN_RAD = 4 / R;

/** Build fallback MCP-only context breakdown from loaded enabled upstreams */
function buildFallbackBreakdown(upstreams: UpstreamSummary[]): OverviewContextBreakdown {
  const active = upstreams
    .filter(
      (u) =>
        u.enabled && resolveUpstreamScopeMode(u) !== 'unassigned' && (u.estimatedTokens ?? 0) > 0,
    )
    .sort((a, b) => (b.estimatedTokens ?? 0) - (a.estimatedTokens ?? 0));

  const totalTokens = active.reduce((sum, u) => sum + (u.estimatedTokens ?? 0), 0);
  if (totalTokens <= 0) return { totalTokens: 0, servers: [] };
  const servers: OverviewContextServer[] = active.map((u) => ({
    id: u.name,
    toolsCount: u.exposedTools,
    tokens: u.estimatedTokens ?? 0,
    sharePct: 0,
  }));
  return { totalTokens, servers };
}

/** Compute non-overlapping SVG arc path strings for multi-slice donut charts */
function buildDonutPaths(slices: readonly CapacitySlice[]): (string | null)[] {
  const n = slices.length;
  if (n === 0) return [];
  if (n === 1) return [null];
  const sum = slices.reduce((acc, s) => acc + s.tokens, 0);
  if (!Number.isFinite(sum) || sum <= 0) return [];

  const avail = Math.PI * 2 - GAP_RAD * n;
  const minArc = Math.min(MIN_RAD, avail / n);
  const raw = slices.map((s) => Math.max(minArc, (s.tokens / sum) * avail));
  const rawSum = raw.reduce((a, b) => a + b, 0);
  const scale = rawSum > 0 ? avail / rawSum : 1;

  let cursor = -Math.PI / 2 + GAP_RAD / 2;
  return raw.map((val) => {
    const sweep = val * scale;
    const start = cursor;
    const end = cursor + sweep;
    cursor = end + GAP_RAD;
    return `M ${(CX + R * Math.cos(start)).toFixed(2)} ${(CX + R * Math.sin(start)).toFixed(2)} A ${R} ${R} 0 ${sweep > Math.PI ? 1 : 0} 1 ${(CX + R * Math.cos(end)).toFixed(2)} ${(CX + R * Math.sin(end)).toFixed(2)}`;
  });
}

/** MCP-only context distribution card with SVG donut chart and linked legend */
export function OverviewContextCapacityCard({
  contextBreakdown,
  upstreams,
  isDark,
  onOpenUpstream,
}: OverviewContextCapacityCardProps) {
  const { locale } = useI18n();
  const { t3 } = useOverviewV3Text(locale);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const palette = getMintEmeraldPalette(isDark);

  const effectiveBreakdown = useMemo(
    () => contextBreakdown ?? buildFallbackBreakdown(upstreams),
    [contextBreakdown, upstreams],
  );

  const slices = useMemo<CapacitySlice[]>(() => {
    const total = effectiveBreakdown.totalTokens;
    const sorted = [...effectiveBreakdown.servers]
      .filter((s) => Number.isFinite(s.tokens) && s.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens);

    if (!Number.isFinite(total) || total <= 0 || sorted.length === 0) return [];

    const colors = palette.capacitySegments;
    const fold = sorted.length > 5;
    const head = sorted.slice(0, fold ? 4 : 5);
    const tail = fold ? sorted.slice(4) : [];

    const result: CapacitySlice[] = head.map((srv, idx) => ({
      key: `srv:${srv.id}`,
      serverId: srv.id,
      label: srv.id,
      toolsCount: srv.toolsCount,
      tokens: srv.tokens,
      sharePct: (srv.tokens / total) * 100,
      color: colors[Math.min(idx, 4)],
    }));

    if (tail.length > 0) {
      const otherTokens = tail.reduce((acc, s) => acc + s.tokens, 0);
      const otherTools = tail.reduce((acc, s) => acc + s.toolsCount, 0);
      result.push({
        key: 'others',
        serverId: null,
        label: t3('capacityOthers', { count: tail.length }),
        toolsCount: otherTools,
        tokens: otherTokens,
        sharePct: (otherTokens / total) * 100,
        color: colors[4],
      });
    }

    return result;
  }, [effectiveBreakdown, palette, t3]);

  const arcPaths = useMemo(() => buildDonutPaths(slices), [slices]);
  const totalTokens = effectiveBreakdown.totalTokens;
  const totalTools = slices.reduce((sum, s) => sum + s.toolsCount, 0);
  const activeSlice = activeIndex !== null ? (slices[activeIndex] ?? null) : null;

  const clearActive = () => setActiveIndex(null);
  const openSlice = (slice: CapacitySlice) => {
    if (!slice.serverId) return;
    const matched = upstreams.find((u) => u.name === slice.serverId);
    onOpenUpstream(matched?.scope || 'global', slice.serverId);
  };

  return (
    <section
      data-overview-capacity-card=""
      className="zv-surface-card flex h-full min-w-0 flex-col px-4 py-3.5"
    >
      <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
        <h3 className="text-[0.8125rem] font-semibold text-foreground">{t3('capacityTitle')}</h3>
        <span
          title={formatTokensTooltip(totalTokens)}
          className="font-mono text-[0.71875rem] tabular-nums text-ink-3"
        >
          {t3('capacityMeta', { total: formatTokensK(totalTokens) })}
        </span>
      </div>

      {slices.length === 0 ? (
        <div
          data-overview-capacity-empty=""
          className="flex min-h-[156px] flex-1 items-center justify-center rounded-[7px] border border-dashed border-border bg-card-subtle/35 px-4 text-center text-[0.75rem] text-ink-3"
        >
          {t3('capacityEmpty')}
        </div>
      ) : (
        <div className="@container flex flex-1 items-center">
          <div className="flex w-full flex-col items-center gap-4 @[340px]:flex-row">
            <div
              data-capacity-donut=""
              className="relative size-[136px] shrink-0 select-none @[440px]:size-[144px]"
              onMouseLeave={clearActive}
            >
              <svg
                viewBox="0 0 160 160"
                className="size-full overflow-visible"
                role="img"
                aria-label={t3('capacityTitle')}
              >
                <circle
                  cx={CX}
                  cy={CX}
                  r={R}
                  fill="none"
                  stroke={palette.donutTrack}
                  strokeWidth={BASE_SW}
                />
                {slices.map((slice, idx) => {
                  const isActive = activeIndex === idx;
                  const dimmed = activeIndex !== null && !isActive;
                  const Tag = arcPaths[idx] === null ? 'circle' : 'path';
                  const onKeyDown = (ev: KeyboardEvent<SVGElement>) => {
                    if (ev.key === 'Enter' || ev.key === ' ') {
                      ev.preventDefault();
                      openSlice(slice);
                    }
                  };
                  return (
                    <Tag
                      key={slice.key}
                      cx={Tag === 'circle' ? CX : undefined}
                      cy={Tag === 'circle' ? CX : undefined}
                      r={Tag === 'circle' ? R : undefined}
                      d={arcPaths[idx] ?? undefined}
                      data-capacity-segment={slice.serverId ?? 'others'}
                      data-capacity-active={isActive ? 'true' : 'false'}
                      fill="none"
                      stroke={slice.color}
                      strokeWidth={isActive ? ACTIVE_SW : BASE_SW}
                      strokeLinecap="butt"
                      pointerEvents="stroke"
                      tabIndex={slice.serverId ? 0 : -1}
                      role={slice.serverId ? 'button' : undefined}
                      aria-label={`${slice.label}: ${formatTokensK(slice.tokens)} (${slice.sharePct.toFixed(1)}%)`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onMouseLeave={clearActive}
                      onFocus={() => setActiveIndex(idx)}
                      onBlur={clearActive}
                      onClick={() => openSlice(slice)}
                      onKeyDown={onKeyDown}
                      className={cn(
                        'outline-none transition-[opacity,stroke-width] duration-150 motion-reduce:transition-none',
                        slice.serverId ? 'cursor-pointer' : 'cursor-default',
                      )}
                      style={{ opacity: dimmed ? 0.28 : 1 }}
                    />
                  );
                })}
              </svg>

              <div
                data-capacity-center=""
                data-capacity-center-mode={activeSlice ? 'slice' : 'total'}
                className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-5 text-center"
              >
                {activeSlice ? (
                  <>
                    <span className="font-mono text-[0.9375rem] font-semibold leading-tight tabular-nums text-foreground">
                      {formatTokensK(activeSlice.tokens)}
                    </span>
                    <span
                      title={activeSlice.label}
                      className="mt-0.5 max-w-full truncate font-mono text-[0.65625rem] font-medium text-ink-2"
                    >
                      {activeSlice.label}
                    </span>
                    <span className="mt-0.5 inline-flex items-center gap-1 font-mono text-[0.65625rem] tabular-nums text-ink-3">
                      <span
                        className="size-[5px] shrink-0 rounded-full"
                        style={{ backgroundColor: activeSlice.color }}
                      />
                      {activeSlice.sharePct.toFixed(1)}%
                    </span>
                  </>
                ) : (
                  <>
                    <span className="font-mono text-[1rem] font-semibold leading-tight tabular-nums text-foreground">
                      {formatTokensK(totalTokens)}
                    </span>
                    <span className="mt-0.5 text-[0.6875rem] tabular-nums text-ink-3">
                      {t3('capacityToolsCount', { count: totalTools })}
                    </span>
                  </>
                )}
              </div>
            </div>

            <div className="w-full min-w-0 flex-1 divide-y divide-border/70">
              {slices.map((slice, idx) => {
                const isHighlighted = activeIndex === idx;
                return (
                  <button
                    key={slice.key}
                    type="button"
                    data-capacity-row={slice.serverId ?? 'others'}
                    data-capacity-active={isHighlighted ? 'true' : 'false'}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onMouseLeave={clearActive}
                    onFocus={() => setActiveIndex(idx)}
                    onBlur={clearActive}
                    onClick={() => openSlice(slice)}
                    className={cn(
                      'flex w-full items-center justify-between gap-2 rounded-[5px] px-1.5 py-1.5 text-left text-[0.75rem] transition-[background-color,opacity] duration-150 motion-reduce:transition-none',
                      isHighlighted ? 'bg-surface-hover' : 'hover:bg-surface-hover/80',
                      activeIndex !== null && !isHighlighted && 'opacity-55',
                      slice.serverId ? 'cursor-pointer' : 'cursor-default',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        className="size-[7px] shrink-0 rounded-[2px]"
                        style={{ backgroundColor: slice.color }}
                      />
                      <span
                        title={slice.label}
                        className="truncate font-mono font-medium text-foreground"
                      >
                        {slice.label}
                      </span>
                      <span className="hidden shrink-0 text-[0.6875rem] tabular-nums text-ink-3 @[410px]:inline">
                        {t3('capacityToolsCount', { count: slice.toolsCount })}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2 font-mono text-[0.71875rem] tabular-nums">
                      <span
                        title={formatTokensTooltip(slice.tokens)}
                        className="font-semibold text-foreground"
                      >
                        {formatTokensK(slice.tokens)}
                      </span>
                      <span className="w-10 text-right text-ink-3">
                        {slice.sharePct.toFixed(1)}%
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
