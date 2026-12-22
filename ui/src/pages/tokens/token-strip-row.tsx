import { Code, Eye, EyeSlash, PlugsConnected } from '@phosphor-icons/react';
import { ClientIcon } from '@/components/client-icon';
import { Tooltip } from '@/components/motion/tooltip';
import { formatClientCallTime } from '@/components/overview-clients-card';
import { InlineCopyIconButton, maskToken } from '@/components/token-page-sections';
import { InlineColorBadgePicker, TokenRowMoreMenu } from '@/components/token-row-controls';
import type {
  ClientActivityResponse,
  ClientPresence,
  ClientSetupStatus,
  EntryTokenItem,
} from '@/lib/api';
import { resolveClientIconId } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { buildNodeMonogram, resolveTokenColorHex, withHexAlpha } from '@/lib/palette';
import { presenceLabel } from '@/lib/use-client-activity';

type ClientCallHistory = ClientActivityResponse['history'][number];

export interface TokenStripRowProps {
  entry: EntryTokenItem;
  resolvedClientId: string | null;
  setupStatus: ClientSetupStatus | null;
  connections: readonly ClientPresence[];
  recentCall?: ClientCallHistory;
  activityPending: boolean;
  nowSec: number;
  isDark: boolean;
  isRevealed: boolean;
  savingColor: boolean;
  openingApply: boolean;
  colorPickerOpen: boolean;
  moreMenuOpen: boolean;
  onToggleReveal: () => void;
  onColorPickerOpenChange: (next: boolean) => void;
  onSelectColor: (hex: string) => void;
  onMoreMenuOpenChange: (next: boolean) => void;
  onViewSnippet: () => void;
  onOpenApply: () => void;
  onOpenSnapshots: () => void;
  onRotate: () => void;
  onDelete: () => void;
}

/** Single-row L2 white strip for one client entry token */
export function TokenStripRow({
  entry,
  resolvedClientId,
  setupStatus,
  connections,
  recentCall,
  activityPending,
  nowSec,
  isDark,
  isRevealed,
  savingColor,
  openingApply,
  colorPickerOpen,
  moreMenuOpen,
  onToggleReveal,
  onColorPickerOpenChange,
  onSelectColor,
  onMoreMenuOpenChange,
  onViewSnippet,
  onOpenApply,
  onOpenSnapshots,
  onRotate,
  onDelete,
}: TokenStripRowProps) {
  const { locale, t } = useI18n();
  const dotHex = resolveTokenColorHex(entry.color, entry.name);
  const iconId = resolveClientIconId(entry.clientKind || resolvedClientId, entry.name);
  const supportsApply = Boolean(resolvedClientId && setupStatus?.supported);
  const isConnected = Boolean(supportsApply && setupStatus?.zevanConfigured);
  const isLive = !activityPending && connections.length > 0;

  const liveDetailText = isLive
    ? [
        ...new Set(
          connections.map((row) => {
            const label = presenceLabel(row, t) || t('overview.clients.online');
            return row.source ? `${label} · ${t('activity.source', { name: row.source })}` : label;
          }),
        ),
      ].join('\n')
    : '';

  const recentCallHint = (() => {
    if (activityPending || !recentCall?.lastCallAt) return null;
    const base = t('activity.recent', {
      time: formatClientCallTime(recentCall.lastCallAt, nowSec, locale),
    });
    if (recentCall.result === 'failed') return `${base} · ${t('calls.status.failed')}`;
    if (recentCall.result === 'tool_error') return `${base} · ${t('calls.status.toolError')}`;
    if (recentCall.result === 'cancelled') return `${base} · ${t('calls.status.cancelled')}`;
    return base;
  })();

  const ghostActionBtnCls =
    'zv-focus-ring inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1 rounded-[5px] border-0 bg-transparent px-2 text-[11.5px] font-medium text-ink-2 transition-colors hover:bg-black/[0.06] hover:text-foreground disabled:opacity-45 dark:hover:bg-white/[0.08]';

  return (
    <div
      data-client-strip={entry.id}
      data-client-live={isLive ? 'true' : 'false'}
      className="zv-airy-card group flex min-h-[42px] items-center gap-2.5 rounded-[8px] px-3 py-1.5"
    >
      {/* Left: hug-width bare client mark, sans name, clickable route dot, and live/setup indicator */}
      <div className="inline-flex max-w-[260px] shrink-0 items-center gap-2">
        {iconId ? (
          <ClientIcon id={iconId} className="size-[17px] shrink-0" />
        ) : (
          <span
            aria-hidden="true"
            data-client-monogram="true"
            className="grid size-[18px] shrink-0 place-items-center rounded-[5px] text-[9px] font-bold leading-none select-none"
            style={{
              backgroundColor: withHexAlpha(dotHex, isDark ? '24' : '16'),
              color: dotHex,
            }}
          >
            {buildNodeMonogram(entry.name)}
          </span>
        )}

        <span className="zv-row-title min-w-0 truncate">{entry.name}</span>

        <InlineColorBadgePicker
          entry={entry}
          dotHex={dotHex}
          disabled={savingColor}
          open={colorPickerOpen}
          onOpenChange={onColorPickerOpenChange}
          onSelectColor={onSelectColor}
        />

        {isLive ? (
          <Tooltip
            content={<span className="whitespace-pre-line">{liveDetailText}</span>}
            side="top"
            sideOffset={5}
          >
            <span
              data-client-live-badge={entry.id}
              className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-[var(--zv-accent-text)] select-none"
            >
              <span aria-hidden="true" className="zv-dot-live" />
              <span>{t('overview.clients.online')}</span>
            </span>
          </Tooltip>
        ) : isConnected ? (
          <span
            data-client-configured-badge={entry.id}
            className="inline-flex shrink-0 items-center rounded-[5px] border-0 bg-secondary/80 px-1.5 py-[1px] text-[11.5px] font-medium text-ink-3 select-none"
          >
            {t('tokens.apply.connectedBadge')}
          </span>
        ) : null}
      </div>

      {/* Middle: compact mono token, borderless Eye & Copy, and optional muted activity recency */}
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
        <code className="min-w-0 truncate font-mono text-[11.5px] text-ink-3">
          {isRevealed ? entry.token : maskToken(entry.token)}
        </code>

        <Tooltip
          content={isRevealed ? t('tokens.page.hideToken') : t('tokens.page.showToken')}
          side="top"
          sideOffset={5}
        >
          <button
            type="button"
            aria-label={isRevealed ? t('tokens.page.hideToken') : t('tokens.page.showToken')}
            onClick={onToggleReveal}
            className="zv-ghost-icon-btn relative grid size-6 shrink-0 cursor-pointer place-items-center rounded-[5px] border-0 bg-transparent text-ink-3 transition-colors hover:bg-black/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 dark:hover:bg-white/[0.08] after:absolute after:-inset-x-0.5 after:-inset-y-1 after:content-['']"
          >
            {isRevealed ? <EyeSlash className="size-3.5" /> : <Eye className="size-3.5" />}
          </button>
        </Tooltip>

        <InlineCopyIconButton
          value={`Bearer ${entry.token}`}
          tip={t('tokens.page.copyBearerTip')}
          toastText={t('tokens.page.copiedBearerToast', { name: entry.name })}
        />

        {recentCallHint && (
          <span
            data-client-activity-hint={entry.id}
            title={recentCallHint}
            className="ml-1 hidden min-w-0 truncate text-[11.5px] tabular-nums text-ink-3 sm:inline"
          >
            {recentCallHint}
          </span>
        )}
      </div>

      {/* Right: clean connection actions and borderless overflow menu */}
      <div className="flex shrink-0 items-center gap-1">
        {isConnected && resolvedClientId && setupStatus ? (
          <>
            <button type="button" onClick={onViewSnippet} className={ghostActionBtnCls}>
              <Code className="size-3.5" />
              <span>{t('tokens.page.snippetBtn')}</span>
            </button>
            <button
              type="button"
              disabled={openingApply}
              onClick={onOpenApply}
              className={ghostActionBtnCls}
            >
              <span>{t('tokens.page.reconnectBtn')}</span>
            </button>
          </>
        ) : supportsApply && resolvedClientId && setupStatus ? (
          <button
            type="button"
            disabled={openingApply}
            onClick={onOpenApply}
            className="inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] border-0 bg-secondary px-2 text-[11.5px] font-medium text-foreground transition-colors hover:bg-secondary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:opacity-45"
          >
            <PlugsConnected className="size-3.5" />
            <span>{t('tokens.page.oneClickBtn')}</span>
          </button>
        ) : (
          <button type="button" onClick={onViewSnippet} className={ghostActionBtnCls}>
            <Code className="size-3.5" />
            <span>{t('tokens.page.snippetBtn')}</span>
          </button>
        )}

        <TokenRowMoreMenu
          open={moreMenuOpen}
          canDelete={true}
          onOpenChange={onMoreMenuOpenChange}
          onViewSnippet={onViewSnippet}
          onOpenSnapshots={onOpenSnapshots}
          onRotate={onRotate}
          onDelete={onDelete}
        />
      </div>
    </div>
  );
}
