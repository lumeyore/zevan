import { CaretDown, CaretRight } from '@phosphor-icons/react';
import type React from 'react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  extractFrontmatter,
  type MarkdownBlock,
  type MarkdownListItem,
  parseMarkdownBlocks,
  type TableAlignment,
} from '@/components/skills/skill-markdown-parser';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export { extractFrontmatter };

function isSafeExternalHref(href: string): boolean {
  const clean = href.trim();
  if (!clean || clean.startsWith('//')) return false;
  return /^(https?:\/\/|mailto:)/i.test(clean);
}

function renderInlineSegments(text: string, keyPrefix: string): React.ReactNode[] {
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g;
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null = tokenRe.exec(text);

  while (match !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const tokenKey = `${keyPrefix}-${match.index}`;

    if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code
          key={tokenKey}
          className="rounded-[4px] border border-border/75 bg-card-subtle px-1 py-0.5 font-mono text-[0.71875rem] text-foreground"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(
        <strong key={tokenKey} className="font-semibold text-foreground">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      parts.push(
        <em key={tokenKey} className="italic">
          {token.slice(1, -1)}
        </em>,
      );
    } else {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch) {
        const [, label, href] = linkMatch;
        const cleanHref = href.trim();
        if (isSafeExternalHref(cleanHref)) {
          parts.push(
            <a
              key={tokenKey}
              href={cleanHref}
              target="_blank"
              rel="noopener noreferrer"
              className="underline decoration-border-strong underline-offset-2 hover:text-foreground"
            >
              {label}
            </a>,
          );
        } else {
          parts.push(label);
        }
      } else {
        parts.push(token);
      }
    }

    lastIndex = match.index + token.length;
    match = tokenRe.exec(text);
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }

  return parts;
}

const HEADING_CLASSES: Record<number, string> = {
  1: 'border-b border-border/80 pb-1.5 text-[1rem] font-semibold tracking-tight text-foreground',
  2: 'pt-1 text-[0.90625rem] font-semibold tracking-tight text-foreground',
  3: 'pt-0.5 text-[0.84375rem] font-semibold text-foreground',
  4: 'text-[0.8125rem] font-semibold text-ink-2',
};

const TABLE_ALIGN_CLASS: Record<Exclude<TableAlignment, null>, string> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right',
};

function renderMarkdownListItem(item: MarkdownListItem): React.ReactNode {
  if (item.children.length === 0) {
    return <li key={item.id}>{renderInlineSegments(item.text, item.id)}</li>;
  }
  return (
    <li key={item.id} className="space-y-1.5">
      <div>{renderInlineSegments(item.text, item.id)}</div>
      <div className="space-y-2">{item.children.map(renderMarkdownBlock)}</div>
    </li>
  );
}

function renderMarkdownBlock(block: MarkdownBlock): React.ReactNode {
  const key = block.id;
  switch (block.kind) {
    case 'heading':
      return (
        <div
          key={key}
          role="heading"
          aria-level={block.level}
          className={HEADING_CLASSES[block.level]}
        >
          {renderInlineSegments(block.text, key)}
        </div>
      );
    case 'code':
      return (
        <pre
          key={key}
          className="overflow-x-auto rounded-[8px] border border-border bg-card-subtle px-3 py-2.5 font-mono text-[0.75rem] leading-relaxed text-foreground"
        >
          <code>{block.code}</code>
        </pre>
      );
    case 'blockquote':
      return (
        <blockquote key={key} className="border-l-2 border-border-strong pl-3 text-ink-3 italic">
          {block.lines.map((line) => (
            <p key={line.id}>{renderInlineSegments(line.text, line.id)}</p>
          ))}
        </blockquote>
      );
    case 'ul':
      return (
        <ul key={key} className="list-disc space-y-1 pl-5">
          {block.items.map(renderMarkdownListItem)}
        </ul>
      );
    case 'ol':
      return (
        <ol key={key} start={block.start} className="list-decimal space-y-1 pl-5">
          {block.items.map(renderMarkdownListItem)}
        </ol>
      );
    case 'table':
      return (
        <div key={key} className="overflow-x-auto rounded-[8px] border border-border">
          <table className="w-full border-collapse text-left text-[0.75rem]">
            <thead className="bg-card-subtle/80 text-foreground">
              <tr className="border-b border-border">
                {block.headers.map((header) => (
                  <th
                    key={header.id}
                    className={cn(
                      'px-3 py-2 font-semibold whitespace-nowrap',
                      header.align ? TABLE_ALIGN_CLASS[header.align] : 'text-left',
                    )}
                  >
                    {renderInlineSegments(header.text, header.id)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/80 bg-card text-ink-2">
              {block.rows.map((row) => (
                <tr key={row.id}>
                  {row.cells.map((cell) => (
                    <td
                      key={cell.id}
                      className={cn(
                        'px-3 py-1.5 align-top',
                        cell.align ? TABLE_ALIGN_CLASS[cell.align] : 'text-left',
                      )}
                    >
                      {renderInlineSegments(cell.text, cell.id)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'hr':
      return <hr key={key} className="border-border" />;
    case 'paragraph':
      return <p key={key}>{renderInlineSegments(block.text, key)}</p>;
    default:
      return null;
  }
}

export interface SkillMarkdownPreviewProps {
  content: string;
  /** Collapses parsed YAML frontmatter behind an expandable disclosure control. */
  collapseFrontmatter?: boolean;
  /** Initial expanded state when `collapseFrontmatter` is enabled. */
  frontmatterInitiallyExpanded?: boolean;
  /** Custom label resolver for the frontmatter collapse toggle button. */
  frontmatterToggleLabel?: (count: number, expanded: boolean) => string;
  /** Optional message rendered when the Markdown body after frontmatter is empty. */
  emptyBodyHint?: string;
}

const DESCRIPTION_COLLAPSE_UNITS = 380;
const DESCRIPTION_COLLAPSE_LINES = 4;

function shouldOfferDescriptionCollapse(value: string): boolean {
  if (value.split('\n').length > DESCRIPTION_COLLAPSE_LINES) return true;
  let units = 0;
  for (let i = 0; i < value.length; i += 1) {
    units += value.charCodeAt(i) > 0x7f ? 2 : 1;
    if (units > DESCRIPTION_COLLAPSE_UNITS) return true;
  }
  return false;
}

function CollapsibleFrontmatterDescription({
  value,
  isExpanded,
  onToggle,
}: {
  value: string;
  isExpanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const ddRef = useRef<HTMLElement | null>(null);
  const [isOverflowing, setIsOverflowing] = useState(true);

  useLayoutEffect(() => {
    const el = ddRef.current;
    if (!el || isExpanded) return;
    const measure = () => {
      if (el.clientHeight > 0) {
        setIsOverflowing(el.scrollHeight > el.clientHeight + 1);
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [isExpanded]);

  return (
    <>
      <dd
        ref={ddRef}
        data-frontmatter-value="description"
        className={cn(
          'mt-0.5 whitespace-pre-wrap break-words text-[0.75rem] font-normal leading-relaxed text-foreground',
          !isExpanded && 'line-clamp-3',
        )}
      >
        {value}
      </dd>
      {isExpanded || isOverflowing ? (
        <button
          type="button"
          data-frontmatter-toggle="description"
          aria-expanded={isExpanded}
          onClick={onToggle}
          className="mt-1 inline-flex items-center rounded-[4px] text-[0.71875rem] font-medium text-ink-2 transition-colors hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
        >
          {t(isExpanded ? 'skills.detail.collapseDescription' : 'skills.detail.expandDescription')}
        </button>
      ) : null}
    </>
  );
}

/** Lightweight JSX Markdown and frontmatter renderer with zero HTML injection. */
export function SkillMarkdownPreview({
  content,
  collapseFrontmatter = false,
  frontmatterInitiallyExpanded = false,
  frontmatterToggleLabel,
  emptyBodyHint,
}: SkillMarkdownPreviewProps) {
  const { t } = useI18n();
  const [expandedFields, setExpandedFields] = useState<Record<string, boolean>>({});
  const [frontmatterOpen, setFrontmatterOpen] = useState(
    !collapseFrontmatter || frontmatterInitiallyExpanded,
  );
  const { fields, body } = extractFrontmatter(content);
  const blocks = parseMarkdownBlocks(body);

  useEffect(() => {
    void content;
    setExpandedFields({});
    setFrontmatterOpen(!collapseFrontmatter || frontmatterInitiallyExpanded);
  }, [content, collapseFrontmatter, frontmatterInitiallyExpanded]);

  const frontmatterList = (
    <dl className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
      {fields.map((field) => {
        const isDescription = field.key.toLowerCase() === 'description';
        const collapsible =
          !collapseFrontmatter && isDescription && shouldOfferDescriptionCollapse(field.value);
        const isExpanded = Boolean(expandedFields[field.id]);
        return (
          <div
            key={field.id}
            data-frontmatter-field={field.key.toLowerCase()}
            className={cn('min-w-0', isDescription && 'sm:col-span-2')}
          >
            <dt className="font-mono text-[0.6875rem] font-medium text-ink-3">{field.key}</dt>
            {collapsible ? (
              <CollapsibleFrontmatterDescription
                key={field.value}
                value={field.value}
                isExpanded={isExpanded}
                onToggle={() => setExpandedFields((prev) => ({ ...prev, [field.id]: !isExpanded }))}
              />
            ) : (
              <dd
                data-frontmatter-value={field.key.toLowerCase()}
                className={cn(
                  'mt-0.5 text-[0.75rem] text-foreground',
                  isDescription
                    ? 'whitespace-pre-wrap break-words font-normal leading-relaxed'
                    : 'break-words font-medium',
                )}
              >
                {field.value}
              </dd>
            )}
          </div>
        );
      })}
    </dl>
  );

  return (
    <div
      data-skill-markdown-preview="true"
      className="space-y-3.5 text-[0.8125rem] leading-relaxed text-ink-2"
    >
      {fields.length > 0 ? (
        collapseFrontmatter ? (
          <div
            data-frontmatter-collapsible="true"
            className="rounded-[8px] border border-border bg-card-subtle/70 px-3 py-2"
          >
            <button
              type="button"
              data-frontmatter-collapse-toggle="true"
              aria-expanded={frontmatterOpen}
              onClick={() => setFrontmatterOpen((prev) => !prev)}
              className="inline-flex items-center gap-1.5 rounded-[5px] text-[0.75rem] font-medium text-ink-2 transition-colors hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
            >
              {frontmatterOpen ? (
                <CaretDown className="size-3.5 text-ink-3" />
              ) : (
                <CaretRight className="size-3.5 text-ink-3" />
              )}
              <span>
                {frontmatterToggleLabel
                  ? frontmatterToggleLabel(fields.length, frontmatterOpen)
                  : frontmatterOpen
                    ? t('skills.detail.metadataToggleHide')
                    : t('skills.detail.metadataToggleShow', { count: fields.length })}
              </span>
            </button>
            {frontmatterOpen ? (
              <div
                data-frontmatter-collapse-body="true"
                className="mt-2.5 border-t border-border pt-2.5"
              >
                {frontmatterList}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="rounded-[8px] border border-border bg-card-subtle px-3 py-2.5">
            {frontmatterList}
          </div>
        )
      ) : null}

      {blocks.length === 0 && emptyBodyHint ? (
        <p data-markdown-empty-body="true" className="text-[0.78125rem] text-ink-3">
          {emptyBodyHint}
        </p>
      ) : null}

      {blocks.map(renderMarkdownBlock)}
    </div>
  );
}
