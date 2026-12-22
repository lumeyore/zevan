(() => {
  try {
    const r = document.documentElement,
      st = r.style,
      sp = (k, v) => st.setProperty(k, v),
      g = (k) => localStorage.getItem(k) || '',
      m = g('zevan_theme_mode') || 'system',
      d =
        m === 'dark' ||
        (m !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches),
      rp = g('zevan-palette'),
      pal = rp === 'teal' || rp === 'ocean' || rp === 'indigo' ? rp : 'mono';
    r.classList.toggle('dark', d);
    r.setAttribute('data-palette', pal);
    st.colorScheme = d ? 'dark' : 'light';
    st.backgroundColor = d ? '#23252a' : '#f8f9fd';
    const n = Number(g('zevan_font_size')),
      sz = Number.isFinite(n) && n > 0 ? Math.min(20, Math.max(12, Math.round(n))) : 14;
    sp('--zv-root-size', `${((sz / 13) * 16).toFixed(4)}px`);
    const h = (o, k) => typeof k === 'string' && Object.hasOwn(o, k),
      L =
        '"Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif',
      S = {
        en: L,
        de: L,
        fr: L,
        es: L,
        'zh-CN':
          '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", sans-serif',
        'zh-TW':
          '"Segoe UI Variable Text", "Segoe UI", "Microsoft JhengHei UI", "PingFang TC", "Noto Sans CJK TC", sans-serif',
        ja: '"Segoe UI Variable Text", "Segoe UI", "Yu Gothic UI", "Hiragino Sans", "Noto Sans CJK JP", sans-serif',
        ko: '"Segoe UI Variable Text", "Segoe UI", "Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans CJK KR", sans-serif',
      },
      nl = (v) => {
        const s = (typeof v === 'string' ? v.split(/[.@]/)[0].trim() : '')
            .replace(/_/g, '-')
            .toLowerCase(),
          a = !s || s === 'c' || s === 'posix' ? [] : s.split('-').filter(Boolean),
          p = a[0];
        if (!p) return null;
        if (p === 'zh') return a.some((t) => /^(hant|tw|hk|mo)$/.test(t)) ? 'zh-TW' : 'zh-CN';
        return h(S, p) ? p : null;
      },
      dl = () => {
        const nv = typeof navigator !== 'undefined' ? navigator : null;
        if (!nv) return 'en';
        for (const x of [...(Array.isArray(nv.languages) ? nv.languages : []), nv.language]) {
          const f = nl(x);
          if (f) return f;
        }
        return 'en';
      };
    let loc = '';
    const rl = g('zevan:language').trim();
    if (h(S, rl)) loc = rl;
    else if (rl === 'system') loc = dl();
    else if (rl) {
      try {
        const p = JSON.parse(rl);
        if (p && typeof p === 'object') {
          if (p.preference === 'system') loc = h(S, p.resolved) ? p.resolved : dl();
          else if (h(S, p.preference)) loc = p.preference;
        }
      } catch {}
    }
    loc ||= dl();
    r.setAttribute?.('lang', loc);
    try {
      r.lang = loc;
    } catch {}
    const b = h(S, loc) ? S[loc] : L,
      c = g('zevan_custom_font')
        // biome-ignore lint/suspicious/noControlCharactersInRegex: strip control and CSS escape characters from custom font names
        .replace(/["';\\{}(),\r\n\u0000-\u001f\u007f]/g, '')
        .trim();
    sp('--zv-font-sans', c ? `"${c}", ${b}` : b);
    sp('--zv-sidebar-width', g('zevan_sidebar_collapsed') === '1' ? '56px' : '216px');
  } catch {}
})();
