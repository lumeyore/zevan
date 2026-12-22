import { FloppyDisk } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import { PinToolsTrigger } from '@/components/pin-tool-controls';
import {
  SETTINGS_COMPACT_DESC_CLS,
  SETTINGS_COMPACT_LABEL_CLS,
  SETTINGS_COMPACT_ROW_CLS,
  SETTINGS_COMPACT_START_ROW_CLS,
  SettingsSectionGroup,
} from '@/components/settings/settings-section-card';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label } from '@/components/ui/input';
import { EASE_OUT } from '@/lib/ease';
import { useI18n } from '@/lib/i18n';
import { useSettingsV3Text } from '@/locales/v3/settings-cli-backup';

export type GatewayTextFieldKey = 'listen' | 'retentionDays' | 'onDemandThreshold';

export interface GatewayDraftValues {
  listen: string;
  retentionDays: string;
  onDemandThreshold: string;
  recordPayloads: boolean;
  freezeSessionTools: boolean;
  onDemandToolDiscovery: boolean;
}

export type GatewayFieldErrors = Record<GatewayTextFieldKey, string | null>;

export const EMPTY_GATEWAY_ERRORS: GatewayFieldErrors = {
  listen: null,
  retentionDays: null,
  onDemandThreshold: null,
};

export interface SettingsGatewaySectionProps {
  drafts: GatewayDraftValues;
  errors: GatewayFieldErrors;
  dirtyFieldCount: number;
  saveState: ButtonState;
  savedFreezeSessionTools: boolean;
  frozenPendingSessions: number;
  syncingTools: boolean;
  globalPinnedCount: number;
  onTextChange: (key: GatewayTextFieldKey, value: string) => void;
  onRecordPayloadsChange: (checked: boolean) => void;
  onFreezeSessionToolsChange: (checked: boolean) => void;
  onOnDemandToolDiscoveryChange: (checked: boolean) => void;
  onSyncTools: () => void;
  onGlobalPinsSaved: () => void;
  onReset: () => void;
  onSave: () => void;
}

function TipLabel({
  label,
  tip,
  aria,
  asLabel,
  className,
}: {
  label: string;
  tip: string;
  aria: string;
  asLabel?: boolean;
  className?: string;
}) {
  return (
    <div
      className={className ? `flex items-center gap-1.5 ${className}` : 'flex items-center gap-1.5'}
    >
      {asLabel ? (
        <Label className={SETTINGS_COMPACT_LABEL_CLS}>{label}</Label>
      ) : (
        <span className={SETTINGS_COMPACT_LABEL_CLS}>{label}</span>
      )}
      <InfoTooltip ariaLabel={aria} side="top" align="start" content={tip} />
    </div>
  );
}

/** MCP Gateway settings panel with tool exposure policy, prefix cache, listener, and contextual save bar */
export function SettingsGatewaySection({
  drafts,
  errors,
  dirtyFieldCount,
  saveState,
  savedFreezeSessionTools,
  frozenPendingSessions,
  syncingTools,
  globalPinnedCount,
  onTextChange,
  onRecordPayloadsChange,
  onFreezeSessionToolsChange,
  onOnDemandToolDiscoveryChange,
  onSyncTools,
  onGlobalPinsSaved,
  onReset,
  onSave,
}: SettingsGatewaySectionProps) {
  const { t } = useI18n();
  const v3t = useSettingsV3Text();
  const reduce = useReducedMotion() ?? false;

  return (
    <div className="space-y-5">
      <SettingsSectionGroup title={v3t('gateway.toolsCard')}>
        <div className={SETTINGS_COMPACT_ROW_CLS}>
          <div className="min-w-0 flex-1">
            <TipLabel
              label={t('settings.basic.onDemandToolDiscovery')}
              aria={t('settings.basic.onDemandToolDiscoveryTooltipAria')}
              tip={t('settings.basic.onDemandToolDiscoveryTooltip')}
            />
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <div className="flex items-center gap-2.5">
              {drafts.onDemandToolDiscovery && (
                <div className="flex items-center gap-1.5">
                  <span className="text-[0.71875rem] text-ink-3">
                    {v3t('gateway.thresholdLabel')}
                  </span>
                  <Input
                    type="number"
                    min={1}
                    max={200}
                    step={1}
                    aria-label={v3t('gateway.thresholdAria')}
                    value={drafts.onDemandThreshold}
                    error={Boolean(errors.onDemandThreshold)}
                    onChange={(e) => onTextChange('onDemandThreshold', e.target.value)}
                    className="h-7 w-16 text-right text-[0.75rem] tabular-nums"
                  />
                </div>
              )}
              <DesktopSwitch
                checked={drafts.onDemandToolDiscovery}
                onCheckedChange={onOnDemandToolDiscoveryChange}
                ariaLabel={t('settings.basic.onDemandToolDiscovery')}
              />
            </div>
            <FieldError message={errors.onDemandThreshold} className="text-right" />
          </div>
        </div>

        <div className={SETTINGS_COMPACT_ROW_CLS}>
          <div className="min-w-0 flex-1">
            <div className={SETTINGS_COMPACT_LABEL_CLS}>{v3t('gateway.pinnedTitle')}</div>
            <div className={SETTINGS_COMPACT_DESC_CLS}>
              {globalPinnedCount > 0
                ? v3t('gateway.pinnedDescCount', { count: globalPinnedCount })
                : v3t('gateway.pinnedDescNone')}
            </div>
          </div>
          <div className="shrink-0">
            <PinToolsTrigger
              project={null}
              pinnedCount={globalPinnedCount}
              size="settings"
              onSaved={onGlobalPinsSaved}
            />
          </div>
        </div>

        <div className={SETTINGS_COMPACT_ROW_CLS}>
          <div className="min-w-0 flex-1">
            <TipLabel
              label={t('terms.prefixCacheProtection')}
              aria={t('settings.runtime.cacheProtectionTooltipAria')}
              tip={t('settings.runtime.cacheProtectionTooltip')}
            />
          </div>
          <div className="flex shrink-0 items-center gap-2.5">
            {savedFreezeSessionTools && (frozenPendingSessions > 0 || syncingTools) && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={syncingTools}
                onClick={onSyncTools}
                className="h-7 gap-1.5 px-2.5 text-[0.71875rem]"
              >
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-amber-500" />
                <span className="tabular-nums">
                  {syncingTools
                    ? t('settings.runtime.syncing')
                    : t('settings.runtime.syncCount', { count: frozenPendingSessions })}
                </span>
              </Button>
            )}
            <DesktopSwitch
              checked={drafts.freezeSessionTools}
              onCheckedChange={onFreezeSessionToolsChange}
              ariaLabel={t('terms.prefixCacheProtection')}
            />
          </div>
        </div>
      </SettingsSectionGroup>

      <SettingsSectionGroup title={v3t('gateway.networkCard')}>
        <div className={SETTINGS_COMPACT_START_ROW_CLS}>
          <div className="min-w-0 pt-0.5">
            <TipLabel
              asLabel
              label={t('settings.runtime.listenLabel')}
              aria={t('settings.runtime.listenTooltipAria')}
              tip={t('settings.runtime.listenTooltip')}
            />
            <div className="mt-0.5 text-[0.71875rem] text-ink-3">
              {t('settings.runtime.restartHint')}
            </div>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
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

        <div className={SETTINGS_COMPACT_START_ROW_CLS}>
          <TipLabel
            asLabel
            className="pt-1"
            label={t('settings.runtime.retentionLabel')}
            aria={t('settings.runtime.retentionTooltipAria')}
            tip={t('settings.runtime.retentionTooltip')}
          />
          <div className="flex shrink-0 flex-col items-end gap-1">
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

        <div className={SETTINGS_COMPACT_ROW_CLS}>
          <TipLabel
            className="min-w-0"
            label={t('settings.runtime.recordPayloadsLabel')}
            aria={t('settings.runtime.recordPayloadsTooltipAria')}
            tip={t('settings.runtime.recordPayloadsTooltip')}
          />
          <DesktopSwitch
            checked={drafts.recordPayloads}
            onCheckedChange={onRecordPayloadsChange}
            ariaLabel={t('settings.runtime.recordPayloadsLabel')}
          />
        </div>
      </SettingsSectionGroup>

      <AnimatePresence initial={false}>
        {(dirtyFieldCount > 0 || saveState !== 'idle') && (
          <motion.div
            key="gateway-save-bar"
            data-testid="gateway-save-bar"
            initial={reduce ? false : { opacity: 0, y: 10 }}
            animate={{
              opacity: 1,
              y: 0,
              transition: reduce ? { duration: 0 } : { duration: 0.16, ease: EASE_OUT },
            }}
            exit={
              reduce
                ? undefined
                : { opacity: 0, y: 8, transition: { duration: 0.12, ease: EASE_OUT } }
            }
            className="sticky bottom-2 z-[35] mr-11 flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-border-strong bg-popover px-4 py-2.5 shadow-[0_12px_32px_-8px_rgba(15,23,42,0.22)] xl:mr-0 dark:shadow-[0_14px_36px_-8px_rgba(0,0,0,0.65)]"
          >
            <span className="text-[0.78125rem] font-medium tabular-nums text-foreground">
              {dirtyFieldCount > 0
                ? v3t('gateway.saveBarDirty', { count: dirtyFieldCount })
                : saveState === 'success'
                  ? t('settings.save.barSaved')
                  : t('settings.save.barSyncing')}
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={dirtyFieldCount === 0 || saveState === 'loading'}
                onClick={onReset}
                className="h-7.5 rounded-lg px-3 text-[13px]"
              >
                {v3t('gateway.saveBarReset')}
              </Button>
              <StatefulButton
                size="sm"
                state={saveState}
                loadingText={t('settings.save.savingBtn')}
                successText={t('settings.save.savedBtn')}
                errorText={t('settings.save.saveErrorBtn')}
                icon={<FloppyDisk weight="fill" className="size-3.5" />}
                onClick={onSave}
                className="h-7.5 rounded-lg px-3.5 text-[13px]"
              >
                {t('common.save')}
              </StatefulButton>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
