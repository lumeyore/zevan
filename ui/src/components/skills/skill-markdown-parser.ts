export interface FrontmatterField {
  id: string;
  key: string;
  value: string;
}

export type TableAlignment = 'left' | 'center' | 'right' | null;

export interface MarkdownLineItem {
  id: string;
  text: string;
}

export interface MarkdownListItem {
  id: string;
  text: string;
  children: MarkdownBlock[];
}

export interface MarkdownTableCell {
  id: string;
  text: string;
  align: TableAlignment;
}

export interface MarkdownTableRow {
  id: string;
  cells: MarkdownTableCell[];
}

export type MarkdownBlock =
  | { id: string; kind: 'heading'; level: number; text: string }
  | { id: string; kind: 'code'; lang: string; code: string }
  | { id: string; kind: 'blockquote'; lines: MarkdownLineItem[] }
  | { id: string; kind: 'ul'; items: MarkdownListItem[] }
  | { id: string; kind: 'ol'; start?: number; items: MarkdownListItem[] }
  | { id: string; kind: 'table'; headers: MarkdownTableCell[]; rows: MarkdownTableRow[] }
  | { id: string; kind: 'hr' }
  | { id: string; kind: 'paragraph'; text: string };

/** Extracts YAML frontmatter key/value fields and the remaining Markdown body. */
export function extractFrontmatter(raw: string): { fields: FrontmatterField[]; body: string } {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { fields: [], body: normalized };
  }
  const endMarker = normalized.indexOf('\n---', 4);
  if (endMarker === -1) {
    return { fields: [], body: normalized };
  }
  const afterMarker = normalized.slice(endMarker + 4);
  if (afterMarker.length > 0 && !afterMarker.startsWith('\n')) {
    return { fields: [], body: normalized };
  }

  const headerLines = normalized.slice(4, endMarker).split('\n');
  const fields: FrontmatterField[] = [];
  let idx = 0;
  while (idx < headerLines.length) {
    const rawLine = headerLines[idx];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      idx += 1;
      continue;
    }
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) {
      idx += 1;
      continue;
    }
    const key = trimmed.slice(0, colonIdx).trim();
    const rawVal = trimmed.slice(colonIdx + 1).trim();
    const parentIndent = rawLine.search(/\S/);

    if (/^[|>][+-]?$/.test(rawVal)) {
      const blockLines: string[] = [];
      idx += 1;
      while (idx < headerLines.length) {
        const nextLine = headerLines[idx];
        const nextTrimmed = nextLine.trim();
        if (!nextTrimmed) {
          idx += 1;
          continue;
        }
        const nextIndent = nextLine.search(/\S/);
        if (nextIndent <= parentIndent) break;
        blockLines.push(nextTrimmed);
        idx += 1;
      }
      const blockValue = blockLines.join(' ').trim();
      if (key && blockValue) {
        fields.push({ id: `${key}-${fields.length}`, key, value: blockValue });
      }
      continue;
    }

    const value = rawVal.replace(/^['"]|['"]$/g, '');
    if (key && value) {
      fields.push({ id: `${key}-${fields.length}`, key, value });
    }
    idx += 1;
  }
  const body = afterMarker.replace(/^\n+/, '');
  return { fields, body };
}

const HR_LINE_RE = /^(-{3,}|\*{3,}|_{3,})$/;
const BLOCKQUOTE_RE = /^>\s?/;
const UL_ITEM_RE = /^[-*+]\s+/;
const OL_ITEM_RE = /^(\d+)\.\s+/;
const TABLE_SEP_CELL_RE = /^:?-{2,}:?$/;

function getLineIndent(line: string): number {
  let indent = 0;
  for (const ch of line) {
    if (ch === ' ') indent += 1;
    else if (ch === '\t') indent += 4;
    else break;
  }
  return indent;
}

function stripLineIndent(line: string, maxSpaces: number): string {
  let remaining = maxSpaces;
  let idx = 0;
  while (idx < line.length && remaining > 0) {
    if (line[idx] === ' ') remaining -= 1;
    else if (line[idx] === '\t') remaining -= Math.min(4, remaining);
    else break;
    idx += 1;
  }
  return line.slice(idx);
}

function hasUnescapedPipe(rawLine: string): boolean {
  let escaped = false;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '|') return true;
  }
  return false;
}

function splitTableRowCells(rawLine: string): string[] {
  let content = rawLine.trim();
  if (content.startsWith('|')) content = content.slice(1);
  const trailingMatch = /(\\*)\|$/.exec(content);
  if (trailingMatch && trailingMatch[1].length % 2 === 0) content = content.slice(0, -1);

  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === '\\' && i + 1 < content.length) {
      const next = content[i + 1];
      if (next === '|') {
        current += '|';
        i += 1;
        continue;
      }
      if (next === '\\') {
        current += '\\\\';
        i += 1;
        continue;
      }
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string, expectedCols: number): TableAlignment[] | null {
  if (!hasUnescapedPipe(line)) return null;
  const cells = splitTableRowCells(line);
  if (cells.length === 0 || cells.length !== expectedCols) return null;
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!TABLE_SEP_CELL_RE.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    alignments.push(left && right ? 'center' : right ? 'right' : left ? 'left' : null);
  }
  return alignments;
}

function isNonTableBlockStarter(trimmed: string): boolean {
  return (
    !trimmed ||
    trimmed.startsWith('```') ||
    HR_LINE_RE.test(trimmed) ||
    /^#{1,4}\s+/.test(trimmed) ||
    trimmed.startsWith('>') ||
    UL_ITEM_RE.test(trimmed) ||
    OL_ITEM_RE.test(trimmed)
  );
}

function isTableStart(lines: readonly string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const headerLine = lines[index];
  const headerTrimmed = headerLine.trim();
  if (!hasUnescapedPipe(headerTrimmed) || isNonTableBlockStarter(headerTrimmed)) return false;
  const headers = splitTableRowCells(headerLine);
  return headers.length > 0 && parseTableAlignments(lines[index + 1], headers.length) !== null;
}

function isMarkdownBlockStarter(lines: readonly string[], index: number): boolean {
  return isNonTableBlockStarter(lines[index].trim()) || isTableStart(lines, index);
}

function parseListBlock(
  lines: readonly string[],
  startIndex: number,
  kind: 'ul' | 'ol',
  keyPrefix: string,
): { block: MarkdownBlock; nextIndex: number } {
  const baseIndent = getLineIndent(lines[startIndex]);
  const itemPattern = kind === 'ul' ? UL_ITEM_RE : OL_ITEM_RE;
  const matchesList = (rawLine: string) =>
    itemPattern.test(rawLine.trim()) && Math.abs(getLineIndent(rawLine) - baseIndent) <= 1;

  const firstNum =
    kind === 'ol' ? Number.parseInt(OL_ITEM_RE.exec(lines[startIndex].trim())?.[1] ?? '1', 10) : 1;
  const startNumber =
    kind === 'ol' && Number.isFinite(firstNum) && firstNum !== 1 ? firstNum : undefined;
  const items: MarkdownListItem[] = [];
  let index = startIndex;

  while (index < lines.length) {
    if (!lines[index].trim()) {
      if (index + 1 < lines.length && matchesList(lines[index + 1])) {
        index += 1;
        continue;
      }
      break;
    }
    if (!matchesList(lines[index])) break;

    const itemLine = index;
    const text = lines[index].trim().replace(itemPattern, '');
    index += 1;
    const childRawLines: string[] = [];
    let inFence = false;

    while (index < lines.length) {
      const candidate = lines[index];
      const candidateTrimmed = candidate.trim();
      if (!candidateTrimmed) {
        if (
          inFence ||
          (index + 1 < lines.length &&
            lines[index + 1].trim() &&
            getLineIndent(lines[index + 1]) > baseIndent)
        ) {
          childRawLines.push(inFence ? candidate : '');
          index += 1;
          continue;
        }
        break;
      }
      if (getLineIndent(candidate) <= baseIndent && !inFence) break;
      if (candidateTrimmed.startsWith('```')) inFence = !inFence;
      childRawLines.push(candidate);
      index += 1;
    }

    let children: MarkdownBlock[] = [];
    if (childRawLines.length > 0) {
      const indents = childRawLines.filter((l) => l.trim().length > 0).map(getLineIndent);
      const minIndent = indents.length > 0 ? Math.min(...indents) : 0;
      const normalized = childRawLines
        .map((l) => (l.trim() ? stripLineIndent(l, minIndent) : ''))
        .join('\n');
      children = parseMarkdownBlocks(normalized, `${keyPrefix}-${itemLine}`);
    }
    items.push({ id: `${keyPrefix}-${kind}i-${itemLine}`, text, children });
  }

  return {
    block:
      kind === 'ol'
        ? { id: `${keyPrefix}-ol-${startIndex}`, kind: 'ol', start: startNumber, items }
        : { id: `${keyPrefix}-ul-${startIndex}`, kind: 'ul', items },
    nextIndex: index,
  };
}

/** Parses Markdown source into structured block nodes without HTML injection. */
export function parseMarkdownBlocks(source: string, keyPrefix = 'b'): MarkdownBlock[] {
  const lines = source.split('\n');
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const startLine = index;
    const trimmed = lines[index].trim();

    if (!trimmed) {
      index += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith('```')) {
        codeLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) {
        index += 1;
      }
      blocks.push({
        id: `${keyPrefix}-code-${startLine}`,
        kind: 'code',
        lang,
        code: codeLines.join('\n'),
      });
      continue;
    }

    if (HR_LINE_RE.test(trimmed)) {
      blocks.push({ id: `${keyPrefix}-hr-${startLine}`, kind: 'hr' });
      index += 1;
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      blocks.push({
        id: `${keyPrefix}-h-${startLine}`,
        kind: 'heading',
        level: headingMatch[1].length,
        text: headingMatch[2].trim(),
      });
      index += 1;
      continue;
    }

    if (isTableStart(lines, index)) {
      const tableId = `${keyPrefix}-table-${startLine}`;
      const rawHeaders = splitTableRowCells(lines[index]);
      const alignments = parseTableAlignments(lines[index + 1], rawHeaders.length) ?? [];
      const headers: MarkdownTableCell[] = rawHeaders.map((text, colIdx) => ({
        id: `${tableId}-th-${colIdx}`,
        text,
        align: alignments[colIdx] ?? null,
      }));
      index += 2;
      const rows: MarkdownTableRow[] = [];
      while (index < lines.length) {
        const rowLine = index;
        const rowRaw = lines[index];
        const rowTrimmed = rowRaw.trim();
        if (!rowTrimmed || !hasUnescapedPipe(rowTrimmed) || isNonTableBlockStarter(rowTrimmed))
          break;
        const parsedCells = splitTableRowCells(rowRaw);
        const rowId = `${tableId}-tr-${rowLine}`;
        rows.push({
          id: rowId,
          cells: headers.map((header, colIdx) => ({
            id: `${rowId}-td-${colIdx}`,
            text: parsedCells[colIdx] ?? '',
            align: header.align,
          })),
        });
        index += 1;
      }
      blocks.push({
        id: tableId,
        kind: 'table',
        headers,
        rows,
      });
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: MarkdownLineItem[] = [];
      while (index < lines.length && lines[index].trim().startsWith('>')) {
        quoteLines.push({
          id: `${keyPrefix}-ql-${index}`,
          text: lines[index].trim().replace(BLOCKQUOTE_RE, ''),
        });
        index += 1;
      }
      blocks.push({ id: `${keyPrefix}-q-${startLine}`, kind: 'blockquote', lines: quoteLines });
      continue;
    }

    if (UL_ITEM_RE.test(trimmed)) {
      const parsed = parseListBlock(lines, index, 'ul', keyPrefix);
      blocks.push(parsed.block);
      index = parsed.nextIndex;
      continue;
    }

    if (OL_ITEM_RE.test(trimmed)) {
      const parsed = parseListBlock(lines, index, 'ol', keyPrefix);
      blocks.push(parsed.block);
      index = parsed.nextIndex;
      continue;
    }

    const paraLines: string[] = [];
    while (index < lines.length) {
      if (isMarkdownBlockStarter(lines, index)) {
        break;
      }
      paraLines.push(lines[index].trim());
      index += 1;
    }
    blocks.push({
      id: `${keyPrefix}-p-${startLine}`,
      kind: 'paragraph',
      text: paraLines.join(' '),
    });
  }

  return blocks;
}
