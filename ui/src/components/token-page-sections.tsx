import { CaretRight } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useState } from 'react';
import { CodeSnippet } from '@/components/code-snippet';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { InfoTooltip } from '@/components/info-tooltip';
import { CopyButton } from '@/components/motion/copy-button';
import { Tooltip } from '@/components/motion/tooltip';
import type { EntryTokenItem, OverviewResponse, UpstreamSummary } from '@/lib/api';
import { EASE_OUT } from '@/lib/ease';
import { formatTime, formatTokensK, normalizeVisibilityClientId } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { formatPlural, translate } from '@/lib/locale-store';
import { resolveUpstreamProjectScope } from '@/lib/project-scope';
import { appToast, useCopyFeedback } from '@/lib/toast';
import { cn } from '@/lib/utils';

/** Mask token plaintext showing prefix and suffix only. */
export function maskToken(token: string): string {
  if (token.length <= 12) return '••••••••••••';
  return `${token.slice(0, 7)}••••••••••••${token.slice(-4)}`;
}

/** Compute last active time and visible services summary for a single client token */
export function resolveTokenActivitySummary(
  entry: EntryTokenItem,
  resolvedClientId: string | null,
  overview: OverviewResponse | null | undefined,
  upstreams: UpstreamSummary[] | undefined,
): string | null {
  const clients = overview?.activeClients ?? [];
  const lowerName = entry.name.trim().toLowerCase();
  const matched = clients.find(
    (c) =>
      (c.tokenId && c.tokenId === entry.id) ||
      c.name.trim().toLowerCase() === lowerName ||
      (resolvedClientId &&
        c.clientKind &&
        normalizeVisibilityClientId(c.clientKind) === resolvedClientId),
  );
  const enabledList = (upstreams ?? []).filter((u) => u.enabled);
  const visible = matched?.accessibleServerKeys?.length
    ? enabledList.filter((u) => {
        if (matched.accessibleServerKeys.includes(`${u.scope}/${u.name}`)) return true;
        const ps = resolveUpstreamProjectScope(u);
        return (
          ps.mode === 'selected' &&
          ps.projects.some((pid) => matched.accessibleServerKeys.includes(`${pid}/${u.name}`))
        );
      })
    : enabledList.filter((u) => {
        if (u.scope !== 'global' || resolveUpstreamProjectScope(u).mode !== 'all') return false;
        const only = u.agents?.only ?? [];
        if (only.length === 0) return true;
        return Boolean(
          resolvedClientId && only.map(normalizeVisibilityClientId).includes(resolvedClientId),
        );
      });
  const totalTok = visible.reduce((sum, u) => sum + (u.estimatedTokens ?? 0), 0);
  const parts: string[] = [];
  if (matched?.online) parts.push(translate('tokens.activity.online'));
  else if (matched?.lastSeenAt) {
    parts.push(translate('tokens.activity.lastActive', { time: formatTime(matched.lastSeenAt) }));
  }
  if (upstreams && upstreams.length > 0) {
    parts.push(
      formatPlural(
        visible.length,
        {
          one: translate('tokens.activity.visibleServicesOne'),
          other: translate('tokens.activity.visibleServicesOther'),
        },
        { tokens: formatTokensK(totalTok) },
      ),
    );
  }
  return parts.length > 0 ? parts.join(' · ') : null;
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
          "relative grid size-6 shrink-0 place-items-center rounded-[6px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-y-1 after:-inset-x-0.5",
          copied
            ? 'text-emerald-600 dark:text-emerald-400'
            : 'text-ink-3 hover:bg-surface-hover hover:text-foreground',
        )}
      >
        <CopyStateIcon copied={copied} className="size-3.5" />
      </button>
    </Tooltip>
  );
}

/** Render collapsible client global rule snippet section. */
export function LazyRoutingRuleSection({ defaultOpen = false }: { defaultOpen?: boolean }) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const [open, setOpen] = useState(defaultOpen);
  const ruleSnippet = t('tokens.lazyRule.snippet');

  return (
    <section className="overflow-hidden rounded-[10px] border border-border bg-card-subtle/65">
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
        className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-surface-hover/65 cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35"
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
            <div className="space-y-2.5 px-3.5 py-3">
              <p className="text-[0.71875rem] leading-relaxed text-ink-2">
                {t('tokens.lazyRule.desc')}
              </p>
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
