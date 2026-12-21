import { DownloadSimple, FolderOpen, GitBranch, Plus, Trash } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type { RefObject } from 'react';
import { InfoTooltip } from '@/components/info-tooltip';
import {
  SkillSearchInput,
  SkillsBulkActionBar,
  SkillsGroupToggle,
  type SkillsViewMode,
  SkillsViewModeToggle,
} from '@/components/skills';
import { Button } from '@/components/ui/button';
import { EASE_OUT } from '@/lib/ease';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import styles from './projects/project-skills.module.css';

const ICON_CLS = 'size-3.5 shrink-0';

export interface ProjectSkillsToolbarProps {
  primarySkillsDir?: string | null;
  gitExclude: boolean | null;
  isGitRepo?: boolean | null;
  hasEntries: boolean;
  searchQuery: string;
  bulkMode: boolean;
  visibleCount: number;
  allVisibleSelected: boolean;
  selectedCount: number;
  visibleUnimportedCount: number;
  allVisibleUnimportedSelected: boolean;
  selectedUnimportedCount: number;
  selectedRemovableCount: number;
  bulkBusy: boolean;
  groupBySkill: boolean;
  viewMode: SkillsViewMode;
  installButtonRef?: RefObject<HTMLButtonElement | null>;
  onOpenPrimaryDir: () => void;
  onOpenSkillsSettings?: () => void;
  onOpenInstallModal: () => void;
  onSearchChange: (value: string) => void;
  onToggleBulkMode: () => void;
  onToggleSelectAll: () => void;
  onSelectAllUnimported: () => void;
  onBulkAdopt: () => void;
  onRequestBulkRemove: () => void;
  onToggleGroupBySkill: () => void;
  onViewModeChange: (mode: SkillsViewMode) => void;
}

/** Renders the project skills toolbar matching Skill Library 1:1 with Scheme B Row-2 bulk bar */
export function ProjectSkillsToolbar({
  primarySkillsDir,
  gitExclude,
  isGitRepo = null,
  hasEntries,
  searchQuery,
  bulkMode,
  visibleCount,
  allVisibleSelected,
  selectedCount,
  visibleUnimportedCount,
  allVisibleUnimportedSelected,
  selectedUnimportedCount,
  selectedRemovableCount,
  bulkBusy,
  groupBySkill,
  viewMode,
  installButtonRef,
  onOpenPrimaryDir,
  onOpenSkillsSettings,
  onOpenInstallModal,
  onSearchChange,
  onToggleBulkMode,
  onToggleSelectAll,
  onSelectAllUnimported,
  onBulkAdopt,
  onRequestBulkRemove,
  onToggleGroupBySkill,
  onViewModeChange,
}: ProjectSkillsToolbarProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const showLocalOnlyNotice = gitExclude === true && isGitRepo !== false;

  return (
    <div className={styles.toolbar} data-testid="project-skills-toolbar">
      <div className={styles.toolbarMain}>
        {hasEntries && (
          <div className={styles.toolbarSearch}>
            <SkillSearchInput
              value={searchQuery}
              onValueChange={onSearchChange}
              placeholder={t('skills.project.searchPlaceholder')}
              className="h-7.5 rounded-lg text-[13px]"
            />
          </div>
        )}

        {primarySkillsDir && (
          <div className={cn(styles.toolbarPathGroup, !hasEntries && styles.toolbarPathGroupSolo)}>
            <span title={primarySkillsDir} className={styles.toolbarPathText}>
              {primarySkillsDir}
            </span>
            <button
              type="button"
              onClick={onOpenPrimaryDir}
              className={cn(
                styles.toolbarPathOpenBtn,
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35',
              )}
            >
              <FolderOpen className={ICON_CLS} aria-hidden="true" />
              <span>{t('skills.common.openDir')}</span>
            </button>
          </div>
        )}

        <div className={styles.toolbarActions}>
          {hasEntries && (
            <>
              <Button
                type="button"
                variant={bulkMode ? 'default' : 'outline'}
                size="xs"
                data-project-bulk-toggle="true"
                className="h-7.5 shrink-0 whitespace-nowrap px-2.5 text-[13px]"
                onClick={onToggleBulkMode}
              >
                {bulkMode ? t('skills.common.bulkDone') : t('skills.common.bulkManage')}
              </Button>

              <SkillsGroupToggle
                grouped={groupBySkill}
                onToggle={onToggleGroupBySkill}
                label={t('skills.library.groupByRepo')}
                data-project-group-toggle="true"
              />

              <SkillsViewModeToggle viewMode={viewMode} onViewModeChange={onViewModeChange} />
            </>
          )}

          <Button
            ref={installButtonRef}
            type="button"
            size="sm"
            className="h-8 shrink-0 whitespace-nowrap rounded-lg px-3 text-[13px] font-medium"
            onClick={onOpenInstallModal}
          >
            <Plus className={ICON_CLS} aria-hidden="true" />
            <span>{t('skills.project.installFromLibrary')}</span>
          </Button>
        </div>
      </div>

      <AnimatePresence initial={false}>
        {bulkMode && hasEntries ? (
          <motion.div
            key="project-skills-bulk-bar"
            initial={reduce ? false : { opacity: 0, height: 0, y: -4 }}
            animate={{
              opacity: 1,
              height: 'auto',
              y: 0,
              transition: reduce ? { duration: 0 } : { duration: 0.16, ease: EASE_OUT },
            }}
            exit={
              reduce
                ? undefined
                : { opacity: 0, height: 0, y: -4, transition: { duration: 0.12, ease: EASE_OUT } }
            }
            className="overflow-hidden"
          >
            <SkillsBulkActionBar
              selectedCount={selectedCount}
              visibleCount={visibleCount}
              allVisibleSelected={allVisibleSelected}
              onToggleSelectAll={onToggleSelectAll}
              selectAllAttrName="data-project-select-all"
              rootAttrs={{ 'data-project-bulk-bar': 'true' }}
              leftExtra={
                visibleUnimportedCount > 0 ? (
                  <Button
                    type="button"
                    variant={allVisibleUnimportedSelected ? 'secondary' : 'outline'}
                    size="xs"
                    data-project-select-unimported="true"
                    onClick={onSelectAllUnimported}
                    className="h-6.5 px-2 text-[0.71875rem] tabular-nums"
                  >
                    {t('skills.local.selectUnimported', { count: visibleUnimportedCount })}
                  </Button>
                ) : null
              }
              actions={
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={selectedUnimportedCount === 0 || bulkBusy}
                    data-project-bulk-adopt="true"
                    onClick={onBulkAdopt}
                    className="h-6.5 px-2 text-[0.71875rem] tabular-nums"
                  >
                    <DownloadSimple className={ICON_CLS} aria-hidden="true" />
                    <span>
                      {selectedUnimportedCount > 0
                        ? t('skills.common.adoptToLibraryCount', { count: selectedUnimportedCount })
                        : t('skills.common.adoptToLibrary')}
                    </span>
                  </Button>

                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={selectedRemovableCount === 0 || bulkBusy}
                    data-project-bulk-remove="true"
                    onClick={onRequestBulkRemove}
                    className="h-6.5 border-destructive/35 px-2 text-[0.71875rem] text-destructive hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash className={ICON_CLS} aria-hidden="true" />
                    <span>{t('skills.project.bulkRemoveBtn')}</span>
                  </Button>
                </>
              }
            />
          </motion.div>
        ) : null}
      </AnimatePresence>

      {showLocalOnlyNotice && (
        <div className={styles.toolbarMeta}>
          <span
            data-testid="project-toolbar-git-local-only"
            className="inline-flex items-center gap-1.5 text-[0.71875rem] text-ink-3"
          >
            <GitBranch className="size-3.5 shrink-0 text-ink-3" aria-hidden="true" />
            {onOpenSkillsSettings ? (
              <button
                type="button"
                onClick={onOpenSkillsSettings}
                className="cursor-pointer rounded-[4px] text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
              >
                {t('skills.project.gitLocalOnlyNotice')}
              </button>
            ) : (
              <span>{t('skills.project.gitLocalOnlyNotice')}</span>
            )}
            <InfoTooltip
              content={
                <span className="block space-y-1">
                  <span className="block">{t('skills.project.gitLocalOnlyTooltip')}</span>
                  <span className="block text-ink-3">
                    {t('skills.project.gitExcludeSettingHint')}
                  </span>
                </span>
              }
              ariaLabel={t('skills.project.gitLocalOnlyTooltipAria')}
            />
          </span>
        </div>
      )}
    </div>
  );
}
