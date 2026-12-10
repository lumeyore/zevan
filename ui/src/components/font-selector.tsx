import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom';
import { CaretDown, Check, MagnifyingGlass, WarningCircle, X } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type React from 'react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getPopoverMotionProps, resolvePopoverTransformOrigin } from '@/components/ui/overlays';
import {
  computeScrollTopForIndex,
  computeVirtualWindow,
  type FontListSource,
  filterSystemFonts,
  findMatchingSystemFont,
  findSelectedFontItemIndex,
  getCachedSystemFonts,
  getDefaultFontLabel,
  loadAvailableSystemFonts,
  localizeBrowserFontOptions,
  matchesDefaultFontQuery,
  resolveFontPreviewStack,
  type SelectableFontItem,
} from '@/lib/fonts';
import { type DismissReason, useDismiss } from '@/lib/hooks/use-dismiss';
import { useI18n } from '@/lib/i18n';
import type { SystemFontOption } from '@/lib/tauri';
import { buildFontStack, getDefaultFontStack, sanitizeCustomFontName } from '@/lib/theme';
import { cn } from '@/lib/utils';

export interface FontSelectorProps {
  /** Active custom font name; empty uses the locale default stack. */
  value: string;
  onChange: (nextFont: string) => void;
  className?: string;
}

const FONT_ITEM_HEIGHT = 40;
const FONT_LIST_PADDING_Y = 6;
const FONT_LIST_MAX_HEIGHT = 312;
const FONT_LIST_MIN_HEIGHT = FONT_ITEM_HEIGHT * 3;
const FONT_LIST_OVERSCAN = 4;
const POPOVER_CHROME_HEIGHT = 84;

/** Searchable system font dropdown selector */
export function FontSelector({ value, onChange, className }: FontSelectorProps) {
  const { locale, t } = useI18n();
  const defaultFontLabel = getDefaultFontLabel(locale);
  const defaultFontStack = getDefaultFontStack(locale);
  const cleanValue = sanitizeCustomFontName(value);
  const initialCache = getCachedSystemFonts();

  const reduce = useReducedMotion();
  const [open, setOpen] = useState(false);
  const [popoverMeta, setPopoverMeta] = useState<{ ready: boolean; placement: string }>({
    ready: false,
    placement: 'bottom-start',
  });
  const [query, setQuery] = useState('');
  const [fonts, setFonts] = useState<SystemFontOption[]>(() => initialCache?.fonts ?? []);
  const [source, setSource] = useState<FontListSource>(
    () => initialCache?.source ?? 'browser-fallback',
  );
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState<boolean>(() => initialCache !== null);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(FONT_LIST_MAX_HEIGHT);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const scrollTopRef = useRef(0);
  const viewportHeightRef = useRef(FONT_LIST_MAX_HEIGHT);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const pendingInitialScrollRef = useRef<number | null>(null);

  // Load system fonts lazily on demand only when the user opens the selector and it has not loaded yet
  useEffect(() => {
    if (!open || loaded) return;
    const cached = getCachedSystemFonts();
    if (cached) {
      setFonts(cached.fonts);
      setSource(cached.source);
      setLoaded(true);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    void loadAvailableSystemFonts()
      .then((res) => {
        if (cancelled) return;
        setFonts(res.fonts);
        setSource(res.source);
        setLoaded(true);
      })
      .catch(() => {
        if (cancelled) return;
        setFonts([]);
        setLoaded(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, loaded]);

  const displayFonts = useMemo(
    () => localizeBrowserFontOptions(fonts, source, locale),
    [fonts, source, locale],
  );
  const activeMatched = useMemo(
    () => findMatchingSystemFont(displayFonts, cleanValue),
    [displayFonts, cleanValue],
  );

  const sanitizedQuery = sanitizeCustomFontName(query);
  const showDefaultOption = matchesDefaultFontQuery(query, locale);
  const filteredFonts = useMemo(
    () => filterSystemFonts(displayFonts, query),
    [displayFonts, query],
  );

  const exactQueryMatch = useMemo(
    () => (sanitizedQuery ? findMatchingSystemFont(displayFonts, sanitizedQuery) : null),
    [displayFonts, sanitizedQuery],
  );

  const showCustomAction =
    sanitizedQuery.length > 0 &&
    !exactQueryMatch &&
    sanitizedQuery.toLowerCase() !== defaultFontLabel.toLowerCase();

  const items = useMemo<SelectableFontItem[]>(() => {
    const next: SelectableFontItem[] = [];
    if (showDefaultOption) {
      next.push({ kind: 'default' });
    }
    for (const option of filteredFonts) {
      next.push({ kind: 'font', option });
    }
    if (showCustomAction) {
      next.push({ kind: 'custom', family: sanitizedQuery });
    }
    return next;
  }, [showDefaultOption, filteredFonts, showCustomAction, sanitizedQuery]);

  const virtualWindow = useMemo(
    () =>
      computeVirtualWindow({
        totalCount: items.length,
        itemHeight: FONT_ITEM_HEIGHT,
        scrollTop,
        viewportHeight,
        overscan: FONT_LIST_OVERSCAN,
        paddingTop: FONT_LIST_PADDING_Y,
      }),
    [items.length, scrollTop, viewportHeight],
  );

  const applyScrollTop = useCallback((nextScrollTop: number) => {
    scrollTopRef.current = nextScrollTop;
    if (listRef.current && listRef.current.scrollTop !== nextScrollTop) {
      listRef.current.scrollTop = nextScrollTop;
    }
    setScrollTop(nextScrollTop);
  }, []);

  const scrollIndexIntoView = useCallback(
    (index: number, align: 'nearest' | 'center') => {
      const nextScrollTop = computeScrollTopForIndex({
        index,
        totalCount: items.length,
        itemHeight: FONT_ITEM_HEIGHT,
        currentScrollTop: scrollTopRef.current,
        viewportHeight: viewportHeightRef.current,
        align,
        paddingTop: FONT_LIST_PADDING_Y,
        paddingBottom: FONT_LIST_PADDING_Y,
      });
      if (nextScrollTop !== scrollTopRef.current) {
        applyScrollTop(nextScrollTop);
      }
    },
    [applyScrollTop, items.length],
  );

  // Locate the active font and sync popover coordinates when opening the dropdown
  const openPopover = useCallback(() => {
    const selectedIdx = findSelectedFontItemIndex(items, cleanValue);
    const targetIdx = Math.max(selectedIdx, 0);
    const initialScrollTop = computeScrollTopForIndex({
      index: targetIdx,
      totalCount: items.length,
      itemHeight: FONT_ITEM_HEIGHT,
      currentScrollTop: 0,
      viewportHeight: viewportHeightRef.current,
      align: 'center',
      paddingTop: FONT_LIST_PADDING_Y,
      paddingBottom: FONT_LIST_PADDING_Y,
    });
    lastPointerRef.current = null;
    pendingInitialScrollRef.current = initialScrollTop;
    scrollTopRef.current = initialScrollTop;
    setQuery('');
    setHighlightedIndex(targetIdx);
    setScrollTop(initialScrollTop);
    setOpen(true);
  }, [cleanValue, items]);

  const closePopover = useCallback(() => {
    setOpen(false);
    setQuery('');
    scrollTopRef.current = 0;
    setScrollTop(0);
    pendingInitialScrollRef.current = null;
  }, []);

  // Position the floating dropdown and sync trigger width and visible list height
  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !popoverRef.current) return;
    const referenceEl = triggerRef.current;
    const floatingEl = popoverRef.current;
    let disposed = false;

    // Restore initial scroll position synchronously on open
    if (pendingInitialScrollRef.current !== null && listRef.current) {
      listRef.current.scrollTop = pendingInitialScrollRef.current;
      pendingInitialScrollRef.current = null;
    }

    const update = () => {
      const width = Math.round(referenceEl.getBoundingClientRect().width);
      floatingEl.style.width = `${width}px`;

      void computePosition(referenceEl, floatingEl, {
        strategy: 'fixed',
        placement: 'bottom-start',
        middleware: [
          offset(6),
          flip({ padding: 12 }),
          shift({ padding: 12 }),
          size({
            padding: 12,
            apply({ availableHeight, elements }) {
              const maxPopoverHeight = Math.max(200, Math.floor(availableHeight));
              elements.floating.style.maxHeight = `${maxPopoverHeight}px`;
              const nextViewport = Math.max(
                FONT_LIST_MIN_HEIGHT,
                Math.min(FONT_LIST_MAX_HEIGHT, maxPopoverHeight - POPOVER_CHROME_HEIGHT),
              );
              if (viewportHeightRef.current !== nextViewport) {
                viewportHeightRef.current = nextViewport;
                setViewportHeight(nextViewport);
              }
            },
          }),
        ],
      }).then(({ x, y, placement }) => {
        if (disposed) return;
        floatingEl.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
        floatingEl.style.visibility = 'visible';
        setPopoverMeta((prev) =>
          prev.ready && prev.placement === placement ? prev : { ready: true, placement },
        );
      });
    };

    update();
    const cleanup = autoUpdate(referenceEl, floatingEl, update);
    return () => {
      disposed = true;
      cleanup();
    };
  }, [open]);

  // Focus the search input once expanded
  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  // Scroll to the active selection automatically once the list finishes loading while open
  const prevLoadingRef = useRef(loading);
  useEffect(() => {
    const justFinishedLoading = prevLoadingRef.current && !loading;
    prevLoadingRef.current = loading;
    if (!open || !justFinishedLoading || query.trim()) return;
    const selectedIdx = findSelectedFontItemIndex(items, cleanValue);
    if (selectedIdx >= 0) {
      setHighlightedIndex(selectedIdx);
      scrollIndexIntoView(selectedIdx, 'center');
    }
  }, [cleanValue, items, loading, open, query, scrollIndexIntoView]);

  const handleDismiss = useCallback(
    (reason: DismissReason) => {
      if (reason === 'escape' && popoverRef.current?.contains(document.activeElement)) {
        triggerRef.current?.focus({ preventScroll: true });
      }
      closePopover();
    },
    [closePopover],
  );

  // Register with the global layer stack to coordinate Escape order with dialogs and command palette
  useDismiss(open, handleDismiss, popoverRef, {
    behavior: 'consume',
    ignore: (target) => Boolean(triggerRef.current?.contains(target)),
  });

  const handleQueryChange = (nextQuery: string) => {
    setQuery(nextQuery);
    setHighlightedIndex(0);
    applyScrollTop(0);
  };

  const handleListScroll = (ev: React.UIEvent<HTMLDivElement>) => {
    const nextScrollTop = ev.currentTarget.scrollTop;
    scrollTopRef.current = nextScrollTop;
    const nextWindow = computeVirtualWindow({
      totalCount: items.length,
      itemHeight: FONT_ITEM_HEIGHT,
      scrollTop: nextScrollTop,
      viewportHeight: viewportHeightRef.current,
      overscan: FONT_LIST_OVERSCAN,
      paddingTop: FONT_LIST_PADDING_Y,
    });
    setScrollTop((prevScrollTop) => {
      const prevWindow = computeVirtualWindow({
        totalCount: items.length,
        itemHeight: FONT_ITEM_HEIGHT,
        scrollTop: prevScrollTop,
        viewportHeight: viewportHeightRef.current,
        overscan: FONT_LIST_OVERSCAN,
        paddingTop: FONT_LIST_PADDING_Y,
      });
      if (
        prevWindow.startIndex === nextWindow.startIndex &&
        prevWindow.endIndex === nextWindow.endIndex
      ) {
        return prevScrollTop;
      }
      return nextScrollTop;
    });
  };

  const selectItem = (item: SelectableFontItem) => {
    if (item.kind === 'default') {
      onChange('');
    } else if (item.kind === 'font') {
      onChange(item.option.family);
    } else {
      onChange(item.family);
    }
    closePopover();
    triggerRef.current?.focus();
  };

  const moveHighlight = (nextIndex: number) => {
    if (items.length === 0) return;
    const clamped = Math.max(0, Math.min(items.length - 1, nextIndex));
    setHighlightedIndex(clamped);
    scrollIndexIntoView(clamped, 'nearest');
  };

  const handleSearchKeyDown = (ev: React.KeyboardEvent<HTMLInputElement>) => {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      if (items.length > 0) {
        moveHighlight((highlightedIndex + 1) % items.length);
      }
      return;
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (items.length > 0) {
        moveHighlight((highlightedIndex - 1 + items.length) % items.length);
      }
      return;
    }
    if (ev.key === 'PageDown') {
      ev.preventDefault();
      if (items.length > 0) {
        const pageStep = Math.max(1, Math.floor(viewportHeightRef.current / FONT_ITEM_HEIGHT) - 1);
        moveHighlight(Math.min(items.length - 1, highlightedIndex + pageStep));
      }
      return;
    }
    if (ev.key === 'PageUp') {
      ev.preventDefault();
      if (items.length > 0) {
        const pageStep = Math.max(1, Math.floor(viewportHeightRef.current / FONT_ITEM_HEIGHT) - 1);
        moveHighlight(Math.max(0, highlightedIndex - pageStep));
      }
      return;
    }
    if (ev.key === 'Home' && query.length === 0 && !ev.shiftKey) {
      if (items.length > 0) {
        ev.preventDefault();
        moveHighlight(0);
      }
      return;
    }
    if (ev.key === 'End' && query.length === 0 && !ev.shiftKey) {
      if (items.length > 0) {
        ev.preventDefault();
        moveHighlight(items.length - 1);
      }
      return;
    }
    if (ev.key === 'Enter') {
      if (ev.nativeEvent.isComposing || ev.keyCode === 229) return;
      ev.preventDefault();
      const highlighted = items[highlightedIndex];
      if (highlighted) {
        selectItem(highlighted);
        return;
      }
      if (exactQueryMatch) {
        selectItem({ kind: 'font', option: exactQueryMatch });
        return;
      }
      if (sanitizedQuery) {
        selectItem({ kind: 'custom', family: sanitizedQuery });
      }
    }
  };

  const handleOptionPointerMove = (idx: number, ev: React.MouseEvent<HTMLButtonElement>) => {
    const prev = lastPointerRef.current;
    if (prev && prev.x === ev.clientX && prev.y === ev.clientY) {
      return;
    }
    lastPointerRef.current = { x: ev.clientX, y: ev.clientY };
    if (highlightedIndex !== idx) {
      setHighlightedIndex(idx);
    }
  };

  const isMissingInstalledFont = Boolean(cleanValue) && loaded && !loading && !activeMatched;
  const triggerLabel = cleanValue ? (activeMatched?.label ?? cleanValue) : defaultFontLabel;
  const triggerSecondary =
    cleanValue &&
    activeMatched &&
    activeMatched.label.toLowerCase() !== activeMatched.family.toLowerCase()
      ? activeMatched.family
      : null;

  const footerText = loading
    ? t('settings.font.loading')
    : source === 'desktop'
      ? t('settings.font.loadedDesktop', { count: fonts.length })
      : source === 'browser-local'
        ? t('settings.font.loadedBrowserLocal', { count: fonts.length })
        : t('settings.font.loadedBrowserFallback', { count: fonts.length });

  const visibleItems =
    virtualWindow.endIndex >= virtualWindow.startIndex
      ? items.slice(virtualWindow.startIndex, virtualWindow.endIndex + 1)
      : [];

  return (
    <div className={cn('space-y-2', className)}>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={t('settings.font.selectAria')}
        onClick={() => (open ? closePopover() : openPopover())}
        onKeyDown={(ev) => {
          if (!open && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')) {
            ev.preventDefault();
            openPopover();
          }
        }}
        className={cn(
          'flex h-9 w-full items-center justify-between gap-3 rounded-[8px] border bg-card-subtle px-3 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35',
          open
            ? 'border-border-strong bg-card'
            : 'border-border hover:border-border-strong hover:bg-surface-hover/55',
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="truncate text-[0.8125rem] font-medium text-foreground"
            style={{
              fontFamily: cleanValue ? buildFontStack(cleanValue, locale) : defaultFontStack,
            }}
          >
            {triggerLabel}
          </span>
          {!cleanValue && (
            <span className="shrink-0 rounded-[6px] bg-secondary px-1.5 py-0.5 text-[0.6875rem] font-medium text-ink-2">
              {t('common.defaultBadge')}
            </span>
          )}
          {triggerSecondary && (
            <span className="truncate text-[0.71875rem] text-ink-3">{triggerSecondary}</span>
          )}
        </div>
        <CaretDown
          weight="bold"
          className={cn(
            'size-3.5 shrink-0 text-ink-3 transition-transform duration-150',
            open && 'rotate-180 text-foreground',
          )}
        />
      </button>

      {isMissingInstalledFont && (
        <div className="flex items-start gap-2 rounded-[8px] border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[0.71875rem] leading-relaxed text-amber-800 dark:text-amber-200">
          <WarningCircle
            weight="fill"
            className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-300"
          />
          <span>
            {source === 'browser-fallback'
              ? t('settings.font.fallbackNoticeBrowser', { font: cleanValue })
              : t('settings.font.fallbackNoticeDesktop', { font: cleanValue })}
          </span>
        </div>
      )}

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence
            onExitComplete={() => setPopoverMeta({ ready: false, placement: 'bottom-start' })}
          >
            {open && (
              <div
                key="font-selector-portal"
                ref={popoverRef}
                role="dialog"
                aria-label={t('settings.font.dialogAria')}
                style={{
                  position: 'fixed',
                  left: 0,
                  top: 0,
                  visibility: popoverMeta.ready ? 'visible' : 'hidden',
                }}
                className="z-50 flex flex-col"
              >
                <motion.div
                  {...getPopoverMotionProps(reduce, popoverMeta.ready)}
                  style={{ transformOrigin: resolvePopoverTransformOrigin(popoverMeta.placement) }}
                  className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[10px] border border-border-strong bg-popover text-popover-foreground shadow-[0_12px_32px_-8px_rgba(15,23,42,0.18),0_0_0_1px_rgba(15,23,42,0.04)] dark:shadow-[0_16px_38px_-8px_rgba(0,0,0,0.62)]"
                >
                  {/* Top search filter bar */}
                  <div className="shrink-0 border-b border-border p-1.5">
                    <div className="relative flex items-center">
                      <MagnifyingGlass className="pointer-events-none absolute left-2.5 size-3.5 text-ink-3" />
                      <input
                        ref={searchInputRef}
                        type="text"
                        value={query}
                        onChange={(e) => handleQueryChange(e.target.value)}
                        onKeyDown={handleSearchKeyDown}
                        placeholder={t('settings.font.searchPlaceholder')}
                        aria-label={t('settings.font.searchAria')}
                        spellCheck={false}
                        className="h-8 w-full rounded-[6px] border border-border bg-card-subtle pr-7 pl-8 text-[0.78125rem] text-foreground placeholder:text-ink-3 focus:border-border-strong focus:bg-card focus:outline-none"
                      />
                      {query && (
                        <button
                          type="button"
                          aria-label={t('settings.font.clearSearchAria')}
                          onClick={() => {
                            handleQueryChange('');
                            searchInputRef.current?.focus();
                          }}
                          className="absolute right-1.5 grid size-5 place-items-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-1.5"
                        >
                          <X className="size-3" weight="bold" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Fixed-row-height virtualized font list */}
                  <div
                    ref={listRef}
                    role="listbox"
                    aria-label={t('settings.font.listAria')}
                    onScroll={handleListScroll}
                    style={{
                      maxHeight: `${viewportHeight}px`,
                      paddingTop: `${FONT_LIST_PADDING_Y}px`,
                      paddingBottom: `${FONT_LIST_PADDING_Y}px`,
                      contain: 'layout style',
                    }}
                    className="min-h-0 flex-1 overflow-y-auto px-1"
                  >
                    {loading ? (
                      <div className="px-2.5 py-6 text-center text-[0.75rem] text-ink-3">
                        {t('settings.font.loadingInstalled')}
                      </div>
                    ) : items.length === 0 ? (
                      <div className="px-2.5 py-6 text-center text-[0.75rem] text-ink-3">
                        {t('settings.font.noMatch')}
                      </div>
                    ) : (
                      <div
                        style={{ height: `${virtualWindow.totalHeight}px`, position: 'relative' }}
                      >
                        <div style={{ transform: `translate3d(0, ${virtualWindow.offsetY}px, 0)` }}>
                          {visibleItems.map((item, offsetIdx) => {
                            const idx = virtualWindow.startIndex + offsetIdx;
                            const highlighted = idx === highlightedIndex;

                            if (item.kind === 'default') {
                              const selected = !cleanValue;
                              return (
                                <div
                                  key="__default__"
                                  style={{
                                    height: `${FONT_ITEM_HEIGHT}px`,
                                    contain: 'layout style',
                                  }}
                                  className="py-[1px]"
                                >
                                  <button
                                    type="button"
                                    role="option"
                                    aria-selected={selected}
                                    data-font-idx={idx}
                                    onMouseMove={(ev) => handleOptionPointerMove(idx, ev)}
                                    onClick={() => selectItem(item)}
                                    className={cn(
                                      'flex h-full w-full items-center justify-between gap-3 rounded-[6px] px-2.5 text-left cursor-pointer',
                                      highlighted ? 'bg-surface-hover' : 'hover:bg-surface-hover',
                                    )}
                                  >
                                    <div className="flex min-w-0 items-center gap-2">
                                      <span
                                        className="truncate text-[0.8125rem] font-medium leading-normal text-foreground"
                                        style={{ fontFamily: defaultFontStack }}
                                      >
                                        {defaultFontLabel}
                                      </span>
                                      <span className="shrink-0 rounded-[6px] bg-secondary px-1.5 py-0.5 text-[0.6875rem] font-medium leading-snug text-ink-2">
                                        {t('common.defaultBadge')}
                                      </span>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-2">
                                      <span
                                        className="text-[0.75rem] leading-normal text-ink-2"
                                        style={{ fontFamily: defaultFontStack }}
                                      >
                                        {t('settings.font.defaultPreview')}
                                      </span>
                                      <Check
                                        weight="bold"
                                        className={cn(
                                          'size-3.5 shrink-0 text-foreground',
                                          selected ? 'opacity-100' : 'opacity-0',
                                        )}
                                      />
                                    </div>
                                  </button>
                                </div>
                              );
                            }

                            if (item.kind === 'custom') {
                              return (
                                <div
                                  key={`__custom__:${item.family}`}
                                  style={{
                                    height: `${FONT_ITEM_HEIGHT}px`,
                                    contain: 'layout style',
                                  }}
                                  className="py-[1px]"
                                >
                                  <button
                                    type="button"
                                    role="option"
                                    aria-selected={false}
                                    data-font-idx={idx}
                                    onMouseMove={(ev) => handleOptionPointerMove(idx, ev)}
                                    onClick={() => selectItem(item)}
                                    className={cn(
                                      'flex h-full w-full items-center justify-between gap-3 rounded-[6px] border border-dashed border-border px-2.5 text-left cursor-pointer',
                                      highlighted ? 'bg-surface-hover' : 'hover:bg-surface-hover',
                                    )}
                                  >
                                    <span className="min-w-0 truncate text-[0.78125rem] font-medium leading-normal text-foreground">
                                      {t('settings.font.useCustom', { family: item.family })}
                                    </span>
                                    <span className="shrink-0 text-[0.6875rem] leading-normal text-ink-3">
                                      {t('settings.font.enterToApply')}
                                    </span>
                                  </button>
                                </div>
                              );
                            }

                            const { option } = item;
                            const selected =
                              Boolean(cleanValue) &&
                              (cleanValue.toLowerCase() === option.family.toLowerCase() ||
                                cleanValue.toLowerCase() === option.label.toLowerCase());
                            const showEnglishSub =
                              option.label.toLowerCase() !== option.family.toLowerCase();
                            const previewStack = resolveFontPreviewStack(option.family, locale);

                            return (
                              <div
                                key={option.family}
                                style={{ height: `${FONT_ITEM_HEIGHT}px`, contain: 'layout style' }}
                                className="py-[1px]"
                              >
                                <button
                                  type="button"
                                  role="option"
                                  aria-selected={selected}
                                  data-font-idx={idx}
                                  onMouseMove={(ev) => handleOptionPointerMove(idx, ev)}
                                  onClick={() => selectItem(item)}
                                  className={cn(
                                    'flex h-full w-full items-center justify-between gap-3 rounded-[6px] px-2.5 text-left cursor-pointer',
                                    highlighted ? 'bg-surface-hover' : 'hover:bg-surface-hover',
                                  )}
                                >
                                  <div className="flex min-w-0 flex-1 items-baseline gap-2">
                                    <span
                                      className={cn(
                                        'truncate text-[0.8125rem] font-medium leading-normal text-foreground',
                                        showEnglishSub && 'shrink-0 max-w-[65%]',
                                      )}
                                      style={{ fontFamily: previewStack }}
                                    >
                                      {option.label}
                                    </span>
                                    {showEnglishSub && (
                                      <span className="min-w-0 truncate text-[0.6875rem] leading-normal text-ink-3">
                                        {option.family}
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex shrink-0 items-center gap-2">
                                    <span
                                      className="text-[0.75rem] leading-normal text-ink-2"
                                      style={{ fontFamily: previewStack }}
                                    >
                                      {option.isCjk ? t('settings.font.cjkPreview') : 'Aa Bb 123'}
                                    </span>
                                    <Check
                                      weight="bold"
                                      className={cn(
                                        'size-3.5 shrink-0 text-foreground',
                                        selected ? 'opacity-100' : 'opacity-0',
                                      )}
                                    />
                                  </div>
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Footer status summary bar */}
                  <div className="shrink-0 border-t border-border bg-card-subtle/70 px-3 py-1.5 text-[0.6875rem] text-ink-3">
                    {footerText}
                  </div>
                </motion.div>
              </div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </div>
  );
}
