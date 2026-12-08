import type { UpstreamSummary } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import {
  type AlignedConfigFieldRow,
  formatImportSourceMtime,
  formatVariantClientsLabel,
  formatVariantPathSummary,
  type ImportCardGroup,
} from '@/lib/import-helpers';
import { cn } from '@/lib/utils';

/** Render redacted key-value fields inside a side-by-side comparison card. */
export function SideBySideConfigFields({
  rows,
  columnIndex,
}: {
  rows: readonly AlignedConfigFieldRow[];
  columnIndex: number;
}) {
  return (
    <div className="divide-y divide-border/60 rounded-[8px] border border-border bg-card font-mono text-[0.71875rem]">
      {rows.map((field) => {
        const val = field.values[columnIndex] ?? null;
        return (
          <div
            key={field.key}
            className={cn(
              'grid grid-cols-[minmax(5.5rem,auto)_minmax(0,1fr)] items-start gap-2.5 border-l-2 px-2.5 py-1.5 leading-snug',
              field.differs
                ? 'border-l-amber-500 bg-amber-500/10 dark:border-l-amber-400 dark:bg-amber-500/15'
                : 'border-l-transparent',
            )}
          >
            <span
              className={cn(
                'shrink-0 select-none',
                field.differs ? 'font-medium text-amber-800 dark:text-amber-300' : 'text-ink-3',
              )}
            >
              {field.key}
            </span>
            <span
              className={cn(
                'min-w-0 break-all',
                val === null
                  ? 'text-ink-3/60'
                  : field.differs
                    ? 'font-medium text-foreground'
                    : 'text-ink-2',
              )}
            >
              {val ?? '—'}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export interface ImportDiffPanelProps {
  group: ImportCardGroup;
  rowName: string;
  chosenVariantIndex: number;
  isConflict: boolean;
  managedUpstream: UpstreamSummary | null;
  activeDiffTab: 'conflict' | 'managed';
  conflictComparisonRows: AlignedConfigFieldRow[] | null;
  conflictClientCount: number;
  managedComparisonRows: AlignedConfigFieldRow[] | null;
  managedDiffFieldCount: number;
  sourceInfo: { label: string; title: string };
  activePathInfo: { label: string; title: string };
  onSelectDiffTab: (tab: 'conflict' | 'managed') => void;
  onSelectVariant: (variantIndex: number) => void;
}

/** Render side-by-side conflict and managed-config diff cards for an import candidate. */
export function ImportDiffPanel({
  group,
  rowName,
  chosenVariantIndex,
  isConflict,
  managedUpstream,
  activeDiffTab,
  conflictComparisonRows,
  conflictClientCount,
  managedComparisonRows,
  managedDiffFieldCount,
  sourceInfo,
  activePathInfo,
  onSelectDiffTab,
  onSelectVariant,
}: ImportDiffPanelProps) {
  const { t, plural } = useI18n();
  const displayName = rowName.trim() || group.suggestedName;

  return (
    <div className="border-t border-border bg-card-subtle/60 px-3.5 py-3">
      <div className="space-y-3">
        {isConflict && managedUpstream && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => onSelectDiffTab('conflict')}
              className={cn(
                'rounded-[6px] px-2.5 py-1 text-[0.71875rem] font-medium transition-colors cursor-pointer',
                activeDiffTab === 'conflict'
                  ? 'bg-card text-foreground shadow-[var(--nav-shadow)]'
                  : 'text-ink-2 hover:text-foreground',
              )}
            >
              {t('import.diff.tabConflict')}
            </button>
            <button
              type="button"
              onClick={() => onSelectDiffTab('managed')}
              className={cn(
                'rounded-[6px] px-2.5 py-1 text-[0.71875rem] font-medium transition-colors cursor-pointer',
                activeDiffTab === 'managed'
                  ? 'bg-card text-foreground shadow-[var(--nav-shadow)]'
                  : 'text-ink-2 hover:text-foreground',
              )}
            >
              {t('import.diff.tabManaged')}
            </button>
          </div>
        )}

        {activeDiffTab === 'conflict' && isConflict && conflictComparisonRows ? (
          <div className="space-y-2.5">
            <p className="text-[0.75rem] text-ink-2">
              <span className="font-mono font-semibold text-foreground">{displayName}</span>{' '}
              {t('import.diff.conflictSummary', { count: conflictClientCount })}
            </p>
            <div
              role="radiogroup"
              aria-label={t('import.diff.selectVersionAria', { name: displayName })}
              className={cn(
                'grid gap-3',
                group.variants.length === 2
                  ? 'grid-cols-1 md:grid-cols-2'
                  : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3',
              )}
            >
              {group.variants.map((variant, vIdx) => {
                const picked = chosenVariantIndex === vIdx;
                const vClients = formatVariantClientsLabel(variant.sources);
                const vPath = formatVariantPathSummary(variant.sources);
                const mtimeText = formatImportSourceMtime(variant.latestModifiedAt);
                return (
                  <div
                    key={variant.fingerprint}
                    role="radio"
                    aria-checked={picked}
                    tabIndex={0}
                    onClick={() => !picked && onSelectVariant(vIdx)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        if (!picked) onSelectVariant(vIdx);
                      }
                    }}
                    className={cn(
                      'flex min-w-0 flex-col gap-2 rounded-[10px] border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                      picked
                        ? 'border-primary bg-card shadow-[inset_0_0_0_1px_var(--primary)]'
                        : 'border-border bg-card/65 hover:border-border-strong hover:bg-card cursor-pointer',
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className={cn(
                            'grid size-3.5 shrink-0 place-items-center rounded-full border',
                            picked
                              ? 'border-foreground bg-foreground'
                              : 'border-border-strong bg-card',
                          )}
                        >
                          {picked && <span className="size-1.5 rounded-full bg-background" />}
                        </span>
                        <span
                          title={vClients.title}
                          className="truncate text-[0.78125rem] font-semibold text-foreground"
                        >
                          {vClients.label}
                        </span>
                        {mtimeText && (
                          <span className="shrink-0 text-[0.6875rem] tabular-nums text-ink-3">
                            {mtimeText}
                          </span>
                        )}
                        {vIdx === 0 && (
                          <span className="shrink-0 rounded-[4px] bg-secondary px-1.5 py-[1px] text-[0.625rem] font-medium text-ink-2">
                            {t('import.diff.recentlyModified')}
                          </span>
                        )}
                      </div>
                      <span
                        className={cn(
                          'shrink-0 rounded-[5px] px-1.5 py-[1px] text-[0.65625rem] font-medium',
                          picked
                            ? 'bg-foreground text-background'
                            : 'border border-border bg-secondary text-ink-2',
                        )}
                      >
                        {picked ? t('import.diff.willImport') : t('import.diff.clickToPick')}
                      </span>
                    </div>

                    <div
                      title={vPath.title}
                      className="truncate font-mono text-[0.6875rem] text-ink-3"
                    >
                      {vPath.label}
                    </div>

                    <SideBySideConfigFields rows={conflictComparisonRows} columnIndex={vIdx} />
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          managedUpstream &&
          managedComparisonRows && (
            <div className="space-y-2.5">
              <p className="text-[0.75rem] text-ink-2">
                {managedDiffFieldCount === 0
                  ? t('import.diff.managedIdentical')
                  : plural(managedDiffFieldCount, {
                      one: t('import.diff.managedDiffCountOne'),
                      other: t('import.diff.managedDiffCountOther'),
                    })}
              </p>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="flex min-w-0 flex-col gap-2 rounded-[10px] border border-border bg-card p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[0.78125rem] font-semibold text-foreground">
                      {t('import.diff.currentConfigTitle')}
                    </span>
                    <span className="shrink-0 rounded-[5px] border border-border bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium text-ink-2">
                      {t('import.diff.activeBadge')}
                    </span>
                  </div>
                  <div className="truncate font-mono text-[0.6875rem] text-ink-3">
                    {managedUpstream.scope}/{managedUpstream.name}
                  </div>
                  <SideBySideConfigFields rows={managedComparisonRows} columnIndex={0} />
                </div>

                <div className="flex min-w-0 flex-col gap-2 rounded-[10px] border border-border bg-card p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      title={sourceInfo.title}
                      className="truncate text-[0.78125rem] font-semibold text-foreground"
                    >
                      {t('import.diff.incomingTitle', { source: sourceInfo.label })}
                    </span>
                    <span className="shrink-0 rounded-[5px] border border-border bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium text-ink-2">
                      {t('import.diff.renameToImport')}
                    </span>
                  </div>
                  <div
                    title={activePathInfo.title}
                    className="truncate font-mono text-[0.6875rem] text-ink-3"
                  >
                    {activePathInfo.label}
                  </div>
                  <SideBySideConfigFields rows={managedComparisonRows} columnIndex={1} />
                </div>
              </div>
            </div>
          )
        )}
      </div>
    </div>
  );
}
