import {
  ArrowCounterClockwise,
  ArrowsClockwise,
  Copy,
  Desktop,
  DownloadSimple,
  FolderSimple,
  GearSix,
  Globe,
  Key,
  LinkSimpleHorizontal,
  ListBullets,
  Moon,
  PuzzlePiece,
  SidebarSimple,
  SquaresFour,
  Sun,
} from '@phosphor-icons/react';
import { createElement } from 'react';
import type { CommandItem } from '@/components/motion/command-palette';
import type { NavTab } from '@/components/zevan-glyph';
import type { OverviewResponse, UpstreamSummary } from '@/lib/api';

import { formatTokensK } from '@/lib/format';
import type { PluralFn, TranslateFn } from '@/lib/i18n';
import {
  getLanguageOptionLabel,
  LANGUAGE_META_SEARCH_ALIASES,
  LANGUAGE_NATIVE_SEARCH_ALIASES,
  LANGUAGE_OPTIONS,
  type ResolvedLanguage,
  type UiLanguage,
} from '@/lib/locale-core';
import { resolveUpstreamProjectScope } from '@/lib/project-scope';
import type { ThemeMode } from '@/lib/theme';
import { copyWithToast } from '@/lib/toast';
import { resolveUpstreamHealth } from '@/lib/upstream-health';
import type { MessageKey } from '@/locales/types';

export interface BuildAppCommandItemsParams {
  overview: OverviewResponse | null;
  upstreamsIndex: UpstreamSummary[];
  projectExclusiveCounts: Map<string, number>;
  gatewayUrl: string;
  sidebarCollapsed: boolean;
  modKeyLabel: string;
  locale: ResolvedLanguage;
  languagePreference: UiLanguage;
  t: TranslateFn;
  plural: PluralFn;
  onNavigateTab: (tab: NavTab, projectId?: string) => void;
  onOpenSkillsView?: (subTab: 'library' | 'local') => void;
  onOpenUpstreamDetail: (scope: string, name: string) => void;
  onRecheckOffline: () => void;
  onRefresh: () => void;
  onToggleSidebar: () => void;
  onSetTheme: (mode: ThemeMode) => void;
  onSelectLanguage: (lang: UiLanguage) => void;
}

const LANGUAGE_NAME_KEYS: Record<ResolvedLanguage, MessageKey> = {
  en: 'settings.language.name.en',
  'zh-CN': 'settings.language.name.zh-CN',
  'zh-TW': 'settings.language.name.zh-TW',
  ja: 'settings.language.name.ja',
  ko: 'settings.language.name.ko',
  de: 'settings.language.name.de',
  fr: 'settings.language.name.fr',
  es: 'settings.language.name.es',
};

const LANGUAGE_SEARCH_KEYWORDS: Record<UiLanguage, readonly string[]> = {
  system: [
    'system',
    'auto',
    'os',
    'default',
    'follow system',
    'systemstandard',
    'systeme',
    'sistema',
  ],
  en: ['en', 'en-us', 'en-gb', 'english', 'englisch', 'anglais', 'ingles'],
  'zh-CN': ['zh', 'zh-cn', 'zh-hans', 'chinese', 'simplified', 'chinesisch', 'chinois', 'chino'],
  'zh-TW': ['zh-tw', 'zh-hant', 'zh-hk', 'chinese', 'traditional'],
  ja: ['ja', 'jp', 'ja-jp', 'japanese', 'nihongo', 'japanisch', 'japonais', 'japones'],
  ko: ['ko', 'kr', 'ko-kr', 'korean', 'hangul', 'koreanisch', 'coreen', 'coreano'],
  de: ['de', 'de-de', 'de-at', 'de-ch', 'german', 'deutsch', 'allemand', 'aleman'],
  fr: ['fr', 'fr-fr', 'fr-ca', 'french', 'francais', 'français', 'franzosisch', 'frances'],
  es: ['es', 'es-es', 'es-mx', 'es-419', 'spanish', 'espanol', 'español', 'spanisch', 'espagnol'],
};

function splitKeywords(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

/** Builds the Interface Language command group for Ctrl+K with multilingual keyword matching. */
export function buildLanguageCommandItems(params: {
  locale: ResolvedLanguage;
  languagePreference: UiLanguage;
  t: TranslateFn;
  onSelectLanguage: (lang: UiLanguage) => void;
}): CommandItem[] {
  const { locale, languagePreference, t, onSelectLanguage } = params;
  const group = t('palette.group.language');

  return LANGUAGE_OPTIONS.map((opt) => {
    const label = getLanguageOptionLabel(opt.value, locale);
    const localizedName = opt.value === 'system' ? label : t(LANGUAGE_NAME_KEYS[opt.value]);
    const isCurrent = languagePreference === opt.value;
    const keywords = Array.from(
      new Set([
        opt.value,
        opt.englishName,
        opt.nativeLabel ?? '',
        localizedName,
        ...LANGUAGE_META_SEARCH_ALIASES,
        ...LANGUAGE_SEARCH_KEYWORDS[opt.value],
        ...LANGUAGE_NATIVE_SEARCH_ALIASES[opt.value],
      ]),
    ).filter(Boolean);

    return {
      id: `lang-${opt.value}`,
      label,
      group,
      icon: Globe,
      badge: isCurrent
        ? createElement(
            'span',
            { className: 'text-[0.6875rem] font-medium text-ink-3' },
            t('palette.language.currentBadge'),
          )
        : undefined,
      keywords,
      onSelect: () => onSelectLanguage(opt.value),
    };
  });
}

/** Builds the complete Ctrl+K command palette list for the main application shell. */
export function buildAppCommandItems(params: BuildAppCommandItemsParams): CommandItem[] {
  const {
    overview,
    upstreamsIndex,
    projectExclusiveCounts,
    gatewayUrl,
    sidebarCollapsed,
    modKeyLabel,
    locale,
    languagePreference,
    t,
    plural,
    onNavigateTab,
    onOpenSkillsView,
    onOpenUpstreamDetail,
    onRecheckOffline,
    onRefresh,
    onToggleSidebar,
    onSetTheme,
    onSelectLanguage,
  } = params;

  const navGroup = t('palette.group.nav');
  const items: CommandItem[] = [
    {
      id: 'nav-overview',
      label: t('palette.navPrefix', { title: t('nav.overview') }),
      group: navGroup,
      icon: SquaresFour,
      hint: `${modKeyLabel}1`,
      keywords: [
        'overview',
        'home',
        ...splitKeywords(t('palette.keywords.overview')),
        t('nav.overview'),
      ],
      onSelect: () => onNavigateTab('overview'),
    },
    {
      id: 'nav-upstreams',
      label: t('palette.navPrefix', { title: t('nav.upstreams') }),
      group: navGroup,
      icon: LinkSimpleHorizontal,
      hint: `${modKeyLabel}2`,
      keywords: [
        'upstreams',
        'services',
        'mcp',
        ...splitKeywords(t('palette.keywords.upstreams')),
        t('nav.upstreams'),
      ],
      onSelect: () => onNavigateTab('upstreams'),
    },
    {
      id: 'nav-skills',
      label: t('palette.navPrefix', { title: t('nav.skills') }),
      group: navGroup,
      icon: PuzzlePiece,
      hint: `${modKeyLabel}3`,
      keywords: [
        'skills',
        'library',
        ...splitKeywords(t('palette.keywords.skills')),
        t('nav.skills'),
        t('skills.tabs.library'),
      ],
      onSelect: () => onNavigateTab('skills'),
    },
    {
      id: 'nav-skills-local',
      label: t('palette.navPrefix', { title: t('skills.tabs.local') }),
      group: navGroup,
      icon: FolderSimple,
      keywords: [
        'skills',
        'local',
        ...splitKeywords(t('palette.keywords.skills')),
        t('nav.skills'),
        t('skills.tabs.local'),
      ],
      onSelect: () => (onOpenSkillsView ? onOpenSkillsView('local') : onNavigateTab('skills')),
    },
    {
      id: 'nav-projects',
      label: t('palette.navPrefix', { title: t('nav.projects') }),
      group: navGroup,
      icon: FolderSimple,
      hint: `${modKeyLabel}4`,
      keywords: [
        'projects',
        'workspace',
        ...splitKeywords(t('palette.keywords.projects')),
        t('nav.projects'),
      ],
      onSelect: () => onNavigateTab('projects'),
    },
    {
      id: 'nav-tokens',
      label: t('palette.navPrefix', { title: t('nav.tokens') }),
      group: navGroup,
      icon: Key,
      hint: `${modKeyLabel}5`,
      keywords: [
        'tokens',
        'token',
        'bearer',
        'clients',
        ...splitKeywords(t('palette.keywords.tokens')),
        t('nav.tokens'),
      ],
      onSelect: () => onNavigateTab('tokens'),
    },
    {
      id: 'nav-import',
      label: t('palette.navPrefix', { title: t('nav.mcpLocalDiscovery') }),
      group: navGroup,
      icon: DownloadSimple,
      keywords: [
        'import',
        'scan',
        'discovery',
        'claude',
        'codex',
        ...splitKeywords(t('palette.keywords.import')),
        t('nav.import'),
        t('nav.mcpLocalDiscovery'),
      ],
      onSelect: () => onNavigateTab('import'),
    },
    {
      id: 'nav-calls',
      label: t('palette.navPrefix', { title: t('nav.calls') }),
      group: navGroup,
      icon: ListBullets,
      hint: `${modKeyLabel}6`,
      keywords: ['calls', 'logs', ...splitKeywords(t('palette.keywords.calls')), t('nav.calls')],
      onSelect: () => onNavigateTab('calls'),
    },
    {
      id: 'nav-settings',
      label: t('palette.navPrefix', { title: t('nav.settings') }),
      group: navGroup,
      icon: GearSix,
      keywords: [
        'settings',
        'preferences',
        'token',
        'port',
        'language',
        ...splitKeywords(t('palette.keywords.settings')),
        t('nav.settings'),
      ],
      onSelect: () => onNavigateTab('settings'),
    },
  ];

  const projectsGroup = t('palette.group.projects');
  for (const p of overview?.projects || []) {
    const exclusiveCount = projectExclusiveCounts.get(p.id) ?? 0;
    const exclusiveText = plural(exclusiveCount, {
      one: t('palette.projectExclusiveOne'),
      other: t('palette.projectExclusiveOther', { count: exclusiveCount }),
    });
    const trimmedName = p.name.trim();
    const trimmedId = p.id.trim();
    const label =
      trimmedName && trimmedName !== trimmedId
        ? `${trimmedName} (${trimmedId})`
        : trimmedName || trimmedId;
    items.push({
      id: `proj-${p.id}`,
      label,
      group: projectsGroup,
      icon: FolderSimple,
      badge: createElement(
        'span',
        { className: 'text-[0.6875rem] tabular-nums text-ink-3' },
        exclusiveText,
      ),
      keywords: [p.id, p.name, p.root, p.note || ''],
      onSelect: () => onNavigateTab('projects', p.id),
    });
  }

  const projectNameMap = new Map<string, string>();
  for (const p of overview?.projects || []) {
    projectNameMap.set(p.id, p.name);
  }

  const upstreamsGroup = t('palette.group.upstreams');
  for (const u of upstreamsIndex) {
    const uHealth = resolveUpstreamHealth(u);
    const tokensText = formatTokensK(u.estimatedTokens ?? 0);
    const uStatText =
      uHealth === 'disabled'
        ? t('status.disabled')
        : uHealth === 'unprobed'
          ? t('status.unprobed')
          : plural(
              u.exposedTools,
              {
                one: t('palette.upstreamToolsOne', { tokens: tokensText }),
                other: t('palette.upstreamToolsOther', {
                  count: u.exposedTools,
                  tokens: tokensText,
                }),
              },
              { tokens: tokensText },
            );
    const ps = resolveUpstreamProjectScope(u);
    const scopeLabel =
      ps.mode === 'all'
        ? t('common.global')
        : ps.mode === 'unassigned'
          ? t('common.unbound')
          : ps.projects.length === 1
            ? ps.projects[0]
            : plural(ps.projects.length, {
                one: t('upstreams.projectScope.selectedCountOne'),
                other: t('upstreams.projectScope.selectedCountOther'),
              });
    const boundProjectKeywords = ps.projects.flatMap((pid) => {
      const name = projectNameMap.get(pid);
      return name && name !== pid ? [pid, name] : [pid];
    });
    items.push({
      id: `up-${u.scope}-${u.name}`,
      label: u.title || u.name,
      group: upstreamsGroup,
      icon: LinkSimpleHorizontal,
      badge: createElement(
        'span',
        { className: 'font-mono text-[0.6875rem] tabular-nums text-ink-3' },
        `${scopeLabel} · ${uStatText}`,
      ),
      keywords: [
        u.name,
        u.scope,
        ...boundProjectKeywords,
        u.title || '',
        u.definition.description || u.description || '',
        u.transport,
        u.managed ? `managed ${t('terms.managed')}` : '',
      ],
      onSelect: () => onOpenUpstreamDetail(u.scope, u.name),
    });
  }

  const actionsGroup = t('palette.group.actions');
  const themeGroup = t('palette.group.theme');
  items.push(
    {
      id: 'act-recheck-offline',
      label: t('palette.action.recheckOffline'),
      group: actionsGroup,
      icon: ArrowCounterClockwise,
      keywords: [
        'recheck',
        'offline',
        'probe',
        ...splitKeywords(t('palette.keywords.recheckOffline')),
      ],
      onSelect: onRecheckOffline,
    },
    {
      id: 'act-refresh',
      label: t('palette.action.refresh'),
      group: actionsGroup,
      icon: ArrowsClockwise,
      hint: t('palette.hint.reload'),
      keywords: ['refresh', 'reload', ...splitKeywords(t('palette.keywords.refresh'))],
      onSelect: onRefresh,
    },
    {
      id: 'act-copy-entry',
      label: t('palette.action.copyGatewayUrl'),
      group: actionsGroup,
      icon: Copy,
      badge: createElement(
        'span',
        { className: 'max-w-[260px] truncate font-mono text-[0.6875rem] text-ink-3' },
        gatewayUrl,
      ),
      keywords: [
        'copy',
        'gateway',
        'url',
        'mcp',
        ...splitKeywords(t('palette.keywords.copyEntry')),
      ],
      onSelect: () => {
        void copyWithToast(gatewayUrl, t('shell.brand.copiedGatewayUrl'));
      },
    },
    {
      id: 'act-toggle-sidebar',
      label: sidebarCollapsed
        ? t('palette.action.expandSidebar')
        : t('palette.action.collapseSidebar'),
      group: actionsGroup,
      icon: SidebarSimple,
      hint: `${modKeyLabel}B`,
      keywords: ['sidebar', 'toggle', ...splitKeywords(t('palette.keywords.toggleSidebar'))],
      onSelect: onToggleSidebar,
    },
    {
      id: 'theme-system',
      label: t('palette.theme.prefix', { label: t('theme.system') }),
      group: themeGroup,
      icon: Desktop,
      keywords: [
        'theme',
        'system',
        ...splitKeywords(t('palette.keywords.themeSystem')),
        t('theme.system'),
      ],
      onSelect: () => onSetTheme('system'),
    },
    {
      id: 'theme-light',
      label: t('palette.theme.prefix', { label: t('theme.light') }),
      group: themeGroup,
      icon: Sun,
      keywords: [
        'theme',
        'light',
        ...splitKeywords(t('palette.keywords.themeLight')),
        t('theme.light'),
      ],
      onSelect: () => onSetTheme('light'),
    },
    {
      id: 'theme-dark',
      label: t('palette.theme.prefix', { label: t('theme.dark') }),
      group: themeGroup,
      icon: Moon,
      keywords: [
        'theme',
        'dark',
        ...splitKeywords(t('palette.keywords.themeDark')),
        t('theme.dark'),
      ],
      onSelect: () => onSetTheme('dark'),
    },
    ...buildLanguageCommandItems({
      locale,
      languagePreference,
      t,
      onSelectLanguage,
    }),
  );

  return items;
}
