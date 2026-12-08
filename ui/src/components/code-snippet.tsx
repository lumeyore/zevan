import { CopyButton } from '@/components/motion/copy-button';
import { useI18n } from '@/lib/i18n';
import {
  type RedactedTextSegment as CodeTextSegment,
  REDACTED_MARKER,
  splitRedactedSegments,
} from '@/lib/redact';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export { type CodeTextSegment, REDACTED_MARKER, splitRedactedSegments };

interface CodeSnippetProps {
  title?: string;
  language?: string;
  code: string;
  copyNotice?: string;
  highlightRedacted?: boolean;
  className?: string;
  maxHeightClassName?: string;
}

/** Renders a copyable code block with optional redacted-marker highlights. */
export function CodeSnippet({
  title,
  language,
  code,
  copyNotice,
  highlightRedacted = false,
  className,
  maxHeightClassName = 'max-h-64',
}: CodeSnippetProps) {
  const { t } = useI18n();
  const segments = highlightRedacted ? splitRedactedSegments(code) : null;
  const resolvedCopyNotice = copyNotice ?? t('common.copyConfigCode');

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
          labels={{ copy: t('common.copy'), copied: t('common.copied') }}
          onCopy={() => appToast.success(resolvedCopyNotice)}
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
                    // biome-ignore lint/suspicious/noArrayIndexKey: static sequential slice rendering
                    key={`redact-${idx}`}
                    className="inline-block rounded-[4px] border border-amber-500/35 bg-amber-500/12 px-1.5 py-[0.5px] font-semibold text-amber-700 dark:border-amber-400/35 dark:bg-amber-400/14 dark:text-amber-300"
                  >
                    {seg.text}
                  </span>
                ) : (
                  // biome-ignore lint/suspicious/noArrayIndexKey: static sequential slice rendering
                  <span key={`txt-${idx}`}>{seg.text}</span>
                ),
              )
            : code}
        </code>
      </pre>
    </div>
  );
}
