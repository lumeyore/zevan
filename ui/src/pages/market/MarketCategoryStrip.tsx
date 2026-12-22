import {
  BookOpen,
  CaretLeft,
  CaretRight,
  ChartBar,
  ChatText,
  Cloud,
  Cpu,
  Cube,
  Database,
  Desktop,
  FolderSimple,
  Globe,
  type Icon,
  Image,
  Lightning,
  ListBullets,
  MagnifyingGlass,
  PuzzlePiece,
  Shapes,
  ShieldCheck,
  Sparkle,
  SquaresFour,
  TerminalWindow,
  Wrench,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { formatMarketCategoryLabel } from '@/locales/v3/market-categories';

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

const CATEGORY_ICON_MAP: Record<string, Icon> = {
  // ModelScope Skills
  'skill-management': FolderSimple,
  'developer-tools': Cube,
  'marketing-seo': ChartBar,
  'frontend-development': TerminalWindow,
  'ai-media': Image,
  'code-quality-testing': ShieldCheck,
  'mobile-development': Desktop,
  'cloud-devops': Cloud,
  'scientific-tool': PuzzlePiece,
  other: SquaresFour,
  // Tencent SkillHub
  'ai-agent': Cpu,
  'office-efficiency': ListBullets,
  'it-ops-security': ShieldCheck,
  'content-creation': Sparkle,
  'design-media': Image,
  'knowledge-management': BookOpen,
  'data-analysis': ChartBar,
  'business-ops': Cube,
  education: BookOpen,
  'life-service': Globe,
  professional: Wrench,
  // ModelScope MCP
  'browser-automation': Globe,
  search: MagnifyingGlass,
  databases: Database,
  'research-and-data': PuzzlePiece,
  'knowledge-and-memory': BookOpen,
  communication: ChatText,
  aigc: Sparkle,
  finance: ChartBar,
  'entertainment-and-media': Image,
  // CocoLoop
  ai_enhancement: Cpu,
  development: TerminalWindow,
  office: ListBullets,
  efficiency: Lightning,
  design: Shapes,
  content_creation: Sparkle,
};

export interface MarketCategoryStripProps {
  categories: readonly string[];
  activeCategory: string;
  onSelectCategory: (nextCategory: string) => void;
}

const SCROLL_EDGE_EPSILON = 1;
const SCROLL_BTN_CLS = 'press zv-focus-ring zv-market-cat-scroll-btn';

function scrollStripBy(el: HTMLDivElement, delta: number) {
  if (typeof el.scrollBy === 'function') {
    el.scrollBy({ left: delta, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  } else {
    const max = Math.max(0, (el.scrollWidth ?? 0) - (el.clientWidth ?? 0));
    el.scrollLeft = Math.max(0, Math.min(max, (el.scrollLeft ?? 0) + delta));
  }
}

/** Scrollable single-row icon category strip with solid teal active tile and click-again toggle clear */
export function MarketCategoryStrip({
  categories,
  activeCategory,
  onSelectCategory,
}: MarketCategoryStripProps) {
  const { locale, t } = useI18n();
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [overflow, setOverflow] = useState({ left: false, right: false });

  const syncOverflow = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, (el.scrollWidth ?? 0) - (el.clientWidth ?? 0));
    const cur = el.scrollLeft ?? 0;
    const left = maxScroll > SCROLL_EDGE_EPSILON && cur > SCROLL_EDGE_EPSILON;
    const right = maxScroll > SCROLL_EDGE_EPSILON && cur < maxScroll - SCROLL_EDGE_EPSILON;
    setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    void categories;
    void locale;
    const el = stripRef.current;
    if (!el) return;
    syncOverflow();

    const onWheel = (event: Event) => {
      const wheel = event as WheelEvent;
      const maxScroll = (el.scrollWidth ?? 0) - (el.clientWidth ?? 0);
      const dy = wheel.deltaY ?? 0;
      if (maxScroll <= SCROLL_EDGE_EPSILON || !dy || Math.abs(dy) <= Math.abs(wheel.deltaX ?? 0))
        return;
      const cur = el.scrollLeft ?? 0;
      if (dy > 0 ? cur >= maxScroll - SCROLL_EDGE_EPSILON : cur <= SCROLL_EDGE_EPSILON) return;
      wheel.preventDefault?.();
      scrollStripBy(el, dy);
      syncOverflow();
    };

    el.addEventListener?.('scroll', syncOverflow, { passive: true });
    el.addEventListener?.('wheel', onWheel, { passive: false });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncOverflow) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener?.('scroll', syncOverflow);
      el.removeEventListener?.('wheel', onWheel);
      ro?.disconnect();
    };
  }, [categories, locale, syncOverflow]);

  const pageStrip = (dir: -1 | 1) => {
    const el = stripRef.current;
    if (!el) return;
    scrollStripBy(el, dir * Math.max(180, Math.round((el.clientWidth || 300) * 0.65)));
    syncOverflow();
  };

  if (categories.length === 0) return null;

  return (
    <div className="relative bg-[var(--zv-canvas)]">
      <div
        ref={stripRef}
        role="group"
        aria-label={t('skills.market.categoryAria')}
        data-market-category-filter="true"
        data-market-category-strip="true"
        className="flex items-start gap-1.5 overflow-x-auto bg-[var(--zv-canvas)] px-5 pt-1 pb-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {categories.map((slug) => {
          const active = activeCategory === slug;
          const label = formatMarketCategoryLabel(slug, locale);
          const CategoryIcon = CATEGORY_ICON_MAP[slug] ?? SquaresFour;
          return (
            <button
              key={slug}
              type="button"
              aria-pressed={active}
              data-market-category-item={slug}
              data-active={active ? 'true' : undefined}
              onClick={() => onSelectCategory(active ? '' : slug)}
              className="group zv-focus-ring flex min-w-[66px] shrink-0 cursor-pointer flex-col items-center gap-1.5 rounded-[8px] px-1 py-0.5"
            >
              <span
                data-market-category-tile="true"
                className={cn(
                  'zv-market-cat-tile',
                  active ? 'zv-market-cat-tile-active' : 'zv-market-cat-tile-idle',
                )}
              >
                <CategoryIcon aria-hidden="true" weight="regular" className="size-[18px]" />
              </span>
              <span
                className={cn(
                  'whitespace-nowrap text-[11.5px] leading-[1.3] transition-colors duration-150',
                  active
                    ? 'font-semibold text-[var(--zv-accent-text)]'
                    : 'font-medium text-ink-2 group-hover:text-foreground',
                )}
              >
                {label}
              </span>
            </button>
          );
        })}
      </div>

      {(['left', 'right'] as const).map((side) =>
        overflow[side] ? (
          <div
            key={side}
            data-market-category-fade={side}
            className={cn(
              'pointer-events-none absolute inset-y-0 flex items-center via-[var(--zv-canvas)]/90 to-transparent from-[var(--zv-canvas)]',
              side === 'left'
                ? 'left-0 bg-gradient-to-r pl-2 pr-5'
                : 'right-0 bg-gradient-to-l pr-2 pl-5',
            )}
          >
            <button
              type="button"
              data-market-category-scroll={side}
              aria-label={t(side === 'left' ? 'market.prev' : 'market.next')}
              onClick={() => pageStrip(side === 'left' ? -1 : 1)}
              className={SCROLL_BTN_CLS}
            >
              {side === 'left' ? (
                <CaretLeft aria-hidden="true" className="size-3.5" />
              ) : (
                <CaretRight aria-hidden="true" className="size-3.5" />
              )}
            </button>
          </div>
        ) : null,
      )}
    </div>
  );
}
