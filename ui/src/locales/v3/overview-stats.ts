import { useCallback, useMemo } from 'react';
import { interpolateTemplate, normalizeLocale, type ResolvedLanguage } from '@/lib/locale-core';
import { enOverviewV3 } from '@/locales/en/overview-v3';
import { getCachedLocaleBundle } from '@/locales/loader';
import { zhCnOverviewV3 } from '@/locales/zh-CN/overview-v3';
import { zhTwOverviewV3 } from '@/locales/zh-TW/overview-v3';

export type OverviewV3Locale = ResolvedLanguage;

export interface OverviewV3Messages {
  tabStats: string;
  tabRoute: string;
  copyGatewayUrl: string;
  gatewayUrlCopied: string;
  stripMcpTitle: string;
  stripMcpHealthy: string;
  stripMcpOffline: string;
  stripMcpBreakdown: string;
  stripSkillsTitle: string;
  stripSkillsUpdates: string;
  stripSkillsUnimported: string;
  stripSkillsShared: string;
  stripSkillsAllSynced: string;
  stripSkillsEmpty: string;
  stripContextTitle: string;
  stripContextModeFull: string;
  stripContextModeOnDemand: string;
  stripContextSub: string;
  stripCallsTitle24h: string;
  stripCallsTitle7d: string;
  stripCallsTitle30d: string;
  stripCallsOkErr: string;
  readoutOk: string;
  readoutError: string;
  stripCallsNoData: string;
  chartTitle: string;
  range24h: string;
  range7d: string;
  range30d: string;
  styleHistogram: string;
  styleSharpLine: string;
  legendNormal: string;
  legendPeak: string;
  legendError: string;
  successRateLabel: string;
  chartEmptyTitle: string;
  chartEmptyHint: string;
  chartLoadFailed: string;
  retryBtn: string;
  chartLoading: string;
  chartCanvasFallback: string;
  leaderboardTitle: string;
  dimServer: string;
  dimTool: string;
  dimClient: string;
  colNameServer: string;
  colNameTool: string;
  colNameClient: string;
  colDist: string;
  colCalls: string;
  colShare: string;
  colErrors: string;
  leaderboardEmpty: string;
  capacityTitle: string;
  capacityMeta: string;
  capacityOthers: string;
  capacityToolsCount: string;
  capacityEmpty: string;
  promptsTitle: string;
  promptUnimportedTitle: string;
  promptUnimportedDesc: string;
  promptUpdatableTitle: string;
  promptUpdatableDesc: string;
  promptIdleTitle: string;
  promptIdleDesc: string;
  promptActionOpenSkills: string;
  promptActionInspect: string;
}

export type OverviewV3Key = keyof OverviewV3Messages;

const SYNC_FALLBACKS: Partial<Record<ResolvedLanguage, OverviewV3Messages>> = {
  'zh-CN': zhCnOverviewV3,
  'zh-TW': zhTwOverviewV3,
  en: enOverviewV3,
};

/** Resolve an active locale string to a supported locale tag for v3 overview copy */
export function resolveOverviewV3Locale(locale?: string | null): OverviewV3Locale {
  return normalizeLocale(locale ?? 'en');
}

export type OverviewV3TextFn = (
  key: OverviewV3Key,
  params?: Record<string, string | number>,
) => string;

function resolveOverviewDict(resolved: ResolvedLanguage): OverviewV3Messages {
  return getCachedLocaleBundle(resolved)?.overviewV3 ?? SYNC_FALLBACKS[resolved] ?? enOverviewV3;
}

/** Return a pure formatter bound to the resolved v3 overview dictionary */
export function getOverviewV3Text(locale?: string | null): {
  locale: OverviewV3Locale;
  dict: OverviewV3Messages;
  t3: OverviewV3TextFn;
} {
  const resolved = resolveOverviewV3Locale(locale);
  const dict = resolveOverviewDict(resolved);
  const t3: OverviewV3TextFn = (key, params) => {
    const template = dict[key] ?? enOverviewV3[key];
    return params ? interpolateTemplate(template, params, resolved) : template;
  };
  return { locale: resolved, dict, t3 };
}

/** React hook providing memoized v3 overview strings with fallback to English */
export function useOverviewV3Text(locale?: string | null): {
  locale: OverviewV3Locale;
  dict: OverviewV3Messages;
  t3: OverviewV3TextFn;
} {
  const resolved = resolveOverviewV3Locale(locale);
  const dict = useMemo(() => resolveOverviewDict(resolved), [resolved]);
  const t3 = useCallback<OverviewV3TextFn>(
    (key, params) => {
      const template = dict[key] ?? enOverviewV3[key];
      return params ? interpolateTemplate(template, params, resolved) : template;
    },
    [dict, resolved],
  );
  return useMemo(() => ({ locale: resolved, dict, t3 }), [resolved, dict, t3]);
}
