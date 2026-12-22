import fs from 'node:fs';
import path from 'node:path';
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
import { registerLocaleBundle, resetLocaleLoaderForTests } from '@/locales/loader';
import type { LocaleBundle, MessageKey, MotionLocaleMessages } from '@/locales/types';
import { getMcpV3Text } from '@/locales/v3/mcp-redesign';
import { getOverviewV3Text } from '@/locales/v3/overview-stats';
import { translateSettingsV3 } from '@/locales/v3/settings-cli-backup';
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

// Simplified-only characters that should never appear in Traditional Chinese (Taiwan) copy.
const SIMPLIFIED_ONLY_RE =
  /[这为动发线关选删进户载据启储认链仅对时个务将获录检错览调级历项页换还设扫态应联签读频]/;

// Minimal allowlist for short Sino-Japanese UI terms genuinely identical in ja and zh-CN.
const IDENTICAL_JA_ZH_ALLOWLIST = new Set<string>([
  '保存',
  '保存中',
  '保存中…',
  '最小化',
  '最大化',
  '停止中…',
  '管理',
  '返回',
  '完成',
  '更新',
  '更新中…',
  '成功',
  '失敗',
  '削除',
  '取消',
  '適用',
  '分布',
  '成功率',
]);

function extractPlaceholders(template: string): string[] {
  const names = new Set<string>();
  for (const match of template.matchAll(PLACEHOLDER_RE)) {
    if (match[1]) names.add(match[1]);
  }
  return Array.from(names).sort();
}

function flattenStrings(obj: unknown, prefix = '', out: Record<string, string> = {}) {
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out[key] = v;
    else if (v && typeof v === 'object') flattenStrings(v, key, out);
  }
  return out;
}

function flattenMotion(motion: MotionLocaleMessages): Record<string, string> {
  return flattenStrings(motion, 'motion');
}

function checkDictParity(
  label: string,
  enDict: Record<string, string>,
  getDict: (locale: ResolvedLanguage) => Record<string, string>,
) {
  const enKeys = Object.keys(enDict).sort();
  const emptyHits: string[] = [];
  const placeholderMismatches: string[] = [];
  const cjkDupes: string[] = [];
  const zhDict = getDict('zh-CN');

  for (const locale of ALL_LOCALES) {
    const dict = getDict(locale);
    expect(Object.keys(dict).sort(), `${label}:${locale} key parity`).toEqual(enKeys);
    for (const key of enKeys) {
      const val = dict[key] ?? '';
      if (typeof val !== 'string' || val.trim().length === 0) {
        emptyHits.push(`${label}:${locale}:${key}`);
        continue;
      }
      if (locale !== 'en') {
        const expected = extractPlaceholders(enDict[key] ?? '');
        const actual = extractPlaceholders(val);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          placeholderMismatches.push(
            `${label}:${locale}:${key} expected=[${expected.join(',')}] actual=[${actual.join(',')}]`,
          );
        }
      }
      if (NON_CHINESE_LOCALES.includes(locale) && CJK_IDEOGRAPH_RE.test(val)) {
        if (locale !== 'ja') {
          cjkDupes.push(`${label}:${locale}:${key} contains CJK => ${val}`);
        } else if (val === zhDict[key] && !IDENTICAL_JA_ZH_ALLOWLIST.has(val)) {
          cjkDupes.push(`${label}:${locale}:${key} duplicates zh-CN => ${val}`);
        }
      }
    }
  }
  expect(emptyHits, `${label} empty values`).toEqual([]);
  expect(placeholderMismatches, `${label} placeholders`).toEqual([]);
  expect(cjkDupes, `${label} CJK duplicates`).toEqual([]);
}

describe('8-locale dictionary completeness and quality gates', () => {
  const enKeys = Object.keys(enBundle.messages).sort() as MessageKey[];
  const enMotionEntries = flattenMotion(enBundle.motion);

  it('maintains 100% key parity, non-empty values, placeholders, and CJK purity for main and motion', () => {
    expect(enKeys.length).toBeGreaterThan(1000);
    checkDictParity('messages', enBundle.messages, (loc) => ALL_BUNDLES[loc].messages);
    checkDictParity('motion', enMotionEntries, (loc) => flattenMotion(ALL_BUNDLES[loc].motion));
  });

  it('maintains 100% key parity, non-empty values, placeholders, and CJK purity for all v3 bundles', () => {
    const sections: Array<[string, (b: LocaleBundle) => Record<string, string>, number]> = [
      ['mcpV3', (b) => flattenStrings(b.mcpV3), 150],
      ['overviewV3', (b) => flattenStrings(b.overviewV3), 60],
      ['settingsV3', (b) => flattenStrings(b.settingsV3), 210],
    ];
    for (const [name, pick, minKeys] of sections) {
      for (const locale of ALL_LOCALES) {
        expect(Object.keys(pick(ALL_BUNDLES[locale])).length, `${name}:${locale}`).toBeGreaterThan(
          minKeys,
        );
      }
      checkDictParity(name, pick(enBundle), (loc) => pick(ALL_BUNDLES[loc]));
      for (const locale of ALL_LOCALES) {
        for (const [key, val] of Object.entries(pick(ALL_BUNDLES[locale]))) {
          expect(val, `${name}:${locale}:${key} contains ASCII "..."`).not.toContain('...');
        }
      }
    }
  });

  it('resolves all 8 locales through v3 runtime getters without falling back to English', () => {
    try {
      for (const locale of ALL_LOCALES) registerLocaleBundle(locale, ALL_BUNDLES[locale]);
      for (const locale of ALL_LOCALES) {
        if (locale === 'en') continue;
        expect(getMcpV3Text(locale).tabs.myServices, `mcpV3:${locale}`).not.toBe(
          enBundle.mcpV3?.tabs.myServices,
        );
        expect(getOverviewV3Text(locale).t3('tabStats'), `overviewV3:${locale}`).not.toBe(
          enBundle.overviewV3?.tabStats,
        );
        expect(translateSettingsV3(locale, 'nav.backup'), `settingsV3:${locale}`).not.toBe(
          enBundle.settingsV3?.['nav.backup'],
        );
      }
    } finally {
      resetLocaleLoaderForTests();
    }
  });

  it('blocks zh-CN spread and Simplified-Chinese leakage across all zh-TW dictionaries', () => {
    const zhTwMcpRaw = fs.readFileSync(
      path.resolve(import.meta.dirname, 'zh-TW/mcp-v3.ts'),
      'utf8',
    );
    expect(zhTwMcpRaw).not.toMatch(/zhCnMcpV3|zh-CN|\.\.\.zhCn/);

    const leaks: string[] = [];
    const check = (ns: string, dict: Record<string, string>) => {
      for (const [key, val] of Object.entries(dict)) {
        if (SIMPLIFIED_ONLY_RE.test(val)) leaks.push(`${ns}:${key} => ${val}`);
      }
    };
    check('messages', zhTwBundle.messages);
    check('motion', flattenMotion(zhTwBundle.motion));
    check('mcpV3', flattenStrings(zhTwBundle.mcpV3));
    check('overviewV3', flattenStrings(zhTwBundle.overviewV3));
    check('settingsV3', flattenStrings(zhTwBundle.settingsV3));
    expect(leaks).toEqual([]);
  });

  it('enforces the 12 core domain glossary terms across all 8 locales', () => {
    // Format: key|zh-CN|en|zh-TW|ja|ko|de|fr|es
    const order: ResolvedLanguage[] = ['zh-CN', 'en', 'zh-TW', 'ja', 'ko', 'de', 'fr', 'es'];
    const rows = [
      'status.running|运行中|Running|執行中|実行中|실행 중|Aktiv|Actif|Activo',
      'status.sleeping|已休眠|Sleeping|已休眠|スリープ中|절전 중|Ruhend|En veille|En reposo',
      'status.ready|已就绪|Ready|已就緒|準備完了|준비됨|Bereit|Prêt|Listo',
      'status.unprobed|待连接|Unconnected|待連線|未接続|미연결|Nicht verbunden|Non connecté|Sin conectar',
      'status.offline|离线|Offline|離線|オフライン|오프라인|Offline|Hors ligne|Sin conexión',
      'status.disabled|已停用|Disabled|已停用|無効|비활성|Deaktiviert|Désactivé|Desactivado',
      'terms.customize|自定义|Customize|自訂|カスタマイズ|사용자 지정|Anpassen|Personnaliser|Personalizar',
      'terms.managed|托管运行|Managed|託管執行|マネージド|관리형 실행|Verwaltet|Géré|Gestionado',
      'terms.prefixCacheProtection|前缀缓存保护|Prefix Cache Protection|前綴快取保護|プレフィックスキャッシュ保護|프리픽스 캐시 보호|Präfix-Cache-Schutz|Protection du cache de préfixe|Protección de caché de prefijo',
      'terms.allClients|全部客户端|All Clients|全部用戶端|すべて許可|전체 허용|Alle Clients|Tous|Todos',
      'terms.selectedClients|指定客户端|Selected Clients|指定用戶端|指定のみ|지정 허용|Ausgewählte|Sélectionnés|Seleccionados',
      'terms.memory|内存占用|Memory|記憶體佔用|メモリ使用量|메모리 사용량|Speicher|Mémoire|Memoria',
      'common.global|全局|Global|全域|グローバル|전역|Global|Global|Global',
    ];
    for (const row of rows) {
      const [key, ...vals] = row.split('|');
      order.forEach((locale, i) => {
        expect(ALL_BUNDLES[locale].messages[key as MessageKey], `${locale}:${key}`).toBe(vals[i]);
      });
    }
  });

  it('forbids deprecated or cloud-ops terms in Chinese dictionaries', () => {
    const bannedPatterns = [
      /\u5f85\u673a|\u5f85\u6a5f|\u8986\u5199|\u8986\u5beb|\u7ebf\u4e0a|\u7dda\u4e0a|\u672a\u63a2\u6d4b|\u9879\u76ee\u89c6\u56fe/,
      /\u5bfc\u5165\u5230\u6280\u80fd\u5e93|\u5c0e\u5165\u5230\u6280\u80fd\u5e93|\u532f\u5165\u5230\u6280\u80fd\u5e93/,
      /\u5171\u4eab\u76ee\u5f55|\u5171\u7528\u76ee\u9304|\u5171\u4eab\u7269\u7406|\u5171\u7528\u5be6\u9ad4|Shared\s*Directory/i,
      /\u72ec\u7acb\u526f\u672c|\u7368\u7acb\u526f\u672c|\u7b26\u53f7\u94fe\u63a5|\u7b26\u865f\u9023\u7d50|\u8f6f\u94fe(?!\u63a5)/,
      /\u5df2\u5165\u5e93|\u672a\u5165\u5e93|\u5df2\u5165\u5eab|\u672a\u5165\u5eab|\u5165\u5e93|\u5165\u5eab/,
    ];
    const hits: string[] = [];
    for (const locale of ['zh-CN', 'zh-TW'] as const) {
      const b = ALL_BUNDLES[locale];
      const allEntries = {
        ...b.messages,
        ...flattenStrings(b.mcpV3, 'mcpV3'),
        ...flattenStrings(b.overviewV3, 'overviewV3'),
        ...flattenStrings(b.settingsV3, 'settingsV3'),
      };
      for (const [key, value] of Object.entries(allEntries)) {
        for (const pattern of bannedPatterns) {
          if (pattern.test(value)) hits.push(`${locale}:${key} matches ${pattern} => ${value}`);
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
        return {
          oneKey,
          otherKey: (`${base}Other` in enBundle.messages ? `${base}Other` : base) as MessageKey,
        };
      });
    expect(pluralPairs.length).toBeGreaterThanOrEqual(55);

    const failures: string[] = [];
    for (const { oneKey, otherKey } of pluralPairs) {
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
        const tpl = selectPluralTemplate(
          n,
          { one: frBundle.messages[oneKey], other: frBundle.messages[otherKey] },
          'fr',
        );
        const rendered = interpolateTemplate(tpl, params, 'fr');
        if (!rendered.includes(String(n))) {
          failures.push(`fr:${oneKey} n=${n} missing digit "${n}" => ${rendered}`);
        }
        if (n === 0 && /(?:^|\D)1(?:\D|$)/.test(rendered.replace('~1.0k', ''))) {
          failures.push(`fr:${oneKey} n=0 rendered spurious literal 1 => ${rendered}`);
        }
      }
      const enZero = interpolateTemplate(
        selectPluralTemplate(
          0,
          { one: enBundle.messages[oneKey], other: enBundle.messages[otherKey] },
          'en',
        ),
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
    const clients = [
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
      for (const client of clients)
        expect(tooltip, `${locale} missing ${client}`).toContain(client);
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
        if (val.endsWith('~')) violations.push(`${locale}:${key} ends with "~" => ${val}`);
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

  it('enforces v0.3.0 copy polish: no hardcoded "+ " prefixes, no ASCII "...", unified count parens, and v0.3.0 review keys', () => {
    const noPlusPrefixKeys: readonly MessageKey[] = [
      'skills.library.addSkillBtn',
      'skills.detail.addTagBtn',
      'skills.detail.addNoteBtn',
    ];
    const countParenKeys: readonly MessageKey[] = [
      'skills.strip.moreTitle',
      'skills.common.adoptToLibraryCount',
      'skills.library.moreTagsTitle',
      'skills.detail.syncStaleBtn',
      'skills.add.candidatesTitle',
      'skills.add.securityTitle',
      'skills.local.selectUnimported',
    ];
    const requiredNewKeys: readonly MessageKey[] = [
      'skills.detail.expandDescription',
      'skills.detail.collapseDescription',
      'skills.local.batchDelete',
      'skills.local.deleteConfirmTitle',
      'skills.local.deleteConfirmBody',
      'skills.local.deleteMixedConfirmBody',
      'skills.project.gitExcludeSettingHint',
      'skills.project.searchPlaceholder',
      'clients.connectDone',
      'import.localSkillsHint',
      'import.goToLocalSkills',
      'servers.idleSleepTooltip',
      'settings.resetFontOnly',
      'market.mcpTab',
      'market.pageSizeLabel',
      'market.pageSizeOption',
      'market.pageSizeFixed',
      'market.fromSkillMarket',
      'market.lockedSourcePrefix',
      'market.lockedBadge',
    ];
    for (const locale of ALL_LOCALES) {
      const msgs = ALL_BUNDLES[locale].messages;
      expect(msgs['app.windowTitle'], `${locale}:app.windowTitle`).toBe('Zevan');
      for (const key of noPlusPrefixKeys)
        expect(msgs[key], `${locale}:${key}`).not.toMatch(/^\+\s/);
      for (const key of requiredNewKeys) {
        expect(msgs[key]?.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }
      for (const [key, val] of Object.entries(msgs)) {
        expect(val, `${locale}:${key} contains ASCII "..."`).not.toContain('...');
      }
      expect(msgs['projects.servicesTab.title'], `${locale}:projects.servicesTab.title`).toBe(
        'MCP',
      );
      expect(msgs['skills.common.openSkillDir'], `${locale}:openSkillDir`).toBe(
        msgs['skills.common.openDir'],
      );
    }
    for (const locale of ['zh-CN', 'zh-TW'] as const) {
      const msgs = ALL_BUNDLES[locale].messages;
      for (const key of countParenKeys)
        expect(msgs[key], `${locale}:${key}`).toContain(' ({count})');
      expect(msgs['skills.shadowWarning.tip'], `${locale}:shadowWarning`).not.toMatch(/\bSkill\b/);
      expect(msgs['skills.detail.pullLocalEditsDesc'], `${locale}:pullLocalEditsDesc`).not.toMatch(
        /\bSkill\b/,
      );
      expect(msgs['upstreams.runtime.unboundHint'], `${locale}:unboundHint`).not.toContain('拉起');
    }
    expect(deBundle.messages['settings.palette.mono']).not.toBe('Minimal Mono');
    expect(deBundle.messages['skills.market.cat.mobileDevelopment']).not.toBe('Mobile Dev');
    expect(frBundle.messages['skills.market.cat.artAndCulture']).not.toBe('Art & Culture');
    expect(frBundle.messages['skills.project.groupSummaryLocal']).not.toBe('{count} Local');
    expect(esBundle.messages['skills.project.groupSummaryLocal']).not.toBe('{count} Local');
  });
});
