import { ArrowRight } from '@phosphor-icons/react';
import type React from 'react';
import { useMemo } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { Button } from '@/components/ui/button';
import type { OverviewClientItem, OverviewEntryTokenSummary } from '@/lib/api';
import { formatTime } from '@/lib/format';
import { resolveTokenColorHex } from '@/lib/palette';
import { useTheme } from '@/lib/theme';

const MAX_VISIBLE_CLIENTS = 6;

export interface OverviewConnectedClientRow {
  // 令牌标识
  id: string;
  // 客户端展示名
  name: string;
  // 预设客户端类型
  clientKind: string | null;
  // 脱敏令牌后缀
  suffix: string;
  // 客户端色标
  color: string;
  // 是否当前在线
  online: boolean;
  // 最近活跃 Unix 秒级时间戳
  lastSeenAt: number | null;
}

/** 合并自定义入口令牌与活跃客户端状态并按在线与最近活跃排序 */
export function buildOverviewClientRows(
  entryTokens: OverviewEntryTokenSummary[],
  activeClients: OverviewClientItem[],
): OverviewConnectedClientRow[] {
  const customTokens = entryTokens.filter((tok) => !tok.isDefault);
  const rows: OverviewConnectedClientRow[] = customTokens.map((tok) => {
    const idLower = tok.id.toLowerCase();
    const nameLower = tok.name.toLowerCase();
    const matched = activeClients.find(
      (c) =>
        c.tokenId?.toLowerCase() === idLower ||
        c.id.toLowerCase() === idLower ||
        c.name.toLowerCase() === nameLower ||
        (Boolean(tok.suffix) && c.tokenSuffix === tok.suffix),
    );
    return {
      id: tok.id,
      name: tok.name,
      clientKind: tok.clientKind ?? matched?.clientKind ?? null,
      suffix: tok.suffix || matched?.tokenSuffix || '',
      color: tok.color || matched?.color || '',
      online: Boolean(tok.online || matched?.online),
      lastSeenAt: matched?.lastSeenAt ?? null,
    };
  });

  rows.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    const aSeen = a.lastSeenAt ?? 0;
    const bSeen = b.lastSeenAt ?? 0;
    if (aSeen !== bSeen) return bSeen - aSeen;
    return a.name.localeCompare(b.name, 'zh-CN');
  });

  return rows;
}

/** 格式化离线客户端的最近活跃时间短文案 */
export function formatClientLastSeenLabel(ts?: number | null, nowSec?: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '已接入';
  const current = nowSec ?? Math.floor(Date.now() / 1000);
  const diff = Math.max(0, current - ts);
  if (diff < 60) return '刚刚活跃';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 7 * 86400) return `${Math.floor(diff / 86400)} 天前`;
  return formatTime(ts);
}

interface OverviewClientsCardProps {
  entryTokens: OverviewEntryTokenSummary[];
  activeClients: OverviewClientItem[];
  onNavigateTokens: () => void;
}

/** 总览右栏底部已接入客户端摘要卡片 */
/** 渲染总览卡片右上角跳转按钮 */
export function OverviewCardLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-center gap-1 text-[0.75rem] font-medium text-ink-3 transition-colors hover:text-foreground cursor-pointer"
    >
      <span>{label}</span>
      <ArrowRight className="size-3" />
    </button>
  );
}

/** 渲染总览三栏统一样式卡片容器 */
export function OverviewSectionCard({
  title,
  count,
  right,
  children,
}: {
  title: string;
  count?: number;
  right?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-[11px] border border-border bg-card">
      <div className="flex items-center justify-between border-b border-border px-[15px] py-3">
        <div className="flex items-center gap-2">
          <span className="text-[0.78125rem] font-semibold text-foreground">{title}</span>
          {count !== undefined && count > 0 && (
            <span className="text-[0.71875rem] tabular-nums text-ink-3">{count}</span>
          )}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

export function OverviewClientsCard({
  entryTokens,
  activeClients,
  onNavigateTokens,
}: OverviewClientsCardProps) {
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';

  const rows = useMemo(
    () => buildOverviewClientRows(entryTokens, activeClients),
    [entryTokens, activeClients],
  );
  const visibleRows = rows.slice(0, MAX_VISIBLE_CLIENTS);
  const hasMore = rows.length > MAX_VISIBLE_CLIENTS;

  return (
    <OverviewSectionCard
      title="已接入客户端"
      count={rows.length}
      right={<OverviewCardLink label="配置" onClick={onNavigateTokens} />}
    >
      <div className="divide-y divide-border">
        {visibleRows.map((client) => {
          const colorHex = resolveTokenColorHex(client.color, client.name);
          const offlineStatus = formatClientLastSeenLabel(client.lastSeenAt);
          return (
            <button
              key={client.id}
              type="button"
              onClick={onNavigateTokens}
              className="flex w-full items-center justify-between gap-3 px-[15px] py-[10px] text-left transition-colors hover:bg-card-subtle cursor-pointer"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <ClientAvatar
                  name={client.name}
                  clientKind={client.clientKind}
                  colorHex={colorHex}
                  isDark={isDark}
                  size="sm"
                />
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[0.8125rem] font-normal text-foreground">
                    {client.name}
                  </span>
                  {client.suffix && (
                    <span className="shrink-0 rounded-[5px] bg-secondary px-1.5 py-[1px] font-mono text-[0.65625rem] text-ink-3">
                      {client.suffix}
                    </span>
                  )}
                </div>
              </div>

              {client.online ? (
                <span className="inline-flex shrink-0 items-center gap-1.5 text-[0.71875rem] font-medium text-emerald-700 dark:text-emerald-400">
                  <span className="size-[6px] shrink-0 rounded-full bg-emerald-500" />
                  <span>当前在线</span>
                </span>
              ) : (
                <span
                  title={
                    client.lastSeenAt ? `最近活跃：${formatTime(client.lastSeenAt)}` : undefined
                  }
                  className="shrink-0 text-[0.71875rem] tabular-nums text-ink-3"
                >
                  {offlineStatus}
                </span>
              )}
            </button>
          );
        })}

        {rows.length === 0 && (
          <div className="flex items-center justify-between px-[15px] py-3.5 text-[0.75rem] text-ink-3">
            <span>暂未配置自定义客户端</span>
            <Button size="xs" variant="outline" onClick={onNavigateTokens}>
              前往配置
            </Button>
          </div>
        )}

        {hasMore && (
          <button
            type="button"
            onClick={onNavigateTokens}
            className="flex w-full items-center justify-center gap-1 px-[15px] py-2 text-[0.71875rem] font-medium text-ink-3 transition-colors hover:bg-card-subtle hover:text-foreground cursor-pointer"
          >
            <span>查看全部 ({rows.length})</span>
            <ArrowRight className="size-3" />
          </button>
        )}
      </div>
    </OverviewSectionCard>
  );
}
