import { CheckCircle, WarningCircle } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { InfoTooltip } from '@/components/info-tooltip';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { FieldError, Input, Label } from '@/components/ui/input';
import type {
  ManagedRuntimeKind,
  SleepPolicy,
  TestConnectionResult,
  TransportKind,
} from '@/lib/api';
import { formatConnectionError, formatDuration, formatDurationExactMs } from '@/lib/format';
import { cn } from '@/lib/utils';

export const SERVICE_DATA_DIR_PLACEHOLDER = ['$', '{serviceDataDir}'].join('');

export const SHEET_FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35';

export const SHEET_GHOST_ACTION =
  'inline-flex items-center gap-1 rounded-[5px] px-1.5 text-[0.6875rem] font-medium text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer ' +
  SHEET_FOCUS_RING;

export const TRANSPORT_OPTIONS: ReadonlyArray<{
  value: TransportKind;
  label: string;
}> = [
  { value: 'stdio', label: 'STDIO' },
  { value: 'http', label: 'Streamable HTTP' },
  { value: 'sse', label: 'SSE' },
];

export type SleepSelectValue = '5m' | '10m' | '30m' | 'always_on' | 'custom' | 'manual';

export const SLEEP_SELECT_OPTIONS: ReadonlyArray<{
  value: Exclude<SleepSelectValue, 'manual'>;
  label: string;
}> = [
  { value: '5m', label: '5 分钟' },
  { value: '10m', label: '10 分钟（默认）' },
  { value: '30m', label: '30 分钟' },
  { value: 'always_on', label: '常驻运行' },
  { value: 'custom', label: '自定义…' },
];

export const MANAGED_RUNTIME_OPTIONS: Array<{ value: ManagedRuntimeKind; label: string }> = [
  { value: 'binary', label: '本地程序' },
  { value: 'python', label: 'Python' },
  { value: 'node', label: 'Node' },
  { value: 'docker', label: 'Docker' },
];

export const DEFAULT_IDLE_SLEEP_MINUTES = 10;

const PRESET_MINUTE_MAP: Record<string, SleepSelectValue> = {
  '5': '5m',
  '10': '10m',
  '30': '30m',
};

/** 解析多行文本为非空字符串列表 */
export function parseLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 校验空闲自动休眠分钟数输入 */
export function validateIdleSleepMinutes(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const mins = Number(trimmed);
  if (!Number.isFinite(mins) || !Number.isInteger(mins) || mins < 1 || mins > 1440) {
    return '空闲休眠时长须为 1 到 1440 之间的整数，留空默认 10 分钟';
  }
  return null;
}

/** 解析空闲自动休眠秒数 */
export function resolveIdleSleepSec(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_IDLE_SLEEP_MINUTES * 60;
  const mins = Number(trimmed);
  if (!Number.isFinite(mins) || mins < 1) {
    return DEFAULT_IDLE_SLEEP_MINUTES * 60;
  }
  return Math.min(86400, Math.round(mins * 60));
}

/** 根据后端策略与分钟数解析休眠下拉框当前选项 */
export function resolveSleepSelectValue(
  policy: SleepPolicy,
  idleMinutes: string,
  forceCustom = false,
): SleepSelectValue {
  if (policy === 'always_on') return 'always_on';
  if (policy === 'manual') return 'manual';
  if (forceCustom) return 'custom';
  const trimmed = idleMinutes.trim();
  if (!trimmed) return '10m';
  return PRESET_MINUTE_MAP[trimmed] ?? 'custom';
}

/** 校验远程服务地址格式 */
export function validateRemoteUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '请填写服务 URL';
  }
  if (
    !trimmed.startsWith('http://') &&
    !trimmed.startsWith('https://') &&
    !trimmed.startsWith('${')
  ) {
    return 'URL 须以 http://、https:// 或环境变量模板开头';
  }
  return null;
}

/** 渲染带信息提示图标的表单字段标签 */
export function FieldLabel({
  label,
  tip,
  required,
}: {
  label: string;
  tip?: string;
  required?: boolean;
}) {
  if (!tip) return <Label required={required}>{label}</Label>;
  return (
    <div className="inline-flex items-center gap-1">
      <Label required={required} className="shrink-0">
        {label}
      </Label>
      <InfoTooltip content={tip} ariaLabel={`${label}说明`} side="top" />
    </div>
  );
}

/** 渲染单行紧凑通信协议三格分段控件 */
export function TransportSegmented({
  value,
  onChange,
}: {
  value: TransportKind;
  onChange: (next: TransportKind) => void;
}) {
  return (
    <div className="space-y-1.5">
      <FieldLabel
        label="通信协议"
        tip="STDIO：本机命令行进程；Streamable HTTP：本地或远端 HTTP；SSE：旧版流式连接"
      />
      <div
        role="radiogroup"
        aria-label="通信协议"
        className="grid grid-cols-3 gap-1 rounded-[8px] border border-border bg-card-subtle p-0.5"
      >
        {TRANSPORT_OPTIONS.map((opt) => {
          const active = value === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={active}
              data-transport={opt.value}
              onClick={() => onChange(opt.value)}
              className={cn(
                'flex h-7 items-center justify-center rounded-[6px] px-2 text-center whitespace-nowrap text-[0.75rem] leading-none transition-colors cursor-pointer select-none',
                SHEET_FOCUS_RING,
                active
                  ? 'bg-card font-semibold text-foreground shadow-[var(--nav-shadow)]'
                  : 'font-medium text-ink-2 hover:text-foreground',
              )}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** 渲染合并后的空闲休眠单一下拉框，自定义时同行右侧平滑展开分钟数输入框 */
export function SleepPolicySelect({
  policy,
  idleMinutes,
  error,
  resetKey,
  compactUnit = false,
  onChange,
}: {
  policy: SleepPolicy;
  idleMinutes: string;
  error?: string | null;
  resetKey?: string;
  compactUnit?: boolean;
  onChange: (patch: { sleepPolicy: SleepPolicy; idleSleepMinutes?: string }) => void;
}) {
  const [forceCustom, setForceCustom] = useState(
    () => resolveSleepSelectValue(policy, idleMinutes) === 'custom',
  );
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  const customInputRef = useRef<HTMLInputElement | null>(null);

  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey);
    setForceCustom(resolveSleepSelectValue(policy, idleMinutes) === 'custom');
  }

  useEffect(() => {
    if (policy !== 'on_demand') {
      setForceCustom(false);
    }
  }, [policy]);

  const selectValue = resolveSleepSelectValue(policy, idleMinutes, forceCustom);
  const isCustom = selectValue === 'custom';

  const handleSelectChange = (nextVal: string) => {
    if (nextVal === 'always_on') {
      setForceCustom(false);
      onChange({ sleepPolicy: 'always_on' });
      return;
    }
    if (nextVal === 'manual') {
      setForceCustom(false);
      onChange({ sleepPolicy: 'manual' });
      return;
    }
    if (nextVal === '5m' || nextVal === '10m' || nextVal === '30m') {
      setForceCustom(false);
      onChange({ sleepPolicy: 'on_demand', idleSleepMinutes: nextVal.slice(0, -1) });
      return;
    }
    if (nextVal === 'custom') {
      setForceCustom(true);
      onChange({ sleepPolicy: 'on_demand' });
      window.requestAnimationFrame(() => {
        customInputRef.current?.focus();
        customInputRef.current?.select();
      });
    }
  };

  return (
    <div className="min-w-0 space-y-1">
      <div className="flex min-w-0 items-center gap-1.5">
        <Select value={selectValue} onValueChange={handleSelectChange}>
          <SelectTrigger className="min-w-0 flex-1">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SLEEP_SELECT_OPTIONS.map((opt) => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
            {policy === 'manual' && <SelectItem value="manual">手动启停</SelectItem>}
          </SelectContent>
        </Select>

        {isCustom && (
          <div className="flex shrink-0 items-center gap-1">
            <Input
              ref={customInputRef}
              type="number"
              min={1}
              max={1440}
              value={idleMinutes}
              error={Boolean(error)}
              aria-label="自定义空闲休眠分钟数"
              placeholder={String(DEFAULT_IDLE_SLEEP_MINUTES)}
              onChange={(e) =>
                onChange({ sleepPolicy: 'on_demand', idleSleepMinutes: e.target.value })
              }
              className={cn(
                'h-8 text-right font-mono tabular-nums',
                compactUnit ? 'w-14 px-1.5' : 'w-18 px-2',
              )}
            />
            <span className="shrink-0 whitespace-nowrap text-[0.71875rem] text-ink-3">
              {compactUnit ? '分' : '分钟'}
            </span>
          </div>
        )}
      </div>
      {isCustom && <FieldError message={error} />}
    </div>
  );
}

/** 渲染轻量无框单选圆点组 */
export function RadioDotGroup<T extends string>({
  ariaLabel,
  value,
  options,
  compact = false,
  onChange,
}: {
  ariaLabel: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  compact?: boolean;
  onChange: (next: T) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={cn('flex flex-wrap items-center', compact ? 'gap-3.5' : 'gap-5')}
    >
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              'inline-flex items-center rounded-[6px] py-0.5 transition-colors cursor-pointer select-none',
              SHEET_FOCUS_RING,
              compact ? 'gap-1.5 text-[0.71875rem]' : 'gap-2 text-[0.78125rem]',
              active ? 'font-medium text-foreground' : 'text-ink-2 hover:text-foreground',
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                'grid shrink-0 place-items-center rounded-full border transition-colors',
                compact ? 'size-3' : 'size-3.5',
                active ? 'border-foreground bg-foreground' : 'border-border-strong bg-card',
              )}
            >
              {active && (
                <span
                  className={cn('rounded-full bg-background', compact ? 'size-1' : 'size-1.5')}
                />
              )}
            </span>
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** 渲染连接测试反馈卡片 */
export function UpstreamTestResultCard({ result }: { result: TestConnectionResult }) {
  const formattedError = !result.ok ? formatConnectionError(result.error) : null;
  return (
    <div
      className={`min-w-0 max-w-full overflow-hidden rounded-[9px] border p-3 text-[0.75rem] ${
        result.ok
          ? 'border-emerald-500/25 bg-emerald-500/8 text-emerald-800 dark:text-emerald-200'
          : 'border-red-500/25 bg-red-500/8 text-red-800 dark:text-red-200'
      }`}
    >
      <div className="flex min-w-0 items-start gap-2 font-semibold">
        {result.ok ? (
          <>
            <CheckCircle weight="fill" className="mt-0.5 size-4 shrink-0 text-emerald-500" />
            <span className="min-w-0 flex-1 break-words">
              连接通过 ·{' '}
              <span title={formatDurationExactMs(result.durationMs)} className="tabular-nums">
                {formatDuration(result.durationMs)}
              </span>{' '}
              · {result.tools.length} 项工具
            </span>
          </>
        ) : (
          <>
            <WarningCircle weight="fill" className="mt-0.5 size-4 shrink-0 text-red-500" />
            <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
              {formattedError?.summary || '连接失败'} ·{' '}
              <span title={formatDurationExactMs(result.durationMs)} className="tabular-nums">
                {formatDuration(result.durationMs)}
              </span>
            </span>
          </>
        )}
      </div>
      {formattedError?.detail && (
        <div className="mt-2 max-h-28 overflow-y-auto overflow-x-hidden rounded-[7px] border border-red-500/20 bg-card/75 px-2.5 pt-1.5 pb-2.5 font-mono text-[0.6875rem] leading-relaxed text-red-800/90 dark:text-red-200/90 break-all [overflow-wrap:anywhere] whitespace-pre-wrap">
          {formattedError.detail}
        </div>
      )}
      {result.stderrTail?.length > 0 && (
        <pre className="mt-2 max-h-36 max-w-full overflow-y-auto overflow-x-hidden rounded-[7px] border border-border bg-card px-2 pt-2 pb-3 font-mono text-[0.6875rem] text-foreground break-all [overflow-wrap:anywhere] whitespace-pre-wrap">
          {result.stderrTail.join('\n')}
        </pre>
      )}
    </div>
  );
}
