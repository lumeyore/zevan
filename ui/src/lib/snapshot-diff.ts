import { diffArrays } from 'diff';

export type DiffLineKind = 'ctx' | 'add' | 'del';

export interface DiffLineRow {
  // Line diff change type
  type: DiffLineKind;
  // Original file line number on the left
  oldLine: number | null;
  // Target file line number on the right
  newLine: number | null;
  // Line text content
  text: string;
}

export interface LineDiffResult {
  // Line-by-line diff entries
  rows: DiffLineRow[];
  // Total added line count
  added: number;
  // Total removed line count
  removed: number;
}

export type DiffDisplayBlock =
  | {
      kind: 'line';
      row: DiffLineRow;
    }
  | {
      kind: 'fold';
      id: string;
      lines: DiffLineRow[];
    };

const MAX_DIFF_EDIT_LENGTH = 2000;

/** Split normalized text into lines */
export function splitNormalizedLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/** Compute line-level diff between two text inputs */
export function computeLineDiff(oldText: string, newText: string): LineDiffResult {
  const oldLines = splitNormalizedLines(oldText);
  const newLines = splitNormalizedLines(newText);

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const rows: DiffLineRow[] = [];

  for (let i = 0; i < prefix; i++) {
    rows.push({
      type: 'ctx',
      oldLine: i + 1,
      newLine: i + 1,
      text: oldLines[i],
    });
  }

  let added = 0;
  let removed = 0;

  if (midOld.length > 0 || midNew.length > 0) {
    const changes = diffArrays(midOld, midNew, { maxEditLength: MAX_DIFF_EDIT_LENGTH });
    if (changes) {
      let oldCursor = prefix;
      let newCursor = prefix;
      for (const part of changes) {
        for (const text of part.value) {
          if (part.added) {
            rows.push({ type: 'add', oldLine: null, newLine: ++newCursor, text });
            added++;
          } else if (part.removed) {
            rows.push({ type: 'del', oldLine: ++oldCursor, newLine: null, text });
            removed++;
          } else {
            rows.push({ type: 'ctx', oldLine: ++oldCursor, newLine: ++newCursor, text });
          }
        }
      }
    } else {
      // Fall back to linear diff output for oversized change blocks
      for (let i = 0; i < midOld.length; i++) {
        rows.push({
          type: 'del',
          oldLine: prefix + i + 1,
          newLine: null,
          text: midOld[i],
        });
        removed++;
      }
      for (let j = 0; j < midNew.length; j++) {
        rows.push({
          type: 'add',
          oldLine: null,
          newLine: prefix + j + 1,
          text: midNew[j],
        });
        added++;
      }
    }
  }

  const suffixOldStart = oldLines.length - suffix;
  const suffixNewStart = newLines.length - suffix;
  for (let k = 0; k < suffix; k++) {
    rows.push({
      type: 'ctx',
      oldLine: suffixOldStart + k + 1,
      newLine: suffixNewStart + k + 1,
      text: oldLines[suffixOldStart + k],
    });
  }

  return { rows, added, removed };
}

/** Collapse unchanged context lines while keeping surrounding change neighborhoods */
export function buildFoldedDiffBlocks(rows: DiffLineRow[], contextLines = 3): DiffDisplayBlock[] {
  if (rows.length === 0) return [];

  const changeIndices: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].type !== 'ctx') {
      changeIndices.push(i);
    }
  }

  // Show leading preview lines and collapse the remainder when unchanged
  if (changeIndices.length === 0) {
    const previewLimit = 12;
    if (rows.length <= previewLimit + 3) {
      return rows.map((row) => ({ kind: 'line', row }));
    }
    const head: DiffDisplayBlock[] = rows
      .slice(0, previewLimit)
      .map((row) => ({ kind: 'line', row }));
    head.push({
      kind: 'fold',
      id: `fold-${previewLimit}-${rows.length}`,
      lines: rows.slice(previewLimit),
    });
    return head;
  }

  const keep = new Uint8Array(rows.length);
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(rows.length - 1, idx + contextLines);
    for (let p = start; p <= end; p++) {
      keep[p] = 1;
    }
  }

  const blocks: DiffDisplayBlock[] = [];
  let cursor = 0;
  while (cursor < rows.length) {
    if (keep[cursor] === 1) {
      blocks.push({ kind: 'line', row: rows[cursor] });
      cursor++;
      continue;
    }
    const start = cursor;
    while (cursor < rows.length && keep[cursor] === 0) {
      cursor++;
    }
    const hidden = rows.slice(start, cursor);
    if (hidden.length <= 2) {
      for (const row of hidden) {
        blocks.push({ kind: 'line', row });
      }
    } else {
      blocks.push({
        kind: 'fold',
        id: `fold-${start}-${cursor}`,
        lines: hidden,
      });
    }
  }

  return blocks;
}
