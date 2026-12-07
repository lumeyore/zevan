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
import { CACHE_PROTECTION_FOOTER_HINT, useCacheProtectionState } from '@/lib/cache-protection';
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
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';
  const { freezeSessionTools } = useCacheProtectionState();
  const iconButtonRef = useRef<HTMLButtonElement | null>(null);
  const ctrl = useUpstreamSheetController({ open, onOpenChange, detail, defaultScope, onSaved });

  return (
    <>
      <AppDrawer
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) ctrl.requestClose();
          else onOpenChange(true);
        }}
        side="right"
        ariaLabel={ctrl.isEdit ? `编辑服务 ${detail?.name}` : '添加 MCP 服务'}
        labels={{ close: '关闭' }}
        className="w-[min(500px,calc(100%-24px))]"
      >
        {/* 抽屉顶栏与贴底线下划线 Tab */}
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
                {ctrl.isEdit ? `${detail?.definition.title || detail?.name}` : '添加 MCP 服务'}
              </h2>
              {ctrl.isEdit && detail && (
                <Badge variant="secondary">
                  {detail.scope === 'global' ? '全局' : detail.scope}
                </Badge>
              )}
            </div>
            <button
              type="button"
              aria-label="关闭"
              onClick={ctrl.requestClose}
              className="grid size-7 shrink-0 place-items-center rounded-[7px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
            >
              <X className="size-4" />
            </button>
          </div>

          <div className="flex items-center justify-between gap-2">
            <div role="tablist" aria-label="MCP 配置模式" className="flex items-center gap-4">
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
                    <span>{tabKey === 'form' ? '表单配置' : 'JSON 配置'}</span>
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
                <span>智能粘贴</span>
              </button>
            )}
          </div>
        </div>

        {/* 主体内容滚动区 */}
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
                  label="作用域"
                  tip="全局始终可见；项目级通过默认 /gateway 按目录自动挂载或经独立入口暴露"
                />
                <Select value={ctrl.scope} onValueChange={ctrl.setScope}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="global">全局</SelectItem>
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
                    label="服务名称"
                    required={ctrl.mode === 'form'}
                    tip={
                      ctrl.mode === 'json'
                        ? '工具名前缀（名称__工具名），限小写字母、数字和连字符（1–16 字符）；留空时优先读取 JSON 中的服务名称'
                        : '工具名前缀（名称__工具名），限小写字母、数字和连字符（1–16 字符）'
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
                      <span>显示别名</span>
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

        {/* 底部操作栏 */}
        <div className="shrink-0 border-t border-border bg-card-subtle px-5 py-3">
          {freezeSessionTools && (
            <p className="mb-2 text-[0.6875rem] text-ink-3">{CACHE_PROTECTION_FOOTER_HINT}</p>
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
                  删除服务
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <StatefulButton
                variant="outline"
                size="sm"
                disabled={ctrl.isSubmitDisabledByJson}
                state={ctrl.actions.testBtnState}
                loadingText="测试中"
                successText="连接通过"
                errorText="连接失败"
                icon={<Lightning weight="regular" className="size-3.5" />}
                onClick={() => void ctrl.actions.handleTestConnection()}
              >
                测试连接
              </StatefulButton>
              <StatefulButton
                variant="primary"
                size="sm"
                disabled={ctrl.isSubmitDisabledByJson}
                state={ctrl.actions.saveBtnState}
                loadingText="保存中"
                successText="已保存"
                errorText="保存失败"
                onClick={() => void ctrl.actions.handleSave()}
                className="px-3.5"
              >
                <span className="inline-flex items-center gap-1.5">
                  {ctrl.isDirty && ctrl.actions.saveBtnState === 'idle' && (
                    <span
                      aria-hidden="true"
                      data-testid="sheet-dirty-dot"
                      title="有未保存的配置修改"
                      className="size-1.5 shrink-0 rounded-full bg-amber-400 dark:bg-amber-500"
                    />
                  )}
                  <span>保存配置</span>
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
        title="放弃未保存的配置修改？"
        description="关闭后当前编辑内容将不会保存。"
        cancelText="继续编辑"
        confirmText="放弃修改"
        destructive
        onConfirm={() => {
          ctrl.setConfirmDiscardOpen(false);
          onOpenChange(false);
        }}
      />

      <ConfirmDialog
        open={ctrl.actions.confirmDeleteOpen}
        onOpenChange={ctrl.actions.setConfirmDeleteOpen}
        title={`确认删除 ${detail?.name}`}
        description="删除后将停止运行中的实例，旧配置自动备份。"
        confirmText="确认删除"
        busyText="删除中…"
        busy={ctrl.actions.deleting}
        onConfirm={ctrl.actions.handleDelete}
      />
    </>
  );
}
