import { useCallback, useEffect, useRef, useState } from 'react';
import { SkillDiffViewer } from '@/components/skills';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { getErrorMessage } from '@/lib/format';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { useI18n } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { runSkillTaskWithToast } from '@/lib/skill-boundary';
import {
  compareSkillDrift,
  type DriftResolutionDto,
  resolveSkillDrift,
  type SkillDriftDiffResponse,
  type SkillSummaryDto,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { parseUnifiedDiffToLines } from './skill-helpers';

const SUB_BOX_CLS = 'rounded-[8px] border border-border bg-card-subtle';
const MUTED_CENTER_CLS = 'text-center text-[0.78125rem] text-ink-3';

export interface SkillVersionCompareModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetPath: string;
  targetName: string;
  librarySkillId: string;
  librarySkillName: string;
  libraryVariantNote?: string | null;
  onResolved?: (skill: SkillSummaryDto | null) => void;
}

/** Side-by-side drift inspection and resolution modal between a library skill and an external directory. */
export function SkillVersionCompareModal({
  open,
  onOpenChange,
  targetPath,
  targetName,
  librarySkillId,
  librarySkillName,
  libraryVariantNote,
  onResolved,
}: SkillVersionCompareModalProps) {
  const { t } = useI18n();
  const [loading, setLoading] = useState(false);
  const [resolving, setResolving] = useState<DriftResolutionDto | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<SkillDriftDiffResponse | null>(null);
  const [variantNote, setVariantNote] = useState('');

  const isMounted = useIsMounted();
  const seqRef = useRef(0);

  const loadComparison = useCallback(async () => {
    if (!targetPath || !librarySkillId) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await compareSkillDrift({ targetPath, librarySkillId });
      if (!isMounted() || seq !== seqRef.current) return;
      setDiffData(res);
    } catch (err) {
      if (!isMounted() || seq !== seqRef.current) return;
      setLoadError(getErrorMessage(err));
    } finally {
      if (isMounted() && seq === seqRef.current) {
        setLoading(false);
      }
    }
  }, [isMounted, librarySkillId, targetPath]);

  useEffect(() => {
    if (!open) return;
    setVariantNote(targetName || '');
    void loadComparison();
  }, [open, targetName, loadComparison]);

  const handleResolve = async (resolution: DriftResolutionDto) => {
    if (resolving) return;
    const toastKey: Record<
      DriftResolutionDto,
      | 'skills.drift.resolvedLibraryWins'
      | 'skills.drift.resolvedWriteback'
      | 'skills.drift.resolvedSeparate'
    > = {
      library_wins: 'skills.drift.resolvedLibraryWins',
      target_wins_writeback: 'skills.drift.resolvedWriteback',
      keep_separate: 'skills.drift.resolvedSeparate',
    };
    await runSkillTaskWithToast(
      t('skills.library.actionFailed'),
      async () => {
        const res = await resolveSkillDrift({
          targetPath,
          librarySkillId,
          resolution,
          variantNote: resolution === 'keep_separate' ? variantNote.trim() || null : null,
        });
        clearPageCache('skills:');
        appToast.success(t(toastKey[resolution]));
        onOpenChange(false);
        onResolved?.(res.skill ?? null);
      },
      (busy) => setResolving(busy ? resolution : null),
    );
  };

  const actionsDisabled = resolving !== null || loading || !diffData || Boolean(loadError);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-skill-drift-modal="true" className="max-w-2xl max-h-[88vh]">
        <DialogHeader>
          <DialogTitle>{t('skills.drift.title', { name: librarySkillName })}</DialogTitle>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
          {loading ? (
            <div className={`py-10 ${MUTED_CENTER_CLS}`}>{t('skills.drift.loading')}</div>
          ) : loadError ? (
            <div className="space-y-3 py-8 text-center">
              <p className="text-[0.8125rem] text-destructive">{loadError}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadComparison()}
              >
                {t('common.retry')}
              </Button>
            </div>
          ) : diffData ? (
            <>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {[
                  {
                    title: t('skills.drift.libraryCard'),
                    hash: diffData.libraryHash.slice(0, 8),
                    sub: libraryVariantNote?.trim()
                      ? `${librarySkillName} · ${libraryVariantNote.trim()}`
                      : librarySkillName,
                    mono: false,
                  },
                  {
                    title: t('skills.drift.targetCard'),
                    hash: diffData.targetHash.slice(0, 8),
                    sub: diffData.targetPath,
                    mono: true,
                  },
                ].map((card) => (
                  <div key={card.title} className={`${SUB_BOX_CLS}/60 px-3 py-2.5`}>
                    <div className="flex items-center justify-between gap-2 text-[0.78125rem] font-semibold text-foreground">
                      <span>{card.title}</span>
                      <span className="font-mono text-[0.6875rem] text-ink-3">{card.hash}</span>
                    </div>
                    <div
                      className={`mt-1 truncate text-ink-2 ${card.mono ? 'font-mono text-[0.6875rem] text-ink-3' : 'text-[0.75rem]'}`}
                    >
                      {card.sub}
                    </div>
                  </div>
                ))}
              </div>

              {diffData.diffs.length === 0 ? (
                <div className={`${SUB_BOX_CLS} px-4 py-8 ${MUTED_CENTER_CLS}`}>
                  {t('skills.diff.identical')}
                </div>
              ) : (
                <div className="space-y-2.5">
                  {diffData.diffs.map((fileDiff) => (
                    <SkillDiffViewer
                      key={fileDiff.relPath}
                      filePath={fileDiff.relPath}
                      oldLabel={t('skills.drift.libraryCard')}
                      newLabel={targetName}
                      lines={parseUnifiedDiffToLines(fileDiff.unifiedDiff)}
                    />
                  ))}
                </div>
              )}

              <div className="space-y-1">
                <Label htmlFor="drift-variant-note">{t('skills.drift.variantNoteLabel')}</Label>
                <Input
                  id="drift-variant-note"
                  value={variantNote}
                  placeholder={t('skills.detail.notePlaceholder')}
                  onChange={(e) => setVariantNote(e.target.value)}
                  className="h-7.5 text-[0.75rem]"
                />
              </div>
            </>
          ) : null}
        </div>

        <DialogFooter className="flex-wrap justify-between gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={actionsDisabled}
            data-drift-resolve="keep_separate"
            onClick={() => void handleResolve('keep_separate')}
          >
            {t('skills.drift.keepSeparateBtn')}
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                ['outline', 'target_wins_writeback', 'skills.drift.writebackBtn'],
                [undefined, 'library_wins', 'skills.drift.libraryWinsBtn'],
              ] as const
            ).map(([variant, resKey, labelKey]) => (
              <Button
                key={resKey}
                type="button"
                variant={variant}
                size="sm"
                disabled={actionsDisabled}
                data-drift-resolve={resKey}
                onClick={() => void handleResolve(resKey)}
              >
                {t(labelKey)}
              </Button>
            ))}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
