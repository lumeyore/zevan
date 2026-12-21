import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { REDACTED_MARKER } from '@/components/code-snippet';
import { formatPlaygroundOutput, validateArgsJson } from '@/components/tool-playground-dialog';
import {
  ApiError,
  type CallDetailRecord,
  type CallRecord,
  type CallUpstreamToolResult,
  callUpstreamTool,
  fetchUpstreamDetail,
  getCallDetail,
  type ToolAnnotations,
  type UpstreamSummary,
} from '@/lib/api';
import {
  formatPayloadText,
  isWriteReplayTool,
  resolveCallOriginalToolName,
  resolveCallUpstreamTarget,
  shouldBlockCallListArrowNavigation,
} from '@/lib/call-helpers';
import { formatDuration, getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { appToast, useCopyFeedback } from '@/lib/toast';

const KEYBOARD_NAV_DEBOUNCE_MS = 90;

export interface UseCallAuditInspectorOptions {
  items: readonly CallRecord[];
  upstreamsList: UpstreamSummary[];
  upstreamsLoaded: boolean;
  upstreamsLoadError: string | null;
}

/** Manages call audit detail loading, arrow-key record selection, and in-place tool replay */
export function useCallAuditInspector({
  items,
  upstreamsList,
  upstreamsLoaded,
  upstreamsLoadError,
}: UseCallAuditInspectorOptions) {
  const { locale, t } = useI18n();
  const [selectedSummary, setSelectedSummary] = useState<CallRecord | null>(null);
  const [detail, setDetail] = useState<CallDetailRecord | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [linkedCallNotice, setLinkedCallNotice] = useState<'opening' | 'missing' | 'failed' | null>(
    null,
  );

  const [replayMode, setReplayMode] = useState(false);
  const [replayArgsText, setReplayArgsText] = useState('{}');
  const [replayRunning, setReplayRunning] = useState(false);
  const [replayResult, setReplayResult] = useState<CallUpstreamToolResult | null>(null);
  const [replayToolAnnotations, setReplayToolAnnotations] = useState<ToolAnnotations | null>(null);
  const [confirmWriteReplayOpen, setConfirmWriteReplayOpen] = useState(false);

  const {
    copied: replayCopied,
    copy: copyReplayResult,
    reset: resetReplayCopied,
  } = useCopyFeedback();
  const {
    copied: sessionCopied,
    copy: copySessionId,
    reset: resetSessionCopied,
  } = useCopyFeedback();

  const detailSeqRef = useRef(0);
  const replaySeqRef = useRef(0);
  const replayMetaSeqRef = useRef(0);
  const navDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      detailSeqRef.current += 1;
      replaySeqRef.current += 1;
      replayMetaSeqRef.current += 1;
      clearTimeout(navDebounceTimerRef.current);
    };
  }, []);

  const loadCallDetailById = useCallback(async (callId: number, seq: number, linked = false) => {
    try {
      const full = await getCallDetail(callId);
      if (!mountedRef.current || seq !== detailSeqRef.current) return;
      if (linked) {
        setSelectedSummary(full);
        setLinkedCallNotice(null);
      }
      setDetail(full);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== detailSeqRef.current) return;
      if (linked) {
        setLinkedCallNotice(err instanceof ApiError && err.status === 404 ? 'missing' : 'failed');
      } else {
        setDetailError(getErrorMessage(err, translate('calls.error.loadDetailFailed')));
      }
    } finally {
      if (mountedRef.current && seq === detailSeqRef.current) {
        setDetailLoading(false);
      }
    }
  }, []);

  const resetReplayState = useCallback(() => {
    replaySeqRef.current += 1;
    replayMetaSeqRef.current += 1;
    setReplayMode(false);
    setReplayRunning(false);
    setReplayResult(null);
    setReplayToolAnnotations(null);
    setConfirmWriteReplayOpen(false);
    resetReplayCopied();
  }, [resetReplayCopied]);

  const selectCallRecord = useCallback(
    (record: CallRecord, debounced = false) => {
      clearTimeout(navDebounceTimerRef.current);
      const seq = ++detailSeqRef.current;
      setSelectedSummary(record);
      setLinkedCallNotice(null);
      resetReplayState();
      resetSessionCopied();
      setDetail(null);
      setDetailError(null);
      setDetailLoading(true);

      if (debounced) {
        navDebounceTimerRef.current = setTimeout(() => {
          void loadCallDetailById(record.id, seq);
        }, KEYBOARD_NAV_DEBOUNCE_MS);
      } else {
        void loadCallDetailById(record.id, seq);
      }
    },
    [loadCallDetailById, resetReplayState, resetSessionCopied],
  );

  const openLinkedCall = useCallback(
    (callId: number | null) => {
      clearTimeout(navDebounceTimerRef.current);
      const seq = ++detailSeqRef.current;
      setSelectedSummary(null);
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      resetReplayState();
      resetSessionCopied();
      setLinkedCallNotice(callId === null ? 'missing' : 'opening');
      if (callId !== null) void loadCallDetailById(callId, seq, true);
    },
    [loadCallDetailById, resetReplayState, resetSessionCopied],
  );

  const closeCallInspector = useCallback(() => {
    clearTimeout(navDebounceTimerRef.current);
    detailSeqRef.current += 1;
    setLinkedCallNotice(null);
    setSelectedSummary(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
    resetReplayState();
    resetSessionCopied();
  }, [resetReplayState, resetSessionCopied]);

  const syncSelectedSummary = useCallback((nextItems: readonly CallRecord[]) => {
    setSelectedSummary((cur) => {
      if (!cur) return null;
      const hit = nextItems.find((item) => item.id === cur.id);
      return hit ?? cur;
    });
  }, []);

  // Support Up/Down arrow navigation across records with debounced detail fetches when not typing
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      if (items.length === 0) return;

      const active = document.activeElement as HTMLElement | null;
      if (shouldBlockCallListArrowNavigation(active)) {
        return;
      }

      e.preventDefault();
      const curIdx = selectedSummary ? items.findIndex((x) => x.id === selectedSummary.id) : -1;
      const nextIdx =
        curIdx === -1
          ? 0
          : Math.max(0, Math.min(items.length - 1, curIdx + (e.key === 'ArrowDown' ? 1 : -1)));
      const target = items[nextIdx];
      if (target && target.id !== selectedSummary?.id) {
        selectCallRecord(target, true);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [items, selectedSummary, selectCallRecord]);

  const activeCall = detail ?? selectedSummary;
  const inspectorOpen = selectedSummary !== null;

  const formattedRequest = useMemo(
    () => (detail?.requestJson ? formatPayloadText(detail.requestJson) : null),
    [detail?.requestJson],
  );
  const formattedResponse = useMemo(
    () => (detail?.responseJson ? formatPayloadText(detail.responseJson) : null),
    [detail?.responseJson],
  );

  const upstreamTarget = useMemo(
    () =>
      resolveCallUpstreamTarget(
        activeCall,
        upstreamsList,
        upstreamsLoaded,
        upstreamsLoadError,
        locale,
      ),
    [activeCall, upstreamsList, upstreamsLoaded, upstreamsLoadError, locale],
  );

  const replayValidation = useMemo(
    () => validateArgsJson(replayArgsText, locale),
    [replayArgsText, locale],
  );
  const replayHasRedacted = replayArgsText.includes(REDACTED_MARKER);
  const replayFormattedOutput = useMemo(
    () => (replayResult ? formatPlaygroundOutput(replayResult, locale) : ''),
    [replayResult, locale],
  );

  const handleEnterReplay = () => {
    if (!activeCall || !upstreamTarget.canReplay) return;
    const initialJson =
      formattedRequest?.language === 'json'
        ? formattedRequest.text
        : detail?.requestJson?.trim() || '{}';
    setReplayArgsText(initialJson);
    setReplayResult(null);
    setReplayToolAnnotations(null);
    resetReplayCopied();
    setReplayMode(true);
    const metaSeq = ++replayMetaSeqRef.current;
    const targetToolName = resolveCallOriginalToolName(activeCall.upstream, activeCall.tool);
    void fetchUpstreamDetail(upstreamTarget.scope, activeCall.upstream)
      .then((upDetail) => {
        if (!mountedRef.current || metaSeq !== replayMetaSeqRef.current) return;
        const matchedTool = upDetail.tools?.find((tool) => tool.originalName === targetToolName);
        setReplayToolAnnotations(matchedTool?.annotations ?? null);
      })
      .catch(() => {
        if (!mountedRef.current || metaSeq !== replayMetaSeqRef.current) return;
        setReplayToolAnnotations(null);
      });
  };

  const handleExecuteReplay = async () => {
    if (!activeCall || !upstreamTarget.canReplay || replayRunning || !replayValidation.valid) {
      return;
    }
    const seq = ++replaySeqRef.current;
    setReplayRunning(true);
    resetReplayCopied();
    try {
      const toolName = resolveCallOriginalToolName(activeCall.upstream, activeCall.tool);
      const res = await callUpstreamTool(upstreamTarget.scope, activeCall.upstream, {
        toolName,
        arguments: replayValidation.value,
      });
      if (!mountedRef.current || seq !== replaySeqRef.current) return;
      setReplayResult(res);
      if (res.ok) {
        appToast.success(t('calls.toast.replayDone', { duration: formatDuration(res.durationMs) }));
      }
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== replaySeqRef.current) return;
      setReplayResult({
        ok: false,
        isError: false,
        durationMs: 0,
        content: [],
        error: getErrorMessage(err, t('calls.error.replayFailed')),
      });
    } finally {
      if (mountedRef.current && seq === replaySeqRef.current) {
        setReplayRunning(false);
      }
    }
  };

  const handleRequestReplay = () => {
    if (!activeCall || !upstreamTarget.canReplay || replayRunning || !replayValidation.valid) {
      return;
    }
    const toolName = resolveCallOriginalToolName(activeCall.upstream, activeCall.tool);
    if (isWriteReplayTool(toolName, replayToolAnnotations)) {
      setConfirmWriteReplayOpen(true);
      return;
    }
    void handleExecuteReplay();
  };

  return {
    selectedSummary,
    activeCall,
    inspectorOpen,
    detail,
    detailLoading,
    detailError,
    linkedCallNotice,
    openLinkedCall,
    formattedRequest,
    formattedResponse,
    upstreamTarget,
    sessionCopied,
    replayMode,
    replayArgsText,
    replayValidation,
    replayHasRedacted,
    replayRunning,
    replayResult,
    replayFormattedOutput,
    replayCopied,
    confirmWriteReplayOpen,
    setReplayArgsText,
    setConfirmWriteReplayOpen,
    selectCallRecord,
    closeCallInspector,
    syncSelectedSummary,
    resetReplayState,
    handleEnterReplay,
    handleRequestReplay,
    handleExecuteReplay,
    copySessionId,
    copyReplayResult,
  };
}
