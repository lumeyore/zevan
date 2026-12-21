import { CheckCircle, WarningCircle } from '@phosphor-icons/react';
import { type RefObject, useEffect, useRef, useState } from 'react';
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
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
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
  readonly label: string;
}> = [
  {
    value: '5m',
    get label() {
      return translate('upstreamsForm.fields.sleep5m');
    },
  },
  {
    value: '10m',
    get label() {
      return translate('upstreamsForm.fields.sleep10mDefault');
    },
  },
  {
    value: '30m',
    get label() {
      return translate('upstreamsForm.fields.sleep30m');
    },
  },
  {
    value: 'always_on',
    get label() {
      return translate('upstreams.runtime.alwaysOn');
    },
  },
  {
    value: 'custom',
    get label() {
      return translate('upstreamsForm.fields.sleepCustom');
    },
  },
];

export const MANAGED_RUNTIME_OPTIONS: ReadonlyArray<{
  value: ManagedRuntimeKind;
  readonly label: string;
}> = [
  {
    value: 'binary',
    get label() {
      return translate('upstreamsForm.fields.runtimeBinary');
    },
  },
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

/** Parse multiline text into a non-empty string list */
export function parseLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Validate idle auto-sleep minutes input */
export function validateIdleSleepMinutes(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const mins = Number(trimmed);
  if (!Number.isFinite(mins) || !Number.isInteger(mins) || mins < 1 || mins > 1440) {
    return translate('upstreamsForm.fields.idleMinutesError');
  }
  return null;
}

/** Parse idle auto-sleep duration in seconds */
export function resolveIdleSleepSec(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_IDLE_SLEEP_MINUTES * 60;
  const mins = Number(trimmed);
  if (!Number.isFinite(mins) || mins < 1) {
    return DEFAULT_IDLE_SLEEP_MINUTES * 60;
  }
  return Math.min(86400, Math.round(mins * 60));
}

/** Resolve current idle sleep select option from backend policy and minutes */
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

/** Validate remote service URL format */
export function validateRemoteUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return translate('upstreamsForm.fields.urlRequired');
  }
  if (
    !trimmed.startsWith('http://') &&
    !trimmed.startsWith('https://') &&
    !trimmed.startsWith('${')
  ) {
    return translate('upstreamsForm.fields.urlSchemeError');
  }
  return null;
}

export function FieldLabel({
  label,
  tip,
  required,
}: {
  label: string;
  tip?: string;
  required?: boolean;
}) {
  const { t } = useI18n();
  if (!tip) return <Label required={required}>{label}</Label>;
  return (
    <div className="inline-flex items-center gap-1">
      <Label required={required} className="shrink-0">
        {label}
      </Label>
      <InfoTooltip
        content={tip}
        ariaLabel={t('upstreamsForm.fields.tooltipAria', { label })}
        side="top"
      />
    </div>
  );
}

export function TransportSegmented({
  value,
  onChange,
}: {
  value: TransportKind;
  onChange: (next: TransportKind) => void;
}) {
  const { t } = useI18n();
  const transportLabel = t('upstreamsForm.fields.transportLabel');
  return (
    <div className="space-y-1.5">
      <FieldLabel label={transportLabel} tip={t('upstreamsForm.fields.transportTip')} />
      <div
        role="radiogroup"
        aria-label={transportLabel}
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
              title={opt.label}
              data-transport={opt.value}
              onClick={() => onChange(opt.value)}
              className={cn(
                'flex h-7 min-w-0 items-center justify-center rounded-[6px] px-2 text-center whitespace-nowrap text-[0.75rem] leading-normal transition-colors cursor-pointer select-none',
                SHEET_FOCUS_RING,
                active
                  ? 'bg-card font-semibold text-foreground'
                  : 'font-medium text-ink-2 hover:text-foreground',
              )}
            >
              <span className="truncate">{opt.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Render unified idle sleep dropdown with inline custom minutes input */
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
  const { t } = useI18n();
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
            {policy === 'manual' && (
              <SelectItem value="manual">{t('upstreamsForm.fields.sleepManual')}</SelectItem>
            )}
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
              aria-label={t('upstreamsForm.fields.customIdleMinutesAria')}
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
              {compactUnit
                ? t('upstreamsForm.fields.minuteCompact')
                : t('upstreamsForm.fields.minuteFull')}
            </span>
          </div>
        )}
      </div>
      {isCustom && <FieldError message={error} />}
    </div>
  );
}

/** Render lightweight frameless radio dot group */
export function RadioDotGroup<T extends string>({
  ariaLabel,
  value,
  options,
  compact = false,
  disabled = false,
  popup,
  onChange,
}: {
  ariaLabel: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  compact?: boolean;
  disabled?: boolean;
  popup?: {
    value: T;
    triggerRef: RefObject<HTMLButtonElement | null>;
    expanded: boolean;
    savedTitle: string;
  };
  onChange: (next: T) => void;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={cn(
        'flex min-w-0 flex-wrap items-center gap-y-1',
        compact ? 'gap-x-3.5' : 'gap-x-5',
      )}
    >
      {options.map((opt, index) => {
        const active = value === opt.value;
        const picker = popup?.value === opt.value ? popup : undefined;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            data-radio-value={opt.value}
            title={active && popup && !popup.expanded ? popup.savedTitle : opt.label}
            aria-haspopup={picker ? 'dialog' : undefined}
            data-expanded={picker?.expanded}
            disabled={disabled}
            tabIndex={active ? 0 : -1}
            ref={(el) => {
              refs.current[index] = el;
              if (picker) picker.triggerRef.current = el;
            }}
            onKeyDown={(event) => {
              let next = -1;
              const count = options.length;
              if (event.key === 'ArrowRight' || event.key === 'ArrowDown')
                next = (index + 1) % count;
              if (event.key === 'ArrowLeft' || event.key === 'ArrowUp')
                next = (index + count - 1) % count;
              if (event.key === 'Home') next = 0;
              if (event.key === 'End') next = count - 1;
              if (next < 0 || disabled) return;
              event.preventDefault();
              refs.current[next]?.focus();
              if (next !== index) onChange(options[next].value);
            }}
            onClick={() => onChange(opt.value)}
            className={cn(
              'inline-flex min-w-0 items-center rounded-[6px] py-0.5 leading-normal transition-colors cursor-pointer select-none disabled:cursor-wait',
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

export function UpstreamTestResultCard({ result }: { result: TestConnectionResult }) {
  const { t, plural } = useI18n();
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
              {t('upstreams.page.bannerConnected')}
              <span title={formatDurationExactMs(result.durationMs)} className="tabular-nums">
                {formatDuration(result.durationMs)}
              </span>
              {plural(result.tools.length, {
                one: t('upstreams.page.bannerToolsOne', { count: result.tools.length }),
                other: t('upstreams.page.bannerToolsOther', { count: result.tools.length }),
              })}
            </span>
          </>
        ) : (
          <>
            <WarningCircle weight="fill" className="mt-0.5 size-4 shrink-0 text-red-500" />
            <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
              {formattedError?.summary || t('upstreams.page.failedBtn')} ·{' '}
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
