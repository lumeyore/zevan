import { ArrowBendUpRight, Check, FolderOpen, Trash } from '@phosphor-icons/react';
import { type SkillRowActionItem, SkillRowActionsMenu } from '@/components/skills';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import type { ClientInstalledViewDto, ScannedInstalledEntryDto } from '@/lib/skills-api';
import { cn } from '@/lib/utils';
import { LocalClientGlyph } from './LocalClientGlyph';
import { canMigrateEntryToShared } from './local-skill-actions';
import {
  type AggregatedSkillLocation,
  hasBranchLibraryDiff,
  isBranchMatchingLibrary,
} from './local-skill-aggregation';
import { formatLocalUpdatedAt, isUnmanagedDanglingLink } from './local-skills-helpers';

export interface LocalDiffBranchListProps {
  locations: readonly AggregatedSkillLocation[];
  librarySkillId: string | null;
  sharedClient: ClientInstalledViewDto | null;
  busyPath: string | null;
  onViewBranch: (entry: ScannedInstalledEntryDto, client: ClientInstalledViewDto) => void;
  onImportBranch: (entry: ScannedInstalledEntryDto, client: ClientInstalledViewDto) => void;
  onMigrateBranch?: (entry: ScannedInstalledEntryDto, client: ClientInstalledViewDto) => void;
  onOpenFolder: (path: string) => void;
  onRequestRemoveBranch: (entry: ScannedInstalledEntryDto, client: ClientInstalledViewDto) => void;
  className?: string;
}

const ICON_CLS = 'size-3.5';

/** Indented inline branch sub-rows rendered beneath an expanded diff_versions skill row */
export function LocalDiffBranchList({
  locations,
  librarySkillId,
  sharedClient,
  busyPath,
  onViewBranch,
  onImportBranch,
  onMigrateBranch,
  onOpenFolder,
  onRequestRemoveBranch,
  className,
}: LocalDiffBranchListProps) {
  const { t, locale } = useI18n();

  return (
    <div
      data-local-diff-branches="true"
      onClick={(e) => e.stopPropagation()}
      className={cn(
        'divide-y divide-border/60 border-t border-border/60 bg-card-subtle/40 pl-7 pr-2.5',
        className,
      )}
    >
      {locations.map((loc) => {
        const { client, entry, clientLabel } = loc;
        const dangling = isUnmanagedDanglingLink(entry);
        const matchesLib = isBranchMatchingLibrary(entry);
        const differsLib = hasBranchLibraryDiff(entry, librarySkillId);
        const canMigrate = canMigrateEntryToShared(entry, client, sharedClient);
        const isBusy = busyPath === entry.path;

        const branchMenuItems: SkillRowActionItem[] = [
          {
            id: 'open-dir',
            label: t('skills.common.openContainingDir'),
            icon: <FolderOpen className={ICON_CLS} />,
            onClick: () => onOpenFolder(entry.path),
          },
          ...(canMigrate && onMigrateBranch
            ? [
                {
                  id: 'migrate-to-shared',
                  label: t('skills.local.migrateToSharedAction'),
                  icon: <ArrowBendUpRight className={ICON_CLS} />,
                  onClick: () => onMigrateBranch(entry, client),
                },
              ]
            : []),
          {
            id: 'remove',
            label: t('skills.common.remove'),
            icon: <Trash className={ICON_CLS} />,
            onClick: () => onRequestRemoveBranch(entry, client),
            danger: true,
            dividerBefore: true,
          },
        ];

        return (
          <div
            key={`${client.targetId}:${entry.path}`}
            data-local-branch-row={entry.dirName}
            data-local-branch-target={client.targetId}
            data-local-branch-path={entry.path}
            className="flex items-center justify-between gap-3 py-2"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <LocalClientGlyph client={client} size={16} />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-[0.78125rem] font-medium text-foreground">
                    {clientLabel}
                  </span>
                  {matchesLib ? (
                    <span
                      role="img"
                      data-local-branch-imported="true"
                      title={t('skills.local.importedTooltip')}
                      aria-label={t('skills.local.importedTooltip')}
                      className="inline-flex shrink-0 items-center text-emerald-600 dark:text-emerald-400"
                    >
                      <Check className="size-3.5" weight="bold" aria-hidden="true" />
                    </span>
                  ) : differsLib ? (
                    <span
                      data-local-branch-diff-library="true"
                      className="shrink-0 text-[0.6875rem] text-amber-700 dark:text-amber-300"
                    >
                      {t('skills.local.diffFromLibraryNote')}
                    </span>
                  ) : null}
                  <span className="ml-auto shrink-0 text-[0.6875rem] tabular-nums text-ink-3">
                    {formatLocalUpdatedAt(entry, locale)}
                  </span>
                </div>
                <div title={entry.path} className="truncate font-mono text-[0.6875rem] text-ink-3">
                  {entry.path}
                </div>
              </div>
            </div>

            <div
              className="flex shrink-0 items-center gap-1.5"
              onClick={(e) => e.stopPropagation()}
            >
              {!dangling ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-local-branch-view="true"
                  onClick={() => onViewBranch(entry, client)}
                >
                  {t('skills.local.viewFileShort')}
                </Button>
              ) : null}
              {!matchesLib && !dangling ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={isBusy}
                  data-local-branch-import="true"
                  onClick={() => onImportBranch(entry, client)}
                >
                  {isBusy ? t('common.processing') : t('skills.local.importThisVersion')}
                </Button>
              ) : null}
              <SkillRowActionsMenu items={branchMenuItems} triggerClassName="size-6" />
            </div>
          </div>
        );
      })}
    </div>
  );
}
