import { SkillsBulkActionBar } from '@/components/skills';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';

export interface LibraryBulkBarProps {
  /** Number of currently selected visible library skills */
  selectedCount: number;
  /** Number of visible library skills available to select */
  visibleCount: number;
  /** Whether all visible library skills are currently selected */
  allVisibleSelected: boolean;
  /** Disables batch action buttons while a bulk operation is running */
  busy?: boolean;
  /** Toggles selection across all visible library skills */
  onToggleSelectAll: () => void;
  /** Installs selected library skills into the Shared Directory */
  onInstallShared: () => void;
  /** Opens the bulk tag editor modal for selected skills */
  onOpenTagModal: () => void;
  /** Opens confirmation dialog to delete selected skills */
  onRequestDelete: () => void;
}

/** Scheme B Row-2 bulk selection and batch action bar for Skill Library */
export function LibraryBulkBar({
  selectedCount,
  visibleCount,
  allVisibleSelected,
  busy = false,
  onToggleSelectAll,
  onInstallShared,
  onOpenTagModal,
  onRequestDelete,
}: LibraryBulkBarProps) {
  const { t } = useI18n();
  const actionsDisabled = busy || selectedCount === 0;

  const actions = (
    <>
      <Button
        type="button"
        size="xs"
        disabled={actionsDisabled}
        data-bulk-install-shared="true"
        onClick={onInstallShared}
        className="h-6.5"
      >
        {t('skills.library.bulkInstallShared')}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={actionsDisabled}
        data-bulk-tag-btn="true"
        onClick={onOpenTagModal}
        className="h-6.5"
      >
        {t('skills.library.bulkTag')}
      </Button>
      <Button
        type="button"
        variant="destructive"
        size="xs"
        disabled={actionsDisabled}
        data-bulk-delete-btn="true"
        onClick={onRequestDelete}
        className="h-6.5"
      >
        {t('skills.library.bulkDelete')}
      </Button>
    </>
  );

  return (
    <SkillsBulkActionBar
      selectedCount={selectedCount}
      visibleCount={visibleCount}
      allVisibleSelected={allVisibleSelected}
      onToggleSelectAll={onToggleSelectAll}
      selectAllAttrName="data-library-select-all"
      actions={actions}
      rootAttrs={{ 'data-library-bulk-bar': 'true' }}
    />
  );
}
