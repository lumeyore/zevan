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
import { buildNodeMonogram } from '@/lib/palette';
import { cn } from '@/lib/utils';

export interface UpstreamFailureInfo {
  // 失败时间戳
  ts?: number | null;
  // 原始错误信息
  message: string;
}

/** 渲染连接失败悬停提示内容 */
export function UpstreamFailureTooltipContent({ failure }: { failure: UpstreamFailureInfo }) {
  const failInfo = formatConnectionError(failure.message);
  return (
    <div className="space-y-1 text-left">
      <div className="font-medium">
        {failInfo.summary}
        {failure.ts ? ` · ${formatTime(failure.ts)}` : ''}
      </div>
      {failInfo.detail && (
        <div className="break-all font-mono text-[0.6875rem] opacity-90">{failInfo.detail}</div>
      )}
    </div>
  );
}

/** 渲染带提示的上游状态徽章 */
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
  const statusMeta = getUpstreamStatusMeta(status, transport, managed);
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
  // 规则模式
  kind: 'all' | 'only';
  // 已选规范客户端标识
  clients: string[];
  // 已选客户端展示名称
  clientNames: string[];
  // 常规微标文案
  label: string;
  // 紧凑微标文案
  compactLabel: string;
  // 悬停说明文案
  tooltip: string;
}

export interface VisibilityClientIconItem {
  // 规范客户端标识
  id: string;
  // 客户端展示名称
  label: string;
  // 预设客户端图标标识
  iconId: ClientIconId | null;
}

export interface VisibilityClientIconSummary {
  // 规则模式
  kind: 'all' | 'only';
  // 全部可见客户端清单
  items: VisibilityClientIconItem[];
  // 平铺展示的客户端图标项
  visible: VisibilityClientIconItem[];
  // 折叠溢出数量
  overflow: number;
  // 已选客户端总数
  total: number;
  // 完整名单悬停提示文案
  tooltip: string;
}

/** 解析服务客户端可见性展示元数据 */
export function resolveUpstreamVisibilityMeta(agents?: {
  only?: string[];
}): UpstreamVisibilityMeta {
  const only = normalizeVisibilityClientList(agents?.only);

  if (only.length > 0) {
    const clientNames = only.map(formatVisibilityClientLabel);
    return {
      kind: 'only',
      clients: only,
      clientNames,
      label: `仅 ${only.length} 端可见`,
      compactLabel: `仅 ${only.length} 端可见`,
      tooltip: `指定可见：${clientNames.join('、')}`,
    };
  }

  return {
    kind: 'all',
    clients: [],
    clientNames: [],
    label: '全部可见',
    compactLabel: '全部可见',
    tooltip: '对所有已接入客户端可见',
  };
}

/** 按上限拆分客户端可见性图标组与溢出计数 */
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

/** 渲染紧凑客户端可见性图标组与溢出计数 */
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

/** 渲染服务客户端可见性图标微标 */
export function UpstreamVisibilityBadge({
  agents,
  compact = false,
  selected = false,
}: {
  agents?: { only?: string[] };
  compact?: boolean;
  selected?: boolean;
}) {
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
      全部可见
    </span>
  );
}
