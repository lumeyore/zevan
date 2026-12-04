import { Desktop, Moon, Sun } from '@phosphor-icons/react';
import { motion, useReducedMotion } from 'motion/react';
import type React from 'react';
import { type ThemeMode, useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';

const THEME_OPTIONS: Array<{ key: ThemeMode; icon: React.ElementType; label: string }> = [
  { key: 'system', icon: Desktop, label: '系统' },
  { key: 'light', icon: Sun, label: '亮色' },
  { key: 'dark', icon: Moon, label: '暗色' },
];

export function ThemeSegmented({
  layoutId = 'zevan-theme-pill',
  className,
}: {
  layoutId?: string;
  className?: string;
}) {
  const { mode, setMode } = useTheme();
  const reduce = useReducedMotion();

  const handlePick = (event: React.MouseEvent<HTMLButtonElement>, nextMode: ThemeMode) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX || rect.left + rect.width / 2;
    const y = event.clientY || rect.top + rect.height / 2;
    setMode(nextMode, { x, y });
  };

  return (
    <motion.div
      layoutRoot
      role="radiogroup"
      aria-label="外观主题"
      className={cn(
        'relative grid grid-cols-3 rounded-[9px] border border-border bg-card-subtle p-0.5',
        className,
      )}
    >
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
              'relative z-10 flex items-center justify-center gap-1 whitespace-nowrap rounded-[7px] py-1 text-[0.71875rem] font-medium transition-colors cursor-pointer select-none',
              selected ? 'text-foreground' : 'text-ink-2 hover:text-foreground',
            )}
          >
            {selected && (
              <motion.span
                layoutId={layoutId}
                transition={
                  reduce
                    ? { duration: 0 }
                    : { type: 'spring', stiffness: 580, damping: 42, mass: 0.5 }
                }
                className="absolute inset-0 -z-10 rounded-[7px] bg-card shadow-[var(--nav-shadow)]"
              />
            )}
            <Icon weight={selected ? 'fill' : 'regular'} className="size-3.5 shrink-0" />
            <span>{opt.label}</span>
          </button>
        );
      })}
    </motion.div>
  );
}
