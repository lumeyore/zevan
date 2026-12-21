import { useEffect, useState } from 'react';
import { SkillDiffViewer } from '@/components/skills';
import type { SkillDiffLineInput } from '@/components/skills/types';
import { Button } from '@/components/ui/button';
import { FieldError } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { compareSkillDirs, type SkillSemanticCompareResponse } from '@/lib/skills-api';
import { LocalClientGlyph } from './LocalClientGlyph';
import type { AggregatedSkillLocation } from './local-skill-aggregation';
import { formatLocalUpdatedAt } from './local-skills-helpers';

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parseUnifiedDiff(unifiedDiff: string): SkillDiffLineInput[] {
  const result: SkillDiffLineInput[] = [];
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;

  for (const rawLine of unifiedDiff.split('\n')) {
    const hunkMatch = HUNK_HEADER_RE.exec(rawLine);
    if (hunkMatch) {
      inHunk = true;
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[2]);
      continue;
    }
    if (!inHunk) continue;
    if (rawLine.startsWith('+')) {
      result.push({ kind: 'add', newLine, text: rawLine.slice(1) });
      newLine += 1;
    } else if (rawLine.startsWith('-')) {
      result.push({ kind: 'del', oldLine, text: rawLine.slice(1) });
      oldLine += 1;
    } else if (rawLine.startsWith('\\')) {
    } else {
      result.push({
        kind: 'ctx',
        oldLine,
        newLine,
        text: rawLine.startsWith(' ') ? rawLine.slice(1) : rawLine,
      });
      oldLine += 1;
      newLine += 1;
    }
  }
  return result;
}

export interface LocalCompareBranchesTarget {
  /** Skill title displayed in modal header */
  title: string;
  /** Left branch location being compared */
  left: AggregatedSkillLocation;
  /** Right branch location being compared */
  right: AggregatedSkillLocation;
}

export interface LocalCompareBranchesModalProps {
  /** Whether the local branch comparison modal is open */
  open: boolean;
  /** Dialog open state handler */
  onOpenChange: (open: boolean) => void;
  /** Two differing local locations to diff semantically */
  target: LocalCompareBranchesTarget | null;
  /** Imports a selected branch location into the central library */
  onImportLocation?: (loc: AggregatedSkillLocation) => Promise<void> | void;
}

/** Side-by-side semantic comparison dialog for two differing unmanaged local skill directories */
export function LocalCompareBranchesModal({
  open,
  onOpenChange,
  target,
  onImportLocation,
}: LocalCompareBranchesModalProps) {
  const { t, locale } = useI18n();
  const [loading, setLoading] = useState(false);
  const [importingSide, setImportingSide] = useState<'left' | 'right' | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<SkillSemanticCompareResponse | null>(null);

  useEffect(() => {
    if (!open || !target) return;
    const controller = new AbortController();
    setLoading(true);
    setErrorMsg(null);
    setDiffData(null);

    compareSkillDirs(
      { leftPath: target.left.entry.path, rightPath: target.right.entry.path },
      controller.signal,
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          setDiffData(res);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setErrorMsg(getErrorMessage(err, t('common.operationFailed')));
          setLoading(false);
        }
      });

    return () => controller.abort();
  }, [open, t, target]);

  const handleImport = async (side: 'left' | 'right') => {
    if (!target || !onImportLocation || importingSide) return;
    setImportingSide(side);
    try {
      await onImportLocation(side === 'left' ? target.left : target.right);
      onOpenChange(false);
    } catch (err: unknown) {
      setErrorMsg(getErrorMessage(err, t('common.operationFailed')));
    } finally {
      setImportingSide(null);
    }
  };

  const fileDiffs =
    diffData && diffData.contentDiffs.length > 0
      ? diffData.contentDiffs
      : (diffData?.metadataOnlyDiffs ?? []);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && importingSide) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent data-local-compare-branches-modal="true" className="max-w-[44rem]">
        <DialogHeader>
          <DialogTitle>
            {t('skills.local.compareVersionsBtn')} · {target?.title ?? ''}
          </DialogTitle>
          <DialogDescription>
            {target ? `${target.left.clientLabel} ↔ ${target.right.clientLabel}` : ''}
          </DialogDescription>
        </DialogHeader>

        {target ? (
          <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-0.5">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {(
                [
                  ['left', target.left],
                  ['right', target.right],
                ] as const
              ).map(([side, loc]) => {
                const updated = formatLocalUpdatedAt(loc.entry, locale);
                return (
                  <div
                    key={`${side}-${loc.entry.path}`}
                    data-compare-branch-card={side}
                    className="rounded-[8px] border border-border bg-card-subtle/60 px-3 py-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5 text-[0.78125rem] font-medium text-foreground">
                        <LocalClientGlyph client={loc.client} size={16} />
                        <span className="truncate">{loc.clientLabel}</span>
                      </span>
                      {updated ? (
                        <span className="shrink-0 font-mono text-[0.6875rem] tabular-nums text-ink-3">
                          {updated}
                        </span>
                      ) : null}
                    </div>
                    <div
                      className="mt-1 truncate font-mono text-[0.6875rem] text-ink-3"
                      title={loc.entry.path}
                    >
                      {loc.entry.path}
                    </div>
                    {onImportLocation ? (
                      <div className="mt-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={loading || importingSide !== null}
                          data-compare-import-side={side}
                          onClick={() => void handleImport(side)}
                        >
                          {t('skills.local.importThisVersion')}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>

            {loading ? (
              <div className="rounded-[8px] border border-border bg-card-subtle/50 px-4 py-8 text-center text-[0.78125rem] text-ink-3">
                {t('skills.drift.loading')}
              </div>
            ) : errorMsg ? (
              <FieldError message={errorMsg} />
            ) : fileDiffs.length === 0 ? (
              <div className="rounded-[8px] border border-border bg-card-subtle/50 px-4 py-8 text-center text-[0.78125rem] text-ink-3">
                {t('skills.diff.identical')}
              </div>
            ) : (
              <div className="space-y-2.5">
                {fileDiffs.map((fileDiff) => (
                  <SkillDiffViewer
                    key={fileDiff.relPath}
                    filePath={fileDiff.relPath}
                    oldLabel={target.left.clientLabel}
                    newLabel={target.right.clientLabel}
                    lines={parseUnifiedDiff(fileDiff.unifiedDiff)}
                  />
                ))}
              </div>
            )}
          </div>
        ) : null}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={importingSide !== null}
            onClick={() => onOpenChange(false)}
          >
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
