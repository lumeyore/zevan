import { FolderOpen, Plus } from '@phosphor-icons/react';
import { DefaultSkillGlyph } from '@/components/skills/CatalogLogo';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';

const CENTER_EMPTY_CLS = 'flex flex-col items-center justify-center gap-3 px-6 py-16 text-center';

export function blockCachedInteraction(event: {
  preventDefault(): void;
  stopPropagation(): void;
  key?: string;
}) {
  if (event.key !== undefined && event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  event.stopPropagation();
}

export function EmptyLibrary({
  onSwitchToLocal,
  onSearchInLocal,
  onOpenAddModal,
}: {
  onSwitchToLocal?: () => void;
  onSearchInLocal?: (query: string) => void;
  onOpenAddModal?: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className={CENTER_EMPTY_CLS}>
      <div className="grid size-10 place-items-center rounded-[10px] border border-border bg-card-subtle text-ink-2">
        <DefaultSkillGlyph className="size-5" />
      </div>
      <div className="space-y-1">
        <h3 className="text-[0.875rem] font-semibold text-foreground">
          {t('skills.library.emptyTitle')}
        </h3>
        <p className="max-w-md text-[0.78125rem] text-ink-3">{t('skills.library.emptyDesc')}</p>
      </div>
      {(() => {
        const secondaryLocalAction =
          onSwitchToLocal ?? (onSearchInLocal ? () => onSearchInLocal('') : undefined);
        if (!secondaryLocalAction && !onOpenAddModal) return null;
        return (
          <div className="mt-1 flex items-center gap-2">
            {secondaryLocalAction ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-library-empty-local="true"
                onClick={secondaryLocalAction}
              >
                <FolderOpen className="size-3.5" />
                <span>{t('skills.tabs.local')}</span>
              </Button>
            ) : null}
            {onOpenAddModal ? (
              <Button
                type="button"
                size="sm"
                data-library-empty-add="true"
                onClick={onOpenAddModal}
              >
                <Plus className="size-3.5" />
                <span>{t('skills.library.addSkillBtn').replace(/^\+\s*/, '')}</span>
              </Button>
            ) : null}
          </div>
        );
      })()}
    </div>
  );
}

export function CachedLibraryStatus({
  loadError,
  retry,
}: {
  loadError: string | null;
  retry: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      role="status"
      className="flex items-center justify-between gap-2 px-5 py-1 text-xs text-ink-2"
    >
      {t(loadError ? 'skills.library.cachedAfterError' : 'skills.library.cachedRefreshing')}
      {loadError && (
        <Button type="button" variant="outline" size="xs" onClick={() => retry()}>
          {t('common.retry')}
        </Button>
      )}
    </div>
  );
}
