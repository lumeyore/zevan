import { cn } from '@/lib/utils';

export type NavTab =
  | 'overview'
  | 'upstreams'
  | 'skills'
  | 'projects'
  | 'tokens'
  | 'import'
  | 'calls'
  | 'settings';

export type ZevanGlyphVariant = 'monochrome' | 'light' | 'dark' | 'adaptive';

// H1 45-degree refracted lightning vector paths in 64x64 viewBox coordinates
export const ZEVAN_GLYPH_PATHS = {
  top: 'M 34.4 7.4 L 18.2 23.6 C 17.6 24.2 18.0 25.0 18.8 25.0 H 24.4 C 28.0 25.0 30.0 22.8 30.6 19.4 C 31.2 22.8 33.2 25.0 36.8 25.0 H 38.6 C 37.2 23.8 36.5 22.2 36.5 20.0 V 8.6 C 36.5 6.4 35.4 6.4 34.4 7.4 Z',
  midLeft:
    'M 16.8 25.0 L 7.6 34.2 C 6.6 35.2 7.2 36.8 8.6 36.8 H 25.0 L 34.6 27.2 H 19.8 C 18.2 27.2 17.2 26.2 16.8 25.0 Z',
} as const;

export interface ZevanGlyphProps {
  // Extra icon class name
  className?: string;
  // Icon width and height in pixels
  size?: number | string;
  // Fill mode: monochrome silhouette, light plate, dark plate, or adaptive light/dark plate
  variant?: ZevanGlyphVariant;
  // Whether to render the rounded square plate; defaults to true except for monochrome
  framed?: boolean;
  // Enable ambient 4-piece sequential relay charge animation for live routing center hubs
  relayCharge?: boolean;
}

function resolveNumericSize(size: number | string | undefined): number | null {
  if (typeof size === 'number' && Number.isFinite(size)) return size;
  if (typeof size === 'string') {
    const parsed = Number.parseFloat(size);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** Render H1 45-degree refracted lightning brand glyph */
export function ZevanGlyph({
  className,
  size,
  variant = 'monochrome',
  framed,
  relayCharge = false,
}: ZevanGlyphProps) {
  const showPlate = framed ?? variant !== 'monochrome';
  const numericSize = resolveNumericSize(size);
  const isCompact = numericSize !== null && numericSize <= 28;
  const isSmallStroke = numericSize !== null && numericSize <= 24;
  const rx = isCompact ? 16 : 14.5;
  const strokeWidth = isSmallStroke ? 2.2 : 1.3;
  const symbolScale = showPlate ? 0.8 : 0.94;

  const isMonochrome = variant === 'monochrome';
  const isDark = variant === 'dark';
  const isAdaptive = variant === 'adaptive';

  const wingFill = isMonochrome ? 'currentColor' : '#19C5B1';
  const midFill = isMonochrome ? 'currentColor' : isDark ? '#FFFFFF' : '#354057';
  const midClass = isAdaptive ? 'fill-[#354057] dark:fill-[#FFFFFF]' : undefined;

  const plateFill = isDark ? '#354057' : '#FFFFFF';
  const plateClass = isAdaptive ? 'fill-[#FFFFFF] dark:fill-[#354057]' : undefined;
  const borderStroke = isDark ? 'rgba(255,255,255,0.16)' : '#cfd8e3';
  const borderClass = isAdaptive ? 'stroke-[#cfd8e3] dark:stroke-white/[0.16]' : undefined;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={cn(size === undefined && 'size-3.5', className)}
    >
      {showPlate ? (
        <>
          <rect
            x="0"
            y="0"
            width="64"
            height="64"
            rx={rx}
            fill={isAdaptive ? undefined : plateFill}
            className={plateClass}
          />
          <rect
            x={strokeWidth / 2}
            y={strokeWidth / 2}
            width={64 - strokeWidth}
            height={64 - strokeWidth}
            rx={Math.max(rx - strokeWidth / 2, 0)}
            fill="none"
            stroke={isAdaptive ? undefined : borderStroke}
            strokeWidth={strokeWidth}
            className={borderClass}
          />
        </>
      ) : null}
      <g transform={`translate(32 32) scale(${symbolScale}) translate(-32 -32)`}>
        <path d={ZEVAN_GLYPH_PATHS.top} fill={wingFill} />
        <path
          d={ZEVAN_GLYPH_PATHS.midLeft}
          fill={isAdaptive ? undefined : midFill}
          className={midClass}
        />
        <g transform="rotate(180 32 32)">
          <path
            d={ZEVAN_GLYPH_PATHS.midLeft}
            fill={isAdaptive ? undefined : midFill}
            className={midClass}
          />
          <path d={ZEVAN_GLYPH_PATHS.top} fill={wingFill} />
        </g>
        {relayCharge && !isMonochrome ? (
          <g data-zevan-relay-charge="true">
            <path d={ZEVAN_GLYPH_PATHS.top} fill="#90FFF2" className="zv-bolt-relay-p1" />
            <path d={ZEVAN_GLYPH_PATHS.midLeft} fill="#19C5B1" className="zv-bolt-relay-p2" />
            <g transform="rotate(180 32 32)">
              <path d={ZEVAN_GLYPH_PATHS.midLeft} fill="#19C5B1" className="zv-bolt-relay-p3" />
              <path d={ZEVAN_GLYPH_PATHS.top} fill="#90FFF2" className="zv-bolt-relay-p4" />
            </g>
          </g>
        ) : null}
      </g>
    </svg>
  );
}
