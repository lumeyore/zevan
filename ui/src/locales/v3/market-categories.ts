import { normalizeLocale } from '@/lib/locale-core';
import { getFallbackLocaleBundle } from '@/lib/locale-store';
import { getCachedLocaleBundle } from '@/locales/loader';
import type { Kind } from '@/pages/market/catalog';

export const MODELSCOPE_SKILLS_CATEGORIES = [
  'skill-management',
  'developer-tools',
  'marketing-seo',
  'frontend-development',
  'ai-media',
  'code-quality-testing',
  'mobile-development',
  'cloud-devops',
  'scientific-tool',
  'other',
] as const;

export const MODELSCOPE_MCP_CATEGORIES = [
  'developer-tools',
  'browser-automation',
  'search',
  'databases',
  'research-and-data',
  'knowledge-and-memory',
  'communication',
  'aigc',
  'finance',
  'entertainment-and-media',
] as const;

export const SKILLHUB_CATEGORIES = [
  'ai-agent',
  'office-efficiency',
  'it-ops-security',
  'content-creation',
  'design-media',
  'knowledge-management',
  'data-analysis',
  'business-ops',
  'education',
  'life-service',
  'professional',
] as const;

export const COCOLOOP_CATEGORIES = [
  'ai_enhancement',
  'development',
  'office',
  'efficiency',
  'design',
  'content_creation',
  'professional',
] as const;

/** Returns server-side filterable category slugs only for verified market sources. */
export function getServerCategoryOptions(kind: Kind, sourceId: string): readonly string[] | null {
  if (kind === 'mcp' && sourceId === 'ms') return MODELSCOPE_MCP_CATEGORIES;
  if (kind === 'skills' && sourceId === 'ms') return MODELSCOPE_SKILLS_CATEGORIES;
  if (kind === 'skills' && sourceId === 'tencent') return SKILLHUB_CATEGORIES;
  if (kind === 'skills' && sourceId === 'cocoloop') return COCOLOOP_CATEGORIES;
  return null;
}

const CJK_CATEGORY_ALIASES: Record<string, string> = {
  'AI 增强': 'aiEnhancement',
  专业技能: 'professionalSkills',
  安全工具: 'securityTools',
  效率: 'efficiency',
  开发: 'development',
  办公: 'office',
  设计: 'design',
  内容创作: 'contentCreation',
};

function resolveCategorySuffix(trimmed: string): string {
  const alias = CJK_CATEGORY_ALIASES[trimmed];
  if (alias) return alias;
  return trimmed.toLowerCase().replace(/[-_]([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

/** Formats an upstream category slug or label into the active UI language, falling back verbatim. */
export function formatMarketCategoryLabel(category: string, locale: string): string {
  const trimmed = category.trim();
  if (!trimmed) return '';
  const key = `skills.market.cat.${resolveCategorySuffix(trimmed)}`;
  const activeMsgs = getCachedLocaleBundle(normalizeLocale(locale))?.messages as
    | Record<string, string>
    | undefined;
  if (activeMsgs && Object.hasOwn(activeMsgs, key) && activeMsgs[key]) return activeMsgs[key];
  const fallbackMsgs = getFallbackLocaleBundle().messages as Record<string, string>;
  return Object.hasOwn(fallbackMsgs, key) && fallbackMsgs[key] ? fallbackMsgs[key] : trimmed;
}

function fmt1(num: number): string {
  const r = Math.round(num * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/** Formats a positive popularity count concisely for Chinese and Latin locales. */
export function formatCompactCount(value: number, locale: string): string {
  if (!Number.isFinite(value) || value < 1) return '';
  const n = Math.floor(value);
  const resolved = normalizeLocale(locale);
  if (resolved === 'zh-CN' || resolved === 'zh-TW') {
    const wanUnit = resolved === 'zh-TW' ? '萬' : '万';
    if (n >= 10_000) return `${fmt1(n / 10_000)} ${wanUnit}`;
    if (n >= 1_000) {
      const k = Math.round((n / 1_000) * 10) / 10;
      if (k >= 10) return `1 ${wanUnit}`;
      return `${Number.isInteger(k) ? String(k) : k.toFixed(1)} 千`;
    }
    return String(n);
  }
  if (n >= 1_000_000) return `${fmt1(n / 1_000_000)}M`;
  if (n >= 1_000) {
    const k = Math.round((n / 1_000) * 10) / 10;
    if (k >= 1_000) return '1M';
    return `${Number.isInteger(k) ? String(k) : k.toFixed(1)}k`;
  }
  return String(n);
}
