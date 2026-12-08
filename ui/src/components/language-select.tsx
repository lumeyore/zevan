import { Globe } from '@phosphor-icons/react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { useI18n } from '@/lib/i18n';
import {
  getLanguageOptionLabel,
  isUiLanguage,
  LANGUAGE_OPTIONS,
  type UiLanguage,
} from '@/lib/locale-core';
import { cn } from '@/lib/utils';

export interface LanguageSelectProps {
  /** Optional controlled preference value; defaults to active LocaleProvider preference. */
  value?: UiLanguage;
  /** Optional change handler override; defaults to LocaleProvider `setLanguage`. */
  onChange?: (next: UiLanguage) => void;
  /** Disables interaction while an external operation is in flight. */
  disabled?: boolean;
  /** Additional classes for the root container. */
  className?: string;
}

/**
 * Interface language dropdown for Settings > Appearance.
 * Lists localized "Follow System" first, separated by a thin divider from the 8 native-name locales.
 */
export function LanguageSelect({
  value,
  onChange,
  disabled = false,
  className,
}: LanguageSelectProps) {
  const { locale, preference, loadingLocale, setLanguage, t } = useI18n();
  const activeValue = value ?? preference;
  const systemOption = LANGUAGE_OPTIONS[0];
  const concreteOptions = LANGUAGE_OPTIONS.slice(1);

  const handleSelect = (raw: string) => {
    if (!isUiLanguage(raw) || raw === activeValue) return;
    if (onChange) {
      onChange(raw);
      return;
    }
    void setLanguage(raw);
  };

  return (
    <Select
      value={activeValue}
      onValueChange={handleSelect}
      disabled={disabled || loadingLocale !== null}
      className={cn('min-w-[12.5rem] max-w-full', className)}
    >
      <SelectTrigger
        aria-label={t('settings.language.ariaLabel')}
        className="h-8 rounded-[8px] border border-border-strong bg-card-subtle px-2.5 text-[0.78125rem]"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <Globe className="size-3.5 shrink-0 text-ink-3" />
          <SelectValue placeholder={getLanguageOptionLabel(activeValue, locale)} />
        </span>
      </SelectTrigger>

      <SelectContent
        align="end"
        className="min-w-[max(var(--select-trigger-width,0px),13.5rem)] rounded-[10px] border border-border-strong"
      >
        <div className="px-2.5 pt-1 pb-1.5 text-[0.65625rem] font-semibold tracking-wide text-ink-3 select-none">
          {t('settings.language.groupTitle')}
        </div>
        <SelectItem value={systemOption.value} className="rounded-[6px]">
          {getLanguageOptionLabel('system', locale)}
        </SelectItem>
        <div role="separator" className="my-1 h-px bg-border" />
        {concreteOptions.map((opt) => (
          <SelectItem key={opt.value} value={opt.value} className="rounded-[6px]">
            {getLanguageOptionLabel(opt.value, locale)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
