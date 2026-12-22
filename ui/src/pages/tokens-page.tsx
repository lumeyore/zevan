import { Plus } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ClientApplyDialog, prepareClientApplyDialogState } from '@/components/client-apply-dialog';
import type { ClientIconId } from '@/components/client-icon';
import { ClientSnapshotsDialog } from '@/components/client-snapshots-dialog';
import { ConfirmDialog } from '@/components/confirm-dialog';
import type { ButtonState } from '@/components/motion/button/stateful';
import { LazyRoutingRuleSection, maskToken } from '@/components/token-page-sections';
import { Button } from '@/components/ui/button';
import {
  type ClientActivityResponse,
  type ClientPresence,
  type ClientSetupStatus,
  type ClientSnapshotListItem,
  createEntryToken,
  deleteEntryToken,
  type EntryTokenItem,
  fetchClientSnapshots,
  fetchClientsStatus,
  fetchTokens,
  type GatewayEvent,
  type PreviewClientResult,
  rotateToken,
  type TokensResponse,
  updateEntryToken,
} from '@/lib/api';
import { getErrorMessage, resolveTokenVisibilityId } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { readPageCache, writePageCache } from '@/lib/page-cache';
import { DEFAULT_ROUTE_COLOR_HEX, nextAvailableRouteColor } from '@/lib/palette';
import { createSerialWriteQueue } from '@/lib/serial-queue';
import { useTheme } from '@/lib/theme';
import { appToast } from '@/lib/toast';
import { useClientActivity, useVisibleMinute } from '@/lib/use-client-activity';
import { CreateTokenDialog, OVERFLOW_CLIENT_PANEL_CLASS } from '@/pages/tokens/create-token-dialog';
import { TokenSnippetDialog } from '@/pages/tokens/token-snippet-dialog';
import { TokenStripRow } from '@/pages/tokens/token-strip-row';
import { TokensBrowseToolbar } from '@/pages/tokens/tokens-browse-toolbar';

export { OVERFLOW_CLIENT_PANEL_CLASS };

export interface TokensPageProps {
  refreshTrigger: number;
  onSaved: () => void;
  streamReady?: boolean;
  onSubscribeGatewayEvent?: (listener: (ev: GatewayEvent) => void) => () => void;
}

/** Clients access view rendering L2 single-row strips only without a card view toggle */
export function TokensPage({
  refreshTrigger,
  onSaved,
  streamReady = true,
  onSubscribeGatewayEvent,
}: TokensPageProps) {
  const { t } = useI18n();
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';

  const activity = useClientActivity(onSubscribeGatewayEvent, streamReady, 'tokens');
  const nowSec = useVisibleMinute();

  const [data, setData] = useState<TokensResponse | null>(
    () => readPageCache<TokensResponse>('tokens:data') ?? null,
  );
  const [clientStatuses, setClientStatuses] = useState<ClientSetupStatus[]>(
    () => readPageCache<ClientSetupStatus[]>('tokens:clients') ?? [],
  );
  const [snapshots, setSnapshots] = useState<ClientSnapshotListItem[]>(
    () => readPageCache<ClientSnapshotListItem[]>('tokens:snapshots') ?? [],
  );

  const [searchQuery, setSearchQuery] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [createInitialColor, setCreateInitialColor] = useState<string>(DEFAULT_ROUTE_COLOR_HEX);
  const [createState, setCreateState] = useState<ButtonState>('idle');

  const [revealed, setRevealed] = useState<Record<string, 'auto' | 'manual'>>({});
  const hideAutoRevealedToken = useCallback((tokenName: string) => {
    setRevealed((prev) => {
      if (prev[tokenName] !== 'auto') return prev;
      const next = { ...prev };
      delete next[tokenName];
      return next;
    });
  }, []);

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

  const activityMaps = useMemo(() => {
    const liveByEntry = new Map<string, ClientPresence[]>();
    for (const row of activity.snapshot?.live ?? []) {
      const key = row.entry?.trim();
      if (!key) continue;
      const group = liveByEntry.get(key) ?? [];
      group.push(row);
      liveByEntry.set(key, group);
    }
    const callByEntry = new Map<string, ClientActivityResponse['history'][number]>();
    for (const row of activity.snapshot?.history ?? []) {
      const key = row.entry?.trim();
      if (key) callByEntry.set(key, row);
    }
    return { liveByEntry, callByEntry };
  }, [activity.snapshot]);

  const entryTokens = data?.entryTokens ?? [];
  const trimmedQuery = searchQuery.trim().toLowerCase();
  const filteredTokens = useMemo(() => {
    if (!trimmedQuery) return entryTokens;
    return entryTokens.filter((entry) => {
      const masked = maskToken(entry.token).toLowerCase();
      return (
        entry.name.toLowerCase().includes(trimmedQuery) ||
        entry.id.toLowerCase().includes(trimmedQuery) ||
        (entry.clientKind?.toLowerCase().includes(trimmedQuery) ?? false) ||
        masked.includes(trimmedQuery) ||
        entry.suffix.toLowerCase().includes(trimmedQuery)
      );
    });
  }, [entryTokens, trimmedQuery]);

  const connectedCount = useMemo(() => {
    let count = 0;
    for (const entry of entryTokens) {
      const isDefault = entry.name.trim().toLowerCase() === 'default';
      const resolvedClientId = isDefault ? null : resolveTokenVisibilityId(entry);
      const setupStatus = resolvedClientId
        ? (clientStatusMap.get(resolvedClientId.toLowerCase()) ?? null)
        : null;
      const liveRows =
        activityMaps.liveByEntry.get(entry.id.trim()) ??
        activityMaps.liveByEntry.get(entry.name.trim()) ??
        [];
      if ((!activity.pending && liveRows.length > 0) || setupStatus?.zevanConfigured) {
        count += 1;
      }
    }
    return count;
  }, [entryTokens, clientStatusMap, activityMaps, activity.pending]);

  if (!data) {
    if (loadError) {
      return (
        <div className="flex h-full min-h-0 flex-col">
          <div className="zv-canvas-surface flex min-h-0 flex-1 items-center justify-center bg-[var(--zv-canvas)] px-5 py-6">
            <div className="zv-panel w-full max-w-md space-y-3 rounded-[10px] p-6 text-center">
              <p className="text-[0.8125rem] font-medium text-foreground">
                {t('tokens.page.loadFailed')}
              </p>
              <p className="text-[0.75rem] text-ink-3">{loadError}</p>
              <Button size="sm" variant="outline" onClick={() => void loadAll()}>
                {t('common.retry')}
              </Button>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="flex h-full min-h-0 flex-col bg-[var(--zv-canvas)]" aria-busy="true">
        <div className="shrink-0 bg-[var(--zv-canvas)] px-5 pt-2.5 pb-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="h-7 w-[224px] animate-pulse rounded-[7px] bg-secondary" />
            <div className="flex items-center gap-1.5">
              <div className="h-7 w-24 animate-pulse rounded-[7px] bg-secondary" />
              <div className="h-7 w-24 animate-pulse rounded-[7px] bg-secondary" />
            </div>
          </div>
        </div>
        <div className="zv-canvas-surface min-h-0 flex-1 space-y-1.5 overflow-y-auto bg-[var(--zv-canvas)] px-5 pt-2 pb-6">
          {[0, 1, 2].map((idx) => (
            <div key={idx} className="zv-panel h-[42px] animate-pulse rounded-[8px]" />
          ))}
        </div>
      </div>
    );
  }

  const mcpUrl = data.mcpBaseUrl || `http://${data.listen}/gateway`;

  const handleOpenCreateModal = () => {
    clearTimeout(createTimerRef.current);
    createTimerRef.current = undefined;
    creatingTokenRef.current = false;
    setCreateState('idle');
    setCreateInitialColor(nextAvailableRouteColor(data.entryTokens.map((item) => item.color)));
    setCreateOpen(true);
  };

  const handleCreateDialogOpenChange = (next: boolean) => {
    setCreateOpen(next);
    if (!next) {
      clearTimeout(createTimerRef.current);
      createTimerRef.current = undefined;
      creatingTokenRef.current = false;
      setCreateState('idle');
    }
  };

  const handleCreateToken = async (payload: {
    name: string;
    clientKind?: ClientIconId;
    color: string;
  }) => {
    if (creatingTokenRef.current || createState === 'loading' || createState === 'success') return;
    clearTimeout(createTimerRef.current);
    createTimerRef.current = undefined;
    creatingTokenRef.current = true;
    setCreateState('loading');
    try {
      await enqueueTokenWrite(async (latest) => {
        const res = await createEntryToken({
          name: payload.name,
          clientKind: payload.clientKind,
          color: payload.color,
          revision: latest.revision,
        });
        if (res.revision) {
          latestDataRef.current = { ...latest, revision: res.revision };
        }
      });
      if (!mountedRef.current) return;
      appToast.success(t('tokens.page.createdToast', { name: payload.name }));
      setRevealed((prev) => ({ ...prev, [payload.name]: 'auto' }));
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
    <div className="flex h-full min-h-0 flex-col bg-[var(--zv-canvas)]">
      {/* Scroll canvas hosting browse toolbar, L2 client strips, and collapsible routing rules */}
      <div
        data-clients-scroll="true"
        className="zv-canvas-surface min-h-0 flex-1 overflow-y-auto bg-[var(--zv-canvas)] p-0"
      >
        <TokensBrowseToolbar
          searchQuery={searchQuery}
          totalCount={entryTokens.length}
          connectedCount={connectedCount}
          onSearchChange={setSearchQuery}
          onOpenSnapshots={() => {
            setSnapshotsFilterClient(null);
            setSnapshotsOpen(true);
          }}
          onOpenCreate={handleOpenCreateModal}
        />

        <div className="px-5 pt-2 pb-6">
          <section id="clients-tokens-section">
            {entryTokens.length === 0 ? (
              <div className="zv-panel flex flex-col items-center justify-center gap-2.5 rounded-[10px] px-4 py-12 text-center">
                <div className="space-y-1">
                  <p className="text-[0.8125rem] font-medium text-foreground">
                    {t('tokens.page.emptyTitle')}
                  </p>
                  <p className="text-[0.71875rem] text-ink-3">{t('tokens.page.emptyDesc')}</p>
                </div>
                <Button
                  type="button"
                  size="xs"
                  onClick={handleOpenCreateModal}
                  className="mt-0.5 rounded-[7px] px-2.5"
                >
                  <Plus weight="bold" className="size-3.5" />
                  <span>{t('tokens.page.generateBtn')}</span>
                </Button>
              </div>
            ) : filteredTokens.length === 0 ? (
              <div
                data-clients-search-empty="true"
                className="zv-panel flex flex-col items-center justify-center gap-2.5 rounded-[10px] px-4 py-10 text-center"
              >
                <p className="text-[0.8125rem] font-medium text-ink-2">
                  {t('tokens.page.noMatchingClients')}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => setSearchQuery('')}
                  className="rounded-[7px] px-2.5"
                >
                  {t('projects.tools.clearSearch')}
                </Button>
              </div>
            ) : (
              <div data-clients-l2-list="true" className="flex flex-col gap-1.5">
                {filteredTokens.map((entry) => {
                  const isDefault = entry.name.trim().toLowerCase() === 'default';
                  const resolvedClientId = isDefault ? null : resolveTokenVisibilityId(entry);
                  const setupStatus = resolvedClientId
                    ? (clientStatusMap.get(resolvedClientId.toLowerCase()) ?? null)
                    : null;
                  const supportsApply = Boolean(resolvedClientId && setupStatus?.supported);
                  const connections =
                    activityMaps.liveByEntry.get(entry.id.trim()) ??
                    activityMaps.liveByEntry.get(entry.name.trim()) ??
                    [];
                  const recentCall =
                    activityMaps.callByEntry.get(entry.id.trim()) ??
                    activityMaps.callByEntry.get(entry.name.trim());

                  return (
                    <TokenStripRow
                      key={entry.id}
                      entry={entry}
                      resolvedClientId={resolvedClientId}
                      setupStatus={setupStatus}
                      connections={connections}
                      recentCall={recentCall}
                      activityPending={activity.pending}
                      nowSec={nowSec}
                      isDark={isDark}
                      isRevealed={Boolean(revealed[entry.name])}
                      savingColor={savingColorFor === entry.id}
                      openingApply={
                        Boolean(resolvedClientId) &&
                        openingApplyKey === `${entry.id || entry.name}::${resolvedClientId}`
                      }
                      colorPickerOpen={openColorPicker === entry.id}
                      moreMenuOpen={openMoreMenu === entry.id}
                      onToggleReveal={() =>
                        setRevealed((prev) => {
                          if (prev[entry.name]) {
                            const next = { ...prev };
                            delete next[entry.name];
                            return next;
                          }
                          return { ...prev, [entry.name]: 'manual' };
                        })
                      }
                      onColorPickerOpenChange={(next) => {
                        setOpenColorPicker(next ? entry.id : null);
                        if (next) setOpenMoreMenu(null);
                      }}
                      onSelectColor={(hex) => void handleUpdateColor(entry.id, hex)}
                      onMoreMenuOpenChange={(next) => {
                        setOpenMoreMenu(next ? entry.id : null);
                        if (next) setOpenColorPicker(null);
                      }}
                      onViewSnippet={() => setSnippetToken(entry)}
                      onOpenApply={() => {
                        if (resolvedClientId && setupStatus) {
                          void handleOpenApplyDialog(entry, resolvedClientId, setupStatus);
                        }
                      }}
                      onOpenSnapshots={() => {
                        setSnapshotsFilterClient(supportsApply ? resolvedClientId : null);
                        setSnapshotsOpen(true);
                      }}
                      onRotate={() => setConfirmAction({ kind: 'rotate-entry', name: entry.name })}
                      onDelete={() => setConfirmAction({ kind: 'delete-entry', name: entry.name })}
                    />
                  );
                })}
              </div>
            )}
          </section>

          {/* Collapsible client global routing rules strip */}
          <LazyRoutingRuleSection className="mt-3" />
        </div>
      </div>

      <CreateTokenDialog
        open={createOpen}
        initialColor={createInitialColor}
        existingTokens={data.entryTokens}
        createState={createState}
        onOpenChange={handleCreateDialogOpenChange}
        onSubmit={handleCreateToken}
      />

      {applyTarget && activeApplyStatus && (
        <ClientApplyDialog
          key={applyTarget.openNonce}
          open
          onOpenChange={(next) => {
            if (!next) {
              hideAutoRevealedToken(applyTarget.token.name);
              setApplyTarget(null);
            }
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
            hideAutoRevealedToken(applyTarget.token.name);
            void loadAll();
            onSaved();
          }}
        />
      )}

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

      <TokenSnippetDialog
        token={snippetToken}
        mcpUrl={mcpUrl}
        isDark={isDark}
        onClose={() => {
          if (snippetToken) hideAutoRevealedToken(snippetToken.name);
          setSnippetToken(null);
        }}
      />
    </div>
  );
}
