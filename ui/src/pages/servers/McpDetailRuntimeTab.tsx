import { ArrowsClockwise, Copy, Trash } from '@phosphor-icons/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { UpstreamInstancesList } from '@/components/upstream-runtime-panel';
import { type CallRecord, clearUpstreamLogs, listCalls, stopUpstreamInstance } from '@/lib/api';
import {
  formatDuration,
  formatMemoryBytes,
  formatTime,
  getErrorMessage,
  getUpstreamStatusMeta,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { appToast, copyWithToast } from '@/lib/toast';
import { resolveUpstreamHealth } from '@/lib/upstream-health';
import { cn } from '@/lib/utils';
import { fmtMcpText, useMcpV3Text } from '@/locales/v3/mcp-redesign';
import {
  extractUpstreamLastError,
  fetchServerStderr,
  type ServerStderrResponse,
  type UpstreamDetailV3,
} from './mcp-v3-api';
import { formatMcpTransportLabel, isManagedMcpService } from './mcp-v3-helpers';

export interface McpDetailRuntimeTabProps {
  detail: UpstreamDetailV3;
  active: boolean;
  reconnecting?: boolean;
  onReconnect: () => void;
  onRefreshDetail: () => Promise<void>;
}

/** Detail Tab 2: 3-cell runtime summary, stderr ring-buffer console, instances, and server-scoped calls */
export function McpDetailRuntimeTab({
  detail,
  active,
  reconnecting = false,
  onReconnect,
  onRefreshDetail,
}: McpDetailRuntimeTabProps) {
  const { locale } = useI18n();
  const text = useMcpV3Text(locale);

  const [stderrData, setStderrData] = useState<ServerStderrResponse | null>(null);
  const [stderrLoading, setStderrLoading] = useState(false);
  const [clearingStderr, setClearingStderr] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);

  const [calls, setCalls] = useState<CallRecord[]>([]);
  const [callsLoading, setCallsLoading] = useState(false);
  const [stoppingKeys, setStoppingKeys] = useState<Record<string, boolean>>({});

  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadRuntimeDiagnostics = useCallback(async () => {
    const seq = ++seqRef.current;
    setStderrLoading(true);
    setCallsLoading(true);
    try {
      const [stderrRes, callsRes] = await Promise.all([
        fetchServerStderr(detail.name).catch(() => null),
        listCalls({ upstream: detail.name, page: 1, pageSize: 15 }).catch(() => null),
      ]);
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (stderrRes) setStderrData(stderrRes);
      if (callsRes) setCalls(callsRes.items || []);
    } finally {
      if (mountedRef.current && seq === seqRef.current) {
        setStderrLoading(false);
        setCallsLoading(false);
      }
    }
  }, [detail.name]);

  useEffect(() => {
    if (!active) return;
    void loadRuntimeDiagnostics();
  }, [active, loadRuntimeDiagnostics]);

  const handleClearLogs = async () => {
    if (clearingStderr) return;
    setClearingStderr(true);
    try {
      await clearUpstreamLogs(detail.scope, detail.name);
      if (!mountedRef.current) return;
      setStderrData({
        serverId: detail.name,
        lines: [],
        lastError: null,
        updatedAt: Math.floor(Date.now() / 1000),
      });
      setClearConfirmOpen(false);
      appToast.success(text.detail.stderrClearedToast);
    } catch (err: unknown) {
      appToast.error(text.detail.stderrClearFailed, getErrorMessage(err));
    } finally {
      if (mountedRef.current) setClearingStderr(false);
    }
  };

  const handleStopInstance = async (key: string) => {
    if (stoppingKeys[key]) return;
    setStoppingKeys((prev) => ({ ...prev, [key]: true }));
    try {
      await stopUpstreamInstance({ key });
      await onRefreshDetail();
    } catch (err: unknown) {
      appToast.error(text.detail.stopInstanceFailed, getErrorMessage(err));
    } finally {
      if (mountedRef.current) {
        setStoppingKeys((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    }
  };

  const isManaged = isManagedMcpService({
    transport: detail.definition.transport,
    managed: detail.lifecycle.managed,
    definition: detail.definition,
  });
  const health = resolveUpstreamHealth({
    enabled: detail.definition.enabled,
    status: detail.status,
    health: detail.health,
  });
  const isOffline = health === 'offline';
  const statusMeta = getUpstreamStatusMeta(
    health === 'disabled' ? 'disabled' : detail.status,
    detail.definition.transport,
    isManaged,
    locale,
  );
  const transportLabel = formatMcpTransportLabel(
    {
      transport: detail.definition.transport,
      managed: detail.lifecycle.managed,
      definition: detail.definition,
    },
    text,
  );
  const memBytes = detail.lifecycle.memoryBytes ?? 0;
  const memoryDisplay = isManaged ? formatMemoryBytes(memBytes) : '—';

  const stderrLines = stderrData?.lines ?? [];
  const fallbackErr = stderrData?.lastError || extractUpstreamLastError(detail);
  const stderrText =
    stderrLines.length > 0
      ? stderrLines.join('\n')
      : fallbackErr
        ? fallbackErr
        : text.detail.stderrEmpty;

  return (
    <div data-mcp-detail-runtime="true" className="space-y-4">
      {/* 3-cell hairline runtime summary */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <div className="rounded-[9px] border border-border bg-card px-3.5 py-2.5">
          <div className="text-[11px] text-ink-3">{text.detail.runtimeStatusLabel}</div>
          <div className="mt-1 flex items-center gap-1.5 text-[0.8125rem] font-semibold text-foreground">
            <span
              aria-hidden="true"
              className={cn('size-[6px] rounded-full', statusMeta.dotClass)}
            />
            <span className={cn(isOffline && 'text-[#c2410c] dark:text-orange-400')}>
              {statusMeta.label}
            </span>
          </div>
        </div>

        <div className="rounded-[9px] border border-border bg-card px-3.5 py-2.5">
          <div className="text-[11px] text-ink-3">{text.detail.runtimeMemoryLabel}</div>
          <div className="mt-1 text-[0.8125rem] font-semibold tabular-nums text-foreground">
            {memoryDisplay}
          </div>
        </div>

        <div className="rounded-[9px] border border-border bg-card px-3.5 py-2.5">
          <div className="text-[11px] text-ink-3">{text.detail.runtimeTransportLabel}</div>
          <div className="mt-1 text-[0.8125rem] font-semibold text-foreground">
            {transportLabel}
          </div>
        </div>
      </div>

      {/* Recent stderr console box backed by GET /api/v1/servers/{id}/stderr */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-[0.78125rem] font-semibold text-foreground">
            {text.detail.stderrHeading}
          </h4>
          <div className="flex items-center gap-1.5">
            {isOffline ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={reconnecting}
                data-mcp-runtime-reconnect="true"
                onClick={onReconnect}
                className="h-6.5 rounded-[6px] px-2 text-[11px]"
              >
                {text.actions.reconnectNow}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={stderrLoading}
              data-mcp-stderr-refresh="true"
              onClick={() => void loadRuntimeDiagnostics()}
              className="h-6.5 rounded-[6px] px-2 text-[11px]"
            >
              <ArrowsClockwise className={cn('size-3', stderrLoading && 'animate-spin')} />
              <span>{text.actions.refresh}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={stderrLines.length === 0 && !fallbackErr}
              data-mcp-stderr-copy="true"
              onClick={() => void copyWithToast(stderrText, text.detail.stderrCopiedToast)}
              className="h-6.5 rounded-[6px] px-2 text-[11px]"
            >
              <Copy className="size-3" />
              <span>{text.actions.copy}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={clearingStderr || (stderrLines.length === 0 && !fallbackErr)}
              data-mcp-stderr-clear="true"
              onClick={() => setClearConfirmOpen(true)}
              className="h-6.5 rounded-[6px] px-2 text-[11px]"
            >
              <Trash className="size-3" />
              <span>{text.actions.clear}</span>
            </Button>
          </div>
        </div>

        <pre
          data-mcp-stderr-console="true"
          className="max-h-64 overflow-auto rounded-[9px] border border-border bg-[#18181b] px-3.5 py-3 font-mono text-[11.5px] leading-relaxed text-[#e4e4e7] dark:bg-[#0c0c0e]"
        >
          {stderrText}
        </pre>
      </div>

      {/* Live pooled instances when present */}
      {detail.instances.length > 0 ? (
        <UpstreamInstancesList
          instances={detail.instances}
          sleepPolicy={detail.definition.sleepPolicy}
          idleSleepSec={detail.definition.idleSleepSec}
          dockerMode={detail.definition.managed?.docker?.mode}
          active={active}
          stoppingInstanceKeys={stoppingKeys}
          onStopInstance={(k) => void handleStopInstance(k)}
        />
      ) : null}

      {/* Server-scoped recent calls list */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-[0.78125rem] font-semibold text-foreground">
            {text.detail.recentCallsHeading}
          </h4>
        </div>

        <div
          data-mcp-recent-calls="true"
          className="divide-y divide-border overflow-hidden rounded-[9px] border border-border bg-card"
        >
          {callsLoading && calls.length === 0 ? (
            <div className="px-4 py-6 text-center text-[0.75rem] text-ink-3">
              {text.detail.recentCallsLoading}
            </div>
          ) : calls.length === 0 ? (
            <div className="px-4 py-6 text-center text-[0.75rem] text-ink-3">
              {text.detail.recentCallsEmpty}
            </div>
          ) : (
            calls.map((call) => {
              const isErr = call.status !== 'ok';
              return (
                <div
                  key={call.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-[12px]"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={cn(
                        'size-[6px] shrink-0 rounded-full',
                        isErr ? 'bg-[#ea580c] dark:bg-orange-500' : 'bg-[#19c5b1]',
                      )}
                    />
                    <span className="truncate font-mono font-medium text-foreground">
                      {call.tool}
                    </span>
                    <span className="shrink-0 rounded-[5px] bg-card-subtle px-1.5 py-[1px] text-[11.5px] text-ink-3">
                      {call.agent}
                    </span>
                    {isErr && call.error ? (
                      <span
                        title={call.error}
                        className="min-w-0 flex-1 truncate text-[11px] text-[#c2410c] dark:text-orange-400"
                      >
                        {call.error}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5 text-[11px] tabular-nums text-ink-3">
                    <span>{formatDuration(call.durationMs)}</span>
                    <span>{formatTime(call.ts, locale)}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      <ConfirmDialog
        open={clearConfirmOpen}
        onOpenChange={setClearConfirmOpen}
        title={fmtMcpText(text.detail.stderrClearConfirmTitle, { name: detail.name })}
        description={text.detail.stderrClearConfirmDesc}
        confirmText={text.detail.stderrClearConfirmBtn}
        cancelText={text.actions.cancel}
        busy={clearingStderr}
        onConfirm={handleClearLogs}
      />
    </div>
  );
}
