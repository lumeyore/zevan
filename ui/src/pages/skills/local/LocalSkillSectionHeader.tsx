import { ArrowBendUpRight, CircleNotch, DownloadSimple } from '@phosphor-icons/react';
import { useState } from 'react';
import {
  CollapsibleAgentIconStrip,
  formatGroupBatchBadge,
  type SkillAgentStripTarget,
  SkillGroupHeaderBar,
  type SkillRowActionItem,
  SkillRowActionsMenu,
} from '@/components/skills';
import { Badge } from '@/components/ui/badge';
import { useI18n } from '@/lib/i18n';
import type { SkillBatchJob } from '@/lib/skill-batch-jobs';
import { cn } from '@/lib/utils';
import type { LocalSkillGroupKind } from './local-skill-groups';
import type { GroupLocalStripProps } from './local-strip-helpers';

export interface LocalSkillSectionHeaderProps {
  sectionKey: string;
  kind: LocalSkillGroupKind;
  title: string;
  avatarUrl?: string;
  count: number;
  collapsed: boolean;
  note?: string | null;
  onEditNote?: () => void;
  bulkMode: boolean;
  selectedCount?: number;
  onToggleSelectGroup?: () => void;
  adoptableCount: number;
  migratableCount: number;
  stripState?: GroupLocalStripProps | null;
  sharedPath?: string | null;
  groupBusy?: boolean;
  groupSharedBusy?: boolean;
  activeGroupJob?: SkillBatchJob | null;
  stripOpen?: boolean;
  onStripOpenChange?: (next: boolean) => void;
  onToggleCollapse: (sectionKey: string) => void;
  onAdoptGroup?: () => void;
  onMigrateGroup?: () => void;
  onToggleGroupShared?: () => void;
  onToggleGroupClient?: (target: SkillAgentStripTarget) => void;
  onToggleGroupAll?: () => void;
}

/** Pure-white bordered collapsible header for one smart local skill group with bulk checkbox and strip */
export function LocalSkillSectionHeader({
  sectionKey,
  kind,
  title,
  avatarUrl,
  count,
  collapsed,
  note,
  onEditNote,
  bulkMode,
  selectedCount = 0,
  onToggleSelectGroup,
  adoptableCount,
  migratableCount,
  stripState,
  sharedPath,
  groupBusy = false,
  groupSharedBusy = false,
  activeGroupJob = null,
  stripOpen = false,
  onStripOpenChange,
  onToggleCollapse,
  onAdoptGroup,
  onMigrateGroup,
  onToggleGroupShared,
  onToggleGroupClient,
  onToggleGroupAll,
}: LocalSkillSectionHeaderProps) {
  const { t } = useI18n();
  const [imgFailed, setImgFailed] = useState(false);

  const isStandalone = kind === 'standalone';
  const showAvatar = kind === 'repo' && Boolean(avatarUrl) && !imgFailed;
  const effectiveBusy = groupBusy || Boolean(activeGroupJob);

  const menuItems: SkillRowActionItem[] = [
    ...(adoptableCount > 0 && onAdoptGroup
      ? [
          {
            id: 'group-adopt',
            label: t('skills.local.groupAdoptBtn'),
            icon: <DownloadSimple className="size-3.5" />,
            disabled: effectiveBusy,
            onClick: onAdoptGroup,
          } satisfies SkillRowActionItem,
        ]
      : []),
    ...(migratableCount > 0 && onMigrateGroup
      ? [
          {
            id: 'group-migrate',
            label: t('skills.local.groupMigrateBtn'),
            icon: <ArrowBendUpRight className="size-3.5" />,
            disabled: effectiveBusy,
            onClick: onMigrateGroup,
          } satisfies SkillRowActionItem,
        ]
      : []),
  ];

  const showRightStrip = !bulkMode && (Boolean(stripState) || menuItems.length > 0);
  const displayTitle = isStandalone ? t('skills.library.standaloneSection') : title;

  return (
    <SkillGroupHeaderBar
      title={displayTitle}
      count={count}
      collapsed={collapsed}
      standalone={isStandalone}
      note={note}
      onEditNote={!bulkMode ? onEditNote : undefined}
      editNoteLabel={note ? t('skills.groupNote.editAction') : t('skills.groupNote.addAction')}
      bulkMode={bulkMode}
      selectedCount={selectedCount}
      onToggleSelectGroup={onToggleSelectGroup}
      onToggleCollapse={() => onToggleCollapse(sectionKey)}
      headerAttrs={{ 'data-local-section-header': sectionKey }}
      toggleAttrs={{ 'data-local-section-toggle': sectionKey }}
      countAttrs={{ 'data-local-section-badge': sectionKey }}
      checkboxAttrs={{ 'data-group-bulk-checkbox': sectionKey }}
      leadingIcon={
        showAvatar ? (
          <img
            src={avatarUrl}
            alt=""
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
            className="size-4 shrink-0 rounded-[4px] object-cover"
          />
        ) : null
      }
      jobBadge={
        activeGroupJob ? (
          <Badge
            variant="secondary"
            data-local-section-job-badge={sectionKey}
            className="inline-flex shrink-0 items-center gap-1 rounded-[5px] px-1.5 py-0 text-[0.65625rem] font-normal tabular-nums text-ink-2"
          >
            <CircleNotch aria-hidden="true" className="size-2.5 animate-spin" />
            <span>{formatGroupBatchBadge(activeGroupJob, t)}</span>
          </Badge>
        ) : null
      }
      rightContent={
        showRightStrip ? (
          <div
            className={cn(
              'flex min-w-0 items-center justify-end gap-1.5',
              stripState ? 'min-w-[190px] flex-1' : 'shrink-0',
            )}
          >
            {stripState ? (
              <CollapsibleAgentIconStrip
                open={stripOpen}
                onOpenChange={(next) => onStripOpenChange?.(next)}
                variant="group"
                expandLabel={t('skills.strip.expandClients')}
                collapseLabel={t('skills.strip.collapseClients')}
                stripProps={{
                  targets: stripState.clientTargets,
                  groupMode: true,
                  disabled: effectiveBusy,
                  sharedState: stripState.sharedState,
                  sharedStatus: stripState.sharedStatus,
                  sharedCountText: stripState.sharedCountText,
                  sharedPath,
                  sharedBusy: effectiveBusy || groupSharedBusy,
                  onToggleShared: onToggleGroupShared,
                  onToggleClient: onToggleGroupClient,
                  onToggleAll: () => onToggleGroupAll?.(),
                }}
              />
            ) : null}
            {menuItems.length > 0 ? (
              <span onClick={(event) => event.stopPropagation()} className="inline-flex shrink-0">
                <SkillRowActionsMenu
                  items={menuItems}
                  ariaLabel={t('skills.local.groupMoreActionsAria')}
                  triggerClassName="size-6 rounded-[6px] opacity-70 group-hover:opacity-100 aria-expanded:opacity-100"
                />
              </span>
            ) : null}
          </div>
        ) : null
      }
    />
  );
}
