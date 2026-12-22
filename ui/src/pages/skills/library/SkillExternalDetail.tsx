import {
  ArrowLeft,
  Copy,
  DownloadSimple,
  Export,
  FolderOpen,
  GitDiff,
} from '@phosphor-icons/react';
import type { RefObject } from 'react';
import { ClientIcon } from '@/components/client-icon';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { InfoTooltip } from '@/components/info-tooltip';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { Tooltip } from '@/components/motion/tooltip';
import {
  type SkillFileEntry,
  SkillFileWorkbench,
  SkillIcon,
  type SkillRowActionItem,
  SkillRowActionsMenu,
  UniversalDirIcon,
} from '@/components/skills';
import { Button } from '@/components/ui/button';
import { resolveClientIconId } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { buildNodeMonogram } from '@/lib/palette';
import { runSkillTaskWithToast } from '@/lib/skill-boundary';
import { type AdoptGroupActionDto, adoptSkills, type SkillClientDto } from '@/lib/skills-api';
import { appToast, copyWithToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { SkillAdoptConfirmDialog } from './SkillAdoptConfirmDialog';
import type { SkillExternalPreviewProps } from './SkillDetailView';
import {
  type ExternalSkillLocationItem,
  SkillExternalLocationsTab,
} from './SkillExternalLocationsTab';
import { SkillInstallModal } from './SkillInstallModal';
import { SkillVersionCompareModal } from './SkillVersionCompareModal';
import { normalizeSkillDirPath, SHARED_TARGET_ID } from './skill-helpers';

export type SkillExternalDetailTab = 'files' | 'locations';

/** Resolves visible external locations by filtering removed paths and synthesizing a fallback entry when omitted */
export function resolveVisibleExternalLocations(
  preview: SkillExternalPreviewProps | null,
  removedPaths: ReadonlySet<string>,
  sharedLabel: string,
): ExternalSkillLocationItem[] {
  if (!preview) return [];
  const base: readonly ExternalSkillLocationItem[] =
    preview.locations && preview.locations.length > 0
      ? preview.locations
      : [
          {
            targetId: preview.sourceClientId || SHARED_TARGET_ID,
            targetKind: preview.sourceClientId ? 'client' : 'shared',
            targetName: preview.sourceClientId ? preview.sourceName : sharedLabel,
            iconId: preview.sourceClientId ?? SHARED_TARGET_ID,
            path: preview.dirPath,
            isLink: false,
            contentHash: '',
            hasLibraryConflict: preview.hasLibraryConflict,
            librarySkillId: preview.librarySkillId ?? null,
            librarySkillNote: preview.librarySkillNote ?? null,
            sourceClientId: preview.sourceClientId ?? null,
          },
        ];
  return base.filter((loc) => !removedPaths.has(normalizeSkillDirPath(loc.path)));
}

/** Merges the currently selected external location into preview metadata without altering return callbacks */
export function buildEffectiveExternalPreview(
  preview: SkillExternalPreviewProps | null,
  locations: readonly ExternalSkillLocationItem[],
  selectedPath: string | null,
  sharedLabel: string,
): SkillExternalPreviewProps | null {
  if (!preview) return null;
  if (locations.length === 0) return preview;
  const targetNorm = normalizeSkillDirPath(selectedPath ?? preview.dirPath);
  const active =
    locations.find((loc) => normalizeSkillDirPath(loc.path) === targetNorm) ?? locations[0];
  const isShared = active.targetKind === 'shared' || active.targetId === SHARED_TARGET_ID;
  return {
    ...preview,
    dirPath: active.path,
    sourceName: isShared ? sharedLabel : active.targetName,
    sourceClientId: isShared ? null : (active.sourceClientId ?? active.targetId),
    hasLibraryConflict: active.hasLibraryConflict ?? preview.hasLibraryConflict,
    librarySkillId:
      active.librarySkillId !== undefined ? active.librarySkillId : preview.librarySkillId,
    librarySkillNote:
      active.librarySkillNote !== undefined ? active.librarySkillNote : preview.librarySkillNote,
  };
}

interface SkillExternalPreviewPropsInternal {
  preview: SkillExternalPreviewProps;
  files: SkillFileEntry[];
  totalSizeBytes?: number;
  activeTab?: SkillExternalDetailTab;
  onRequestTabChange?: (tab: SkillExternalDetailTab) => void;
  locations?: readonly ExternalSkillLocationItem[];
  clients?: readonly SkillClientDto[];
  activeFilePath: string | null;
  activeFileContent: string;
  activeFileIsBinary?: boolean;
  activeFileIsTooLarge?: boolean;
  activeFileLoadError?: string | null;
  loadingContent: boolean;
  adopting: boolean;
  saving?: boolean;
  hasConflict?: boolean;
  fileResetSeq?: number;
  workbenchWrapRef?: RefObject<HTMLDivElement | null>;
  onBack?: () => void;
  onSelectFile: (path: string) => void;
  onSaveFile?: (path: string, content: string) => Promise<boolean> | Promise<void> | void;
  onDirtyChange?: (dirty: boolean) => void;
  onRetryLoadFile?: () => void;
  onOpenDir: (path: string) => void;
  onRequestAdopt: () => void;
  onAdoptLocation?: (loc: ExternalSkillLocationItem) => void;
  onSelectLocation?: (loc: ExternalSkillLocationItem) => void;
  onLocationRemoved?: (removedPath: string) => void;
  onOpenCompare?: () => void;
  onOpenInstallModal?: () => void;
}

/** Direct file workbench and cross-client location inspector for an unmanaged external skill */
export function SkillExternalPreview({
  preview,
  files,
  totalSizeBytes,
  activeTab = 'files',
  onRequestTabChange,
  locations,
  clients,
  activeFilePath,
  activeFileContent,
  activeFileIsBinary,
  activeFileIsTooLarge,
  activeFileLoadError,
  loadingContent,
  adopting,
  saving = false,
  hasConflict = false,
  fileResetSeq = 0,
  workbenchWrapRef,
  onBack,
  onSelectFile,
  onSaveFile,
  onDirtyChange,
  onRetryLoadFile,
  onOpenDir,
  onRequestAdopt,
  onAdoptLocation,
  onSelectLocation,
  onLocationRemoved,
  onOpenCompare,
  onOpenInstallModal,
}: SkillExternalPreviewPropsInternal) {
  const { t } = useI18n();
  const title = preview.displayName?.trim() || preview.dirName;
  const isShared =
    preview.sourceClientId === 'shared' ||
    preview.sourceName === 'Shared Directory' ||
    preview.sourceName === t('skills.common.sharedDir');
  const locationLabel = isShared ? t('skills.common.sharedDir') : preview.sourceName;
  const clientIconId = isShared
    ? null
    : resolveClientIconId(preview.sourceClientId, preview.sourceName);
  const pathTooltip = t('skills.detail.pathTooltip', { path: preview.dirPath });
  const handleCopyPath = () => {
    void copyWithToast(preview.dirPath, t('skills.detail.pathCopiedToast'));
  };

  const effectiveLocations =
    locations && locations.length > 0
      ? locations
      : resolveVisibleExternalLocations(preview, new Set(), t('skills.common.sharedDir'));

  const moreMenuItems: SkillRowActionItem[] = [];
  if (onOpenInstallModal) {
    moreMenuItems.push({
      id: 'install-to',
      label: t('skills.install.openPickerBtn'),
      icon: <Export />,
      onClick: onOpenInstallModal,
    });
  }
  moreMenuItems.push({
    id: 'copy-path',
    label: t('skills.detail.copyPathBtn'),
    icon: <Copy />,
    onClick: handleCopyPath,
  });

  return (
    <div
      data-skill-detail-view="external"
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-card"
    >
      <header
        data-external-detail-header="true"
        className="zv-header-bar flex shrink-0 items-center justify-between gap-3 px-5 py-3"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-detail-back="true"
            onClick={onBack ?? preview.onBack}
            className="h-7 shrink-0 rounded-[7px] px-2 text-[0.71875rem]"
          >
            <ArrowLeft className="size-3.5" />
            <span>{t('common.back')}</span>
          </Button>

          <SkillIcon sourceUrl={preview.sourceRef} />

          <h2
            data-detail-title="true"
            className="min-w-0 truncate font-mono text-[15px] font-bold text-foreground"
          >
            {title}
          </h2>

          <Tooltip content={pathTooltip} side="bottom" sideOffset={6}>
            <button
              type="button"
              data-external-location-chip="true"
              aria-label={pathTooltip}
              onClick={handleCopyPath}
              className="zv-focus-ring inline-flex h-[22px] max-w-[160px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[6px] bg-card-subtle px-2 text-[11.5px] text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground dark:bg-white/[0.06] dark:hover:bg-white/[0.11]"
            >
              {isShared ? (
                <UniversalDirIcon size={13} className="shrink-0 text-foreground" />
              ) : clientIconId ? (
                <ClientIcon id={clientIconId} className="size-[13px] shrink-0" />
              ) : (
                <span
                  aria-hidden="true"
                  className="inline-flex size-[13px] shrink-0 items-center justify-center text-[8.5px] font-bold text-ink-3"
                >
                  {buildNodeMonogram(locationLabel)}
                </span>
              )}
              <span className="truncate">{locationLabel}</span>
            </button>
          </Tooltip>

          <span
            data-external-status="true"
            className="shrink-0 whitespace-nowrap text-[11.5px] text-ink-3"
          >
            {t('skills.local.filterNotInLibrary')}
          </span>

          {hasConflict ? (
            <span
              data-external-conflict-badge="true"
              className="shrink-0 whitespace-nowrap text-[11.5px] font-medium text-amber-700 dark:text-amber-300"
            >
              {t('skills.common.differentVersion')}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {hasConflict && onOpenCompare ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={adopting || saving}
              data-external-compare="true"
              onClick={onOpenCompare}
              className="h-7 rounded-[7px]"
            >
              <GitDiff className="size-3.5" />
              <span>{t('skills.local.ctaCompareVersion')}</span>
            </Button>
          ) : null}

          <Button
            type="button"
            variant="outline"
            size="xs"
            data-detail-open-dir="true"
            onClick={() => onOpenDir(preview.dirPath)}
            className="h-7 rounded-[7px]"
          >
            <FolderOpen className="size-3.5" />
            <span>{t('skills.common.openDir')}</span>
          </Button>

          <Button
            type="button"
            size="xs"
            disabled={adopting || saving}
            data-external-adopt="true"
            onClick={onRequestAdopt}
            className="h-7 rounded-[7px]"
          >
            <DownloadSimple className="size-3.5" />
            <span>{t('skills.common.adoptToLibrary')}</span>
          </Button>

          <span data-external-value-hint="true" className="inline-flex shrink-0 items-center">
            <InfoTooltip
              content={t('skills.adopt.valueExplain')}
              ariaLabel={t('skills.common.adoptToLibrary')}
              side="bottom"
              align="end"
              sideOffset={6}
            />
          </span>

          <SkillRowActionsMenu
            items={moreMenuItems}
            disabled={adopting || saving}
            stopPropagation={false}
            triggerClassName="h-[29px] w-[29px] rounded-[7px]"
          />
        </div>
      </header>

      <Tabs
        value={activeTab}
        onValueChange={(next) => onRequestTabChange?.(next as SkillExternalDetailTab)}
        variant="underline"
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <div className="shrink-0">
          <TabsList className="min-w-full justify-start gap-6 px-5">
            {(
              [
                ['files', 'skills.detail.tabFiles', files.length],
                ['locations', 'skills.detail.tabTargets', effectiveLocations.length],
              ] as const
            ).map(([tabValue, labelKey, count]) => (
              <TabsTrigger
                key={tabValue}
                value={tabValue}
                data-detail-tab={tabValue}
                className="min-h-[44px] px-1 py-2 text-[14px]"
              >
                <span>{t(labelKey)}</span>
                <span data-detail-tab-count={tabValue} className="zv-tab-count ml-1.5 tabular-nums">
                  {count}
                </span>
              </TabsTrigger>
            ))}
          </TabsList>
        </div>

        <div
          className={cn(
            'min-h-0 flex-1',
            activeTab === 'files' ? 'flex flex-col overflow-hidden' : 'overflow-y-auto',
          )}
        >
          <TabsContent
            value="files"
            className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden rounded-none"
          >
            <div
              ref={workbenchWrapRef}
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
              data-external-files-panel="true"
            >
              <SkillFileWorkbench
                key={fileResetSeq}
                files={files}
                totalSizeBytes={totalSizeBytes}
                activeFilePath={activeFilePath}
                activeFileContent={activeFileContent}
                activeFileIsBinary={activeFileIsBinary}
                activeFileIsTooLarge={activeFileIsTooLarge}
                activeFileLoadError={activeFileLoadError}
                readOnly={!onSaveFile}
                allowCreateFile={false}
                loadingContent={loadingContent}
                saving={saving}
                onSelectFile={onSelectFile}
                onSaveFile={onSaveFile}
                onRetryLoadFile={onRetryLoadFile}
                onOpenDirectory={() => onOpenDir(preview.dirPath)}
                onDirtyChange={onDirtyChange}
                className="min-h-0 flex-1"
              />
            </div>
          </TabsContent>

          <TabsContent value="locations" className="mt-0">
            <SkillExternalLocationsTab
              skillTitle={title}
              activeDirPath={preview.dirPath}
              locations={effectiveLocations}
              clients={clients}
              busy={adopting || saving}
              onSelectLocation={(loc) => onSelectLocation?.(loc)}
              onOpenDirectory={onOpenDir}
              onAdoptLocation={(loc) => (onAdoptLocation ? onAdoptLocation(loc) : onRequestAdopt())}
              onOpenInstallModal={onOpenInstallModal}
              onLocationRemoved={(path) => onLocationRemoved?.(path)}
            />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}

type DetailTranslate = ReturnType<typeof useI18n>['t'];

/** Executes adoption for an unmanaged external skill with conflict-aware payload and toast */
export async function executeExternalAdopt({
  preview,
  hasConflict,
  variantNote,
  setAdopting,
  onSuccess,
  t,
}: {
  preview: Pick<SkillExternalPreviewProps, 'dirName' | 'dirPath' | 'onAdopted' | 'onBack'>;
  hasConflict: boolean;
  variantNote?: string;
  setAdopting: (busy: boolean) => void;
  onSuccess?: () => void;
  t: DetailTranslate;
}): Promise<void> {
  const trimmedNote = variantNote?.trim() || null;
  const action: AdoptGroupActionDto = hasConflict
    ? {
        strategy: 'keep_separate',
        dirName: preview.dirName,
        items: [
          { path: preview.dirPath, variantNote: trimmedNote, replaceOriginalWithLink: false },
        ],
      }
    : {
        strategy: 'pick_source',
        dirName: preview.dirName,
        chosenPath: preview.dirPath,
        variantNote: null,
        syncOthers: false,
        replaceOriginalWithLink: false,
      };
  await runSkillTaskWithToast(
    t('skills.project.adoptFailed'),
    async () => {
      const res = await adoptSkills({ actions: [action] });
      const created = res.adopted[0];
      clearPageCache('skills:');
      onSuccess?.();
      appToast.success(t('skills.detail.adoptedToast', { name: preview.dirName }));
      if (created) preview.onAdopted(created.id);
      else preview.onBack();
    },
    setAdopting,
  );
}

export interface SkillExternalDetailSectionProps
  extends Omit<
    SkillExternalPreviewPropsInternal,
    'onRequestAdopt' | 'onOpenCompare' | 'onOpenInstallModal'
  > {
  conflictLibrarySkillId: string | null;
  conflictLibraryNote: string | null;
  adoptTarget?: ExternalSkillLocationItem | null;
  adoptConfirmOpen: boolean;
  compareModalOpen: boolean;
  installModalOpen: boolean;
  unsavedLeaveOpen?: boolean;
  onAdoptConfirmOpenChange: (open: boolean) => void;
  onCompareModalOpenChange: (open: boolean) => void;
  onInstallModalOpenChange: (open: boolean) => void;
  onUnsavedLeaveOpenChange?: (open: boolean) => void;
  onConfirmAdopt: (options?: { variantNote?: string }) => void;
  onConfirmUnsavedLeave?: () => void;
  onChanged?: () => void;
}

/** Coordinates unmanaged skill preview along with conflict-aware adopt, compare, and install dialogs */
export function SkillExternalDetailSection({
  preview,
  hasConflict = false,
  conflictLibrarySkillId,
  conflictLibraryNote,
  adoptTarget = null,
  adopting,
  adoptConfirmOpen,
  compareModalOpen,
  installModalOpen,
  unsavedLeaveOpen = false,
  onAdoptConfirmOpenChange,
  onCompareModalOpenChange,
  onInstallModalOpenChange,
  onUnsavedLeaveOpenChange,
  onConfirmAdopt,
  onConfirmUnsavedLeave,
  onChanged,
  ...previewProps
}: SkillExternalDetailSectionProps) {
  const { t } = useI18n();
  const adoptSourceIsShared = adoptTarget
    ? adoptTarget.targetKind === 'shared' || adoptTarget.targetId === SHARED_TARGET_ID
    : false;
  const adoptPath = adoptTarget?.path ?? preview.dirPath;
  const adoptSourceName = adoptTarget
    ? adoptSourceIsShared
      ? t('skills.common.sharedDir')
      : adoptTarget.targetName
    : preview.sourceName;
  const adoptClientId = adoptTarget
    ? adoptSourceIsShared
      ? null
      : (adoptTarget.sourceClientId ?? adoptTarget.targetId)
    : (preview.sourceClientId ?? null);

  const openExternalCompare = conflictLibrarySkillId
    ? () => {
        onAdoptConfirmOpenChange(false);
        onCompareModalOpenChange(true);
      }
    : undefined;

  return (
    <>
      <SkillExternalPreview
        preview={preview}
        {...previewProps}
        adopting={adopting}
        hasConflict={hasConflict}
        onRequestAdopt={() => onAdoptConfirmOpenChange(true)}
        onOpenCompare={openExternalCompare}
        onOpenInstallModal={hasConflict ? undefined : () => onInstallModalOpenChange(true)}
      />

      <SkillAdoptConfirmDialog
        open={adoptConfirmOpen}
        onOpenChange={onAdoptConfirmOpenChange}
        skillName={preview.displayName || preview.dirName}
        sourcePath={adoptPath}
        sourceName={adoptSourceName}
        hasConflict={hasConflict}
        conflictLibraryNote={conflictLibraryNote}
        busy={adopting}
        onOpenCompare={openExternalCompare}
        onConfirm={onConfirmAdopt}
      />

      {conflictLibrarySkillId ? (
        <SkillVersionCompareModal
          open={compareModalOpen}
          onOpenChange={onCompareModalOpenChange}
          targetPath={adoptPath}
          targetName={adoptSourceName}
          librarySkillId={conflictLibrarySkillId}
          librarySkillName={preview.displayName || preview.dirName}
          libraryVariantNote={conflictLibraryNote}
          onResolved={(resolvedSkill) => {
            onChanged?.();
            preview.onAdopted(resolvedSkill?.id || conflictLibrarySkillId);
          }}
        />
      ) : null}

      {!hasConflict ? (
        <SkillInstallModal
          open={installModalOpen}
          onOpenChange={onInstallModalOpenChange}
          clients={
            previewProps.clients && previewProps.clients.length > 0
              ? previewProps.clients
              : undefined
          }
          unmanagedSource={{
            dirName: preview.dirName,
            displayName: preview.displayName,
            dirPath: preview.dirPath,
            sourceClientId: adoptClientId,
            sourceName: adoptSourceName,
          }}
          onUpdated={(resolvedSkillId) => {
            onChanged?.();
            preview.onAdopted(resolvedSkillId);
          }}
        />
      ) : null}

      <ConfirmDialog
        open={unsavedLeaveOpen}
        onOpenChange={(nextOpen) => onUnsavedLeaveOpenChange?.(nextOpen)}
        title={t('skills.detail.unsavedLeaveTitle')}
        description={t('skills.detail.unsavedLeaveDesc')}
        confirmText={t('skills.files.discardConfirm')}
        cancelText={t('skills.files.discardCancel')}
        destructive
        onConfirm={() => onConfirmUnsavedLeave?.()}
      />
    </>
  );
}
