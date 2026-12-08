import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { type ResolvedLanguage, resolveBootLocale } from '@/lib/locale-core';
import { buildLocaleFontStack, getDefaultFontStackForLocale } from '@/lib/locale-fonts';
import { useActiveLocaleSnapshot } from '@/lib/locale-store';

export type ThemeMode = 'system' | 'light' | 'dark';

export interface ThemeTransitionOrigin {
  x: number;
  y: number;
}

export const DEFAULT_FONT_SIZE = 14;
export const MIN_FONT_SIZE = 12;
export const MAX_FONT_SIZE = 20;

export const DEFAULT_FONT_STACK = getDefaultFontStackForLocale('en');

interface ThemeContextValue {
  mode: ThemeMode;
  resolved: 'light' | 'dark';
  setMode: (mode: ThemeMode, origin?: ThemeTransitionOrigin) => void;
  customFont: string;
  setCustomFont: (font: string) => void;
  fontSize: number;
  setFontSize: (size: number) => void;
  resetTypography: () => void;
}

const STORAGE_THEME_KEY = 'zevan_theme_mode';
const STORAGE_CUSTOM_FONT_KEY = 'zevan_custom_font';
const STORAGE_FONT_SIZE_KEY = 'zevan_font_size';

const ThemeContext = createContext<ThemeContextValue>({
  mode: 'system',
  resolved: 'light',
  setMode: () => {},
  customFont: '',
  setCustomFont: () => {},
  fontSize: DEFAULT_FONT_SIZE,
  setFontSize: () => {},
  resetTypography: () => {},
});

function getSystemTheme(): 'light' | 'dark' {
  if (typeof window === 'undefined') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function clampFontSize(val: number): number {
  if (!Number.isFinite(val)) return DEFAULT_FONT_SIZE;
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(val)));
}

function applyResolvedThemeDom(nextResolved: 'light' | 'dark') {
  const root = document.documentElement;
  root.classList.toggle('dark', nextResolved === 'dark');
  root.style.colorScheme = nextResolved;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip control and CSS escape characters from custom font names
const UNSAFE_CUSTOM_FONT_CHARS_RE = /["';\\{}(),\r\n\u0000-\u001f\u007f]/g;

/** Removes unsafe control and CSS delimiter characters from a custom font name. */
export function sanitizeCustomFontName(raw: string): string {
  return raw.replace(UNSAFE_CUSTOM_FONT_CHARS_RE, '').trim();
}

/** Returns the default system sans-serif CSS font stack for the specified locale. */
export function getDefaultFontStack(locale: ResolvedLanguage = 'en'): string {
  return getDefaultFontStackForLocale(locale);
}

/** Builds a CSS font stack with an optional sanitized custom font ahead of the locale default stack. */
export function buildFontStack(customFont: string, locale: ResolvedLanguage = 'en'): string {
  return buildLocaleFontStack(customFont, locale, sanitizeCustomFontName);
}

function applyTypographyDom(customFont: string, size: number, locale: ResolvedLanguage) {
  const root = document.documentElement;
  const clamped = clampFontSize(size);
  // Base body size is 0.8125rem (13/16 rem), so root px scales as (targetPx / 13) * 16px.
  const rootPx = `${((clamped / 13) * 16).toFixed(4)}px`;
  root.style.setProperty('--zv-root-size', rootPx);
  root.style.setProperty('--zv-font-sans', buildFontStack(customFont, locale));
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem(STORAGE_THEME_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    return 'system';
  });

  const [customFont, setCustomFontState] = useState<string>(() =>
    sanitizeCustomFontName(localStorage.getItem(STORAGE_CUSTOM_FONT_KEY) || ''),
  );

  const [fontSize, setFontSizeState] = useState<number>(() => {
    const saved = localStorage.getItem(STORAGE_FONT_SIZE_KEY);
    if (!saved) return DEFAULT_FONT_SIZE;
    return clampFontSize(Number(saved));
  });

  const [systemTheme, setSystemTheme] = useState<'light' | 'dark'>(getSystemTheme);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (ev: MediaQueryListEvent) => {
      setSystemTheme(ev.matches ? 'dark' : 'light');
    };
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  const resolved = mode === 'system' ? systemTheme : mode;

  useEffect(() => {
    applyResolvedThemeDom(resolved);
  }, [resolved]);

  const localeSnapshot = useActiveLocaleSnapshot();
  const effectiveLocale = localeSnapshot.hydrated
    ? localeSnapshot.resolved
    : resolveBootLocale().resolved;

  useEffect(() => {
    applyTypographyDom(customFont, fontSize, effectiveLocale);
  }, [customFont, fontSize, effectiveLocale]);

  const setMode = useCallback(
    (next: ThemeMode, origin?: ThemeTransitionOrigin) => {
      localStorage.setItem(STORAGE_THEME_KEY, next);
      const nextResolved = next === 'system' ? getSystemTheme() : next;

      if (nextResolved === resolved) {
        setModeState(next);
        return;
      }

      const root = document.documentElement;
      const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const startVT = (
        document as unknown as {
          startViewTransition?: (cb: () => void) => {
            ready: Promise<void>;
            finished: Promise<void>;
          };
        }
      ).startViewTransition;

      // Freeze global CSS transitions during switch so colors update synchronously
      root.classList.add('theme-switching');

      if (!prefersReduced && typeof startVT === 'function') {
        const x = origin?.x ?? window.innerWidth / 2;
        const y = origin?.y ?? window.innerHeight / 2;
        const maxRadius = Math.hypot(
          Math.max(x, window.innerWidth - x),
          Math.max(y, window.innerHeight - y),
        );

        const transition = startVT.call(document, () => {
          flushSync(() => {
            setModeState(next);
          });
          applyResolvedThemeDom(nextResolved);
        });

        transition.ready
          .then(() => {
            root.animate(
              {
                clipPath: [
                  `circle(0px at ${x}px ${y}px)`,
                  `circle(${maxRadius}px at ${x}px ${y}px)`,
                ],
              },
              {
                duration: 420,
                easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
                pseudoElement: '::view-transition-new(root)',
              },
            );
          })
          .catch(() => {});

        transition.finished
          .finally(() => {
            root.classList.remove('theme-switching');
          })
          .catch(() => {});
        return;
      }

      flushSync(() => {
        setModeState(next);
      });
      applyResolvedThemeDom(nextResolved);
      void root.offsetHeight;
      requestAnimationFrame(() => {
        root.classList.remove('theme-switching');
      });
    },
    [resolved],
  );

  const setCustomFont = useCallback((font: string) => {
    const clean = sanitizeCustomFontName(font);
    if (!clean) {
      localStorage.removeItem(STORAGE_CUSTOM_FONT_KEY);
      setCustomFontState('');
      return;
    }
    localStorage.setItem(STORAGE_CUSTOM_FONT_KEY, clean);
    setCustomFontState(clean);
  }, []);

  const setFontSize = useCallback((size: number) => {
    const clamped = clampFontSize(size);
    localStorage.setItem(STORAGE_FONT_SIZE_KEY, String(clamped));
    setFontSizeState(clamped);
  }, []);

  const resetTypography = useCallback(() => {
    localStorage.removeItem(STORAGE_CUSTOM_FONT_KEY);
    localStorage.setItem(STORAGE_FONT_SIZE_KEY, String(DEFAULT_FONT_SIZE));
    setCustomFontState('');
    setFontSizeState(DEFAULT_FONT_SIZE);
  }, []);

  return (
    <ThemeContext.Provider
      value={{
        mode,
        resolved,
        setMode,
        customFont,
        setCustomFont,
        fontSize,
        setFontSize,
        resetTypography,
      }}
    >
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  return useContext(ThemeContext);
}
