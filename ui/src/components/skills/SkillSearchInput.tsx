import { MagnifyingGlass, X } from '@phosphor-icons/react';
import type React from 'react';
import { Input } from '@/components/ui/input';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export interface SkillSearchInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> {
  value: string;
  onValueChange: (value: string) => void;
  wrapperClassName?: string;
  clearable?: boolean;
}

/** Search input with leading magnifier icon and optional inline clear button. */
export function SkillSearchInput({
  value,
  onValueChange,
  wrapperClassName,
  className,
  clearable = true,
  ...inputProps
}: SkillSearchInputProps) {
  const { t } = useI18n();
  return (
    <div className={cn('relative', wrapperClassName)}>
      <MagnifyingGlass
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3"
      />
      <Input
        value={value}
        onChange={(e) => onValueChange(e.target.value)}
        className={cn(clearable ? 'pl-8 pr-7' : 'pl-8', className)}
        {...inputProps}
      />
      {clearable && value ? (
        <button
          type="button"
          aria-label={t('common.close')}
          onClick={() => onValueChange('')}
          className="absolute top-1/2 right-2 inline-flex size-4 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[4px] text-ink-3 hover:text-foreground"
        >
          <X className="size-3" />
        </button>
      ) : null}
    </div>
  );
}
