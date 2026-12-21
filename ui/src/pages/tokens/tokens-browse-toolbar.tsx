import { ClockCounterClockwise, MagnifyingGlass, Plus, X } from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';

export interface TokensBrowseToolbarProps {
  searchQuery: string;
  totalCount: number;
  connectedCount: number;
  onSearchChange: (next: string) => void;
  onOpenSnapshots: () => void;
  onOpenCreate: () => void;
}

/** Pinned canvas-blended browse toolbar for Clients L2 strips view */
export function TokensBrowseToolbar({
  searchQuery,
  totalCount,
  connectedCount,
  onSearchChange,
  onOpenSnapshots,
  onOpenCreate,
}: TokensBrowseToolbarProps) {
  const { t, plural } = useI18n();

  return (
    <div
      data-clients-toolbar-wrap="true"
      className="shrink-0 bg-[var(--zv-canvas)] px-5 pt-2.5 pb-1.5"
    >
      <div
        data-clients-toolbar="true"
        className="flex flex-wrap items-center justify-between gap-2"
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <div className="relative w-[224px] min-w-[180px] xl:w-[250px]">
            <MagnifyingGlass
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3"
            />
            <input
              type="text"
              value={searchQuery}
              data-clients-search="true"
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder={t('tokens.page.searchPlaceholder')}
              aria-label={t('tokens.page.searchPlaceholder')}
              className="zv-search-input h-7.5"
            />
            {searchQuery ? (
              <button
                type="button"
                aria-label={t('settings.font.clearSearchAria')}
                onClick={() => onSearchChange('')}
                className="zv-ghost-icon-btn absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent text-ink-3 hover:bg-surface-hover hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            ) : null}
          </div>

          {totalCount > 0 && (
            <span
              data-clients-count="true"
              className="inline-flex items-center text-xs tabular-nums text-ink-3 select-none"
            >
              {connectedCount > 0
                ? plural(
                    totalCount,
                    {
                      one: t('tokens.page.countSummaryConnectedOne'),
                      other: t('tokens.page.countSummaryConnectedOther'),
                    },
                    { connected: connectedCount },
                  )
                : plural(totalCount, {
                    one: t('tokens.page.countSummaryOne'),
                    other: t('tokens.page.countSummaryOther'),
                  })}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onOpenSnapshots}
            className="h-8 rounded-lg px-2.5 text-[13px]"
          >
            <ClockCounterClockwise className="size-3.5" />
            <span>{t('tokens.page.snapshotsBtn')}</span>
          </Button>
          <Button
            type="button"
            size="default"
            onClick={onOpenCreate}
            className="h-8 rounded-lg px-3 text-[13px] font-medium"
          >
            <Plus weight="bold" className="size-3.5" />
            <span>{t('tokens.page.generateBtn')}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}
