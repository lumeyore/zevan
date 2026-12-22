import { Info, WarningCircle } from '@phosphor-icons/react';
import { useEffect, useId, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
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
import { clearPageCache } from '@/lib/page-cache';
import { useOptionalSkillBatchJobs } from '@/lib/skill-batch-jobs';
import {
  type AdoptGroupActionDto,
  adoptSkills,
  installSkill,
  type ScannedInstalledEntryDto,
  type SkillSummaryDto,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { groupAdoptCandidates } from './local-skill-actions';
import { isEntryConflict, resolveEntryLinkTarget, resolveEntryTitle } from './local-skills-helpers';

export type ConflictAdoptStrategy = 'pick_source' | 'keep_separate';
const ADOPT_BADGE_CLS = 'rounded-[5px] shrink-0';
const AMBER_NOTE_CLS =
  'rounded-[8px] border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[0.75rem] leading-snug text-amber-800 dark:border-amber-400/25 dark:bg-amber-500/14 dark:text-amber-300';

export interface BatchAdoptCandidate {
  /** Discovered local skill folder entry to adopt into the central library. */
  entry: ScannedInstalledEntryDto;
  /** Human-readable client or directory name shown as the adoption source. */
  sourceName: string;
}

export interface BatchAdoptModalProps {
  /** Whether the adoption dialog is open */
  open: boolean;
  /** Dialog open state transition handler */
  onOpenChange: (open: boolean) => void;
  /** One or more unimported local skills selected for library adoption */
  candidates: readonly BatchAdoptCandidate[];
  /** Skill names skipped due to differing local versions */
  skippedConflictNames?: readonly string[];
  /** Initial state of the replace-original-with-symlink checkbox when opened */
  defaultReplaceWithLink?: boolean;
  /** Optional group key when invoked from a grouped local section header */
  groupKey?: string;
  /** Optional group title shown in the background progress card */
  groupTitle?: string;
  /** Called immediately after enqueuing a background batch adopt job */
  onEnqueued?: () => void;
  /** Called with newly adopted skill summaries after inline `adoptSkills` succeeds */
  onAdopted?: (adopted: SkillSummaryDto[]) => void;
}

/** Modal for single or deduplicated batch adoption of local skills into the central Skill Library */
export function BatchAdoptModal({
  open,
  onOpenChange,
  candidates,
  skippedConflictNames = [],
  defaultReplaceWithLink = false,
  groupKey,
  groupTitle,
  onEnqueued,
  onAdopted,
}: BatchAdoptModalProps) {
  const { t } = useI18n();
  const batchJobs = useOptionalSkillBatchJobs();
  const replaceLinkId = useId();
  const [replaceOriginalWithLink, setReplaceOriginalWithLink] = useState(defaultReplaceWithLink);
  const [conflictStrategies, setConflictStrategies] = useState<
    Record<string, ConflictAdoptStrategy>
  >({});
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setReplaceOriginalWithLink(defaultReplaceWithLink);
      setConflictStrategies({});
      setSubmitting(false);
      setErrorMsg(null);
    }
  }, [defaultReplaceWithLink, open]);

  const dedupGroups = useMemo(() => groupAdoptCandidates(candidates), [candidates]);

  const conflictGroups = useMemo(
    () => dedupGroups.filter((group) => isEntryConflict(group.primary.entry)),
    [dedupGroups],
  );

  const sourceSummary = useMemo(() => {
    const unique = Array.from(new Set(candidates.map((item) => item.sourceName).filter(Boolean)));
    return unique.join(', ');
  }, [candidates]);

  const selectedCount = candidates.length;
  const uniqueCount = dedupGroups.length;
  const hasMergedDuplicates = selectedCount > uniqueCount;
  const isSingleSelected = selectedCount === 1;
  const linkedCandidateCount = candidates.filter((item) =>
    Boolean(resolveEntryLinkTarget(item.entry)),
  ).length;
  const firstCandidate = dedupGroups[0]?.primary;

  const setStrategyForKey = (groupKey: string, strategy: ConflictAdoptStrategy) => {
    setConflictStrategies((prev) => ({ ...prev, [groupKey]: strategy }));
  };

  const handleConfirm = async () => {
    if (dedupGroups.length === 0 || submitting) return;
    const buildActionForGroup = (group: (typeof dedupGroups)[number]): AdoptGroupActionDto => {
      const item = group.primary;
      const hasConflict = isEntryConflict(item.entry);
      const strategy: ConflictAdoptStrategy = hasConflict
        ? (conflictStrategies[group.key] ?? 'pick_source')
        : 'pick_source';

      if (strategy === 'keep_separate') {
        return {
          strategy: 'keep_separate',
          dirName: item.entry.dirName,
          items: [
            {
              path: item.entry.path,
              variantNote: item.sourceName || null,
              replaceOriginalWithLink,
            },
          ],
        };
      }

      return {
        strategy: 'pick_source',
        dirName: item.entry.dirName,
        chosenPath: item.entry.path,
        variantNote: null,
        syncOthers: false,
        replaceOriginalWithLink,
      };
    };

    if (batchJobs) {
      const replaceLinks = replaceOriginalWithLink;
      const itemsSnapshot = dedupGroups.map((group) => ({
        dirName: group.primary.entry.dirName,
        action: buildActionForGroup(group),
        duplicates: group.items.slice(1).map((dup) => ({
          targetKind: dup.entry.targetKind || 'client',
          targetId: dup.entry.targetId,
          targetClientId: dup.entry.targetClientId || null,
        })),
      }));
      const title = groupTitle
        ? t('skills.batch.jobTitleAdopt', { group: groupTitle })
        : t('skills.batch.jobTitleAdoptBulk');
      onOpenChange(false);
      onEnqueued?.();
      batchJobs.enqueueSkillBatchJob({
        kind: 'adopt',
        groupKey,
        title,
        targetLabel: sourceSummary || undefined,
        items: itemsSnapshot,
        getItemName: (item) => item.dirName,
        bumpSkillCountOnOk: true,
        runItem: async (unit) => {
          const res = await adoptSkills({ actions: [unit.action] });
          const adoptedSkill = res.adopted?.[0];
          if (replaceLinks && adoptedSkill && unit.duplicates.length > 0) {
            const extraLinks = unit.duplicates
              .filter((dup) => dup.targetKind !== 'project')
              .map((dup) =>
                installSkill(adoptedSkill.id, {
                  targetKind: dup.targetKind,
                  targetId: dup.targetId,
                  targetClientId: dup.targetClientId,
                  mode: 'link',
                  forceOverwrite: true,
                }),
              );
            if (extraLinks.length > 0) {
              await Promise.allSettled(extraLinks);
            }
          }
          return { status: 'ok', addedCount: res.adopted?.length || 1 };
        },
      });
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);

    const actions: AdoptGroupActionDto[] = dedupGroups.map(buildActionForGroup);

    try {
      const res = await adoptSkills({ actions });
      if (replaceOriginalWithLink && res.adopted.length > 0) {
        const extraLinks: Promise<unknown>[] = [];
        dedupGroups.forEach((group, idx) => {
          if (group.items.length <= 1) return;
          const adoptedSkill =
            res.adopted[idx] ??
            res.adopted.find(
              (s) => s.dirName.toLowerCase() === group.primary.entry.dirName.toLowerCase(),
            );
          if (!adoptedSkill) return;
          for (const duplicate of group.items.slice(1)) {
            if (duplicate.entry.targetKind === 'project') continue;
            extraLinks.push(
              installSkill(adoptedSkill.id, {
                targetKind: duplicate.entry.targetKind || 'client',
                targetId: duplicate.entry.targetId,
                targetClientId: duplicate.entry.targetClientId || null,
                mode: 'link',
                forceOverwrite: true,
              }),
            );
          }
        });
        if (extraLinks.length > 0) {
          await Promise.allSettled(extraLinks);
        }
      }
      clearPageCache('skills:');
      const adoptedCount = res.adopted.length;
      appToast.success(
        adoptedCount === 1 && res.adopted[0]
          ? t('skills.local.adoptToastSuccessSingle', {
              name: res.adopted[0].dirName,
            })
          : t('skills.local.adoptToastSuccessBatch', { count: adoptedCount }),
      );
      onOpenChange(false);
      onAdopted?.(res.adopted);
    } catch (err: unknown) {
      setErrorMsg(getErrorMessage(err, t('common.operationFailed')));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && submitting) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent data-batch-adopt-modal="true" className="max-w-[30rem]">
        <DialogHeader>
          <DialogTitle>
            {uniqueCount === 1 && firstCandidate
              ? t('skills.local.adoptTitleSingle', {
                  name: resolveEntryTitle(firstCandidate.entry),
                })
              : t('skills.local.adoptTitleBatch', { count: uniqueCount })}
          </DialogTitle>
          <DialogDescription>
            {t('skills.local.adoptSubtitle', {
              source: sourceSummary || t('common.unknownSource'),
            })}
          </DialogDescription>
        </DialogHeader>

        {hasMergedDuplicates ? (
          <div
            role="note"
            data-adopt-dedup-note="true"
            className="flex items-start gap-2 rounded-[8px] border border-border bg-card-subtle px-3 py-2 text-[0.75rem] leading-snug text-ink-2"
          >
            <Info className="mt-0.5 size-3.5 shrink-0 text-ink-2" />
            <span>
              {t('skills.local.bulkDedupNote', {
                selected: selectedCount,
                unique: uniqueCount,
              })}
            </span>
          </div>
        ) : null}

        {skippedConflictNames.length > 0 ? (
          <div
            role="note"
            data-adopt-skipped-conflicts="true"
            className={`flex items-start gap-2 ${AMBER_NOTE_CLS}`}
          >
            <WarningCircle className="mt-0.5 size-3.5 shrink-0" weight="fill" />
            <span>
              {t('skills.local.batchMigrateConflictSkipped', {
                count: skippedConflictNames.length,
                names: skippedConflictNames.join(', '),
              })}
            </span>
          </div>
        ) : null}

        <div className="max-h-56 divide-y divide-border overflow-y-auto rounded-[8px] border border-border bg-card">
          {dedupGroups.map((group) => {
            const item = group.primary;
            const hasConflict = isEntryConflict(item.entry);
            const strategy = conflictStrategies[group.key] ?? 'pick_source';
            const title = resolveEntryTitle(item.entry);
            const linkTarget = resolveEntryLinkTarget(item.entry);
            const groupSources = Array.from(
              new Set(group.items.map((c) => c.sourceName).filter(Boolean)),
            );

            return (
              <div
                key={group.key}
                data-adopt-candidate-row={item.entry.dirName}
                className="flex flex-col gap-2 px-3 py-2.5"
              >
                <div className="flex items-start justify-between gap-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[0.8125rem] font-medium text-foreground">
                        {title}
                      </span>
                      {groupSources.map((src) => (
                        <Badge key={src} variant="secondary" className={ADOPT_BADGE_CLS}>
                          {src}
                        </Badge>
                      ))}
                    </div>
                    {item.entry.description ? (
                      <p className="mt-0.5 truncate text-[0.71875rem] text-ink-3">
                        {item.entry.description}
                      </p>
                    ) : null}
                    {linkTarget ? (
                      <p
                        className="mt-0.5 truncate font-mono text-[0.71875rem] text-ink-3"
                        data-adopt-link-target={linkTarget}
                        title={linkTarget}
                      >
                        {t('skills.local.pointsToTarget', { target: linkTarget })}
                      </p>
                    ) : null}
                  </div>
                  <Badge variant={hasConflict ? 'warning' : 'outline'} className={ADOPT_BADGE_CLS}>
                    {t(
                      hasConflict
                        ? 'skills.common.differentVersion'
                        : 'skills.local.adoptDirectTag',
                    )}
                  </Badge>
                </div>

                {hasConflict ? (
                  <div className="inline-flex self-start rounded-[7px] border border-border bg-card-subtle p-0.5">
                    {(
                      [
                        ['pick_source', t('skills.local.adoptStrategyPickSource')],
                        ['keep_separate', t('skills.local.adoptStrategyKeepSeparate')],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        disabled={submitting}
                        data-adopt-strategy={id}
                        onClick={() => setStrategyForKey(group.key, id)}
                        className={cn(
                          'rounded-[5px] px-2 py-0.5 text-[0.71875rem] font-medium transition-colors cursor-pointer',
                          strategy === id
                            ? 'bg-card text-foreground'
                            : 'text-ink-2 hover:text-foreground',
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        {conflictGroups.length > 0 ? (
          <div
            role="note"
            data-adopt-conflict-banner="true"
            className={`flex items-start gap-2 ${AMBER_NOTE_CLS}`}
          >
            <WarningCircle className="mt-0.5 size-3.5 shrink-0" weight="fill" />
            <span>
              {t('skills.local.adoptConflictBanner', {
                names: conflictGroups.map((g) => resolveEntryTitle(g.primary.entry)).join(', '),
              })}
            </span>
          </div>
        ) : null}

        <div className="flex items-start gap-2.5">
          <Checkbox
            id={replaceLinkId}
            checked={replaceOriginalWithLink}
            disabled={submitting}
            data-adopt-replace-link="true"
            onCheckedChange={(checked) => setReplaceOriginalWithLink(checked === true)}
            className="mt-0.5"
          />
          <label
            htmlFor={replaceLinkId}
            className="cursor-pointer text-[0.78125rem] leading-snug text-ink-2 select-none"
          >
            {isSingleSelected
              ? t('skills.local.adoptReplaceLinkSingle')
              : t('skills.local.adoptReplaceLinkBatch', { count: selectedCount })}
          </label>
        </div>
        {replaceOriginalWithLink && linkedCandidateCount > 0 ? (
          <div data-adopt-link-warning="true" className={AMBER_NOTE_CLS}>
            {t('skills.local.adoptLinkTargetWarn', { count: linkedCandidateCount })}
          </div>
        ) : null}

        <FieldError message={errorMsg} />

        <DialogFooter className="flex-wrap">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={submitting || uniqueCount === 0}
            data-adopt-submit="true"
            onClick={() => void handleConfirm()}
          >
            {submitting
              ? t('common.processing')
              : isSingleSelected
                ? t('skills.common.adoptToLibrary')
                : t('skills.common.adoptToLibraryCount', { count: uniqueCount })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
