import {
  ArrowBendUpRight,
  ArrowsClockwise,
  ArrowsLeftRight,
  Check,
  DownloadSimple,
  Eye,
  FolderOpen,
  Trash,
  Wrench,
} from '@phosphor-icons/react';
import type React from 'react';
import {
  CollapsibleAgentIconStrip,
  type SkillAgentStripTarget,
  SkillBoundaryTooltips,
  type SkillRowActionItem,
} from '@/components/skills';
import { Checkbox } from '@/components/ui/controls';
import type { TranslateFn } from '@/lib/i18n';
import type { ClientInstalledViewDto, ScannedInstalledEntryDto } from '@/lib/skills-api';
import { cn } from '@/lib/utils';
import { LocalDiffBranchList } from './LocalDiffBranchList';
import { canMigrateEntryToShared } from './local-skill-actions';
import {
  type AggregatedLocalSkillGroup,
  resolveMigratableLocationForGroup,
} from './local-skill-aggregation';
import {
  isEntryConflict,
  isEntryInLibrary,
  isEntryNeedsAttention,
  isUnmanagedDanglingLink,
  resolveEntryLinkTarget,
  resolveEntryTitle,
} from './local-skills-helpers';
import type { SingleLocalStripProps } from './local-strip-helpers';

export interface LocalSkillItemProps {
  /** Aggregated skill group when rendering unified All Clients mode */
  group?: AggregatedLocalSkillGroup;
  /** Single entry + owning client when rendering single-client mode */
  entry?: ScannedInstalledEntryDto;
  client?: ClientInstalledViewDto;
  /** Universal Shared Directory snapshot used for capability/migration checks */
  sharedClient?: ClientInstalledViewDto | null;
  /** Library git source URLs keyed by skill ID for icon resolution */
  librarySourceRefs?: ReadonlyMap<string, string>;
  logoId?: string | null;
  /** Suppresses repeating repo-owner GitHub avatars on items inside a repo-grouped section */
  inRepoGroup?: boolean;
  /** Shows subtle inline "In Universal Dir" hint in universal-reading single client view */
  alreadyInUniversal?: boolean;
  /** Whether a diff_versions group is currently expanded to show branch sub-rows */
  expanded?: boolean;
  /** Path currently undergoing async mutation */
  busyPath?: string | null;
  /** Canonical aggregated skill item driving interactive AgentIconStrip */
  stripItem?: AggregatedLocalSkillGroup | null;
  /** Resolved AgentIconStrip targets and Universal Dir state for clean items */
  stripState?: SingleLocalStripProps | null;
  /** Disables strip toggles while an action is in flight for this skill */
  stripBusy?: boolean;
  /** Shows pulse feedback on the Universal Dir slot while toggling */
  stripSharedBusy?: boolean;
  /** Controlled open state of the inline collapsible client strip drawer */
  stripOpen?: boolean;
  /** Called when the inline collapsible client strip drawer toggles */
  onStripOpenChange?: (next: boolean) => void;
  bulkMode?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
  onToggleExpand?: (groupKey: string) => void;
  onOpenDetail: (entry: ScannedInstalledEntryDto, client: ClientInstalledViewDto) => void;
  onSync: (entry: ScannedInstalledEntryDto) => void;
  onRepair: (entry: ScannedInstalledEntryDto) => void;
  onCompareGroup?: (group: AggregatedLocalSkillGroup) => void;
  onCompareEntry?: (entry: ScannedInstalledEntryDto, client: ClientInstalledViewDto) => void;
  onAdoptEntry: (entry: ScannedInstalledEntryDto, client: ClientInstalledViewDto) => void;
  onAdoptBranch?: (entry: ScannedInstalledEntryDto, client: ClientInstalledViewDto) => void;
  onMigrateToShared?: (entry: ScannedInstalledEntryDto, client: ClientInstalledViewDto) => void;
  onOpenFolder: (path: string) => void;
  onRequestRemoveSingle: (entry: ScannedInstalledEntryDto, client: ClientInstalledViewDto) => void;
  onRequestRemoveMulti?: (group: AggregatedLocalSkillGroup) => void;
  onStripToggleShared?: (item: AggregatedLocalSkillGroup) => void;
  onStripToggleClient?: (item: AggregatedLocalSkillGroup, target: SkillAgentStripTarget) => void;
  onStripToggleAll?: (item: AggregatedLocalSkillGroup) => void;
}

const ICON_CLS = 'size-3.5';

type EntryWithSourceFields = ScannedInstalledEntryDto & {
  sourceUrl?: string | null;
  sourceRef?: string | null;
};

/** Resolves a Git/GitHub source URL from an entry or its linked library skill */
export function resolveLocalEntrySourceUrl(
  entry: ScannedInstalledEntryDto,
  librarySourceRefs?: ReadonlyMap<string, string>,
): string | null {
  const candidate = entry as EntryWithSourceFields;
  const direct = candidate.sourceUrl?.trim() || candidate.sourceRef?.trim();
  if (direct) return direct;
  if (entry.librarySkillId && librarySourceRefs) {
    return librarySourceRefs.get(entry.librarySkillId) ?? null;
  }
  return null;
}

/** Resolves shared display state, menu items, and activation handlers for LocalSkillRow and LocalSkillCard */
export function buildLocalSkillItemModel(props: LocalSkillItemProps, t: TranslateFn) {
  const {
    group,
    entry: singleEntry,
    client: singleClient,
    sharedClient = null,
    librarySourceRefs,
    expanded = false,
    busyPath = null,
    bulkMode = false,
    onToggleSelect,
    onToggleExpand,
    onOpenDetail,
    onSync,
    onRepair,
    onCompareEntry,
    onAdoptEntry,
    onMigrateToShared,
    onOpenFolder,
    onRequestRemoveSingle,
    onRequestRemoveMulti,
  } = props;

  const isAggregated = Boolean(group);
  const primaryEntry = group ? group.primary.entry : singleEntry;
  const primaryClient = group ? group.primary.client : singleClient;
  if (!primaryEntry || !primaryClient) return null;

  const isDiffVersions = group?.kind === 'diff_versions';
  const title = group ? group.title : resolveEntryTitle(primaryEntry);
  const description = group ? group.description : primaryEntry.description;
  const dangling = group
    ? group.locations.every((loc) => isUnmanagedDanglingLink(loc.entry))
    : isUnmanagedDanglingLink(primaryEntry);
  const inLibrary = group ? group.inLibrary : isEntryInLibrary(primaryEntry);
  const needsAttention = isDiffVersions
    ? true
    : group
      ? group.locations.some((loc) => isEntryNeedsAttention(loc.entry))
      : isEntryNeedsAttention(primaryEntry);
  const showImportedCheck = inLibrary && !needsAttention && !dangling;

  const externalTarget =
    !isDiffVersions && (!isAggregated || group?.locations.length === 1)
      ? resolveEntryLinkTarget(primaryEntry)
      : null;
  const linkTargetLabel = externalTarget
    ? t('skills.local.pointsToTarget', { target: externalTarget })
    : null;

  const sourceUrl =
    resolveLocalEntrySourceUrl(primaryEntry, librarySourceRefs) ??
    (group?.librarySkillId ? (librarySourceRefs?.get(group.librarySkillId) ?? null) : null) ??
    group?.locations
      .map((loc) => resolveLocalEntrySourceUrl(loc.entry, librarySourceRefs))
      .find((url) => Boolean(url)) ??
    null;

  const migrateLoc = group ? resolveMigratableLocationForGroup(group, sharedClient) : null;
  const canMigrateSingle =
    !isAggregated && canMigrateEntryToShared(primaryEntry, primaryClient, sharedClient);
  const singleConflict = !isAggregated && isEntryConflict(primaryEntry);
  const stripDiverged =
    isDiffVersions ||
    singleConflict ||
    props.stripItem?.kind === 'diff_versions' ||
    (!isAggregated && primaryEntry.libraryMatchesContent === false);
  const showInteractiveStrip =
    !stripDiverged && !dangling && Boolean(props.stripItem && props.stripState);

  const handleActivate = () => {
    if (bulkMode) {
      onToggleSelect?.();
      return;
    }
    if (isDiffVersions && group) {
      onToggleExpand?.(group.key);
      return;
    }
    if (dangling) return;
    onOpenDetail(primaryEntry, primaryClient);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      handleActivate();
    }
  };

  const handleRemoveClick = () => {
    if (group && group.locations.length > 1 && onRequestRemoveMulti) {
      onRequestRemoveMulti(group);
      return;
    }
    onRequestRemoveSingle(primaryEntry, primaryClient);
  };

  const menuItems: SkillRowActionItem[] = [
    ...(!dangling
      ? [
          {
            id: 'view-details',
            label: t('skills.common.viewDetails'),
            icon: <Eye className={ICON_CLS} />,
            onClick: () => onOpenDetail(primaryEntry, primaryClient),
          },
        ]
      : []),
    ...(!inLibrary && !dangling
      ? [
          {
            id: 'adopt-to-library',
            label: t('skills.common.adoptToLibrary'),
            icon: <DownloadSimple className={ICON_CLS} />,
            disabled: busyPath === primaryEntry.path,
            onClick: () => {
              if (isDiffVersions && group) {
                if (!expanded) onToggleExpand?.(group.key);
                return;
              }
              onAdoptEntry(primaryEntry, primaryClient);
            },
          },
        ]
      : []),
    ...(!isDiffVersions && primaryEntry.status === 'stale' && primaryEntry.installId
      ? [
          {
            id: 'sync-latest',
            label: t('skills.common.syncLatest'),
            icon: <ArrowsClockwise className={ICON_CLS} />,
            disabled: busyPath === primaryEntry.path,
            onClick: () => onSync(primaryEntry),
          },
        ]
      : []),
    ...(!isDiffVersions && primaryEntry.status === 'broken' && primaryEntry.installId
      ? [
          {
            id: 'fix-link',
            label: t('skills.common.fixLink'),
            icon: <Wrench className={ICON_CLS} />,
            disabled: busyPath === primaryEntry.path,
            onClick: () => onRepair(primaryEntry),
          },
        ]
      : []),
    ...(singleConflict && primaryEntry.librarySkillId && onCompareEntry
      ? [
          {
            id: 'compare-versions',
            label: t('skills.local.compareVersionsBtn'),
            icon: <ArrowsLeftRight className={ICON_CLS} />,
            onClick: () => onCompareEntry(primaryEntry, primaryClient),
          },
        ]
      : []),
    ...(!isDiffVersions && onMigrateToShared && (migrateLoc || canMigrateSingle)
      ? [
          {
            id: 'migrate-to-shared',
            label: t('skills.local.migrateToSharedAction'),
            icon: <ArrowBendUpRight className={ICON_CLS} />,
            onClick: () => {
              const target = migrateLoc
                ? { entry: migrateLoc.entry, client: migrateLoc.client }
                : { entry: primaryEntry, client: primaryClient };
              onMigrateToShared(target.entry, target.client);
            },
          },
        ]
      : []),
    {
      id: 'open-dir',
      label: t('skills.common.openContainingDir'),
      icon: <FolderOpen className={ICON_CLS} />,
      onClick: () => onOpenFolder(primaryEntry.path),
    },
    {
      id: 'remove',
      label: t('skills.common.remove'),
      icon: <Trash className={ICON_CLS} />,
      onClick: handleRemoveClick,
      danger: true,
      dividerBefore: true,
    },
  ];

  const {
    stripItem = null,
    stripState = null,
    stripBusy = false,
    stripSharedBusy = false,
    onStripToggleShared,
    onStripToggleClient,
    onStripToggleAll,
  } = props;
  const agentStripProps =
    showInteractiveStrip && stripItem && stripState
      ? {
          targets: stripState.clientTargets,
          disabled: stripBusy,
          sharedState: stripState.sharedState,
          sharedStatus: stripState.sharedStatus,
          sharedPath: stripState.sharedPath,
          sharedBusy: stripBusy || stripSharedBusy,
          onToggleShared: onStripToggleShared ? () => onStripToggleShared(stripItem) : undefined,
          onToggleClient: onStripToggleClient
            ? (target: Parameters<NonNullable<typeof onStripToggleClient>>[1]) =>
                onStripToggleClient(stripItem, target)
            : undefined,
          onToggleAll: onStripToggleAll ? () => onStripToggleAll(stripItem) : undefined,
        }
      : null;

  return {
    isAggregated,
    primaryEntry,
    primaryClient,
    isDiffVersions,
    title,
    description,
    dangling,
    showImportedCheck,
    showInteractiveStrip,
    agentStripProps,
    externalTarget,
    linkTargetLabel,
    sourceUrl,
    menuItems,
    handleActivate,
    handleKeyDown,
  };
}

export type LocalSkillItemModel = NonNullable<ReturnType<typeof buildLocalSkillItemModel>>;

/** Renders the shared bulk-selection checkbox for LocalSkillCard and LocalSkillRow. */
export function LocalSkillBulkCheckbox({
  props,
  model,
}: {
  props: LocalSkillItemProps;
  model: LocalSkillItemModel;
}) {
  if (!props.bulkMode) return null;
  return (
    <Checkbox
      checked={Boolean(props.selected)}
      aria-label={model.title}
      data-local-row-checkbox={model.primaryEntry.dirName}
      data-local-row-target={model.primaryClient.targetId}
      className="zv-bulk-check"
      onClick={(event) => event.stopPropagation()}
      onCheckedChange={() => props.onToggleSelect?.()}
    />
  );
}

/** Renders shared status/version/boundary inline indicators next to a local skill title. */
export function LocalSkillInlineBadges({
  props,
  model,
  t,
  extraAfterUniversal,
}: {
  props: LocalSkillItemProps;
  model: LocalSkillItemModel;
  t: TranslateFn;
  extraAfterUniversal?: React.ReactNode;
}) {
  const { group, expanded = false, alreadyInUniversal = false } = props;
  const { isAggregated, primaryEntry, isDiffVersions, dangling, showImportedCheck } = model;
  return (
    <>
      {showImportedCheck ? (
        <span
          role="img"
          data-local-row-imported="true"
          title={t('skills.local.importedTooltip')}
          aria-label={t('skills.local.importedTooltip')}
          className="inline-flex shrink-0 items-center text-status-ink"
        >
          <Check className="size-3.5" weight="bold" aria-hidden="true" />
        </span>
      ) : null}

      {isDiffVersions && group ? (
        <span
          data-local-row-diff-versions={group.distinctVersionCount}
          className="inline-flex shrink-0 items-center gap-1 text-[0.71875rem] font-medium tabular-nums text-amber-700 dark:text-amber-300 select-none"
        >
          <span aria-hidden="true" className="size-[6px] shrink-0 rounded-full bg-amber-500" />
          <span>{t('skills.local.versionsDiffLabel', { count: group.distinctVersionCount })}</span>
          <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
        </span>
      ) : null}

      {!isAggregated && alreadyInUniversal ? (
        <span
          data-local-row-in-universal="true"
          className="shrink-0 text-[0.6875rem] text-ink-3/85 select-none"
        >
          {t('skills.local.alreadyInUniversalHint')}
        </span>
      ) : null}

      {extraAfterUniversal}

      <SkillBoundaryTooltips
        scopeConflict={primaryEntry.scopeConflict}
        extra={
          dangling
            ? [t('skills.local.danglingLinkHint'), t('skills.local.badgeDanglingLink')]
            : null
        }
        stopPropagation
      />
    </>
  );
}

/** Renders the shared interactive collapsible agent strip with event isolation. */
export function LocalSkillAgentStripBox({
  props,
  model,
  t,
  summaryAlign,
  className,
  dataFooter,
}: {
  props: LocalSkillItemProps;
  model: LocalSkillItemModel;
  t: TranslateFn;
  summaryAlign: 'start' | 'end';
  className: string;
  dataFooter?: boolean;
}) {
  if (!model.agentStripProps) return null;
  const bulkMode = Boolean(props.bulkMode);
  return (
    <div
      data-local-card-footer={dataFooter ? 'true' : undefined}
      onClick={(event) => {
        if (!bulkMode) event.stopPropagation();
      }}
      onKeyDown={(event) => {
        if (!bulkMode && (event.key === 'Enter' || event.key === ' ')) event.stopPropagation();
      }}
      className={cn(className, bulkMode && 'pointer-events-none')}
    >
      <CollapsibleAgentIconStrip
        open={bulkMode ? false : Boolean(props.stripOpen)}
        onOpenChange={(next) => props.onStripOpenChange?.(next)}
        variant="item"
        summaryAlign={summaryAlign}
        expandLabel={t('skills.strip.expandClients')}
        collapseLabel={t('skills.strip.collapseClients')}
        stripProps={model.agentStripProps}
      />
    </div>
  );
}

/** Renders expanded diff-version branches for LocalSkillCard and LocalSkillRow. */
export function LocalSkillDiffBranchSection({
  props,
  className,
}: {
  props: LocalSkillItemProps;
  className?: string;
}) {
  const { group, sharedClient = null, busyPath = null } = props;
  if (!group) return null;
  return (
    <LocalDiffBranchList
      locations={group.locations}
      librarySkillId={group.librarySkillId}
      sharedClient={sharedClient}
      busyPath={busyPath}
      onViewBranch={props.onOpenDetail}
      onImportBranch={props.onAdoptBranch ?? props.onAdoptEntry}
      onMigrateBranch={props.onMigrateToShared}
      onOpenFolder={props.onOpenFolder}
      onRequestRemoveBranch={props.onRequestRemoveSingle}
      className={className}
    />
  );
}
