import { ArrowCounterClockwise, Minus, Plus } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { FontSelector } from '@/components/font-selector';
import { LanguageSelect } from '@/components/language-select';
import { SETTINGS_ROW_LABEL_CLS, SettingsCard } from '@/components/settings-runtime-card';
import { ThemeSegmented } from '@/components/theme-segmented';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useI18n } from '@/lib/i18n';
import { DEFAULT_FONT_SIZE, MAX_FONT_SIZE, MIN_FONT_SIZE, useTheme } from '@/lib/theme';
import { appToast } from '@/lib/toast';

/** Settings Appearance Preferences card: language selector, theme segmented control, font size, and font picker. */
export function SettingsAppearanceCard() {
  const { customFont, setCustomFont, fontSize, setFontSize, resetTypography } = useTheme();
  const { t } = useI18n();
  const [fontSizeDraft, setFontSizeDraft] = useState<string>(String(fontSize));

  useEffect(() => {
    setFontSizeDraft(String(fontSize));
  }, [fontSize]);

  const commitFontSizeDraft = (raw: string) => {
    const num = Number(raw);
    if (Number.isFinite(num) && raw.trim() !== '') {
      const clamped = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(num)));
      setFontSize(clamped);
      setFontSizeDraft(String(clamped));
    } else {
      setFontSizeDraft(String(fontSize));
    }
  };

  const isCustomTypography = customFont.trim() !== '' || fontSize !== DEFAULT_FONT_SIZE;

  return (
    <SettingsCard
      title={t('settings.appearance.title')}
      right={
        isCustomTypography ? (
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              resetTypography();
              appToast.info(t('settings.appearance.resetToast'));
            }}
          >
            <ArrowCounterClockwise className="size-3.5" />
            {t('settings.appearance.resetDefault')}
          </Button>
        ) : undefined
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
        <div className={SETTINGS_ROW_LABEL_CLS}>{t('settings.language.label')}</div>
        <LanguageSelect />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
        <div className={SETTINGS_ROW_LABEL_CLS}>{t('settings.theme.label')}</div>
        <ThemeSegmented className="min-w-[14rem] w-fit max-w-full" />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
        <div className="flex items-baseline gap-2">
          <span className={SETTINGS_ROW_LABEL_CLS}>{t('settings.fontSize.label')}</span>
          <span className="text-[0.71875rem] tabular-nums text-ink-3">
            {MIN_FONT_SIZE}–{MAX_FONT_SIZE}px
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label={t('settings.fontSize.decreaseAria')}
            disabled={fontSize <= MIN_FONT_SIZE}
            onClick={() => setFontSize(fontSize - 1)}
          >
            <Minus className="size-3.5" weight="bold" />
          </Button>
          <Input
            type="number"
            min={MIN_FONT_SIZE}
            max={MAX_FONT_SIZE}
            value={fontSizeDraft}
            onChange={(e) => {
              const val = e.target.value;
              setFontSizeDraft(val);
              const n = Number(val);
              if (Number.isFinite(n) && n >= MIN_FONT_SIZE && n <= MAX_FONT_SIZE) {
                setFontSize(n);
              }
            }}
            onBlur={() => commitFontSizeDraft(fontSizeDraft)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitFontSizeDraft(fontSizeDraft);
            }}
            aria-label={t('settings.fontSize.inputAria')}
            className="w-16 text-center tabular-nums"
          />
          <span className="min-w-5 whitespace-nowrap text-[0.75rem] text-ink-2">px</span>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label={t('settings.fontSize.increaseAria')}
            disabled={fontSize >= MAX_FONT_SIZE}
            onClick={() => setFontSize(fontSize + 1)}
          >
            <Plus className="size-3.5" weight="bold" />
          </Button>
        </div>
      </div>

      <div className="space-y-2.5 px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className={SETTINGS_ROW_LABEL_CLS}>{t('settings.font.label')}</div>
          {customFont.trim() && (
            <Button variant="ghost" size="xs" onClick={() => setCustomFont('')}>
              {t('settings.appearance.resetDefault')}
            </Button>
          )}
        </div>

        <FontSelector value={customFont} onChange={setCustomFont} />
      </div>
    </SettingsCard>
  );
}
