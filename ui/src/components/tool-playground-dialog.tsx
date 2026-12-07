import {
  ArrowsClockwise,
  ArrowsInSimple,
  ArrowsOutSimple,
  Code,
  Play,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import { motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label, Textarea } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  getPopoverMotionProps,
} from '@/components/ui/overlays';
import {
  type CallUpstreamToolResult,
  callUpstreamTool,
  type PlaygroundContentBlock,
} from '@/lib/api';
import { formatDuration, formatDurationExactMs } from '@/lib/format';
import { useCopyFeedback } from '@/lib/toast';
import { cn } from '@/lib/utils';

export interface ParsedSchemaParam {
  name: string;
  typeLabel: string;
  required: boolean;
  defaultText?: string;
  enumText?: string;
  description?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveSchemaTypeLabel(prop: Record<string, unknown>): string {
  if (typeof prop.type === 'string') {
    if (prop.type === 'array' && isPlainRecord(prop.items)) {
      const itemType = resolveSchemaTypeLabel(prop.items);
      return itemType && itemType !== 'any' ? `array<${itemType}>` : 'array';
    }
    return prop.type;
  }
  if (Array.isArray(prop.type)) {
    const parts = prop.type.filter((item): item is string => typeof item === 'string');
    if (parts.length > 0) return parts.join(' | ');
  }
  const unionCandidates = Array.isArray(prop.anyOf)
    ? prop.anyOf
    : Array.isArray(prop.oneOf)
      ? prop.oneOf
      : null;
  if (unionCandidates) {
    const labels = unionCandidates
      .filter(isPlainRecord)
      .map((item) => resolveSchemaTypeLabel(item))
      .filter((label) => label && label !== 'any');
    if (labels.length > 0) {
      return Array.from(new Set(labels)).join(' | ');
    }
  }
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    return 'enum';
  }
  return 'any';
}

/** 解析 MCP 工具 JSON Schema 的 properties 与 required 并前置必填项 */
export function parseToolSchemaParams(
  inputSchema?: Record<string, unknown> | null,
): ParsedSchemaParam[] {
  if (!isPlainRecord(inputSchema) || !isPlainRecord(inputSchema.properties)) {
    return [];
  }

  const requiredSet = new Set<string>(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((item): item is string => typeof item === 'string')
      : [],
  );

  const params: ParsedSchemaParam[] = [];
  for (const [name, rawProp] of Object.entries(inputSchema.properties)) {
    const prop = isPlainRecord(rawProp) ? rawProp : {};
    const defaultText =
      'default' in prop && prop.default !== undefined ? JSON.stringify(prop.default) : undefined;

    let enumText: string | undefined;
    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      enumText = prop.enum.map((item) => JSON.stringify(item)).join(' / ');
    } else if ('const' in prop && prop.const !== undefined) {
      enumText = JSON.stringify(prop.const);
    }

    const description =
      typeof prop.description === 'string' && prop.description.trim()
        ? prop.description.trim()
        : undefined;

    params.push({
      name,
      typeLabel: resolveSchemaTypeLabel(prop),
      required: requiredSet.has(name),
      defaultText,
      enumText,
      description,
    });
  }

  return params.sort((a, b) => Number(b.required) - Number(a.required));
}

function buildPlaceholderValue(schema: Record<string, unknown>, depth = 0): unknown {
  if ('default' in schema && schema.default !== undefined) {
    return schema.default;
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum[0];
  }
  if ('const' in schema && schema.const !== undefined) {
    return schema.const;
  }

  let primaryType: string | undefined;
  if (typeof schema.type === 'string') {
    primaryType = schema.type;
  } else if (Array.isArray(schema.type)) {
    primaryType = schema.type.find(
      (item): item is string => typeof item === 'string' && item !== 'null',
    );
  } else {
    const unionCandidates = Array.isArray(schema.anyOf)
      ? schema.anyOf
      : Array.isArray(schema.oneOf)
        ? schema.oneOf
        : null;
    const firstNonNull = unionCandidates?.find(
      (item) => isPlainRecord(item) && item.type !== 'null',
    );
    if (isPlainRecord(firstNonNull)) {
      return buildPlaceholderValue(firstNonNull, depth + 1);
    }
  }

  switch (primaryType) {
    case 'string':
      return '';
    case 'integer':
    case 'number':
      return 0;
    case 'boolean':
      return false;
    case 'array':
      return [];
    case 'object':
      return depth < 2 ? buildObjectFromRequiredFields(schema, depth + 1) : {};
    default:
      return '';
  }
}

function buildObjectFromRequiredFields(
  schema: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  const requiredNames = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === 'string')
    : [];
  if (requiredNames.length === 0) {
    return {};
  }
  const properties = isPlainRecord(schema.properties) ? schema.properties : {};
  const out: Record<string, unknown> = {};
  for (const fieldName of requiredNames) {
    const fieldSchema = properties[fieldName];
    out[fieldName] = isPlainRecord(fieldSchema) ? buildPlaceholderValue(fieldSchema, depth) : '';
  }
  return out;
}

/** 按入参结构生成初始模板 */
export function buildInitialArgsJson(inputSchema?: Record<string, unknown> | null): string {
  if (!isPlainRecord(inputSchema)) {
    return '{}';
  }
  const obj = buildObjectFromRequiredFields(inputSchema, 0);
  return Object.keys(obj).length === 0 ? '{}' : JSON.stringify(obj, null, 2);
}

export type ArgsJsonValidationResult =
  | { valid: true; value: Record<string, unknown> }
  | { valid: false; error: string };

/** 校验试运行入参 JSON 对象 */
export function validateArgsJson(raw: string): ArgsJsonValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      error: '请输入合法的 JSON 对象（无参数可填写 {}）',
    };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isPlainRecord(parsed)) {
      return {
        valid: false,
        error: '入参根节点必须为 JSON 对象（例如 {}），不支持数组或标量',
      };
    }
    return { valid: true, value: parsed };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '语法错误';
    return { valid: false, error: `JSON 语法错误：${msg}` };
  }
}

function tryPrettyJsonText(rawText: string): { text: string; parsed?: unknown } {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return { text: rawText };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return { text: JSON.stringify(parsed, null, 2), parsed };
  } catch {
    return { text: rawText };
  }
}

function formatContentBlock(block: PlaygroundContentBlock): string {
  if (block.type === 'text' && typeof block.text === 'string') {
    return tryPrettyJsonText(block.text).text;
  }
  if (block.type === 'image') {
    const mime = block.mimeType || 'image';
    const len = typeof block.data === 'string' ? block.data.length : 0;
    return `[图片 ${mime} · Base64 长度 ${len}]`;
  }
  if (block.type === 'audio') {
    const mime = block.mimeType || 'audio';
    const len = typeof block.data === 'string' ? block.data.length : 0;
    return `[音频 ${mime} · Base64 长度 ${len}]`;
  }
  if (block.type === 'resource' && isPlainRecord(block.resource)) {
    const uri = typeof block.resource.uri === 'string' ? block.resource.uri : '';
    if (typeof block.resource.text === 'string') {
      return uri ? `[资源 ${uri}]\n${block.resource.text}` : block.resource.text;
    }
    return JSON.stringify(block.resource, null, 2);
  }
  if (block.type === 'resource_link') {
    const label = [block.name, block.uri].filter(Boolean).join(' · ');
    return label ? `[资源链接] ${label}` : JSON.stringify(block, null, 2);
  }
  return JSON.stringify(block, null, 2);
}

/** 格式化试运行响应文本 */
export function formatPlaygroundOutput(result: CallUpstreamToolResult): string {
  if (!result.ok && !result.isError) {
    return result.error || '调用失败';
  }

  const blocks = Array.isArray(result.content) ? result.content : [];
  const hasStructured = result.structuredContent !== undefined && result.structuredContent !== null;

  // 去重 `CallToolResult::structured()` 附带的重复文本块
  let skipDuplicateTextBlock = false;
  if (
    hasStructured &&
    blocks.length === 1 &&
    blocks[0]?.type === 'text' &&
    typeof blocks[0].text === 'string'
  ) {
    const maybeParsed = tryPrettyJsonText(blocks[0].text);
    if (
      maybeParsed.parsed !== undefined &&
      JSON.stringify(maybeParsed.parsed) === JSON.stringify(result.structuredContent)
    ) {
      skipDuplicateTextBlock = true;
    }
  }

  const sections: string[] = [];
  if (!skipDuplicateTextBlock && blocks.length > 0) {
    sections.push(blocks.map(formatContentBlock).join('\n\n'));
  }
  if (hasStructured) {
    const structuredText = JSON.stringify(result.structuredContent, null, 2);
    if (sections.length > 0) {
      sections.push(`structuredContent:\n${structuredText}`);
    } else {
      sections.push(structuredText);
    }
  }

  if (sections.length > 0) {
    return sections.join('\n\n');
  }
  if (result.error) {
    return result.error;
  }
  return '（工具返回空内容）';
}

export interface ToolPlaygroundTarget {
  originalName: string;
  description?: string | null;
  inputSchema?: Record<string, unknown> | null;
}

export interface ToolPlaygroundCardProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: string;
  upstreamName: string;
  upstreamTitle?: string | null;
  upstreamDisabled: boolean;
  tool: ToolPlaygroundTarget | null;
  isToolAllowed: boolean;
  onAfterRun?: () => void;
}

/** 渲染右下角非阻塞单工具试运行悬浮卡片及宽窗视图 */
export function ToolPlaygroundCard({
  open,
  onOpenChange,
  scope,
  upstreamName,
  upstreamTitle,
  upstreamDisabled,
  tool,
  isToolAllowed,
  onAfterRun,
}: ToolPlaygroundCardProps) {
  const [argsText, setArgsText] = useState('{}');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<CallUpstreamToolResult | null>(null);
  const [expanded, setExpanded] = useState(false);
  const { copied, copy: copyResult, reset: resetCopied } = useCopyFeedback();
  const runSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const toolInputSchemaRef = useRef(tool?.inputSchema);
  toolInputSchemaRef.current = tool?.inputSchema;
  const toolOriginalName = tool?.originalName;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      runSeqRef.current += 1;
      setRunning(false);
      setExpanded(false);
      setResult(null);
      setArgsText('{}');
      resetCopied();
      return;
    }
    if (!toolOriginalName) return;
    void scope;
    void upstreamName;
    runSeqRef.current += 1;
    setArgsText(buildInitialArgsJson(toolInputSchemaRef.current));
    setRunning(false);
    setResult(null);
    resetCopied();
  }, [open, scope, upstreamName, toolOriginalName, resetCopied]);

  const validation = useMemo(() => validateArgsJson(argsText), [argsText]);
  const schemaParams = useMemo(() => parseToolSchemaParams(tool?.inputSchema), [tool?.inputSchema]);
  const formattedOutput = useMemo(() => (result ? formatPlaygroundOutput(result) : ''), [result]);

  const handleResetTemplate = () => setArgsText(buildInitialArgsJson(tool?.inputSchema));
  const handleFormatArgs = () => {
    if (validation.valid) setArgsText(JSON.stringify(validation.value, null, 2));
  };

  const handleRun = useCallback(async () => {
    if (!tool || running || upstreamDisabled || !validation.valid) return;
    const seq = ++runSeqRef.current;
    setRunning(true);
    resetCopied();
    try {
      const res = await callUpstreamTool(scope, upstreamName, {
        toolName: tool.originalName,
        arguments: validation.value,
      });
      if (!mountedRef.current || seq !== runSeqRef.current) return;
      setResult(res);
      onAfterRun?.();
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== runSeqRef.current) return;
      setResult({
        ok: false,
        isError: false,
        durationMs: 0,
        content: [],
        error: err instanceof Error && err.message ? err.message : '试运行请求失败',
      });
    } finally {
      if (mountedRef.current && seq === runSeqRef.current) {
        setRunning(false);
      }
    }
  }, [tool, running, upstreamDisabled, validation, scope, upstreamName, onAfterRun, resetCopied]);

  const handleCopyResult = async () => {
    if (!formattedOutput) return;
    await copyResult(formattedOutput, '已复制响应 JSON');
  };

  const reduce = useReducedMotion();

  if (!open || !tool) return null;

  const renderStatusBadge = () => {
    const dur = result ? formatDuration(result.durationMs) : '';
    const [variant, text] = running
      ? (['warning', '调用中…'] as const)
      : !result
        ? (['secondary', '待运行'] as const)
        : result.ok
          ? (['success', `${dur} · 200 OK`] as const)
          : result.isError
            ? (['warning', `${dur} · 工具错误`] as const)
            : (['danger', `${dur} · 调用失败`] as const);
    return (
      <Badge
        variant={variant}
        title={result ? formatDurationExactMs(result.durationMs) : undefined}
        className="rounded-[6px] font-mono tabular-nums"
      >
        {text}
      </Badge>
    );
  };

  const renderFeedbackBody = (isWide: boolean) => {
    if (running) {
      return (
        <div className="flex min-h-[72px] items-center justify-center gap-2 rounded-[8px] border border-amber-500/35 bg-amber-500/10 px-3 py-3.5 text-[0.75rem] font-medium text-amber-800 dark:border-amber-400/35 dark:bg-amber-400/14 dark:text-amber-300">
          <ArrowsClockwise className="size-3.5 shrink-0 animate-spin" />
          <span className="truncate">
            正在调用 {upstreamName}__{tool.originalName}…
          </span>
        </div>
      );
    }

    if (result === null) {
      return (
        <div className="flex min-h-[72px] items-center justify-center rounded-[8px] border border-dashed border-border-strong bg-card-subtle px-3 py-3.5 text-center text-[0.75rem] text-ink-3">
          点击「运行测试」查看返回结果
        </div>
      );
    }

    return (
      <div className="flex min-h-0 flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2 text-[0.6875rem] text-ink-3">
          <span className="font-medium text-ink-2">响应结果</span>
          <button
            type="button"
            onClick={() => void handleCopyResult()}
            className={cn(
              'inline-flex h-5.5 items-center gap-1 rounded-[5px] border px-1.5 text-[0.65625rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer',
              copied
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : 'border-border bg-card text-ink-2 hover:border-border-strong hover:text-foreground',
            )}
          >
            <CopyStateIcon copied={copied} className="size-3" />
            <span>{copied ? '已复制' : '复制 JSON'}</span>
          </button>
        </div>

        <pre
          className={cn(
            'w-full overflow-x-auto overflow-y-auto rounded-[8px] border px-3 py-2.5 font-mono text-[0.71875rem] leading-relaxed whitespace-pre-wrap break-words select-text',
            isWide ? 'max-h-[46vh] min-h-[9rem]' : 'max-h-44 min-h-[4.25rem]',
            result.ok
              ? 'border-emerald-500/35 bg-card-subtle text-emerald-800 dark:border-emerald-400/38 dark:text-emerald-300'
              : result.isError
                ? 'border-amber-500/35 bg-amber-500/8 text-amber-900 dark:text-amber-200'
                : 'border-red-500/35 bg-red-500/8 text-red-700 dark:text-red-300',
          )}
        >
          {formattedOutput}
        </pre>
      </div>
    );
  };

  return (
    <>
      {!expanded && (
        <motion.section
          aria-label={`单工具试运行 ${tool.originalName}`}
          {...getPopoverMotionProps(reduce)}
          className="absolute right-3.5 bottom-3.5 z-30 flex w-[468px] max-w-[calc(100%-28px)] origin-bottom-right flex-col gap-2.5 rounded-[10px] border border-border-strong bg-popover p-4 text-popover-foreground shadow-[0_20px_44px_-14px_rgba(15,23,42,0.22),0_0_0_1px_rgba(17,18,20,0.08)] dark:shadow-[0_22px_48px_-14px_rgba(0,0,0,0.65),0_0_0_1px_rgba(255,255,255,0.1)]"
        >
          {/* 顶栏标题、状态徽章与展开关闭 */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <strong className="shrink-0 text-[0.8125rem] font-semibold text-foreground">
                单工具试运行
              </strong>
              <span className="truncate rounded-[6px] border border-border bg-secondary px-2 py-0.5 font-mono text-[0.6875rem] font-semibold text-foreground">
                {tool.originalName}
              </span>
              {!isToolAllowed && (
                <Badge variant="warning" className="shrink-0 rounded-[5px] px-1.5 py-[1px]">
                  仅调试
                </Badge>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {renderStatusBadge()}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setExpanded(true)}
                className="h-6 rounded-[6px] px-1.5 text-[0.6875rem] text-ink-2 hover:text-foreground"
              >
                <ArrowsOutSimple className="size-3" />
                展开
              </Button>
              <button
                type="button"
                aria-label="关闭试运行卡"
                onClick={() => onOpenChange(false)}
                className="relative inline-flex size-6 items-center justify-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer after:content-[''] after:absolute after:-inset-1"
              >
                <X className="size-3.5" />
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-1.5 text-[0.6875rem] text-ink-3">
            <span className="font-medium text-ink-2">请求参数</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={running}
                onClick={handleResetTemplate}
                className="rounded-[5px] px-1.5 py-0.5 text-[0.65625rem] text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-45 cursor-pointer"
              >
                重置
              </button>
              <button
                type="button"
                disabled={running || !validation.valid}
                onClick={handleFormatArgs}
                className="rounded-[5px] px-1.5 py-0.5 text-[0.65625rem] text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-45 cursor-pointer"
              >
                格式化
              </button>
            </div>
          </div>

          {/* 入参编辑区 */}
          <div className="space-y-1.5">
            {schemaParams.length > 0 && (
              <div className="flex flex-wrap items-center gap-1 text-[0.65625rem]">
                {schemaParams.slice(0, 6).map((p) => (
                  <span
                    key={p.name}
                    title={
                      p.description
                        ? `${p.name} (${p.typeLabel}): ${p.description}`
                        : `${p.name} (${p.typeLabel})`
                    }
                    className={cn(
                      'inline-flex items-center gap-0.5 rounded-[5px] border px-1.5 py-[1px] font-mono',
                      p.required
                        ? 'border-border-strong bg-card text-foreground'
                        : 'border-border bg-card-subtle text-ink-3',
                    )}
                  >
                    <span>{p.name}</span>
                    {p.required && <span className="text-amber-600 dark:text-amber-400">*</span>}
                    <span className="opacity-70">:{p.typeLabel}</span>
                  </span>
                ))}
                {schemaParams.length > 6 && (
                  <span className="text-ink-3">+{schemaParams.length - 6}</span>
                )}
              </div>
            )}
            <Textarea
              aria-label="试运行入参 JSON"
              value={argsText}
              onChange={(e) => setArgsText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleRun();
                }
              }}
              rows={3}
              spellCheck={false}
              placeholder="{}"
              className={cn(
                'min-h-[3.5rem] max-h-28 resize-y rounded-[8px] bg-card-subtle px-2.5 py-2 font-mono text-[0.75rem] leading-relaxed',
                !validation.valid && 'border-destructive/60 focus-visible:ring-destructive/20',
              )}
            />
            {!validation.valid && (
              <div className="inline-flex items-center gap-1 text-[0.6875rem] text-destructive">
                <WarningCircle weight="fill" className="size-3.5 shrink-0" />
                <span>{validation.error}</span>
              </div>
            )}
          </div>

          {/* 执行动作条 */}
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-mono text-[0.6875rem] text-ink-3">
              {upstreamTitle || upstreamName} · {scope === 'global' ? '全局' : scope}
            </span>
            <Button
              type="button"
              size="sm"
              disabled={running || !validation.valid || upstreamDisabled}
              onClick={() => void handleRun()}
              className={cn(
                'h-7 shrink-0 rounded-[7px] px-3 text-[0.75rem]',
                running &&
                  'border border-amber-500/35 bg-amber-500/12 text-amber-800 hover:bg-amber-500/16 dark:text-amber-300',
                !running &&
                  result?.ok &&
                  'border border-emerald-500/35 bg-emerald-500/12 text-emerald-800 hover:bg-emerald-500/18 dark:text-emerald-300',
              )}
            >
              {running ? (
                <ArrowsClockwise className="size-3.5 animate-spin" />
              ) : (
                <Play weight="fill" className="size-3 translate-x-[0.5px]" />
              )}
              <span>{running ? '调用中…' : result ? '重新测试' : '运行测试'}</span>
            </Button>
          </div>

          {/* 三态结果反馈区 */}
          {renderFeedbackBody(false)}
        </motion.section>
      )}

      {/* 展开宽大弹窗视图 */}
      <Dialog
        open={open && expanded}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setExpanded(false);
          }
        }}
      >
        <DialogContent className="w-[min(94vw,52rem)] max-w-[52rem] gap-3.5 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3 pr-7">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <DialogTitle className="font-mono text-[0.9375rem] break-all">
                  {tool.originalName}
                </DialogTitle>
                <span className="inline-flex items-center rounded-[6px] border border-border bg-card-subtle px-1.5 py-0.5 text-[0.6875rem] font-medium text-ink-2">
                  {upstreamTitle || upstreamName}
                </span>
                <span className="inline-flex items-center rounded-[6px] border border-border bg-card-subtle px-1.5 py-0.5 text-[0.6875rem] text-ink-3">
                  {scope === 'global' ? '全局' : `项目: ${scope}`}
                </span>
                {!isToolAllowed && (
                  <Badge variant="warning" className="rounded-[6px]">
                    当前未对客户端开放 · 仅调试
                  </Badge>
                )}
              </div>
              <DialogDescription className="text-[0.75rem]">
                {tool.description?.trim() || '填写请求参数并运行测试'}
              </DialogDescription>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {renderStatusBadge()}
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => setExpanded(false)}
                className="h-6.5 rounded-[6px] px-2 text-[0.6875rem]"
              >
                <ArrowsInSimple className="size-3" />
                还原浮层
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor="playground-wide-args">入参 JSON (arguments)</Label>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={running}
                  onClick={handleResetTemplate}
                  className="h-6 rounded-[6px] px-2 text-[0.6875rem]"
                >
                  <ArrowsClockwise className="size-3" />
                  重置模板
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={running || !validation.valid}
                  onClick={handleFormatArgs}
                  className="h-6 rounded-[6px] px-2 text-[0.6875rem]"
                >
                  <Code className="size-3" />
                  格式化
                </Button>
              </div>
            </div>

            {schemaParams.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 rounded-[8px] border border-border bg-card-subtle/60 px-2.5 py-2 text-[0.6875rem]">
                {schemaParams.map((p) => (
                  <span
                    key={p.name}
                    title={p.description || `${p.name}: ${p.typeLabel}`}
                    className="inline-flex items-center gap-1 rounded-[5px] border border-border bg-card px-1.5 py-[1px] font-mono text-[0.65625rem]"
                  >
                    <span className="font-medium text-foreground">{p.name}</span>
                    {p.required && <span className="text-amber-600 dark:text-amber-400">*</span>}
                    <span className="text-ink-3">{p.typeLabel}</span>
                  </span>
                ))}
              </div>
            )}

            <Textarea
              id="playground-wide-args"
              value={argsText}
              onChange={(e) => setArgsText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleRun();
                }
              }}
              rows={6}
              spellCheck={false}
              placeholder="{}"
              className={cn(
                'min-h-[7rem] max-h-48 resize-y rounded-[8px] bg-card-subtle font-mono text-[0.75rem] leading-relaxed',
                !validation.valid && 'border-destructive/60 focus-visible:ring-destructive/20',
              )}
            />

            <div className="flex items-center justify-between gap-2 text-[0.6875rem]">
              {!validation.valid ? (
                <span className="inline-flex items-center gap-1 text-destructive">
                  <WarningCircle weight="fill" className="size-3.5 shrink-0" />
                  <span>{validation.error}</span>
                </span>
              ) : (
                <span className="text-ink-3">按 Ctrl + Enter 快捷运行</span>
              )}
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenChange(false)}
                  className="h-7 rounded-[7px] px-2.5 text-[0.75rem]"
                >
                  关闭试运行
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={running || !validation.valid || upstreamDisabled}
                  onClick={() => void handleRun()}
                  className="h-7 rounded-[7px] px-3 text-[0.75rem]"
                >
                  {running ? (
                    <ArrowsClockwise className="size-3.5 animate-spin" />
                  ) : (
                    <Play weight="fill" className="size-3 translate-x-[0.5px]" />
                  )}
                  <span>{running ? '调用中…' : result ? '重新测试' : '运行测试'}</span>
                </Button>
              </div>
            </div>
          </div>

          {renderFeedbackBody(true)}
        </DialogContent>
      </Dialog>
    </>
  );
}
