import { ArrowsLeftRight, LinkSimple } from '@phosphor-icons/react';
import { SkillIcon, SkillRowActionsMenu } from '@/components/skills';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { LocalLocationCluster } from './LocalLocationCluster';
import {
  buildLocalSkillItemModel,
  LocalSkillAgentStripBox,
  LocalSkillBulkCheckbox,
  LocalSkillDiffBranchSection,
  LocalSkillInlineBadges,
  type LocalSkillItemProps,
} from './local-skill-item-model';

export type LocalSkillRowProps = LocalSkillItemProps;

/** Full-width Local Skills row with interactive Magpie AgentIconStrip for clean items */
export function LocalSkillRow(props: LocalSkillRowProps) {
  const { t } = useI18n();
  const model = buildLocalSkillItemModel(props, t);
  if (!model) return null;

  const { group, expanded = false, bulkMode = false, selected = false, onCompareGroup } = props;
  const {
    primaryEntry,
    primaryClient,
    isDiffVersions,
    title,
    description,
    dangling,
    agentStripProps,
    externalTarget,
    linkTargetLabel,
    sourceUrl,
    menuItems,
    handleActivate,
    handleKeyDown,
  } = model;

  const descText = description || t('skills.common.noDescription');
  const isExpandedDiff = Boolean(isDiffVersions && expanded && group);

  return (
    <div
      className={cn(
        'flex flex-col',
        isExpandedDiff && 'zv-surface-card overflow-hidden',
        isExpandedDiff && selected && 'border-primary',
      )}
    >
      <div
        role="button"
        tabIndex={0}
        aria-expanded={isDiffVersions ? expanded : undefined}
        data-local-skill-row={primaryEntry.dirName}
        data-local-skill-kind={group?.kind ?? 'single'}
        data-local-skill-target={primaryClient.targetId}
        data-local-skill-path={primaryEntry.path}
        data-row-selected={selected ? 'true' : undefined}
        onClick={handleActivate}
        onKeyDown={handleKeyDown}
        className={cn(
          'zv-focus-ring group relative z-0 flex items-center justify-between gap-3',
          isExpandedDiff ? 'min-h-[58px] px-3.5 py-2.5' : 'zv-ms-list-row',
          !isExpandedDiff && selected && 'border-primary',
          bulkMode || isDiffVersions || !dangling ? 'cursor-pointer' : 'cursor-default',
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <LocalSkillBulkCheckbox props={props} model={model} />

          <SkillIcon
            sourceUrl={sourceUrl}
            logoId={props.logoId}
            name={title}
            description={description}
            inRepoGroup={props.inRepoGroup}
            variant="bare"
            active={!dangling}
            dotClassName={isDiffVersions ? 'bg-amber-500' : undefined}
          />

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <span
                title={title}
                className="truncate text-[13.5px] font-[550] tracking-[-0.01em] text-foreground"
              >
                {title}
              </span>
              <LocalSkillInlineBadges
                props={props}
                model={model}
                t={t}
                extraAfterUniversal={
                  linkTargetLabel ? (
                    <span
                      data-local-row-link-target="true"
                      title={externalTarget ?? undefined}
                      className="hidden max-w-[180px] shrink-0 items-center gap-1 rounded-[5px] bg-[var(--zv-card-inner)] px-1.5 py-[1px] font-mono text-[11px] text-ink-3/90 xl:inline-flex"
                    >
                      <LinkSimple className="size-3 shrink-0 text-ink-3" aria-hidden="true" />
                      <span className="truncate">{linkTargetLabel}</span>
                    </span>
                  ) : null
                }
              />
            </div>

            <div className="mt-0.5 flex min-w-0 items-center text-[12.5px] text-ink-3">
              <span title={descText} className="min-w-0 flex-1 truncate">
                {descText}
              </span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {isDiffVersions && group ? (
            <LocalLocationCluster kind={group.kind} locations={group.locations} />
          ) : agentStripProps ? (
            <LocalSkillAgentStripBox
              props={props}
              model={model}
              t={t}
              summaryAlign="end"
              className="flex max-w-[300px] shrink-0 items-center justify-end"
            />
          ) : null}

          {!bulkMode ? (
            <div
              data-skill-row-actions={primaryEntry.dirName}
              onClick={(event) => event.stopPropagation()}
              className="flex shrink-0 items-center gap-1.5"
            >
              {isDiffVersions && group && onCompareGroup ? (
                <button
                  type="button"
                  data-local-row-cta="compare"
                  onClick={(event) => {
                    event.stopPropagation();
                    onCompareGroup(group);
                  }}
                  className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-border-strong bg-[var(--zv-card-inner)] px-2 text-[0.71875rem] font-medium text-foreground transition-colors hover:bg-surface-hover cursor-pointer"
                >
                  <ArrowsLeftRight className="size-3.5" aria-hidden="true" />
                  <span>{t('skills.local.compareVersionsBtn')}</span>
                </button>
              ) : null}
              <SkillRowActionsMenu
                items={menuItems}
                triggerClassName="size-6 rounded-[6px] opacity-60 group-hover:opacity-100 aria-expanded:opacity-100"
              />
            </div>
          ) : null}
        </div>
      </div>

      {isExpandedDiff ? <LocalSkillDiffBranchSection props={props} /> : null}
    </div>
  );
}
