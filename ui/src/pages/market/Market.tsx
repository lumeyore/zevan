import { useEffect, useRef, useState } from 'react';
import { MarketSourceIcon } from '@/components/market/MarketSourceIcon';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/motion/select';
import { SkillSearchInput } from '@/components/skills';
import { CatalogLogo } from '@/components/skills/CatalogLogo';
import {
  type SkillsViewMode,
  SkillsViewModeToggle,
} from '@/components/skills/SkillsViewModeToggle';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { useI18n } from '@/lib/i18n';
import type { SkillImportInspectionDto } from '@/lib/skills-api';
import { getServerCategoryOptions } from '@/locales/v3/market-categories';
import {
  DEFAULT_PAGE_SIZE,
  fetchCatalog,
  fixedPageSize,
  getDetail,
  type Item,
  type MarketDraft,
  PAGE_SIZE_OPTIONS,
  type PageSizeOption,
  type Source,
} from './catalog';
import { MarketCategoryStrip } from './MarketCategoryStrip';
import { MarketItem, MarketOrigin } from './MarketItems';
import { MarketSkillDetailView } from './MarketSkillDetailView';
import { SourceManager, useSources } from './sources';

export interface MarketSourceMeta {
  id: string;
  name: string;
  homepage?: string;
}

type Props = (
  | {
      kind: 'skills';
      onInspect?: (data: SkillImportInspectionDto, source?: MarketSourceMeta) => void;
      onDetailOpenChange?: (open: boolean) => void;
      resetSignal?: number;
    }
  | { kind: 'mcp'; onConfigure: (config: MarketDraft) => void }
) & { refresh: number };

/** Capture a bounded PNG preview without forwarding the provider URL to the installer */
export function logoThumbnail(img?: HTMLImageElement | null) {
  if (!img?.naturalWidth || !img.naturalHeight) return;
  try {
    const scale = Math.min(1, 64 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  } catch {
    return;
  }
}

function McpReview({
  item,
  source,
  close,
  onConfigure,
}: {
  item: Item;
  source: Source;
  close: () => void;
  onConfigure: (config: MarketDraft) => void;
}) {
  const { t } = useI18n();
  const logo = useRef<HTMLImageElement>(null);
  const [data, setData] = useState(item);
  const [loading, setLoading] = useState(!!item.detail);
  const [error, setError] = useState('');
  useEffect(() => {
    const ctrl = new AbortController();
    if (item.detail)
      getDetail(item, ctrl.signal)
        .then((next) => {
          if (!ctrl.signal.aborted) setData(next);
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setError(t('market.failed'));
        })
        .finally(() => {
          if (!ctrl.signal.aborted) setLoading(false);
        });
    return () => {
      ctrl.abort();
    };
  }, [item, t]);
  function proceed() {
    if (!data.config) return;
    close();
    onConfigure({ config: data.config, required: data.required ?? [] });
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) close();
      }}
    >
      <DialogContent className="max-h-[85vh] w-[min(92vw,33rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex min-w-0 items-center gap-2 font-sans font-[550] tracking-[-0.01em]">
            <CatalogLogo
              preview={data.logo === item.logo ? item : data}
              imageRef={logo}
              url={data.logo}
              mcp
            />
            <span className="break-all">{data.name}</span>
          </DialogTitle>
        </DialogHeader>
        <div className="min-w-0 space-y-2 break-words text-[13px] text-ink-2">
          <p>{[data.author, data.license].filter(Boolean).join(' · ')}</p>
          <p>{data.description}</p>
          <MarketOrigin marketUrl={data.marketUrl} sourceUrl={data.source} source={source} full />
          {data.config && (
            <pre className="max-h-48 overflow-auto rounded-[7px] bg-card-subtle p-2 text-[12px]">
              {data.config}
            </pre>
          )}
          {error ? (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          ) : (
            <p className="text-ink-3">
              {loading
                ? t('market.check')
                : data.config
                  ? t('market.warning')
                  : t('market.unavailable')}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button type="button" size="sm" variant="outline" onClick={close}>
            {t('common.close')}
          </Button>
          {data.config && (
            <Button size="sm" type="button" disabled={loading} onClick={proceed}>
              {t('market.configure')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Results({
  source,
  query,
  category,
  actions,
  grid,
  pageSize,
  onPageSizeChange,
  onOpenSkillDetail,
  scrollRef,
}: {
  source: Source;
  query: string;
  category: string;
  actions: Props;
  grid: boolean;
  pageSize: PageSizeOption;
  onPageSizeChange: (next: PageSizeOption) => void;
  onOpenSkillDetail?: (item: Item, source: Source) => void;
  scrollRef: React.RefObject<HTMLDivElement | null>;
}) {
  const { locale, t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState(1);
  const [cursors, setCursors] = useState(['']);

  const [result, setResult] = useState<Awaited<ReturnType<typeof fetchCatalog>> | null>(null);
  const [failed, setFailed] = useState(false);
  const [current, setCurrent] = useState<Item | null>(null);
  const cursor = cursors[page - 1] ?? '';
  const { kind } = actions;
  const fixed = fixedPageSize(source);
  const effectiveSize = fixed ?? pageSize;

  const handlePageSizeChange = (next: PageSizeOption) => {
    if (next === pageSize) return;
    setPage(1);
    setCursors(['']);
    onPageSizeChange(next);
  };

  useEffect(() => {
    const ctrl = new AbortController();
    setFailed(false);
    setResult(null);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    const timer = setTimeout(
      () => {
        fetchCatalog(
          kind,
          source,
          query,
          page,
          cursor,
          !locale.startsWith('zh'),
          ctrl.signal,
          effectiveSize,
          category,
        )
          .then((x) => {
            if (!ctrl.signal.aborted) {
              if (x.cursor && cursors.slice(0, page).includes(x.cursor)) setFailed(true);
              else setResult(x);
            }
          })
          .catch(() => {
            if (!ctrl.signal.aborted) setFailed(true);
          });
      },
      query && !attempt ? 330 : 0,
    );
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [
    source,
    query,
    category,
    page,
    cursor,
    cursors,
    locale,
    kind,
    attempt,
    effectiveSize,
    scrollRef,
  ]);

  const showPager = page > 1 || !!result?.more;
  const showFooter = showPager || (result?.items.length ?? 0) > 0;

  return (
    <div className="@container px-5 pt-2 pb-6">
      {failed ? (
        <div className="flex flex-col items-center gap-3 py-14 text-ink-3" role="alert">
          {t('market.failed')}
          <Button
            variant="outline"
            size="xs"
            type="button"
            onClick={() => setAttempt((n) => n + 1)}
          >
            {t('common.retry')}
          </Button>
        </div>
      ) : !result?.items.length ? (
        <p role="status" className="py-14 text-center text-ink-3">
          {result ? t('market.empty') : t('common.loadingView')}
        </p>
      ) : null}
      <div
        className={
          grid
            ? 'grid grid-cols-1 gap-4 @[560px]:grid-cols-2 @[840px]:grid-cols-3'
            : 'flex flex-col gap-2'
        }
      >
        {result?.items.map((item) => {
          const itemKey = [
            item.name,
            item.author,
            item.detail,
            item.download,
            item.marketUrl,
            item.source,
            item.config,
          ].join('/');
          return (
            <MarketItem
              key={itemKey}
              item={item}
              source={source}
              kind={kind}
              grid={grid}
              onSelect={(picked) => {
                if (kind === 'skills' && onOpenSkillDetail) {
                  onOpenSkillDetail(picked, source);
                } else {
                  setCurrent(picked);
                }
              }}
            />
          );
        })}
      </div>
      {result?.limited && (
        <p role="status" className="pt-3 text-center text-[12px] text-ink-3">
          {t('market.limit')}
        </p>
      )}
      {showFooter && (
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 py-4">
          <div />
          {showPager ? (
            <div className="flex items-center justify-center gap-3">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={page === 1}
                onClick={() => setPage((n) => n - 1)}
              >
                {t('market.prev')}
              </Button>
              <span className="text-[13px] tabular-nums">{page}</span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={!result?.more}
                onClick={() => {
                  if (result) {
                    setCursors([...cursors.slice(0, page), result.cursor]);
                    setPage((n) => n + 1);
                  }
                }}
              >
                {t('market.next')}
              </Button>
            </div>
          ) : (
            <div />
          )}
          <div className="flex items-center justify-end gap-1.5">
            {fixed ? (
              <span
                data-market-page-size-fixed={fixed}
                className="text-[12px] text-ink-3 tabular-nums"
              >
                {t('market.pageSizeFixed', { count: fixed })}
              </span>
            ) : (
              <>
                <span className="text-[12px] text-ink-3">{t('market.pageSizeLabel')}</span>
                <Select
                  className="shrink-0"
                  value={String(pageSize)}
                  onValueChange={(val) => {
                    const parsed = Number(val) as PageSizeOption;
                    if (PAGE_SIZE_OPTIONS.includes(parsed)) handlePageSizeChange(parsed);
                  }}
                >
                  <SelectTrigger
                    aria-label={t('market.pageSizeLabel')}
                    className="h-7 w-auto min-w-[5rem] shrink-0 gap-1.5 px-2 tabular-nums"
                  >
                    <span className="truncate">
                      {t('market.pageSizeOption', { count: pageSize })}
                    </span>
                  </SelectTrigger>
                  <SelectContent align="end">
                    {PAGE_SIZE_OPTIONS.map((opt) => (
                      <SelectItem
                        key={opt}
                        value={String(opt)}
                        className="h-7 text-[13px] tabular-nums"
                      >
                        {t('market.pageSizeOption', { count: opt })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </>
            )}
          </div>
        </div>
      )}
      {current && actions.kind === 'mcp' && (
        <McpReview
          item={current}
          source={source}
          close={() => setCurrent(null)}
          onConfigure={actions.onConfigure}
        />
      )}
    </div>
  );
}

/** Marketplace browse view shared by Skills and MCP services tabs */
export default function Market(props: Props) {
  const { t } = useI18n();
  const sources = useSources(props.kind);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [viewMode, setViewMode] = useState<SkillsViewMode>('grid');
  const [pageSize, setPageSize] = useState<PageSizeOption>(DEFAULT_PAGE_SIZE);
  const [manage, setManage] = useState(false);
  const [selectedSkill, setSelectedSkill] = useState<{ item: Item; source: Source } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const resetSignal = props.kind === 'skills' ? (props.resetSignal ?? 0) : 0;
  const lastResetSignalRef = useRef(resetSignal);
  const onDetailOpenChange = props.kind === 'skills' ? props.onDetailOpenChange : undefined;

  useEffect(() => {
    if (resetSignal === lastResetSignalRef.current) return;
    lastResetSignalRef.current = resetSignal;
    setSelectedSkill(null);
  }, [resetSignal]);

  useEffect(() => {
    onDetailOpenChange?.(Boolean(selectedSkill));
  }, [onDetailOpenChange, selectedSkill]);

  useEffect(() => () => onDetailOpenChange?.(false), [onDetailOpenChange]);

  const serverCategories = getServerCategoryOptions(props.kind, sources.current.id);
  const activeCategory =
    serverCategories && category && serverCategories.includes(category) ? category : '';

  const handleChooseSource = (nextId: string) => {
    setCategory('');
    sources.choose(nextId);
  };

  const detailActive = props.kind === 'skills' && selectedSkill !== null;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {detailActive && selectedSkill ? (
        <MarketSkillDetailView
          item={selectedSkill.item}
          source={selectedSkill.source}
          captureLogoThumbnail={logoThumbnail}
          onBack={() => setSelectedSkill(null)}
          onInspect={props.onInspect}
        />
      ) : null}
      <div
        ref={scrollRef}
        data-market-scroll="true"
        hidden={detailActive}
        aria-hidden={detailActive || undefined}
        className={
          detailActive
            ? 'hidden'
            : 'zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)]'
        }
      >
        <div
          data-market-toolbar="true"
          className="flex flex-wrap items-center gap-2 bg-[var(--zv-canvas)] px-5 pt-2.5 pb-1.5"
        >
          <SkillSearchInput
            value={query}
            onValueChange={setQuery}
            placeholder={props.kind === 'skills' ? t('market.searchSkill') : t('market.searchMcp')}
            wrapperClassName="min-w-0 w-[224px] xl:w-[250px]"
            className="zv-control-field h-7.5 rounded-lg text-[13px]"
          />
          <div className="shrink-0">
            <Select value={sources.current.id} onValueChange={handleChooseSource}>
              <SelectTrigger
                aria-label={t('market.origin')}
                className="h-7.5 w-auto min-w-[8rem] max-w-[14rem] shrink-0 gap-1.5"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <MarketSourceIcon
                    sourceId={sources.current.id}
                    url={sources.current.url}
                    homepage={sources.current.homepage}
                    className="size-3.5"
                  />
                  <span className="truncate">{sources.current.name}</span>
                </span>
              </SelectTrigger>
              <SelectContent>
                {sources.all.map((x) => (
                  <SelectItem key={x.id} value={x.id} className="h-7 text-[13px]">
                    <MarketSourceIcon
                      sourceId={x.id}
                      url={x.url}
                      homepage={x.homepage}
                      className="size-3.5"
                    />
                    <span className="truncate">{x.name}</span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            size="xs"
            variant="outline"
            type="button"
            className="ml-auto h-7.5 shrink-0"
            onClick={() => setManage(true)}
          >
            {t('market.manage')}
          </Button>
          <SkillsViewModeToggle viewMode={viewMode} onViewModeChange={setViewMode} />
        </div>
        {serverCategories ? (
          <MarketCategoryStrip
            categories={serverCategories}
            activeCategory={activeCategory}
            onSelectCategory={setCategory}
          />
        ) : null}
        {sources.error && (
          <p role="alert" className="px-5 text-destructive">
            {sources.error}
          </p>
        )}
        <Results
          key={JSON.stringify([
            sources.current.id,
            sources.current.url,
            query.trim(),
            activeCategory,
            props.refresh,
          ])}
          source={sources.current}
          actions={props}
          query={query.trim()}
          category={activeCategory}
          grid={viewMode === 'grid'}
          pageSize={pageSize}
          onPageSizeChange={setPageSize}
          onOpenSkillDetail={
            props.kind === 'skills'
              ? (item, source) => setSelectedSkill({ item, source })
              : undefined
          }
          scrollRef={scrollRef}
        />
        {manage && <SourceManager sources={sources} onClose={() => setManage(false)} />}
      </div>
    </div>
  );
}
