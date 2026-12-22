import type { CSSProperties, RefObject } from 'react';
import { ZevanGlyph } from '@/components/zevan-glyph';
import { cn } from '@/lib/utils';

type SparkVars = CSSProperties & {
  '--spark-dx': string;
  '--spark-dy': string;
  '--spark-opacity': string;
};

// [segment(1..4), slot(a..c), isDiamond(0|1), isSecondary(0|1), ox, oy, dx, dy, r, opacity]
export const TOPOLOGY_TIP_SPARKS = [
  [1, 'a', 1, 0, 35.5, 5.4, 1.0, -8.6, 1.8, 0.78],
  [1, 'b', 0, 0, 32.6, 6.6, -5.8, -6.8, 1.2, 0.62],
  [1, 'c', 0, 1, 38.0, 7.6, 6.4, -5.2, 0.95, 0.56],
  [2, 'a', 1, 0, 6.4, 35.4, -8.2, 1.2, 1.7, 0.76],
  [2, 'b', 0, 1, 7.4, 32.2, -6.2, -5.8, 1.15, 0.58],
  [2, 'c', 0, 0, 8.0, 38.2, -5.6, 5.8, 0.95, 0.5],
  [3, 'a', 1, 0, 57.6, 28.6, 8.2, -1.2, 1.7, 0.76],
  [3, 'b', 0, 0, 56.6, 31.8, 6.2, 5.8, 1.15, 0.62],
  [3, 'c', 0, 1, 56.0, 25.8, 5.6, -5.8, 0.95, 0.56],
  [4, 'a', 1, 0, 28.5, 58.6, -1.0, 8.6, 1.8, 0.78],
  [4, 'b', 0, 0, 31.4, 57.4, 5.8, 6.8, 1.2, 0.62],
  [4, 'c', 0, 0, 26.0, 56.4, -6.4, 5.2, 0.95, 0.48],
] as const;

export const TOPOLOGY_AMBIENT_SPARKS = [
  [49.5, 15.5, 1.15, false],
  [14.5, 48.5, 1.0, true],
] as const;

export interface TopologyHubNodeProps {
  isDark: boolean;
  anchorRef?: RefObject<HTMLDivElement | null>;
  tagRef: RefObject<HTMLDivElement | null>;
  circleRef: RefObject<HTMLDivElement | null>;
}

/** Shared 52px center Zevan hub disc used by Live Routing and Project Route canvases */
export function TopologyHubNode({ isDark, anchorRef, tagRef, circleRef }: TopologyHubNodeProps) {
  const primaryFill = isDark ? '#2DE0CA' : '#19C5B1';
  const secondaryFill = isDark ? '#E2E8F0' : '#354057';

  return (
    <div
      ref={anchorRef}
      className="pointer-events-none absolute top-1/2 left-1/2 z-[5] -translate-x-1/2 -translate-y-1/2"
    >
      <div
        ref={tagRef}
        className="zv-topology-hub-tag"
        style={{ opacity: 0, transform: 'translate(-50%, 4px) scale(0.96)' }}
      />
      <div
        ref={circleRef}
        data-topology-hub-circle="true"
        className="zv-topology-hub-disc relative grid size-[52px] place-items-center overflow-hidden rounded-full border"
      >
        <ZevanGlyph
          variant={isDark ? 'dark' : 'light'}
          framed={false}
          relayCharge
          size={38}
          className="size-[38px]"
        />
        <svg
          width={38}
          height={38}
          viewBox="0 0 64 64"
          fill="none"
          aria-hidden="true"
          data-zevan-tip-sparks="true"
          className="pointer-events-none absolute top-1/2 left-1/2 size-[38px] -translate-x-1/2 -translate-y-1/2 overflow-visible"
        >
          {TOPOLOGY_AMBIENT_SPARKS.map(([cx, cy, r, alt]) => (
            <g key={`${cx}-${cy}`} transform={`translate(${cx} ${cy})`}>
              <circle
                r={r}
                fill={primaryFill}
                data-zevan-spark-ambient="true"
                className={cn('zv-bolt-spark-ambient', alt && 'zv-bolt-spark-ambient-alt')}
              />
            </g>
          ))}
          {TOPOLOGY_TIP_SPARKS.map(([seg, slot, isDiamond, isSecondary, ox, oy, dx, dy, r, o]) => {
            const fill = isSecondary ? secondaryFill : primaryFill;
            const style: SparkVars = {
              '--spark-dx': `${dx}px`,
              '--spark-dy': `${dy}px`,
              '--spark-opacity': String(o),
            };
            return (
              <g key={`${seg}-${slot}`} transform={`translate(${ox} ${oy})`}>
                <g
                  data-zevan-spark={`p${seg}-${slot}`}
                  data-spark-tone={isSecondary ? 'secondary' : 'primary'}
                  data-spark-shape={isDiamond ? 'diamond' : 'dot'}
                  style={style}
                  className={`zv-bolt-spark zv-bolt-spark-${slot} zv-bolt-spark-p${seg}`}
                >
                  {isDiamond ? (
                    <path d={`M 0 ${-r} L ${r} 0 L 0 ${r} L ${-r} 0 Z`} fill={fill} />
                  ) : (
                    <circle r={r} fill={fill} />
                  )}
                </g>
              </g>
            );
          })}
        </svg>
      </div>
      <div className="absolute top-full left-1/2 mt-1.5 flex -translate-x-1/2 flex-col items-center whitespace-nowrap">
        <div className="text-[0.78125rem] leading-[1.15] font-bold tracking-[-0.02em]">Zevan</div>
        <div
          className={cn(
            'mt-[2px] font-mono text-[0.625rem]',
            isDark ? 'text-[#757e91]' : 'text-[#7d8494]',
          )}
        >
          /gateway
        </div>
      </div>
    </div>
  );
}
