import type React from 'react';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import { FieldError, Input, Label } from '@/components/ui/input';

export const SETTINGS_ROW_LABEL_CLS = 'text-[0.8125rem] font-medium text-foreground';
export const SETTINGS_ROW_DESC_CLS = 'mt-0.5 text-[0.71875rem] leading-relaxed text-ink-3';
export const SETTINGS_ROW_CLS = 'flex items-center justify-between gap-4 px-4 py-3';
const SETTINGS_START_ROW_CLS = 'flex items-start justify-between gap-4 px-4 py-3';

export type RuntimeFieldKey = 'listen' | 'retentionDays';

export type RuntimeFieldErrors = Record<RuntimeFieldKey, string | null>;

export interface RuntimeDraftValues {
  listen: string;
  retentionDays: string;
  recordPayloads: boolean;
  freezeSessionTools: boolean;
}

/** 渲染设置页统一卡片容器与分割线列表 */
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

/** 渲染带说明文字的标准设置开关行 */
export function SettingsToggleRow({
  title,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  title: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <div className={SETTINGS_ROW_CLS}>
      <div className="min-w-0">
        <div className={SETTINGS_ROW_LABEL_CLS}>{title}</div>
        <div className={SETTINGS_ROW_DESC_CLS}>{description}</div>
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
  onTextChange: (key: RuntimeFieldKey, value: string) => void;
  onRecordPayloadsChange: (checked: boolean) => void;
  onFreezeSessionToolsChange: (checked: boolean) => void;
  onSyncTools: () => void;
}

/** 渲染设置页基础运行配置卡片 */
export function SettingsRuntimeCard({
  dataDir,
  drafts,
  errors,
  savedFreezeSessionTools,
  frozenPendingSessions,
  syncingTools,
  onTextChange,
  onRecordPayloadsChange,
  onFreezeSessionToolsChange,
  onSyncTools,
}: SettingsRuntimeCardProps) {
  return (
    <SettingsCard
      title="基础运行"
      right={<span className="truncate font-mono text-[0.71875rem] text-ink-3">{dataDir}</span>}
    >
      <div className={SETTINGS_START_ROW_CLS}>
        <div className="pt-1">
          <div className="flex items-center gap-1.5">
            <Label required className={SETTINGS_ROW_LABEL_CLS}>
              监听地址
            </Label>
            <InfoTooltip
              ariaLabel="监听地址说明"
              side="top"
              content="本地网关监听的 IP 与端口，默认仅监听本机回环地址，修改后需重启生效。"
            />
          </div>
          <div className="mt-0.5 text-[0.71875rem] text-ink-3">修改后需重启</div>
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
          <Label required className={SETTINGS_ROW_LABEL_CLS}>
            日志保留
          </Label>
          <InfoTooltip
            ariaLabel="日志保留说明"
            side="top"
            content="本地调用日志的保留天数，超出后自动清理旧记录。"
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
              className="w-24 text-right tabular-nums"
            />
            <span className="w-8 shrink-0 text-left text-[0.75rem] text-ink-2">天</span>
          </div>
          <FieldError message={errors.retentionDays} className="text-right" />
        </div>
      </div>

      <div className={SETTINGS_ROW_CLS}>
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={SETTINGS_ROW_LABEL_CLS}>记录调用入参/出参（自动脱敏）</span>
          <InfoTooltip
            ariaLabel="记录调用入参/出参说明"
            side="top"
            content="开启后自动脱敏并记录每次工具调用的请求入参与返回结果（单条上限 32 KB）；关闭后仅记录基础元数据。"
          />
        </div>
        <DesktopSwitch
          checked={drafts.recordPayloads}
          onCheckedChange={onRecordPayloadsChange}
          ariaLabel="记录调用入参/出参（自动脱敏）"
        />
      </div>

      <div className={SETTINGS_ROW_CLS}>
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={SETTINGS_ROW_LABEL_CLS}>前缀缓存保护</span>
          <InfoTooltip
            ariaLabel="前缀缓存保护说明"
            side="top"
            content="开启后，进行中的对话不再自动刷新工具列表，可减少前缀缓存失效；新增或停用服务需新开对话生效，或点右侧「同步」手动推送。"
          />
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          {savedFreezeSessionTools &&
            (frozenPendingSessions > 0 ? (
              <button
                type="button"
                disabled={syncingTools}
                onClick={onSyncTools}
                className="inline-flex h-7 items-center gap-1.5 rounded-[6px] border border-border-strong bg-card px-2.5 text-[0.71875rem] font-medium text-foreground transition-colors hover:bg-card-subtle disabled:pointer-events-none disabled:opacity-55 cursor-pointer"
              >
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-amber-500" />
                <span className="tabular-nums">
                  {syncingTools ? '同步中…' : `同步 (${frozenPendingSessions})`}
                </span>
              </button>
            ) : (
              <button
                type="button"
                disabled
                className="inline-flex h-7 items-center rounded-[6px] border border-border bg-card-subtle px-2.5 text-[0.71875rem] font-medium text-ink-3 opacity-75 cursor-default"
              >
                已同步
              </button>
            ))}
          <DesktopSwitch
            checked={drafts.freezeSessionTools}
            onCheckedChange={onFreezeSessionToolsChange}
            ariaLabel="前缀缓存保护"
          />
        </div>
      </div>
    </SettingsCard>
  );
}
