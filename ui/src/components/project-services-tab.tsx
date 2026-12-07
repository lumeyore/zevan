import {
  ArrowsClockwise,
  ArrowUpRight,
  Lightning,
  PencilSimple,
  Plus,
} from '@phosphor-icons/react';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import { Tooltip } from '@/components/motion/tooltip';
import { Button } from '@/components/ui/button';
import { UpstreamIconButton } from '@/components/upstream-icon';
import {
  UpstreamFailureTooltipContent,
  UpstreamVisibilityBadge,
} from '@/components/upstream-status-badge';
import type { OverviewResponse, UpstreamDef, UpstreamStatus, UpstreamSummary } from '@/lib/api';
import {
  formatTokensK,
  formatTokensTooltip,
  formatUpstreamEndpoint,
  getUpstreamStatusMeta,
  SERVICE_TOKEN_WARN_THRESHOLD,
} from '@/lib/format';
import type { ProjectExclusiveServicesSummary } from '@/lib/project-helpers';
import { resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';

export interface ProjectServicesTabProps {
  projectId: string;
  entries: Array<[string, UpstreamDef]>;
  exclusiveSummary: ProjectExclusiveServicesSummary;
  upstreamStatusMap: Record<string, UpstreamSummary>;
  overviewSnapshot: OverviewResponse | null;
  upstreamFailures: Record<string, { kind: string; ts: number; message: string }>;
  testStates: Record<string, ButtonState>;
  togglingUpstreams: Record<string, boolean>;
  batchTestingUnprobed: boolean;
  offlineProjectRemoteCount: number;
  recheckingOffline: boolean;
  onOpenAddUpstream: () => void;
  onBatchTestUnprobed: (names: string[]) => void;
  onRecheckOffline: () => void;
  onPickIcon: (target: { name: string; icon?: string | null }) => void;
  onTestUpstream: (uname: string, displayName: string) => void;
  onEditUpstream: (uname: string) => void;
  onToggleUpstream: (uname: string, displayName: string, nextEnabled: boolean) => void;
  onOpenUpstream?: (scope: string, name: string) => void;
}

/** 渲染项目详情「专属服务」页签内容 */
export function ProjectServicesTab({
  projectId,
  entries,
  exclusiveSummary,
  upstreamStatusMap,
  overviewSnapshot,
  upstreamFailures,
  testStates,
  togglingUpstreams,
  batchTestingUnprobed,
  offlineProjectRemoteCount,
  recheckingOffline,
  onOpenAddUpstream,
  onBatchTestUnprobed,
  onRecheckOffline,
  onPickIcon,
  onTestUpstream,
  onEditUpstream,
  onToggleUpstream,
  onOpenUpstream,
}: ProjectServicesTabProps) {
  if (entries.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 rounded-[11px] border border-dashed border-border bg-card-subtle/40 px-6 py-14 text-center">
        <p className="text-[0.84375rem] font-semibold text-foreground">暂无项目专属 MCP</p>
        <p className="max-w-[26rem] text-[0.75rem] leading-relaxed text-ink-3">
          添加专属 MCP 后，按目录自动加载。
        </p>
        <Button type="button" size="sm" onClick={onOpenAddUpstream}>
          <Plus weight="bold" className="size-3.5" />
          添加专属服务
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* 轻量汇总工具行 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[0.75rem] tabular-nums text-ink-2">
          <span>{exclusiveSummary.text}</span>
          <InfoTooltip
            ariaLabel="项目专属服务说明"
            side="bottom"
            content="仅命中本项目目录或使用独立入口时加载。"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {(exclusiveSummary.unprobedNames.length > 0 || batchTestingUnprobed) && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={batchTestingUnprobed}
              onClick={() => onBatchTestUnprobed(exclusiveSummary.unprobedNames)}
            >
              <Lightning
                weight="regular"
                className={cn('size-3.5', batchTestingUnprobed && 'animate-pulse')}
              />
              <span className="tabular-nums">
                {batchTestingUnprobed
                  ? '批量测试中…'
                  : `测试待连接 (${exclusiveSummary.unprobedNames.length})`}
              </span>
            </Button>
          )}
          {(offlineProjectRemoteCount > 0 || recheckingOffline) && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={recheckingOffline}
              onClick={onRecheckOffline}
            >
              <ArrowsClockwise className={cn('size-3', recheckingOffline && 'animate-spin')} />
              <span className="tabular-nums">
                {recheckingOffline ? '重检中…' : `重检离线 (${offlineProjectRemoteCount})`}
              </span>
            </Button>
          )}
          <Button type="button" size="xs" onClick={onOpenAddUpstream}>
            <Plus weight="bold" className="size-3" />
            添加专属服务
          </Button>
        </div>
      </div>

      {/* 专属服务细线列表 */}
      <div className="divide-y divide-border overflow-hidden rounded-[10px] border border-border bg-card">
        {entries.map(([uname, udef]) => {
          const endpoint = formatUpstreamEndpoint(udef);
          const upstreamSummary = upstreamStatusMap[uname];
          const isEnabled = udef.enabled !== false;
          const runtimeStatus: UpstreamStatus =
            upstreamSummary?.status ?? (isEnabled ? 'unprobed' : 'disabled');
          const failure = upstreamFailures[uname];
          const statusMeta = getUpstreamStatusMeta(
            isEnabled ? runtimeStatus : 'disabled',
            udef.transport,
            Boolean(upstreamSummary?.managed || udef.managed?.enabled),
          );
          const health = resolveUpstreamHealth({
            enabled: isEnabled,
            status: runtimeStatus,
            health: upstreamSummary?.health,
          });
          const isErrorState = health === 'offline';
          const errorTip = failure ? (
            <UpstreamFailureTooltipContent failure={failure} />
          ) : (
            statusMeta.tip
          );
          const overviewServer = overviewSnapshot?.servers?.find(
            (s) => s.scope === projectId && (s.rawName || s.id) === uname,
          );
          const toolCount = upstreamSummary?.exposedTools ?? overviewServer?.toolCount ?? 0;
          const srvTokens =
            upstreamSummary?.estimatedTokens ?? overviewServer?.estimatedTokens ?? 0;
          const displayName = udef.title || uname;
          const isToggling = Boolean(togglingUpstreams[uname]);

          const testButton = (
            <StatefulButton
              variant="ghost"
              size="sm"
              disabled={!isEnabled || batchTestingUnprobed}
              state={testStates[uname] || 'idle'}
              loadingText="测试中"
              successText="通过"
              errorText="失败"
              icon={<Lightning weight="regular" className="size-3.5" />}
              onClick={() => onTestUpstream(uname, displayName)}
              className="h-7 rounded-[6px] px-2 text-[0.71875rem] text-ink-2 hover:text-foreground"
            >
              测试
            </StatefulButton>
          );

          return (
            <div
              key={uname}
              className={cn(
                'flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[0.78125rem] transition-colors hover:bg-card-subtle/60',
                !isEnabled && 'bg-card-subtle/30',
              )}
            >
              <div
                className={cn(
                  'flex min-w-0 flex-1 items-center gap-3 transition-opacity',
                  !isEnabled && 'opacity-55',
                )}
              >
                <UpstreamIconButton
                  icon={udef.icon}
                  size="sm"
                  ariaLabel={`更换 ${displayName} 图标`}
                  onClick={() => onPickIcon({ name: uname, icon: udef.icon })}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-semibold text-foreground">{displayName}</span>
                    {health === 'disabled' || health === 'unprobed' ? (
                      <span
                        className={cn(
                          'inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-border bg-card-subtle px-1.5 py-[1px] text-[0.65625rem] font-medium',
                          health === 'disabled' ? 'text-ink-3' : 'text-ink-2',
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn('size-[5.5px] rounded-full', statusMeta.dotClass)}
                        />
                        {statusMeta.label}
                      </span>
                    ) : isErrorState ? (
                      <Tooltip content={errorTip} side="top" sideOffset={6}>
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-orange-500/30 bg-orange-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium text-[#ea580c] dark:text-orange-400 cursor-help">
                          <span
                            aria-hidden="true"
                            className={cn('size-[5.5px] rounded-full', statusMeta.dotClass)}
                          />
                          {statusMeta.label}
                        </span>
                      </Tooltip>
                    ) : (
                      <span
                        title={formatTokensTooltip(srvTokens)}
                        className="inline-flex shrink-0 items-center gap-1.5 text-[0.71875rem] tabular-nums text-ink-3"
                      >
                        <span
                          aria-hidden="true"
                          className={cn('size-[6px] rounded-full', statusMeta.dotClass)}
                        />
                        <span>{statusMeta.label}</span>
                        <span>·</span>
                        <span>{toolCount} 工具</span>
                        <span>·</span>
                        <span
                          className={cn(
                            'font-mono',
                            srvTokens >= SERVICE_TOKEN_WARN_THRESHOLD &&
                              'font-medium text-amber-700 dark:text-amber-300',
                          )}
                        >
                          {formatTokensK(srvTokens)}
                        </span>
                      </span>
                    )}
                    <UpstreamVisibilityBadge agents={udef.agents} compact />
                  </div>
                  <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[0.71875rem] text-ink-3">
                    <span className="shrink-0 font-mono text-[0.65625rem] font-medium text-ink-2">
                      {udef.transport.toUpperCase()}
                    </span>
                    <span aria-hidden="true" className="text-ink-3/60">
                      ·
                    </span>
                    <span title={endpoint} className="min-w-0 truncate font-mono">
                      {endpoint}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {onOpenUpstream && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => onOpenUpstream(projectId, uname)}
                    className="h-7 rounded-[6px] px-2 text-[0.71875rem] text-ink-2 hover:text-foreground"
                  >
                    <span>管理</span>
                    <ArrowUpRight className="size-3" />
                  </Button>
                )}
                {!isEnabled ? (
                  <Tooltip content="当前服务已停用，启用后再测试连接" side="top" sideOffset={6}>
                    <span className="inline-flex">{testButton}</span>
                  </Tooltip>
                ) : (
                  testButton
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => onEditUpstream(uname)}
                  className="h-7 rounded-[6px] px-2 text-[0.71875rem] text-ink-2 hover:text-foreground"
                >
                  <PencilSimple className="size-3.5" />
                  编辑
                </Button>
                <div className="pl-1">
                  <DesktopSwitch
                    checked={isEnabled}
                    disabled={isToggling}
                    onCheckedChange={(checked) => onToggleUpstream(uname, displayName, checked)}
                    ariaLabel={`切换专属服务 ${displayName} 启用状态`}
                  />
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
