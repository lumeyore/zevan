import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import type { ScannedInstalledEntryDto } from '@/lib/generated';
import { useI18n } from '@/lib/i18n';

export interface ProjectSkillPreviewState {
  title: string;
  subtitle: string;
  loading: boolean;
  text?: string | null;
  isBinary?: boolean;
  isTooLarge?: boolean;
  isEmpty?: boolean;
  error?: string | null;
}

const FIELD_INPUT_CLS = 'h-8 rounded-[8px] text-[0.8125rem]';
const MUTED_BOX_CLS = 'rounded-[8px] border border-border';

const skillTitle = (item: { displayName?: string | null; dirName: string }) =>
  item.displayName || item.dirName;

/** Modal for resolving a naming conflict when adopting a repo-native project skill */
export function ProjectSkillsAdoptConflictDialog({
  conflict,
  projectName,
  busy,
  onNoteChange,
  onClose,
  onConfirm,
}: {
  conflict: { entry: ScannedInstalledEntryDto; note: string } | null;
  projectName: string;
  busy: boolean;
  onNoteChange: (note: string) => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const adoptName = conflict ? skillTitle(conflict.entry) : '';
  return (
    <Dialog open={Boolean(conflict)} onOpenChange={(open: boolean) => !open && onClose()}>
      <DialogContent className="max-w-[440px] rounded-[12px]">
        <DialogHeader>
          <DialogTitle>{t('skills.project.adoptTitle', { name: adoptName })}</DialogTitle>
          <DialogDescription>
            {t('skills.project.adoptConflictDesc', { name: adoptName })}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <label
            htmlFor="zevan-adopt-variant-note"
            className="block text-[0.75rem] font-medium text-ink-2"
          >
            {t('skills.project.adoptNoteLabel')}
          </label>
          <Input
            id="zevan-adopt-variant-note"
            value={conflict?.note ?? ''}
            onChange={(e) => onNoteChange(e.target.value)}
            placeholder={t('skills.project.adoptNotePlaceholder', { project: projectName })}
            className={FIELD_INPUT_CLS}
          />
        </div>
        <DialogFooter className="flex-wrap">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="button" disabled={busy} onClick={onConfirm}>
            {t('skills.common.adoptToLibrary')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Read-only fallback preview modal for a project skill primary file */
export function ProjectSkillsPreviewDialog({
  preview,
  onClose,
}: {
  preview: ProjectSkillPreviewState | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open={Boolean(preview)} onOpenChange={(open: boolean) => !open && onClose()}>
      <DialogContent className="max-w-[620px] rounded-[12px]">
        <DialogHeader>
          <DialogTitle>{preview?.title}</DialogTitle>
          <DialogDescription>
            {t('skills.project.previewReadOnlyNote')} · {preview?.subtitle}
          </DialogDescription>
        </DialogHeader>
        <div
          className={`max-h-[300px] overflow-auto ${MUTED_BOX_CLS} bg-muted/30 p-3 font-mono text-[0.75rem] whitespace-pre-wrap text-foreground`}
        >
          {preview
            ? (preview.error ??
              (preview.loading
                ? t('skills.project.previewLoading')
                : preview.isEmpty
                  ? t('skills.project.previewEmpty')
                  : preview.isTooLarge
                    ? t('skills.files.tooLargeHint')
                    : preview.isBinary
                      ? t('skills.project.previewBinary')
                      : (preview.text ?? '')))
            : ''}
        </div>
        <DialogFooter className="flex-wrap">
          <Button type="button" variant="outline" onClick={onClose}>
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Layered bulk removal ConfirmDialog separating Skill Library symlinks from non-library local files */
export function ProjectSkillsBulkRemoveDialog({
  open,
  projectName,
  managedEntries,
  localEntries,
  busy,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  projectName: string;
  managedEntries: readonly ScannedInstalledEntryDto[];
  localEntries: readonly ScannedInstalledEntryDto[];
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void | Promise<void>;
}) {
  const { t } = useI18n();
  const totalCount = managedEntries.length + localEntries.length;
  const hasLocal = localEntries.length > 0;
  const hasManaged = managedEntries.length > 0;

  const title =
    hasLocal && !hasManaged
      ? t('skills.project.bulkRemovePermanentTitle', {
          count: localEntries.length,
          project: projectName,
        })
      : t('skills.project.bulkRemoveTitle', { count: totalCount, project: projectName });

  const description =
    hasManaged && !hasLocal
      ? t('skills.project.bulkRemoveLibrarySectionDesc')
      : !hasManaged && hasLocal
        ? t('skills.project.bulkRemoveLocalSectionDesc')
        : t('skills.project.bulkRemoveLibrarySectionDesc');

  const confirmText =
    hasLocal && !hasManaged
      ? t('skills.common.moveToTrash')
      : hasLocal
        ? t('skills.project.bulkRemoveDangerConfirm')
        : t('skills.project.bulkRemoveConfirm');

  return (
    <ConfirmDialog
      open={open && totalCount > 0}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      confirmText={confirmText}
      destructive={hasLocal}
      busy={busy}
      onConfirm={onConfirm}
    >
      <div data-project-bulk-remove-layers="true" className="space-y-2.5 pt-1 text-[0.75rem]">
        {hasManaged && hasLocal ? (
          <div
            data-bulk-remove-library-section="true"
            className="rounded-[8px] border border-border bg-card-subtle/70 px-3 py-2"
          >
            <div className="font-medium text-foreground">
              {t('skills.project.bulkRemoveLibrarySectionTitle', { count: managedEntries.length })}
            </div>
            <p className="mt-0.5 text-ink-2">{t('skills.project.bulkRemoveLibrarySectionDesc')}</p>
          </div>
        ) : null}

        {hasLocal ? (
          <div
            data-bulk-remove-local-section="true"
            className="rounded-[8px] border border-destructive/35 bg-destructive/8 px-3 py-2"
          >
            <div className="font-medium text-destructive">
              {t('skills.project.bulkRemoveLocalSectionTitle', { count: localEntries.length })}
            </div>
            {hasManaged ? (
              <p className="mt-0.5 text-foreground/85">
                {t('skills.project.bulkRemoveLocalSectionDesc')}
              </p>
            ) : null}
            <ul
              data-bulk-remove-local-names="true"
              className="mt-1.5 max-h-32 space-y-0.5 overflow-y-auto font-mono text-[0.71875rem] text-foreground"
            >
              {localEntries.map((entry) => (
                <li key={entry.path} className="truncate">
                  · {skillTitle(entry)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </ConfirmDialog>
  );
}
