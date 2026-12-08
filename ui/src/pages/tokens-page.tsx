import {
  CaretDown,
  ClockCounterClockwise,
  Code,
  DotsThree,
  Eye,
  EyeSlash,
  PlugsConnected,
  Plus,
  X,
} from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ClientAvatar,
  ClientIcon,
  type ClientIconId,
  findPresetClient,
  PRESET_CLIENT_OPTIONS,
} from '@/components/client-icon';
import { ClientSnapshotsDialog } from '@/components/client-snapshots-dialog';
import { CodeSnippet } from '@/components/code-snippet';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Tooltip } from '@/components/motion/tooltip';
import { RouteColorPicker, RouteColorPreviewTag } from '@/components/route-color-picker';
import {
  InlineCopyIconButton,
  LazyRoutingRuleSection,
  maskToken,
  resolveTokenActivitySummary,
} from '@/components/token-page-sections';
import {
  InlineColorBadgePicker,
  TokenRowMoreMenu,
  useFloatingPopover,
} from '@/components/token-row-controls';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import { FieldError, Input, Label } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  getPopoverMotionProps,
  resolvePopoverTransformOrigin,
} from '@/components/ui/overlays';
import {
  applyClientSetup,
  type ClientPathState,
  type ClientSetupStatus,
  type ClientSnapshotListItem,
  createEntryToken,
  deleteEntryToken,
  type EntryTokenItem,
  fetchClientSnapshots,
  fetchClientsStatus,
  fetchTokens,
  type OverviewResponse,
  type PreviewClientResult,
  previewClientSetup,
  rotateToken,
  type TokensResponse,
  type UpstreamSummary,
  updateEntryToken,
} from '@/lib/api';
import { buildClientMcpSnippet } from '@/lib/client-snippets';
import {
  formatVisibilityClientLabel,
  getErrorMessage,
  resolveTokenVisibilityId,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { readPageCache, writePageCache } from '@/lib/page-cache';
import {
  DEFAULT_ROUTE_COLOR_HEX,
  nextAvailableRouteColor,
  resolveTokenColorHex,
} from '@/lib/palette';
import { REDACTED_MASK } from '@/lib/redact';
import { createSerialWriteQueue } from '@/lib/serial-queue';
import { useTheme } from '@/lib/theme';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export const CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS = 600;

// Soft green theme classes for write-succeeded button
export const CLIENT_APPLY_SUCCESS_BUTTON_CLASS =
  'border border-emerald-200 bg-emerald-50 text-emerald-700 hover:opacity-100 disabled:opacity-100 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300';

// Styling for overflow client picker popover
export const OVERFLOW_CLIENT_PANEL_CLASS =
  'z-50 w-[372px] max-w-[calc(100vw-2rem)] rounded-[10px] border border-border-strong bg-popover p-1 text-popover-foreground shadow-[0_12px_32px_-8px_rgba(15,23,42,0.18)] dark:shadow-[0_16px_38px_-8px_rgba(0,0,0,0.62)]';

export type ClientApplyPhase = 'idle' | 'writing' | 'done' | 'unchanged';

export interface ClientApplyFlowState {
  applyState: ButtonState;
  applyPhase: ClientApplyPhase;
  lastResultUnchanged: boolean;
}

export interface ClientApplyResultLike {
  unchanged?: boolean;
}

export const INITIAL_CLIENT_APPLY_FLOW_STATE: ClientApplyFlowState = {
  applyState: 'idle',
  applyPhase: 'idle',
  lastResultUnchanged: false,
};

export const UNCHANGED_CLIENT_APPLY_FLOW_STATE: ClientApplyFlowState = {
  applyState: 'idle',
  applyPhase: 'unchanged',
  lastResultUnchanged: true,
};

/** Derive initial one-click setup dialog state from preflight result */
export function createInitialClientApplyFlowState(upToDate: boolean): ClientApplyFlowState {
  return upToDate
    ? { ...UNCHANGED_CLIENT_APPLY_FLOW_STATE }
    : { ...INITIAL_CLIENT_APPLY_FLOW_STATE };
}

/** Check whether two deduplicated service name sets match */
function hasSameStringSet(a: string[], b: string[]): boolean {
  const setA = new Set(a.map((item) => item.trim()).filter(Boolean));
  const setB = new Set(b.map((item) => item.trim()).filter(Boolean));
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}

/** Build default select-all archive map from archivable services */
function buildCheckedArchiveMap(keys: string[]): Record<string, boolean> {
  const next: Record<string, boolean> = {};
  for (const key of keys) {
    next[key] = true;
  }
  return next;
}

/** Run read-only preflight for a path and re-align if legacy service set changes */
async function previewPathWithAlignedArchives(options: {
  clientId: string;
  tokenId: string;
  targetPath: string;
  cachedArchives: string[];
  previewFn: typeof previewClientSetup;
}): Promise<PreviewClientResult> {
  const { clientId, tokenId, targetPath, cachedArchives, previewFn } = options;
  const first = await previewFn(clientId, {
    tokenId,
    targetPath: targetPath || undefined,
    archiveUpstreams: cachedArchives,
  });
  if (hasSameStringSet(cachedArchives, first.reusableOldMcps)) {
    return first;
  }
  return previewFn(clientId, {
    tokenId,
    targetPath: first.targetPath || targetPath || undefined,
    archiveUpstreams: first.reusableOldMcps,
  });
}

export interface PreparedClientApplyOpenState {
  // Initial target config file path
  initialPath: string;
  // Initial default checked archive map
  initialCheckedArchive: Record<string, boolean>;
  // Live read-only preflight result
  initialPreview: PreviewClientResult | null;
  // Deterministic first-frame dialog state
  initialFlowState: ClientApplyFlowState;
}

/** Run read-only preflight and build deterministic frame-1 state before opening setup dialog */
export async function prepareClientApplyDialogState(options: {
  clientId: string;
  token: Pick<EntryTokenItem, 'id' | 'name'>;
  status: ClientSetupStatus;
  previewFn?: typeof previewClientSetup;
  onError?: (error: unknown) => void;
}): Promise<PreparedClientApplyOpenState> {
  const { clientId, token, status, previewFn = previewClientSetup, onError } = options;
  const fallbackPath = status.defaultPath || status.candidatePaths[0] || '';
  const fallbackState =
    status.pathStates.find((item) => item.path === fallbackPath) ?? status.pathStates[0] ?? null;
  const cachedArchives = fallbackState?.reusableOldMcps ?? [];
  const tokenId = token.id || token.name;

  try {
    const preview = await previewPathWithAlignedArchives({
      clientId,
      tokenId,
      targetPath: fallbackPath,
      cachedArchives,
      previewFn,
    });
    const resolvedPath = preview.targetPath || fallbackPath;
    return {
      initialPath: resolvedPath,
      initialCheckedArchive: buildCheckedArchiveMap(preview.reusableOldMcps),
      initialPreview: preview,
      initialFlowState: createInitialClientApplyFlowState(preview.upToDate),
    };
  } catch (err: unknown) {
    onError?.(err);
    return {
      initialPath: fallbackPath,
      initialCheckedArchive: buildCheckedArchiveMap(cachedArchives),
      initialPreview: null,
      initialFlowState: { ...INITIAL_CLIENT_APPLY_FLOW_STATE },
    };
  }
}

export interface ClientApplyRecheckController {
  recheck: <T>(
    run: () => Promise<T>,
    onResult: (result: T) => void,
    onError?: (error: unknown) => void,
  ) => Promise<boolean>;
  cancel: () => void;
  dispose: () => void;
}

/** Create sequence-guarded dynamic recheck controller */
export function createClientApplyRecheckController(): ClientApplyRecheckController {
  let seq = 0;
  let disposed = false;

  const cancel = () => {
    seq += 1;
  };

  const dispose = () => {
    disposed = true;
    seq += 1;
  };

  const recheck = async <T,>(
    run: () => Promise<T>,
    onResult: (result: T) => void,
    onError?: (error: unknown) => void,
  ): Promise<boolean> => {
    if (disposed) return false;
    const currentSeq = ++seq;
    try {
      const result = await run();
      if (disposed || currentSeq !== seq) return false;
      onResult(result);
      return true;
    } catch (err: unknown) {
      if (disposed || currentSeq !== seq) return false;
      onError?.(err);
      return false;
    }
  };

  return { recheck, cancel, dispose };
}

/** Determine whether one-click setup result requires no disk writes */
export function isClientApplyResultUnchanged(result: ClientApplyResultLike): boolean {
  return result.unchanged === true;
}

/** Determine whether the one-click setup primary button should be disabled */
export function isClientApplySubmitDisabled(
  state: ButtonState,
  phase: ClientApplyPhase = 'idle',
): boolean {
  return state === 'loading' || state === 'success' || phase === 'unchanged';
}

export interface ClientApplySubmitCallbacks<TResult extends ClientApplyResultLike> {
  execute: () => Promise<TResult>;
  onSuccess: (result: TResult) => void;
  onError: (error: unknown) => void;
  onAutoClose: () => void;
}

export interface ClientApplyFlowController {
  getState: () => ClientApplyFlowState;
  submit: <TResult extends ClientApplyResultLike>(
    callbacks: ClientApplySubmitCallbacks<TResult>,
  ) => Promise<void>;
  syncUpToDate: (upToDate: boolean) => void;
  cancel: () => void;
  dispose: () => void;
}

/** Create one-click setup submission state and delayed close controller */
export function createClientApplyFlowController(
  onStateChange: (next: ClientApplyFlowState) => void,
  closeDelayMs: number = CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS,
  initialState: ClientApplyFlowState = INITIAL_CLIENT_APPLY_FLOW_STATE,
): ClientApplyFlowController {
  let state: ClientApplyFlowState = { ...initialState };
  let seq = 0;
  let disposed = false;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  const clearCloseTimer = () => {
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  };

  const setState = (next: ClientApplyFlowState) => {
    state = next;
    if (!disposed) {
      onStateChange(next);
    }
  };

  const syncUpToDate = (upToDate: boolean) => {
    if (disposed || state.applyPhase === 'writing' || state.applyPhase === 'done') return;
    const next = createInitialClientApplyFlowState(upToDate);
    if (
      state.applyState === next.applyState &&
      state.applyPhase === next.applyPhase &&
      state.lastResultUnchanged === next.lastResultUnchanged
    ) {
      return;
    }
    setState(next);
  };

  const cancel = () => {
    seq += 1;
    clearCloseTimer();
    setState({ ...INITIAL_CLIENT_APPLY_FLOW_STATE });
  };

  const dispose = () => {
    disposed = true;
    seq += 1;
    clearCloseTimer();
  };

  const submit = async <TResult extends ClientApplyResultLike>({
    execute,
    onSuccess,
    onError,
    onAutoClose,
  }: ClientApplySubmitCallbacks<TResult>) => {
    if (disposed || isClientApplySubmitDisabled(state.applyState, state.applyPhase)) return;
    const currentSeq = ++seq;
    clearCloseTimer();
    setState({
      applyState: 'loading',
      applyPhase: 'writing',
      lastResultUnchanged: false,
    });
    try {
      const result = await execute();
      if (disposed || currentSeq !== seq) return;
      if (isClientApplyResultUnchanged(result)) {
        setState({ ...UNCHANGED_CLIENT_APPLY_FLOW_STATE });
        onSuccess(result);
        return;
      }
      setState({
        applyState: 'success',
        applyPhase: 'done',
        lastResultUnchanged: false,
      });
      onSuccess(result);
      // Verify session sequence still belongs to the active write cycle
      if (disposed || currentSeq !== seq) return;
      closeTimer = setTimeout(() => {
        closeTimer = undefined;
        if (disposed || currentSeq !== seq) return;
        setState({ ...INITIAL_CLIENT_APPLY_FLOW_STATE });
        onAutoClose();
      }, closeDelayMs);
    } catch (err: unknown) {
      if (disposed || currentSeq !== seq) return;
      setState({ ...INITIAL_CLIENT_APPLY_FLOW_STATE });
      onError(err);
    }
  };

  return {
    getState: () => state,
    submit,
    syncUpToDate,
    cancel,
    dispose,
  };
}

/** One-click client configuration setup dialog */
function ClientApplyDialog({
  open,
  onOpenChange,
  token,
  clientId,
  status,
  initialPath,
  initialCheckedArchive,
  initialPreview,
  mcpUrl,
  isDark,
  onApplied,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  token: EntryTokenItem;
  clientId: string;
  status: ClientSetupStatus;
  initialPath: string;
  initialCheckedArchive: Record<string, boolean>;
  initialPreview: PreviewClientResult | null;
  mcpUrl: string;
  isDark: boolean;
  onApplied: () => void;
}) {
  const { t, plural } = useI18n();
  const initialFlowState = createInitialClientApplyFlowState(initialPreview?.upToDate === true);
  const [selectedPath, setSelectedPath] = useState(initialPath);
  const [checkedArchive, setCheckedArchive] =
    useState<Record<string, boolean>>(initialCheckedArchive);
  const [livePathState, setLivePathState] = useState<ClientPathState | null>(() =>
    initialPreview
      ? {
          path: initialPreview.targetPath || initialPath,
          fileExists: initialPreview.fileExists,
          zevanConfigured: initialPreview.zevanConfigured,
          reusableOldMcps: initialPreview.reusableOldMcps,
        }
      : null,
  );
  const [diffOpen, setDiffOpen] = useState(false);
  const [flowState, setFlowState] = useState<ClientApplyFlowState>(initialFlowState);

  const initialFlowStateRef = useRef(initialFlowState);
  const controllerRef = useRef<ClientApplyFlowController | null>(null);
  const recheckControllerRef = useRef<ClientApplyRecheckController | null>(null);

  const { applyState, applyPhase, lastResultUnchanged } = flowState;
  const controlsLocked = applyPhase === 'writing' || applyPhase === 'done';

  useEffect(() => {
    const controller = createClientApplyFlowController(
      setFlowState,
      CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS,
      initialFlowStateRef.current,
    );
    const recheckController = createClientApplyRecheckController();
    controllerRef.current = controller;
    recheckControllerRef.current = recheckController;
    return () => {
      recheckController.dispose();
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
      if (recheckControllerRef.current === recheckController) {
        recheckControllerRef.current = null;
      }
    };
  }, []);

  const activePathState = useMemo(() => {
    if (livePathState && (!selectedPath || livePathState.path === selectedPath)) {
      return livePathState;
    }
    if (selectedPath) {
      const hit = status.pathStates.find((st) => st.path === selectedPath);
      if (hit) return hit;
    }
    return (
      status.pathStates.find((st) => st.path === status.defaultPath) ?? status.pathStates[0] ?? null
    );
  }, [livePathState, status, selectedPath]);

  const handleSelectPath = (nextPath: string) => {
    if (controlsLocked) return;
    setSelectedPath(nextPath);
    const cachedState = status.pathStates.find((item) => item.path === nextPath) ?? null;
    const cachedArchives = cachedState?.reusableOldMcps ?? [];
    setCheckedArchive(buildCheckedArchiveMap(cachedArchives));
    const recheckController = recheckControllerRef.current;
    if (!recheckController) return;
    void recheckController.recheck(
      () =>
        previewPathWithAlignedArchives({
          clientId,
          tokenId: token.id || token.name,
          targetPath: nextPath,
          cachedArchives,
          previewFn: previewClientSetup,
        }),
      (preview) => {
        setLivePathState({
          path: preview.targetPath || nextPath,
          fileExists: preview.fileExists,
          zevanConfigured: preview.zevanConfigured,
          reusableOldMcps: preview.reusableOldMcps,
        });
        setCheckedArchive(buildCheckedArchiveMap(preview.reusableOldMcps));
        controllerRef.current?.syncUpToDate(preview.upToDate);
      },
      (err) => {
        controllerRef.current?.syncUpToDate(false);
        appToast.error(t('tokens.apply.previewFailed'), getErrorMessage(err));
      },
    );
  };

  const handleDialogOpenChange = (next: boolean) => {
    if (!next) {
      recheckControllerRef.current?.cancel();
      controllerRef.current?.cancel();
    }
    onOpenChange(next);
  };

  const snippet = buildClientMcpSnippet(mcpUrl, token.token, clientId, token.name);
  const reusableList = activePathState?.reusableOldMcps || [];
  const selectedArchives = reusableList.filter((name) => checkedArchive[name]);
  const effectivePath = selectedPath || status.defaultPath || status.candidatePaths[0] || '';
  const diffLines = [
    ...selectedArchives.map((oldKey) => ({
      id: `del-${oldKey}`,
      kind: 'del' as const,
      text: t('tokens.apply.archivedRemoved', { name: oldKey }),
    })),
    ...buildClientMcpSnippet(mcpUrl, REDACTED_MASK, clientId, token.name)
      .code.replace(/\r\n/g, '\n')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line, lineNo) => ({
        id: `add-${lineNo + 1}`,
        kind: 'add' as const,
        text: line,
      })),
  ];

  const handleToggleArchive = (oldKey: string, nextVal: boolean) => {
    if (controlsLocked) return;
    const nextChecked = { ...checkedArchive, [oldKey]: nextVal };
    setCheckedArchive(nextChecked);
    const nextArchives = reusableList.filter((name) => nextChecked[name]);
    const recheckController = recheckControllerRef.current;
    if (!recheckController) return;
    void recheckController.recheck(
      () =>
        previewClientSetup(clientId, {
          tokenId: token.id || token.name,
          targetPath: effectivePath || undefined,
          archiveUpstreams: nextArchives,
        }),
      (preview) => {
        setLivePathState({
          path: preview.targetPath || effectivePath,
          fileExists: preview.fileExists,
          zevanConfigured: preview.zevanConfigured,
          reusableOldMcps: preview.reusableOldMcps,
        });
        controllerRef.current?.syncUpToDate(preview.upToDate);
      },
      (err) => {
        controllerRef.current?.syncUpToDate(false);
        appToast.error(t('tokens.apply.previewFailed'), getErrorMessage(err));
      },
    );
  };

  const handleConfirmApply = async () => {
    const controller = controllerRef.current;
    if (!controller) return;
    recheckControllerRef.current?.cancel();
    await controller.submit({
      execute: () =>
        applyClientSetup(clientId, {
          tokenId: token.id || token.name,
          targetPath: effectivePath || undefined,
          archiveUpstreams: selectedArchives,
        }),
      onSuccess: (res) => {
        const clientLabel = formatVisibilityClientLabel(clientId);
        if (isClientApplyResultUnchanged(res)) {
          appToast.info(
            t('tokens.apply.upToDateTitle', { client: clientLabel }),
            t('tokens.apply.upToDateDesc'),
          );
        } else {
          appToast.success(
            t('tokens.apply.writtenTitle', { client: clientLabel }),
            res.archivedUpstreams.length > 0
              ? plural(res.archivedUpstreams.length, {
                  one: t('tokens.apply.writtenArchivedOne'),
                  other: t('tokens.apply.writtenArchivedOther'),
                })
              : t('tokens.apply.writtenBackupDesc'),
          );
        }
        onApplied();
      },
      onError: (err) => {
        appToast.error(t('tokens.apply.applyFailed'), getErrorMessage(err));
      },
      onAutoClose: () => {
        onOpenChange(false);
      },
    });
  };

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent className="w-[min(92vw,38rem)] md:w-[min(calc(100vw-var(--zv-sidebar-width)-2rem),38rem)] max-w-[38rem] max-h-[88dvh] overflow-y-auto px-6 py-5">
        <DialogHeader>
          <div className="flex items-center justify-between gap-2 pr-6">
            <DialogTitle className="flex items-center gap-2">
              <ClientAvatar
                name={token.name}
                clientKind={token.clientKind || clientId}
                colorHex={resolveTokenColorHex(token.color, token.name)}
                isDark={isDark}
                size="xs"
              />
              <span>{t('tokens.apply.title', { name: token.name })}</span>
            </DialogTitle>
            {applyPhase !== 'idle' && (
              <span
                className={cn(
                  'inline-flex shrink-0 items-center rounded-[6px] border px-2 py-[2px] text-[0.6875rem] font-medium transition-colors',
                  applyPhase === 'done'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300'
                    : 'border-border bg-secondary text-ink-2',
                )}
              >
                {applyPhase === 'writing'
                  ? t('tokens.apply.phaseWriting')
                  : applyPhase === 'unchanged'
                    ? t('tokens.apply.phaseUnchanged')
                    : t('tokens.apply.phaseDone')}
              </span>
            )}
          </div>
          <DialogDescription>
            {t('tokens.apply.descBefore')}
            <code className="rounded-[5px] bg-secondary px-1 py-0.5 font-mono text-[0.6875rem] text-foreground">
              /gateway
            </code>
            {t('tokens.apply.descAfter')}
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-3.5 py-0.5">
          <div className="space-y-1.5 rounded-[9px] border border-border bg-card-subtle p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[0.75rem] font-medium text-ink-2">
                {t('tokens.apply.targetFileLabel')}
              </span>
              <div className="flex items-center gap-1.5">
                {activePathState?.zevanConfigured && (
                  <Badge variant="success" dot>
                    {t('tokens.apply.connectedBadge')}
                  </Badge>
                )}
                <Badge variant="secondary">
                  {activePathState?.fileExists
                    ? t('tokens.apply.fileExists')
                    : t('tokens.apply.fileWillCreate')}
                </Badge>
              </div>
            </div>

            {status.candidatePaths.length > 1 ? (
              <Select
                value={effectivePath}
                onValueChange={handleSelectPath}
                disabled={controlsLocked}
              >
                <SelectTrigger className="h-8 rounded-[8px] bg-card px-2.5 font-mono text-[0.71875rem]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {status.candidatePaths.map((p) => (
                    <SelectItem key={p} value={p}>
                      {p}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <div
                title={effectivePath}
                className="truncate rounded-[7px] border border-border bg-card px-2.5 py-1.5 font-mono text-[0.71875rem] text-foreground"
              >
                {effectivePath}
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label>{t('tokens.apply.entryLabel')}</Label>
              <button
                type="button"
                aria-expanded={diffOpen}
                onClick={() => setDiffOpen((prev) => !prev)}
                className="inline-flex items-center gap-1 text-[0.71875rem] font-medium text-ink-2 transition-colors hover:text-foreground cursor-pointer select-none"
              >
                <span>{t('tokens.apply.viewDiff')}</span>
                <CaretDown
                  weight="bold"
                  className={cn(
                    'size-3 transition-transform duration-150',
                    diffOpen && 'rotate-180',
                  )}
                />
              </button>
            </div>
            <CodeSnippet
              title={snippet.title}
              language={snippet.language}
              code={snippet.code}
              copyNotice={t('tokens.apply.copiedSnippet', { title: snippet.title })}
              maxHeightClassName="max-h-52"
            />
            {diffOpen && (
              <div className="max-h-48 overflow-auto rounded-[8px] border border-border bg-card-subtle font-mono text-[0.71875rem] leading-relaxed">
                {diffLines.map((line) => (
                  <div
                    key={line.id}
                    className={cn(
                      'flex items-start gap-2 px-2.5 py-0.5',
                      line.kind === 'add'
                        ? 'bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                        : 'bg-destructive/10 text-destructive',
                    )}
                  >
                    <span className="w-3 shrink-0 select-none text-center opacity-75">
                      {line.kind === 'add' ? '+' : '-'}
                    </span>
                    <span className="min-w-0 break-all">{line.text}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {reusableList.length > 0 && (
            <div className="space-y-2 rounded-[9px] border border-border bg-card-subtle p-3">
              <span className="block text-[0.75rem] font-semibold text-foreground">
                {t('tokens.apply.archiveOldTitle')}
              </span>
              <div className="flex flex-wrap gap-2">
                {reusableList.map((oldKey) => {
                  const isChecked = Boolean(checkedArchive[oldKey]);
                  const checkboxId = `archive-old-mcp-${oldKey}`;
                  return (
                    <label
                      key={oldKey}
                      htmlFor={checkboxId}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-[6px] border px-2 py-1 text-[0.71875rem] font-mono transition-colors cursor-pointer select-none',
                        isChecked
                          ? 'border-border-strong bg-card text-foreground'
                          : 'border-border bg-card/50 text-ink-3',
                      )}
                    >
                      <Checkbox
                        id={checkboxId}
                        checked={isChecked}
                        disabled={controlsLocked}
                        onCheckedChange={(val) => handleToggleArchive(oldKey, val === true)}
                        className="rounded-[5px]"
                      />
                      <span>{oldKey}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {applyPhase === 'done' || applyPhase === 'unchanged' ? (
            <p className="text-[0.71875rem] font-medium leading-relaxed text-emerald-700 dark:text-emerald-300">
              {applyPhase === 'unchanged' || lastResultUnchanged
                ? t('tokens.apply.doneUnchangedNote')
                : t('tokens.apply.doneBackupNote')}
            </p>
          ) : (
            <p className="text-[0.71875rem] leading-relaxed text-ink-3">
              {t('tokens.apply.preBackupBefore')}
              <code className="rounded-[5px] bg-secondary px-1 py-0.5 font-mono text-[0.6875rem] text-ink-2">
                ~/.zevan/backups/client-configs/
              </code>
              {t('tokens.apply.preBackupAfter')}
            </p>
          )}
        </div>

        <DialogFooter className="pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => handleDialogOpenChange(false)}
          >
            {applyPhase === 'unchanged' ? t('common.close') : t('common.cancel')}
          </Button>
          <StatefulButton
            size="sm"
            state={applyState}
            disabled={isClientApplySubmitDisabled(applyState, applyPhase)}
            loadingText={t('tokens.apply.writing')}
            successText={t('tokens.apply.written')}
            icon={applyPhase === 'unchanged' ? undefined : <PlugsConnected className="size-3.5" />}
            onClick={() => void handleConfirmApply()}
            className={cn(
              'rounded-[8px] px-4',
              applyState === 'success' && CLIENT_APPLY_SUCCESS_BUTTON_CLASS,
              applyPhase === 'unchanged' &&
                'border border-border bg-secondary text-ink-2 hover:opacity-100 disabled:opacity-100',
            )}
          >
            {applyPhase === 'unchanged'
              ? t('tokens.apply.phaseUnchanged')
              : t('tokens.apply.confirmWrite')}
          </StatefulButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function TokensPage({
  refreshTrigger,
  overview,
  upstreams,
  onSaved,
}: {
  refreshTrigger: number;
  overview?: OverviewResponse | null;
  upstreams?: UpstreamSummary[];
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';

  const [data, setData] = useState<TokensResponse | null>(
    () => readPageCache<TokensResponse>('tokens:data') ?? null,
  );
  const [clientStatuses, setClientStatuses] = useState<ClientSetupStatus[]>(
    () => readPageCache<ClientSetupStatus[]>('tokens:clients') ?? [],
  );
  const [snapshots, setSnapshots] = useState<ClientSnapshotListItem[]>(
    () => readPageCache<ClientSnapshotListItem[]>('tokens:snapshots') ?? [],
  );

  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [createNameError, setCreateNameError] = useState<string | null>(null);
  const [selectedPreset, setSelectedPreset] = useState<ClientIconId | null>(null);
  const [newColor, setNewColor] = useState<string>(DEFAULT_ROUTE_COLOR_HEX);
  const [createState, setCreateState] = useState<ButtonState>('idle');

  // Preset client overflow popover state
  const [moreOpen, setMoreOpen] = useState(false);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const morePanelRef = useRef<HTMLDivElement | null>(null);
  const moreHoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [moreCoords, setMoreCoords] = useFloatingPopover({
    open: moreOpen,
    onClose: () => setMoreOpen(false),
    triggerRef: moreBtnRef,
    panelRef: morePanelRef,
    placement: 'bottom-end',
    offsetPx: 6,
  });

  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [snippetToken, setSnippetToken] = useState<EntryTokenItem | null>(null);
  const [applyTarget, setApplyTarget] = useState<{
    openNonce: number;
    token: EntryTokenItem;
    clientId: string;
    fallbackStatus: ClientSetupStatus;
    initialPath: string;
    initialCheckedArchive: Record<string, boolean>;
    initialPreview: PreviewClientResult | null;
  } | null>(null);
  const [openingApplyKey, setOpeningApplyKey] = useState<string | null>(null);
  const openApplySeqRef = useRef(0);
  const [snapshotsOpen, setSnapshotsOpen] = useState(false);
  const [snapshotsFilterClient, setSnapshotsFilterClient] = useState<string | null>(null);

  const [openColorPicker, setOpenColorPicker] = useState<string | null>(null);
  const [openMoreMenu, setOpenMoreMenu] = useState<string | null>(null);
  const [savingColorFor, setSavingColorFor] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<
    { kind: 'rotate-entry'; name: string } | { kind: 'delete-entry'; name: string } | null
  >(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const latestDataRef = useRef<TokensResponse | null>(data);
  const creatingTokenRef = useRef(false);
  const createTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const colorWriteSeqRef = useRef(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  const enqueueTokenWrite = useMemo(() => createSerialWriteQueue(() => latestDataRef.current), []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      creatingTokenRef.current = false;
      clearTimeout(createTimerRef.current);
      createTimerRef.current = undefined;
      clearTimeout(moreHoverTimerRef.current);
    };
  }, []);

  const loadAll = useCallback(async (awaitAux = false) => {
    const seq = ++loadSeqRef.current;
    const isStale = () => !mountedRef.current || seq !== loadSeqRef.current;
    const syncAux = <T,>(
      req: Promise<{ items?: T[] }>,
      cacheKey: string,
      setter: (items: T[]) => void,
    ) =>
      req.then(
        (res) => {
          if (isStale()) return;
          const items = res.items || [];
          writePageCache(cacheKey, items);
          setter(items);
        },
        () => {},
      );
    const auxTasks = [
      syncAux(fetchClientsStatus(), 'tokens:clients', setClientStatuses),
      syncAux(fetchClientSnapshots(), 'tokens:snapshots', setSnapshots),
    ];

    try {
      const tokRes = await fetchTokens();
      if (isStale()) return;
      latestDataRef.current = tokRes;
      writePageCache('tokens:data', tokRes);
      setLoadError(null);
      setData(tokRes);
    } catch (err: unknown) {
      if (isStale()) return;
      const msg = getErrorMessage(err);
      setLoadError(msg);
      appToast.error(translate('tokens.page.loadFailed'), msg);
    }
    if (awaitAux) await Promise.all(auxTasks);
  }, []);

  useEffect(() => {
    void refreshTrigger;
    void loadAll();
  }, [refreshTrigger, loadAll]);

  // Refresh live disk match status when opening snapshots dialog
  useEffect(() => {
    if (snapshotsOpen) {
      void loadAll();
    }
  }, [snapshotsOpen, loadAll]);

  const clientStatusMap = useMemo(() => {
    const map = new Map<string, ClientSetupStatus>();
    for (const item of clientStatuses) {
      map.set(item.client.toLowerCase(), item);
    }
    return map;
  }, [clientStatuses]);

  // Partition preset clients into primary row and overflow list
  const hasOverflowPresets = PRESET_CLIENT_OPTIONS.length > 10;
  const primaryPresets = useMemo(
    () => (hasOverflowPresets ? PRESET_CLIENT_OPTIONS.slice(0, 10) : PRESET_CLIENT_OPTIONS),
    [hasOverflowPresets],
  );
  const overflowPresets = useMemo(
    () => (hasOverflowPresets ? PRESET_CLIENT_OPTIONS.slice(10) : []),
    [hasOverflowPresets],
  );
  const isSelectedInOverflow = useMemo(
    () => Boolean(selectedPreset && overflowPresets.some((p) => p.id === selectedPreset)),
    [selectedPreset, overflowPresets],
  );

  if (!data) {
    if (loadError) {
      return (
        <div className="mx-auto w-full max-w-[820px] rounded-[10px] border border-border bg-card p-6 text-center space-y-3">
          <p className="text-[0.8125rem] font-medium text-foreground">
            {t('tokens.page.loadFailed')}
          </p>
          <p className="text-[0.75rem] text-ink-3">{loadError}</p>
          <Button size="sm" variant="outline" onClick={() => void loadAll()}>
            {t('common.retry')}
          </Button>
        </div>
      );
    }
    return (
      <div className="mx-auto w-full max-w-[820px] space-y-4">
        <div className="h-56 animate-pulse rounded-[10px] border border-border bg-card-subtle" />
        <div className="h-24 animate-pulse rounded-[10px] border border-border bg-card-subtle" />
      </div>
    );
  }

  const mcpUrl = data.mcpBaseUrl || `http://${data.listen}/gateway`;
  const selectedPresetMeta = selectedPreset ? findPresetClient(selectedPreset) : null;
  const displayInputValue = selectedPresetMeta ? selectedPresetMeta.name : newName;

  // Open create-token dialog and initialize form state
  const handleOpenCreateModal = () => {
    clearTimeout(createTimerRef.current);
    createTimerRef.current = undefined;
    creatingTokenRef.current = false;
    setSelectedPreset(null);
    setNewName('');
    setCreateNameError(null);
    setMoreOpen(false);
    setCreateState('idle');
    setNewColor(nextAvailableRouteColor(data.entryTokens.map((t) => t.color)));
    setCreateOpen(true);
  };

  // Clear selected preset and restore manual input
  const handleClearPreset = () => {
    setSelectedPreset(null);
    setCreateNameError(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const openMoreHover = () => {
    clearTimeout(moreHoverTimerRef.current);
    setMoreOpen(true);
  };

  const closeMoreHover = () => {
    clearTimeout(moreHoverTimerRef.current);
    moreHoverTimerRef.current = setTimeout(() => {
      setMoreOpen(false);
    }, 130);
  };

  const handleCreateToken = async () => {
    if (creatingTokenRef.current || createState === 'loading' || createState === 'success') return;
    const cleanName = selectedPresetMeta ? selectedPresetMeta.name : newName.trim();
    if (!cleanName) {
      setCreateNameError(t('tokens.page.nameRequired'));
      return;
    }
    if (cleanName.toLowerCase() === 'default') {
      setCreateNameError(t('tokens.page.nameReserved'));
      return;
    }
    const exists = data.entryTokens.some(
      (tok) => tok.name.trim().toLowerCase() === cleanName.toLowerCase(),
    );
    if (exists) {
      setCreateNameError(t('tokens.page.nameExists', { name: cleanName }));
      return;
    }

    clearTimeout(createTimerRef.current);
    createTimerRef.current = undefined;
    creatingTokenRef.current = true;
    setCreateNameError(null);
    setCreateState('loading');
    try {
      await enqueueTokenWrite(async (latest) => {
        const res = await createEntryToken({
          name: cleanName,
          clientKind: selectedPresetMeta ? selectedPresetMeta.id : undefined,
          color: newColor,
          revision: latest.revision,
        });
        if (res.revision) {
          latestDataRef.current = { ...latest, revision: res.revision };
        }
      });
      if (!mountedRef.current) return;
      appToast.success(t('tokens.page.createdToast', { name: cleanName }));
      setRevealed((prev) => ({ ...prev, [cleanName]: true }));
      await loadAll();
      if (!mountedRef.current) return;
      onSaved();
      setCreateState('success');
      createTimerRef.current = setTimeout(() => {
        createTimerRef.current = undefined;
        creatingTokenRef.current = false;
        if (!mountedRef.current) return;
        setCreateOpen(false);
        setCreateState('idle');
        setSelectedPreset(null);
        setNewName('');
      }, 220);
    } catch (err: unknown) {
      creatingTokenRef.current = false;
      if (!mountedRef.current) return;
      setCreateState('error');
      appToast.error(t('tokens.page.createFailed'), getErrorMessage(err));
      createTimerRef.current = setTimeout(() => {
        createTimerRef.current = undefined;
        if (mountedRef.current) setCreateState('idle');
      }, 1400);
    }
  };

  const handleCreateDialogOpenChange = (next: boolean) => {
    setCreateOpen(next);
    if (!next) {
      clearTimeout(createTimerRef.current);
      createTimerRef.current = undefined;
      creatingTokenRef.current = false;
      setCreateState('idle');
      setMoreOpen(false);
      setCreateNameError(null);
    }
  };

  const handleUpdateColor = async (entryId: string, colorHex: string) => {
    const colorSeq = ++colorWriteSeqRef.current;
    setSavingColorFor(entryId);
    try {
      await enqueueTokenWrite(async (latest) => {
        const res = await updateEntryToken(entryId, {
          color: colorHex,
          revision: latest.revision,
        });
        const resolvedColor = res.item?.color ?? colorHex;
        const nextEntryTokens = latest.entryTokens.map((item) =>
          item.name === entryId ? { ...item, color: resolvedColor } : item,
        );
        const updated: TokensResponse = {
          ...latest,
          revision: res.revision ?? latest.revision,
          entryTokens: nextEntryTokens,
        };
        latestDataRef.current = updated;
        writePageCache('tokens:data', updated);
        if (mountedRef.current) setData(updated);
      });
      if (!mountedRef.current) return;
      if (colorSeq === colorWriteSeqRef.current) {
        await loadAll();
        if (!mountedRef.current) return;
        onSaved();
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        appToast.error(t('tokens.page.colorUpdateFailed'), getErrorMessage(err));
      }
    } finally {
      if (mountedRef.current && colorSeq === colorWriteSeqRef.current) {
        setSavingColorFor(null);
      }
    }
  };

  const runEntryTokenMutation = async (
    mutate: (revision: string) => Promise<{ revision?: string }>,
    successMsg: string,
    errorTitle: string,
  ) => {
    try {
      await enqueueTokenWrite(async (latest) => {
        const res = await mutate(latest.revision);
        if (res.revision) latestDataRef.current = { ...latest, revision: res.revision };
      });
      if (!mountedRef.current) return;
      appToast.success(successMsg);
      await loadAll();
      if (!mountedRef.current) return;
      onSaved();
    } catch (err: unknown) {
      if (mountedRef.current) appToast.error(errorTitle, getErrorMessage(err));
    }
  };

  const handleConfirmAction = async () => {
    if (!confirmAction || confirmBusy) return;
    setConfirmBusy(true);
    try {
      if (confirmAction.kind === 'rotate-entry') {
        await runEntryTokenMutation(
          (revision) => rotateToken({ target: 'entry', entryName: confirmAction.name, revision }),
          t('tokens.page.rotatedToast', { name: confirmAction.name }),
          t('tokens.page.rotateFailed'),
        );
      } else if (confirmAction.kind === 'delete-entry') {
        await runEntryTokenMutation(
          (revision) => deleteEntryToken(confirmAction.name, revision),
          t('tokens.page.deletedToast', { name: confirmAction.name }),
          t('tokens.page.deleteFailed'),
        );
      }
      setConfirmAction(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  const activeApplyStatus = applyTarget
    ? (clientStatusMap.get(applyTarget.clientId.toLowerCase()) ?? applyTarget.fallbackStatus)
    : null;

  const handleOpenApplyDialog = async (
    entry: EntryTokenItem,
    resolvedClientId: string,
    setupStatus: ClientSetupStatus,
  ) => {
    const rowKey = `${entry.id || entry.name}::${resolvedClientId}`;
    if (openingApplyKey === rowKey) return;
    const reqSeq = ++openApplySeqRef.current;
    setOpeningApplyKey(rowKey);
    try {
      const prepared = await prepareClientApplyDialogState({
        clientId: resolvedClientId,
        token: entry,
        status: setupStatus,
        onError: (err) => {
          if (mountedRef.current && reqSeq === openApplySeqRef.current) {
            appToast.error(t('tokens.apply.previewFailed'), getErrorMessage(err));
          }
        },
      });
      if (!mountedRef.current || reqSeq !== openApplySeqRef.current) return;
      setApplyTarget({
        openNonce: reqSeq,
        token: entry,
        clientId: resolvedClientId,
        fallbackStatus: setupStatus,
        initialPath: prepared.initialPath,
        initialCheckedArchive: prepared.initialCheckedArchive,
        initialPreview: prepared.initialPreview,
      });
    } finally {
      if (mountedRef.current && reqSeq === openApplySeqRef.current) {
        setOpeningApplyKey(null);
      }
    }
  };

  return (
    <div className="mx-auto w-full max-w-[820px] space-y-4">
      {/* Client entry token list card */}
      <section className="rounded-[10px] border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-[0.8125rem] font-semibold text-foreground">
              {t('tokens.page.cardTitle')}
            </span>
            <span className="rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.6875rem] font-medium tabular-nums text-ink-2">
              {data.entryTokens.length}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => {
                setSnapshotsFilterClient(null);
                setSnapshotsOpen(true);
              }}
              className="rounded-[7px] px-2.5"
            >
              <ClockCounterClockwise className="size-3.5" />
              <span>{t('tokens.page.snapshotsBtn')}</span>
              {snapshots.length > 0 && (
                <span className="rounded-[5px] bg-secondary px-1 py-[0.5px] text-[0.625rem] tabular-nums text-ink-2">
                  {snapshots.length}
                </span>
              )}
            </Button>
            <Button size="xs" onClick={handleOpenCreateModal} className="rounded-[7px] px-2.5">
              <Plus weight="bold" className="size-3.5" />
              {t('tokens.page.generateBtn')}
            </Button>
          </div>
        </div>

        <div className="divide-y divide-border">
          {data.entryTokens.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-12 text-center">
              <div className="space-y-1">
                <p className="text-[0.8125rem] font-medium text-foreground">
                  {t('tokens.page.emptyTitle')}
                </p>
                <p className="text-[0.71875rem] text-ink-3">{t('tokens.page.emptyDesc')}</p>
              </div>
              <Button
                size="xs"
                onClick={handleOpenCreateModal}
                className="mt-0.5 rounded-[7px] px-2.5"
              >
                <Plus weight="bold" className="size-3.5" />
                {t('tokens.page.generateBtn')}
              </Button>
            </div>
          ) : (
            data.entryTokens.map((entry) => {
              const isDefault = entry.name.trim().toLowerCase() === 'default';
              const isRevealed = Boolean(revealed[entry.name]);
              const dotHex = resolveTokenColorHex(entry.color, entry.name);
              const pickerOpen = openColorPicker === entry.id;
              const moreMenuOpen = openMoreMenu === entry.id;
              const resolvedClientId = isDefault ? null : resolveTokenVisibilityId(entry);
              const setupStatus = resolvedClientId
                ? (clientStatusMap.get(resolvedClientId.toLowerCase()) ?? null)
                : null;
              const supportsApply = Boolean(resolvedClientId && setupStatus?.supported);
              const isConnected = Boolean(supportsApply && setupStatus?.zevanConfigured);
              const activitySummary = resolveTokenActivitySummary(
                entry,
                resolvedClientId,
                overview,
                upstreams,
              );

              return (
                <div
                  key={entry.id}
                  className="flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-card-subtle/60"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <ClientAvatar
                      name={entry.name}
                      clientKind={entry.clientKind || resolvedClientId}
                      colorHex={dotHex}
                      isDark={isDark}
                      size="lg"
                    />

                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex min-w-0 flex-nowrap items-center gap-1.5">
                        <span className="min-w-0 truncate text-[0.8125rem] font-semibold text-foreground">
                          {entry.name}
                        </span>
                        <InlineColorBadgePicker
                          entry={entry}
                          isDefault={isDefault}
                          isDark={isDark}
                          dotHex={dotHex}
                          disabled={savingColorFor === entry.id}
                          open={pickerOpen}
                          onOpenChange={(next) => {
                            setOpenColorPicker(next ? entry.id : null);
                            if (next) setOpenMoreMenu(null);
                          }}
                          onSelectColor={(hex) => void handleUpdateColor(entry.id, hex)}
                        />
                        {isConnected && (
                          <span className="inline-flex shrink-0 items-center rounded-[6px] border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-500/14 dark:text-emerald-300 select-none">
                            {t('tokens.apply.connectedBadge')}
                          </span>
                        )}
                      </div>

                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                        <div className="flex min-w-0 items-center gap-1">
                          <code className="min-w-0 truncate font-mono text-[0.71875rem] text-ink-2">
                            {isRevealed ? entry.token : maskToken(entry.token)}
                          </code>
                          <Tooltip
                            content={
                              isRevealed ? t('tokens.page.hideToken') : t('tokens.page.showToken')
                            }
                            side="top"
                            sideOffset={5}
                          >
                            <button
                              type="button"
                              aria-label={
                                isRevealed ? t('tokens.page.hideToken') : t('tokens.page.showToken')
                              }
                              onClick={() =>
                                setRevealed((prev) => ({
                                  ...prev,
                                  [entry.name]: !prev[entry.name],
                                }))
                              }
                              className="relative grid size-6 shrink-0 place-items-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-y-1 after:-inset-x-0.5"
                            >
                              {isRevealed ? (
                                <EyeSlash className="size-3.5" />
                              ) : (
                                <Eye className="size-3.5" />
                              )}
                            </button>
                          </Tooltip>
                          <InlineCopyIconButton
                            value={`Bearer ${entry.token}`}
                            tip={t('tokens.page.copyBearerTip')}
                            toastText={t('tokens.page.copiedBearerToast', { name: entry.name })}
                          />
                        </div>
                        {activitySummary && (
                          <span className="truncate text-[0.6875rem] tabular-nums text-ink-3">
                            {activitySummary}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {isConnected && resolvedClientId && setupStatus ? (
                      <>
                        <button
                          type="button"
                          onClick={() => setSnippetToken(entry)}
                          className="inline-flex h-7 items-center rounded-[6px] px-2 text-[0.71875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                        >
                          {t('tokens.page.snippetBtn')}
                        </button>
                        <button
                          type="button"
                          disabled={
                            openingApplyKey === `${entry.id || entry.name}::${resolvedClientId}`
                          }
                          onClick={() =>
                            void handleOpenApplyDialog(entry, resolvedClientId, setupStatus)
                          }
                          className="inline-flex h-7 items-center rounded-[6px] px-2 text-[0.71875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-45 cursor-pointer"
                        >
                          {t('tokens.page.reconnectBtn')}
                        </button>
                      </>
                    ) : supportsApply && resolvedClientId && setupStatus ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={
                          openingApplyKey === `${entry.id || entry.name}::${resolvedClientId}`
                        }
                        onClick={() =>
                          void handleOpenApplyDialog(entry, resolvedClientId, setupStatus)
                        }
                        className="h-7 rounded-[7px] px-2.5 text-[0.71875rem]"
                      >
                        <PlugsConnected className="size-3.5" />
                        {t('tokens.page.oneClickBtn')}
                      </Button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setSnippetToken(entry)}
                        className="inline-flex h-7 items-center gap-1 rounded-[6px] px-2 text-[0.71875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                      >
                        <Code className="size-3.5" />
                        {t('tokens.page.snippetBtn')}
                      </button>
                    )}

                    <TokenRowMoreMenu
                      open={moreMenuOpen}
                      canDelete={true}
                      onOpenChange={(next) => {
                        setOpenMoreMenu(next ? entry.id : null);
                        if (next) setOpenColorPicker(null);
                      }}
                      onViewSnippet={() => setSnippetToken(entry)}
                      onOpenSnapshots={() => {
                        setSnapshotsFilterClient(supportsApply ? resolvedClientId : null);
                        setSnapshotsOpen(true);
                      }}
                      onRotate={() => setConfirmAction({ kind: 'rotate-entry', name: entry.name })}
                      onDelete={() => setConfirmAction({ kind: 'delete-entry', name: entry.name })}
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Collapsible persistent routing rules hint */}
      <LazyRoutingRuleSection />

      {/* Create client token modal */}
      <Dialog open={createOpen} onOpenChange={handleCreateDialogOpenChange}>
        <DialogContent className="w-[min(92vw,480px)] max-w-[480px] overflow-visible px-6 py-5">
          <DialogHeader>
            <DialogTitle>{t('tokens.page.createDialogTitle')}</DialogTitle>
          </DialogHeader>

          <div className="w-full space-y-4 pt-0.5">
            <div className="space-y-1.5">
              <Label htmlFor="new-token-client-name" required>
                {t('tokens.page.clientNameLabel')}
              </Label>
              <div className="relative">
                {selectedPresetMeta && (
                  <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 flex items-center text-foreground">
                    <ClientIcon id={selectedPresetMeta.id} className="size-4" />
                  </span>
                )}
                <Input
                  id="new-token-client-name"
                  ref={inputRef}
                  value={displayInputValue}
                  error={Boolean(createNameError)}
                  disabled={Boolean(selectedPresetMeta)}
                  onChange={(e) => {
                    if (!selectedPresetMeta) {
                      setNewName(e.target.value);
                      if (createNameError) setCreateNameError(null);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      void handleCreateToken();
                    }
                  }}
                  placeholder={t('tokens.page.clientNamePlaceholder')}
                  className={cn(
                    'w-full rounded-[8px]',
                    selectedPresetMeta
                      ? 'border-border bg-muted pl-8 pr-8 font-medium text-ink-2 disabled:opacity-100 disabled:cursor-not-allowed'
                      : 'bg-card',
                  )}
                />
                {selectedPresetMeta && (
                  <button
                    type="button"
                    aria-label={t('tokens.page.clearPresetAria')}
                    onClick={handleClearPreset}
                    className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-1"
                  >
                    <X weight="bold" className="size-3.5" />
                  </button>
                )}
              </div>
              <FieldError message={createNameError} />
            </div>

            <div className="space-y-1.5">
              <Label>{t('tokens.page.clientLabel')}</Label>
              <div
                className="relative grid w-full grid-cols-11 gap-2"
                role="group"
                aria-label={t('tokens.page.clientIconsAria')}
              >
                {primaryPresets.map((preset) => {
                  const active = selectedPreset === preset.id;
                  return (
                    <Tooltip
                      key={preset.id}
                      content={
                        active
                          ? t('tokens.page.presetSelectedTip', { name: preset.name })
                          : preset.name
                      }
                      side="top"
                      sideOffset={5}
                    >
                      <button
                        type="button"
                        aria-label={preset.name}
                        aria-pressed={active}
                        data-preset-client={preset.id}
                        onClick={() => {
                          if (active) {
                            handleClearPreset();
                          } else {
                            setSelectedPreset(preset.id);
                            setCreateNameError(null);
                          }
                        }}
                        className={cn(
                          'grid h-8 w-full place-items-center rounded-[7px] border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
                          active
                            ? 'border-foreground bg-foreground/[0.08] text-foreground ring-2 ring-foreground/20 dark:bg-white/[0.12]'
                            : 'border-border bg-card text-foreground/85 hover:border-border-strong hover:bg-card-subtle hover:text-foreground',
                        )}
                      >
                        <ClientIcon id={preset.id} className="size-4" />
                      </button>
                    </Tooltip>
                  );
                })}

                {hasOverflowPresets && (
                  <>
                    <button
                      ref={moreBtnRef}
                      type="button"
                      aria-label={t('tokens.page.moreClientsAria')}
                      aria-expanded={moreOpen}
                      onMouseEnter={openMoreHover}
                      onMouseLeave={closeMoreHover}
                      onClick={() => setMoreOpen((prev) => !prev)}
                      className={cn(
                        'grid h-8 w-full place-items-center rounded-[7px] border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
                        isSelectedInOverflow
                          ? 'border-foreground bg-foreground/[0.08] text-foreground ring-2 ring-foreground/20 dark:bg-white/[0.12]'
                          : moreOpen
                            ? 'border-border-strong bg-card-subtle text-foreground'
                            : 'border-border bg-card text-ink-2 hover:border-border-strong hover:bg-card-subtle hover:text-foreground',
                      )}
                    >
                      {isSelectedInOverflow && selectedPresetMeta ? (
                        <ClientIcon id={selectedPresetMeta.id} className="size-4" />
                      ) : (
                        <DotsThree weight="bold" className="size-4" />
                      )}
                    </button>

                    <AnimatePresence onExitComplete={() => setMoreCoords(null)}>
                      {moreOpen && (
                        <motion.div
                          key="overflow-client-panel"
                          ref={morePanelRef}
                          role="menu"
                          aria-label={t('tokens.page.otherClientsAria')}
                          onMouseEnter={openMoreHover}
                          onMouseLeave={closeMoreHover}
                          {...getPopoverMotionProps(reduce, Boolean(moreCoords))}
                          style={{
                            position: 'absolute',
                            left: moreCoords ? `${moreCoords.x}px` : undefined,
                            right: moreCoords ? undefined : 0,
                            top: moreCoords ? `${moreCoords.y}px` : 'calc(100% + 6px)',
                            visibility: moreCoords ? 'visible' : 'hidden',
                            transformOrigin: resolvePopoverTransformOrigin(
                              moreCoords?.placement ?? 'bottom-end',
                            ),
                          }}
                          className={OVERFLOW_CLIENT_PANEL_CLASS}
                        >
                          <div className="grid grid-cols-3 gap-1">
                            {overflowPresets.map((preset) => {
                              const active = selectedPreset === preset.id;
                              return (
                                <button
                                  key={preset.id}
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={active}
                                  onClick={() => {
                                    if (active) {
                                      handleClearPreset();
                                    } else {
                                      setSelectedPreset(preset.id);
                                      setCreateNameError(null);
                                    }
                                    setMoreOpen(false);
                                  }}
                                  className={cn(
                                    'flex items-center gap-1.5 rounded-[6px] border px-2 py-1.5 text-left text-[0.71875rem] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
                                    active
                                      ? 'border-foreground bg-foreground/[0.08] font-semibold text-foreground dark:bg-white/[0.12]'
                                      : 'border-transparent bg-transparent font-medium text-ink-2 hover:border-border hover:bg-surface-hover hover:text-foreground',
                                  )}
                                >
                                  <ClientIcon id={preset.id} className="size-3.5 shrink-0" />
                                  <span className="truncate">{preset.name}</span>
                                </button>
                              );
                            })}
                          </div>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </>
                )}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label>{t('tokens.page.colorLabel')}</Label>
                <RouteColorPreviewTag
                  color={newColor}
                  label={displayInputValue.trim() || t('tokens.page.previewFallback')}
                />
              </div>
              <RouteColorPicker value={newColor} onChange={setNewColor} />
            </div>
          </div>

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => handleCreateDialogOpenChange(false)}
              className="rounded-[8px]"
            >
              {t('common.cancel')}
            </Button>
            <StatefulButton
              size="sm"
              state={createState}
              loadingText={t('tokens.page.saving')}
              successText={t('tokens.page.saved')}
              errorText={t('tokens.page.failed')}
              onClick={() => void handleCreateToken()}
              className="rounded-[8px] px-4"
            >
              {t('common.save')}
            </StatefulButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* One-click client setup dialog */}
      {applyTarget && activeApplyStatus && (
        <ClientApplyDialog
          key={applyTarget.openNonce}
          open
          onOpenChange={(next) => {
            if (!next) setApplyTarget(null);
          }}
          token={applyTarget.token}
          clientId={applyTarget.clientId}
          status={activeApplyStatus}
          initialPath={applyTarget.initialPath}
          initialCheckedArchive={applyTarget.initialCheckedArchive}
          initialPreview={applyTarget.initialPreview}
          mcpUrl={mcpUrl}
          isDark={isDark}
          onApplied={() => {
            void loadAll();
            onSaved();
          }}
        />
      )}

      {/* Config snapshots and rollback dialog */}
      <ClientSnapshotsDialog
        open={snapshotsOpen}
        onOpenChange={setSnapshotsOpen}
        snapshots={snapshots}
        filterClient={snapshotsFilterClient}
        onChangeFilterClient={setSnapshotsFilterClient}
        isDark={isDark}
        onMutated={async () => {
          await loadAll(true);
          onSaved();
        }}
      />

      <ConfirmDialog
        open={Boolean(confirmAction)}
        onOpenChange={(open) => {
          if (!open) setConfirmAction(null);
        }}
        title={
          confirmAction?.kind === 'delete-entry'
            ? t('tokens.page.confirmDeleteTitle', { name: confirmAction.name })
            : t('tokens.page.confirmRotateTitle', { name: confirmAction?.name ?? '' })
        }
        description={
          confirmAction?.kind === 'delete-entry'
            ? t('tokens.page.confirmDeleteDesc')
            : t('tokens.page.confirmRotateDesc')
        }
        confirmText={
          confirmAction?.kind === 'delete-entry'
            ? t('tokens.page.confirmDeleteBtn')
            : t('tokens.page.confirmRotateBtn')
        }
        busy={confirmBusy}
        destructive={confirmAction?.kind === 'delete-entry'}
        onConfirm={handleConfirmAction}
      />

      <Dialog open={Boolean(snippetToken)} onOpenChange={(o) => !o && setSnippetToken(null)}>
        <DialogContent className="w-[min(92vw,38rem)] md:w-[min(calc(100vw-var(--zv-sidebar-width)-2rem),38rem)] max-w-[38rem] max-h-[88dvh] overflow-y-auto px-6 py-5">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {snippetToken && (
                <ClientAvatar
                  name={snippetToken.name}
                  clientKind={snippetToken.clientKind}
                  colorHex={resolveTokenColorHex(snippetToken.color, snippetToken.name)}
                  isDark={isDark}
                  size="xs"
                />
              )}
              <span>{t('tokens.page.snippetDialogTitle', { name: snippetToken?.name ?? '' })}</span>
            </DialogTitle>
            <DialogDescription>
              {t('tokens.page.snippetDescBefore')}
              <code className="rounded-[5px] bg-secondary px-1 py-0.5 font-mono text-[0.6875rem] text-foreground">
                /gateway
              </code>
              {t('tokens.page.snippetDescAfter')}
            </DialogDescription>
          </DialogHeader>
          {snippetToken &&
            (() => {
              const snippet = buildClientMcpSnippet(
                mcpUrl,
                snippetToken.token,
                snippetToken.clientKind,
                snippetToken.name,
              );
              return (
                <div className="min-w-0 max-w-full space-y-3 pb-1">
                  <div className="space-y-1.5">
                    <CodeSnippet
                      title={snippet.title}
                      language={snippet.language}
                      code={snippet.code}
                      copyNotice={t('tokens.apply.copiedSnippet', { title: snippet.title })}
                    />
                    {snippet.configPathHint && (
                      <p className="text-[0.6875rem] text-ink-3">
                        {t('tokens.page.configPathLabel')}
                        <code className="font-mono text-ink-2">{snippet.configPathHint}</code>
                      </p>
                    )}
                  </div>
                  <LazyRoutingRuleSection />
                </div>
              );
            })()}
        </DialogContent>
      </Dialog>
    </div>
  );
}
