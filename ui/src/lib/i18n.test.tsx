import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppErrorBoundary } from '@/components/error-boundary';
import { SidebarBrandHeader } from '@/components/sidebar-brand-header';
import { LocaleProvider, useI18n, useMessages } from '@/lib/i18n';
import {
  detectBrowserLocale,
  getLanguageOptionLabel,
  LANGUAGE_NATIVE_NAMES,
  LANGUAGE_OPTIONS,
  LANGUAGE_STORAGE_KEY,
  normalizeLocale,
  type ResolvedLanguage,
  readStoredLanguage,
  resolveBootLocale,
  SUPPORTED_LANGUAGES,
  SYSTEM_LANGUAGE_LABELS,
  selectPluralTemplate,
  type UiLanguage,
} from '@/lib/locale-core';
import {
  buildLocaleFontStack,
  getDefaultFontStackForLocale,
  LOCALE_DEFAULT_FONT_STACKS,
} from '@/lib/locale-fonts';
import {
  EMPTY_LOCALE_BUNDLE,
  getLocalIntentEpoch,
  hasPendingLocalLanguageWrite,
  hydrateBootLocale,
  setActiveLocaleState,
} from '@/lib/locale-store';
import deBundle from '@/locales/de';
import { enBundle } from '@/locales/en';
import esBundle from '@/locales/es';
import frBundle from '@/locales/fr';
import jaBundle from '@/locales/ja';
import koBundle from '@/locales/ko';
import {
  loadLocaleBundle,
  registerLocaleBundle,
  resetLocaleLoaderForTests,
  setLocaleLoaderForTests,
} from '@/locales/loader';
import type { LocaleBundle, MessageKey } from '@/locales/types';
import zhCnBundle from '@/locales/zh-CN';
import zhTwBundle from '@/locales/zh-TW';
import { installMiniDom } from '@/test-utils/mini-dom';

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

describe('normalizeLocale parity with Rust zevan-core::i18n', () => {
  const cases: ReadonlyArray<readonly [string, ResolvedLanguage]> = [
    ['zh-CN', 'zh-CN'],
    ['zh-Hans-CN', 'zh-CN'],
    ['zh-SG', 'zh-CN'],
    ['zh', 'zh-CN'],
    ['zh-TW', 'zh-TW'],
    ['zh-Hant-HK', 'zh-TW'],
    ['zh-Hant', 'zh-TW'],
    ['zh-HK', 'zh-TW'],
    ['zh-MO', 'zh-TW'],
    ['ja-JP', 'ja'],
    ['ko-KR', 'ko'],
    ['de-AT', 'de'],
    ['de-CH', 'de'],
    ['fr-CA', 'fr'],
    ['es-419', 'es'],
    ['es-MX', 'es'],
    ['en-GB', 'en'],
    ['ru-RU', 'en'],
    ['pt-BR', 'en'],
    ['zh_CN.UTF-8', 'zh-CN'],
    ['zh_TW.UTF-8', 'zh-TW'],
    ['de_DE.UTF-8@euro', 'de'],
    ['fr_FR@euro', 'fr'],
    ['C', 'en'],
    ['POSIX', 'en'],
    ['C.UTF-8', 'en'],
    ['', 'en'],
    ['   ', 'en'],
  ];

  it.each(cases)('normalizes %j -> %s', (raw, expected) => {
    expect(normalizeLocale(raw)).toBe(expected);
  });

  it('detects browser locale from navigator.languages fallback chain', () => {
    expect(detectBrowserLocale({ languages: ['fr-CA', 'en-US'], language: 'de-DE' })).toBe('fr');
    expect(detectBrowserLocale({ languages: ['   ', 'ja-JP'] })).toBe('ja');
    expect(detectBrowserLocale({ languages: [], language: 'ko-KR' })).toBe('ko');
    expect(detectBrowserLocale({ languages: [], language: '' })).toBe('en');
  });

  it('resolves boot locale from localStorage before navigator fallback', () => {
    const storage = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
    };

    expect(resolveBootLocale(fakeStorage, { languages: ['de-AT'] })).toEqual({
      preference: 'system',
      resolved: 'de',
    });

    storage.set(LANGUAGE_STORAGE_KEY, 'ja');
    expect(resolveBootLocale(fakeStorage, { languages: ['de-AT'] })).toEqual({
      preference: 'ja',
      resolved: 'ja',
    });

    storage.set(LANGUAGE_STORAGE_KEY, 'system');
    expect(resolveBootLocale(fakeStorage, { languages: ['zh-Hant-TW'] })).toEqual({
      preference: 'system',
      resolved: 'zh-TW',
    });
  });
});

describe('language metadata, 8-language font stacks, and dictionary completeness', () => {
  it('orders LANGUAGE_OPTIONS with system first followed by 8 native labels', () => {
    expect(LANGUAGE_OPTIONS.map((o) => o.value)).toEqual([
      'system',
      'en',
      'zh-CN',
      'zh-TW',
      'ja',
      'ko',
      'de',
      'fr',
      'es',
    ]);
    expect(LANGUAGE_NATIVE_NAMES).toEqual({
      en: 'English',
      'zh-CN': '简体中文',
      'zh-TW': '繁體中文',
      ja: '日本語',
      ko: '한국어',
      de: 'Deutsch',
      fr: 'Français',
      es: 'Español',
    });
    for (const lang of SUPPORTED_LANGUAGES) {
      expect(getLanguageOptionLabel('system', lang)).toBe(SYSTEM_LANGUAGE_LABELS[lang]);
      expect(getLanguageOptionLabel(lang, 'de')).toBe(LANGUAGE_NATIVE_NAMES[lang]);
    }
  });

  it('provides distinct system font stacks for Latin and CJK locales', () => {
    expect(getDefaultFontStackForLocale('en')).toBe(LOCALE_DEFAULT_FONT_STACKS.en);
    expect(getDefaultFontStackForLocale('de')).toBe(LOCALE_DEFAULT_FONT_STACKS.en);
    expect(getDefaultFontStackForLocale('fr')).toBe(LOCALE_DEFAULT_FONT_STACKS.en);
    expect(getDefaultFontStackForLocale('es')).toBe(LOCALE_DEFAULT_FONT_STACKS.en);
    expect(getDefaultFontStackForLocale('zh-CN')).toContain('Microsoft YaHei UI');
    expect(getDefaultFontStackForLocale('zh-TW')).toContain('Microsoft JhengHei UI');
    expect(getDefaultFontStackForLocale('ja')).toContain('Yu Gothic UI');
    expect(getDefaultFontStackForLocale('ko')).toContain('Malgun Gothic');
    expect(buildLocaleFontStack('Inter', 'ja', (v) => v.trim())).toBe(
      `"Inter", ${LOCALE_DEFAULT_FONT_STACKS.ja}`,
    );
  });

  it('ships complete non-empty message and motion bundles across all 8 languages', async () => {
    const enKeys = Object.keys(enBundle.messages) as MessageKey[];
    const enMotionNamespaces = Object.keys(enBundle.motion) as Array<keyof LocaleBundle['motion']>;

    for (const lang of SUPPORTED_LANGUAGES) {
      const loaded = await loadLocaleBundle(lang);
      expect(loaded).toEqual(ALL_BUNDLES[lang]);

      for (const key of enKeys) {
        const val = loaded.messages[key];
        expect(typeof val, `missing key ${key} in ${lang}`).toBe('string');
        expect(val.trim().length, `empty key ${key} in ${lang}`).toBeGreaterThan(0);
      }

      for (const ns of enMotionNamespaces) {
        const refEntries = Object.keys(enBundle.motion[ns]);
        const targetNs = loaded.motion[ns] as Record<string, string>;
        for (const subKey of refEntries) {
          expect(typeof targetNs[subKey], `missing motion.${ns}.${subKey} in ${lang}`).toBe(
            'string',
          );
          expect(targetNs[subKey].trim().length).toBeGreaterThan(0);
        }
      }
    }

    // Spot-check v0.3.0 aligned navigation terminology across all 8 locales.
    expect(enBundle.messages['nav.upstreams']).toBe('MCP');
    expect(zhCnBundle.messages['nav.upstreams']).toBe('MCP');
    expect(zhTwBundle.messages['nav.upstreams']).toBe('MCP');
    expect(jaBundle.messages['nav.upstreams']).toBe('MCP');
    expect(koBundle.messages['nav.upstreams']).toBe('MCP');
    expect(deBundle.messages['nav.upstreams']).toBe('MCP');
    expect(frBundle.messages['nav.upstreams']).toBe('MCP');
    expect(esBundle.messages['nav.upstreams']).toBe('MCP');

    expect(enBundle.messages['nav.skills']).toBe('Skills');
    expect(zhCnBundle.messages['nav.skills']).toBe('技能');
    expect(zhTwBundle.messages['nav.skills']).toBe('技能');
    expect(jaBundle.messages['nav.skills']).toBe('スキル');
    expect(koBundle.messages['nav.skills']).toBe('스킬');
    expect(deBundle.messages['nav.skills']).toBe('Skills');
    expect(frBundle.messages['nav.skills']).toBe('Skills');
    expect(esBundle.messages['nav.skills']).toBe('Skills');
  });

  it('selects locale-aware plural templates via native Intl.PluralRules', () => {
    const enForms = { one: '1 tool', other: '{count} tools' };
    expect(selectPluralTemplate(1, enForms, 'en')).toBe('1 tool');
    expect(selectPluralTemplate(0, enForms, 'en')).toBe('{count} tools');
    expect(selectPluralTemplate(5, enForms, 'en')).toBe('{count} tools');

    // French uses "one" for both 0 and 1 in Intl.PluralRules.
    const frForms = { one: '{count} outil', other: '{count} outils' };
    expect(selectPluralTemplate(0, frForms, 'fr')).toBe('{count} outil');
    expect(selectPluralTemplate(1, frForms, 'fr')).toBe('{count} outil');
    expect(selectPluralTemplate(2, frForms, 'fr')).toBe('{count} outils');

    // Runtime guard prevents literal "1" singular templates from rendering as 1 for count 0 in French.
    expect(selectPluralTemplate(0, { one: '1 outil', other: '{count} outils' }, 'fr')).toBe(
      '{count} outils',
    );
    expect(selectPluralTemplate(1, { one: '1 outil', other: '{count} outils' }, 'fr')).toBe(
      '1 outil',
    );

    // Chinese and Japanese always select "other".
    const jaForms = { one: '1 件', other: '{count} 件' };
    expect(selectPluralTemplate(1, jaForms, 'ja')).toBe('{count} 件');
  });
});

interface LocaleProbeProps {
  onSnapshot: (api: ReturnType<typeof useI18n>, motionDismiss: string) => void;
}

function LocaleProbe({ onSnapshot }: LocaleProbeProps) {
  const api = useI18n();
  const toastMessages = useMessages('animatedToastStack', { dismiss: 'fallback' });
  onSnapshot(api, toastMessages('dismiss'));
  return (
    <div>
      <span data-testid="nav">{api.t('nav.overview')}</span>
      <span data-testid="plural">
        {api.plural(3, {
          one: api.t('palette.projectExclusiveOne'),
          other: api.t('palette.projectExclusiveOther'),
        })}
      </span>
    </div>
  );
}

function ColdBootBoom(): never {
  throw new Error('cold boot boom');
}

function BrandHeaderProbe({ onApi }: { onApi: (api: ReturnType<typeof useI18n>) => void }) {
  const api = useI18n();
  onApi(api);
  return (
    <SidebarBrandHeader
      collapsed={false}
      connected={false}
      gatewayUrl="http://127.0.0.1:18765/gateway"
      copied={false}
      collapsedDotClassName=""
      onCopyGatewayUrl={() => {}}
    />
  );
}

describe('LocaleProvider atomic switching and reqSeq race protection', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('keeps active locale visible during async chunk load and discards stale reqSeq switches', async () => {
    const env = installMiniDom();
    cleanups.push(env.cleanup);

    let resolveDe!: (bundle: LocaleBundle) => void;
    let resolveJa!: (bundle: LocaleBundle) => void;
    setLocaleLoaderForTests((locale) => {
      if (locale === 'de') {
        return new Promise<LocaleBundle>((resolve) => {
          resolveDe = resolve;
        });
      }
      if (locale === 'ja') {
        return new Promise<LocaleBundle>((resolve) => {
          resolveJa = resolve;
        });
      }
      return Promise.resolve(ALL_BUNDLES[locale]);
    });

    const onPersist = vi.fn(async (next: UiLanguage) =>
      next === 'system' ? ('en' as ResolvedLanguage) : next,
    );

    let capturedApi!: ReturnType<typeof useI18n>;
    let capturedMotionDismiss = '';

    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    cleanups.push(() => {
      act(() => root.unmount());
    });

    act(() => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" onPersistLanguage={onPersist}>
          <LocaleProbe
            onSnapshot={(api, dismiss) => {
              capturedApi = api;
              capturedMotionDismiss = dismiss;
            }}
          />
        </LocaleProvider>,
      );
    });

    expect(container.textContent).toContain('Overview');
    expect(container.textContent).toContain('3 services');
    expect(capturedMotionDismiss).toBe('Dismiss notification');
    expect(env.doc.documentElement.getAttribute('lang')).toBe('en');

    // Start slow switch to German, then immediately switch to Japanese.
    let dePromise!: Promise<ResolvedLanguage>;
    let jaPromise!: Promise<ResolvedLanguage>;
    act(() => {
      dePromise = capturedApi.setLanguage('de');
    });

    // While German chunk is pending, UI stays atomically on English with no bare keys.
    expect(container.textContent).toContain('Overview');
    expect(container.textContent).not.toContain('nav.overview');
    expect(capturedApi.loadingLocale).toBe('de');

    act(() => {
      jaPromise = capturedApi.setLanguage('ja');
    });

    // Resolve Japanese first -> active locale commits to Japanese.
    await act(async () => {
      resolveJa(jaBundle);
      await jaPromise;
    });
    expect(capturedApi.locale).toBe('ja');
    expect(container.textContent).toContain('概要');
    expect(capturedMotionDismiss).toBe('通知を閉じる');
    expect(env.doc.documentElement.getAttribute('lang')).toBe('ja');
    expect((env.doc as unknown as { title?: string }).title).toBe(
      jaBundle.messages['app.windowTitle'],
    );

    // Resolve stale German chunk afterwards -> MUST be ignored by reqSeq guard and MUST NOT call onPersist.
    await act(async () => {
      resolveDe(deBundle);
      await dePromise;
    });
    expect(capturedApi.locale).toBe('ja');
    expect(container.textContent).toContain('概要');
    expect(env.doc.documentElement.getAttribute('lang')).toBe('ja');
    expect(onPersist.mock.calls).toEqual([['ja']]);

    // Server sync updates locale without triggering another persist call.
    const persistCallsBeforeSync = onPersist.mock.calls.length;
    await act(async () => {
      await capturedApi.syncFromServer('fr', 'fr');
    });
    expect(capturedApi.locale).toBe('fr');
    expect(container.textContent).toContain(frBundle.messages['nav.overview']);
    expect(onPersist.mock.calls.length).toBe(persistCallsBeforeSync);
  });

  it('aborts persistence and notifies onPersistError when a locale chunk fails to load', async () => {
    const env = installMiniDom();
    cleanups.push(env.cleanup);

    const chunkError = new Error('ChunkLoadError: de bundle unavailable');
    setLocaleLoaderForTests((locale) => {
      if (locale === 'de') {
        return Promise.reject(chunkError);
      }
      return Promise.resolve(ALL_BUNDLES[locale]);
    });

    const onPersist = vi.fn(async (next: UiLanguage) =>
      next === 'system' ? ('en' as ResolvedLanguage) : next,
    );
    const onPersistError = vi.fn();

    let capturedApi!: ReturnType<typeof useI18n>;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    cleanups.push(() => {
      act(() => root.unmount());
    });

    act(() => {
      root.render(
        <LocaleProvider
          initialLocale="en"
          initialPreference="en"
          onPersistLanguage={onPersist}
          onPersistError={onPersistError}
        >
          <LocaleProbe onSnapshot={(api) => (capturedApi = api)} />
        </LocaleProvider>,
      );
    });

    let returned!: ResolvedLanguage;
    await act(async () => {
      returned = await capturedApi.setLanguage('de');
    });

    expect(returned).toBe('en');
    expect(capturedApi.locale).toBe('en');
    expect(capturedApi.loadingLocale).toBeNull();
    expect(onPersist).not.toHaveBeenCalled();
    expect(onPersistError).toHaveBeenCalledTimes(1);
    expect(onPersistError).toHaveBeenCalledWith(chunkError);
    expect(readStoredLanguage(window.localStorage)).toBeNull();
    expect(container.textContent).toContain('Overview');
  });

  it('hydrates locale-store before first render so SidebarBrandHeader and AppErrorBoundary emit zero bare keys', async () => {
    const env = installMiniDom({ storageInit: { [LANGUAGE_STORAGE_KEY]: 'fr' } });
    cleanups.push(env.cleanup);

    // Simulate cold-start browser state with empty store and empty bundle cache.
    resetLocaleLoaderForTests();
    setActiveLocaleState('system', 'en', EMPTY_LOCALE_BUNDLE, { hydrated: false });
    setLocaleLoaderForTests((locale) => Promise.resolve(ALL_BUNDLES[locale]));

    await hydrateBootLocale(window.localStorage, { languages: ['fr-FR'] });

    // Mount-time throw caught by AppErrorBoundary outside LocaleProvider must show localized French copy.
    const consoleErr = vi.spyOn(console, 'error').mockImplementation(() => {});
    cleanups.push(() => consoleErr.mockRestore());

    const errContainer = env.doc.createElement('div');
    env.doc.body.appendChild(errContainer);
    const errRoot = createRoot(errContainer as unknown as HTMLElement);
    cleanups.push(() => {
      act(() => errRoot.unmount());
    });

    act(() => {
      errRoot.render(
        <AppErrorBoundary>
          <ColdBootBoom />
        </AppErrorBoundary>,
      );
    });

    expect(errContainer.textContent).toContain(frBundle.messages['errorBoundary.appTitle']);
    expect(errContainer.textContent).not.toContain('errorBoundary.appTitle');
    expect(errContainer.textContent).not.toContain('errorBoundary.reload');

    // SidebarBrandHeader must render localized text on frame 1 and update reactively on language switch.
    let capturedApi!: ReturnType<typeof useI18n>;
    const headerContainer = env.doc.createElement('div');
    env.doc.body.appendChild(headerContainer);
    const headerRoot = createRoot(headerContainer as unknown as HTMLElement);
    cleanups.push(() => {
      act(() => headerRoot.unmount());
    });

    act(() => {
      headerRoot.render(
        <LocaleProvider persist={false}>
          <BrandHeaderProbe
            onApi={(api) => {
              capturedApi = api;
            }}
          />
        </LocaleProvider>,
      );
    });

    expect(headerContainer.textContent).toContain(frBundle.messages['shell.brand.connecting']);
    expect(headerContainer.textContent).not.toContain('shell.brand.connecting');

    await act(async () => {
      await capturedApi.setLanguage('de');
    });

    expect(headerContainer.textContent).toContain(deBundle.messages['shell.brand.connecting']);
    expect(headerContainer.textContent).not.toContain(frBundle.messages['shell.brand.connecting']);
  });

  it('ignores delayed SSE locale_changed echo during rapid A -> B switch and still fires onPersistError for B', async () => {
    const env = installMiniDom();
    cleanups.push(env.cleanup);
    registerLocaleBundle('de', deBundle);
    registerLocaleBundle('ja', jaBundle);
    registerLocaleBundle('fr', frBundle);
    setLocaleLoaderForTests((locale) => Promise.resolve(ALL_BUNDLES[locale]));

    let resolveDePersist!: (val: ResolvedLanguage | null) => void;
    let rejectJaPersist!: (err: unknown) => void;
    const onPersist = vi.fn((next: UiLanguage) => {
      if (next === 'de') {
        return new Promise<ResolvedLanguage | null>((resolve) => {
          resolveDePersist = resolve;
        });
      }
      return new Promise<ResolvedLanguage | null>((_resolve, reject) => {
        rejectJaPersist = reject;
      });
    });
    const onPersistError = vi.fn();

    let capturedApi!: ReturnType<typeof useI18n>;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    cleanups.push(() => {
      act(() => root.unmount());
    });

    act(() => {
      root.render(
        <LocaleProvider
          initialLocale="en"
          initialPreference="en"
          onPersistLanguage={onPersist}
          onPersistError={onPersistError}
        >
          <LocaleProbe onSnapshot={(api) => (capturedApi = api)} />
        </LocaleProvider>,
      );
    });

    const epochBefore = getLocalIntentEpoch();
    let dePromise!: Promise<ResolvedLanguage>;
    let jaPromise!: Promise<ResolvedLanguage>;
    await act(async () => {
      dePromise = capturedApi.setLanguage('de');
      await Promise.resolve();
      jaPromise = capturedApi.setLanguage('ja');
      await Promise.resolve();
    });

    expect(getLocalIntentEpoch()).toBe(epochBefore + 2);
    expect(hasPendingLocalLanguageWrite()).toBe(true);
    expect(capturedApi.locale).toBe('ja');

    // A settles and emits delayed SSE echo while B is still persisting: UI and reqSeq must remain intact.
    await act(async () => {
      resolveDePersist('de');
      await dePromise;
      await capturedApi.syncFromServer('de', 'de');
    });
    expect(capturedApi.locale).toBe('ja');
    expect(readStoredLanguage(window.localStorage)).toEqual({ preference: 'ja', resolved: 'ja' });
    expect(hasPendingLocalLanguageWrite()).toBe(true);

    const persistFailure = new Error('PUT /settings 500');
    await act(async () => {
      rejectJaPersist(persistFailure);
      await jaPromise;
    });

    expect(hasPendingLocalLanguageWrite()).toBe(false);
    expect(onPersistError).toHaveBeenCalledTimes(1);
    expect(onPersistError).toHaveBeenCalledWith(persistFailure);

    // Server sync works again once no local write is in flight and does not advance localIntentEpoch.
    const epochAfterSwitch = getLocalIntentEpoch();
    await act(async () => {
      await capturedApi.syncFromServer('fr', 'fr');
    });
    expect(capturedApi.locale).toBe('fr');
    expect(getLocalIntentEpoch()).toBe(epochAfterSwitch);
  });
});
