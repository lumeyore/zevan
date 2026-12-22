import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { type ResolvedLanguage, resolveBootLocale } from '@/lib/locale-core';
import { buildLocaleFontStack, getDefaultFontStackForLocale } from '@/lib/locale-fonts';
import { useActiveLocaleSnapshot } from '@/lib/locale-store';
import { isTauriDesktop, syncDesktopThemeMode, syncWindowThemeAppearance } from '@/lib/tauri';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ThemePalette = 'mono' | 'teal' | 'ocean' | 'indigo';
export const THEME_PALETTES: readonly ThemePalette[] = ['mono', 'teal', 'ocean', 'indigo'] as const;
export const DEFAULT_THEME_PALETTE: ThemePalette = 'mono';
export const STORAGE_PALETTE_KEY = 'zevan-palette';
export const LIGHT_FRAME_BG = '#f8f9fd';
export const DARK_FRAME_BG = '#23252a';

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
  palette: ThemePalette;
  setPalette: (palette: ThemePalette) => void;
  customFont: string;
  setCustomFont: (font: string) => void;
  fontSize: number;
  setFontSize: (size: number) => void;
  resetTypography: () => void;
}

const STORAGE_THEME_KEY = 'zevan_theme_mode';
const STORAGE_CUSTOM_FONT_KEY = 'zevan_custom_font';
const STORAGE_FONT_SIZE_KEY = 'zevan_font_size';
const THEME_DWM_SYNC_TIMEOUT_MS = 80;
const THEME_TRANSITION_SAFETY_MS = 1200;

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

function removeStorage(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {}
}

function matchesMedia(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(query).matches;
}

function awaitBoundedAppearanceSync(resolved: 'light' | 'dark'): Promise<void> | undefined {
  if (!isTauriDesktop()) return undefined;
  let timerId: number | null = null;
  const pending = syncWindowThemeAppearance(resolved).catch(() => {});
  return Promise.race([
    pending,
    new Promise<void>((resolve) => {
      timerId = window.setTimeout(resolve, THEME_DWM_SYNC_TIMEOUT_MS);
    }),
  ]).finally(() => {
    if (timerId !== null) {
      window.clearTimeout(timerId);
      timerId = null;
    }
  });
}

/** Normalizes a stored theme palette value to a valid ThemePalette, defaulting to mono */
export function normalizeThemePalette(raw: string | null | undefined): ThemePalette {
  if (raw === 'teal' || raw === 'ocean' || raw === 'indigo' || raw === 'mono') return raw;
  return DEFAULT_THEME_PALETTE;
}

function applyPaletteDom(nextPalette: ThemePalette) {
  document.documentElement.setAttribute('data-palette', nextPalette);
}

const ThemeContext = createContext<ThemeContextValue>({
  mode: 'system',
  resolved: 'light',
  setMode: () => {},
  palette: DEFAULT_THEME_PALETTE,
  setPalette: () => {},
  customFont: '',
  setCustomFont: () => {},
  fontSize: DEFAULT_FONT_SIZE,
  setFontSize: () => {},
  resetTypography: () => {},
});

function getSystemTheme(): 'light' | 'dark' {
  return matchesMedia('(prefers-color-scheme: dark)') ? 'dark' : 'light';
}

function clampFontSize(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return DEFAULT_FONT_SIZE;
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(val)));
}

function applyResolvedThemeDom(nextResolved: 'light' | 'dark') {
  const root = document.documentElement;
  const body = document.body;
  root.classList.toggle('dark', nextResolved === 'dark');
  root.style.colorScheme = nextResolved;
  root.removeAttribute('data-native-acrylic');
  body?.removeAttribute('data-native-acrylic');
  root.style.backgroundColor = nextResolved === 'dark' ? DARK_FRAME_BG : LIGHT_FRAME_BG;
  if (body) body.style.backgroundColor = '';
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
    const saved = readStorage(STORAGE_THEME_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    return 'system';
  });

  const [palette, setPaletteState] = useState<ThemePalette>(() =>
    normalizeThemePalette(readStorage(STORAGE_PALETTE_KEY)),
  );

  const [customFont, setCustomFontState] = useState<string>(() =>
    sanitizeCustomFontName(readStorage(STORAGE_CUSTOM_FONT_KEY) || ''),
  );

  const [fontSize, setFontSizeState] = useState<number>(() => {
    const saved = readStorage(STORAGE_FONT_SIZE_KEY);
    if (!saved) return DEFAULT_FONT_SIZE;
    return clampFontSize(Number(saved));
  });

  const [systemTheme, setSystemTheme] = useState<'light' | 'dark'>(getSystemTheme);
  const resolved = mode === 'system' ? systemTheme : mode;

  const mountedRef = useRef(true);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const resolvedRef = useRef(resolved);
  resolvedRef.current = resolved;
  const lastSyncedAppearanceRef = useRef<'light' | 'dark' | null>(null);
  const transitionInFlightRef = useRef(false);
  const transitionSeqRef = useRef(0);
  const fallbackRafRef = useRef<number | null>(null);
  const safetyTimerRef = useRef<number | null>(null);
  const pendingSystemOriginRef = useRef<(ThemeTransitionOrigin & { ts: number }) | null>(null);

  const clearPendingTransitionHandles = useCallback(() => {
    if (fallbackRafRef.current !== null) {
      window.cancelAnimationFrame?.(fallbackRafRef.current);
      fallbackRafRef.current = null;
    }
    if (safetyTimerRef.current !== null) {
      window.clearTimeout(safetyTimerRef.current);
      safetyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      transitionSeqRef.current += 1;
      clearPendingTransitionHandles();
      if (transitionInFlightRef.current) {
        transitionInFlightRef.current = false;
        document.documentElement.classList.remove('theme-switching');
      }
    };
  }, [clearPendingTransitionHandles]);

  const runThemeTransition = useCallback(
    (
      applyDom: () => Promise<void> | undefined,
      origin?: ThemeTransitionOrigin,
      onFinished?: () => void,
    ) => {
      const root = document.documentElement;
      const seq = ++transitionSeqRef.current;
      clearPendingTransitionHandles();
      const prefersReduced = matchesMedia('(prefers-reduced-motion: reduce)');
      const startVT = (
        document as unknown as {
          startViewTransition?: (cb: () => Promise<void> | undefined) => {
            ready?: Promise<void>;
            finished?: Promise<void>;
          };
        }
      ).startViewTransition;

      let domApplied = false;
      const safeApplyDom = (): Promise<void> | undefined => {
        domApplied = true;
        try {
          return applyDom();
        } catch {
          return undefined;
        }
      };

      const finish = () => {
        if (transitionSeqRef.current !== seq) return;
        clearPendingTransitionHandles();
        if (!domApplied && mountedRef.current) {
          safeApplyDom();
        }
        transitionInFlightRef.current = false;
        root.classList.remove('theme-switching');
        if (mountedRef.current) {
          onFinished?.();
        }
      };

      // Freeze CSS transitions before snapshot capture so sidebar and panel colors switch in one frame
      root.classList.add('theme-switching');
      transitionInFlightRef.current = true;

      if (!prefersReduced && typeof startVT === 'function') {
        const x = origin?.x ?? window.innerWidth / 2;
        const y = origin?.y ?? window.innerHeight / 2;
        const maxRadius = Math.hypot(
          Math.max(x, window.innerWidth - x),
          Math.max(y, window.innerHeight - y),
        );

        let transition: { ready?: Promise<void>; finished?: Promise<void> } | null = null;
        try {
          transition = startVT.call(document, safeApplyDom);
        } catch {
          transition = null;
        }

        if (transition && typeof transition.finished?.finally === 'function') {
          safetyTimerRef.current = window.setTimeout(finish, THEME_TRANSITION_SAFETY_MS);
          transition.ready
            ?.then(() => {
              if (!mountedRef.current || transitionSeqRef.current !== seq) return;
              if (typeof root.animate !== 'function') return;
              try {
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
                    fill: 'both',
                    pseudoElement: '::view-transition-new(root)',
                  },
                );
              } catch {}
            })
            .catch(() => {});

          transition.finished.finally(finish).catch(() => {});
          return;
        }
      }

      const pending = domApplied ? undefined : safeApplyDom();
      void root.offsetHeight;
      const release = () => {
        if (transitionSeqRef.current !== seq) return;
        if (typeof window.requestAnimationFrame === 'function') {
          fallbackRafRef.current = window.requestAnimationFrame(() => {
            fallbackRafRef.current = null;
            finish();
          });
        } else {
          finish();
        }
      };
      if (pending) {
        void pending.finally(release);
      } else {
        release();
      }
    },
    [clearPendingTransitionHandles],
  );

  const applyAndSyncAppearance = useCallback((nextResolved: 'light' | 'dark') => {
    applyResolvedThemeDom(nextResolved);
    lastSyncedAppearanceRef.current = nextResolved;
    return awaitBoundedAppearanceSync(nextResolved);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (ev: MediaQueryListEvent) => {
      const nextSys: 'light' | 'dark' = ev.matches ? 'dark' : 'light';
      const pending = pendingSystemOriginRef.current;
      pendingSystemOriginRef.current = null;
      if (modeRef.current === 'system' && nextSys !== resolvedRef.current) {
        resolvedRef.current = nextSys;
        const origin = pending && Date.now() - pending.ts < 800 ? pending : undefined;
        runThemeTransition(() => {
          flushSync(() => setSystemTheme(nextSys));
          return applyAndSyncAppearance(nextSys);
        }, origin);
        return;
      }
      setSystemTheme(nextSys);
    };
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, [applyAndSyncAppearance, runThemeTransition]);

  useEffect(() => {
    applyResolvedThemeDom(resolved);
    if (!transitionInFlightRef.current && lastSyncedAppearanceRef.current !== resolved) {
      lastSyncedAppearanceRef.current = resolved;
      void syncWindowThemeAppearance(resolved);
    }
  }, [resolved]);

  useEffect(() => {
    if (!transitionInFlightRef.current) {
      void syncDesktopThemeMode(mode);
    }
  }, [mode]);

  const localeSnapshot = useActiveLocaleSnapshot();
  const effectiveLocale = localeSnapshot.hydrated
    ? localeSnapshot.resolved
    : resolveBootLocale().resolved;

  useEffect(() => {
    applyPaletteDom(palette);
  }, [palette]);

  useEffect(() => {
    applyTypographyDom(customFont, fontSize, effectiveLocale);
  }, [customFont, fontSize, effectiveLocale]);

  const setMode = useCallback(
    (next: ThemeMode, origin?: ThemeTransitionOrigin) => {
      writeStorage(STORAGE_THEME_KEY, next);
      modeRef.current = next;
      const nextResolved = next === 'system' ? getSystemTheme() : next;

      if (nextResolved === resolvedRef.current) {
        if (next === 'system' && origin) {
          pendingSystemOriginRef.current = { x: origin.x, y: origin.y, ts: Date.now() };
        }
        setModeState(next);
        return;
      }

      pendingSystemOriginRef.current = null;
      resolvedRef.current = nextResolved;
      runThemeTransition(
        () => {
          flushSync(() => setModeState(next));
          return applyAndSyncAppearance(nextResolved);
        },
        origin,
        () => {
          void syncDesktopThemeMode(modeRef.current);
        },
      );
    },
    [applyAndSyncAppearance, runThemeTransition],
  );

  const setPalette = useCallback((next: ThemePalette) => {
    const normalized = normalizeThemePalette(next);
    writeStorage(STORAGE_PALETTE_KEY, normalized);
    applyPaletteDom(normalized);
    setPaletteState(normalized);
  }, []);

  const setCustomFont = useCallback((font: string) => {
    const clean = sanitizeCustomFontName(font);
    if (!clean) {
      removeStorage(STORAGE_CUSTOM_FONT_KEY);
      setCustomFontState('');
      return;
    }
    writeStorage(STORAGE_CUSTOM_FONT_KEY, clean);
    setCustomFontState(clean);
  }, []);

  const setFontSize = useCallback((size: number) => {
    const clamped = clampFontSize(size);
    writeStorage(STORAGE_FONT_SIZE_KEY, String(clamped));
    setFontSizeState(clamped);
  }, []);

  const resetTypography = useCallback(() => {
    removeStorage(STORAGE_CUSTOM_FONT_KEY);
    writeStorage(STORAGE_FONT_SIZE_KEY, String(DEFAULT_FONT_SIZE));
    setCustomFontState('');
    setFontSizeState(DEFAULT_FONT_SIZE);
  }, []);

  return (
    <ThemeContext.Provider
      value={{
        mode,
        resolved,
        setMode,
        palette,
        setPalette,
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
