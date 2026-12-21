import {
  ArrowCounterClockwise,
  ArrowSquareOut,
  ArrowsClockwise,
  CheckCircle,
  DownloadSimple,
  GithubLogo,
  Minus,
  Plus,
  WarningCircle,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { FontSelector } from '@/components/font-selector';
import { LanguageSelect } from '@/components/language-select';
import {
  SETTINGS_COMPACT_LABEL_CLS,
  SETTINGS_COMPACT_WRAP_ROW_CLS,
  SettingsSectionGroup,
  SettingsSectionToggleRow,
} from '@/components/settings/settings-section-card';
import { formatMegabytes, formatReleaseDate } from '@/components/settings-helpers';
import { ThemeSegmented } from '@/components/theme-segmented';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { AutostartStatus } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { AppUpdateCheckResult, UpdateDownloadProgress } from '@/lib/tauri';
import {
  DEFAULT_FONT_SIZE,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  type ThemePalette,
  useTheme,
} from '@/lib/theme';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import type { MessageKey } from '@/locales/types';
import { useSettingsV3Text } from '@/locales/v3/settings-cli-backup';

const PALETTE_SWATCHES: ReadonlyArray<readonly [ThemePalette, MessageKey, string]> = [
  ['mono', 'settings.palette.mono', 'linear-gradient(135deg, #18181b 50%, #f4f4f5 50%)'],
  ['teal', 'settings.palette.teal', '#19c5b1'],
  ['ocean', 'settings.palette.ocean', '#0ea5e9'],
  ['indigo', 'settings.palette.indigo', '#6366f1'],
];

export type UpdateStage =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'download_error'
  | 'check_error';

export interface SettingsGeneralSectionProps {
  inTauri: boolean;
  closeToTrayEnabled: boolean;
  savingCloseToTray: boolean;
  autostart: AutostartStatus;
  savingAutostart: boolean;
  autoCheckUpdatesEnabled: boolean;
  savingAutoCheck: boolean;
  currentVersion: string;
  repositoryUrl: string;
  updateStage: UpdateStage;
  updateInfo: AppUpdateCheckResult | null;
  updateError: string | null;
  downloadProgress: UpdateDownloadProgress;
  installConfirmOpen: boolean;
  installingUpdate: boolean;
  onToggleCloseToTray: (next: boolean) => void;
  onToggleAutostart: (next: boolean) => void;
  onToggleAutoCheckUpdates: (next: boolean) => void;
  onCheckUpdate: () => void;
  onDownloadUpdate: () => void;
  onOpenInstallConfirm: (open: boolean) => void;
  onConfirmInstallUpdate: () => void;
  onOpenExternalLink: (url: string) => void;
}

/** General settings panel covering appearance, language, startup, typography, and updates */
export function SettingsGeneralSection({
  inTauri,
  closeToTrayEnabled,
  savingCloseToTray,
  autostart,
  savingAutostart,
  autoCheckUpdatesEnabled,
  savingAutoCheck,
  currentVersion,
  repositoryUrl,
  updateStage,
  updateInfo,
  updateError,
  downloadProgress,
  installConfirmOpen,
  installingUpdate,
  onToggleCloseToTray,
  onToggleAutostart,
  onToggleAutoCheckUpdates,
  onCheckUpdate,
  onDownloadUpdate,
  onOpenInstallConfirm,
  onConfirmInstallUpdate,
  onOpenExternalLink,
}: SettingsGeneralSectionProps) {
  const { t } = useI18n();
  const v3t = useSettingsV3Text();
  const { palette, setPalette, customFont, setCustomFont, fontSize, setFontSize, resetTypography } =
    useTheme();
  const [fontSizeDraft, setFontSizeDraft] = useState<string>(String(fontSize));

  useEffect(() => {
    setFontSizeDraft(String(fontSize));
  }, [fontSize]);

  const commitFontSizeDraft = (raw: string) => {
    const num = Number(raw);
    if (Number.isFinite(num) && raw.trim() !== '') {
      const clamped = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(num)));
      setFontSize(clamped);
      setFontSizeDraft(String(clamped));
    } else {
      setFontSizeDraft(String(fontSize));
    }
  };

  const isCustomTypography = customFont.trim() !== '' || fontSize !== DEFAULT_FONT_SIZE;
  const openReleaseNotesBtn = (disabled = false) =>
    updateInfo ? (
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={() => onOpenExternalLink(updateInfo.releaseUrl)}
      >
        <ArrowSquareOut className="size-3.5" />
        {t('settings.about.viewReleaseNotesBtn')}
      </Button>
    ) : null;
  const openDownloadReleasesBtn = (variant: 'default' | 'ghost') =>
    updateInfo ? (
      <Button
        type="button"
        variant={variant}
        size="sm"
        onClick={() => onOpenExternalLink(updateInfo.releaseUrl)}
      >
        <ArrowSquareOut className="size-3.5" />
        {t('settings.about.downloadFromReleasesBtn')}
      </Button>
    ) : null;

  return (
    <div className="space-y-5">
      <SettingsSectionGroup title={v3t('general.preferencesCard')}>
        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS} data-settings-row="theme">
          <div className={SETTINGS_COMPACT_LABEL_CLS}>{t('settings.theme.label')}</div>
          <ThemeSegmented className="w-fit min-w-[14rem] max-w-full" />
        </div>

        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS} data-settings-row="palette">
          <div className={SETTINGS_COMPACT_LABEL_CLS}>{t('settings.palette.label')}</div>
          <div
            role="radiogroup"
            aria-label={t('settings.palette.label')}
            data-palette-picker="true"
            className="flex flex-wrap items-center gap-1.5"
          >
            {PALETTE_SWATCHES.map(([key, labelKey, swatchBg]) => (
              <button
                key={key}
                type="button"
                role="radio"
                aria-checked={palette === key}
                data-palette-option={key}
                onClick={() => setPalette(key)}
                className="zv-palette-opt zv-focus-ring"
              >
                <span
                  aria-hidden="true"
                  style={{ background: swatchBg }}
                  className={cn(
                    'size-2.5 shrink-0 rounded-full',
                    key === 'mono' && 'ring-1 ring-black/15 dark:ring-white/25',
                  )}
                />
                <span>{t(labelKey)}</span>
              </button>
            ))}
          </div>
        </div>

        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS} data-settings-row="language">
          <div className={SETTINGS_COMPACT_LABEL_CLS}>{t('settings.language.label')}</div>
          <LanguageSelect />
        </div>

        <SettingsSectionToggleRow
          title={t('settings.desktop.autostartTitle')}
          description={
            !autostart.supported && autostart.reason
              ? autostart.reason
              : t('settings.desktop.autostartDesc')
          }
          checked={autostart.enabled}
          disabled={!autostart.supported || savingAutostart}
          onCheckedChange={onToggleAutostart}
        />

        <SettingsSectionToggleRow
          title={t('settings.desktop.closeToTrayTitle')}
          description={t('settings.desktop.closeToTrayDesc')}
          checked={closeToTrayEnabled}
          disabled={savingCloseToTray}
          onCheckedChange={onToggleCloseToTray}
        />
      </SettingsSectionGroup>

      <SettingsSectionGroup
        title={v3t('general.typographyCard')}
        right={
          isCustomTypography ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                resetTypography();
                appToast.info(t('settings.appearance.resetToast'));
              }}
            >
              <ArrowCounterClockwise className="size-3.5" />
              {t('settings.appearance.resetDefault')}
            </Button>
          ) : undefined
        }
      >
        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS}>
          <div className="flex items-baseline gap-2">
            <span className={SETTINGS_COMPACT_LABEL_CLS}>{t('settings.fontSize.label')}</span>
            <span className="text-[0.71875rem] tabular-nums text-ink-3">
              {MIN_FONT_SIZE}–{MAX_FONT_SIZE}px
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label={t('settings.fontSize.decreaseAria')}
              disabled={fontSize <= MIN_FONT_SIZE}
              onClick={() => setFontSize(fontSize - 1)}
            >
              <Minus className="size-3.5" weight="bold" />
            </Button>
            <Input
              type="number"
              min={MIN_FONT_SIZE}
              max={MAX_FONT_SIZE}
              value={fontSizeDraft}
              onChange={(e) => {
                const val = e.target.value;
                setFontSizeDraft(val);
                const n = Number(val);
                if (Number.isFinite(n) && n >= MIN_FONT_SIZE && n <= MAX_FONT_SIZE) {
                  setFontSize(n);
                }
              }}
              onBlur={() => commitFontSizeDraft(fontSizeDraft)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitFontSizeDraft(fontSizeDraft);
              }}
              aria-label={t('settings.fontSize.inputAria')}
              className="w-16 text-center tabular-nums"
            />
            <span className="min-w-5 whitespace-nowrap text-[0.75rem] text-ink-2">px</span>
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label={t('settings.fontSize.increaseAria')}
              disabled={fontSize >= MAX_FONT_SIZE}
              onClick={() => setFontSize(fontSize + 1)}
            >
              <Plus className="size-3.5" weight="bold" />
            </Button>
          </div>
        </div>

        <div className="space-y-2.5 px-3.5 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className={SETTINGS_COMPACT_LABEL_CLS}>{t('settings.font.label')}</div>
            {customFont.trim() && (
              <Button type="button" variant="ghost" size="xs" onClick={() => setCustomFont('')}>
                {t('settings.resetFontOnly')}
              </Button>
            )}
          </div>
          <FontSelector value={customFont} onChange={setCustomFont} />
        </div>
      </SettingsSectionGroup>

      <SettingsSectionGroup
        title={t('settings.about.title')}
        right={
          !inTauri ? (
            <span className="text-[11px] text-ink-3">{t('settings.about.browserMode')}</span>
          ) : undefined
        }
      >
        <div className="space-y-3 px-3.5 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-[0.8125rem] font-medium text-foreground">
                <span>{t('settings.about.currentVersion')}</span>
                <Badge variant="secondary" className="font-mono text-[0.6875rem] tabular-nums">
                  v{currentVersion}
                </Badge>
              </div>
              <div className="mt-0.5 text-[0.71875rem] text-ink-3">
                {!inTauri ? (
                  t('settings.about.browserHint')
                ) : updateStage === 'checking' ? (
                  t('settings.about.checking')
                ) : updateStage === 'up_to_date' ? (
                  <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-300">
                    <CheckCircle weight="fill" className="size-3.5 shrink-0" />
                    <span>{t('settings.about.upToDate')}</span>
                  </span>
                ) : updateStage === 'available' && updateInfo ? (
                  t('settings.about.newVersionFound', { version: updateInfo.latestVersion })
                ) : updateStage === 'downloading' && updateInfo ? (
                  t('settings.about.downloading', { version: updateInfo.latestVersion })
                ) : updateStage === 'downloaded' && updateInfo ? (
                  t('settings.about.downloadedReady', { version: updateInfo.latestVersion })
                ) : (
                  t('settings.about.inAppHint')
                )}
              </div>
            </div>

            {inTauri ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={
                  updateStage === 'checking' || updateStage === 'downloading' || installingUpdate
                }
                onClick={onCheckUpdate}
                className="shrink-0"
              >
                <ArrowsClockwise
                  className={cn('size-3.5', updateStage === 'checking' && 'animate-spin')}
                />
                {updateStage === 'checking'
                  ? t('settings.about.checkingBtn')
                  : t('settings.about.checkUpdateBtn')}
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onOpenExternalLink(`${repositoryUrl}/releases`)}
                className="shrink-0"
              >
                <ArrowSquareOut className="size-3.5" />
                {t('settings.about.goReleasesBtn')}
              </Button>
            )}
          </div>

          {inTauri && updateStage === 'available' && updateInfo && (
            <div className="space-y-2.5 rounded-[8px] border border-border-strong bg-card-subtle p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="info" className="font-mono tabular-nums">
                  v{updateInfo.latestVersion}
                </Badge>
                <span className="text-[0.78125rem] font-semibold text-foreground">
                  {t('settings.about.availableLabel')}
                </span>
                {formatReleaseDate(updateInfo.pubDate) && (
                  <span className="text-[0.6875rem] tabular-nums text-ink-3">
                    {t('settings.about.publishedAt', {
                      date: formatReleaseDate(updateInfo.pubDate) || '',
                    })}
                  </span>
                )}
                {updateInfo.downloadSize && updateInfo.downloadSize > 0 && (
                  <span className="text-[0.6875rem] tabular-nums text-ink-3">
                    · {formatMegabytes(updateInfo.downloadSize)}
                  </span>
                )}
              </div>

              {updateInfo.notes?.trim() && (
                <div className="max-h-36 overflow-y-auto whitespace-pre-wrap rounded-[7px] border border-border bg-card px-3 py-2 text-[0.75rem] leading-relaxed text-ink-2">
                  {updateInfo.notes.trim()}
                </div>
              )}

              {!updateInfo.canAutoInstall && (
                <p className="text-[0.71875rem] leading-relaxed text-ink-3">
                  {t('settings.about.unsignedHint')}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {updateInfo.canAutoInstall ? (
                  <Button type="button" variant="default" size="sm" onClick={onDownloadUpdate}>
                    <DownloadSimple className="size-3.5" />
                    {t('settings.about.downloadBtn')}
                  </Button>
                ) : (
                  openDownloadReleasesBtn('default')
                )}
                {openReleaseNotesBtn()}
              </div>
            </div>
          )}

          {inTauri && updateStage === 'downloading' && updateInfo && (
            <div className="space-y-2 rounded-[8px] border border-border bg-card-subtle p-3">
              <div className="flex items-center justify-between gap-2 text-[0.75rem]">
                <span className="font-medium text-foreground">
                  {t('settings.about.downloadingPackage', { version: updateInfo.latestVersion })}
                </span>
                <span className="font-mono text-[0.71875rem] tabular-nums text-ink-2">
                  {formatMegabytes(downloadProgress.downloaded)}
                  {downloadProgress.total && downloadProgress.total > 0
                    ? ` / ${formatMegabytes(downloadProgress.total)}`
                    : ''}
                  {downloadProgress.percent != null
                    ? ` (${Math.round(downloadProgress.percent)}%)`
                    : ''}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-[6px] bg-secondary">
                <div
                  className="h-full rounded-[6px] bg-primary transition-[width] duration-150"
                  style={{
                    width: `${Math.min(100, Math.max(4, downloadProgress.percent ?? 8))}%`,
                  }}
                />
              </div>
            </div>
          )}

          {inTauri && updateStage === 'downloaded' && updateInfo && (
            <div className="space-y-2.5 rounded-[8px] border border-emerald-500/25 bg-emerald-500/8 p-3">
              <div className="flex items-center gap-2 text-[0.78125rem] font-medium text-emerald-700 dark:text-emerald-300">
                <CheckCircle weight="fill" className="size-4 shrink-0" />
                <span>
                  {t('settings.about.verifiedReady', { version: updateInfo.latestVersion })}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={installingUpdate}
                  onClick={() => onOpenInstallConfirm(true)}
                >
                  <DownloadSimple className="size-3.5" />
                  {installingUpdate
                    ? t('settings.about.preparingInstall')
                    : t('settings.about.installAndRestart')}
                </Button>
                {openReleaseNotesBtn(installingUpdate)}
              </div>
            </div>
          )}

          {inTauri && updateStage === 'download_error' && (
            <div className="space-y-2 rounded-[8px] border border-destructive/30 bg-destructive/8 p-3">
              <div className="flex items-start gap-2 text-[0.75rem] text-destructive">
                <WarningCircle weight="fill" className="mt-0.5 size-4 shrink-0" />
                <span>{updateError || t('settings.about.downloadFailedFallback')}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={onDownloadUpdate}>
                  <ArrowsClockwise className="size-3.5" />
                  {t('settings.about.redownloadBtn')}
                </Button>
                {openDownloadReleasesBtn('ghost')}
              </div>
            </div>
          )}

          {inTauri && updateStage === 'check_error' && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-destructive/30 bg-destructive/8 px-3 py-2 text-[0.75rem] text-destructive">
              <div className="flex min-w-0 items-center gap-2">
                <WarningCircle weight="fill" className="size-4 shrink-0" />
                <span className="break-all">
                  {updateError || t('settings.about.checkFailedFallback')}
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={onCheckUpdate}
                className="shrink-0"
              >
                {t('common.retry')}
              </Button>
            </div>
          )}
        </div>

        {inTauri && (
          <SettingsSectionToggleRow
            title={t('settings.about.autoCheckTitle')}
            checked={autoCheckUpdatesEnabled}
            disabled={savingAutoCheck}
            onCheckedChange={onToggleAutoCheckUpdates}
          />
        )}

        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS}>
          <span className="text-[0.75rem] text-ink-3">{t('settings.about.openSourceRepo')}</span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => onOpenExternalLink(repositoryUrl)}
          >
            <GithubLogo className="size-3.5" />
            {t('settings.about.repoHomeBtn')}
            <ArrowSquareOut className="size-3 text-ink-3" />
          </Button>
        </div>
      </SettingsSectionGroup>

      <ConfirmDialog
        open={installConfirmOpen}
        onOpenChange={onOpenInstallConfirm}
        destructive={false}
        title={t('settings.about.installConfirmTitle', {
          version: updateInfo?.latestVersion || '',
        })}
        description={t('settings.about.installConfirmDesc')}
        confirmText={t('settings.about.installAndRestart')}
        busyText={t('settings.about.installStoppingGateway')}
        busy={installingUpdate}
        onConfirm={onConfirmInstallUpdate}
      />
    </div>
  );
}
