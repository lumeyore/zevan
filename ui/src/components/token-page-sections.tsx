import { CaretRight } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useState } from 'react';
import { CodeSnippet } from '@/components/code-snippet';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { InfoTooltip } from '@/components/info-tooltip';
import { CopyButton } from '@/components/motion/copy-button';
import { Tooltip } from '@/components/motion/tooltip';
import { EASE_OUT } from '@/lib/ease';
import { useI18n } from '@/lib/i18n';
import { appToast, useCopyFeedback } from '@/lib/toast';
import { cn } from '@/lib/utils';

/** Mask token plaintext showing prefix and suffix only. */
export function maskToken(token: string): string {
  if (token.length <= 12) return '••••••••••••';
  return `${token.slice(0, 7)}••••••••••••${token.slice(-4)}`;
}

/** Render compact inline copy icon button. */
export function InlineCopyIconButton({
  value,
  tip,
  toastText,
}: {
  value: string;
  tip: string;
  toastText: string;
}) {
  const { t } = useI18n();
  const { copied, copy } = useCopyFeedback();

  return (
    <Tooltip content={copied ? t('common.copied') : tip} side="top" sideOffset={5}>
      <button
        type="button"
        aria-label={tip}
        onClick={() => void copy(value, toastText)}
        className={cn(
          "zv-ghost-icon-btn relative grid size-6 shrink-0 place-items-center rounded-[5px] border-0 bg-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-y-1 after:-inset-x-0.5",
          copied
            ? 'text-emerald-600 hover:bg-black/[0.06] dark:text-emerald-400 dark:hover:bg-white/[0.08]'
            : 'text-ink-3 hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.08]',
        )}
      >
        <CopyStateIcon copied={copied} className="size-3.5" />
      </button>
    </Tooltip>
  );
}

/** Render collapsible client global rule snippet section */
export function LazyRoutingRuleSection({
  defaultOpen = false,
  className,
}: {
  defaultOpen?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const [open, setOpen] = useState(defaultOpen);
  const ruleSnippet = t('tokens.lazyRule.snippet');

  return (
    <section className={cn('zv-panel overflow-hidden rounded-[8px]', className)}>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setOpen((v) => !v);
          }
        }}
        className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left transition-colors hover:bg-black/[0.025] dark:hover:bg-white/[0.03] cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <CaretRight
            weight="bold"
            className={cn(
              'size-3.5 shrink-0 text-ink-3 transition-transform',
              reduce ? 'duration-0' : 'duration-150',
              open && 'rotate-90 text-foreground',
            )}
          />
          <span className="truncate text-[0.78125rem] font-semibold text-foreground">
            {t('tokens.lazyRule.title')}
          </span>
          <InfoTooltip
            ariaLabel={t('tokens.lazyRule.tipAria')}
            side="top"
            stopPropagation
            content={t('tokens.lazyRule.tip')}
          />
        </div>
        <CopyButton
          value={ruleSnippet}
          showLabel
          labels={{ copy: t('tokens.lazyRule.copyRule'), copied: t('common.copied') }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          onCopy={() => appToast.success(t('tokens.lazyRule.copiedToast'))}
          className="h-6 shrink-0 rounded-[6px] border-border bg-card px-2 text-[0.6875rem]"
        />
      </div>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, height: 0 }}
            transition={reduce ? { duration: 0 } : { duration: 0.16, ease: EASE_OUT }}
            className="overflow-hidden border-t border-border"
          >
            <div className="px-3.5 py-3">
              <CodeSnippet
                title={t('tokens.lazyRule.snippetTitle')}
                language="markdown"
                code={ruleSnippet}
                copyNotice={t('tokens.lazyRule.copiedToast')}
                maxHeightClassName="max-h-48"
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}
