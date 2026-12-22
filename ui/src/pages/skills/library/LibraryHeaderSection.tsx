import { AnimatePresence, motion } from 'motion/react';
import type { RefObject } from 'react';
import { SkillSearchInput, SkillsGroupToggle, SkillsViewModeToggle } from '@/components/skills';
import { Button } from '@/components/ui/button';
import { EASE_OUT } from '@/lib/ease';
import { useI18n } from '@/lib/i18n';
import type { SkillTagWithCountDto } from '@/lib/skills-api';
import { LibraryBulkBar, type LibraryBulkBarProps } from './LibraryBulkBar';
import { CachedLibraryStatus } from './LibraryStatus';
import { LibraryTagBar } from './LibraryTagBar';
import type { SkillsLibraryViewMode } from './SkillsLibraryView';

const ZERO_T = { duration: 0 } as const;
const BULK_IN = {
  opacity: 1,
  height: 'auto',
  y: 0,
  transition: { duration: 0.16, ease: EASE_OUT },
};
const BULK_IN_REDUCED = { opacity: 1, height: 'auto', y: 0, transition: ZERO_T };
const BULK_OUT = { opacity: 0, height: 0, y: -4, transition: { duration: 0.12, ease: EASE_OUT } };

export interface LibraryHeaderSectionProps {
  headerRef: RefObject<HTMLDivElement | null>;
  showToolbar: boolean;
  loaded: boolean;
  fresh: boolean;
  hasSkills: boolean;
  loadError: string | null;
  search: string;
  onSearchChange: (next: string) => void;
  bulkMode: boolean;
  onToggleBulkMode: () => void;
  groupByRepo: boolean;
  onToggleGroupByRepo: () => void;
  viewMode: SkillsLibraryViewMode;
  onViewModeChange: (mode: SkillsLibraryViewMode) => void;
  tags: readonly SkillTagWithCountDto[];
  selectedTagId: string | null;
  onSelectTag: (tagId: string | null) => void;
  onReloadLibrary: () => void;
  reduce: boolean;
  bulkBar: LibraryBulkBarProps;
}

/** Stable scrolling header container observed by WindowedLibraryCatalog for accurate scrollMargin. */
export function LibraryHeaderSection({
  headerRef,
  showToolbar,
  loaded,
  fresh,
  hasSkills,
  loadError,
  search,
  onSearchChange,
  bulkMode,
  onToggleBulkMode,
  groupByRepo,
  onToggleGroupByRepo,
  viewMode,
  onViewModeChange,
  tags,
  selectedTagId,
  onSelectTag,
  onReloadLibrary,
  reduce,
  bulkBar,
}: LibraryHeaderSectionProps) {
  const { t } = useI18n();

  return (
    <div ref={headerRef} data-library-scroll-header="true">
      {showToolbar ? (
        <div data-library-filter-strip="true" className="bg-[var(--zv-canvas)] px-5 pt-2.5 pb-1.5">
          <div data-library-toolbar="true" className="flex items-center justify-between gap-2">
            <SkillSearchInput
              value={search}
              onValueChange={onSearchChange}
              data-library-search="true"
              placeholder={t('skills.library.searchPlaceholder')}
              wrapperClassName="w-[224px] xl:w-[250px] min-w-[210px]"
              className="zv-control-field h-7.5 rounded-lg text-[13px]"
            />

            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant={bulkMode ? 'default' : 'outline'}
                size="xs"
                data-library-bulk-toggle="true"
                disabled={!fresh}
                onClick={onToggleBulkMode}
                className="h-7.5 px-2.5 text-[13px]"
              >
                {bulkMode ? t('skills.common.bulkDone') : t('skills.common.bulkManage')}
              </Button>

              <SkillsGroupToggle
                grouped={groupByRepo}
                onToggle={onToggleGroupByRepo}
                label={t('skills.library.groupByRepo')}
                data-library-group-toggle="true"
              />

              <SkillsViewModeToggle viewMode={viewMode} onViewModeChange={onViewModeChange} />
            </div>
          </div>

          {fresh && (tags.length > 0 || selectedTagId !== null) ? (
            <div data-library-tag-row="true" className="mt-2 flex items-center">
              <LibraryTagBar
                tags={tags}
                selectedTagId={selectedTagId}
                onSelectTag={onSelectTag}
                onTagsMutated={onReloadLibrary}
              />
            </div>
          ) : null}

          <AnimatePresence initial={false}>
            {fresh && bulkMode ? (
              <motion.div
                key="library-bulk-bar"
                initial={reduce ? false : { opacity: 0, height: 0, y: -4 }}
                animate={reduce ? BULK_IN_REDUCED : BULK_IN}
                exit={reduce ? undefined : BULK_OUT}
                className="overflow-hidden"
              >
                <LibraryBulkBar {...bulkBar} />
              </motion.div>
            ) : null}
          </AnimatePresence>
        </div>
      ) : null}

      {loaded && !fresh && hasSkills && (
        <CachedLibraryStatus loadError={loadError} retry={onReloadLibrary} />
      )}
    </div>
  );
}
