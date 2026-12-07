import { parseToolSchemaParams } from '@/components/tool-playground-dialog';
import type { ToolAnnotations } from '@/lib/api';

export interface ToolAnnotationBadge {
  // 标签键名
  key: 'modify';
  // 标签文案
  label: '修改';
  // 悬停说明
  title: string;
  // 标签样式类
  className: string;
}

const TOOL_MODIFY_BADGE: ToolAnnotationBadge = {
  key: 'modify',
  label: '修改',
  title: '可能修改外部数据或状态',
  className:
    'inline-flex shrink-0 items-center rounded-[5px] border border-amber-500/25 bg-amber-500/10 px-1.5 py-[1px] text-[0.65625rem] font-medium leading-tight text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300 select-none',
};

/** 仅标记具有写入或破坏性副作用的工具注解 */
export function resolveToolAnnotationBadges(
  annotations?: ToolAnnotations | null,
): ToolAnnotationBadge[] {
  if (annotations?.destructiveHint === true) {
    return [TOOL_MODIFY_BADGE];
  }
  return [];
}

/** 渲染工具展开面板内的结构化入参 Schema 参数清单 */
export function ToolSchemaParamsList({
  inputSchema,
}: {
  inputSchema?: Record<string, unknown> | null;
}) {
  const schemaParams = parseToolSchemaParams(inputSchema);

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[0.6875rem] font-medium text-ink-3">入参 Schema</span>
        {schemaParams.length > 0 && (
          <span className="text-[0.6875rem] tabular-nums text-ink-3">
            {schemaParams.length} 项参数
          </span>
        )}
      </div>

      {schemaParams.length === 0 ? (
        <div className="rounded-[6px] border border-dashed border-border bg-card/70 px-2.5 py-2 text-[0.71875rem] text-ink-3">
          无入参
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
                    必填
                  </span>
                )}
                {param.defaultText !== undefined && (
                  <span className="inline-flex items-center rounded-[5px] border border-border bg-secondary/70 px-1.5 py-[1px] font-mono text-[0.65625rem] text-ink-2">
                    默认: {param.defaultText}
                  </span>
                )}
                {param.enumText && (
                  <span className="inline-flex items-center rounded-[5px] border border-border bg-secondary/70 px-1.5 py-[1px] font-mono text-[0.65625rem] text-ink-2">
                    可选: {param.enumText}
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
