import { CollapsibleSectionBody } from '@/components/motion/tab-motion';
import { SkillGroupHeaderBar, SkillIcon, type SkillsViewMode } from '@/components/skills';
import type { ScannedInstalledEntryDto } from '@/lib/generated';
import { useI18n } from '@/lib/i18n';
import { isProjectManagedSkill } from '@/lib/project-helpers';
import { ProjectSkillCard } from './project-skill-card';
import { ProjectSkillRow } from './project-skill-row';
import {
  type ProjectSkillPartitions,
  resolveProjectEntrySourceUrl,
  summarizeProjectSkillGroupOrigins,
} from './project-skills-grouping';
import type { ProjectSkillEntryInput } from './project-skills-model';

export interface ProjectSkillsCatalogProps {
  entries: readonly ScannedInstalledEntryDto[];
  partitions: ProjectSkillPartitions;
  groupBySkill: boolean;
  viewMode: SkillsViewMode;
  projectId: string;
  isGitRepo: boolean | null;
  libraryContentHashes: ReadonlySet<string>;
  librarySourceRefs: ReadonlyMap<string, string>;
  libraryLogoIds?: ReadonlyMap<string, string>;
  bulkMode: boolean;
  selectedPaths: ReadonlySet<string>;
  collapsedGroups: ReadonlySet<string>;
  busyKey: string | null;
  onToggleCollapse: (groupKey: string) => void;
  onToggleSelect: (path: string, checked: boolean) => void;
  onToggleSelectGroup: (paths: readonly string[], selectAll: boolean) => void;
  onViewDetails: (entry: ProjectSkillEntryInput) => void;
  onOpenDirectory: (path: string) => void;
  onImportToLibrary: (entry: ProjectSkillEntryInput) => void;
  onSync: (entry: ProjectSkillEntryInput) => void;
  onRepair: (entry: ProjectSkillEntryInput) => void;
  onRemove: (entry: ProjectSkillEntryInput) => void;
}

/** Renders Project Skills flat or grouped in Card or List view with pure-white bordered group headers */
export function ProjectSkillsCatalog({
  entries,
  partitions,
  groupBySkill,
  viewMode,
  projectId,
  isGitRepo,
  libraryContentHashes,
  librarySourceRefs,
  libraryLogoIds,
  bulkMode,
  selectedPaths,
  collapsedGroups,
  busyKey,
  onToggleCollapse,
  onToggleSelect,
  onToggleSelectGroup,
  onViewDetails,
  onOpenDirectory,
  onImportToLibrary,
  onSync,
  onRepair,
  onRemove,
}: ProjectSkillsCatalogProps) {
  const { t } = useI18n();
  const ItemComponent = viewMode === 'grid' ? ProjectSkillCard : ProjectSkillRow;

  const renderItems = (items: readonly ScannedInstalledEntryDto[], inRepoGroup = false) => {
    const renderedEntries = items.map((entry) => {
      const entryKey = `${entry.targetClientId}:${entry.path}`;
      const ownedManaged = isProjectManagedSkill(entry, projectId);
      return (
        <ItemComponent
          key={entryKey}
          entry={entry as ProjectSkillEntryInput}
          projectId={projectId}
          isGitRepo={isGitRepo}
          libraryContentHashes={libraryContentHashes}
          sourceUrl={resolveProjectEntrySourceUrl(entry, librarySourceRefs)}
          logoId={entry.librarySkillId ? libraryLogoIds?.get(entry.librarySkillId) : undefined}
          inRepoGroup={inRepoGroup}
          bulkMode={bulkMode}
          selected={selectedPaths.has(entry.path)}
          busy={busyKey === entryKey}
          hideManagementWhenUnambiguous
          onToggleSelect={(checked) => onToggleSelect(entry.path, checked)}
          onViewDetails={onViewDetails}
          onOpenDirectory={onOpenDirectory}
          onImportToLibrary={onImportToLibrary}
          onSync={ownedManaged ? onSync : undefined}
          onRepair={ownedManaged ? onRepair : undefined}
          onRemove={ownedManaged ? onRemove : undefined}
        />
      );
    });

    if (viewMode === 'list') {
      return (
        <div
          key="list"
          data-project-skills-list="true"
          data-l2-strip-list="true"
          className="zv-tab-enter flex flex-col gap-1.5"
        >
          {renderedEntries}
        </div>
      );
    }

    return (
      <div key="grid" className="zv-tab-enter @container">
        <div
          data-project-skills-grid="true"
          className="grid grid-cols-1 gap-4 @[560px]:grid-cols-2 @[840px]:grid-cols-3"
        >
          {renderedEntries}
        </div>
      </div>
    );
  };

  if (!groupBySkill || !partitions.hasGroups) {
    return renderItems(entries);
  }

  return (
    <div data-project-skills-grouped="true" className="flex flex-col">
      {partitions.sections.map((section) => {
        const collapsed = collapsedGroups.has(section.key);
        const isStandalone = section.kind === 'standalone';
        const sectionTitle = isStandalone ? t('skills.library.standaloneSection') : section.label;
        const sectionPaths = section.entries.map((entry) => entry.path);
        const sectionSelectedCount = sectionPaths.filter((p) => selectedPaths.has(p)).length;
        const { libraryCount, localCount } = summarizeProjectSkillGroupOrigins(
          section.entries,
          projectId,
        );

        const summaryParts: string[] = [];
        if (libraryCount > 0) {
          summaryParts.push(t('skills.project.groupSummaryLibrary', { count: libraryCount }));
        }
        if (localCount > 0) {
          summaryParts.push(t('skills.project.groupSummaryLocal', { count: localCount }));
        }

        return (
          <section key={section.key} data-project-skill-section={section.key} className="mb-0.5">
            <SkillGroupHeaderBar
              title={sectionTitle}
              count={section.entries.length}
              collapsed={collapsed}
              standalone={isStandalone}
              bulkMode={bulkMode}
              selectedCount={sectionSelectedCount}
              onToggleSelectGroup={() =>
                onToggleSelectGroup(sectionPaths, sectionSelectedCount < sectionPaths.length)
              }
              onToggleCollapse={() => onToggleCollapse(section.key)}
              headerAttrs={{
                'data-project-section-header': section.key,
                'data-project-section-kind': section.kind,
              }}
              toggleAttrs={{ 'data-project-section-toggle': section.key }}
              countAttrs={{ 'data-project-section-count': section.key }}
              checkboxAttrs={{ 'data-group-bulk-checkbox': section.key }}
              stickyBleedClass="-mx-6 px-6"
              leadingIcon={
                section.kind === 'repo' && section.sourceUrl ? (
                  <SkillIcon sourceUrl={section.sourceUrl} className="size-5 rounded-[5px]" />
                ) : null
              }
              rightContent={
                summaryParts.length > 0 ? (
                  <span
                    data-project-section-summary={section.key}
                    className="truncate text-[11px] tabular-nums text-ink-3 select-none"
                  >
                    {summaryParts.join(' · ')}
                  </span>
                ) : null
              }
            />
            <CollapsibleSectionBody open={!collapsed} innerClassName="pt-1.5 pb-3">
              {renderItems(section.entries, section.kind === 'repo')}
            </CollapsibleSectionBody>
          </section>
        );
      })}
    </div>
  );
}
