import { CopyButton } from '@/components/motion/copy-button';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export const REDACTED_MARKER = '[REDACTED]';

export interface CodeTextSegment {
  // 文本切片内容
  text: string;
  // 是否为脱敏占位标记
  redacted: boolean;
}

/** 拆分代码文本中的脱敏占位片段 */
export function splitRedactedSegments(code: string): CodeTextSegment[] {
  if (!code) return [];
  if (!code.includes(REDACTED_MARKER)) {
    return [{ text: code, redacted: false }];
  }
  const parts = code.split(REDACTED_MARKER);
  const out: CodeTextSegment[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i]) {
      out.push({ text: parts[i], redacted: false });
    }
    if (i < parts.length - 1) {
      out.push({ text: REDACTED_MARKER, redacted: true });
    }
  }
  return out;
}

interface CodeSnippetProps {
  title?: string;
  language?: string;
  code: string;
  copyNotice?: string;
  highlightRedacted?: boolean;
  className?: string;
  maxHeightClassName?: string;
}

/** 渲染带复制原文与可选脱敏琥珀微标的代码面板 */
export function CodeSnippet({
  title,
  language,
  code,
  copyNotice = '已复制配置代码',
  highlightRedacted = false,
  className,
  maxHeightClassName = 'max-h-64',
}: CodeSnippetProps) {
  const segments = highlightRedacted ? splitRedactedSegments(code) : null;

  return (
    <div
      className={cn(
        'min-w-0 w-full max-w-full overflow-hidden rounded-[8px] border border-border bg-card-subtle',
        className,
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border/80 bg-card px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          {title && (
            <span className="truncate text-[0.75rem] font-medium text-foreground">{title}</span>
          )}
          {language && (
            <span className="shrink-0 rounded-[5px] bg-muted px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground uppercase">
              {language}
            </span>
          )}
        </div>
        <CopyButton
          value={code}
          showLabel
          labels={{ copy: '复制', copied: '已复制' }}
          onCopy={() => appToast.success(copyNotice)}
          className="h-6 shrink-0 rounded-[6px] px-1.5 text-[0.6875rem] border-border"
        />
      </div>
      <pre
        className={cn(
          'w-full max-w-full overflow-x-auto overflow-y-auto whitespace-pre px-3 pt-3 pb-3.5 font-mono text-[0.71875rem] leading-relaxed text-foreground/90 select-text',
          maxHeightClassName,
        )}
      >
        <code className="block w-max min-w-full">
          {segments
            ? segments.map((seg, idx) =>
                seg.redacted ? (
                  <span
                    // biome-ignore lint/suspicious/noArrayIndexKey: 静态顺序切片渲染
                    key={`redact-${idx}`}
                    className="inline-block rounded-[4px] border border-amber-500/35 bg-amber-500/12 px-1.5 py-[0.5px] font-semibold text-amber-700 dark:border-amber-400/35 dark:bg-amber-400/14 dark:text-amber-300"
                  >
                    {seg.text}
                  </span>
                ) : (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 静态顺序切片渲染
                  <span key={`txt-${idx}`}>{seg.text}</span>
                ),
              )
            : code}
        </code>
      </pre>
    </div>
  );
}
