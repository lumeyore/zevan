import { ArrowsClockwise, Eye, EyeSlash, Moon, Play, Square } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { Tooltip } from '@/components/motion/tooltip';
import { Button } from '@/components/ui/button';
import type { DockerManagedMode, InstanceInfo, UpstreamDetail } from '@/lib/api';
import {
  formatManagedRuntimeLabel,
  formatMemoryBytes,
  formatShareScope,
  formatSleepPolicyLabel,
  formatTime,
} from '@/lib/format';
import { getUpstreamStatusMeta } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';

/** 格式化实例的空闲自动回收倒计时 */
function formatIdleCountdown(
  inst: InstanceInfo,
  sleepPolicy: string | undefined,
  idleSleepSec: number | undefined,
  nowSec: number,
): string | null {
  if (sleepPolicy === 'always_on') return '常驻运行';
  if (sleepPolicy === 'manual') return '手动管理';
  const idleLimit = idleSleepSec ?? 600;
  if (idleLimit <= 0) return null;
  const remaining = Math.max(0, inst.lastUsedAt + idleLimit - nowSec);
  if (remaining <= 0) return '即将空闲休眠';
  const mins = Math.floor(remaining / 60);
  const secs = remaining % 60;
  return mins > 0 ? `约 ${mins}m ${secs}s 后休眠` : `约 ${secs}s 后休眠`;
}

/** 判断会话标识是否为独立随机或 UUID 会话 ID */
function isIndependentSessionId(ownerSession: string, clientLabel?: string): boolean {
  const trimmed = ownerSession.trim();
  if (!trimmed) return false;
  const normalizedClient = (clientLabel ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  const normalizedSession = trimmed.toLowerCase().replace(/[\s_-]+/g, '');
  if (
    normalizedClient &&
    (normalizedSession === normalizedClient || normalizedSession.endsWith(normalizedClient))
  ) {
    return false;
  }
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(trimmed) || (trimmed.length >= 8 && /\d/.test(trimmed));
}

/** 生成运行实例的人类可读标题与独立会话后缀 */
export function resolveInstanceDisplay(inst: InstanceInfo): {
  headline: string;
  sessionTail: string | null;
} {
  const clientLabel = inst.clientName?.trim();
  const rawOwner = inst.ownerSession?.trim() || '';
  const hasRealSession = rawOwner ? isIndependentSessionId(rawOwner, clientLabel) : false;
  const sessionTail = hasRealSession
    ? `会话 ···${rawOwner.slice(-4)}`
    : clientLabel
      ? '共享实例'
      : null;
  if (clientLabel) {
    return { headline: clientLabel, sessionTail };
  }
  if (inst.share === 'global') {
    return { headline: '全局共享实例', sessionTail: null };
  }
  if (inst.share === 'project') {
    return { headline: '项目共享实例', sessionTail: null };
  }
  return { headline: '客户端会话实例', sessionTail };
}

export interface UpstreamEndpointRuntimeBarProps {
  detail: UpstreamDetail;
  maskedEndpoint: string;
  plainEndpoint: string;
  endpointRevealed: boolean;
  endpointCopied: boolean;
  currentLifecycleBusy: 'start' | 'sleep' | 'restart' | null;
  onToggleReveal: () => void;
  onCopyEndpoint: (endpoint: string, revealed: boolean) => void;
  onLifecycleAction: (action: 'start' | 'sleep' | 'restart') => void;
}

/** 渲染服务详情的连接端点与实例运行时双栏卡片 */
export function UpstreamEndpointRuntimeBar({
  detail,
  maskedEndpoint,
  plainEndpoint,
  endpointRevealed,
  endpointCopied,
  currentLifecycleBusy,
  onToggleReveal,
  onCopyEndpoint,
  onLifecycleAction,
}: UpstreamEndpointRuntimeBarProps) {
  const hasSecretMask = plainEndpoint !== maskedEndpoint || /••••|\*{4}/.test(maskedEndpoint);
  const effectiveRevealed = hasSecretMask && endpointRevealed;
  const currentEndpoint = effectiveRevealed ? plainEndpoint : maskedEndpoint;

  const def = detail.definition;
  const lc = detail.lifecycle;
  const isManagedHttp = def.transport !== 'stdio' && Boolean(def.managed?.enabled);
  const isDockerCompose =
    isManagedHttp && def.managed?.runtime === 'docker' && def.managed.docker?.mode === 'compose';
  const composeProject = isDockerCompose
    ? lc?.composeProject?.trim() || def.managed?.docker?.composeProject?.trim() || null
    : null;
  const composeSummary = isDockerCompose
    ? composeProject
      ? lc?.composeContainerCount != null && lc.composeContainerCount > 0
        ? `Compose · ${composeProject} (${lc.composeContainerCount} 容器)`
        : `Compose · ${composeProject}`
      : 'Compose'
    : null;
  const isStdio = def.transport === 'stdio';
  const hasRuntimeControl = isManagedHttp || isStdio;
  const isDisabled = def.enabled === false;
  const activeCount = detail.instances.length;
  const isRunning =
    !isDisabled && (activeCount > 0 || detail.status === 'running' || detail.status === 'starting');
  const effectiveStatus = isDisabled
    ? 'disabled'
    : detail.status === 'starting'
      ? 'starting'
      : isRunning
        ? 'running'
        : detail.status;
  const runtimeStatusMeta = getUpstreamStatusMeta(effectiveStatus, def.transport, isManagedHttp);
  const runtimeLabel =
    effectiveStatus === 'running'
      ? `${runtimeStatusMeta.label} · ${Math.max(1, activeCount)} 实例`
      : runtimeStatusMeta.label;
  const sleepLabel = formatSleepPolicyLabel(def.sleepPolicy, def.idleSleepSec);
  const memLabel = lc?.memoryBytes != null ? formatMemoryBytes(lc.memoryBytes) : null;

  return (
    <div className="grid min-w-0 grid-cols-1 gap-x-6 gap-y-3 border-y border-border/80 py-3 @[36rem]:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="text-[0.6875rem] font-medium leading-none text-ink-3">连接端点</div>
        {currentEndpoint ? (
          <div className="group/ep flex h-8 w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-[7px] bg-card-subtle/75 px-2.5 transition-colors hover:bg-card-subtle">
            <Tooltip
              content={
                <span className="block max-w-[460px] break-all whitespace-normal font-mono text-[0.71875rem]">
                  {currentEndpoint}
                </span>
              }
              side="bottom"
              sideOffset={6}
            >
              <code
                title={currentEndpoint}
                className="block min-w-0 flex-1 truncate font-mono text-[0.75rem] font-medium text-foreground select-text"
              >
                {currentEndpoint}
              </code>
            </Tooltip>
            {hasSecretMask && (
              <Tooltip
                content={effectiveRevealed ? '隐藏凭据明文' : '显示完整明文端点'}
                side="top"
                sideOffset={6}
              >
                <button
                  type="button"
                  aria-label={effectiveRevealed ? '隐藏明文端点' : '显示明文端点'}
                  onClick={onToggleReveal}
                  className="relative inline-flex size-6 shrink-0 items-center justify-center rounded-[6px] text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-y-1 after:-inset-x-0.5"
                >
                  {effectiveRevealed ? (
                    <EyeSlash className="size-3.5" />
                  ) : (
                    <Eye className="size-3.5" />
                  )}
                </button>
              </Tooltip>
            )}
            <button
              type="button"
              onClick={() => onCopyEndpoint(currentEndpoint, effectiveRevealed)}
              className={cn(
                'inline-flex h-6 shrink-0 items-center gap-1 rounded-[6px] border px-2 text-[0.6875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
                endpointCopied
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                  : 'border-border bg-card text-ink-2 group-hover/ep:border-border-strong hover:text-foreground',
              )}
            >
              <CopyStateIcon copied={endpointCopied} className="size-3" />
              <span>{endpointCopied ? '已复制' : '复制'}</span>
            </button>
          </div>
        ) : (
          <div className="flex h-8 items-center rounded-[7px] bg-card-subtle/50 px-2.5 font-mono text-[0.75rem] text-ink-3">
            —
          </div>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-1.5 @[36rem]:border-l @[36rem]:border-border/80 @[36rem]:pl-5">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <span className="shrink-0 whitespace-nowrap text-[0.6875rem] font-medium leading-none text-ink-3">
            实例策略
          </span>
          {hasRuntimeControl && (
            <div className="flex shrink-0 items-center gap-1.5">
              <span className="inline-flex items-center gap-1 text-[0.6875rem] font-medium text-ink-2 tabular-nums">
                <span
                  className={cn('size-[6px] shrink-0 rounded-full', runtimeStatusMeta.dotClass)}
                />
                <span>{runtimeLabel}</span>
              </span>
              {!isRunning ? (
                <button
                  type="button"
                  disabled={isDisabled || currentLifecycleBusy !== null}
                  onClick={() => onLifecycleAction('start')}
                  className="inline-flex h-5 items-center gap-1 rounded-[5px] border border-border bg-card-subtle px-1.5 text-[0.65625rem] font-medium text-ink-2 transition-colors hover:border-border-strong hover:text-foreground disabled:opacity-45 cursor-pointer"
                >
                  <Play weight="fill" className="size-2.5 translate-x-[0.5px]" />
                  <span>{currentLifecycleBusy === 'start' ? '启动中…' : '启动'}</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={currentLifecycleBusy !== null}
                    onClick={() => onLifecycleAction('sleep')}
                    className="inline-flex h-5 items-center gap-1 rounded-[5px] border border-border bg-card-subtle px-1.5 text-[0.65625rem] font-medium text-ink-2 transition-colors hover:border-border-strong hover:text-foreground disabled:opacity-45 cursor-pointer"
                  >
                    <Moon className="size-2.5" />
                    <span>{currentLifecycleBusy === 'sleep' ? '休眠中…' : '休眠'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={isDisabled || currentLifecycleBusy !== null}
                    onClick={() => onLifecycleAction('restart')}
                    className="inline-flex h-5 items-center gap-1 rounded-[5px] border border-border bg-card-subtle px-1.5 text-[0.65625rem] font-medium text-ink-2 transition-colors hover:border-border-strong hover:text-foreground disabled:opacity-45 cursor-pointer"
                  >
                    <ArrowsClockwise
                      className={cn(
                        'size-2.5',
                        currentLifecycleBusy === 'restart' && 'animate-spin',
                      )}
                    />
                    <span>{currentLifecycleBusy === 'restart' ? '重启中…' : '重启'}</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1.5 py-0.5">
          <div className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <span className="text-[0.6875rem] text-ink-3">
              {def.transport === 'stdio' ? '复用策略' : '连接方式'}
            </span>
            <span className="inline-flex h-6 items-center rounded-[6px] border border-border bg-card-subtle/70 px-2 text-[0.71875rem] font-medium text-foreground">
              {isManagedHttp && def.managed
                ? isDockerCompose
                  ? 'Docker Compose'
                  : formatManagedRuntimeLabel(def.managed.runtime)
                : def.transport === 'stdio'
                  ? formatShareScope(def.share)
                  : def.transport === 'sse'
                    ? 'SSE 长连'
                    : 'HTTP 直连'}
            </span>
          </div>
          <div className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <span className="text-[0.6875rem] text-ink-3">超时时间</span>
            <span className="font-mono text-[0.75rem] font-medium tabular-nums text-foreground">
              {def.startupTimeoutSec ?? 3000}s
            </span>
          </div>
          {hasRuntimeControl && (
            <>
              <span className="shrink-0 whitespace-nowrap rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium text-ink-2">
                {sleepLabel}
              </span>
              {lc?.pid != null && (
                <span className="shrink-0 whitespace-nowrap font-mono text-[0.6875rem] tabular-nums text-ink-3">
                  PID {lc.pid}
                </span>
              )}
              {composeSummary ? (
                <span className="max-w-[12rem] truncate font-mono text-[0.6875rem] text-ink-3">
                  {composeSummary}
                </span>
              ) : (
                lc?.containerName && (
                  <span className="max-w-[8.5rem] truncate font-mono text-[0.6875rem] text-ink-3">
                    {lc.containerName}
                  </span>
                )
              )}
              {memLabel && (
                <span className="shrink-0 whitespace-nowrap font-mono text-[0.6875rem] tabular-nums text-ink-3">
                  {memLabel}
                </span>
              )}
              {lc && lc.restartCount > 0 && (
                <span className="shrink-0 whitespace-nowrap text-[0.6875rem] tabular-nums text-amber-700 dark:text-amber-300">
                  重启 {lc.restartCount} 次
                </span>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export interface UpstreamInstancesListProps {
  instances: InstanceInfo[];
  sleepPolicy?: string;
  idleSleepSec?: number;
  dockerMode?: DockerManagedMode;
  active: boolean;
  stoppingInstanceKeys: Record<string, boolean>;
  onStopInstance: (key: string) => void;
}

/** 渲染可读化的运行中实例清单及空闲回收倒计时 */
export function UpstreamInstancesList({
  instances,
  sleepPolicy,
  idleSleepSec,
  dockerMode,
  active,
  stoppingInstanceKeys,
  onStopInstance,
}: UpstreamInstancesListProps) {
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const [confirmStopKey, setConfirmStopKey] = useState<string | null>(null);

  const countdownActive =
    active &&
    instances.length > 0 &&
    sleepPolicy !== 'always_on' &&
    sleepPolicy !== 'manual' &&
    (idleSleepSec ?? 600) > 0;

  useEffect(() => {
    if (!countdownActive) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const syncNow = () => setNowSec(Math.floor(Date.now() / 1000));
    const startTimer = () => {
      if (timer !== null || document.hidden) return;
      timer = setInterval(() => {
        if (document.hidden) {
          stopTimer();
          return;
        }
        syncNow();
      }, 1000);
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        stopTimer();
      } else {
        syncNow();
        startTimer();
      }
    };
    syncNow();
    startTimer();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      stopTimer();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [countdownActive]);

  if (instances.length === 0) {
    return (
      <div className="overflow-hidden rounded-[9px] border border-border bg-card py-8 text-center text-[0.75rem] text-ink-3">
        暂无运行中实例
      </div>
    );
  }

  return (
    <>
      <div className="overflow-hidden rounded-[9px] border border-border bg-card divide-y divide-border">
        {instances.map((inst) => {
          const isManagedInst = Boolean(inst.managed);
          const isComposeInst =
            isManagedInst && inst.runtime === 'docker' && dockerMode === 'compose';
          const isDockerInst = inst.runtime === 'docker' || Boolean(inst.containerName);
          const isStopping = Boolean(stoppingInstanceKeys[inst.key]);
          const display = resolveInstanceDisplay(inst);
          const countdown = formatIdleCountdown(inst, sleepPolicy, idleSleepSec, nowSec);
          const metaParts: string[] = [];
          if (display.sessionTail) metaParts.push(display.sessionTail);
          if (isComposeInst) {
            metaParts.push(inst.containerName ? `Compose · ${inst.containerName}` : 'Compose 编排');
          } else if (isDockerInst && inst.containerName) {
            metaParts.push(`容器 ${inst.containerName}`);
          }
          if (inst.pid != null) metaParts.push(`PID ${inst.pid}`);
          if (inst.startedAt) metaParts.push(`启动 ${formatTime(inst.startedAt)}`);
          metaParts.push(`最近活跃 ${formatTime(inst.lastUsedAt)}`);
          if (countdown) metaParts.push(countdown);

          return (
            <div
              key={inst.key}
              className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-[0.75rem]"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="size-[6px] shrink-0 rounded-full bg-status" />
                  <span className="truncate font-semibold text-foreground">{display.headline}</span>
                  <span className="shrink-0 rounded-[5px] border border-border bg-card-subtle px-1.5 py-[1px] text-[0.625rem] font-medium text-ink-2">
                    {isManagedInst
                      ? isComposeInst
                        ? 'Docker Compose'
                        : formatManagedRuntimeLabel(inst.runtime)
                      : inst.transport.toUpperCase()}
                  </span>
                </div>
                <div className="mt-0.5 text-[0.6875rem] tabular-nums text-ink-3">
                  {metaParts.join(' · ')}
                </div>
              </div>
              <Button
                type="button"
                variant="destructive"
                size="xs"
                disabled={isStopping}
                onClick={() => setConfirmStopKey(inst.key)}
              >
                <Square weight="fill" className="size-2.5" />
                {isStopping ? '停止中…' : '停止'}
              </Button>
            </div>
          );
        })}
      </div>

      <ConfirmDialog
        open={confirmStopKey !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmStopKey(null);
        }}
        title="确认停止运行实例"
        description="停止后该实例的在途调用会中断，下次客户端请求该服务时将按需重新拉起。"
        confirmText="确认停止"
        busyText="停止中…"
        busy={confirmStopKey ? Boolean(stoppingInstanceKeys[confirmStopKey]) : false}
        onConfirm={async () => {
          if (!confirmStopKey) return;
          const target = confirmStopKey;
          setConfirmStopKey(null);
          onStopInstance(target);
        }}
      />
    </>
  );
}
