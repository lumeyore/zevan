import {
  ArrowsClockwise,
  CloudArrowUp,
  PlugsConnected,
  WarningCircle,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { DesktopSwitch } from '@/components/desktop-switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import {
  SETTINGS_COMPACT_DESC_CLS,
  SETTINGS_COMPACT_LABEL_CLS,
} from '@/components/settings/settings-section-card';
import { Button } from '@/components/ui/button';
import {
  type AutoSyncDebounceMinutes,
  clampRemoteBackupUploadMb,
  formatSyncTimestamp,
  GITHUB_BACKUP_WARN_THRESHOLD_MB,
  REMOTE_BACKUP_DEFAULT_UPLOAD_MB,
  REMOTE_BACKUP_MAX_UPLOAD_MB,
  REMOTE_BACKUP_MIN_UPLOAD_MB,
  type RemoteBackupConfigView,
  type RemoteBackupPolicyPatch,
  type RemoteScheduleKind,
  type RemoteSyncTrigger,
  type ScheduleIntervalHours,
} from '@/lib/settings-v3-api';
import { cn } from '@/lib/utils';
import { type SettingsV3Key, useSettingsV3Text } from '@/locales/v3/settings-cli-backup';

const DEBOUNCE_OPTIONS: readonly AutoSyncDebounceMinutes[] = [2, 5, 15];
const INTERVAL_OPTIONS: readonly ScheduleIntervalHours[] = [6, 12, 24];
const KEEP_OPTIONS = [5, 10, 20] as const;
const SKIP_SKILL_OPTIONS = [10, 20, 50] as const;
const ITEM_CLS = 'rounded-[6px]';
const MENU_CLS = 'rounded-[9px]';
const TRIG_BASE = 'h-7 px-2 text-[0.75rem]';
const TRIG_NUM = `${TRIG_BASE} tabular-nums`;
const STRIP_BTN_CLS = 'h-7 px-2.5 text-[0.71875rem]';
const SUBPANEL_CLS =
  'flex flex-wrap items-center rounded-[8px] border border-border/80 bg-card-subtle px-3 py-2 text-[0.75rem]';
const WEEKDAY_OPTIONS: ReadonlyArray<{ value: number; labelKey: SettingsV3Key }> = [
  { value: 1, labelKey: 'backup.sync.weekday1' },
  { value: 2, labelKey: 'backup.sync.weekday2' },
  { value: 3, labelKey: 'backup.sync.weekday3' },
  { value: 4, labelKey: 'backup.sync.weekday4' },
  { value: 5, labelKey: 'backup.sync.weekday5' },
  { value: 6, labelKey: 'backup.sync.weekday6' },
  { value: 7, labelKey: 'backup.sync.weekday7' },
];

function PolicySelect({
  value,
  disabled,
  onChange,
  label,
  cls,
  menu,
  align = 'start',
  options,
  data,
}: {
  value: string;
  disabled: boolean;
  onChange: (next: string) => void;
  label: string;
  cls: string;
  menu: string;
  align?: 'start' | 'end';
  options: ReadonlyArray<{ value: string; label: string }>;
  data?: Record<string, string>;
}) {
  return (
    <Select value={value} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger {...data} aria-label={label} className={cls}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align={align} className={`${menu} ${MENU_CLS}`}>
        {options.map((opt) => (
          <SelectItem key={opt.value} value={opt.value} className={ITEM_CLS}>
            {opt.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function triggerLabelKey(trigger?: RemoteSyncTrigger | null): SettingsV3Key {
  if (trigger === 'auto') return 'backup.sync.triggerAuto';
  if (trigger === 'scheduled') return 'backup.sync.triggerScheduled';
  return 'backup.sync.triggerManual';
}

export interface SettingsRemoteBackupSyncPanelProps {
  config: RemoteBackupConfigView;
  savingPolicy: boolean;
  testing: boolean;
  uploading: boolean;
  loadingSnapshots: boolean;
  onPolicyChange: (patch: RemoteBackupPolicyPatch) => void;
  onQuickTest: () => void;
  onBackupNow: () => void;
  onRefreshSnapshots: () => void;
}

/** Auto-sync on change, scheduled time sync controls, and live bottom status strip inside Remote Backup card */
export function SettingsRemoteBackupSyncPanel({
  config,
  savingPolicy,
  testing,
  uploading,
  loadingSnapshots,
  onPolicyChange,
  onQuickTest,
  onBackupNow,
  onRefreshSnapshots,
}: SettingsRemoteBackupSyncPanelProps) {
  const v3t = useSettingsV3Text();

  const autoSyncEnabled = config.autoSyncEnabled ?? false;
  const debounceMinutes: AutoSyncDebounceMinutes = config.autoSyncDebounceMinutes ?? 5;
  const scheduleEnabled = config.scheduleEnabled ?? config.schedule !== 'off';
  const scheduleKind: RemoteScheduleKind = config.scheduleKind ?? 'daily';
  const scheduleTime = config.scheduleTime ?? '02:00';
  const scheduleWeekday = config.scheduleWeekday ?? 7;
  const scheduleIntervalHours: ScheduleIntervalHours = config.scheduleIntervalHours ?? 12;
  const effectiveMaxUploadMb = clampRemoteBackupUploadMb(config.maxUploadMb);
  const effectiveSkipSkillOverMb =
    config.skipSkillOverMb && config.skipSkillOverMb > 0 ? config.skipSkillOverMb : null;
  const [maxUploadInput, setMaxUploadInput] = useState(() => String(effectiveMaxUploadMb));

  useEffect(() => {
    setMaxUploadInput(String(effectiveMaxUploadMb));
  }, [effectiveMaxUploadMb]);

  const commitMaxUploadMb = () => {
    const parsed =
      maxUploadInput.trim() === '' ? REMOTE_BACKUP_DEFAULT_UPLOAD_MB : Number(maxUploadInput);
    const clamped = clampRemoteBackupUploadMb(parsed);
    setMaxUploadInput(String(clamped));
    if (clamped !== effectiveMaxUploadMb) {
      onPolicyChange({ maxUploadMb: clamped });
    }
  };

  const showGithubLimitWarning =
    config.provider === 'github' &&
    config.includeSkills &&
    effectiveMaxUploadMb > GITHUB_BACKUP_WARN_THRESHOLD_MB;
  const hasCustomSkipValue =
    effectiveSkipSkillOverMb !== null &&
    !SKIP_SKILL_OPTIONS.includes(effectiveSkipSkillOverMb as 10 | 20 | 50);

  const syncStatus =
    config.lastSyncStatus ?? (config.lastSyncError || config.lastBackupError ? 'error' : 'idle');
  const effectiveError = config.lastSyncError ?? config.lastBackupError ?? null;
  const lastSyncFormatted = formatSyncTimestamp(config.lastSyncAt ?? config.lastBackupAt ?? null);
  const nextScheduledFormatted = formatSyncTimestamp(config.nextScheduledAt ?? null);
  const pendingAutoFormatted = formatSyncTimestamp(config.pendingAutoSyncAt ?? null);

  const statusDotClass =
    syncStatus === 'syncing' || uploading
      ? 'bg-amber-500 animate-pulse'
      : syncStatus === 'error' || effectiveError
        ? 'bg-destructive'
        : syncStatus === 'ok' || lastSyncFormatted
          ? 'bg-emerald-500'
          : 'bg-zinc-400/75 dark:bg-zinc-500';

  const summaryParts: string[] = [];
  if (syncStatus === 'syncing' || uploading) {
    summaryParts.push(v3t('backup.sync.statusSyncing'));
  } else if (lastSyncFormatted) {
    summaryParts.push(
      v3t('backup.sync.statusLast', {
        time: lastSyncFormatted,
        trigger: v3t(triggerLabelKey(config.lastSyncTrigger)),
      }),
    );
  } else {
    summaryParts.push(v3t('backup.sync.statusNever'));
  }
  if (pendingAutoFormatted) {
    summaryParts.push(v3t('backup.sync.statusPending', { time: pendingAutoFormatted }));
  }
  if (nextScheduledFormatted && scheduleEnabled) {
    summaryParts.push(v3t('backup.sync.statusNext', { time: nextScheduledFormatted }));
  }

  const keepOptions = [
    ...KEEP_OPTIONS.map((count) => ({
      value: String(count),
      label: v3t('backup.policy.keepOption', { count }),
    })),
    ...(!KEEP_OPTIONS.includes(config.keepCount as 5 | 10 | 20)
      ? [
          {
            value: String(config.keepCount),
            label: v3t('backup.policy.keepOption', { count: config.keepCount }),
          },
        ]
      : []),
  ];
  const keepSelect = (
    <PolicySelect
      value={String(config.keepCount)}
      disabled={savingPolicy}
      onChange={(next) => onPolicyChange({ keepCount: Number(next) })}
      label={v3t('backup.policy.keepLabel')}
      data={{ 'data-backup-keep-count': 'true' }}
      cls={`${TRIG_NUM} min-w-[6.25rem]`}
      menu="min-w-[7rem]"
      align="end"
      options={keepOptions}
    />
  );

  return (
    <>
      {/* Row 1: Auto-sync on config change */}
      <div data-backup-auto-sync-row="true" className="space-y-2.5 px-3.5 py-2.5">
        <div className="flex min-h-[28px] items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className={SETTINGS_COMPACT_LABEL_CLS}>{v3t('backup.sync.autoTitle')}</div>
            <div className={SETTINGS_COMPACT_DESC_CLS}>{v3t('backup.sync.autoDesc')}</div>
          </div>
          <span data-backup-auto-sync-switch="true" className="shrink-0">
            <DesktopSwitch
              checked={autoSyncEnabled}
              disabled={savingPolicy}
              ariaLabel={v3t('backup.sync.autoTitle')}
              onCheckedChange={(checked) => onPolicyChange({ autoSyncEnabled: checked })}
            />
          </span>
        </div>

        {autoSyncEnabled ? (
          <div
            data-backup-auto-sync-controls="true"
            className={cn(SUBPANEL_CLS, 'gap-x-3 gap-y-2')}
          >
            <div className="inline-flex items-center gap-2 text-ink-2">
              <span>{v3t('backup.sync.debounceLabel')}</span>
              <PolicySelect
                value={String(debounceMinutes)}
                disabled={savingPolicy}
                onChange={(next) =>
                  onPolicyChange({
                    autoSyncDebounceMinutes: Number(next) as AutoSyncDebounceMinutes,
                  })
                }
                label={v3t('backup.sync.debounceLabel')}
                data={{ 'data-backup-debounce-select': 'true' }}
                cls={`${TRIG_NUM} min-w-[7.5rem]`}
                menu="min-w-[8rem]"
                options={DEBOUNCE_OPTIONS.map((minutes) => ({
                  value: String(minutes),
                  label: v3t('backup.sync.debounceOption', { minutes }),
                }))}
              />
            </div>
            <span className="text-[0.6875rem] text-ink-3">
              {v3t('backup.sync.offlineRetryHint')}
            </span>
          </div>
        ) : null}
      </div>

      {/* Row 2: Scheduled time sync */}
      <div data-backup-schedule-row="true" className="space-y-2.5 px-3.5 py-2.5">
        <div className="flex min-h-[28px] items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className={SETTINGS_COMPACT_LABEL_CLS}>{v3t('backup.sync.scheduleTitle')}</div>
            <div className={SETTINGS_COMPACT_DESC_CLS}>{v3t('backup.sync.scheduleDesc')}</div>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            {!scheduleEnabled ? (
              <div className="inline-flex items-center gap-1.5 text-[0.71875rem] text-ink-3">
                <span>{v3t('backup.policy.keepLabel')}</span>
                {keepSelect}
              </div>
            ) : null}
            <span data-backup-schedule-switch="true" className="shrink-0">
              <DesktopSwitch
                checked={scheduleEnabled}
                disabled={savingPolicy}
                ariaLabel={v3t('backup.sync.scheduleTitle')}
                onCheckedChange={(checked) => onPolicyChange({ scheduleEnabled: checked })}
              />
            </span>
          </div>
        </div>

        {scheduleEnabled ? (
          <div data-backup-schedule-controls="true" className={cn(SUBPANEL_CLS, 'gap-2')}>
            <PolicySelect
              value={scheduleKind}
              disabled={savingPolicy}
              onChange={(next) => onPolicyChange({ scheduleKind: next as RemoteScheduleKind })}
              label={v3t('backup.sync.kindAria')}
              data={{ 'data-backup-schedule-kind': 'true' }}
              cls={`${TRIG_BASE} min-w-[6.75rem]`}
              menu="min-w-[7.5rem]"
              options={[
                { value: 'daily', label: v3t('backup.sync.kindDaily') },
                { value: 'weekly', label: v3t('backup.sync.kindWeekly') },
                { value: 'interval', label: v3t('backup.sync.kindInterval') },
              ]}
            />

            {scheduleKind === 'weekly' ? (
              <span data-backup-schedule-weekday="true" className="inline-flex">
                <PolicySelect
                  value={String(scheduleWeekday)}
                  disabled={savingPolicy}
                  onChange={(next) => onPolicyChange({ scheduleWeekday: Number(next) })}
                  label={v3t('backup.sync.weekdayAria')}
                  cls={`${TRIG_BASE} min-w-[5rem]`}
                  menu="min-w-[5.5rem]"
                  options={WEEKDAY_OPTIONS.map((opt) => ({
                    value: String(opt.value),
                    label: v3t(opt.labelKey),
                  }))}
                />
              </span>
            ) : null}

            {scheduleKind === 'daily' || scheduleKind === 'weekly' ? (
              <input
                type="time"
                value={scheduleTime}
                disabled={savingPolicy}
                data-backup-schedule-time="true"
                aria-label={v3t('backup.sync.timeAria')}
                onChange={(e) => {
                  const val = e.target.value.trim();
                  if (/^\d{2}:\d{2}$/.test(val)) {
                    onPolicyChange({ scheduleTime: val });
                  }
                }}
                className="zv-input-base h-7 w-auto px-2 font-mono text-[0.75rem] tabular-nums"
              />
            ) : (
              <span data-backup-schedule-interval="true" className="inline-flex">
                <PolicySelect
                  value={String(scheduleIntervalHours)}
                  disabled={savingPolicy}
                  onChange={(next) =>
                    onPolicyChange({
                      scheduleIntervalHours: Number(next) as ScheduleIntervalHours,
                    })
                  }
                  label={v3t('backup.sync.intervalAria')}
                  cls={`${TRIG_NUM} min-w-[6.25rem]`}
                  menu="min-w-[7rem]"
                  options={INTERVAL_OPTIONS.map((hours) => ({
                    value: String(hours),
                    label: v3t('backup.sync.intervalOption', { hours }),
                  }))}
                />
              </span>
            )}

            <div className="ml-auto inline-flex items-center gap-1.5 text-ink-2">
              <span className="text-[0.71875rem] text-ink-3">{v3t('backup.policy.keepLabel')}</span>
              {keepSelect}
            </div>
          </div>
        ) : null}
      </div>

      {/* Row 3: Upload size limit and oversized skill skip */}
      <div data-backup-limits-row="true" className="space-y-2 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-[0.75rem]">
          <div className="inline-flex items-center gap-2 text-ink-2">
            <span>{v3t('backup.limits.maxUploadLabel')}</span>
            <div className="relative">
              <input
                type="number"
                min={REMOTE_BACKUP_MIN_UPLOAD_MB}
                max={REMOTE_BACKUP_MAX_UPLOAD_MB}
                step={1}
                disabled={savingPolicy}
                data-backup-policy-max-upload="true"
                aria-label={v3t('backup.limits.maxUploadAria')}
                value={maxUploadInput}
                onChange={(e) => setMaxUploadInput(e.target.value)}
                onBlur={commitMaxUploadMb}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur();
                  }
                }}
                className="zv-input-base h-7 w-[5.5rem] pr-8 pl-2 text-[0.75rem] tabular-nums"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-[0.6875rem] font-medium text-ink-3"
              >
                MB
              </span>
            </div>
          </div>

          <div className="inline-flex items-center gap-2 text-ink-2">
            <span>{v3t('backup.limits.skipSkillLabel')}</span>
            <PolicySelect
              value={effectiveSkipSkillOverMb ? String(effectiveSkipSkillOverMb) : '0'}
              disabled={savingPolicy}
              onChange={(next) => {
                const parsed = Number(next);
                onPolicyChange({ skipSkillOverMb: parsed > 0 ? parsed : null });
              }}
              label={v3t('backup.limits.skipSkillAria')}
              data={{ 'data-backup-policy-skip-skill': 'true' }}
              cls={`${TRIG_NUM} min-w-[6.5rem]`}
              menu="min-w-[7rem]"
              align="end"
              options={[
                { value: '0', label: v3t('backup.limits.skipOff') },
                ...SKIP_SKILL_OPTIONS.map((mb) => ({
                  value: String(mb),
                  label: v3t('backup.limits.skipOption', { mb }),
                })),
                ...(hasCustomSkipValue && effectiveSkipSkillOverMb !== null
                  ? [
                      {
                        value: String(effectiveSkipSkillOverMb),
                        label: v3t('backup.limits.skipOption', { mb: effectiveSkipSkillOverMb }),
                      },
                    ]
                  : []),
              ]}
            />
          </div>
        </div>

        {showGithubLimitWarning ? (
          <div
            data-backup-github-limit-warning="true"
            className="flex items-start gap-2 rounded-[7px] border border-amber-500/25 bg-amber-500/10 px-3 py-1.5 text-[0.71875rem] leading-relaxed text-amber-800 dark:text-amber-200"
          >
            <WarningCircle weight="fill" className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{v3t('backup.limits.githubWarning')}</span>
          </div>
        ) : null}
      </div>

      {/* Bottom status strip with live status dot, summary, Test Connection, and Backup Now */}
      <div
        data-backup-status-strip="true"
        className="flex flex-wrap items-center justify-between gap-3 bg-card-subtle px-3.5 py-2.5"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2 text-[0.71875rem] tabular-nums text-ink-2">
          <span
            aria-hidden="true"
            data-backup-status-dot={syncStatus}
            className={cn('size-[6px] shrink-0 rounded-full', statusDotClass)}
          />
          <div className="min-w-0 flex-1">
            <div className="truncate">{summaryParts.join(' · ')}</div>
            {effectiveError ? (
              <div className="truncate text-[0.6875rem] text-destructive">
                {v3t('backup.sync.statusError', { error: effectiveError })}
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={loadingSnapshots}
            onClick={onRefreshSnapshots}
            className="h-7 px-2 text-[0.71875rem] text-ink-2 hover:text-foreground"
          >
            <ArrowsClockwise
              className={cn('size-3', loadingSnapshots && 'animate-spin')}
              aria-hidden="true"
            />
            <span>
              {loadingSnapshots ? v3t('backup.policy.refreshing') : v3t('backup.policy.refreshBtn')}
            </span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={testing || uploading}
            data-backup-quick-test="true"
            onClick={onQuickTest}
            className={STRIP_BTN_CLS}
          >
            <PlugsConnected className="size-3" aria-hidden="true" />
            <span>{testing ? v3t('backup.form.testing') : v3t('backup.form.testBtn')}</span>
          </Button>
          <Button
            type="button"
            variant="default"
            size="xs"
            disabled={uploading || testing}
            data-backup-now-btn="true"
            onClick={onBackupNow}
            className={STRIP_BTN_CLS}
          >
            <CloudArrowUp className="size-3.5" aria-hidden="true" />
            <span>
              {uploading ? v3t('backup.remoteBackingUp') : v3t('backup.remoteBackupNowBtn')}
            </span>
          </Button>
        </div>
      </div>
    </>
  );
}
