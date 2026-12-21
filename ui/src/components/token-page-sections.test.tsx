import { act, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LazyRoutingRuleSection } from '@/components/token-page-sections';
import { LocaleProvider } from '@/lib/i18n';
import type { ResolvedLanguage } from '@/lib/locale-core';
import { appToast } from '@/lib/toast';
import deBundle from '@/locales/de';
import { enBundle } from '@/locales/en';
import esBundle from '@/locales/es';
import frBundle from '@/locales/fr';
import jaBundle from '@/locales/ja';
import koBundle from '@/locales/ko';
import { registerLocaleBundle } from '@/locales/loader';
import type { LocaleBundle } from '@/locales/types';
import zhCnBundle from '@/locales/zh-CN';
import zhTwBundle from '@/locales/zh-TW';
import { installMiniDom } from '@/test-utils/mini-dom';

vi.mock('@/components/motion/text-morph', () => ({
  TextMorph: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

function decodeHtmlEntities(html: string): string {
  return html
    .replaceAll('&#x27;', "'")
    .replaceAll('&#39;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

const LOCALE_BUNDLES: Record<ResolvedLanguage, LocaleBundle> = {
  en: enBundle,
  'zh-CN': zhCnBundle,
  'zh-TW': zhTwBundle,
  ja: jaBundle,
  ko: koBundle,
  de: deBundle,
  fr: frBundle,
  es: esBundle,
};

describe('LazyRoutingRuleSection', () => {
  let cleanupDom: (() => void) | null = null;
  let originalClipboardDescriptor: PropertyDescriptor | undefined;
  let hasPatchedClipboard = false;

  afterEach(() => {
    vi.restoreAllMocks();
    if (hasPatchedClipboard) {
      if (originalClipboardDescriptor) {
        Object.defineProperty(globalThis.navigator, 'clipboard', originalClipboardDescriptor);
      } else {
        Reflect.deleteProperty(globalThis.navigator, 'clipboard');
      }
      originalClipboardDescriptor = undefined;
      hasPatchedClipboard = false;
    }
    cleanupDom?.();
    cleanupDom = null;
  });

  it('renders localized rule header, subtitle, and aligned snippet across all 8 locales', () => {
    for (const [locale, bundle] of Object.entries(LOCALE_BUNDLES) as Array<
      [ResolvedLanguage, LocaleBundle]
    >) {
      registerLocaleBundle(locale, bundle);
      const html = renderToStaticMarkup(
        <LocaleProvider initialLocale={locale} initialPreference={locale} persist={false}>
          <Provider delay={0}>
            <LazyRoutingRuleSection defaultOpen />
          </Provider>
        </LocaleProvider>,
      );

      const expectedTitle = bundle.messages['tokens.lazyRule.title'];
      const expectedDesc = bundle.messages['tokens.lazyRule.desc'];
      const expectedSnippetTitle = bundle.messages['tokens.lazyRule.snippetTitle'];
      const expectedSnippet = bundle.messages['tokens.lazyRule.snippet'];
      const decoded = decodeHtmlEntities(html);

      expect(decoded, `${locale} title`).toContain(expectedTitle);
      expect(decoded, `${locale} tip aria`).toContain(bundle.messages['tokens.lazyRule.tipAria']);
      expect(decoded, `${locale} snippet title`).toContain(expectedSnippetTitle);
      expect(decoded, `${locale} no duplicate desc`).not.toContain(expectedDesc);
      expect(decoded, `${locale} snippet`).toContain(expectedSnippet);
      expect(decoded, `${locale} zevan__use_project`).toContain('zevan__use_project');
      expect(decoded, `${locale} zevan__call_tool`).toContain('zevan__call_tool');
    }
  });

  it('toggles open state and copies the active locale rule snippet without toggling', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;

    const writeText = vi.fn(async () => {});
    originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
      globalThis.navigator,
      'clipboard',
    );
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    hasPatchedClipboard = true;
    const toastSuccess = vi.spyOn(appToast, 'success').mockImplementation(() => {});

    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <Provider delay={0}>
              <LazyRoutingRuleSection />
            </Provider>
          </LocaleProvider>,
        );
      });

      const headerToggle = host.findFirst(
        (el) => el.getAttribute('role') === 'button' && el.getAttribute('aria-expanded') !== null,
      );
      expect(headerToggle?.getAttribute('aria-expanded')).toBe('false');
      expect(host.textContent).not.toContain(enBundle.messages['tokens.lazyRule.desc']);

      const copyBtn = host.findFirst(
        (el) =>
          el.tagName === 'BUTTON' &&
          el.textContent.includes(enBundle.messages['tokens.lazyRule.copyRule']),
      );
      expect(copyBtn).not.toBeNull();

      await act(async () => {
        copyBtn?.click();
        await Promise.resolve();
      });

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(enBundle.messages['tokens.lazyRule.snippet']);
      expect(toastSuccess).toHaveBeenCalledWith(enBundle.messages['tokens.lazyRule.copiedToast']);
      expect(headerToggle?.getAttribute('aria-expanded')).toBe('false');

      await act(async () => {
        headerToggle?.click();
      });

      expect(headerToggle?.getAttribute('aria-expanded')).toBe('true');
      expect(host.textContent).toContain(enBundle.messages['tokens.lazyRule.snippetTitle']);
      expect(host.textContent).not.toContain(enBundle.messages['tokens.lazyRule.desc']);
      expect(host.textContent).toContain(enBundle.messages['tokens.lazyRule.snippet']);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
