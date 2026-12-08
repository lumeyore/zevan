import {
  ArrowCounterClockwise,
  CheckCircle,
  Eye,
  EyeSlash,
  Trash,
  WarningCircle,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ClientAvatar } from '@/components/client-icon';
import { ClientSnapshotPreviewBody } from '@/components/client-snapshot-preview';
import { ConfirmDialog } from '@/components/confirm-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import {
  type ClientSnapshotListItem,
  clearClientSnapshots,
  deleteClientSnapshot,
  fetchClientSnapshotContent,
  restoreClientSnapshot,
  type SnapshotContentResponse,
} from '@/lib/api';
import { formatTime, formatVisibilityClientLabel, getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { buildFoldedDiffBlocks, computeLineDiff, splitNormalizedLines } from '@/lib/snapshot-diff';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

type ViewMode = 'diff' | 'raw';

type SnapshotConfirmAction =
  | { kind: 'restore'; snapshot: ClientSnapshotListItem }
  | { kind: 'delete'; snapshot: ClientSnapshotListItem }
  | { kind: 'clear'; client: string | null; count: number };

const ALL_CLIENTS_VALUE = '__all__';

/** Resolve source badge label and styling for a snapshot item. */
function resolveSourceBadge(snap: ClientSnapshotListItem): { label: string; className: string } {
  if (!snap.existedBefore) {
    return {
      label: translate('tokens.snapshots.badgeFirstCreate'),
      className:
        'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:border-blue-400/35 dark:bg-blue-400/14 dark:text-blue-300',
    };
  }
  if (snap.kind === 'pre_restore') {
    return {
      label: translate('tokens.snapshots.badgePreRestore'),
      className:
        'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/14 dark:text-amber-300',
    };
  }
  return {
    label: translate('tokens.snapshots.badgePreConnect'),
    className: 'border-border bg-card text-ink-2',
  };
}

/** Pick the default selected snapshot when opening the list */
function pickDefaultSnapshotId(items: ClientSnapshotListItem[]): string | null {
  if (items.length === 0) return null;
  const firstDiff = items.find((item) => item.matchesCurrent !== true);
  return (firstDiff ?? items[0]).id;
}

/** Two-pane client config snapshot manager and diff dialog */
export function ClientSnapshotsDialog({
  open,
  onOpenChange,
  snapshots,
  filterClient,
  onChangeFilterClient,
  isDark,
  onMutated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  snapshots: ClientSnapshotListItem[];
  filterClient: string | null;
  onChangeFilterClient: (client: string | null) => void;
  isDark: boolean;
  onMutated: () => Promise<void>;
}) {
  const { t, plural } = useI18n();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('diff');
  const [maskSecrets, setMaskSecrets] = useState(true);
  const [expandedFolds, setExpandedFolds] = useState<Record<string, boolean>>({});
  const [content, setContent] = useState<SnapshotContentResponse | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const [contentReloadSeq, setContentReloadSeq] = useState(0);
  const [confirmAction, setConfirmAction] = useState<SnapshotConfirmAction | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const contentReqSeqRef = useRef(0);

  const clientOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const snap of snapshots) {
      const key = snap.client.toLowerCase();
      if (!map.has(key)) {
        map.set(key, snap.client);
      }
    }
    if (filterClient && !map.has(filterClient.toLowerCase())) {
      map.set(filterClient.toLowerCase(), filterClient);
    }
    return Array.from(map.values());
  }, [snapshots, filterClient]);

  const visibleSnapshots = useMemo(() => {
    if (!filterClient) return snapshots;
    const needle = filterClient.toLowerCase();
    return snapshots.filter((s) => s.client.toLowerCase() === needle);
  }, [snapshots, filterClient]);

  // Auto-select the first diff snapshot when the dialog opens or the list changes
  useEffect(() => {
    if (!open) return;
    setSelectedId((prev) => {
      if (prev && visibleSnapshots.some((s) => s.id === prev)) {
        return prev;
      }
      return pickDefaultSnapshotId(visibleSnapshots);
    });
  }, [open, visibleSnapshots]);

  // Reset local view state when closing the dialog
  useEffect(() => {
    if (!open) {
      setSelectedId(null);
      setContent(null);
      setContentError(null);
      setExpandedFolds({});
      setViewMode('diff');
      setMaskSecrets(true);
      setConfirmAction(null);
    }
  }, [open]);

  const selectedSnapshot = useMemo(
    () => visibleSnapshots.find((s) => s.id === selectedId) ?? null,
    [visibleSnapshots, selectedId],
  );

  // Fetch full diff contents for the currently selected snapshot
  const loadSelectedContent = useCallback(async (snapshotId: string, includeSecrets: boolean) => {
    const seq = ++contentReqSeqRef.current;
    setContentLoading(true);
    setContentError(null);
    try {
      const res = await fetchClientSnapshotContent(snapshotId, includeSecrets);
      if (seq !== contentReqSeqRef.current) return;
      setContent(res);
    } catch (err: unknown) {
      if (seq !== contentReqSeqRef.current) return;
      setContent(null);
      setContentError(getErrorMessage(err, translate('tokens.snapshots.loadContentFailed')));
    } finally {
      if (seq === contentReqSeqRef.current) {
        setContentLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open || !selectedId) return;
    setExpandedFolds({});
  }, [open, selectedId]);

  useEffect(() => {
    if (!open || !selectedId) {
      setContent(null);
      setContentError(null);
      return;
    }
    void contentReloadSeq;
    void loadSelectedContent(selectedId, !maskSecrets);
  }, [open, selectedId, maskSecrets, contentReloadSeq, loadSelectedContent]);

  const diffResult = useMemo(() => {
    if (!content || content.binary) {
      return { rows: [], added: 0, removed: 0 };
    }
    const currentText = content.currentContent ?? '';
    const restoredText = content.existedBefore
      ? (content.snapshotContent ?? '')
      : (content.restoredPreviewContent ?? '');
    return computeLineDiff(currentText, restoredText);
  }, [content]);

  const diffBlocks = useMemo(() => buildFoldedDiffBlocks(diffResult.rows, 3), [diffResult.rows]);

  const rawLines = useMemo(() => {
    if (!content || content.binary || !content.snapshotContent) return [];
    return splitNormalizedLines(content.snapshotContent).map((text, index) => ({
      no: index + 1,
      text,
    }));
  }, [content]);

  const toggleFold = (foldId: string) => {
    setExpandedFolds((prev) => ({ ...prev, [foldId]: !prev[foldId] }));
  };

  const handleConfirmExecute = async () => {
    if (!confirmAction || confirmBusy) return;
    setConfirmBusy(true);
    try {
      if (confirmAction.kind === 'restore') {
        const snap = confirmAction.snapshot;
        const label = formatVisibilityClientLabel(snap.client);
        const res = await restoreClientSnapshot(snap.id);
        if (res.alreadyMatched) {
          appToast.info(
            t('tokens.snapshots.alreadyCurrentTitle', { client: label }),
            t('tokens.snapshots.alreadyCurrentDesc'),
          );
        } else {
          appToast.success(
            t('tokens.snapshots.restoredTitle', { client: label }),
            res.removedFile
              ? t('tokens.snapshots.restoredRemovedFile')
              : res.reusedExistingBackup
                ? t('tokens.snapshots.restoredReusedBackup')
                : t('tokens.snapshots.restoredNewBackup'),
          );
        }
        await onMutated();
        setExpandedFolds({});
        setContentReloadSeq((n) => n + 1);
      } else if (confirmAction.kind === 'delete') {
        const snap = confirmAction.snapshot;
        await deleteClientSnapshot(snap.id);
        appToast.success(
          t('tokens.snapshots.deletedTitle'),
          t('tokens.snapshots.deletedDesc', {
            client: formatVisibilityClientLabel(snap.client),
            time: formatTime(Math.floor(snap.createdAt / 1000)),
          }),
        );
        await onMutated();
      } else if (confirmAction.kind === 'clear') {
        const res = await clearClientSnapshots(confirmAction.client ?? undefined);
        const scopeLabel = confirmAction.client
          ? formatVisibilityClientLabel(confirmAction.client)
          : t('tokens.snapshots.allClients');
        appToast.success(
          t('tokens.snapshots.clearedTitle', { scope: scopeLabel }),
          plural(res.deletedCount, {
            one: t('tokens.snapshots.clearedDescOne'),
            other: t('tokens.snapshots.clearedDescOther'),
          }),
        );
        await onMutated();
      }
      setConfirmAction(null);
    } catch (err: unknown) {
      const actionTitle =
        confirmAction.kind === 'restore'
          ? t('tokens.snapshots.restoreFailed')
          : confirmAction.kind === 'delete'
            ? t('tokens.snapshots.deleteFailed')
            : t('tokens.snapshots.clearFailed');
      appToast.error(actionTitle, getErrorMessage(err));
    } finally {
      setConfirmBusy(false);
    }
  };

  const activeMatchesCurrent = content?.matchesCurrent ?? selectedSnapshot?.matchesCurrent ?? false;
  const clearScopeLabel = filterClient
    ? t('tokens.snapshots.clearClientBtn', { client: formatVisibilityClientLabel(filterClient) })
    : t('tokens.snapshots.clearAllBtn');

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="w-[min(94vw,56rem)] md:w-[min(calc(100vw-var(--zv-sidebar-width)-2rem),56rem)] max-w-[56rem] max-h-[88dvh] gap-0 overflow-hidden p-0">
          <DialogHeader className="border-b border-border px-5 pt-4 pb-3.5 pr-11">
            <DialogTitle className="flex items-center gap-2">
              <span>{t('tokens.snapshots.dialogTitle')}</span>
              <span className="inline-flex items-center rounded-[6px] border border-border bg-secondary px-1.5 py-[1px] text-[0.6875rem] font-semibold tabular-nums text-ink-2">
                {snapshots.length}
              </span>
            </DialogTitle>
            <DialogDescription>{t('tokens.snapshots.dialogDesc')}</DialogDescription>
          </DialogHeader>

          <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:h-[29.5rem] md:grid-cols-[228px_minmax(0,1fr)]">
            <aside className="flex max-h-[14rem] min-h-0 flex-col border-b border-border bg-card-subtle md:max-h-none md:border-r md:border-b-0">
              <div className="border-b border-border px-2.5 py-2">
                <Select
                  value={filterClient ?? ALL_CLIENTS_VALUE}
                  onValueChange={(val) =>
                    onChangeFilterClient(val === ALL_CLIENTS_VALUE ? null : val)
                  }
                >
                  <SelectTrigger
                    aria-label={t('tokens.snapshots.filterAria')}
                    className="h-7.5 w-full rounded-[6px] bg-card px-2.5 text-[0.75rem]"
                  >
                    <SelectValue
                      placeholder={t('tokens.snapshots.allClientsCount', {
                        count: snapshots.length,
                      })}
                    />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ALL_CLIENTS_VALUE}>
                      {t('tokens.snapshots.allClientsCount', { count: snapshots.length })}
                    </SelectItem>
                    {clientOptions.map((cid) => (
                      <SelectItem key={cid} value={cid}>
                        {formatVisibilityClientLabel(cid)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex-1 space-y-1 overflow-y-auto p-1.5">
                {visibleSnapshots.length === 0 ? (
                  <div className="flex flex-col items-center justify-center px-3 py-10 text-center">
                    <div className="text-[0.78125rem] font-medium text-ink-2">
                      {t('tokens.snapshots.emptyTitle')}
                    </div>
                    <div className="mt-1 text-[0.71875rem] text-ink-3">
                      {t('tokens.snapshots.emptyDesc')}
                    </div>
                  </div>
                ) : (
                  visibleSnapshots.map((snap) => {
                    const selected = snap.id === selectedId;
                    const matched = snap.matchesCurrent === true;
                    const badge = resolveSourceBadge(snap);
                    const clientLabel = formatVisibilityClientLabel(snap.client);
                    return (
                      <div
                        key={snap.id}
                        className={cn(
                          'group relative rounded-[7px] border transition-colors',
                          selected
                            ? 'border-blue-500/35 bg-blue-500/8 dark:border-blue-400/40 dark:bg-blue-400/12'
                            : 'border-transparent hover:bg-surface-hover/80',
                        )}
                      >
                        <button
                          type="button"
                          title={snap.targetPath}
                          onClick={() => setSelectedId(snap.id)}
                          className="block w-full cursor-pointer rounded-[6px] py-[7px] pr-7 pl-[9px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/35"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <ClientAvatar
                              name={clientLabel}
                              clientKind={snap.client}
                              isDark={isDark}
                              size="xs"
                            />
                            <span className="truncate text-[0.75rem] font-semibold text-foreground">
                              {clientLabel}
                            </span>
                            <span
                              className={cn(
                                'inline-flex h-[17px] shrink-0 items-center rounded-[5px] border px-1.5 text-[0.65625rem] font-medium leading-none',
                                badge.className,
                              )}
                            >
                              {badge.label}
                            </span>
                          </div>

                          <div className="mt-1 flex items-center justify-between gap-1.5 pl-6 text-[0.6875rem] tabular-nums text-ink-3">
                            <span className="truncate">
                              {formatTime(Math.floor(snap.createdAt / 1000))}
                            </span>
                            {matched ? (
                              <span className="inline-flex shrink-0 items-center gap-1 text-[0.65625rem] font-medium text-emerald-700 dark:text-emerald-400">
                                <span className="size-[5px] shrink-0 rounded-full bg-current" />
                                {t('tokens.snapshots.matchesCurrent')}
                              </span>
                            ) : snap.archivedUpstreams.length > 0 ? (
                              <span className="shrink-0 text-[0.65625rem] text-ink-2">
                                {plural(snap.archivedUpstreams.length, {
                                  one: t('tokens.snapshots.archivedCountOne'),
                                  other: t('tokens.snapshots.archivedCountOther'),
                                })}
                              </span>
                            ) : null}
                          </div>
                        </button>

                        <button
                          type="button"
                          title={t('tokens.snapshots.deleteTooltip')}
                          aria-label={t('tokens.snapshots.deleteAria', { client: clientLabel })}
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmAction({ kind: 'delete', snapshot: snap });
                          }}
                          className={cn(
                            "absolute top-1/2 right-1.5 grid size-[22px] -translate-y-1/2 cursor-pointer place-items-center rounded-[5px] text-ink-3 transition-[opacity,background-color,color] hover:bg-destructive/12 hover:text-destructive hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 after:content-[''] after:absolute after:-inset-[5px]",
                            selected ? 'opacity-75' : 'opacity-0 group-hover:opacity-75',
                          )}
                        >
                          <Trash className="size-3.5" />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </aside>

            <section className="flex min-h-[16rem] min-w-0 flex-1 flex-col overflow-hidden bg-card">
              {!selectedSnapshot ? (
                <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center">
                  <div className="text-[0.8125rem] font-medium text-ink-2">
                    {t('tokens.snapshots.noneSelectedTitle')}
                  </div>
                  <div className="mt-1 text-[0.75rem] text-ink-3">
                    {t('tokens.snapshots.noneSelectedDesc')}
                  </div>
                </div>
              ) : (
                <>
                  <div className="space-y-2 border-b border-border px-3.5 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span
                        title={selectedSnapshot.targetPath}
                        className="max-w-full truncate rounded-[6px] border border-border bg-card-subtle px-2 py-0.5 font-mono text-[0.71875rem] text-ink-2"
                      >
                        {selectedSnapshot.targetPath}
                      </span>
                      <div className="flex items-center gap-1.5 font-mono text-[0.71875rem] tabular-nums">
                        <span className="font-sans text-[0.6875rem] text-ink-3">
                          {t('tokens.snapshots.diffHeaderLabel')}
                        </span>
                        <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                          +{diffResult.added}
                        </span>
                        <span className="font-semibold text-destructive">
                          -{diffResult.removed}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <div
                          role="tablist"
                          aria-label={t('tokens.snapshots.previewModeAria')}
                          className="inline-flex items-center gap-0.5 rounded-[7px] border border-border bg-card-subtle p-0.5"
                        >
                          <button
                            type="button"
                            role="tab"
                            aria-selected={viewMode === 'diff'}
                            onClick={() => setViewMode('diff')}
                            className={cn(
                              'cursor-pointer rounded-[5px] px-2.5 py-1 text-[0.75rem] font-medium transition-colors',
                              viewMode === 'diff'
                                ? 'bg-card text-foreground shadow-xs'
                                : 'text-ink-2 hover:text-foreground',
                            )}
                          >
                            {t('tokens.snapshots.tabDiff')}
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={viewMode === 'raw'}
                            onClick={() => setViewMode('raw')}
                            className={cn(
                              'cursor-pointer rounded-[5px] px-2.5 py-1 text-[0.75rem] font-medium transition-colors',
                              viewMode === 'raw'
                                ? 'bg-card text-foreground shadow-xs'
                                : 'text-ink-2 hover:text-foreground',
                            )}
                          >
                            {t('tokens.snapshots.tabRaw')}
                          </button>
                        </div>

                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => setMaskSecrets((prev) => !prev)}
                          className="h-6.5 rounded-[6px] px-2 text-[0.71875rem]"
                        >
                          {maskSecrets ? (
                            <>
                              <EyeSlash className="size-3.5" />
                              {t('tokens.snapshots.masked')}
                            </>
                          ) : (
                            <>
                              <Eye className="size-3.5" />
                              {t('tokens.snapshots.plaintext')}
                            </>
                          )}
                        </Button>
                      </div>

                      <Button
                        type="button"
                        variant="default"
                        size="xs"
                        disabled={activeMatchesCurrent || confirmBusy}
                        onClick={() =>
                          setConfirmAction({ kind: 'restore', snapshot: selectedSnapshot })
                        }
                        className="h-7 rounded-[7px] px-2.5 text-[0.75rem]"
                      >
                        <ArrowCounterClockwise className="size-3.5" />
                        {activeMatchesCurrent
                          ? t('tokens.snapshots.alreadyCurrentBtn')
                          : t('tokens.snapshots.restoreBtn')}
                      </Button>
                    </div>
                  </div>

                  {content && (
                    <div className="space-y-1.5 px-3.5 pt-2.5 empty:hidden">
                      {activeMatchesCurrent ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[7px] border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[0.75rem] text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-400/14 dark:text-emerald-300">
                          <span className="inline-flex items-center gap-1.5">
                            <CheckCircle weight="fill" className="size-3.5 shrink-0" />
                            {t('tokens.snapshots.matchesCurrentBanner')}
                          </span>
                          {viewMode === 'diff' && (
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              onClick={() => setViewMode('raw')}
                              className="h-6 rounded-[6px] border-emerald-500/35 bg-card/80 px-2 text-[0.6875rem]"
                            >
                              {t('tokens.snapshots.viewRawBtn')}
                            </Button>
                          )}
                        </div>
                      ) : !content.existedBefore ? (
                        <div className="flex items-start gap-1.5 rounded-[7px] border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[0.75rem] text-amber-800 dark:border-amber-400/30 dark:bg-amber-400/14 dark:text-amber-300">
                          <WarningCircle weight="fill" className="mt-0.5 size-3.5 shrink-0" />
                          <span>{t('tokens.snapshots.newFileWarning')}</span>
                        </div>
                      ) : null}

                      {content.truncated && (
                        <div className="flex items-start gap-1.5 rounded-[7px] border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[0.71875rem] text-amber-800 dark:border-amber-400/30 dark:bg-amber-400/14 dark:text-amber-300">
                          <WarningCircle weight="fill" className="mt-0.5 size-3.5 shrink-0" />
                          <span>{t('tokens.snapshots.truncatedWarning')}</span>
                        </div>
                      )}

                      {content.binary && (
                        <div className="flex items-start gap-1.5 rounded-[7px] border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[0.71875rem] text-destructive">
                          <WarningCircle weight="fill" className="mt-0.5 size-3.5 shrink-0" />
                          <span>{t('tokens.snapshots.binaryWarning')}</span>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="mt-2.5 min-h-0 flex-1 overflow-auto border-t border-border bg-card-subtle/60 font-mono text-[0.75rem] leading-[1.55]">
                    <ClientSnapshotPreviewBody
                      content={content}
                      contentLoading={contentLoading}
                      contentError={contentError}
                      viewMode={viewMode}
                      diffBlocks={diffBlocks}
                      rawLines={rawLines}
                      expandedFolds={expandedFolds}
                      onToggleFold={toggleFold}
                      onReload={() => setContentReloadSeq((n) => n + 1)}
                    />
                  </div>
                </>
              )}
            </section>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-card-subtle px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={visibleSnapshots.length === 0 || confirmBusy}
                onClick={() =>
                  setConfirmAction({
                    kind: 'clear',
                    client: filterClient,
                    count: visibleSnapshots.length,
                  })
                }
                className="h-7 rounded-[7px] border-destructive/30 px-2.5 text-[0.75rem] text-destructive hover:bg-destructive/10 hover:text-destructive"
              >
                <Trash className="size-3.5" />
                <span>{clearScopeLabel}</span>
              </Button>
              <span className="text-[0.71875rem] text-ink-3">
                {t('tokens.snapshots.footerNote')}
              </span>
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
              className="h-7.5 rounded-[7px] px-3 text-[0.75rem]"
            >
              {t('common.close')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(confirmAction)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setConfirmAction(null);
        }}
        title={
          confirmAction?.kind === 'restore'
            ? t('tokens.snapshots.confirmRestoreTitle', {
                client: formatVisibilityClientLabel(confirmAction.snapshot.client),
              })
            : confirmAction?.kind === 'delete'
              ? t('tokens.snapshots.confirmDeleteTitle')
              : confirmAction?.kind === 'clear'
                ? t('tokens.snapshots.confirmClearTitle', {
                    scope: confirmAction.client
                      ? formatVisibilityClientLabel(confirmAction.client)
                      : t('tokens.snapshots.allClients'),
                  })
                : t('tokens.snapshots.confirmFallbackTitle')
        }
        description={
          confirmAction?.kind === 'restore'
            ? confirmAction.snapshot.existedBefore
              ? t('tokens.snapshots.confirmRestoreExistedDesc', {
                  path: confirmAction.snapshot.targetPath,
                  time: formatTime(Math.floor(confirmAction.snapshot.createdAt / 1000)),
                })
              : t('tokens.snapshots.confirmRestoreCreatedDesc', {
                  path: confirmAction.snapshot.targetPath,
                })
            : confirmAction?.kind === 'delete'
              ? t('tokens.snapshots.confirmDeleteDesc', {
                  client: formatVisibilityClientLabel(confirmAction.snapshot.client),
                  time: formatTime(Math.floor(confirmAction.snapshot.createdAt / 1000)),
                })
              : confirmAction?.kind === 'clear'
                ? plural(confirmAction.count, {
                    one: t('tokens.snapshots.confirmClearDescOne'),
                    other: t('tokens.snapshots.confirmClearDescOther'),
                  })
                : ''
        }
        confirmText={
          confirmAction?.kind === 'restore'
            ? t('tokens.snapshots.confirmRestoreBtn')
            : confirmAction?.kind === 'delete'
              ? t('tokens.snapshots.confirmDeleteBtn')
              : t('tokens.snapshots.confirmClearBtn')
        }
        busy={confirmBusy}
        destructive={confirmAction?.kind !== 'restore'}
        onConfirm={handleConfirmExecute}
      />
    </>
  );
}
