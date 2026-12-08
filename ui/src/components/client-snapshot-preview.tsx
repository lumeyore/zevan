import { ArrowsClockwise, WarningCircle } from '@phosphor-icons/react';
import { Fragment } from 'react';
import { Button } from '@/components/ui/button';
import type { SnapshotContentResponse } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { DiffDisplayBlock } from '@/lib/snapshot-diff';
import { cn } from '@/lib/utils';

export function ClientSnapshotPreviewBody({
  content,
  contentLoading,
  contentError,
  viewMode,
  diffBlocks,
  rawLines,
  expandedFolds,
  onToggleFold,
  onReload,
}: {
  content: SnapshotContentResponse | null;
  contentLoading: boolean;
  contentError: string | null;
  viewMode: 'diff' | 'raw';
  diffBlocks: DiffDisplayBlock[];
  rawLines: Array<{ no: number; text: string }>;
  expandedFolds: Record<string, boolean>;
  onToggleFold: (foldId: string) => void;
  onReload: () => void;
}) {
  const { t, plural } = useI18n();

  if (contentLoading) {
    return (
      <div className="space-y-2 p-4">
        <div className="h-4 w-2/3 animate-pulse rounded-[5px] bg-secondary" />
        <div className="h-4 w-4/5 animate-pulse rounded-[5px] bg-secondary" />
        <div className="h-4 w-1/2 animate-pulse rounded-[5px] bg-secondary" />
      </div>
    );
  }

  if (contentError) {
    return (
      <div className="flex flex-col items-center justify-center gap-2.5 px-6 py-12 text-center">
        <div className="flex items-center gap-1.5 font-sans text-[0.78125rem] text-destructive">
          <WarningCircle weight="fill" className="size-4 shrink-0" />
          <span>{contentError}</span>
        </div>
        <Button type="button" variant="outline" size="xs" onClick={onReload}>
          <ArrowsClockwise className="size-3.5" />
          {t('tokens.snapshots.reloadBtn')}
        </Button>
      </div>
    );
  }

  if (!content || content.binary) {
    return (
      <div className="flex flex-col items-center justify-center px-6 py-12 text-center font-sans text-[0.75rem] text-ink-3">
        {content?.binary
          ? t('tokens.snapshots.binaryNoDiff')
          : t('tokens.snapshots.noPreviewContent')}
      </div>
    );
  }

  if (viewMode === 'diff') {
    if (diffBlocks.length === 0) {
      return (
        <div className="flex flex-col items-center justify-center px-6 py-12 text-center font-sans text-[0.75rem] text-ink-3">
          {t('tokens.snapshots.bothEmpty')}
        </div>
      );
    }
    return (
      <table className="min-w-full w-max border-collapse">
        <colgroup>
          <col className="w-[42px] min-w-[42px]" />
          <col className="w-[42px] min-w-[42px]" />
          <col className="w-[22px] min-w-[22px]" />
          <col />
        </colgroup>
        <tbody>
          {diffBlocks.map((block) => {
            if (block.kind === 'fold') {
              const isExpanded = Boolean(expandedFolds[block.id]);
              return (
                <Fragment key={block.id}>
                  {isExpanded &&
                    block.lines.map((row) => (
                      <tr key={`${block.id}-${row.oldLine ?? 'x'}-${row.newLine ?? 'x'}`}>
                        <td className="select-none border-r border-border bg-secondary/45 px-1.5 text-right text-[0.6875rem] tabular-nums text-ink-3">
                          {row.oldLine ?? ''}
                        </td>
                        <td className="select-none border-r border-border bg-secondary/45 px-1.5 text-right text-[0.6875rem] tabular-nums text-ink-3">
                          {row.newLine ?? ''}
                        </td>
                        <td className="select-none text-center text-ink-3" />
                        <td className="px-2 pr-4 whitespace-pre text-foreground/90">{row.text}</td>
                      </tr>
                    ))}
                  <tr>
                    <td
                      colSpan={4}
                      className="border-y border-dashed border-border bg-secondary/65 p-0"
                    >
                      <button
                        type="button"
                        onClick={() => onToggleFold(block.id)}
                        className="sticky left-0 block w-fit cursor-pointer px-4 py-1 font-sans text-[0.71875rem] text-ink-2 transition-colors hover:text-blue-600 dark:hover:text-blue-400"
                      >
                        {isExpanded
                          ? plural(block.lines.length, {
                              one: t('tokens.snapshots.collapseUnchangedOne'),
                              other: t('tokens.snapshots.collapseUnchangedOther'),
                            })
                          : plural(block.lines.length, {
                              one: t('tokens.snapshots.expandUnchangedOne'),
                              other: t('tokens.snapshots.expandUnchangedOther'),
                            })}
                      </button>
                    </td>
                  </tr>
                </Fragment>
              );
            }

            const { row } = block;
            const isAdd = row.type === 'add';
            const isDel = row.type === 'del';
            const sign = isAdd ? '+' : isDel ? '-' : '';
            return (
              <tr key={`${row.type}-${row.oldLine ?? 'x'}-${row.newLine ?? 'x'}`}>
                <td
                  className={cn(
                    'select-none border-r border-border px-1.5 text-right text-[0.6875rem] tabular-nums',
                    isAdd
                      ? 'bg-emerald-500/18 text-emerald-800 dark:bg-emerald-500/22 dark:text-emerald-300'
                      : isDel
                        ? 'bg-red-500/16 text-red-800 dark:bg-red-500/22 dark:text-red-300'
                        : 'bg-secondary/45 text-ink-3',
                  )}
                >
                  {row.oldLine ?? ''}
                </td>
                <td
                  className={cn(
                    'select-none border-r border-border px-1.5 text-right text-[0.6875rem] tabular-nums',
                    isAdd
                      ? 'bg-emerald-500/18 text-emerald-800 dark:bg-emerald-500/22 dark:text-emerald-300'
                      : isDel
                        ? 'bg-red-500/16 text-red-800 dark:bg-red-500/22 dark:text-red-300'
                        : 'bg-secondary/45 text-ink-3',
                  )}
                >
                  {row.newLine ?? ''}
                </td>
                <td
                  className={cn(
                    'select-none text-center font-bold',
                    isAdd
                      ? 'bg-emerald-500/11 text-emerald-800 dark:bg-emerald-500/13 dark:text-emerald-300'
                      : isDel
                        ? 'bg-red-500/9 text-red-800 dark:bg-red-500/13 dark:text-red-300'
                        : 'text-ink-3',
                  )}
                >
                  {sign}
                </td>
                <td
                  className={cn(
                    'px-2 pr-4 whitespace-pre',
                    isAdd
                      ? 'bg-emerald-500/11 text-emerald-900 dark:bg-emerald-500/13 dark:text-emerald-200'
                      : isDel
                        ? 'bg-red-500/9 text-red-900 dark:bg-red-500/13 dark:text-red-200'
                        : 'text-foreground/90',
                  )}
                >
                  {row.text}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    );
  }

  if (!content.existedBefore && rawLines.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center px-6 py-12 text-center font-sans">
        <div className="text-[0.8125rem] font-medium text-ink-2">
          {t('tokens.snapshots.notExistedTitle')}
        </div>
        <div className="mt-1 text-[0.75rem] text-ink-3">{t('tokens.snapshots.notExistedDesc')}</div>
      </div>
    );
  }

  return (
    <table className="min-w-full w-max border-collapse">
      <colgroup>
        <col className="w-[46px] min-w-[46px]" />
        <col />
      </colgroup>
      <tbody>
        {rawLines.map((item) => (
          <tr key={`raw-${item.no}`}>
            <td className="select-none border-r border-border bg-secondary/45 px-2 text-right text-[0.6875rem] tabular-nums text-ink-3">
              {item.no}
            </td>
            <td className="px-3 pr-4 whitespace-pre text-foreground/90">{item.text}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
