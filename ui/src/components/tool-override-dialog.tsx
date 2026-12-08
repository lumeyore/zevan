import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { InfoTooltip } from '@/components/info-tooltip';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label, Textarea } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import {
  ApiError,
  deleteToolOverride,
  fetchTokens,
  fetchToolOverrides,
  type OverrideScopeType,
  type PreviewToolOverrideResponse,
  previewToolOverride,
  type TokensResponse,
  type ToolOverrideRecord,
  type ToolOverridesDetailResponse,
  type UpstreamToolItem,
  upsertToolOverride,
} from '@/lib/api';
import { getCacheProtectionFooterHint, useCacheProtectionState } from '@/lib/cache-protection';
import {
  formatTokensK,
  formatTokensTooltip,
  formatVisibilityClientLabel,
  getErrorMessage,
  PRESET_CLIENT_OPTIONS,
  resolveTokenVisibilityId,
  validateToolAliasSuffix,
} from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';
import { appToast } from '@/lib/toast';
import { extractFirstSentence } from '@/lib/tool-trim';
import { cn } from '@/lib/utils';

export type ToolOverrideTarget = Pick<
  UpstreamToolItem,
  'originalName' | 'description' | 'estimatedTokens' | 'originalEstimatedTokens'
>;

interface ToolOverrideDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: string;
  upstreamName: string;
  tool: ToolOverrideTarget | null;
  onSaved: () => void;
}

/** Encode scope kind and identifier into a dropdown option value */
function encodeScopeKey(scopeType: OverrideScopeType, scopeId?: string | null): string {
  if (scopeType === 'default') return 'default:';
  return `${scopeType}:${scopeId || ''}`;
}

/** Decode dropdown option value back into scope kind and identifier */
function decodeScopeKey(raw: string): { scopeType: OverrideScopeType; scopeId?: string } {
  if (raw.startsWith('client:')) {
    return { scopeType: 'client', scopeId: raw.slice('client:'.length) };
  }
  return { scopeType: 'default' };
}

/** Find saved override record for the given scope */
function findScopeRecord(
  detail: ToolOverridesDetailResponse | null,
  scopeType: OverrideScopeType,
  scopeId?: string,
): ToolOverrideRecord | null {
  if (!detail) return null;
  if (scopeType === 'default') return detail.scopes.default ?? null;
  return detail.scopes.clients.find((r) => r.scopeId === scopeId) ?? null;
}

export function ToolOverrideDialog({
  open,
  onOpenChange,
  scope,
  upstreamName,
  tool,
  onSaved,
}: ToolOverrideDialogProps) {
  const { t } = useI18n();
  const { freezeSessionTools } = useCacheProtectionState();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const [detail, setDetail] = useState<ToolOverridesDetailResponse | null>(null);
  const [tokens, setTokens] = useState<TokensResponse['entryTokens']>([]);

  const [scopeKey, setScopeKey] = useState('default:');
  const [aliasSuffix, setAliasSuffix] = useState('');
  const [description, setDescription] = useState('');
  const [upstreamExpanded, setUpstreamExpanded] = useState(false);

  const [preview, setPreview] = useState<PreviewToolOverrideResponse | null>(null);
  const [previewPending, setPreviewPending] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [saveState, setSaveState] = useState<ButtonState>('idle');
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearConflictError, setClearConflictError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, []);

  const syncFormForScope = useCallback(
    (nextDetail: ToolOverridesDetailResponse | null, nextKey: string) => {
      const { scopeType, scopeId } = decodeScopeKey(nextKey);
      const rec = findScopeRecord(nextDetail, scopeType, scopeId);
      setAliasSuffix(rec?.aliasSuffix || '');
      setDescription(rec?.description || '');
    },
    [],
  );

  // Clear stale tool draft and fetch detail and available scopes when opening or switching tools
  useEffect(() => {
    void retrySeq;
    const defaultKey = encodeScopeKey('default');
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!open || !tool) {
      loadSeqRef.current += 1;
      previewSeqRef.current += 1;
      return;
    }
    const seq = ++loadSeqRef.current;
    previewSeqRef.current += 1;
    setLoading(true);
    setLoadError(null);
    setDetail(null);
    setScopeKey(defaultKey);
    setAliasSuffix('');
    setDescription('');
    setUpstreamExpanded(false);
    setConfirmClearOpen(false);
    setClearConflictError(null);
    setSaveState('idle');
    setPreview(null);
    setPreviewPending(false);
    setPreviewLoading(false);

    void Promise.all([
      fetchToolOverrides(scope, upstreamName, tool.originalName),
      fetchTokens().catch(() => ({
        entryTokens: [] as TokensResponse['entryTokens'],
      })),
    ])
      .then(([ovDetail, tokRes]) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setDetail(ovDetail);
        setLoadError(null);
        setTokens(tokRes.entryTokens || []);
        setScopeKey(defaultKey);
        syncFormForScope(ovDetail, defaultKey);
      })
      .catch((err: unknown) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        const msg = getErrorMessage(err);
        setLoadError(msg);
        appToast.error(translate('upstreams.override.loadFailed'), msg);
      })
      .finally(() => {
        if (mountedRef.current && seq === loadSeqRef.current) {
          setLoading(false);
        }
      });
  }, [open, scope, upstreamName, tool, retrySeq, syncFormForScope]);

  const { scopeType, scopeId } = useMemo(() => decodeScopeKey(scopeKey), [scopeKey]);
  const currentRecord = useMemo(
    () => findScopeRecord(detail, scopeType, scopeId),
    [detail, scopeType, scopeId],
  );

  // Compute fallback inherited placeholder text
  const inheritedPlaceholder = useMemo(() => {
    const upstreamDesc = detail?.upstream.description ?? tool?.description ?? '';
    const upstreamNameOnly = tool?.originalName || '';
    const defaultRec = detail?.scopes.default ?? null;

    if (scopeType === 'default') {
      return {
        alias: upstreamNameOnly,
        description: upstreamDesc || t('upstreams.override.descPlaceholderUpstream'),
      };
    }

    return {
      alias: defaultRec?.aliasSuffix || upstreamNameOnly,
      description:
        defaultRec?.description || upstreamDesc || t('upstreams.override.descPlaceholderInherit'),
    };
  }, [detail, tool, scopeType, t]);

  // Merge all selectable client options
  const clientOptions = useMemo(() => {
    const map = new Map<string, { id: string; label: string }>();
    const configuredIds = new Set((detail?.scopes.clients || []).map((r) => r.scopeId || ''));

    for (const tok of tokens) {
      if (tok.id === 'default') continue;
      const cid = resolveTokenVisibilityId(tok);
      if (!cid || map.has(cid)) continue;
      const base = formatVisibilityClientLabel(cid);
      map.set(cid, {
        id: cid,
        label: configuredIds.has(cid)
          ? t('upstreams.override.optionCustomized', { label: base })
          : base,
      });
    }
    for (const preset of PRESET_CLIENT_OPTIONS) {
      if (!map.has(preset.id)) {
        map.set(preset.id, {
          id: preset.id,
          label: configuredIds.has(preset.id)
            ? t('upstreams.override.optionCustomized', { label: preset.name })
            : preset.name,
        });
      }
    }
    for (const rec of detail?.scopes.clients || []) {
      const id = rec.scopeId || '';
      if (id && !map.has(id)) {
        map.set(id, {
          id,
          label: t('upstreams.override.optionCustomized', {
            label: formatVisibilityClientLabel(id),
          }),
        });
      }
    }
    return Array.from(map.values());
  }, [tokens, detail?.scopes.clients, t]);

  const localAliasError = validateToolAliasSuffix(aliasSuffix);
  const isDraftChanged = useMemo(() => {
    const savedAlias = (currentRecord?.aliasSuffix || '').trim();
    const savedDesc = (currentRecord?.description || '').trim();
    return aliasSuffix.trim() !== savedAlias || description.trim() !== savedDesc;
  }, [currentRecord, aliasSuffix, description]);

  // Trigger debounced backend estimate only when draft differs from saved record to avoid initial flicker
  useEffect(() => {
    if (!open || !tool || loading || !detail || !isDraftChanged) {
      setPreview(null);
      setPreviewPending(false);
      setPreviewLoading(false);
      return;
    }
    if (localAliasError) {
      setPreview(null);
      setPreviewPending(false);
      setPreviewLoading(false);
      return;
    }
    const seq = ++previewSeqRef.current;
    setPreviewPending(true);
    const timer = setTimeout(() => {
      setPreviewLoading(true);
      void previewToolOverride(scope, upstreamName, tool.originalName, {
        scopeType,
        scopeId,
        aliasSuffix: aliasSuffix.trim() ? aliasSuffix.trim() : null,
        description: description.trim() ? description.trim() : null,
      })
        .then((res) => {
          if (!mountedRef.current || seq !== previewSeqRef.current) return;
          setPreview(res);
        })
        .catch(() => {
          if (!mountedRef.current || seq !== previewSeqRef.current) return;
          setPreview(null);
        })
        .finally(() => {
          if (mountedRef.current && seq === previewSeqRef.current) {
            setPreviewLoading(false);
            setPreviewPending(false);
          }
        });
    }, 220);
    return () => clearTimeout(timer);
  }, [
    open,
    tool,
    loading,
    detail,
    isDraftChanged,
    scope,
    upstreamName,
    scopeType,
    scopeId,
    aliasSuffix,
    description,
    localAliasError,
  ]);

  const handleScopeChange = (nextKey: string) => {
    setScopeKey(nextKey);
    setClearConflictError(null);
    syncFormForScope(detail, nextKey);
  };

  const aliasBlockingError =
    localAliasError ||
    (preview && (!preview.valid || preview.conflict)
      ? preview.error || t('upstreams.override.aliasConflict')
      : null);
  const isPreviewChecking = previewPending || previewLoading;

  const handleSave = async () => {
    if (!tool || !detail || saveState === 'loading' || isPreviewChecking || aliasBlockingError) {
      return;
    }
    setClearConflictError(null);
    setSaveState('loading');
    try {
      await upsertToolOverride(scope, upstreamName, tool.originalName, {
        revision: detail?.revision,
        scopeType,
        scopeId,
        aliasSuffix: aliasSuffix.trim() ? aliasSuffix.trim() : null,
        description: description.trim() ? description.trim() : null,
      });
      if (!mountedRef.current) return;
      setSaveState('success');
      appToast.toolMutationSuccess(
        aliasSuffix.trim() || description.trim()
          ? t('upstreams.override.savedToast')
          : t('upstreams.override.clearedScopeToast'),
      );
      onSaved();
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        if (!mountedRef.current) return;
        onOpenChange(false);
      }, 240);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setSaveState('error');
      appToast.error(t('upstreams.override.saveFailedToast'), getErrorMessage(err));
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        if (mountedRef.current) setSaveState('idle');
      }, 1500);
    }
  };

  const handleClearScope = async () => {
    if (!tool || !detail || clearing) return;
    setClearConflictError(null);
    setClearing(true);
    try {
      await deleteToolOverride(scope, upstreamName, tool.originalName, {
        revision: detail?.revision,
        scopeType,
        scopeId,
      });
      if (!mountedRef.current) return;
      setConfirmClearOpen(false);
      appToast.toolMutationSuccess(t('upstreams.override.clearedCurrentToast'));
      onSaved();
      onOpenChange(false);
    } catch (err: unknown) {
      if (mountedRef.current) {
        const msg = getErrorMessage(err);
        if (err instanceof ApiError && err.status === 409) {
          setConfirmClearOpen(false);
          setClearConflictError(msg);
          appToast.error(t('upstreams.override.clearConflictToast'), msg);
        } else {
          appToast.error(t('upstreams.override.clearFailedToast'), msg);
        }
      }
    } finally {
      if (mountedRef.current) {
        setClearing(false);
      }
    }
  };

  const origTokens =
    detail?.upstream.estimatedTokens ?? tool?.originalEstimatedTokens ?? tool?.estimatedTokens ?? 0;
  const nextTokens =
    preview?.effective.estimatedTokens ?? detail?.effective.estimatedTokens ?? origTokens;
  const savedTokens = origTokens - nextTokens;
  const defaultConfigured = Boolean(detail?.scopes.default);
  const scopeDotClass = scopeType === 'default' ? 'bg-blue-500' : 'bg-violet-500';
  const upstreamOriginalDescription = detail?.upstream.description || tool?.description || '';

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex max-h-[85vh] w-[min(92vw,496px)] max-w-[496px] flex-col gap-0 overflow-visible p-0">
          <DialogHeader className="shrink-0 gap-0.5 border-b border-border px-5 py-4 pr-10">
            <DialogTitle className="truncate text-[0.9375rem] font-semibold leading-snug text-foreground">
              {t('upstreams.override.title')}
            </DialogTitle>
            {tool && (
              <p className="truncate font-mono text-[0.71875rem] leading-snug text-ink-3">
                {upstreamName}__{tool.originalName}
              </p>
            )}
            <DialogDescription className="sr-only">
              {t('upstreams.override.srDesc')}
            </DialogDescription>
          </DialogHeader>

          {loading ? (
            <div className="space-y-3 px-5 py-4">
              <div className="h-9 animate-pulse rounded-[8px] bg-card-subtle" />
              <div className="h-9 animate-pulse rounded-[8px] bg-card-subtle" />
              <div className="h-28 animate-pulse rounded-[8px] bg-card-subtle" />
            </div>
          ) : !detail ? (
            <div
              role="alert"
              className="flex flex-col items-center justify-center gap-3 px-5 py-10 text-center"
            >
              <p className="text-[0.8125rem] font-medium text-foreground">
                {t('upstreams.override.loadFailed')}
              </p>
              {loadError && (
                <p className="max-w-sm break-words text-[0.75rem] leading-relaxed text-ink-3">
                  {loadError}
                </p>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setRetrySeq((seq) => seq + 1)}
              >
                {t('common.retry')}
              </Button>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-4 px-5 py-4">
              <div className="relative z-20 shrink-0 space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <Label className="text-foreground">{t('upstreams.override.scopeLabel')}</Label>
                  <InfoTooltip
                    ariaLabel={t('upstreams.override.scopeTipAria')}
                    side="top"
                    content={t('upstreams.override.scopeTip')}
                  />
                </div>
                <Select value={scopeKey} onValueChange={handleScopeChange}>
                  <SelectTrigger className="h-9 rounded-[8px] border-border-strong bg-card px-2.5 text-[0.78125rem]">
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={cn('size-[6px] shrink-0 rounded-full', scopeDotClass)}
                      />
                      <SelectValue />
                    </span>
                  </SelectTrigger>
                  <SelectContent className="max-h-64 overflow-y-auto">
                    <SelectItem value="default:">
                      {defaultConfigured
                        ? t('upstreams.override.defaultOptionCustomized')
                        : t('upstreams.override.defaultOption')}
                    </SelectItem>
                    <div className="px-2 pt-2 pb-1 text-[0.65625rem] font-semibold text-ink-3 select-none">
                      {t('upstreams.override.clientsGroup')}
                    </div>
                    {clientOptions.map((c) => (
                      <SelectItem key={`client:${c.id}`} value={`client:${c.id}`}>
                        {c.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pr-0.5 pb-0.5">
                {clearConflictError && (
                  <div
                    role="alert"
                    className="rounded-[8px] border border-destructive/35 bg-destructive/[0.08] px-3 py-2 text-[0.71875rem] leading-relaxed text-destructive"
                  >
                    {t('upstreams.override.clearConflictAlert', { error: clearConflictError })}
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label className="text-foreground">{t('upstreams.override.aliasLabel')}</Label>
                  <div
                    className={cn(
                      'flex h-9 w-full items-center overflow-hidden rounded-[8px] border bg-card transition-colors focus-within:ring-2 focus-within:ring-ring/20',
                      aliasBlockingError
                        ? 'border-destructive focus-within:border-destructive'
                        : 'border-border-strong focus-within:border-ring/50',
                    )}
                  >
                    <span
                      title={t('upstreams.override.prefixLockedTip')}
                      className="flex h-full shrink-0 items-center border-r border-border bg-card-subtle px-2.5 font-mono text-[0.75rem] text-ink-2 select-none"
                    >
                      {upstreamName}__
                    </span>
                    <Input
                      value={aliasSuffix}
                      onChange={(e) => {
                        setAliasSuffix(e.target.value);
                        setClearConflictError(null);
                      }}
                      placeholder={t('upstreams.override.aliasPlaceholder', {
                        alias: inheritedPlaceholder.alias,
                      })}
                      className="h-full border-0 bg-transparent font-mono text-[0.78125rem] shadow-none placeholder:font-mono focus-visible:bg-transparent focus-visible:ring-0"
                    />
                  </div>
                  {aliasBlockingError && <FieldError message={aliasBlockingError} />}
                </div>

                <div className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Label className="text-foreground">{t('upstreams.override.descLabel')}</Label>
                    <div className="flex shrink-0 items-center gap-2 text-[0.71875rem]">
                      <span
                        title={`${formatTokensTooltip(origTokens, t('upstreams.override.origTokensPrefix'))}${t('upstreams.override.tokensCompareSep')}${formatTokensTooltip(nextTokens, t('upstreams.override.currTokensPrefix'))}`}
                        className={cn(
                          'inline-flex items-center gap-1 font-mono tabular-nums',
                          savedTokens > 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : savedTokens < 0
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-ink-3',
                        )}
                      >
                        <span>{formatTokensK(origTokens)}</span>
                        <span>→</span>
                        <span className={cn(savedTokens !== 0 && 'font-medium')}>
                          {formatTokensK(nextTokens)}
                        </span>
                      </span>
                      {upstreamOriginalDescription && (
                        <button
                          type="button"
                          onClick={() => {
                            const firstSentence = extractFirstSentence(
                              description.trim() || upstreamOriginalDescription,
                            );
                            if (firstSentence) {
                              setDescription(firstSentence);
                              setClearConflictError(null);
                            }
                          }}
                          className="rounded-[5px] px-1.5 py-0.5 text-[0.6875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                        >
                          {t('upstreams.override.firstSentenceOnly')}
                        </button>
                      )}
                      {description.trim().length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setDescription('');
                            setClearConflictError(null);
                          }}
                          className="rounded-[5px] px-1.5 py-0.5 text-[0.6875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                        >
                          {t('upstreams.override.restoreOriginal')}
                        </button>
                      )}
                      <button
                        type="button"
                        aria-expanded={upstreamExpanded}
                        onClick={() => setUpstreamExpanded((v) => !v)}
                        className="text-[0.6875rem] font-medium text-ink-2 underline decoration-border-strong underline-offset-2 transition-colors hover:text-foreground cursor-pointer"
                      >
                        {upstreamExpanded
                          ? t('upstreams.override.hideOriginal')
                          : t('upstreams.override.viewOriginal')}
                      </button>
                    </div>
                  </div>
                  <Textarea
                    rows={10}
                    value={description}
                    onChange={(e) => {
                      setDescription(e.target.value);
                      setClearConflictError(null);
                    }}
                    placeholder={inheritedPlaceholder.description}
                    className="block min-h-[12.5rem] w-full resize-y bg-card font-sans text-[0.8125rem] leading-relaxed"
                  />
                  <p className="text-[0.6875rem] text-ink-3">
                    {t('upstreams.override.emptyRestoresHint')}
                  </p>

                  {upstreamExpanded && (
                    <div className="mt-1 space-y-2 rounded-[8px] border border-border bg-card-subtle/75 p-2.5 text-[0.71875rem]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-ink-2">
                          {t('upstreams.override.upstreamDescTitle')}
                        </span>
                        <div className="flex items-center gap-2">
                          <span
                            title={formatTokensTooltip(
                              origTokens,
                              t('upstreams.override.origTokensPrefix'),
                            )}
                            className="font-mono text-[0.6875rem] tabular-nums text-ink-3"
                          >
                            {formatTokensK(origTokens)}
                          </span>
                          {upstreamOriginalDescription && (
                            <button
                              type="button"
                              onClick={() => setDescription(upstreamOriginalDescription)}
                              className="text-[0.6875rem] font-medium text-foreground underline underline-offset-2 transition-opacity hover:opacity-80 cursor-pointer"
                            >
                              {t('upstreams.override.fillToEdit')}
                            </button>
                          )}
                        </div>
                      </div>
                      <p className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words rounded-[6px] border border-border bg-card px-2.5 py-2 leading-relaxed text-ink-2">
                        {upstreamOriginalDescription || t('upstreams.override.noUpstreamDesc')}
                      </p>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          <div className="shrink-0 border-t border-border px-5 py-3.5">
            {freezeSessionTools && (
              <p className="mb-2 text-[0.6875rem] text-ink-3">{getCacheProtectionFooterHint()}</p>
            )}
            <DialogFooter className="flex items-center justify-between gap-2 sm:justify-between">
              <button
                type="button"
                disabled={loading || clearing || !currentRecord}
                onClick={() => setConfirmClearOpen(true)}
                className="text-[0.75rem] font-medium text-ink-3 transition-colors hover:text-destructive disabled:pointer-events-none disabled:opacity-45 cursor-pointer"
              >
                {t('common.resetDefault')}
              </button>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onOpenChange(false)}
                >
                  {t('common.cancel')}
                </Button>
                <StatefulButton
                  size="sm"
                  disabled={loading || !detail || isPreviewChecking || Boolean(aliasBlockingError)}
                  state={saveState}
                  loadingText={t('upstreams.override.saving')}
                  successText={t('upstreams.override.saved')}
                  errorText={t('common.retry')}
                  onClick={() => void handleSave()}
                >
                  {t('common.save')}
                </StatefulButton>
              </div>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmClearOpen}
        onOpenChange={setConfirmClearOpen}
        title={t('upstreams.override.confirmResetTitle')}
        description={t('upstreams.override.confirmResetDesc')}
        confirmText={t('common.resetDefault')}
        busyText={t('upstreams.override.clearing')}
        busy={clearing}
        onConfirm={handleClearScope}
      />
    </>
  );
}
