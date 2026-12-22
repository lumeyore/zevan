import { ArrowDown, ArrowSquareOut, Eye } from '@phosphor-icons/react';
import type { MouseEvent, ReactNode } from 'react';
import { MarketSourceIcon } from '@/components/market/MarketSourceIcon';
import { McpCardBody } from '@/components/semantic-icon-badge';
import { CatalogLogo } from '@/components/skills/CatalogLogo';
import { Button } from '@/components/ui/button';
import { openWebUrl } from '@/lib/git-url';
import { useI18n } from '@/lib/i18n';
import { appToast } from '@/lib/toast';
import { resolveCardGradientTone } from '@/lib/utils';
import { formatCompactCount, formatMarketCategoryLabel } from '@/locales/v3/market-categories';
import type { Item, Kind, MarketStats, Source } from './catalog';

function sameUrl(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  try {
    const norm = (raw: string) => {
      const u = new URL(raw);
      return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`;
    };
    return norm(a) === norm(b);
  } catch {
    return a === b;
  }
}

function compactUrlLabel(raw: string): string {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const segs = u.pathname.split('/').filter(Boolean);
    if ((host === 'github.com' || host === 'gitlab.com') && segs.length >= 2) {
      return `${host}/${segs[0]}/${segs[1]}`;
    }
    const path = u.pathname.replace(/\/+$/, '');
    return path ? `${host}${path}` : host;
  } catch {
    return raw.replace(/^https?:\/\/(?:www\.)?/i, '').replace(/\/+$/, '');
  }
}

function ExtLink({
  href,
  className,
  onOpen,
  children,
}: {
  href: string;
  className: string;
  onOpen: (href: string) => (e: MouseEvent<HTMLAnchorElement>) => void;
  children: ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={onOpen(href)}
      className={className}
      title={href}
    >
      {children}
      <ArrowSquareOut aria-hidden="true" className="size-3.5 shrink-0" />
    </a>
  );
}

/** Source attribution badge or full link block for market cards, list rows, and detail dialogs */
export function MarketOrigin({
  marketUrl,
  sourceUrl,
  source,
  full = false,
}: {
  marketUrl?: string;
  sourceUrl?: string;
  source: Source;
  full?: boolean;
}) {
  const { t } = useI18n();
  const handleOpen = (href: string) => (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    void openWebUrl(href).catch(() => appToast.error(t('common.operationFailed')));
  };
  const icon = (
    <MarketSourceIcon
      sourceId={source.id}
      url={source.url}
      homepage={source.homepage}
      className="size-3.5"
    />
  );

  const sourceInner = (
    <>
      {icon}
      <span className="truncate">{source.name}</span>
    </>
  );

  if (!full) {
    const primaryUrl = marketUrl || sourceUrl || source.homepage;
    return primaryUrl ? (
      <ExtLink
        href={primaryUrl}
        onOpen={handleOpen}
        className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-[11.5px] text-ink-2 hover:underline"
      >
        {sourceInner}
      </ExtLink>
    ) : (
      <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-[11.5px] text-ink-2">
        {sourceInner}
      </span>
    );
  }

  const distinctSource = sourceUrl && !sameUrl(marketUrl, sourceUrl) ? sourceUrl : undefined;
  const repoLink = (href: string) => (
    <>
      <span aria-hidden="true">·</span>
      <ExtLink
        href={href}
        onOpen={handleOpen}
        className="inline-flex min-w-0 items-center gap-1 text-ink-2 hover:text-foreground hover:underline"
      >
        <span className="max-w-[16rem] truncate font-mono text-[11.5px]">
          {compactUrlLabel(href)}
        </span>
      </ExtLink>
    </>
  );
  const sourceBadge = (
    <span className="inline-flex min-w-0 items-center gap-1.5">{sourceInner}</span>
  );

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-ink-2">
      <span>{t('market.origin')}</span>
      <span aria-hidden="true">·</span>
      {marketUrl ? (
        <>
          <ExtLink
            href={marketUrl}
            onOpen={handleOpen}
            className="inline-flex min-w-0 items-center gap-1 text-foreground hover:underline"
          >
            {icon}
            <span className="truncate">{t('market.detailPage', { name: source.name })}</span>
          </ExtLink>
          {distinctSource ? repoLink(distinctSource) : null}
        </>
      ) : sourceUrl ? (
        <>
          {sourceBadge}
          {repoLink(sourceUrl)}
        </>
      ) : source.homepage ? (
        <ExtLink
          href={source.homepage}
          onOpen={handleOpen}
          className="inline-flex min-w-0 items-center gap-1.5 text-ink-2 hover:text-foreground hover:underline"
        >
          {sourceInner}
        </ExtLink>
      ) : (
        sourceBadge
      )}
    </div>
  );
}

/** Compact real popularity metrics strip showing only positive upstream counts */
export function MarketStatsStrip({ stats }: { stats?: MarketStats }) {
  const { locale, t } = useI18n();
  if (!stats) return null;
  const entries: Array<[string, string, string, ReactNode]> = [];
  const push = (k: string, n: number | undefined, tip: string, icon: ReactNode) => {
    if (!n) return;
    const v = formatCompactCount(n, locale);
    if (v) entries.push([k, v, tip, icon]);
  };
  push(
    'stars',
    stats.stars,
    t('skills.market.starsTip'),
    <svg
      key="s"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-3 shrink-0"
    >
      <path d="M8 1.6l1.95 3.95 4.35.63-3.15 3.07.74 4.35L8 11.55 4.11 13.6l.74-4.35L1.7 6.18l4.35-.63L8 1.6z" />
    </svg>,
  );
  push(
    'downloads',
    stats.downloads,
    t('skills.market.downloadsTip'),
    <ArrowDown key="d" aria-hidden="true" className="size-3 shrink-0" />,
  );
  if (!stats.downloads) {
    push(
      'views',
      stats.views,
      t('skills.market.viewsTip'),
      <Eye key="v" aria-hidden="true" className="size-3 shrink-0" />,
    );
  }
  if (entries.length === 0) return null;

  return (
    <span
      data-market-item-stats="true"
      className="inline-flex shrink-0 items-center gap-2 text-[11.5px] tabular-nums text-ink-3"
    >
      {entries.map(([k, v, tip, icon]) => (
        <span key={k} data-market-stat={k} title={tip} className="inline-flex items-center gap-0.5">
          {icon}
          <span>{v}</span>
        </span>
      ))}
    </span>
  );
}

export interface MarketItemViewProps {
  item: Item;
  source: Source;
  kind: Kind;
  grid: boolean;
  onSelect: (item: Item) => void;
}

function resolveMcpMarketHostingTag(item: Item): 'Hosted' | 'Local' | null {
  if (!item.config) return null;
  if (/"url"\s*:/.test(item.config)) return 'Hosted';
  if (/"command"\s*:/.test(item.config)) return 'Local';
  return null;
}

/** Single-layer flat card for MCP Market, 3-layer 152px card for Skill Market, or compact 2-line list row */
export function MarketItem({ item, source, kind, grid, onSelect }: MarketItemViewProps) {
  const { locale, t } = useI18n();
  const isMcpGrid = grid && kind === 'mcp';
  const categoryLabel = item.category ? formatMarketCategoryLabel(item.category, locale) : '';
  const hostingTag = isMcpGrid ? resolveMcpMarketHostingTag(item) : null;
  const logo = (
    <CatalogLogo
      preview={item}
      url={item.logo}
      mcp={kind === 'mcp'}
      tileSize={isMcpGrid ? 'mcpCard' : grid ? 'card' : 'row'}
    />
  );
  const handleCardClick = (e: MouseEvent<HTMLElement>) => {
    if (kind !== 'skills') return;
    const target = e.target as HTMLElement | null;
    if (target?.closest?.('a, button, [role="button"]')) return;
    if (typeof window !== 'undefined' && window.getSelection?.()?.toString().trim()) return;
    onSelect(item);
  };
  const selectStop = (e: MouseEvent<HTMLElement>) => {
    e.stopPropagation();
    onSelect(item);
  };
  const titleBtn = (
    <button
      type="button"
      onClick={selectStop}
      className={
        isMcpGrid
          ? 'zv-mcp-card-title block cursor-pointer text-left hover:underline'
          : `${grid ? 'zv-card-title' : 'zv-row-title'} block min-w-0 cursor-pointer truncate text-left font-sans text-[13.5px] font-[550] tracking-[-0.01em] hover:underline`
      }
      title={item.name}
    >
      {item.name}
    </button>
  );
  const categoryBadge = categoryLabel ? (
    <span
      data-market-item-category={item.category}
      className={
        isMcpGrid
          ? 'zv-mcp-tag max-w-full truncate'
          : `inline-flex h-[20px] items-center rounded-[5px] px-1.5 text-[11px] font-medium text-ink-2 ${grid ? 'max-w-full truncate bg-card-outer' : 'shrink-0 bg-card-inner'}`
      }
    >
      {categoryLabel}
    </span>
  ) : null;
  const origin = (
    <MarketOrigin marketUrl={item.marketUrl} sourceUrl={item.source} source={source} />
  );
  const detailsBtn = (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="h-[22px] shrink-0 rounded-[6px] px-2 text-[11.5px] text-ink-2 hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.08]"
      onClick={selectStop}
    >
      {t('market.details')}
    </Button>
  );

  if (isMcpGrid) {
    const authorLabel = item.author
      ? item.author.startsWith('@')
        ? item.author
        : `@${item.author}`
      : '';
    return (
      <article data-market-mcp-card={item.name} className="zv-mcp-card shadow-none">
        <McpCardBody
          titleRow={
            <>
              {titleBtn}
              {hostingTag ? (
                <span data-market-mcp-hosting={hostingTag} className="zv-mcp-proto-pill">
                  {hostingTag}
                </span>
              ) : null}
            </>
          }
          tagsRow={
            categoryBadge || item.license ? (
              <>
                {categoryBadge}
                {item.license ? (
                  <span title={item.license} className="zv-mcp-tag max-w-full truncate">
                    {item.license}
                  </span>
                ) : null}
              </>
            ) : undefined
          }
          icon={logo}
          body={
            <p title={item.description} className="zv-mcp-card-desc line-clamp-2">
              {item.description}
            </p>
          }
          footerAttrs={{ 'data-card-footer': 'true' }}
          footer={
            <>
              <div className="flex min-w-0 items-center gap-2 overflow-hidden">
                {authorLabel ? (
                  <span
                    title={item.author}
                    className="max-w-[7.5rem] shrink-0 truncate font-sans text-[11.5px] text-ink-3"
                  >
                    {authorLabel}
                  </span>
                ) : null}
                {origin}
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                <MarketStatsStrip stats={item.stats} />
                {detailsBtn}
              </div>
            </>
          }
        />
      </article>
    );
  }

  if (grid) {
    return (
      <article
        data-card-tone={resolveCardGradientTone(item.name)}
        onClick={handleCardClick}
        className="zv-ms-card h-[152px] cursor-pointer shadow-none"
      >
        <div className="zv-ms-card-head">
          <div className="flex min-w-0 items-center gap-2">
            {logo}
            {titleBtn}
          </div>
          {item.author ? (
            <span
              title={item.author}
              className="max-w-[7rem] shrink-0 truncate font-sans text-[11.5px] text-ink-3"
            >
              {item.author}
            </span>
          ) : null}
        </div>
        <div data-ms-card-inner="true" className="zv-ms-card-inner">
          {categoryBadge ? (
            <div className="flex h-[20px] shrink-0 min-w-0 items-center gap-1.5">
              {categoryBadge}
            </div>
          ) : null}
          <div className="zv-ms-card-desc-wrap">
            <p title={item.description} className="zv-ms-card-desc line-clamp-2">
              {item.description}
            </p>
          </div>
        </div>
        <div data-card-footer="true" className="zv-card-footer zv-ms-card-foot">
          <div className="flex min-w-0 items-center gap-2 overflow-hidden">
            <MarketStatsStrip stats={item.stats} />
            {origin}
          </div>
          <span className="ml-auto shrink-0">{detailsBtn}</span>
        </div>
      </article>
    );
  }

  return (
    <article
      onClick={handleCardClick}
      className={`zv-ms-list-row${kind === 'skills' ? ' cursor-pointer' : ''}`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        {logo}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            {titleBtn}
            {categoryBadge}
            {item.author ? (
              <span className="hidden max-w-[10rem] shrink-0 truncate font-sans text-[11.5px] text-ink-3 lg:inline">
                {item.author}
              </span>
            ) : null}
          </div>
          <p
            title={item.description}
            className="mt-0.5 min-w-0 truncate font-sans text-[12.5px] text-ink-3"
          >
            {item.description}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <MarketStatsStrip stats={item.stats} />
        {origin}
        <Button type="button" variant="outline" size="xs" className="shrink-0" onClick={selectStop}>
          {t('market.details')}
        </Button>
      </div>
    </article>
  );
}
