import { WarningCircle } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { InfoTooltip } from '@/components/info-tooltip';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import {
  formatScopeConflictHint,
  formatSecurityWarning,
  formatShadowWarningHint,
} from '@/lib/skill-boundary';
import type { SkillScopeConflictDto, SkillSecurityWarningDto } from '@/lib/skills-api';
import { cn } from '@/lib/utils';

export interface SkillSecurityWarningListProps {
  warnings: readonly SkillSecurityWarningDto[];
  itemAttr: 'data-security-warning-item' | 'data-scan-warning-item';
  labelClassName?: string;
  hintClassName?: string;
  itemClassName?: string;
}

export interface SkillSecurityWarningBoxProps
  extends Omit<SkillSecurityWarningListProps, 'itemAttr'> {
  title: string;
  description?: string;
  boxAttr: 'data-add-security-warnings' | 'data-pull-warnings-banner';
  itemAttr?: SkillSecurityWarningListProps['itemAttr'];
  onDismiss?: () => void;
  className?: string;
  listWrapperClassName?: string;
  children?: ReactNode;
}

/** Renders localized pre-import or scan security warnings using bounded warning codes. */
export function SkillSecurityWarningList({
  warnings,
  itemAttr,
  labelClassName,
  hintClassName,
  itemClassName = 'text-[0.6875rem]',
}: SkillSecurityWarningListProps) {
  const { t } = useI18n();
  return (
    <>
      {warnings.map((w) => {
        const formatted = formatSecurityWarning(w, t);
        const attrProps = { [itemAttr]: w.code ?? w.category };
        return (
          <div
            key={`${w.filePath}:${w.line}:${w.code ?? w.category}:${w.excerpt}`}
            {...attrProps}
            className={itemClassName}
          >
            {formatted.location ? (
              <>
                <span className="font-mono">{formatted.location}</span>{' '}
              </>
            ) : null}
            <span className={cn(labelClassName)}>[{formatted.label}]</span>{' '}
            <span className={cn(hintClassName)}>{formatted.hint}</span>
          </div>
        );
      })}
    </>
  );
}

/** Shared amber warning panel used by SkillAddModal and upstream Git pull notices. */
export function SkillSecurityWarningBox({
  warnings,
  title,
  description,
  boxAttr,
  onDismiss,
  className,
  listWrapperClassName,
  itemAttr = 'data-security-warning-item',
  labelClassName = 'text-amber-700 dark:text-amber-300',
  hintClassName = 'text-ink-3',
  itemClassName = 'text-[0.71875rem] text-ink-2',
  children,
}: SkillSecurityWarningBoxProps) {
  const { t } = useI18n();
  if (warnings.length === 0) return null;
  const attrProps = { [boxAttr]: 'true' };
  return (
    <div
      {...attrProps}
      className={cn('rounded-[8px] border border-amber-500/35 bg-amber-500/10 p-3', className)}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[0.75rem] font-semibold text-amber-800 dark:text-amber-300">
          <WarningCircle className="size-4 shrink-0" weight="fill" />
          <span>{title}</span>
        </div>
        {onDismiss ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-pull-warnings-dismiss="true"
            onClick={onDismiss}
          >
            {t('common.close')}
          </Button>
        ) : null}
      </div>
      {description ? <p className="mt-1.5 text-[0.71875rem] text-ink-2">{description}</p> : null}
      <div className={cn('mt-1.5 space-y-1', listWrapperClassName)}>
        <SkillSecurityWarningList
          warnings={warnings}
          itemAttr={itemAttr}
          labelClassName={labelClassName}
          hintClassName={hintClassName}
          itemClassName={itemClassName}
        />
      </div>
      {children}
    </div>
  );
}

/** Conditional boundary InfoTooltip consolidating multiple row notices into one popover. */
export function SkillBoundaryTooltips({
  scopeConflict,
  shadowWarning,
  shadowWarningContent,
  extra,
  stopPropagation,
}: {
  scopeConflict?: SkillScopeConflictDto | null;
  shadowWarning?: string | null;
  shadowWarningContent?: string | null;
  extra?: readonly [string, string] | null;
  stopPropagation?: boolean;
}) {
  const { t } = useI18n();
  const tips: Array<readonly [string, string]> = [];
  if (extra) tips.push(extra);
  if (scopeConflict) {
    tips.push([formatScopeConflictHint(scopeConflict, t), t('skills.scopeConflict.aria')]);
  }
  const customShadow = shadowWarningContent?.trim();
  if (customShadow) {
    tips.push([customShadow, t('skills.shadowWarning.aria')]);
  } else if (shadowWarning?.trim()) {
    tips.push([formatShadowWarningHint(t), t('skills.shadowWarning.aria')]);
  }
  if (tips.length === 0) return null;
  if (tips.length === 1) {
    return (
      <InfoTooltip
        content={tips[0][0]}
        ariaLabel={tips[0][1]}
        stopPropagation={stopPropagation}
        side="top"
      />
    );
  }
  return (
    <InfoTooltip
      content={
        <div data-merged-boundary-tooltip="true" className="space-y-1.5">
          {tips.map(([text, label]) => (
            <p key={label}>{text}</p>
          ))}
        </div>
      }
      ariaLabel={tips.map(([, label]) => label).join(' / ')}
      stopPropagation={stopPropagation}
      side="top"
    />
  );
}
