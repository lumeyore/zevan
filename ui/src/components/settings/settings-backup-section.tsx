import {
  DownloadSimple,
  FolderOpen,
  Trash,
  UploadSimple,
  WarningCircle,
} from '@phosphor-icons/react';
import type React from 'react';
import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { InfoTooltip } from '@/components/info-tooltip';
import { SettingsRemoteBackupCard } from '@/components/settings/settings-remote-backup-card';
import {
  SETTINGS_COMPACT_DESC_CLS,
  SETTINGS_COMPACT_LABEL_CLS,
  SETTINGS_COMPACT_WRAP_ROW_CLS,
  SettingsSectionGroup,
} from '@/components/settings/settings-section-card';
import {
  BackupImportModeControl,
  renderBackupPreviewDiffGroups,
  renderBackupRedactedNotice,
} from '@/components/settings-helpers';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import type { BackupMode, BackupPreviewResult } from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { clearSettingsCallLogs } from '@/lib/settings-v3-api';
import { openLocalPathWithFallback, revealDirectory } from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { useSettingsV3Text } from '@/locales/v3/settings-cli-backup';

export interface SettingsBackupSectionProps {
  dataDir: string;
  refreshTrigger: number;
  active?: boolean;
  redactOnExport: boolean;
  includeSkillsOnExport: boolean;
  exportingBackup: boolean;
  importDialogOpen: boolean;
  pendingFileName: string;
  importMode: BackupMode;
  previewResult: BackupPreviewResult | null;
  previewLoading: boolean;
  importingBackup: boolean;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  onRedactOnExportChange: (next: boolean) => void;
  onIncludeSkillsOnExportChange: (next: boolean) => void;
  onExportBackup: () => void;
  onSelectBackupFile: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onImportDialogOpenChange: (open: boolean) => void;
  onSwitchImportMode: (mode: BackupMode) => void;
  onConfirmImport: () => void;
  onRemoteRestored: () => void;
  onLogsCleared: () => void;
}

/** Backup & Data settings panel: 3-backend remote snapshots, local archives, data dir, and log clearing */
export function SettingsBackupSection({
  dataDir,
  refreshTrigger,
  active = true,
  redactOnExport,
  includeSkillsOnExport,
  exportingBackup,
  importDialogOpen,
  pendingFileName,
  importMode,
  previewResult,
  previewLoading,
  importingBackup,
  fileInputRef,
  onRedactOnExportChange,
  onIncludeSkillsOnExportChange,
  onExportBackup,
  onSelectBackupFile,
  onImportDialogOpenChange,
  onSwitchImportMode,
  onConfirmImport,
  onRemoteRestored,
  onLogsCleared,
}: SettingsBackupSectionProps) {
  const { t } = useI18n();
  const v3t = useSettingsV3Text();

  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  const [resetStats, setResetStats] = useState(false);
  const [clearingLogs, setClearingLogs] = useState(false);

  useEffect(() => {
    if (!clearDialogOpen) setResetStats(false);
  }, [clearDialogOpen]);

  const handleConfirmClearLogs = async () => {
    if (clearingLogs) return;
    setClearingLogs(true);
    try {
      const res = await clearSettingsCallLogs(resetStats);
      clearPageCache('calls:');
      setClearDialogOpen(false);
      setResetStats(false);
      appToast.success(v3t('backup.danger.clearedToast', { count: res.deleted }));
      onLogsCleared();
    } catch (err: unknown) {
      appToast.error(v3t('backup.danger.clearFailed'), getErrorMessage(err));
    } finally {
      setClearingLogs(false);
    }
  };

  return (
    <div className="space-y-5">
      <SettingsRemoteBackupCard
        refreshTrigger={refreshTrigger}
        active={active}
        onRestored={onRemoteRestored}
      />

      <SettingsSectionGroup title={v3t('backup.local.sectionLabel')}>
        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS}>
          <div className="min-w-0 space-y-1.5">
            <div className="flex items-center gap-1.5">
              <span className={SETTINGS_COMPACT_LABEL_CLS}>{t('settings.backup.exportTitle')}</span>
              <InfoTooltip
                content={t('settings.backup.exportTooltip')}
                ariaLabel={t('settings.backup.exportTooltipAria')}
              />
            </div>
            <div className="flex items-center gap-1.5">
              <label
                htmlFor="zevan-backup-redact"
                className="inline-flex cursor-pointer items-center gap-2 text-[0.75rem] text-ink-2 select-none hover:text-foreground"
              >
                <Checkbox
                  id="zevan-backup-redact"
                  checked={redactOnExport}
                  onCheckedChange={(c) => onRedactOnExportChange(c === true)}
                  aria-label={t('settings.backup.redactLabel')}
                  className="rounded-[6px]"
                />
                <span>{t('settings.backup.redactLabel')}</span>
              </label>
              <InfoTooltip
                content={t('settings.backup.redactTooltip')}
                ariaLabel={t('settings.backup.redactTooltipAria')}
              />
            </div>
            <label
              htmlFor="zevan-backup-include-skills"
              className="flex cursor-pointer items-center gap-2 text-[0.75rem] text-ink-2 select-none hover:text-foreground"
            >
              <Checkbox
                id="zevan-backup-include-skills"
                checked={includeSkillsOnExport}
                onCheckedChange={(c) => onIncludeSkillsOnExportChange(c === true)}
                aria-label={t('settings.backup.includeSkillsLabel')}
                className="rounded-[6px]"
              />
              <span>{t('settings.backup.includeSkillsLabel')}</span>
            </label>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={exportingBackup}
            onClick={onExportBackup}
            className="shrink-0"
          >
            <DownloadSimple className="size-3.5" aria-hidden="true" />
            <span>
              {exportingBackup ? t('settings.backup.exporting') : t('settings.backup.exportBtn')}
            </span>
          </Button>
        </div>

        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS}>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className={SETTINGS_COMPACT_LABEL_CLS}>{t('settings.backup.importTitle')}</div>
            <div className={SETTINGS_COMPACT_DESC_CLS}>{t('settings.backup.importDesc')}</div>
          </div>
          <div className="shrink-0">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              aria-label={t('settings.backup.selectFileAria')}
              className="hidden"
              onChange={onSelectBackupFile}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={previewLoading || importingBackup}
              onClick={() => fileInputRef.current?.click()}
            >
              <UploadSimple className="size-3.5" aria-hidden="true" />
              <span>
                {previewLoading && !importDialogOpen
                  ? t('settings.backup.previewing')
                  : t('settings.backup.importBtn')}
              </span>
            </Button>
          </div>
        </div>

        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS}>
          <div className="min-w-0 flex-1 space-y-1">
            <div className={SETTINGS_COMPACT_LABEL_CLS}>{v3t('backup.local.dataDirTitle')}</div>
            <div className={SETTINGS_COMPACT_DESC_CLS}>{v3t('backup.local.dataDirDesc')}</div>
            {dataDir.trim() && (
              <div
                title={dataDir}
                className="inline-block max-w-full truncate rounded-[5px] bg-card-subtle px-1.5 py-0.5 font-mono text-[0.6875rem] text-ink-3"
              >
                {dataDir}
              </div>
            )}
          </div>
          {dataDir.trim() && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={() => void openLocalPathWithFallback(dataDir, revealDirectory, t)}
            >
              <FolderOpen className="size-3.5" aria-hidden="true" />
              <span>{t('skills.common.openDir')}</span>
            </Button>
          )}
        </div>
      </SettingsSectionGroup>

      <SettingsSectionGroup danger title={v3t('backup.danger.sectionLabel')}>
        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS}>
          <div className="min-w-0 flex-1">
            <div className={SETTINGS_COMPACT_LABEL_CLS}>{v3t('backup.danger.clearLogsTitle')}</div>
            <div className={SETTINGS_COMPACT_DESC_CLS}>{v3t('backup.danger.clearLogsDesc')}</div>
          </div>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            onClick={() => setClearDialogOpen(true)}
            className="shrink-0"
          >
            <Trash className="size-3.5" aria-hidden="true" />
            <span>{v3t('backup.danger.clearBtn')}</span>
          </Button>
        </div>
      </SettingsSectionGroup>

      <Dialog
        open={importDialogOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && importingBackup) return;
          onImportDialogOpenChange(nextOpen);
        }}
      >
        <DialogContent className="max-w-[32rem]">
          <DialogHeader>
            <DialogTitle>{t('settings.backup.dialogTitle')}</DialogTitle>
            <DialogDescription>
              {t('settings.backup.dialogDescPrefix')}{' '}
              <span className="rounded-[6px] bg-card-subtle px-1.5 py-0.5 font-mono text-[0.71875rem] text-foreground">
                {pendingFileName || 'backup.json'}
              </span>
              {t('settings.backup.dialogDescSuffix')}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <BackupImportModeControl
              ariaLabel={t('settings.backup.modeAria')}
              importMode={importMode}
              disabled={importingBackup}
              mergeLabel={t('settings.backup.modeMerge')}
              overwriteLabel={t('settings.backup.modeOverwrite')}
              mergeDesc={t('settings.backup.modeMergeDesc')}
              overwriteDesc={t('settings.backup.modeOverwriteDesc')}
              onSelect={onSwitchImportMode}
            />

            {previewResult &&
              previewResult.redactedFieldCount > 0 &&
              renderBackupRedactedNotice({
                icon: (
                  <WarningCircle
                    weight="fill"
                    className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-300"
                  />
                ),
                prefix: t('settings.backup.redactedNoticePrefix', {
                  count: previewResult.redactedFieldCount,
                }),
                suffix: t('settings.backup.redactedNoticeSuffix'),
              })}

            {previewResult && (
              <div
                className={cn(
                  'max-h-[16.5rem] space-y-2 overflow-y-auto pr-0.5 pb-3 transition-opacity',
                  previewLoading && 'opacity-55',
                )}
              >
                {renderBackupPreviewDiffGroups(previewResult, {
                  global: t('settings.backup.groupGlobal'),
                  projects: t('settings.backup.groupProjects'),
                  projectUpstreams: t('settings.backup.groupProjectUpstreams'),
                  skills: t('nav.skills'),
                })}
              </div>
            )}
          </div>

          <DialogFooter className="pt-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={importingBackup}
              onClick={() => onImportDialogOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={
                importingBackup ||
                previewLoading ||
                !previewResult ||
                previewResult.mode !== importMode
              }
              onClick={onConfirmImport}
            >
              {importingBackup
                ? t('settings.backup.importing')
                : t('settings.backup.confirmImport')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={clearDialogOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setResetStats(false);
          setClearDialogOpen(nextOpen);
        }}
        destructive
        title={v3t('backup.danger.dialogTitle')}
        description={v3t('backup.danger.dialogDesc')}
        confirmText={v3t('backup.danger.confirmBtn')}
        busyText={v3t('backup.danger.busyBtn')}
        busy={clearingLogs}
        onConfirm={handleConfirmClearLogs}
      >
        <label
          htmlFor="zevan-settings-clear-logs-reset-stats"
          className="flex cursor-pointer items-start gap-2.5 rounded-[8px] border border-border bg-card-subtle/60 px-3 py-2.5 select-none transition-colors hover:bg-card-subtle"
        >
          <Checkbox
            id="zevan-settings-clear-logs-reset-stats"
            checked={resetStats}
            disabled={clearingLogs}
            onCheckedChange={(checked) => setResetStats(checked === true)}
            aria-label={v3t('backup.danger.resetStatsLabel')}
            className="mt-0.5 rounded-[6px]"
          />
          <span className="min-w-0 space-y-0.5">
            <span className="block text-[0.75rem] font-medium text-foreground">
              {v3t('backup.danger.resetStatsLabel')}
            </span>
            <span className="block text-[0.6875rem] leading-relaxed text-ink-3">
              {v3t('backup.danger.resetStatsDesc')}
            </span>
          </span>
        </label>
      </ConfirmDialog>
    </div>
  );
}
