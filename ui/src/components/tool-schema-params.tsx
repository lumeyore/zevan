import { parseToolSchemaParams } from '@/components/tool-playground-dialog';
import type { ToolAnnotations } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { translate } from '@/lib/locale-store';

export interface ToolAnnotationBadge {
  // Badge key
  key: 'modify';
  // Localized badge label
  label: string;
  // Hover tooltip text
  title: string;
  // Badge CSS class list
  className: string;
}

const TOOL_MODIFY_BADGE_CLASS =
  'inline-flex shrink-0 items-center rounded-[5px] border border-amber-500/25 bg-amber-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium leading-tight text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300 select-none';

/** Return localized badges only for tools marked with destructive side effects */
export function resolveToolAnnotationBadges(
  annotations?: ToolAnnotations | null,
): ToolAnnotationBadge[] {
  if (annotations?.destructiveHint === true) {
    return [
      {
        key: 'modify',
        label: translate('upstreams.tools.modifyBadge'),
        title: translate('upstreams.tools.modifyTip'),
        className: TOOL_MODIFY_BADGE_CLASS,
      },
    ];
  }
  return [];
}

/** Render structured input schema parameter list inside expanded tool panel */
export function ToolSchemaParamsList({
  inputSchema,
}: {
  inputSchema?: Record<string, unknown> | null;
}) {
  const { t, plural } = useI18n();
  const schemaParams = parseToolSchemaParams(inputSchema);

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[0.6875rem] font-medium text-ink-3">
          {t('upstreams.tools.schemaTitle')}
        </span>
        {schemaParams.length > 0 && (
          <span className="text-[0.6875rem] tabular-nums text-ink-3">
            {plural(
              schemaParams.length,
              {
                one: t('upstreams.tools.schemaParamsOne'),
                other: t('upstreams.tools.schemaParamsOther'),
              },
              { count: schemaParams.length },
            )}
          </span>
        )}
      </div>

      {schemaParams.length === 0 ? (
        <div className="rounded-[6px] border border-dashed border-border bg-card/70 px-2.5 py-2 text-[0.71875rem] text-ink-3">
          {t('upstreams.tools.noParams')}
        </div>
      ) : (
        <div className="divide-y divide-border/70 rounded-[7px] border border-border bg-card">
          {schemaParams.map((param) => (
            <div key={param.name} className="px-2.5 py-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <code className="font-mono text-[0.71875rem] font-semibold text-foreground">
                  {param.name}
                </code>
                <span className="inline-flex items-center rounded-[5px] border border-border bg-card-subtle px-1.5 py-[1px] font-mono text-[0.65625rem] text-ink-2">
                  {param.typeLabel}
                </span>
                {param.required && (
                  <span className="inline-flex items-center rounded-[5px] border border-amber-500/30 bg-amber-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium text-amber-800 dark:text-amber-300">
                    {t('upstreams.tools.paramRequired')}
                  </span>
                )}
                {param.defaultText !== undefined && (
                  <span className="inline-flex items-center rounded-[5px] border border-border bg-secondary/70 px-1.5 py-[1px] font-mono text-[0.65625rem] text-ink-2">
                    {t('upstreams.tools.paramDefault', { value: param.defaultText })}
                  </span>
                )}
                {param.enumText && (
                  <span className="inline-flex items-center rounded-[5px] border border-border bg-secondary/70 px-1.5 py-[1px] font-mono text-[0.65625rem] text-ink-2">
                    {t('upstreams.tools.paramEnum', { value: param.enumText })}
                  </span>
                )}
              </div>
              {param.description && (
                <div className="mt-1 text-[0.71875rem] leading-relaxed text-ink-3 break-words">
                  {param.description}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
