(() => {
  try {
    const root = document.documentElement;
    const mode = localStorage.getItem('zevan_theme_mode') || 'system';
    const isDark =
      mode === 'dark' ||
      (mode !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    root.classList.toggle('dark', isDark);
    root.style.colorScheme = isDark ? 'dark' : 'light';

    const rawSizeStr = localStorage.getItem('zevan_font_size');
    const rawSize = rawSizeStr ? Number(rawSizeStr) : Number.NaN;
    const fontSize = Number.isFinite(rawSize)
      ? Math.min(20, Math.max(12, Math.round(rawSize)))
      : 14;
    const rootPx = `${((fontSize / 13) * 16).toFixed(4)}px`;
    root.style.setProperty('--zv-root-size', rootPx);

    const hasOwn = (obj, key) => typeof key === 'string' && Object.hasOwn(obj, key);
    const LATIN_STACK =
      '"Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif';
    const FONT_STACKS = {
      en: LATIN_STACK,
      de: LATIN_STACK,
      fr: LATIN_STACK,
      es: LATIN_STACK,
      'zh-CN': '"Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", sans-serif',
      'zh-TW': '"Microsoft JhengHei UI", "PingFang TC", "Noto Sans CJK TC", sans-serif',
      ja: '"Yu Gothic UI", "Hiragino Sans", "Noto Sans CJK JP", sans-serif',
      ko: '"Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans CJK KR", sans-serif',
    };
    const SUPPORTED = {
      en: true,
      'zh-CN': true,
      'zh-TW': true,
      ja: true,
      ko: true,
      de: true,
      fr: true,
      es: true,
    };
    const PRIMARY_SUPPORTED = {
      en: true,
      zh: true,
      ja: true,
      ko: true,
      de: true,
      fr: true,
      es: true,
    };

    const parseSubtags = (raw) => {
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (!trimmed) return [];
      const base = (trimmed.split(/[.@]/)[0] || '').trim();
      if (!base) return [];
      const norm = base.replace(/_/g, '-').toLowerCase();
      if (norm === 'c' || norm === 'posix') return [];
      return norm.split('-').filter(Boolean);
    };

    const normalizeLocale = (raw) => {
      const subtags = parseSubtags(raw);
      const primary = subtags[0];
      if (!primary) return 'en';
      if (primary === 'zh') {
        for (let i = 1; i < subtags.length; i += 1) {
          const t = subtags[i];
          if (t === 'hant' || t === 'tw' || t === 'hk' || t === 'mo') return 'zh-TW';
        }
        return 'zh-CN';
      }
      if (
        primary === 'ja' ||
        primary === 'ko' ||
        primary === 'de' ||
        primary === 'fr' ||
        primary === 'es' ||
        primary === 'en'
      ) {
        return primary;
      }
      return 'en';
    };

    const detectBrowserLocale = () => {
      const nav = typeof navigator !== 'undefined' ? navigator : null;
      if (!nav) return 'en';
      const list = [];
      if (Array.isArray(nav.languages)) {
        for (let i = 0; i < nav.languages.length; i += 1) {
          if (typeof nav.languages[i] === 'string' && nav.languages[i].trim()) {
            list.push(nav.languages[i]);
          }
        }
      }
      if (typeof nav.language === 'string' && nav.language.trim()) {
        list.push(nav.language);
      }
      for (let i = 0; i < list.length; i += 1) {
        const subtags = parseSubtags(list[i]);
        if (subtags[0] && hasOwn(PRIMARY_SUPPORTED, subtags[0])) {
          return normalizeLocale(list[i]);
        }
      }
      return 'en';
    };

    let resolvedLocale = '';
    const storedLangRaw = localStorage.getItem('zevan:language');
    if (storedLangRaw) {
      const trimmedLang = storedLangRaw.trim();
      if (hasOwn(SUPPORTED, trimmedLang)) {
        resolvedLocale = trimmedLang;
      } else if (trimmedLang === 'system') {
        resolvedLocale = detectBrowserLocale();
      } else {
        try {
          const parsed = JSON.parse(trimmedLang);
          if (parsed && typeof parsed === 'object') {
            if (parsed.preference === 'system') {
              resolvedLocale = hasOwn(SUPPORTED, parsed.resolved)
                ? parsed.resolved
                : detectBrowserLocale();
            } else if (hasOwn(SUPPORTED, parsed.preference)) {
              resolvedLocale = parsed.preference;
            }
          }
        } catch {}
      }
    }
    if (!resolvedLocale) {
      resolvedLocale = detectBrowserLocale();
    }

    if (typeof root.setAttribute === 'function') {
      root.setAttribute('lang', resolvedLocale);
    }
    try {
      root.lang = resolvedLocale;
    } catch {}

    const defaultStack = hasOwn(FONT_STACKS, resolvedLocale)
      ? FONT_STACKS[resolvedLocale]
      : LATIN_STACK;
    const custom = (localStorage.getItem('zevan_custom_font') || '')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip control and CSS escape characters from font names
      .replace(/["';\\{}(),\r\n\u0000-\u001f\u007f]/g, '')
      .trim();
    const family = custom ? `"${custom}", ${defaultStack}` : defaultStack;
    root.style.setProperty('--zv-font-sans', family);

    const collapsed = localStorage.getItem('zevan_sidebar_collapsed') === '1';
    root.style.setProperty('--zv-sidebar-width', collapsed ? '56px' : '244px');
  } catch {}
})();
