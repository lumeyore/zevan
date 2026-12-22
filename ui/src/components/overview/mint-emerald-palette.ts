import type { OverviewStatsBucket } from '@/lib/overview-stats-api';

export interface MintEmeraldPalette {
  barOk: string;
  barPeak: string;
  barError: string;
  barFloor: string;
  lineStroke: string;
  lineFill: string;
  lineFillTop: string;
  lineFillBottom: string;
  donutTrack: string;
  grid: string;
  axisBorder: string;
  tickText: string;
  tooltipBg: string;
  tooltipBorder: string;
  tooltipTitle: string;
  tooltipBody: string;
  leaderboardRanks: readonly [string, string, string, string, string];
  capacitySegments: readonly [string, string, string, string, string];
}

const SHARED = {
  barError: '#fb923c',
  tooltipBorder: '#343740',
  tooltipTitle: '#f2f3f5',
  tooltipBody: '#b8bdc7',
} as const;

export const LIGHT_MINT_EMERALD: MintEmeraldPalette = {
  ...SHARED,
  barOk: '#34d399',
  barPeak: '#10b981',
  barFloor: '#d5dbe3',
  lineStroke: '#10b981',
  lineFill: 'rgba(16, 185, 129, 0.14)',
  lineFillTop: 'rgba(16, 185, 129, 0.18)',
  lineFillBottom: 'rgba(16, 185, 129, 0.01)',
  donutTrack: 'rgba(15, 23, 42, 0.06)',
  grid: 'rgba(15, 23, 42, 0.07)',
  axisBorder: '#d5dbe3',
  tickText: '#717882',
  tooltipBg: '#1c1f24',
  leaderboardRanks: ['#10b981', '#34d399', '#34d399', '#34d399', '#34d399'],
  capacitySegments: ['#10b981', '#38bdf8', '#818cf8', '#fbbf24', '#cbd5e1'],
};

export const DARK_MINT_EMERALD: MintEmeraldPalette = {
  ...SHARED,
  barOk: '#1e9e76',
  barPeak: '#34d399',
  barFloor: '#343740',
  lineStroke: '#34d399',
  lineFill: 'rgba(52, 211, 153, 0.16)',
  lineFillTop: 'rgba(52, 211, 153, 0.22)',
  lineFillBottom: 'rgba(52, 211, 153, 0.01)',
  donutTrack: 'rgba(255, 255, 255, 0.08)',
  grid: 'rgba(255, 255, 255, 0.07)',
  axisBorder: '#343740',
  tickText: '#848a96',
  tooltipBg: '#18191d',
  leaderboardRanks: ['#34d399', '#1e9e76', '#1e9e76', '#1e9e76', '#1e9e76'],
  capacitySegments: ['#34d399', '#38bdf8', '#818cf8', '#fbbf24', '#4b5563'],
};

/** Resolve the theme-independent semantic chart palette for light or dark mode */
export function getMintEmeraldPalette(isDark: boolean): MintEmeraldPalette {
  return isDark ? DARK_MINT_EMERALD : LIGHT_MINT_EMERALD;
}

/** Return the minimum ok count treated as a peak highlight bucket */
export function resolvePeakOkThreshold(buckets: readonly OverviewStatsBucket[]): number {
  let maxOk = 0;
  for (const b of buckets) {
    if (b.ok > maxOk) maxOk = b.ok;
  }
  return maxOk <= 0 ? Number.POSITIVE_INFINITY : Math.max(1, Math.ceil(maxOk * 0.8));
}
