import { ArrowsLeftRight, LinkSimple } from '@phosphor-icons/react';
import { SkillIcon, SkillRowActionsMenu } from '@/components/skills';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { cn, resolveCardGradientTone } from '@/lib/utils';
import { LocalLocationCluster } from './LocalLocationCluster';
import {
  buildLocalSkillItemModel,
  LocalSkillAgentStripBox,
  LocalSkillBulkCheckbox,
  LocalSkillDiffBranchSection,
  LocalSkillInlineBadges,
  type LocalSkillItemProps,
} from './local-skill-item-model';

export type LocalSkillCardProps = LocalSkillItemProps;

/** Responsive 3-column Local Skills card with interactive Magpie AgentIconStrip for clean items */
export function LocalSkillCard(props: LocalSkillCardProps) {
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

  const showDiffFooter = Boolean(isDiffVersions && group);
  const descText = description || t('skills.common.noDescription');

  return (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={isDiffVersions ? expanded : undefined}
      data-local-skill-card={primaryEntry.dirName}
      data-card-tone={resolveCardGradientTone(primaryEntry.dirName)}
      data-local-skill-kind={group?.kind ?? 'single'}
      data-local-skill-target={primaryClient.targetId}
      data-local-skill-path={primaryEntry.path}
      data-row-selected={selected ? 'true' : undefined}
      onClick={handleActivate}
      onKeyDown={handleKeyDown}
      className={cn(
        'zv-ms-card zv-focus-ring group h-full shadow-none',
        !(isDiffVersions && expanded) && 'h-[152px]',
        bulkMode || isDiffVersions || !dangling ? 'cursor-pointer' : 'cursor-default',
        selected && 'border-primary',
        isDiffVersions && expanded && 'col-span-full',
      )}
    >
      {/* Layer 1: outer card header (24px) */}
      <div data-local-card-header="true" className="zv-ms-card-head">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <LocalSkillBulkCheckbox props={props} model={model} />

          <SkillIcon
            sourceUrl={sourceUrl}
            variant="card"
            logoId={props.logoId}
            name={title}
            description={description}
            inRepoGroup={props.inRepoGroup}
            disabled={dangling}
            statusDot={
              !dangling && !isDiffVersions
                ? { label: t('skills.strip.statusInstalled'), status: 'active' }
                : undefined
            }
          />

          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span title={title} className="zv-card-title truncate text-[13.5px]">
              {title}
            </span>
            <LocalSkillInlineBadges props={props} model={model} t={t} />
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!bulkMode ? (
            <div
              data-skill-row-actions={primaryEntry.dirName}
              onClick={(event) => event.stopPropagation()}
              className="shrink-0"
            >
              <SkillRowActionsMenu
                items={menuItems}
                triggerClassName="size-6 rounded-[6px] opacity-60 group-hover:opacity-100 aria-expanded:opacity-100"
              />
            </div>
          ) : null}
        </div>
      </div>

      {/* Layer 2: inset 76px inner box with top tags/link and 2-line centered description */}
      <div data-ms-card-inner="true" className="zv-ms-card-inner">
        {linkTargetLabel ? (
          <div
            data-local-row-link-target="true"
            title={externalTarget ?? undefined}
            className="flex h-[20px] shrink-0 min-w-0 items-center gap-1 font-mono text-[11.5px] text-ink-3/90"
          >
            <LinkSimple className="size-3 shrink-0 text-ink-3" aria-hidden="true" />
            <span className="truncate">{linkTargetLabel}</span>
          </div>
        ) : null}

        <div className="zv-ms-card-desc-wrap">
          <p
            data-local-card-description="true"
            title={descText}
            className="zv-ms-card-desc line-clamp-2"
          >
            {descText}
          </p>
        </div>
      </div>

      {/* Layer 3: bottom gray footer strip */}
      {showDiffFooter && group ? (
        <div data-local-card-footer="true" className="zv-card-footer zv-ms-card-foot">
          <div className="flex min-w-0 items-center gap-1.5">
            <LocalLocationCluster kind={group.kind} locations={group.locations} align="start" />
          </div>

          {!bulkMode && onCompareGroup ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-local-row-cta="compare"
              onClick={(event) => {
                event.stopPropagation();
                onCompareGroup(group);
              }}
            >
              <ArrowsLeftRight className="size-3.5" aria-hidden="true" />
              <span>{t('skills.local.compareVersionsBtn')}</span>
            </Button>
          ) : null}
        </div>
      ) : agentStripProps ? (
        <LocalSkillAgentStripBox
          props={props}
          model={model}
          t={t}
          summaryAlign="start"
          className="zv-card-footer zv-ms-card-foot"
          dataFooter
        />
      ) : null}

      {isDiffVersions && expanded ? (
        <LocalSkillDiffBranchSection props={props} className="mt-1 rounded-[8px]" />
      ) : null}
    </div>
  );
}
