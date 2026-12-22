import {
  ArrowCounterClockwise,
  ArrowLeft,
  ArrowSquareOut,
  ArrowsClockwise,
  Code,
  Play,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import { splitRedactedSegments } from '@/components/code-snippet';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { CopyButton } from '@/components/motion/copy-button';
import { Tooltip } from '@/components/motion/tooltip';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import type { CallDetailRecord, CallRecord, CallUpstreamToolResult } from '@/lib/api';
import {
  type CallUpstreamTargetResolution,
  formatBytesSize,
  formatCallCombinedToolName,
  getCallStatusLabel,
  STATUS_DOT_CLASSES,
  STATUS_TEXT_CLASSES,
} from '@/lib/call-helpers';
import { formatDuration, formatDurationExactMs, formatTime } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

type ArgsValidationResult =
  | { valid: true; value: Record<string, unknown> }
  | { valid: false; error: string };

function CallPayloadCard({
  title,
  bytes,
  truncated,
  payload,
  emptyText,
  copyNotice,
  maxHeightClassName,
  loadingHeightClassName,
  detailLoading,
}: {
  title: string;
  bytes?: number | null;
  truncated?: boolean;
  payload: { text: string; language: string } | null;
  emptyText: string;
  copyNotice: string;
  maxHeightClassName: string;
  loadingHeightClassName: string;
  detailLoading: boolean;
}) {
  const { t } = useI18n();
  const segments = payload ? splitRedactedSegments(payload.text) : null;
  return (
    <div className="min-w-0 overflow-hidden rounded-[9px] border border-border bg-card">
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border/80 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-[0.75rem] font-semibold text-foreground">{title}</span>
          {bytes != null && (
            <span className="font-mono text-[0.6875rem] tabular-nums text-ink-3">
              {formatBytesSize(bytes)}
            </span>
          )}
          {truncated && (
            <span className="rounded-[5px] border border-amber-500/30 bg-amber-500/12 px-1.5 py-[1px] text-[0.65625rem] font-medium leading-none text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/14 dark:text-amber-300">
              {t('calls.inspector.truncated')}
            </span>
          )}
        </div>
        {payload && !detailLoading && (
          <CopyButton
            value={payload.text}
            showLabel
            labels={{ copy: t('common.copy'), copied: t('common.copied') }}
            onCopy={() => appToast.success(copyNotice)}
            className="h-6 rounded-[6px] border-border px-1.5 text-[0.6875rem]"
          />
        )}
      </div>

      {detailLoading ? (
        <div className="p-3">
          <div
            className={cn('animate-pulse rounded-[6px] bg-card-subtle', loadingHeightClassName)}
          />
        </div>
      ) : payload ? (
        <pre
          className={cn(
            'w-full overflow-y-auto px-3 py-2.5 font-mono text-[0.71875rem] leading-relaxed whitespace-pre-wrap break-all text-foreground/90 select-text',
            maxHeightClassName,
          )}
        >
          {segments?.map((seg, idx) =>
            seg.redacted ? (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: static sequential text segments
                key={`redact-${idx}`}
                className="inline-block rounded-[4px] border border-amber-500/35 bg-amber-500/12 px-1 py-[0.5px] font-semibold text-amber-700 dark:border-amber-400/35 dark:bg-amber-400/14 dark:text-amber-300"
              >
                {seg.text}
              </span>
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: static sequential text segments
              <span key={`txt-${idx}`}>{seg.text}</span>
            ),
          )}
        </pre>
      ) : (
        <div className="px-3 py-4 text-center text-[0.71875rem] text-ink-3">{emptyText}</div>
      )}
    </div>
  );
}

export interface CallAuditInspectorProps {
  inDrawer: boolean;
  activeCall: CallRecord;
  detail: CallDetailRecord | null;
  detailLoading: boolean;
  detailError: string | null;
  formattedRequest: { text: string; language: string } | null;
  formattedResponse: { text: string; language: string } | null;
  upstreamTarget: CallUpstreamTargetResolution;
  upstreamsLoaded: boolean;
  upstreamsLoadError: string | null;
  sessionCopied: boolean;
  replayMode: boolean;
  replayArgsText: string;
  replayValidation: ArgsValidationResult;
  replayHasRedacted: boolean;
  replayRunning: boolean;
  replayResult: CallUpstreamToolResult | null;
  replayFormattedOutput: string;
  replayCopied: boolean;
  onClose: () => void;
  onEnterReplay: () => void;
  onResetReplay: () => void;
  onChangeReplayArgs: (next: string) => void;
  onRequestReplay: () => void;
  onReloadAuxMeta: () => void;
  onCopySessionId: (id: string, notice: string) => void;
  onCopyReplayResult: (text: string, notice: string) => void;
  onOpenUpstream?: (scope: string, name: string) => void;
}

/** Render call audit inspector panel with snapshot details and in-place replay controls. */
export function CallAuditInspector({
  inDrawer,
  activeCall,
  detail,
  detailLoading,
  detailError,
  formattedRequest,
  formattedResponse,
  upstreamTarget,
  upstreamsLoaded,
  upstreamsLoadError,
  sessionCopied,
  replayMode,
  replayArgsText,
  replayValidation,
  replayHasRedacted,
  replayRunning,
  replayResult,
  replayFormattedOutput,
  replayCopied,
  onClose,
  onEnterReplay,
  onResetReplay,
  onChangeReplayArgs,
  onRequestReplay,
  onReloadAuxMeta,
  onCopySessionId,
  onCopyReplayResult,
  onOpenUpstream,
}: CallAuditInspectorProps) {
  const { t } = useI18n();
  const combinedTitle = formatCallCombinedToolName(activeCall.upstream, activeCall.tool);
  const statusDotClass = STATUS_DOT_CLASSES[activeCall.status] || 'bg-ink-3';
  const statusTextClass = STATUS_TEXT_CLASSES[activeCall.status] || 'text-ink-2';
  const statusLabel = getCallStatusLabel(activeCall.status);
  const scopeLabel = activeCall.project || t('common.global');
  const closeLabel = inDrawer
    ? t('calls.inspector.closeDrawerAria')
    : t('calls.inspector.collapseAria');

  const replayBtnNode = (
    <Button
      type="button"
      variant={replayMode ? 'default' : 'outline'}
      size="xs"
      disabled={!upstreamTarget.canReplay || detailLoading}
      onClick={onEnterReplay}
      className="h-6.5 rounded-[6px] px-2 text-[0.71875rem]"
    >
      <ArrowCounterClockwise className="size-3" />
      {t('calls.inspector.replayBtn')}
    </Button>
  );

  const viewServiceBtnNode = (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      disabled={!upstreamTarget.canOpenUpstream || !onOpenUpstream}
      onClick={() => {
        if (onOpenUpstream && upstreamTarget.canOpenUpstream) {
          onOpenUpstream(upstreamTarget.scope, activeCall.upstream);
        }
      }}
      className="h-6.5 rounded-[6px] px-2 text-[0.71875rem] text-ink-2 hover:text-foreground"
    >
      <span>{t('calls.inspector.viewServiceBtn')}</span>
      <ArrowSquareOut className="size-3" />
    </Button>
  );

  return (
    <div className={cn('flex min-h-0 flex-col', inDrawer ? 'h-full' : 'gap-3')}>
      <div className={cn('space-y-2 border-b border-border', inDrawer ? 'px-5 py-3.5' : 'pb-3')}>
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-start gap-2 pt-0.5">
            <span
              aria-hidden="true"
              className={cn('mt-[5px] size-2 shrink-0 rounded-full', statusDotClass)}
            />
            <h2 className="min-w-0 flex-1 break-all font-mono text-[0.84375rem] leading-snug font-semibold text-foreground select-text">
              {combinedTitle}
            </h2>
          </div>

          <button
            type="button"
            aria-label={closeLabel}
            title={closeLabel}
            onClick={onClose}
            className="relative inline-flex size-6.5 shrink-0 items-center justify-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-1"
          >
            <X className="size-3.5" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.71875rem] leading-snug text-ink-3">
          <span className={cn('font-medium', statusTextClass)}>{statusLabel}</span>
          <span aria-hidden="true">·</span>
          <span
            title={formatDurationExactMs(activeCall.durationMs)}
            className={cn('font-mono tabular-nums font-medium', statusTextClass)}
          >
            {formatDuration(activeCall.durationMs)}
          </span>
          <span aria-hidden="true">·</span>
          <span className="text-ink-2">{activeCall.agent || t('common.unknownClient')}</span>
          <span aria-hidden="true">·</span>
          <span className={cn('text-ink-2', activeCall.project && 'font-mono')}>{scopeLabel}</span>
          <span aria-hidden="true">·</span>
          <span className="font-mono tabular-nums">{formatTime(activeCall.ts)}</span>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
          <div className="flex items-center gap-1.5">
            {upstreamTarget.disabledReason ? (
              <Tooltip content={upstreamTarget.disabledReason} side="bottom" sideOffset={6}>
                <span className="inline-flex">{replayBtnNode}</span>
              </Tooltip>
            ) : (
              replayBtnNode
            )}

            {!upstreamTarget.canOpenUpstream && upstreamTarget.disabledReason ? (
              <Tooltip content={upstreamTarget.disabledReason} side="bottom" sideOffset={6}>
                <span className="inline-flex">{viewServiceBtnNode}</span>
              </Tooltip>
            ) : (
              viewServiceBtnNode
            )}

            {!upstreamsLoaded && upstreamsLoadError && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={onReloadAuxMeta}
                className="h-6.5 rounded-[6px] px-2 text-[0.71875rem]"
              >
                <ArrowsClockwise className="size-3" />
                {t('calls.inspector.retryLoadIndex')}
              </Button>
            )}
          </div>

          {activeCall.sessionId && (
            <button
              type="button"
              onClick={() =>
                onCopySessionId(activeCall.sessionId, t('calls.toast.copiedSessionId'))
              }
              className={cn(
                'inline-flex h-6 items-center gap-1 rounded-[6px] px-1.5 text-[0.6875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
                sessionCopied
                  ? 'text-emerald-700 dark:text-emerald-300'
                  : 'text-ink-3 hover:bg-surface-hover hover:text-foreground',
              )}
            >
              <CopyStateIcon copied={sessionCopied} className="size-3" />
              <span>{sessionCopied ? t('common.copied') : t('calls.inspector.copySessionId')}</span>
            </button>
          )}
        </div>
      </div>

      <div
        data-drawer-no-drag={inDrawer ? true : undefined}
        className={cn('space-y-3', inDrawer ? 'flex-1 overflow-y-auto px-5 pt-4 pb-6' : 'min-w-0')}
      >
        {replayMode ? (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Badge variant="info" className="rounded-[6px]">
                {t('calls.inspector.replayChannelBadge')}
              </Badge>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={onResetReplay}
                className="h-6 rounded-[6px] px-2 text-[0.6875rem] text-ink-2 hover:text-foreground"
              >
                <ArrowLeft className="size-3" />
                {t('calls.inspector.backToSnapshot')}
              </Button>
            </div>

            {replayHasRedacted && (
              <div className="flex items-start gap-2 rounded-[7px] border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[0.71875rem] text-amber-800 dark:border-amber-400/35 dark:bg-amber-400/14 dark:text-amber-300">
                <WarningCircle weight="fill" className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  {t('calls.inspector.redactedWarnBefore')}
                  <code className="font-mono font-semibold">[REDACTED]</code>
                  {t('calls.inspector.redactedWarnAfter')}
                </span>
              </div>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-[0.71875rem]">
                <span className="font-medium text-ink-2">
                  {t('calls.inspector.replayArgsLabelPrefix')}
                  {upstreamTarget.scope === 'global' ? t('common.global') : upstreamTarget.scope} /{' '}
                  <code className="font-mono">{activeCall.upstream}</code>
                  {t('calls.inspector.replayArgsLabelSuffix')}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={replayRunning || !replayValidation.valid}
                  onClick={() => {
                    if (replayValidation.valid) {
                      onChangeReplayArgs(JSON.stringify(replayValidation.value, null, 2));
                    }
                  }}
                  className="h-6 rounded-[6px] px-1.5 text-[0.65625rem]"
                >
                  <Code className="size-3" />
                  {t('calls.inspector.formatJsonBtn')}
                </Button>
              </div>

              <Textarea
                aria-label={t('calls.inspector.replayArgsAria')}
                value={replayArgsText}
                onChange={(e) => onChangeReplayArgs(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    onRequestReplay();
                  }
                }}
                rows={5}
                spellCheck={false}
                className={cn(
                  'min-h-[6.5rem] max-h-48 resize-y rounded-[8px] bg-card font-mono text-[0.75rem] leading-relaxed',
                  !replayValidation.valid && 'border-destructive/60',
                )}
              />

              {!replayValidation.valid && (
                <div className="inline-flex items-center gap-1 text-[0.6875rem] text-destructive">
                  <WarningCircle weight="fill" className="size-3.5 shrink-0" />
                  <span>{replayValidation.error}</span>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[0.6875rem] tabular-nums text-ink-3">
                {replayRunning
                  ? t('calls.inspector.replayRunningHint')
                  : replayResult
                    ? t(
                        replayResult.ok
                          ? 'calls.inspector.replaySuccessHint'
                          : 'calls.inspector.replayErrorHint',
                        { duration: formatDuration(replayResult.durationMs) },
                      )
                    : t('calls.inspector.replayShortcutHint')}
              </span>
              <Button
                type="button"
                size="sm"
                disabled={replayRunning || !replayValidation.valid}
                onClick={onRequestReplay}
                className="h-7 rounded-[7px] px-3 text-[0.75rem]"
              >
                {replayRunning ? (
                  <ArrowsClockwise className="size-3.5 animate-spin" />
                ) : (
                  <Play weight="fill" className="size-3 translate-x-[0.5px]" />
                )}
                <span>
                  {replayRunning
                    ? t('calls.inspector.sending')
                    : t('calls.inspector.sendReplayBtn')}
                </span>
              </Button>
            </div>

            {replayResult && (
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between gap-2 text-[0.6875rem] text-ink-2">
                  <span className="font-semibold">{t('calls.inspector.replayResponseTitle')}</span>
                  <button
                    type="button"
                    onClick={() =>
                      onCopyReplayResult(replayFormattedOutput, t('calls.toast.copiedReplayResult'))
                    }
                    className={cn(
                      'inline-flex h-5.5 items-center gap-1 rounded-[5px] border px-1.5 text-[0.65625rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
                      replayCopied
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                        : 'border-border bg-card text-ink-2 hover:text-foreground',
                    )}
                  >
                    <CopyStateIcon copied={replayCopied} className="size-3" />
                    <span>{replayCopied ? t('common.copied') : t('calls.inspector.copyJson')}</span>
                  </button>
                </div>
                <pre
                  className={cn(
                    'max-h-60 w-full overflow-auto rounded-[8px] border px-3 py-2.5 font-mono text-[0.71875rem] leading-relaxed whitespace-pre-wrap break-all select-text',
                    replayResult.ok
                      ? 'border-emerald-500/35 bg-card text-emerald-800 dark:border-emerald-400/38 dark:text-emerald-300'
                      : replayResult.isError
                        ? 'border-amber-500/35 bg-amber-500/8 text-amber-900 dark:text-amber-200'
                        : 'border-red-500/35 bg-red-500/8 text-red-700 dark:text-red-300',
                  )}
                >
                  {replayFormattedOutput}
                </pre>
              </div>
            )}
          </div>
        ) : (
          <>
            {detailError && (
              <div className="flex items-start gap-2 rounded-[8px] border border-destructive/30 bg-destructive/6 px-3 py-2 text-[0.71875rem] text-destructive">
                <WarningCircle className="mt-0.5 size-3.5 shrink-0" />
                <span>{detailError}</span>
              </div>
            )}

            {activeCall.error && (
              <div className="rounded-[8px] border border-red-500/25 bg-red-500/8 px-3 py-2 text-[0.71875rem] leading-relaxed text-red-700 dark:text-red-300 break-words">
                <strong className="font-semibold">{t('calls.inspector.errorPrefix')}</strong>
                <span className="font-mono">{activeCall.error}</span>
              </div>
            )}

            <CallPayloadCard
              title={t('calls.inspector.requestTitle')}
              bytes={detail?.requestBytes}
              truncated={detail?.requestTruncated}
              payload={formattedRequest}
              emptyText={t('calls.inspector.requestEmpty')}
              copyNotice={t('calls.toast.copiedRequest')}
              maxHeightClassName="max-h-56"
              loadingHeightClassName="h-16"
              detailLoading={detailLoading}
            />

            <CallPayloadCard
              title={t('calls.inspector.responseTitle')}
              bytes={detail?.responseBytes}
              truncated={detail?.responseTruncated}
              payload={formattedResponse}
              emptyText={
                activeCall.error
                  ? t('calls.inspector.responseEmptyOnError')
                  : t('calls.inspector.responseEmpty')
              }
              copyNotice={t('calls.toast.copiedResponse')}
              maxHeightClassName="max-h-64"
              loadingHeightClassName="h-20"
              detailLoading={detailLoading}
            />
          </>
        )}
      </div>
    </div>
  );
}
