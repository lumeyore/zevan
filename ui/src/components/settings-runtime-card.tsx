import type React from 'react';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import { PinToolsTrigger } from '@/components/pin-tool-controls';
import { FieldError, Input, Label } from '@/components/ui/input';
import { useI18n } from '@/lib/i18n';

export const SETTINGS_ROW_LABEL_CLS = 'text-[0.8125rem] font-medium text-foreground';
export const SETTINGS_ROW_DESC_CLS = 'mt-0.5 text-[0.71875rem] leading-relaxed text-ink-3';
export const SETTINGS_ROW_CLS = 'flex items-center justify-between gap-4 px-4 py-3';
const SETTINGS_START_ROW_CLS = 'flex items-start justify-between gap-4 px-4 py-3';

export type RuntimeFieldKey = 'listen' | 'retentionDays';

export type RuntimeFieldErrors = Record<RuntimeFieldKey, string | null>;

export const EMPTY_RUNTIME_ERRORS: RuntimeFieldErrors = {
  listen: null,
  retentionDays: null,
};

export interface RuntimeDraftValues {
  listen: string;
  retentionDays: string;
  recordPayloads: boolean;
  freezeSessionTools: boolean;
  onDemandToolDiscovery: boolean;
}

/** Render shared settings card container with hairline row dividers */
export function SettingsCard({
  title,
  right,
  children,
}: {
  title: string;
  right?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-[10px] border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <span className="text-[0.8125rem] font-semibold text-foreground">{title}</span>
        {right}
      </div>
      <div className="divide-y divide-border">{children}</div>
    </section>
  );
}

/** Render standard settings toggle row with optional description */
export function SettingsToggleRow({
  title,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  title: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <div className={SETTINGS_ROW_CLS}>
      <div className="min-w-0">
        <div className={SETTINGS_ROW_LABEL_CLS}>{title}</div>
        {description && <div className={SETTINGS_ROW_DESC_CLS}>{description}</div>}
      </div>
      <div className="shrink-0">
        <DesktopSwitch
          checked={checked}
          disabled={disabled}
          onCheckedChange={onCheckedChange}
          ariaLabel={title}
        />
      </div>
    </div>
  );
}

export interface SettingsRuntimeCardProps {
  dataDir: string;
  drafts: RuntimeDraftValues;
  errors: RuntimeFieldErrors;
  savedFreezeSessionTools: boolean;
  frozenPendingSessions: number;
  syncingTools: boolean;
  globalPinnedCount?: number;
  onTextChange: (key: RuntimeFieldKey, value: string) => void;
  onRecordPayloadsChange: (checked: boolean) => void;
  onFreezeSessionToolsChange: (checked: boolean) => void;
  onOnDemandToolDiscoveryChange: (checked: boolean) => void;
  onSyncTools: () => void;
  onGlobalPinsSaved?: () => void;
}

/** Render basic runtime settings card */
export function SettingsRuntimeCard({
  dataDir,
  drafts,
  errors,
  savedFreezeSessionTools,
  frozenPendingSessions,
  syncingTools,
  globalPinnedCount = 0,
  onTextChange,
  onRecordPayloadsChange,
  onFreezeSessionToolsChange,
  onOnDemandToolDiscoveryChange,
  onSyncTools,
  onGlobalPinsSaved,
}: SettingsRuntimeCardProps) {
  const { t } = useI18n();
  return (
    <SettingsCard
      title={t('settings.runtime.title')}
      right={<span className="truncate font-mono text-[0.71875rem] text-ink-3">{dataDir}</span>}
    >
      <div className={SETTINGS_START_ROW_CLS}>
        <div className="pt-1">
          <div className="flex items-center gap-1.5">
            <Label className={SETTINGS_ROW_LABEL_CLS}>{t('settings.runtime.listenLabel')}</Label>
            <InfoTooltip
              ariaLabel={t('settings.runtime.listenTooltipAria')}
              side="top"
              align="start"
              content={t('settings.runtime.listenTooltip')}
            />
          </div>
          <div className="mt-0.5 text-[0.71875rem] text-ink-3">
            {t('settings.runtime.restartHint')}
          </div>
        </div>
        <div className="flex flex-col items-end gap-1">
          <Input
            value={drafts.listen}
            error={Boolean(errors.listen)}
            onChange={(e) => onTextChange('listen', e.target.value)}
            placeholder="127.0.0.1:18765"
            className="w-[12.5rem] font-mono text-[0.75rem]"
          />
          <FieldError message={errors.listen} className="text-right" />
        </div>
      </div>

      <div className={SETTINGS_START_ROW_CLS}>
        <div className="flex items-center gap-1.5 pt-1.5">
          <Label className={SETTINGS_ROW_LABEL_CLS}>{t('settings.runtime.retentionLabel')}</Label>
          <InfoTooltip
            ariaLabel={t('settings.runtime.retentionTooltipAria')}
            side="top"
            align="start"
            content={t('settings.runtime.retentionTooltip')}
          />
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <div className="flex items-center gap-2">
            <Input
              type="number"
              min={1}
              step={1}
              value={drafts.retentionDays}
              error={Boolean(errors.retentionDays)}
              onChange={(e) => onTextChange('retentionDays', e.target.value)}
              className="w-16 text-right tabular-nums"
            />
            <span className="min-w-[2rem] shrink-0 whitespace-nowrap text-left text-[0.75rem] text-ink-2">
              {t('time.daysUnit')}
            </span>
          </div>
          <FieldError message={errors.retentionDays} className="text-right" />
        </div>
      </div>

      <div className={SETTINGS_ROW_CLS}>
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={SETTINGS_ROW_LABEL_CLS}>
            {t('settings.runtime.recordPayloadsLabel')}
          </span>
          <InfoTooltip
            ariaLabel={t('settings.runtime.recordPayloadsTooltipAria')}
            side="top"
            align="start"
            content={t('settings.runtime.recordPayloadsTooltip')}
          />
        </div>
        <DesktopSwitch
          checked={drafts.recordPayloads}
          onCheckedChange={onRecordPayloadsChange}
          ariaLabel={t('settings.runtime.recordPayloadsLabel')}
        />
      </div>

      <div className={SETTINGS_ROW_CLS}>
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={SETTINGS_ROW_LABEL_CLS}>{t('terms.prefixCacheProtection')}</span>
          <InfoTooltip
            ariaLabel={t('settings.runtime.cacheProtectionTooltipAria')}
            side="top"
            align="start"
            content={t('settings.runtime.cacheProtectionTooltip')}
          />
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          {savedFreezeSessionTools && (frozenPendingSessions > 0 || syncingTools) && (
            <button
              type="button"
              disabled={syncingTools}
              onClick={onSyncTools}
              className="inline-flex h-7 items-center gap-1.5 rounded-[6px] border border-border-strong bg-card px-2.5 text-[0.71875rem] font-medium text-foreground transition-colors hover:bg-card-subtle disabled:pointer-events-none disabled:opacity-55 cursor-pointer"
            >
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-amber-500" />
              <span className="tabular-nums">
                {syncingTools
                  ? t('settings.runtime.syncing')
                  : t('settings.runtime.syncCount', { count: frozenPendingSessions })}
              </span>
            </button>
          )}
          <DesktopSwitch
            checked={drafts.freezeSessionTools}
            onCheckedChange={onFreezeSessionToolsChange}
            ariaLabel={t('terms.prefixCacheProtection')}
          />
        </div>
      </div>

      <div className={SETTINGS_ROW_CLS}>
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={SETTINGS_ROW_LABEL_CLS}>
            {t('settings.basic.onDemandToolDiscovery')}
          </span>
          <InfoTooltip
            ariaLabel={t('settings.basic.onDemandToolDiscoveryTooltipAria')}
            side="top"
            align="start"
            content={t('settings.basic.onDemandToolDiscoveryTooltip')}
          />
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          {drafts.onDemandToolDiscovery && (
            <PinToolsTrigger
              project={null}
              pinnedCount={globalPinnedCount}
              size="settings"
              onSaved={() => onGlobalPinsSaved?.()}
            />
          )}
          <DesktopSwitch
            checked={drafts.onDemandToolDiscovery}
            onCheckedChange={onOnDemandToolDiscoveryChange}
            ariaLabel={t('settings.basic.onDemandToolDiscovery')}
          />
        </div>
      </div>
    </SettingsCard>
  );
}
