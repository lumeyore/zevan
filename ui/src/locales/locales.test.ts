import { describe, expect, it } from 'vitest';
import {
  interpolateTemplate,
  type ResolvedLanguage,
  selectPluralTemplate,
} from '@/lib/locale-core';
import deBundle from '@/locales/de';
import { enBundle } from '@/locales/en';
import esBundle from '@/locales/es';
import frBundle from '@/locales/fr';
import jaBundle from '@/locales/ja';
import koBundle from '@/locales/ko';
import type { LocaleBundle, MessageKey, MotionLocaleMessages } from '@/locales/types';
import zhCnBundle from '@/locales/zh-CN';
import zhTwBundle from '@/locales/zh-TW';

const ALL_BUNDLES: Record<ResolvedLanguage, LocaleBundle> = {
  en: enBundle,
  'zh-CN': zhCnBundle,
  'zh-TW': zhTwBundle,
  ja: jaBundle,
  ko: koBundle,
  de: deBundle,
  fr: frBundle,
  es: esBundle,
};

const ALL_LOCALES = Object.keys(ALL_BUNDLES) as ResolvedLanguage[];
const NON_CHINESE_LOCALES: readonly ResolvedLanguage[] = ['en', 'ja', 'ko', 'de', 'fr', 'es'];

const CJK_IDEOGRAPH_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

// Minimal explicit allowlist for short Sino-Japanese UI terms that are genuinely identical in ja and zh-CN.
const IDENTICAL_JA_ZH_ALLOWLIST = new Set<string>([
  '保存',
  '保存中',
  '保存中…',
  '最小化',
  '最大化',
  '停止中…',
]);

function extractPlaceholders(template: string): string[] {
  const names = new Set<string>();
  for (const match of template.matchAll(PLACEHOLDER_RE)) {
    if (match[1]) names.add(match[1]);
  }
  return Array.from(names).sort();
}

function flattenMotion(motion: MotionLocaleMessages): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [ns, entries] of Object.entries(motion)) {
    for (const [key, val] of Object.entries(entries as Record<string, string>)) {
      out[`motion.${ns}.${key}`] = val;
    }
  }
  return out;
}

describe('8-locale dictionary completeness and quality gates', () => {
  const enKeys = Object.keys(enBundle.messages).sort() as MessageKey[];
  const enMotionEntries = flattenMotion(enBundle.motion);
  const enMotionKeys = Object.keys(enMotionEntries).sort();

  it('maintains 100% key parity with en for messages and motion across all 8 locales', () => {
    expect(enKeys.length).toBeGreaterThan(1000);
    for (const locale of ALL_LOCALES) {
      const bundle = ALL_BUNDLES[locale];
      expect(Object.keys(bundle.messages).sort()).toEqual(enKeys);
      expect(Object.keys(flattenMotion(bundle.motion)).sort()).toEqual(enMotionKeys);
    }
  });

  it('contains zero empty or whitespace-only values in any locale', () => {
    const emptyHits: string[] = [];
    for (const locale of ALL_LOCALES) {
      const bundle = ALL_BUNDLES[locale];
      for (const [key, value] of Object.entries(bundle.messages)) {
        if (typeof value !== 'string' || value.trim().length === 0) {
          emptyHits.push(`${locale}:${key}`);
        }
      }
      for (const [key, value] of Object.entries(flattenMotion(bundle.motion))) {
        if (typeof value !== 'string' || value.trim().length === 0) {
          emptyHits.push(`${locale}:${key}`);
        }
      }
    }
    expect(emptyHits).toEqual([]);
  });

  it('preserves identical {var} placeholder sets across all 8 locales', () => {
    const mismatches: string[] = [];
    for (const key of enKeys) {
      const expected = extractPlaceholders(enBundle.messages[key]);
      for (const locale of ALL_LOCALES) {
        if (locale === 'en') continue;
        const actual = extractPlaceholders(ALL_BUNDLES[locale].messages[key]);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          mismatches.push(
            `${locale}:${key} expected=[${expected.join(',')}] actual=[${actual.join(',')}]`,
          );
        }
      }
    }
    for (const key of enMotionKeys) {
      const expected = extractPlaceholders(enMotionEntries[key] ?? '');
      for (const locale of ALL_LOCALES) {
        if (locale === 'en') continue;
        const actual = extractPlaceholders(flattenMotion(ALL_BUNDLES[locale].motion)[key] ?? '');
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          mismatches.push(
            `${locale}:${key} expected=[${expected.join(',')}] actual=[${actual.join(',')}]`,
          );
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('prevents non-Chinese locales from duplicating zh-CN CJK strings', () => {
    const duplicates: string[] = [];
    const zhMotion = flattenMotion(zhCnBundle.motion);
    for (const locale of NON_CHINESE_LOCALES) {
      const bundle = ALL_BUNDLES[locale];
      for (const key of enKeys) {
        const val = bundle.messages[key];
        const zhVal = zhCnBundle.messages[key];
        if (!CJK_IDEOGRAPH_RE.test(val)) continue;
        if (locale !== 'ja') {
          duplicates.push(`${locale}:${key} contains CJK => ${val}`);
          continue;
        }
        if (val === zhVal && !IDENTICAL_JA_ZH_ALLOWLIST.has(val)) {
          duplicates.push(`${locale}:${key} duplicates zh-CN => ${val}`);
        }
      }
      const motionEntries = flattenMotion(bundle.motion);
      for (const key of enMotionKeys) {
        const val = motionEntries[key] ?? '';
        const zhVal = zhMotion[key] ?? '';
        if (!CJK_IDEOGRAPH_RE.test(val)) continue;
        if (locale !== 'ja') {
          duplicates.push(`${locale}:${key} contains CJK => ${val}`);
          continue;
        }
        if (val === zhVal && !IDENTICAL_JA_ZH_ALLOWLIST.has(val)) {
          duplicates.push(`${locale}:${key} duplicates zh-CN => ${val}`);
        }
      }
    }
    expect(duplicates).toEqual([]);
  });

  it('enforces the 12 core domain glossary terms across all 8 locales', () => {
    const glossary: Array<[MessageKey, Record<ResolvedLanguage, string>]> = [
      [
        'status.running',
        {
          'zh-CN': '运行中',
          en: 'Running',
          'zh-TW': '執行中',
          ja: '実行中',
          ko: '실행 중',
          de: 'Aktiv',
          fr: 'Actif',
          es: 'Activo',
        },
      ],
      [
        'status.sleeping',
        {
          'zh-CN': '已休眠',
          en: 'Sleeping',
          'zh-TW': '已休眠',
          ja: 'スリープ中',
          ko: '절전 중',
          de: 'Ruhend',
          fr: 'En veille',
          es: 'En reposo',
        },
      ],
      [
        'status.ready',
        {
          'zh-CN': '已就绪',
          en: 'Ready',
          'zh-TW': '已就緒',
          ja: '準備完了',
          ko: '준비됨',
          de: 'Bereit',
          fr: 'Prêt',
          es: 'Listo',
        },
      ],
      [
        'status.unprobed',
        {
          'zh-CN': '待连接',
          en: 'Unconnected',
          'zh-TW': '待連線',
          ja: '未接続',
          ko: '미연결',
          de: 'Nicht verbunden',
          fr: 'Non connecté',
          es: 'Sin conectar',
        },
      ],
      [
        'status.offline',
        {
          'zh-CN': '离线',
          en: 'Offline',
          'zh-TW': '離線',
          ja: 'オフライン',
          ko: '오프라인',
          de: 'Offline',
          fr: 'Hors ligne',
          es: 'Sin conexión',
        },
      ],
      [
        'status.disabled',
        {
          'zh-CN': '已停用',
          en: 'Disabled',
          'zh-TW': '已停用',
          ja: '無効',
          ko: '비활성',
          de: 'Deaktiviert',
          fr: 'Désactivé',
          es: 'Desactivado',
        },
      ],
      [
        'terms.customize',
        {
          'zh-CN': '自定义',
          en: 'Customize',
          'zh-TW': '自訂',
          ja: 'カスタマイズ',
          ko: '사용자 지정',
          de: 'Anpassen',
          fr: 'Personnaliser',
          es: 'Personalizar',
        },
      ],
      [
        'terms.managed',
        {
          'zh-CN': '托管运行',
          en: 'Managed',
          'zh-TW': '託管執行',
          ja: 'マネージド',
          ko: '관리형 실행',
          de: 'Verwaltet',
          fr: 'Géré',
          es: 'Gestionado',
        },
      ],
      [
        'terms.prefixCacheProtection',
        {
          'zh-CN': '前缀缓存保护',
          en: 'Prefix Cache Protection',
          'zh-TW': '前綴快取保護',
          ja: 'プレフィックスキャッシュ保護',
          ko: '프리픽스 캐시 보호',
          de: 'Präfix-Cache-Schutz',
          fr: 'Protection du cache de préfixe',
          es: 'Protección de caché de prefijo',
        },
      ],
      [
        'terms.allClients',
        {
          'zh-CN': '全部可见',
          en: 'All Clients',
          'zh-TW': '全部可見',
          ja: 'すべて許可',
          ko: '전체 허용',
          de: 'Alle Clients',
          fr: 'Tous',
          es: 'Todos',
        },
      ],
      [
        'terms.selectedClients',
        {
          'zh-CN': '指定可见',
          en: 'Selected Clients',
          'zh-TW': '指定可見',
          ja: '指定のみ',
          ko: '지정 허용',
          de: 'Ausgewählte',
          fr: 'Sélectionnés',
          es: 'Seleccionados',
        },
      ],
      [
        'terms.memory',
        {
          'zh-CN': '资源占用',
          en: 'Memory',
          'zh-TW': '資源佔用',
          ja: 'メモリ使用量',
          ko: '메모리 사용량',
          de: 'Speicher',
          fr: 'Mémoire',
          es: 'Memoria',
        },
      ],
      [
        'common.global',
        {
          'zh-CN': '全局',
          en: 'Global',
          'zh-TW': '全域',
          ja: 'グローバル',
          ko: '전역',
          de: 'Global',
          fr: 'Global',
          es: 'Global',
        },
      ],
    ];

    for (const [key, expectedByLocale] of glossary) {
      for (const locale of ALL_LOCALES) {
        expect(ALL_BUNDLES[locale].messages[key], `${locale}:${key}`).toBe(
          expectedByLocale[locale],
        );
      }
    }
  });

  it('forbids deprecated or cloud-ops terms in Chinese dictionaries', () => {
    // Use Unicode escapes so source-level terminology guards do not flag this test file itself.
    const bannedPatterns = [
      /\u5f85\u673a/,
      /\u5f85\u6a5f/,
      /\u8986\u5199/,
      /\u8986\u5beb/,
      /\u7ebf\u4e0a/,
      /\u7dda\u4e0a/,
      /\u672a\u63a2\u6d4b/,
      /\u9879\u76ee\u89c6\u56fe/,
    ];
    const hits: string[] = [];
    for (const locale of ['zh-CN', 'zh-TW'] as const) {
      const bundle = ALL_BUNDLES[locale];
      for (const [key, value] of Object.entries(bundle.messages)) {
        for (const pattern of bannedPatterns) {
          if (pattern.test(value)) {
            hits.push(`${locale}:${key} matches ${pattern} => ${value}`);
          }
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it('renders 0, 1, and 2 counts accurately across all French *One/*Other plural pairs', () => {
    const nonPluralOneKeys = new Set<MessageKey>([
      'import.apply.selectAtLeastOne',
      'upstreams.projectScope.selectAtLeastOne',
    ]);
    const pluralPairs = enKeys
      .filter((key) => key.endsWith('One') && !nonPluralOneKeys.has(key))
      .map((oneKey) => {
        const base = oneKey.slice(0, -3);
        const otherKey = (
          `${base}Other` in enBundle.messages ? `${base}Other` : base
        ) as MessageKey;
        return { oneKey, otherKey };
      });

    expect(pluralPairs.length).toBeGreaterThanOrEqual(65);

    const failures: string[] = [];
    for (const { oneKey, otherKey } of pluralPairs) {
      const frOne = frBundle.messages[oneKey];
      const frOther = frBundle.messages[otherKey];
      const countVar = oneKey.startsWith('format.recheck.') ? 'checked' : 'count';

      for (const n of [0, 1, 2]) {
        const params: Record<string, string | number> = {
          [countVar]: n,
          count: n,
          recovered: n,
          tokens: '~1.0k',
          transport: 'HTTP',
          label: 'env',
          project: 'demo',
          projects: 'alpha, beta',
          status: 'Actif',
          name: 'srv',
        };
        const template = selectPluralTemplate(n, { one: frOne, other: frOther }, 'fr');
        const rendered = interpolateTemplate(template, params, 'fr');
        if (!rendered.includes(String(n))) {
          failures.push(`fr:${oneKey} n=${n} missing digit "${n}" => ${rendered}`);
        }
        if (n === 0 && /(?:^|\D)1(?:\D|$)/.test(rendered.replace('~1.0k', ''))) {
          failures.push(`fr:${oneKey} n=0 rendered spurious literal 1 => ${rendered}`);
        }
      }

      // Spot-check English parity for 0 -> plural, 1 -> singular, 2 -> plural.
      const enOne = enBundle.messages[oneKey];
      const enOther = enBundle.messages[otherKey];
      const enZero = interpolateTemplate(
        selectPluralTemplate(0, { one: enOne, other: enOther }, 'en'),
        { [countVar]: 0, count: 0, recovered: 0 },
        'en',
      );
      if (/(?:^|\D)1(?:\D|$)/.test(enZero)) {
        failures.push(`en:${oneKey} n=0 rendered spurious literal 1 => ${enZero}`);
      }
    }

    expect(failures).toEqual([]);
  });

  it('lists all 10 native-search clients and ?tools=on-demand in onDemandToolDiscoveryTooltip across all 8 locales', () => {
    const nativeSearchClients = [
      'Claude Code',
      'Codex',
      'Antigravity',
      'Cursor',
      'Qoder',
      'pi',
      'OpenCode',
      'Kiro CLI',
      'Kimi',
      'ZCode',
    ];
    for (const locale of ALL_LOCALES) {
      const tooltip = ALL_BUNDLES[locale].messages['settings.basic.onDemandToolDiscoveryTooltip'];
      for (const client of nativeSearchClients) {
        expect(tooltip, `${locale} missing ${client}`).toContain(client);
      }
      expect(tooltip, `${locale} missing ?tools=on-demand`).toContain('?tools=on-demand');
      expect(tooltip, `${locale} retains stale Cline mention`).not.toContain('Cline');
      const pinSubtitle = ALL_BUNDLES[locale].messages['pinTools.dialog.subtitle'];
      expect(pinSubtitle, `${locale} missing {maxPins}`).toContain('{maxPins}');
      expect(pinSubtitle, `${locale} retains stale visible-to-AI wording`).not.toMatch(
        /对 AI 可见|對 AI 可見|visible to AI|AI から直接|AI에 바로|für die KI|pour l’IA|para la IA/i,
      );
    }
  });

  it('prevents trailing tildes on token tooltip prefixes that would duplicate formatTokensK(~)', () => {
    const prefixKeys: readonly MessageKey[] = [
      'format.tokensDefaultPrefix',
      'upstreams.override.origTokensPrefix',
      'upstreams.override.currTokensPrefix',
      'upstreams.page.contextTooltipPrefix',
    ];
    const violations: string[] = [];
    for (const locale of ALL_LOCALES) {
      for (const key of prefixKeys) {
        const val = ALL_BUNDLES[locale].messages[key].trim();
        if (val.endsWith('~')) {
          violations.push(`${locale}:${key} ends with "~" => ${val}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('aligns client global rule snippet, tooltip, and subtitle across all 8 locales without stale mount restrictions', () => {
    const staleRestrictions = [
      /专属工具或上下文|纯常规代码|仅当任务涉及专属服务/,
      /專屬工具或上下文|純常規程式碼|僅當任務涉及專屬服務/,
      /dedicated tools or context|skip mounting for ordinary|ordinary code reading/i,
      /専用ツールやコンテキスト|通常のコード読み書き/,
      /전용 도구나 컨텍스트|일반 코드 읽기/,
      /projektspezifische Tools oder Kontext|gewöhnliches Lesen/i,
      /outils ou son contexte dédiés|lecture\/édition de code/i,
      /herramientas o contexto dedicados|lectura\/edición normal/i,
    ];

    for (const locale of ALL_LOCALES) {
      const msgs = ALL_BUNDLES[locale].messages;
      const snippet = msgs['tokens.lazyRule.snippet'];
      const lines = snippet.split('\n');
      expect(lines.length, `${locale} snippet line count`).toBe(3);
      expect(lines[0], `${locale} snippet heading`).toMatch(/^##\s+\S/);
      expect(lines[1], `${locale} rule 1 bullet`).toMatch(/^-\s+/);
      expect(lines[2], `${locale} rule 2 bullet`).toMatch(/^-\s+/);
      expect(lines[1], `${locale} rule 1 missing zevan__use_project`).toContain(
        '`zevan__use_project`',
      );
      expect(lines[1], `${locale} rule 1 missing project arg`).toContain('`project`');
      expect(lines[2], `${locale} rule 2 missing zevan__use_project`).toContain(
        '`zevan__use_project`',
      );
      expect(lines[2], `${locale} rule 2 missing zevan__call_tool`).toContain('`zevan__call_tool`');

      for (const text of [snippet, msgs['tokens.lazyRule.tip'], msgs['tokens.lazyRule.desc']]) {
        for (const pattern of staleRestrictions) {
          expect(text, `${locale} retains stale restriction ${pattern}`).not.toMatch(pattern);
        }
      }
    }

    expect(zhCnBundle.messages['tokens.lazyRule.snippet']).toContain('会话开始时');
    expect(zhCnBundle.messages['tokens.lazyRule.snippet']).toContain('无需等待用户提醒或先询问');
    expect(zhCnBundle.messages['tokens.lazyRule.snippet']).toContain('不要挂载');
    expect(zhCnBundle.messages['tokens.lazyRule.snippet']).toContain(
      '搜索或读取 `zevan__use_project`',
    );
    expect(enBundle.messages['tokens.lazyRule.snippet']).toContain('session start');
    expect(enBundle.messages['tokens.lazyRule.snippet']).toContain(
      'without waiting for a reminder or asking the user first',
    );
    expect(enBundle.messages['tokens.lazyRule.snippet']).toContain('do not mount');
    expect(enBundle.messages['tokens.lazyRule.snippet']).toContain(
      'search or read `zevan__use_project`',
    );
  });
});
