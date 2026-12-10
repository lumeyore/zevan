import { PushPin } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { formatTokensK, getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import {
  fetchPinRecommendations,
  type PinCandidateItem,
  type PinRecommendationsResponse,
  updatePinnedTools,
} from '@/lib/pinned-tools-api';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export interface PinBillSummary {
  checkedCount: number;
  coveredCalls: number;
  coveragePct: number | null;
  nextExposedTools: number;
  nextEstimatedTokens: number;
  exceedsExposedCap: boolean;
}

/** Compute live 3-cell bill metrics for the current candidate selection */
export function computePinBillSummary(
  data: PinRecommendationsResponse,
  checkedIds: ReadonlySet<string>,
): PinBillSummary {
  let checkedCount = 0;
  let checkedCalls30d = 0;
  let checkedTokens = 0;
  for (const item of data.candidates) {
    if (!checkedIds.has(item.toolId)) continue;
    checkedCount += 1;
    checkedCalls30d += item.calls30d;
    checkedTokens += item.estimatedTokens;
  }
  const coveredCalls = Math.min(
    data.totalCalls30d,
    data.baseAlwaysExposedCalls30d + checkedCalls30d,
  );
  const coveragePct =
    data.totalCalls30d > 0 ? Math.round((coveredCalls / data.totalCalls30d) * 100) : null;
  const nextExposedTools = data.baseExposedTools + checkedCount;
  const nextEstimatedTokens = data.baseEstimatedTokens + checkedTokens;
  return {
    checkedCount,
    coveredCalls,
    coveragePct,
    nextExposedTools,
    nextEstimatedTokens,
    exceedsExposedCap: nextExposedTools > data.maxExposedTools,
  };
}

/** Check whether pinning causes a large jump in projected initial context tokens */
export function isLargePinContextJump(baseTokens: number, projectedTokens: number): boolean {
  return (
    projectedTokens > baseTokens &&
    projectedTokens >= baseTokens * 2 &&
    projectedTokens - baseTokens >= 1500
  );
}

/** Strip redundant `<upstream>__` prefix for candidate row display while preserving full toolId in tooltip */
export function formatCandidateDisplayName(
  item: Pick<PinCandidateItem, 'toolId' | 'upstream' | 'toolName'>,
): string {
  const prefix = item.upstream ? `${item.upstream}__` : '';
  if (prefix && item.toolId.startsWith(prefix)) {
    const stripped = item.toolId.slice(prefix.length).trim();
    if (stripped) return stripped;
  }
  const cleanToolName = item.toolName?.trim();
  if (cleanToolName) {
    return prefix && cleanToolName.startsWith(prefix)
      ? cleanToolName.slice(prefix.length)
      : cleanToolName;
  }
  return item.toolId;
}

function areSelectionSetsEqual(a: ReadonlySet<string>, b: readonly string[]): boolean {
  if (a.size !== b.length) return false;
  for (const id of b) {
    if (!a.has(id)) return false;
  }
  return true;
}

export interface PinToolsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: string | null;
  projectName?: string;
  onSaved?: (pinnedTools: string[]) => void;
}

/** Modal dialog for reviewing 30-day tool frequency recommendations and pinning hot tools */
export function PinToolsDialog({
  open,
  onOpenChange,
  project,
  projectName,
  onSaved,
}: PinToolsDialogProps) {
  const { t, plural } = useI18n();
  const [data, setData] = useState<PinRecommendationsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadRecommendations = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetchPinRecommendations(project);
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setData(res);
      const currentPinnedSet = new Set(res.currentPinnedTools);
      const initialIds =
        res.currentPinnedTools.length > 0
          ? res.candidates
              .filter((c) => c.currentlyPinned || currentPinnedSet.has(c.toolId))
              .map((c) => c.toolId)
          : res.candidates.filter((c) => c.recommended).map((c) => c.toolId);
      setChecked(new Set(initialIds));
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setData(null);
      setLoadError(getErrorMessage(err, t('pinTools.dialog.loadFailed')));
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [project, t]);

  useEffect(() => {
    if (!open) return;
    setSaving(false);
    void loadRecommendations();
  }, [open, loadRecommendations]);

  const bill = useMemo(() => (data ? computePinBillSummary(data, checked) : null), [data, checked]);

  const recommendedIds = useMemo(
    () => (data ? data.candidates.filter((c) => c.recommended).map((c) => c.toolId) : []),
    [data],
  );

  const showApplyRecommended =
    recommendedIds.length > 0 && !areSelectionSetsEqual(checked, recommendedIds);
  const hasPersistedPins = (data?.currentPinnedTools.length ?? 0) > 0;
  const showUnselectAll = !hasPersistedPins && checked.size > 0;
  const hasCandidates = (data?.candidates.length ?? 0) > 0;

  const toggleCandidate = (toolId: string) => {
    if (saving) return;
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(toolId)) next.delete(toolId);
      else next.add(toolId);
      return next;
    });
  };

  const commitPins = async (nextPinnedTools: string[]) => {
    if (saving) return;
    setSaving(true);
    try {
      const res = await updatePinnedTools({ project, pinnedTools: nextPinnedTools });
      if (!mountedRef.current) return;
      if (res.pinnedTools.length > 0) {
        appToast.toolMutationSuccess(t('pinTools.toast.saved', { count: res.pinnedTools.length }));
      } else {
        appToast.toolMutationSuccess(t('pinTools.toast.cleared'));
      }
      onSaved?.(res.pinnedTools);
      onOpenChange(false);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      appToast.error(t('pinTools.toast.saveFailed'), getErrorMessage(err));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleSave = () => {
    if (!data || !hasCandidates) return;
    const candidateIds = new Set(data.candidates.map((c) => c.toolId));
    const ordered = data.candidates.filter((c) => checked.has(c.toolId)).map((c) => c.toolId);
    const preservedUnlisted = data.currentPinnedTools.filter((id) => !candidateIds.has(id));
    void commitPins([...ordered, ...preservedUnlisted]);
  };

  const handleClearPersisted = () => {
    if (saving || !hasPersistedPins) return;
    void commitPins([]);
  };

  const handleUnselectAll = () => {
    if (saving) return;
    setChecked(new Set());
  };

  const title = project
    ? t('pinTools.dialog.titleProject', { name: projectName?.trim() || project })
    : t('pinTools.dialog.titleGlobal');

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && saving) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="w-[min(94vw,40rem)] max-w-[40rem]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-1.5">
            <PushPin weight="fill" className="size-4 shrink-0 text-ink-2" />
            <span className="truncate">{title}</span>
          </DialogTitle>
          <DialogDescription>
            {t('pinTools.dialog.subtitle', {
              maxPins: data?.maxRecommendedPins ?? 15,
            })}
          </DialogDescription>
        </DialogHeader>

        {loading && !data ? (
          <div className="space-y-2.5 py-2">
            <div className="grid grid-cols-3 gap-2">
              <div className="h-14 animate-pulse rounded-[8px] bg-card-subtle" />
              <div className="h-14 animate-pulse rounded-[8px] bg-card-subtle" />
              <div className="h-14 animate-pulse rounded-[8px] bg-card-subtle" />
            </div>
            <div className="py-6 text-center text-[0.75rem] text-ink-3">
              {t('pinTools.dialog.loading')}
            </div>
          </div>
        ) : loadError ? (
          <div className="flex flex-col items-center justify-center gap-2.5 rounded-[8px] border border-border bg-card-subtle/40 px-4 py-8 text-center">
            <p className="text-[0.78125rem] text-destructive">{loadError}</p>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void loadRecommendations()}
            >
              {t('common.retry')}
            </Button>
          </div>
        ) : data && bill ? (
          <div className="space-y-3">
            <div className="grid grid-cols-3 divide-x divide-border overflow-hidden rounded-[8px] border border-border bg-card-subtle/60">
              <div className="px-3 py-2.5">
                <div className="text-[0.6875rem] text-ink-3">{t('pinTools.bill.coverage')}</div>
                <div className="mt-1 flex flex-wrap items-baseline gap-1.5 tabular-nums">
                  <span className="text-[0.9375rem] font-semibold text-foreground">
                    {bill.coveragePct !== null ? `${bill.coveragePct}%` : '—'}
                  </span>
                  {bill.coveragePct !== null && (
                    <span className="text-[0.6875rem] text-ink-3">
                      ({bill.coveredCalls} / {data.totalCalls30d})
                    </span>
                  )}
                </div>
              </div>

              <div className="px-3 py-2.5">
                <div className="text-[0.6875rem] text-ink-3">{t('pinTools.bill.exposed')}</div>
                <div className="mt-1 flex flex-wrap items-baseline gap-1 tabular-nums">
                  <span
                    className={cn(
                      'text-[0.9375rem] font-semibold',
                      bill.exceedsExposedCap
                        ? 'text-amber-700 dark:text-amber-300'
                        : 'text-foreground',
                    )}
                  >
                    {data.baseExposedTools} → {bill.nextExposedTools}
                  </span>
                  <span className="text-[0.6875rem] text-ink-3">/ {data.maxExposedTools}</span>
                </div>
              </div>

              <div className="px-3 py-2.5">
                <div className="text-[0.6875rem] text-ink-3">{t('pinTools.bill.context')}</div>
                <div className="mt-1 font-mono text-[0.875rem] font-semibold tabular-nums text-foreground">
                  {formatTokensK(data.baseEstimatedTokens)} →{' '}
                  <span
                    data-pin-projected-tokens=""
                    className={cn(
                      isLargePinContextJump(data.baseEstimatedTokens, bill.nextEstimatedTokens) &&
                        'text-amber-600 dark:text-amber-400',
                    )}
                  >
                    {formatTokensK(bill.nextEstimatedTokens)}
                  </span>
                </div>
              </div>
            </div>

            {data.candidates.length === 0 ? (
              <div className="rounded-[8px] border border-dashed border-border bg-card-subtle/40 px-4 py-10 text-center text-[0.78125rem] text-ink-3">
                {t('pinTools.dialog.empty')}
              </div>
            ) : (
              <div className="max-h-[19rem] divide-y divide-border overflow-y-auto rounded-[8px] border border-border bg-card pr-2">
                {data.candidates.map((item, idx) => {
                  const isChecked = checked.has(item.toolId);
                  const checkboxId = `zevan-pin-candidate-${idx}`;
                  return (
                    <label
                      key={item.toolId}
                      htmlFor={checkboxId}
                      className={cn(
                        'flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-[0.75rem] transition-colors select-none hover:bg-card-subtle/75',
                        isChecked && 'bg-card-subtle/50',
                      )}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <Checkbox
                          id={checkboxId}
                          checked={isChecked}
                          disabled={saving}
                          onCheckedChange={() => toggleCandidate(item.toolId)}
                          aria-label={item.toolId}
                        />
                        <span
                          title={item.toolId}
                          className="min-w-0 truncate font-mono text-[0.75rem] font-medium text-foreground"
                        >
                          {formatCandidateDisplayName(item)}
                        </span>
                        <span className="shrink-0 rounded-[5px] border border-border bg-card-subtle px-1.5 py-[1px] text-[0.65625rem] font-medium text-ink-2">
                          {item.upstream}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-2.5 tabular-nums">
                        <span className="text-[0.6875rem] tabular-nums text-ink-3">
                          {plural(
                            item.calls30d,
                            {
                              one: t('pinTools.row.calls30dOne'),
                              other: t('pinTools.row.calls30d'),
                            },
                            { count: item.calls30d },
                          )}
                        </span>
                        <span className="min-w-[4.25rem] text-right font-mono text-[0.6875rem] tabular-nums text-ink-2">
                          +{formatTokensK(item.estimatedTokens)}
                        </span>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}

        <DialogFooter className="flex-wrap items-center justify-between gap-2 pt-2">
          <div>
            {hasPersistedPins ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving || loading}
                onClick={handleClearPersisted}
                className="text-ink-2 hover:text-foreground"
              >
                {t('pinTools.actions.clear')}
              </Button>
            ) : showUnselectAll ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving || loading}
                onClick={handleUnselectAll}
                className="text-ink-2 hover:text-foreground"
              >
                {t('pinTools.actions.unselectAll')}
              </Button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {showApplyRecommended && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving || loading}
                onClick={() => setChecked(new Set(recommendedIds))}
              >
                {t('pinTools.actions.useRecommended')}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving || loading || !hasCandidates}
              onClick={handleSave}
              className="tabular-nums"
            >
              {saving
                ? t('pinTools.actions.saving')
                : t('pinTools.actions.save', { count: checked.size })}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
