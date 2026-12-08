import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LanguageSelect } from '@/components/language-select';
import { buildLanguageCommandItems } from '@/lib/app-commands';
import { searchCommands } from '@/lib/command-search';
import { LocaleProvider, useI18n } from '@/lib/i18n';
import {
  LANGUAGE_STORAGE_KEY,
  type ResolvedLanguage,
  readStoredLanguage,
  type UiLanguage,
} from '@/lib/locale-core';
import deBundle from '@/locales/de';
import { enBundle } from '@/locales/en';
import esBundle from '@/locales/es';
import frBundle from '@/locales/fr';
import jaBundle from '@/locales/ja';
import koBundle from '@/locales/ko';
import { registerLocaleBundle } from '@/locales/loader';
import type { MessageKey } from '@/locales/types';
import zhCnBundle from '@/locales/zh-CN';
import zhTwBundle from '@/locales/zh-TW';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

function findElements(root: MiniElement, predicate: (el: MiniElement) => boolean): MiniElement[] {
  const out: MiniElement[] = [];
  const visit = (node: MiniElement) => {
    if (predicate(node)) out.push(node);
    for (const child of node.children) {
      visit(child);
    }
  };
  visit(root);
  return out;
}

function registerAllBundles(): void {
  registerLocaleBundle('zh-CN', zhCnBundle);
  registerLocaleBundle('zh-TW', zhTwBundle);
  registerLocaleBundle('ja', jaBundle);
  registerLocaleBundle('ko', koBundle);
  registerLocaleBundle('de', deBundle);
  registerLocaleBundle('fr', frBundle);
  registerLocaleBundle('es', esBundle);
}

function LanguageSelectHarness() {
  const { t, locale, preference } = useI18n();
  return (
    <section data-testid="clipped-card" className="overflow-hidden">
      <span data-testid="state">{`${preference}|${locale}|${t('settings.appearance.title')}`}</span>
      <LanguageSelect />
    </section>
  );
}

describe('LanguageSelect dropdown interactions and atomic persistence', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('renders localized Follow System + divider + 8 native options and persists selection', async () => {
    registerAllBundles();
    const env = installMiniDom();
    cleanups.push(env.cleanup);

    const persisted: UiLanguage[] = [];
    const onPersistLanguage = vi.fn(async (next: UiLanguage): Promise<ResolvedLanguage> => {
      persisted.push(next);
      return next === 'system' ? 'en' : next;
    });

    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    cleanups.push(() => {
      act(() => root.unmount());
    });

    act(() => {
      root.render(
        <LocaleProvider
          initialPreference="zh-CN"
          initialLocale="zh-CN"
          onPersistLanguage={onPersistLanguage}
        >
          <LanguageSelectHarness />
        </LocaleProvider>,
      );
    });

    expect(container.textContent).toContain('zh-CN|zh-CN|外观偏好');

    const trigger = findElements(
      container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === '选择界面语言',
    )[0];
    expect(trigger).toBeDefined();

    // Open dropdown and inspect portal placement outside overflow-hidden card, option order, and separator.
    act(() => {
      trigger.dispatchEvent({ type: 'click', bubbles: true });
    });

    const clippedCard = findElements(
      container,
      (el) => el.getAttribute('data-testid') === 'clipped-card',
    )[0];
    expect(clippedCard).toBeDefined();
    expect(findElements(clippedCard, (el) => el.getAttribute('role') === 'listbox')).toHaveLength(
      0,
    );
    const listboxes = findElements(env.doc.body, (el) => el.getAttribute('role') === 'listbox');
    expect(listboxes).toHaveLength(1);
    expect(listboxes[0]?.className).toContain('overflow-y-auto');

    const separators = findElements(env.doc.body, (el) => el.getAttribute('role') === 'separator');
    expect(separators.length).toBeGreaterThanOrEqual(1);

    const options = findElements(env.doc.body, (el) => el.getAttribute('role') === 'option');
    expect(options.map((el) => el.textContent.trim())).toEqual([
      '跟随系统',
      'English',
      '简体中文',
      '繁體中文',
      '日本語',
      '한국어',
      'Deutsch',
      'Français',
      'Español',
    ]);

    // Select German -> UI switches atomically, localStorage and persistence callback update.
    const germanOption = options.find((el) => el.textContent.trim() === 'Deutsch');
    expect(germanOption).toBeDefined();
    await act(async () => {
      germanOption?.dispatchEvent({ type: 'click', bubbles: true });
      await Promise.resolve();
    });

    expect(persisted).toEqual(['de']);
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBeTruthy();
    expect(readStoredLanguage(window.localStorage)).toEqual({ preference: 'de', resolved: 'de' });
    expect(container.textContent).toContain('de|de|Erscheinungsbild');
    expect(env.doc.documentElement.getAttribute('lang')).toBe('de');
  });
});

describe('Ctrl+K command palette Interface Language group', () => {
  it('builds 9 language commands and matches native, current-language, English, and BCP-47 queries', () => {
    const selected: UiLanguage[] = [];
    const t = (key: MessageKey) => enBundle.messages[key];
    const items = buildLanguageCommandItems({
      t,
      locale: 'en',
      languagePreference: 'en',
      onSelectLanguage: (next) => selected.push(next),
    });

    expect(items).toHaveLength(9);
    expect(items.every((item) => item.group === 'Interface Language')).toBe(true);
    expect(items.map((item) => item.id)).toEqual([
      'lang-system',
      'lang-en',
      'lang-zh-CN',
      'lang-zh-TW',
      'lang-ja',
      'lang-ko',
      'lang-de',
      'lang-fr',
      'lang-es',
    ]);
    expect(items[1]?.badge).toBeDefined();
    expect(items[2]?.badge).toBeUndefined();

    // Multilingual search coverage across native names, English names, and BCP-47 tags.
    expect(searchCommands(items, 'deutsch')[0]?.id).toBe('lang-de');
    expect(searchCommands(items, 'german')[0]?.id).toBe('lang-de');
    expect(searchCommands(items, 'de').some((c) => c.id === 'lang-de')).toBe(true);
    expect(searchCommands(items, '日本語')[0]?.id).toBe('lang-ja');
    expect(searchCommands(items, 'japanese')[0]?.id).toBe('lang-ja');
    expect(searchCommands(items, 'ja').some((c) => c.id === 'lang-ja')).toBe(true);
    expect(searchCommands(items, '한국어')[0]?.id).toBe('lang-ko');
    expect(searchCommands(items, '中文').some((c) => c.id === 'lang-zh-CN')).toBe(true);
    expect(searchCommands(items, 'français')[0]?.id).toBe('lang-fr');
    expect(searchCommands(items, 'español')[0]?.id).toBe('lang-es');

    // Selecting a command invokes onSelectLanguage with the target UiLanguage.
    items.find((item) => item.id === 'lang-ja')?.onSelect();
    expect(selected).toEqual(['ja']);
  });
});
