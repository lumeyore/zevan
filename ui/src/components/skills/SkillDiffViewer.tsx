import { Fragment, useMemo, useState } from 'react';
import type { SkillDiffLineInput } from '@/components/skills/types';
import { useI18n } from '@/lib/i18n';
import { buildFoldedDiffBlocks, computeLineDiff, type DiffLineRow } from '@/lib/snapshot-diff';
import { cn } from '@/lib/utils';

export interface SkillDiffViewerProps {
  /** Optional relative file path displayed in the header bar. */
  filePath?: string | null;
  /** Label describing the original / left source version. */
  oldLabel?: string;
  /** Label describing the incoming / right target version. */
  newLabel?: string;
  /** Original file content used when computing diffs client-side. */
  oldText?: string;
  /** Target file content used when computing diffs client-side. */
  newText?: string;
  /** Optional precomputed unified diff lines overriding `oldText` and `newText`. */
  lines?: readonly SkillDiffLineInput[];
  /** Display original and target line-number gutters. Defaults to `true`. */
  showLineNumbers?: boolean;
  /** Collapse unchanged runs longer than surrounding context. Defaults to `true`. */
  collapseUnchanged?: boolean;
  /** Number of unchanged context lines preserved around hunks. Defaults to `3`. */
  contextLines?: number;
  /** Extra classes on the outer viewer container. */
  className?: string;
}

function normalizePrecomputedRows(lines: readonly SkillDiffLineInput[]): {
  rows: DiffLineRow[];
  added: number;
  removed: number;
} {
  let oldCursor = 0;
  let newCursor = 0;
  let added = 0;
  let removed = 0;
  const rows: DiffLineRow[] = [];

  for (const item of lines) {
    const isAdd = item.kind === 'add';
    const isDel = item.kind === 'del';
    if (!isAdd) oldCursor = item.oldLine ?? oldCursor + 1;
    if (!isDel) newCursor = item.newLine ?? newCursor + 1;
    if (isAdd) added += 1;
    else if (isDel) removed += 1;
    rows.push({
      type: item.kind,
      oldLine: isAdd ? null : oldCursor,
      newLine: isDel ? null : newCursor,
      text: item.text,
    });
  }

  return { rows, added, removed };
}

const DIFF_ROW_TONES = {
  add: {
    sign: '+',
    gutter: 'bg-emerald-500/18 text-emerald-800 dark:bg-emerald-500/22 dark:text-emerald-300',
    body: 'bg-emerald-500/[0.08] text-emerald-950 dark:bg-emerald-500/[0.13] dark:text-emerald-200',
  },
  del: {
    sign: '-',
    gutter: 'bg-rose-500/16 text-rose-800 dark:bg-rose-500/22 dark:text-rose-300',
    body: 'bg-rose-500/[0.08] text-rose-950 dark:bg-rose-500/[0.13] dark:text-rose-200',
  },
  ctx: {
    sign: ' ',
    gutter: 'bg-card-subtle text-ink-3',
    body: 'text-foreground/90',
  },
} as const;

/** Monospace unified line-diff viewer with light/dark semantic tokens and collapsible context. */
export function SkillDiffViewer({
  filePath,
  oldLabel,
  newLabel,
  oldText = '',
  newText = '',
  lines,
  showLineNumbers = true,
  collapseUnchanged = true,
  contextLines = 3,
  className,
}: SkillDiffViewerProps) {
  const { t, plural } = useI18n();
  const [expandedFolds, setExpandedFolds] = useState<Record<string, boolean>>({});

  const diffResult = useMemo(() => {
    if (lines) {
      return normalizePrecomputedRows(lines);
    }
    return computeLineDiff(oldText, newText);
  }, [lines, newText, oldText]);

  const blocks = useMemo(() => {
    if (!collapseUnchanged) {
      return diffResult.rows.map((row) => ({ kind: 'line' as const, row }));
    }
    return buildFoldedDiffBlocks(diffResult.rows, contextLines);
  }, [collapseUnchanged, contextLines, diffResult.rows]);

  const toggleFold = (foldId: string) => {
    setExpandedFolds((prev) => ({
      ...prev,
      [foldId]: !prev[foldId],
    }));
  };

  const hasChanges = diffResult.added > 0 || diffResult.removed > 0;
  const colCount = showLineNumbers ? 4 : 2;

  const renderDiffRow = (row: DiffLineRow, key: string) => {
    const { sign, gutter: gutterTone, body: bodyTone } = DIFF_ROW_TONES[row.type];

    return (
      <tr key={key} data-diff-line={row.type}>
        {showLineNumbers
          ? (
              [
                ['old', row.oldLine],
                ['new', row.newLine],
              ] as const
            ).map(([col, lineNum]) => (
              <td
                key={col}
                className={cn(
                  'w-[42px] select-none border-r border-border px-1.5 text-right text-[0.6875rem] tabular-nums',
                  gutterTone,
                )}
              >
                {lineNum ?? ''}
              </td>
            ))
          : null}
        <td
          className={cn('w-[22px] select-none text-center font-mono text-[0.71875rem]', bodyTone)}
        >
          {sign}
        </td>
        <td
          className={cn(
            'px-2 pr-4 font-mono text-[0.75rem] leading-[1.55] whitespace-pre',
            bodyTone,
          )}
        >
          {row.text}
        </td>
      </tr>
    );
  };

  return (
    <div
      data-skill-diff-viewer="true"
      className={cn(
        'flex flex-col overflow-hidden rounded-[10px] border border-border bg-card',
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card-subtle px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {filePath ? (
            <span className="truncate font-mono text-[0.75rem] font-medium text-foreground">
              {filePath}
            </span>
          ) : null}
          {oldLabel || newLabel ? (
            <div className="flex items-center gap-1.5 text-[0.71875rem] text-ink-3">
              {oldLabel ? (
                <span className="rounded-[5px] border border-border bg-card px-1.5 py-0.5 text-ink-2">
                  {oldLabel}
                </span>
              ) : null}
              {oldLabel && newLabel ? <span aria-hidden="true">→</span> : null}
              {newLabel ? (
                <span className="rounded-[5px] border border-border bg-card px-1.5 py-0.5 text-foreground">
                  {newLabel}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 font-mono text-[0.6875rem] tabular-nums">
          {(
            [
              [
                'added',
                diffResult.added,
                t('skills.diff.addedLines', { count: diffResult.added }),
                'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
              ],
              [
                'removed',
                diffResult.removed,
                t('skills.diff.removedLines', { count: diffResult.removed }),
                'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300',
              ],
            ] as const
          ).map(([kind, count, label, toneCls]) => (
            <span
              key={kind}
              data-diff-added-count={kind === 'added' ? count : undefined}
              data-diff-removed-count={kind === 'removed' ? count : undefined}
              className={`inline-flex items-center rounded-[5px] border px-1.5 py-0.5 font-medium ${toneCls}`}
            >
              {label}
            </span>
          ))}
        </div>
      </div>

      {diffResult.rows.length === 0 || (!hasChanges && lines === undefined) ? (
        <div className="px-4 py-8 text-center text-[0.78125rem] text-ink-3">
          {t(diffResult.rows.length === 0 ? 'skills.diff.empty' : 'skills.diff.identical')}
        </div>
      ) : (
        <div className="max-h-[26rem] overflow-auto">
          <table className="min-w-full w-max border-collapse">
            <tbody>
              {blocks.map((block) => {
                if (block.kind === 'fold') {
                  const isExpanded = Boolean(expandedFolds[block.id]);
                  return (
                    <Fragment key={block.id}>
                      {isExpanded
                        ? block.lines.map((row) =>
                            renderDiffRow(
                              row,
                              `${block.id}-${row.oldLine ?? 'x'}-${row.newLine ?? 'x'}`,
                            ),
                          )
                        : null}
                      <tr>
                        <td
                          colSpan={colCount}
                          className="border-y border-dashed border-border bg-card-subtle/75 p-0"
                        >
                          <button
                            type="button"
                            data-diff-fold-toggle={block.id}
                            onClick={() => toggleFold(block.id)}
                            className="sticky left-0 block w-fit cursor-pointer px-3 py-1 font-sans text-[0.71875rem] text-ink-2 transition-colors hover:text-foreground"
                          >
                            {plural(
                              block.lines.length,
                              {
                                one: t(
                                  isExpanded
                                    ? 'skills.diff.collapseUnchangedOne'
                                    : 'skills.diff.expandUnchangedOne',
                                ),
                                other: t(
                                  isExpanded
                                    ? 'skills.diff.collapseUnchangedOther'
                                    : 'skills.diff.expandUnchangedOther',
                                ),
                              },
                              { count: block.lines.length },
                            )}
                          </button>
                        </td>
                      </tr>
                    </Fragment>
                  );
                }

                const { row } = block;
                return renderDiffRow(
                  row,
                  `${row.type}-${row.oldLine ?? 'x'}-${row.newLine ?? 'x'}-${row.text}`,
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
