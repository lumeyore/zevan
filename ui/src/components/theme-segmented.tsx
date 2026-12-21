import { Desktop, Moon, Sun } from '@phosphor-icons/react';
import { useReducedMotion } from 'motion/react';
import type React from 'react';
import { EASE_OUT_CSS } from '@/lib/ease';
import { useI18n } from '@/lib/i18n';
import { type ThemeMode, useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';
import type { MessageKey } from '@/locales/types';

const THEME_OPTIONS: Array<{ key: ThemeMode; icon: React.ElementType; labelKey: MessageKey }> = [
  { key: 'system', icon: Desktop, labelKey: 'theme.short.system' },
  { key: 'light', icon: Sun, labelKey: 'theme.short.light' },
  { key: 'dark', icon: Moon, labelKey: 'theme.short.dark' },
];

export function ThemeSegmented({ className }: { className?: string }) {
  const { mode, setMode } = useTheme();
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const activeIndex = Math.max(
    0,
    THEME_OPTIONS.findIndex((opt) => opt.key === mode),
  );

  const handlePick = (event: React.MouseEvent<HTMLButtonElement>, nextMode: ThemeMode) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX || rect.left + rect.width / 2;
    const y = event.clientY || rect.top + rect.height / 2;
    setMode(nextMode, { x, y });
  };

  return (
    <div
      role="radiogroup"
      aria-label={t('theme.ariaLabel')}
      className={cn(
        'relative inline-grid min-w-[14rem] grid-cols-3 rounded-[9px] border border-border bg-card-subtle p-0.5 dark:border-white/[0.11] dark:bg-[#0f1015]',
        className,
      )}
    >
      <span
        aria-hidden="true"
        style={{
          width: 'calc((100% - 4px) / 3)',
          transform: `translate3d(${activeIndex * 100}%, 0, 0)`,
          transition: reduce ? 'none' : `transform 150ms ${EASE_OUT_CSS}`,
        }}
        className="pointer-events-none absolute inset-y-0.5 left-0.5 rounded-[7px] bg-card dark:bg-[#2a2e39]"
      />
      {THEME_OPTIONS.map((opt) => {
        const selected = mode === opt.key;
        const Icon = opt.icon;
        return (
          <button
            key={opt.key}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={(e) => handlePick(e, opt.key)}
            className={cn(
              'relative z-10 flex min-w-0 items-center justify-center gap-1 whitespace-nowrap rounded-[7px] px-2.5 py-1 text-[0.71875rem] font-medium transition-colors cursor-pointer select-none',
              selected ? 'text-foreground' : 'text-ink-2 hover:text-foreground',
            )}
          >
            <Icon weight={selected ? 'fill' : 'regular'} className="size-3.5 shrink-0" />
            <span>{t(opt.labelKey)}</span>
          </button>
        );
      })}
    </div>
  );
}
