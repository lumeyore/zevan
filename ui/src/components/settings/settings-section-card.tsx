import type React from 'react';
import { DesktopSwitch } from '@/components/desktop-switch';
import { cn } from '@/lib/utils';

export const SETTINGS_OUTSIDE_TITLE_CLS =
  'text-[13px] font-semibold tracking-[-0.01em] text-[#475569] dark:text-slate-300';
export const SETTINGS_DANGER_TITLE_CLS =
  'text-[13px] font-semibold tracking-[-0.01em] text-destructive/80';
export const SETTINGS_CARD_CLS = 'zv-surface-card overflow-hidden divide-y divide-border/50';
export const SETTINGS_DANGER_CARD_CLS =
  'zv-surface-card overflow-hidden border-destructive/30 hover:border-destructive/60 divide-y divide-border/50';

export const SETTINGS_COMPACT_LABEL_CLS = 'text-[0.8125rem] font-medium text-foreground';
export const SETTINGS_COMPACT_DESC_CLS = 'mt-0.5 text-[0.71875rem] leading-relaxed text-ink-3';
export const SETTINGS_COMPACT_ROW_CLS =
  'flex min-h-[48px] items-center justify-between gap-4 px-3.5 py-2.5';
export const SETTINGS_COMPACT_WRAP_ROW_CLS =
  'flex min-h-[48px] flex-wrap items-center justify-between gap-4 px-3.5 py-2.5';
export const SETTINGS_COMPACT_START_ROW_CLS =
  'flex min-h-[48px] items-start justify-between gap-4 px-3.5 py-2.5';

export interface SettingsSectionGroupProps {
  title: string;
  right?: React.ReactNode;
  danger?: boolean;
  children: React.ReactNode;
  className?: string;
}

/** Settings section group placing an outside 12.5px semibold title above a crisp hairline card */
export function SettingsSectionGroup({
  title,
  right,
  danger = false,
  children,
  className,
}: SettingsSectionGroupProps) {
  return (
    <section data-settings-group={danger ? 'danger' : 'default'} className={className}>
      <div className="mb-1.5 flex min-h-4 items-center justify-between gap-2 pl-1 pr-0.5">
        <h3
          data-settings-group-title="true"
          className={danger ? SETTINGS_DANGER_TITLE_CLS : SETTINGS_OUTSIDE_TITLE_CLS}
        >
          {title}
        </h3>
        {right ? <div className="flex shrink-0 items-center gap-2">{right}</div> : null}
      </div>
      <div
        data-settings-group-card="true"
        className={cn(danger ? SETTINGS_DANGER_CARD_CLS : SETTINGS_CARD_CLS)}
      >
        {children}
      </div>
    </section>
  );
}

/** Compact settings toggle row aligned to the 48px desktop rhythm */
export function SettingsSectionToggleRow({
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
    <div className={SETTINGS_COMPACT_ROW_CLS}>
      <div className="min-w-0">
        <div className={SETTINGS_COMPACT_LABEL_CLS}>{title}</div>
        {description && <div className={SETTINGS_COMPACT_DESC_CLS}>{description}</div>}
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
