import { diffArrays } from 'diff';
import {
  isSecretKey,
  maskSecretToken,
  redactBearerAndTokenPrefixesWith,
  redactSecretValue,
  redactUrlWithMasker,
} from '@/lib/redact';

export type DiffLineKind = 'ctx' | 'add' | 'del';

export interface DiffLineRow {
  // 行变更类型
  type: DiffLineKind;
  // 左侧原文件行号
  oldLine: number | null;
  // 右侧目标文件行号
  newLine: number | null;
  // 行文本内容
  text: string;
}

export interface LineDiffResult {
  // 行级对比明细
  rows: DiffLineRow[];
  // 新增行总数
  added: number;
  // 删除行总数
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

/** 拆分规范化后的文本行列表 */
export function splitNormalizedLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/** 遮蔽单条网址内嵌密码与凭据参数 */
function maskUrlSecrets(rawUrl: string): string {
  return redactUrlWithMasker(rawUrl, (secret) => maskSecretToken(secret, 'partial'), false, true);
}

/** 对配置行中的敏感凭据执行脱敏 */
export function maskSensitiveLine(line: string): string {
  // 优先遮蔽行内网址凭据
  let masked = line.replace(/(?:jdbc:)?[A-Za-z][A-Za-z0-9+.-]+:\/\/[^\s"',}\]]+/gi, (url) =>
    maskUrlSecrets(url),
  );

  // 遮蔽行内非占位 Bearer 令牌与高特征密钥前缀
  masked = redactBearerAndTokenPrefixesWith(
    masked,
    (secret) => maskSecretToken(secret, 'partial'),
    true,
  );

  // 遮蔽 JSON 键值对中的敏感字段值
  masked = masked.replace(
    /("([^"]+)"\s*:\s*")((?:\\.|[^"\\])*)(")/g,
    (full, before: string, key: string, val: string, after: string) => {
      if (!isSecretKey(key)) return full;
      return `${before}${redactSecretValue(val, { mode: 'partial', preserveTemplate: true })}${after}`;
    },
  );

  // 遮蔽 TOML 双引号或单引号敏感字段值
  masked = masked.replace(
    /(\b([A-Za-z0-9_.-]+)\s*=\s*")((?:\\.|[^"\\])*)(")/g,
    (full, before: string, key: string, val: string, after: string) => {
      if (!isSecretKey(key)) return full;
      return `${before}${redactSecretValue(val, { mode: 'partial', preserveTemplate: true })}${after}`;
    },
  );
  masked = masked.replace(
    /(\b([A-Za-z0-9_.-]+)\s*=\s*')([^']*)(')/g,
    (full, before: string, key: string, val: string, after: string) => {
      if (!isSecretKey(key)) return full;
      return `${before}${redactSecretValue(val, { mode: 'partial', preserveTemplate: true })}${after}`;
    },
  );

  return masked;
}

/** 计算两段文本的行级差异 */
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
      // 超限变更块走线性降级输出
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

/** 折叠未变更上下文行并保留变更邻域 */
export function buildFoldedDiffBlocks(rows: DiffLineRow[], contextLines = 3): DiffDisplayBlock[] {
  if (rows.length === 0) return [];

  const changeIndices: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].type !== 'ctx') {
      changeIndices.push(i);
    }
  }

  // 无变更时默认展示前若干行并折叠剩余行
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
