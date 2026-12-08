import { ClientIcon } from '@/components/client-icon';
import { Tooltip } from '@/components/motion/tooltip';
import { Badge } from '@/components/ui/badge';
import type { TransportKind, UpstreamStatus } from '@/lib/api';
import {
  type ClientIconId,
  formatConnectionError,
  formatTime,
  formatVisibilityClientLabel,
  getUpstreamStatusMeta,
  normalizeVisibilityClientList,
  resolveClientIconId,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { formatPlural, translate } from '@/lib/locale-store';
import { buildNodeMonogram } from '@/lib/palette';
import { cn } from '@/lib/utils';

export interface UpstreamFailureInfo {
  // Failure timestamp
  ts?: number | null;
  // Raw error message
  message: string;
}

/** Render hover tooltip content for connection failures */
export function UpstreamFailureTooltipContent({ failure }: { failure: UpstreamFailureInfo }) {
  const { locale } = useI18n();
  const failInfo = formatConnectionError(failure.message, { locale });
  return (
    <div className="space-y-1 text-left">
      <div className="font-medium">
        {failInfo.summary}
        {failure.ts ? ` · ${formatTime(failure.ts, locale)}` : ''}
      </div>
      {failInfo.detail && (
        <div className="break-all font-mono text-[0.6875rem] opacity-90">{failInfo.detail}</div>
      )}
    </div>
  );
}

/** Render upstream status badge with tooltip */
export function UpstreamStatusBadge({
  status,
  transport,
  managed,
  failure,
  side = 'top',
  stopPropagation = false,
  className,
}: {
  status: UpstreamStatus;
  transport?: TransportKind;
  managed?: boolean;
  failure?: UpstreamFailureInfo | null;
  side?: 'top' | 'bottom' | 'left' | 'right';
  stopPropagation?: boolean;
  className?: string;
}) {
  const { locale } = useI18n();
  const statusMeta = getUpstreamStatusMeta(status, transport, managed, locale);
  const tipContent = failure ? <UpstreamFailureTooltipContent failure={failure} /> : statusMeta.tip;

  const badge = (
    <Badge
      variant={statusMeta.variant}
      className={cn('shrink-0', tipContent && 'cursor-help', className)}
    >
      <span
        aria-hidden="true"
        className={cn('size-[6px] shrink-0 rounded-full', statusMeta.dotClass)}
      />
      {statusMeta.label}
    </Badge>
  );

  if (!tipContent) {
    return badge;
  }

  return (
    <Tooltip content={tipContent} side={side} sideOffset={6}>
      <span
        className="inline-flex shrink-0"
        onClick={stopPropagation ? (e) => e.stopPropagation() : undefined}
      >
        {badge}
      </span>
    </Tooltip>
  );
}

export interface UpstreamVisibilityMeta {
  // Rule mode
  kind: 'all' | 'only';
  // Selected canonical client IDs
  clients: string[];
  // Selected client display names
  clientNames: string[];
  // Standard badge label
  label: string;
  // Compact badge label
  compactLabel: string;
  // Hover tooltip description
  tooltip: string;
}

export interface VisibilityClientIconItem {
  // Canonical client identifier
  id: string;
  // Client display name
  label: string;
  // Preset client icon identifier
  iconId: ClientIconId | null;
}

export interface VisibilityClientIconSummary {
  // Rule mode
  kind: 'all' | 'only';
  // Full list of visible clients
  items: VisibilityClientIconItem[];
  // Inline client icon items displayed directly
  visible: VisibilityClientIconItem[];
  // Overflow count collapsed behind badge
  overflow: number;
  // Total selected client count
  total: number;
  // Tooltip text listing all visible clients
  tooltip: string;
}

/** Resolve display metadata for service client visibility */
export function resolveUpstreamVisibilityMeta(agents?: {
  only?: string[];
}): UpstreamVisibilityMeta {
  const only = normalizeVisibilityClientList(agents?.only);

  if (only.length > 0) {
    const clientNames = only.map(formatVisibilityClientLabel);
    const countLabel = formatPlural(
      only.length,
      {
        one: translate('upstreams.visibility.onlyCountOne'),
        other: translate('upstreams.visibility.onlyCountOther'),
      },
      { count: only.length },
    );
    return {
      kind: 'only',
      clients: only,
      clientNames,
      label: countLabel,
      compactLabel: countLabel,
      tooltip: translate('upstreams.visibility.selectedTooltip', {
        clients: clientNames.join(translate('upstreams.visibility.listSeparator')),
      }),
    };
  }

  const allClientsLabel = translate('terms.allClients');
  return {
    kind: 'all',
    clients: [],
    clientNames: [],
    label: allClientsLabel,
    compactLabel: allClientsLabel,
    tooltip: translate('upstreams.visibility.allTooltip'),
  };
}

/** Split visible client icons into inline items and overflow count by max limit */
export function resolveVisibilityIconSummary(
  agents: { only?: string[] } | undefined,
  maxVisible: number,
): VisibilityClientIconSummary {
  const meta = resolveUpstreamVisibilityMeta(agents);
  const limit = Math.max(0, Math.floor(maxVisible));

  if (meta.kind === 'all') {
    return {
      kind: 'all',
      items: [],
      visible: [],
      overflow: 0,
      total: 0,
      tooltip: meta.tooltip,
    };
  }

  const items: VisibilityClientIconItem[] = meta.clients.map((id, idx) => {
    const label = meta.clientNames[idx] || formatVisibilityClientLabel(id);
    return {
      id,
      label,
      iconId: resolveClientIconId(id, label),
    };
  });

  const visible = items.slice(0, limit);
  const overflow = Math.max(0, items.length - visible.length);

  return {
    kind: 'only',
    items,
    visible,
    overflow,
    total: items.length,
    tooltip: meta.tooltip,
  };
}

/** Render compact client visibility icon group with overflow counter */
export function ClientVisibilityIcons({
  items,
  overflow,
  size = 'sm',
  className,
}: {
  items: VisibilityClientIconItem[];
  overflow: number;
  size?: 'xs' | 'sm';
  className?: string;
}) {
  const isMini = size === 'xs';
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center text-foreground',
        isMini ? 'gap-[3px]' : 'gap-[5px]',
        className,
      )}
    >
      {items.map((item) =>
        item.iconId ? (
          <ClientIcon
            key={item.id}
            id={item.iconId}
            className={isMini ? 'size-[11px]' : 'size-[13.5px]'}
          />
        ) : (
          <span
            key={item.id}
            aria-hidden="true"
            data-client-monogram="true"
            className={cn(
              'grid shrink-0 place-items-center rounded-[3px] border border-border bg-secondary leading-none font-bold text-ink-2 select-none',
              isMini ? 'size-[12px] text-[7px]' : 'size-[14px] text-[8px]',
            )}
          >
            {buildNodeMonogram(item.label)}
          </span>
        ),
      )}
      {overflow > 0 && (
        <span
          className={cn(
            'shrink-0 leading-none font-semibold tabular-nums text-ink-2',
            isMini ? 'text-[0.59375rem]' : 'text-[0.6875rem]',
          )}
        >
          +{overflow}
        </span>
      )}
    </span>
  );
}

/** Render service client visibility icon badge */
export function UpstreamVisibilityBadge({
  agents,
  compact = false,
  selected = false,
}: {
  agents?: { only?: string[] };
  compact?: boolean;
  selected?: boolean;
}) {
  const { t } = useI18n();
  const summary = resolveVisibilityIconSummary(agents, compact ? 3 : 4);

  if (summary.kind === 'only') {
    return (
      <Tooltip content={summary.tooltip} side="top" sideOffset={6}>
        <span
          data-visibility-icons={compact ? 'compact' : 'default'}
          className={cn(
            'inline-flex shrink-0 items-center border select-none cursor-help',
            compact
              ? cn(
                  'rounded-[4px] px-1 py-[1.5px]',
                  selected
                    ? 'border-border-strong/75 bg-card dark:border-white/[0.15] dark:bg-white/[0.08]'
                    : 'border-border bg-card-subtle dark:bg-white/[0.05]',
                )
              : 'h-6 rounded-[6px] border-border-strong/80 bg-card px-[7px]',
          )}
        >
          <ClientVisibilityIcons
            items={summary.visible}
            overflow={summary.overflow}
            size={compact ? 'xs' : 'sm'}
          />
        </span>
      </Tooltip>
    );
  }

  if (compact) {
    return null;
  }

  return (
    <span className="inline-flex h-6 items-center rounded-[6px] border border-border bg-card px-2 text-[0.6875rem] font-medium text-ink-3 select-none">
      {t('terms.allClients')}
    </span>
  );
}
