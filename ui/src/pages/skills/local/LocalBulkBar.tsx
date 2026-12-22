import { SkillsBulkActionBar } from '@/components/skills';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export interface LocalBulkBarProps {
  /** Number of currently selected visible entries */
  selectedCount: number;
  /** Number of visible entries available to select */
  visibleEntryCount: number;
  /** Whether all visible entries are currently selected */
  allVisibleSelected: boolean;
  /** Number of visible unimported entries eligible for quick selection */
  visibleUnimportedCount: number;
  /** Whether all visible unimported entries are currently selected */
  allVisibleUnimportedSelected: boolean;
  /** Number of selected entries eligible for adopting to the central library */
  selectedUnimportedCount: number;
  /** Deduplicated number of unique skills that will be imported to the library */
  uniqueAdoptCount?: number;
  /** True when the bulk selection includes any unmanaged folder deleted via Recycle Bin */
  includesUnmanaged: boolean;
  /** Number of selected diff_versions groups excluded from blind auto-import */
  skippedDiffConflictCount?: number;
  /** Whether bulk migration to the Universal Directory is available */
  canMigrate?: boolean;
  /** Toggles selection across all visible entries */
  onToggleSelectAll?: () => void;
  /** Selects all visible unimported entries */
  onSelectAllUnimported: () => void;
  /** Launches BatchAdoptModal for selected unimported skills */
  onAdopt: () => void;
  /** Launches BatchMigrateToSharedModal for selected skills */
  onMigrateToShared?: () => void;
  /** Requests confirmation for batch removal/deletion */
  onRequestRemove: () => void;
}

/** Scheme B Row-2 bulk selection and batch action bar for Local Skills */
export function LocalBulkBar({
  selectedCount,
  visibleEntryCount,
  allVisibleSelected,
  visibleUnimportedCount,
  allVisibleUnimportedSelected,
  selectedUnimportedCount,
  uniqueAdoptCount,
  includesUnmanaged,
  skippedDiffConflictCount = 0,
  canMigrate,
  onToggleSelectAll,
  onSelectAllUnimported,
  onAdopt,
  onMigrateToShared,
  onRequestRemove,
}: LocalBulkBarProps) {
  const { t } = useI18n();
  const adoptDisplayCount = uniqueAdoptCount ?? selectedUnimportedCount;
  const migrateEnabled = selectedCount > 0 && (canMigrate ?? true);
  const unimportedActive =
    visibleUnimportedCount > 0 &&
    allVisibleUnimportedSelected &&
    selectedCount === visibleUnimportedCount;

  const leftExtra = (
    <>
      {visibleUnimportedCount > 0 ? (
        <Button
          type="button"
          variant="outline"
          size="xs"
          aria-pressed={unimportedActive}
          data-local-select-unimported="true"
          onClick={onSelectAllUnimported}
          className={cn(
            'h-6.5 px-2 text-[0.71875rem] tabular-nums',
            unimportedActive && 'border-border-strong bg-card text-foreground',
          )}
        >
          {t('skills.local.selectUnimported', { count: visibleUnimportedCount })}
        </Button>
      ) : null}

      {skippedDiffConflictCount > 0 ? (
        <span
          data-local-bulk-diff-note="true"
          className="text-[0.71875rem] tabular-nums text-amber-700 dark:text-amber-300"
        >
          {t('skills.local.versionsDiffLabel', { count: skippedDiffConflictCount })}
        </span>
      ) : null}
    </>
  );

  const actions = (
    <>
      <Button
        type="button"
        size="xs"
        disabled={selectedCount === 0 || adoptDisplayCount === 0}
        data-local-bulk-adopt-btn="true"
        onClick={onAdopt}
        className="h-6.5 tabular-nums"
      >
        {adoptDisplayCount > 0
          ? t('skills.common.adoptToLibraryCount', { count: adoptDisplayCount })
          : t('skills.common.adoptToLibrary')}
      </Button>

      {onMigrateToShared ? (
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={!migrateEnabled}
          data-local-bulk-migrate-btn="true"
          onClick={onMigrateToShared}
          className="h-6.5"
        >
          {t('skills.local.batchMigrateBtn')}
        </Button>
      ) : null}

      <Button
        type="button"
        variant="destructive"
        size="xs"
        disabled={selectedCount === 0}
        data-local-bulk-remove-btn="true"
        data-local-bulk-danger-mode={includesUnmanaged ? 'delete' : 'remove'}
        onClick={onRequestRemove}
        className="h-6.5"
      >
        {includesUnmanaged ? t('skills.local.batchDelete') : t('skills.local.bulkRemove')}
      </Button>
    </>
  );

  return (
    <SkillsBulkActionBar
      selectedCount={selectedCount}
      visibleCount={visibleEntryCount}
      allVisibleSelected={allVisibleSelected}
      onToggleSelectAll={onToggleSelectAll}
      selectAllAttrName="data-local-select-all"
      leftExtra={leftExtra}
      actions={actions}
      rootAttrs={{ 'data-local-bulk-bar': 'true' }}
    />
  );
}
