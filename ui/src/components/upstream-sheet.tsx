import { Lightning, Plus, Sparkle, Trash, X } from '@phosphor-icons/react';
import { useRef } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { StatefulButton } from '@/components/motion/button/stateful';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FieldError, Input } from '@/components/ui/input';
import { AppDrawer } from '@/components/ui/overlays';
import { UpstreamFormSection } from '@/components/upstream-form-section';
import { IconPickerPopover, UpstreamIconButton } from '@/components/upstream-icon';
import { UpstreamJsonPanel } from '@/components/upstream-json-panel';
import {
  FieldLabel,
  resolveIdleSleepSec,
  SHEET_FOCUS_RING,
  TransportSegmented,
  UpstreamTestResultCard,
  validateIdleSleepMinutes,
} from '@/components/upstream-sheet-fields';
import type { UpstreamSavedContext } from '@/components/use-upstream-sheet-actions';
import { useUpstreamSheetController } from '@/components/use-upstream-sheet-controller';
import type { UpstreamDetail } from '@/lib/api';
import { getCacheProtectionFooterHint, useCacheProtectionState } from '@/lib/cache-protection';
import { useI18n } from '@/lib/i18n';
import { useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';

export { resolveIdleSleepSec, type UpstreamSavedContext, validateIdleSleepMinutes };

interface UpstreamSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  detail: UpstreamDetail | null;
  defaultScope?: string;
  projects: string[];
  onSaved: (saved?: UpstreamSavedContext) => void;
}

export function UpstreamSheet({
  open,
  onOpenChange,
  detail,
  defaultScope = 'global',
  projects,
  onSaved,
}: UpstreamSheetProps) {
  const { t } = useI18n();
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';
  const { freezeSessionTools } = useCacheProtectionState();
  const iconButtonRef = useRef<HTMLButtonElement | null>(null);
  const ctrl = useUpstreamSheetController({ open, onOpenChange, detail, defaultScope, onSaved });
  const closeLabel = t('common.close');

  return (
    <>
      <AppDrawer
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) ctrl.requestClose();
          else onOpenChange(true);
        }}
        side="right"
        ariaLabel={
          ctrl.isEdit
            ? t('upstreamsForm.sheet.editAria', { name: detail?.name ?? '' })
            : t('upstreams.page.addService')
        }
        labels={{ close: closeLabel }}
        className="w-[min(500px,calc(100%-24px))]"
      >
        {/* Drawer header and underline tabs */}
        <div className="shrink-0 border-b border-border px-5 pt-3.5">
          <div className="flex items-center justify-between gap-3 pb-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <UpstreamIconButton
                ref={iconButtonRef}
                icon={ctrl.form.icon}
                size="lg"
                placeholderWhenEmpty={!ctrl.isEdit}
                showEditBadge={ctrl.isEdit}
                active={ctrl.iconPickerOpen}
                tooltipDisabled={ctrl.iconPickerOpen}
                ariaExpanded={ctrl.iconPickerOpen}
                ariaHaspopup="dialog"
                onClick={() => ctrl.setIconPickerOpen((prev) => !prev)}
              />
              <h2 className="truncate text-[0.90625rem] font-semibold text-foreground">
                {ctrl.isEdit
                  ? `${detail?.definition.title || detail?.name}`
                  : t('upstreams.page.addService')}
              </h2>
              {ctrl.isEdit && detail && (
                <Badge variant="secondary">
                  {detail.scope === 'global' ? t('common.global') : detail.scope}
                </Badge>
              )}
            </div>
            <button
              type="button"
              aria-label={closeLabel}
              onClick={ctrl.requestClose}
              className="grid size-7 shrink-0 place-items-center rounded-[7px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
            >
              <X className="size-4" />
            </button>
          </div>

          <div className="flex items-center justify-between gap-2">
            <div
              role="tablist"
              aria-label={t('upstreamsForm.sheet.configModeAria')}
              className="flex items-center gap-4"
            >
              {(['form', 'json'] as const).map((tabKey) => {
                const active = ctrl.mode === tabKey;
                return (
                  <button
                    key={tabKey}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => ctrl.handleSwitchMode(tabKey)}
                    className={cn(
                      'relative -mb-px inline-flex items-center gap-1.5 border-b-2 pb-2 text-[0.78125rem] transition-colors cursor-pointer select-none',
                      SHEET_FOCUS_RING,
                      active
                        ? 'border-foreground font-semibold text-foreground'
                        : 'border-transparent font-medium text-ink-2 hover:text-foreground',
                    )}
                  >
                    {tabKey === 'json' && (
                      <span className="font-mono text-[0.6875rem] opacity-80">{'{ }'}</span>
                    )}
                    <span>
                      {tabKey === 'form'
                        ? t('upstreamsForm.sheet.tabForm')
                        : t('upstreamsForm.sheet.tabJson')}
                    </span>
                  </button>
                );
              })}
            </div>

            {!ctrl.isEdit && (
              <button
                type="button"
                data-testid="smart-paste-btn"
                onClick={() => void ctrl.handleSmartPaste()}
                className={cn(
                  'mb-1 inline-flex h-6.5 items-center gap-1 rounded-[6px] px-2 text-[0.71875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer select-none',
                  SHEET_FOCUS_RING,
                )}
              >
                <Sparkle className="size-3.5" />
                <span>{t('upstreamsForm.sheet.smartPaste')}</span>
              </button>
            )}
          </div>
        </div>

        {/* Scrollable body */}
        <div
          className="min-w-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden px-5 pt-3.5 pb-6"
          data-drawer-no-drag
        >
          {ctrl.mode === 'form' && (
            <TransportSegmented value={ctrl.form.transport} onChange={ctrl.handleChangeTransport} />
          )}

          {!ctrl.isEdit && (
            <div data-testid="add-scope-name-row" className="grid grid-cols-2 gap-3">
              <div className="min-w-0 space-y-1.5">
                <FieldLabel
                  label={t('upstreamsForm.sheet.scopeLabel')}
                  tip={t('upstreamsForm.sheet.scopeTip')}
                />
                <Select value={ctrl.scope} onValueChange={ctrl.setScope}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="global">{t('common.global')}</SelectItem>
                    {projects.map((p) => (
                      <SelectItem key={p} value={p}>
                        {p}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="min-w-0 space-y-1.5">
                <div className="flex items-center justify-between gap-1">
                  <FieldLabel
                    label={t('upstreamsForm.sheet.serviceNameLabel')}
                    required={ctrl.mode === 'form'}
                    tip={
                      ctrl.mode === 'json'
                        ? t('upstreamsForm.sheet.serviceNameTipJson')
                        : t('upstreamsForm.sheet.serviceNameTipForm')
                    }
                  />
                  {ctrl.mode === 'form' && !ctrl.aliasExpanded && (
                    <button
                      type="button"
                      data-testid="expand-alias-btn"
                      onClick={ctrl.expandAlias}
                      className="inline-flex h-5 items-center gap-0.5 rounded-[5px] px-1 text-[0.6875rem] font-medium text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                    >
                      <Plus className="size-3" />
                      <span>{t('upstreamsForm.form.displayAlias')}</span>
                    </button>
                  )}
                </div>
                <Input
                  value={ctrl.name}
                  error={Boolean(ctrl.effectiveNameError)}
                  onPaste={ctrl.mode === 'form' ? ctrl.handleFormJsonPaste : undefined}
                  onChange={(e) => ctrl.handleNameChange(e.target.value)}
                  placeholder="my-mcp"
                  className="font-mono"
                />
                <FieldError message={ctrl.effectiveNameError} />
              </div>
            </div>
          )}

          {ctrl.mode === 'form' ? (
            <UpstreamFormSection ctrl={ctrl} isDark={isDark} />
          ) : (
            <UpstreamJsonPanel ctrl={ctrl} detail={detail} />
          )}

          {ctrl.actions.testResult && <UpstreamTestResultCard result={ctrl.actions.testResult} />}
        </div>

        {/* Footer action bar */}
        <div className="shrink-0 border-t border-border bg-card-subtle px-5 py-3">
          {freezeSessionTools && (
            <p className="mb-2 text-[0.6875rem] text-ink-3">{getCacheProtectionFooterHint()}</p>
          )}
          <div className="flex items-center justify-between gap-2">
            <div>
              {ctrl.isEdit && (
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => ctrl.actions.setConfirmDeleteOpen(true)}
                >
                  <Trash className="size-3.5" />
                  {t('upstreamsForm.sheet.deleteServiceBtn')}
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <StatefulButton
                variant="outline"
                size="sm"
                disabled={ctrl.isSubmitDisabledByJson}
                state={ctrl.actions.testBtnState}
                loadingText={t('upstreams.page.testingBtn')}
                successText={t('upstreams.page.connectedBtn')}
                errorText={t('upstreams.page.failedBtn')}
                icon={<Lightning weight="regular" className="size-3.5" />}
                onClick={() => void ctrl.actions.handleTestConnection()}
              >
                {t('upstreams.tools.testConnection')}
              </StatefulButton>
              <StatefulButton
                variant="primary"
                size="sm"
                disabled={ctrl.isSubmitDisabledByJson}
                state={ctrl.actions.saveBtnState}
                loadingText={t('upstreams.override.saving')}
                successText={t('upstreams.override.saved')}
                errorText={t('upstreamsForm.sheet.saveFailedBtn')}
                onClick={() => void ctrl.actions.handleSave()}
                className="px-3.5"
              >
                <span className="inline-flex items-center gap-1.5">
                  {ctrl.isDirty && ctrl.actions.saveBtnState === 'idle' && (
                    <span
                      aria-hidden="true"
                      data-testid="sheet-dirty-dot"
                      title={t('upstreamsForm.sheet.dirtyDotTip')}
                      className="size-1.5 shrink-0 rounded-full bg-amber-400 dark:bg-amber-500"
                    />
                  )}
                  <span>{t('upstreamsForm.sheet.saveConfigBtn')}</span>
                </span>
              </StatefulButton>
            </div>
          </div>
        </div>
      </AppDrawer>

      <IconPickerPopover
        open={open && ctrl.iconPickerOpen}
        onOpenChange={ctrl.setIconPickerOpen}
        anchorRef={iconButtonRef}
        value={ctrl.form.icon}
        allowEmpty={!ctrl.isEdit}
        onSelect={ctrl.handleSelectIcon}
      />

      <ConfirmDialog
        open={ctrl.confirmDiscardOpen}
        onOpenChange={ctrl.setConfirmDiscardOpen}
        title={t('upstreamsForm.sheet.discardTitle')}
        description={t('upstreamsForm.sheet.discardDesc')}
        cancelText={t('upstreamsForm.sheet.keepEditingBtn')}
        confirmText={t('upstreamsForm.sheet.discardConfirmBtn')}
        destructive
        onConfirm={() => {
          ctrl.setConfirmDiscardOpen(false);
          onOpenChange(false);
        }}
      />

      <ConfirmDialog
        open={ctrl.actions.confirmDeleteOpen}
        onOpenChange={ctrl.actions.setConfirmDeleteOpen}
        title={t('upstreamsForm.sheet.deleteTitle', { name: detail?.name ?? '' })}
        description={t('upstreamsForm.sheet.deleteDesc')}
        confirmText={t('upstreamsForm.sheet.deleteConfirmBtn')}
        busyText={t('upstreamsForm.sheet.deletingBtn')}
        busy={ctrl.actions.deleting}
        onConfirm={ctrl.actions.handleDelete}
      />
    </>
  );
}
