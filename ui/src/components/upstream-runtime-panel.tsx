import {
  ArrowsClockwise,
  CheckCircle,
  Eye,
  EyeSlash,
  Info,
  Moon,
  Play,
  Square,
  WarningCircle,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { Tooltip } from '@/components/motion/tooltip';
import { Button } from '@/components/ui/button';
import type {
  DockerManagedMode,
  InstanceInfo,
  TestConnectionResult,
  UpstreamDetail,
} from '@/lib/api';
import {
  formatConnectionError,
  formatDuration,
  formatDurationExactMs,
  formatManagedRuntimeLabel,
  formatMemoryBytes,
  formatShareScope,
  formatSleepPolicyLabel,
  formatTime,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { resolveUpstreamProjectScope } from '@/lib/project-scope';
import { getUpstreamStatusMeta } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';

/** Format idle auto-sleep countdown label */
function formatIdleCountdown(
  inst: InstanceInfo,
  sleepPolicy: string | undefined,
  idleSleepSec: number | undefined,
  nowSec: number,
): string | null {
  if (sleepPolicy === 'always_on') return translate('upstreams.runtime.alwaysOn');
  if (sleepPolicy === 'manual') return translate('upstreams.runtime.manual');
  const idleLimit = idleSleepSec ?? 600;
  if (idleLimit <= 0) return null;
  const remaining = Math.max(0, inst.lastUsedAt + idleLimit - nowSec);
  if (remaining <= 0) return translate('upstreams.runtime.idleSoon');
  const mins = Math.floor(remaining / 60);
  const secs = remaining % 60;
  return mins > 0
    ? translate('upstreams.runtime.idleMinsSecs', { mins, secs })
    : translate('upstreams.runtime.idleSecs', { secs });
}

/** Check whether a session identifier is a standalone random or UUID session ID */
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

/** Build human-readable instance title and standalone session suffix */
export function resolveInstanceDisplay(inst: InstanceInfo): {
  headline: string;
  sessionTail: string | null;
} {
  const clientLabel = inst.clientName?.trim();
  const rawOwner = inst.ownerSession?.trim() || '';
  const hasRealSession = rawOwner ? isIndependentSessionId(rawOwner, clientLabel) : false;
  const sessionTail = hasRealSession
    ? translate('upstreams.runtime.sessionTail', { tail: rawOwner.slice(-4) })
    : clientLabel
      ? translate('upstreams.runtime.sharedInstance')
      : null;
  if (clientLabel) {
    return { headline: clientLabel, sessionTail };
  }
  if (inst.share === 'global') {
    return { headline: translate('upstreams.runtime.globalSharedInstance'), sessionTail: null };
  }
  if (inst.share === 'project') {
    return { headline: translate('upstreams.runtime.projectSharedInstance'), sessionTail: null };
  }
  return { headline: translate('upstreams.runtime.clientSessionInstance'), sessionTail };
}

export interface UpstreamConnectionBannerProps {
  detail: UpstreamDetail;
  testOutcome: { key: string; result: TestConnectionResult } | null;
}

/** Render inline connection test result or latest runtime failure banner */
export function UpstreamConnectionBanner({ detail, testOutcome }: UpstreamConnectionBannerProps) {
  const { t, plural } = useI18n();
  const currentKey = `${detail.scope}/${detail.name}`;
  const activeOutcome = testOutcome?.key === currentKey ? testOutcome.result : null;

  if (activeOutcome?.ok) {
    return (
      <div className="min-w-0 max-w-full overflow-hidden rounded-[9px] border border-emerald-500/25 bg-emerald-500/8 px-3 py-2 text-[0.75rem] text-emerald-800 dark:text-emerald-200">
        <div className="flex min-w-0 items-start gap-2">
          <CheckCircle weight="fill" className="mt-0.5 size-4 shrink-0 text-emerald-500" />
          <div className="min-w-0 flex-1 font-medium break-words [overflow-wrap:anywhere]">
            {t('upstreams.page.bannerConnected')}
            <span title={formatDurationExactMs(activeOutcome.durationMs)} className="tabular-nums">
              {formatDuration(activeOutcome.durationMs)}
            </span>
            {plural(
              activeOutcome.tools.length,
              {
                one: t('upstreams.page.bannerToolsOne'),
                other: t('upstreams.page.bannerToolsOther'),
              },
              { count: activeOutcome.tools.length },
            )}
          </div>
        </div>
      </div>
    );
  }

  const rawError =
    activeOutcome && !activeOutcome.ok
      ? activeOutcome.error || detail.failure?.message
      : detail.failure?.message;
  if (!rawError && !(activeOutcome && !activeOutcome.ok)) {
    return null;
  }

  const failInfo = formatConnectionError(rawError);
  const metaParts: string[] = [];
  if (detail.failure?.ts) {
    metaParts.push(formatTime(detail.failure.ts));
  }
  if (activeOutcome && !activeOutcome.ok) {
    metaParts.push(formatDuration(activeOutcome.durationMs));
  }

  return (
    <div className="min-w-0 max-w-full overflow-hidden rounded-[9px] border border-red-500/25 bg-red-500/8 px-3 py-2 text-[0.75rem] text-red-700 dark:text-red-300">
      <div className="flex min-w-0 items-start gap-2">
        <WarningCircle weight="fill" className="mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <div
            title={
              activeOutcome && !activeOutcome.ok
                ? formatDurationExactMs(activeOutcome.durationMs)
                : undefined
            }
            className="font-medium tabular-nums break-words [overflow-wrap:anywhere]"
          >
            {failInfo.summary}
            {metaParts.length > 0 ? ` · ${metaParts.join(' · ')}` : ''}
          </div>
          {failInfo.detail && (
            <div className="mt-1 max-h-24 overflow-y-auto overflow-x-hidden pb-2 font-mono text-[0.6875rem] leading-relaxed break-all [overflow-wrap:anywhere] whitespace-pre-wrap opacity-90">
              {failInfo.detail}
            </div>
          )}
        </div>
      </div>
    </div>
  );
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

/** Render two-column endpoint and runtime card in service detail view */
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
  const { t, plural } = useI18n();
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
        ? plural(
            lc.composeContainerCount,
            {
              one: t('upstreams.runtime.composeWithCountOne'),
              other: t('upstreams.runtime.composeWithCountOther'),
            },
            { project: composeProject, count: lc.composeContainerCount },
          )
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
  const runningInstanceCount = Math.max(1, activeCount);
  const runtimeLabel =
    effectiveStatus === 'running'
      ? plural(
          runningInstanceCount,
          {
            one: t('upstreams.runtime.runningInstancesOne'),
            other: t('upstreams.runtime.runningInstancesOther'),
          },
          { status: runtimeStatusMeta.label, count: runningInstanceCount },
        )
      : runtimeStatusMeta.label;
  const sleepLabel = formatSleepPolicyLabel(def.sleepPolicy, def.idleSleepSec);
  const memLabel = lc?.memoryBytes != null ? formatMemoryBytes(lc.memoryBytes) : null;
  const projectScope = resolveUpstreamProjectScope(detail);
  const scopeRuntimeHint =
    projectScope.mode === 'unassigned'
      ? t('upstreams.runtime.unboundHint')
      : projectScope.mode === 'selected' && projectScope.projects.length >= 2
        ? t('upstreams.runtime.sharedAcrossProjects', { count: projectScope.projects.length })
        : null;

  return (
    <div className="grid min-w-0 grid-cols-1 gap-x-6 gap-y-3 border-y border-border/80 py-3 @[36rem]:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="text-[0.6875rem] font-medium leading-none text-ink-3">
          {t('upstreams.runtime.endpointLabel')}
        </div>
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
                content={
                  effectiveRevealed
                    ? t('upstreams.runtime.hideSecretTip')
                    : t('upstreams.runtime.showSecretTip')
                }
                side="top"
                sideOffset={6}
              >
                <button
                  type="button"
                  aria-label={
                    effectiveRevealed
                      ? t('upstreams.runtime.hideEndpointAria')
                      : t('upstreams.runtime.showEndpointAria')
                  }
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
              <span>{endpointCopied ? t('common.copied') : t('common.copy')}</span>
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
            {t('upstreams.runtime.instancePolicy')}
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
                  <span>
                    {currentLifecycleBusy === 'start'
                      ? t('upstreams.runtime.starting')
                      : t('upstreams.runtime.start')}
                  </span>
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
                    <span>
                      {currentLifecycleBusy === 'sleep'
                        ? t('upstreams.runtime.sleeping')
                        : t('upstreams.runtime.sleep')}
                    </span>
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
                    <span>
                      {currentLifecycleBusy === 'restart'
                        ? t('upstreams.runtime.restarting')
                        : t('upstreams.runtime.restart')}
                    </span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1.5 py-0.5">
          <div className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <span className="text-[0.6875rem] text-ink-3">
              {def.transport === 'stdio'
                ? t('upstreams.runtime.sharePolicy')
                : t('upstreams.runtime.connectionMode')}
            </span>
            <span className="inline-flex h-6 items-center rounded-[6px] border border-border bg-card-subtle/70 px-2 text-[0.71875rem] font-medium text-foreground">
              {isManagedHttp && def.managed
                ? isDockerCompose
                  ? 'Docker Compose'
                  : formatManagedRuntimeLabel(def.managed.runtime)
                : def.transport === 'stdio'
                  ? formatShareScope(def.share)
                  : def.transport === 'sse'
                    ? t('upstreams.runtime.sseConnection')
                    : t('upstreams.runtime.httpConnection')}
            </span>
          </div>
          <div className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <span className="text-[0.6875rem] text-ink-3">{t('upstreams.runtime.timeout')}</span>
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
                  {plural(
                    lc.restartCount,
                    {
                      one: t('upstreams.runtime.restartsOne'),
                      other: t('upstreams.runtime.restartsOther'),
                    },
                    { count: lc.restartCount },
                  )}
                </span>
              )}
            </>
          )}
        </div>
      </div>

      {scopeRuntimeHint && (
        <div
          data-testid="runtime-scope-hint"
          className="col-span-full flex items-center gap-1.5 border-t border-border/60 pt-2 text-[0.6875rem] text-ink-3"
        >
          <Info className="size-3.5 shrink-0 text-ink-3" />
          <span className="min-w-0 leading-snug">{scopeRuntimeHint}</span>
        </div>
      )}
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

/** Render human-readable running instances list with idle sleep countdown */
export function UpstreamInstancesList({
  instances,
  sleepPolicy,
  idleSleepSec,
  dockerMode,
  active,
  stoppingInstanceKeys,
  onStopInstance,
}: UpstreamInstancesListProps) {
  const { t } = useI18n();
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
        {t('upstreams.runtime.emptyInstances')}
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
            metaParts.push(
              inst.containerName
                ? `Compose · ${inst.containerName}`
                : t('upstreams.runtime.composeStack'),
            );
          } else if (isDockerInst && inst.containerName) {
            metaParts.push(t('upstreams.runtime.containerName', { name: inst.containerName }));
          }
          if (inst.pid != null) metaParts.push(`PID ${inst.pid}`);
          if (inst.startedAt) {
            metaParts.push(t('upstreams.runtime.startedAt', { time: formatTime(inst.startedAt) }));
          }
          metaParts.push(t('upstreams.runtime.lastActive', { time: formatTime(inst.lastUsedAt) }));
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
                {isStopping ? t('upstreams.runtime.stopping') : t('upstreams.runtime.stop')}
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
        title={t('upstreams.runtime.confirmStopTitle')}
        description={t('upstreams.runtime.confirmStopDesc')}
        confirmText={t('upstreams.runtime.confirmStopBtn')}
        busyText={t('upstreams.runtime.stopping')}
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
