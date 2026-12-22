import { FolderOpen } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type React from 'react';
import { InfoTooltip } from '@/components/info-tooltip';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import {
  SkillSearchInput,
  SkillsGroupToggle,
  type SkillsViewMode,
  SkillsViewModeToggle,
} from '@/components/skills';
import { Button } from '@/components/ui/button';
import { EASE_OUT } from '@/lib/ease';
import { useI18n } from '@/lib/i18n';
import type { ClientInstalledViewDto } from '@/lib/skills-api';
import { cn } from '@/lib/utils';
import { LocalClientFilterDropdown } from './LocalClientFilterDropdown';
import {
  type ClientDirLinkStatus,
  isSharedSkillTarget,
  type LocalSkillFilter,
} from './local-skills-helpers';

export interface LocalDirectoryHeaderProps {
  sharedClient: ClientInstalledViewDto | null;
  otherClients: readonly ClientInstalledViewDto[];
  isAllClients: boolean;
  activeClient: ClientInstalledViewDto | null;
  allClientsCount: number;
  activeClientCount: number;
  activeClientReadsUniversal: boolean;
  searchMatchCounts?: ReadonlyMap<string, number>;
  isSearching: boolean;
  getClientLabel: (client: ClientInstalledViewDto) => string;
  onSelectClient: (targetId: string) => void;
  onOpenClientDir?: (rootDir: string) => void;
  dirLinkStatus?: ClientDirLinkStatus;
  dirLinkTooltip?: string | null;
  searchQuery: string;
  onSearchChange: (value: string) => void;
  filter: LocalSkillFilter;
  visibleEntryCount: number;
  bulkMode: boolean;
  bulkBar?: React.ReactNode;
  onOpenDirectory?: () => void;
  onFilterChange: (next: LocalSkillFilter) => void;
  onToggleBulkMode: () => void;
  viewMode?: SkillsViewMode;
  onViewModeChange?: (mode: SkillsViewMode) => void;
  groupBySkill?: boolean;
  onGroupBySkillChange?: (grouped: boolean) => void;
}

/** Single-row Local Skills toolbar with optional Scheme B Row-2 bulk bar and slim client scope strip */
export function LocalDirectoryHeader({
  sharedClient,
  otherClients,
  isAllClients,
  activeClient,
  allClientsCount,
  activeClientCount,
  activeClientReadsUniversal,
  searchMatchCounts,
  isSearching,
  getClientLabel,
  onSelectClient,
  onOpenClientDir,
  dirLinkStatus = 'none',
  dirLinkTooltip = null,
  searchQuery,
  onSearchChange,
  filter,
  visibleEntryCount,
  bulkMode,
  bulkBar,
  onOpenDirectory,
  onFilterChange,
  onToggleBulkMode,
  viewMode = 'grid',
  onViewModeChange,
  groupBySkill = true,
  onGroupBySkillChange,
}: LocalDirectoryHeaderProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion() ?? false;
  const showBulkToggle = visibleEntryCount > 0 || bulkMode;
  const showDirLinkNotice = !isAllClients && dirLinkStatus !== 'none' && Boolean(dirLinkTooltip);

  const scopeHint = activeClient
    ? isSharedSkillTarget(activeClient)
      ? t('skills.local.scopeUniversalHint')
      : activeClientReadsUniversal
        ? t('skills.local.scopeReadsUniversal', { name: getClientLabel(activeClient) })
        : t('skills.local.scopeOwnDirOnly', { name: getClientLabel(activeClient) })
    : '';

  return (
    <div data-local-directory-header="true" className="shrink-0 bg-[var(--zv-canvas)]">
      <div data-local-filter-strip="true" className="px-5 pt-2.5 pb-1.5">
        <div data-local-toolbar="true" className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <SkillSearchInput
              value={searchQuery}
              onValueChange={onSearchChange}
              placeholder={t('skills.local.searchPlaceholder')}
              aria-label={t('skills.local.searchPlaceholder')}
              data-local-search-input="true"
              wrapperClassName="w-[175px] xl:w-[220px] min-w-[130px]"
              className="zv-control-field h-7.5 rounded-lg text-[13px]"
            />

            <LocalClientFilterDropdown
              sharedClient={sharedClient}
              otherClients={otherClients}
              activeClient={activeClient}
              isAllClients={isAllClients}
              allClientsCount={allClientsCount}
              activeClientCount={activeClientCount}
              searchMatchCounts={searchMatchCounts}
              isSearching={isSearching}
              getClientLabel={getClientLabel}
              onSelectClient={onSelectClient}
              onOpenClientDir={onOpenClientDir}
            />

            <div data-local-status-filter={filter} className="shrink-0">
              <Select
                value={filter}
                onValueChange={(next) => onFilterChange(next as LocalSkillFilter)}
              >
                <SelectTrigger
                  aria-label={t('skills.local.statusFilterAria')}
                  className={cn(
                    'h-7.5 w-auto min-w-[6.5rem] shrink-0 gap-1.5',
                    filter !== 'all' ? 'zv-control-flat-active font-medium' : 'zv-filter-idle',
                  )}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="min-w-[7.5rem]">
                  <SelectItem value="all" className="h-7 text-[13px]">
                    {t('skills.local.filterAllStatuses')}
                  </SelectItem>
                  <SelectItem value="in_library" className="h-7 text-[13px]">
                    {t('skills.local.filterInLibrary')}
                  </SelectItem>
                  <SelectItem value="not_in_library" className="h-7 text-[13px]">
                    {t('skills.local.filterNotInLibrary')}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {showBulkToggle ? (
              <Button
                type="button"
                variant={bulkMode ? 'default' : 'outline'}
                size="xs"
                data-local-bulk-toggle="true"
                onClick={onToggleBulkMode}
                className="h-7.5 px-2.5 text-[13px]"
              >
                {bulkMode ? t('skills.common.bulkDone') : t('skills.common.bulkManage')}
              </Button>
            ) : null}

            {onGroupBySkillChange ? (
              <SkillsGroupToggle
                grouped={groupBySkill}
                onToggle={() => onGroupBySkillChange(!groupBySkill)}
                label={t('skills.local.groupBySkill')}
                data-local-group-toggle="true"
              />
            ) : null}

            {onViewModeChange ? (
              <SkillsViewModeToggle viewMode={viewMode} onViewModeChange={onViewModeChange} />
            ) : null}
          </div>
        </div>

        <AnimatePresence initial={false}>
          {bulkMode && bulkBar ? (
            <motion.div
              key="local-bulk-bar"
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
              {bulkBar}
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>

      {!isAllClients && activeClient ? (
        <div
          data-local-scope-strip="true"
          className="flex items-center justify-between gap-3 px-5 pb-1.5"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="shrink-0 text-[0.71875rem] text-ink-2">{scopeHint}</span>
            {activeClient.rootDir ? (
              <span
                data-local-client-path="true"
                title={activeClient.rootDir}
                className="min-w-0 truncate font-mono text-[0.71875rem] text-ink-3"
              >
                {activeClient.rootDir}
              </span>
            ) : null}
            {showDirLinkNotice && dirLinkTooltip ? (
              <InfoTooltip
                content={dirLinkTooltip}
                ariaLabel={t('skills.local.dirLinkAria')}
                side="bottom"
              />
            ) : null}
          </div>

          {onOpenDirectory && activeClient.rootDir ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-local-open-dir-btn="true"
              onClick={onOpenDirectory}
              className="shrink-0"
            >
              <FolderOpen className="size-3.5" />
              <span>{t('skills.local.openDirShort')}</span>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
