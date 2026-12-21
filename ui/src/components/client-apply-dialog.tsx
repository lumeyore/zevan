import { CaretDown, PlugsConnected } from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { CodeSnippet } from '@/components/code-snippet';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import { Label } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import {
  applyClientSetup,
  type ClientPathState,
  type ClientSetupStatus,
  type EntryTokenItem,
  type PreviewClientResult,
  previewClientSetup,
} from '@/lib/api';
import { buildClientMcpSnippet } from '@/lib/client-snippets';
import { formatVisibilityClientLabel, getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { resolveTokenColorHex } from '@/lib/palette';
import { REDACTED_MASK } from '@/lib/redact';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export const CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS = 600;

// Soft green theme classes for write-succeeded button
export const CLIENT_APPLY_SUCCESS_BUTTON_CLASS =
  'border border-emerald-200 bg-emerald-50 text-emerald-700 hover:opacity-100 disabled:opacity-100 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300';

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
  return Object.fromEntries(keys.map((key) => [key, true]));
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
  initialPath: string;
  initialCheckedArchive: Record<string, boolean>;
  initialPreview: PreviewClientResult | null;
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

/** Create one-click setup submission state and optional delayed close controller */
export function createClientApplyFlowController(
  onStateChange: (next: ClientApplyFlowState) => void,
  closeDelayMs: number | null = CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS,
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
      if (disposed || currentSeq !== seq || closeDelayMs === null) return;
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

export interface ClientApplyDialogProps {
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
}

/** One-click client configuration setup dialog */
export function ClientApplyDialog({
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
}: ClientApplyDialogProps) {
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
      null,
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
            {applyPhase === 'writing' && (
              <span className="inline-flex shrink-0 items-center rounded-[6px] border border-border bg-secondary px-2 py-[2px] text-[0.6875rem] font-medium text-ink-2">
                {t('tokens.apply.phaseWriting')}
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
                <SelectTrigger className="h-8 rounded-lg px-2.5 font-mono text-[0.71875rem]">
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
              {t('tokens.apply.preBackupAfter')}
            </p>
          )}
        </div>

        <DialogFooter className="pt-1">
          {applyPhase === 'done' || applyPhase === 'unchanged' ? (
            <Button
              type="button"
              size="sm"
              onClick={() => handleDialogOpenChange(false)}
              className="rounded-[8px] px-4"
            >
              {applyPhase === 'done' ? t('clients.connectDone') : t('common.close')}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => handleDialogOpenChange(false)}
              >
                {t('common.cancel')}
              </Button>
              <StatefulButton
                size="sm"
                state={applyState}
                disabled={isClientApplySubmitDisabled(applyState, applyPhase)}
                loadingText={t('tokens.apply.writing')}
                successText={t('tokens.apply.written')}
                icon={<PlugsConnected className="size-3.5" />}
                onClick={() => void handleConfirmApply()}
                className="rounded-[8px] px-4"
              >
                {t('tokens.apply.confirmWrite')}
              </StatefulButton>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
