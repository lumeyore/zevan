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

    const defaultStack =
      '"Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", -apple-system, BlinkMacSystemFont, sans-serif';
    const custom = (localStorage.getItem('zevan_custom_font') || '')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: 剔除字体名中的控制字符与转义字符
      .replace(/["';\\{}(),\r\n\u0000-\u001f\u007f]/g, '')
      .trim();
    const family = custom
      ? `"${custom}", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif`
      : defaultStack;
    root.style.setProperty('--zv-font-sans', family);

    const collapsed = localStorage.getItem('zevan_sidebar_collapsed') === '1';
    root.style.setProperty('--zv-sidebar-width', collapsed ? '56px' : '244px');
  } catch {}
})();
