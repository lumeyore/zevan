import { Eye, EyeSlash, FileText, Plus, Trash } from '@phosphor-icons/react';
import { type ClipboardEvent, useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { FieldError, Input } from '@/components/ui/input';
import { FieldLabel, SHEET_FOCUS_RING } from '@/components/upstream-sheet-fields';
import { parseKvInput } from '@/lib/format';
import { containsRedactedMarker, REDACTED_MASK } from '@/lib/redact';
import { appToast, readClipboardText } from '@/lib/toast';
import { cn } from '@/lib/utils';

export interface KvRow {
  // 行唯一标识
  id: string;
  // 键名
  key: string;
  // 真实值
  value: string;
  // 来源为原配置脱敏敏感值且未改动
  maskedOriginal?: boolean;
  // 脱敏展示文本
  maskedDisplay?: string;
}

export interface KvRowsMapResult {
  // 解析后的键值对象
  map: Record<string, string>;
  // 有效键值项数
  count: number;
  // 行内校验错误
  error: string | null;
}

const TEMPLATE_REF_RE = /^\$\{[^}]+\}$/;

let kvRowSeq = 0;

/** 生成行级稳定唯一标识 */
export function nextKvRowId(): string {
  kvRowSeq += 1;
  return `kv-${kvRowSeq}`;
}

/** 判断键值文本是否为模板变量引用 */
export function isTemplateVariableRef(value: string): boolean {
  return TEMPLATE_REF_RE.test(value.trim());
}

/** 将后端键值表与脱敏副本转换为结构化编辑行 */
export function kvMapToRows(
  map?: Record<string, string>,
  redactedMap?: Record<string, string>,
): KvRow[] {
  if (!map) return [];
  return Object.entries(map).map(([key, value]) => {
    const redactedVal = redactedMap?.[key];
    const isMasked =
      !isTemplateVariableRef(value) && redactedVal !== undefined && redactedVal !== value;
    return {
      id: nextKvRowId(),
      key,
      value,
      maskedOriginal: isMasked,
      maskedDisplay: isMasked ? redactedVal : undefined,
    };
  });
}

/** 将草稿键值文本转换为结构化编辑行，并保留未改动脱敏占位符的原值 */
export function kvTextToRows(
  raw: string,
  originalMap?: Record<string, string>,
  originalRedactedMap?: Record<string, string>,
): KvRow[] {
  const parsed = parseKvInput(raw);
  if (parsed.error) return [];
  return Object.entries(parsed.map).map(([key, rawVal]) => {
    const origPlain = originalMap?.[key];
    const origRedacted = originalRedactedMap?.[key];
    if (
      origPlain !== undefined &&
      origRedacted !== undefined &&
      origRedacted !== origPlain &&
      rawVal === origRedacted &&
      containsRedactedMarker(rawVal)
    ) {
      return {
        id: nextKvRowId(),
        key,
        value: origPlain,
        maskedOriginal: true,
        maskedDisplay: origRedacted,
      };
    }
    const isSameOriginalMasked =
      origPlain !== undefined &&
      origRedacted !== undefined &&
      origRedacted !== origPlain &&
      rawVal === origPlain &&
      !isTemplateVariableRef(rawVal);
    return {
      id: nextKvRowId(),
      key,
      value: rawVal,
      maskedOriginal: isSameOriginalMasked,
      maskedDisplay: isSameOriginalMasked ? origRedacted : undefined,
    };
  });
}

/** 将结构化键值行汇总为提交对象并无损保留未改动脱敏原值 */
export function kvRowsToMap(
  rows: readonly KvRow[],
  originalMap?: Record<string, string>,
  originalRedactedMap?: Record<string, string>,
): KvRowsMapResult {
  const map: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    const hasVal = row.value.length > 0;
    if (!key && !hasVal) continue;
    if (!key) {
      return { map: {}, count: 0, error: '存在未填写键名的条目，请补全键名或删除该行' };
    }
    if (/\s/.test(key)) {
      return { map: {}, count: 0, error: `键名 "${key}" 不能包含空格` };
    }
    if (Object.hasOwn(map, key)) {
      return { map: {}, count: 0, error: `存在重复键名 "${key}"` };
    }

    let resolvedVal = row.value;
    if (!row.maskedOriginal && containsRedactedMarker(resolvedVal)) {
      const origPlain = originalMap?.[key];
      const origRedacted = originalRedactedMap?.[key];
      if (origPlain !== undefined && origRedacted === resolvedVal) {
        resolvedVal = origPlain;
      }
    }
    map[key] = resolvedVal;
  }
  return { map, count: Object.keys(map).length, error: null };
}

/** 解析粘贴文本中的多行 .env、Header 或 JSON 对象 */
export function parseKvPasteText(
  raw: string,
  targetField: 'key' | 'value' | 'button',
  currentRowKey: string,
): Array<[string, string]> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{')) {
    if (targetField === 'value' && currentRowKey.trim()) {
      return null;
    }
    const parsed = parseKvInput(trimmed);
    if (parsed.error || parsed.count === 0) return null;
    return Object.entries(parsed.map);
  }

  const hasNewline = /\r?\n/.test(trimmed);
  if (hasNewline) {
    const parsed = parseKvInput(trimmed);
    if (parsed.error || parsed.count === 0) return null;
    return Object.entries(parsed.map);
  }

  if (targetField === 'button' || (targetField === 'key' && !currentRowKey.trim())) {
    const parsed = parseKvInput(trimmed);
    if (parsed.error || parsed.count === 0) return null;
    return Object.entries(parsed.map);
  }

  return null;
}

/** 将粘贴解析出的键值条目合并进现有行列表 */
export function mergeKvPasteIntoRows(
  rows: readonly KvRow[],
  rowIndex: number | null,
  entries: ReadonlyArray<[string, string]>,
): KvRow[] {
  if (entries.length === 0) return [...rows];
  const next = rows.map((row) => ({ ...row }));
  const replaceTargetBlank =
    rowIndex !== null &&
    rowIndex >= 0 &&
    rowIndex < next.length &&
    !next[rowIndex].key.trim() &&
    !next[rowIndex].value.trim();

  if (replaceTargetBlank && rowIndex !== null) {
    next.splice(rowIndex, 1);
  }

  for (const [key, value] of entries) {
    const existingIdx = next.findIndex((item) => item.key.trim() === key);
    if (existingIdx >= 0) {
      next[existingIdx] = {
        ...next[existingIdx],
        key,
        value,
        maskedOriginal: false,
        maskedDisplay: undefined,
      };
    } else {
      next.push({ id: nextKvRowId(), key, value, maskedOriginal: false });
    }
  }
  return next;
}

export interface KeyValueRowsFieldProps {
  label: string;
  tip: string;
  addButtonLabel: string;
  keyPlaceholder: string;
  valuePlaceholder: string;
  rows: KvRow[];
  parsedCount: number;
  parsedError: string | null;
  isEdit: boolean;
  showSecrets: boolean;
  redactedMap?: Record<string, string>;
  onToggleSecrets: () => void;
  onChange: (nextRows: KvRow[], markSecretsEdited?: boolean) => void;
}

/** 渲染结构化紧凑 Key/Value 键值行编辑器，支持批量粘贴与敏感值掩码保护 */
export function KeyValueRowsField({
  label,
  tip,
  addButtonLabel,
  keyPlaceholder,
  valuePlaceholder,
  rows,
  parsedCount,
  parsedError,
  isEdit,
  showSecrets,
  redactedMap,
  onToggleSecrets,
  onChange,
}: KeyValueRowsFieldProps) {
  const keyInputRefs = useRef<Map<string, HTMLInputElement>>(new Map());
  const pendingFocusIdRef = useRef<string | null>(null);

  useEffect(() => {
    void rows.length;
    const focusId = pendingFocusIdRef.current;
    if (!focusId) return;
    pendingFocusIdRef.current = null;
    keyInputRefs.current.get(focusId)?.focus();
  }, [rows.length]);

  const resolveRowMaskedDisplay = (row: KvRow): string | null => {
    if (!isEdit || showSecrets || isTemplateVariableRef(row.value)) return null;
    const trimmedKey = row.key.trim();
    const liveRedacted = trimmedKey ? redactedMap?.[trimmedKey] : undefined;
    if (liveRedacted !== undefined && liveRedacted !== row.value) {
      return liveRedacted;
    }
    if (row.maskedOriginal) {
      return row.maskedDisplay || REDACTED_MASK;
    }
    return null;
  };

  const hasAnyMaskedRow =
    isEdit &&
    rows.some((row) => {
      if (isTemplateVariableRef(row.value)) return false;
      if (row.maskedOriginal) return true;
      const trimmedKey = row.key.trim();
      const liveRedacted = trimmedKey ? redactedMap?.[trimmedKey] : undefined;
      return liveRedacted !== undefined && liveRedacted !== row.value;
    });

  const handleAddRow = () => {
    const newRow: KvRow = { id: nextKvRowId(), key: '', value: '', maskedOriginal: false };
    pendingFocusIdRef.current = newRow.id;
    onChange([...rows, newRow], false);
  };

  const handleUpdateRow = (index: number, patch: Partial<Pick<KvRow, 'key' | 'value'>>) => {
    const next = rows.map((row, idx) =>
      idx === index
        ? {
            ...row,
            ...patch,
            maskedOriginal: false,
            maskedDisplay: undefined,
          }
        : row,
    );
    onChange(next, true);
  };

  const handleRemoveRow = (index: number) => {
    onChange(
      rows.filter((_, idx) => idx !== index),
      true,
    );
  };

  const handleRowPaste = (
    index: number,
    field: 'key' | 'value',
    e: ClipboardEvent<HTMLInputElement>,
  ) => {
    const pasted = e.clipboardData.getData('text');
    const entries = parseKvPasteText(pasted, field, rows[index]?.key ?? '');
    if (!entries) return;
    e.preventDefault();
    const next = mergeKvPasteIntoRows(rows, index, entries);
    onChange(next, true);
    if (entries.length > 1) {
      appToast.success(`已自动拆分填充 ${entries.length} 项${label}`);
    }
  };

  const handlePasteFromClipboard = async () => {
    const raw = await readClipboardText();
    if (!raw) return;
    const entries = parseKvPasteText(raw, 'button', '');
    if (!entries) {
      appToast.error(`剪贴板中未识别到有效${label}（支持 KEY=VAL 或 JSON 对象）`);
      return;
    }
    onChange(mergeKvPasteIntoRows(rows, null, entries), true);
    appToast.success(`已填充 ${entries.length} 项${label}`);
  };

  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <FieldLabel label={label} tip={tip} />
          {!parsedError && parsedCount > 0 ? (
            <span className="shrink-0 rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] tabular-nums text-ink-2">
              {parsedCount}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {hasAnyMaskedRow && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onToggleSecrets}
              className="h-6 rounded-[6px] px-1.5 text-[0.6875rem]"
            >
              {showSecrets ? <EyeSlash className="size-3.5" /> : <Eye className="size-3.5" />}
              {showSecrets ? '遮罩' : '明文'}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => void handlePasteFromClipboard()}
            className="h-6 rounded-[6px] px-1.5 text-[0.6875rem]"
          >
            <FileText className="size-3.5" />
            粘贴
          </Button>
        </div>
      </div>

      {rows.length === 0 ? (
        <button
          type="button"
          onClick={handleAddRow}
          className={cn(
            'inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-[8px] border border-dashed border-border-strong/80 bg-card-subtle/50 px-2.5 text-[0.71875rem] font-medium text-ink-2 transition-colors hover:border-foreground/35 hover:bg-surface-hover/55 hover:text-foreground cursor-pointer',
            SHEET_FOCUS_RING,
          )}
        >
          <Plus className="size-3.5" />
          <span>{addButtonLabel}</span>
        </button>
      ) : (
        <div className="space-y-1.5">
          {rows.map((row, idx) => {
            const maskedText = resolveRowMaskedDisplay(row);
            const isMasked = maskedText !== null;
            return (
              <div key={row.id} className="flex min-w-0 items-center gap-1.5">
                <Input
                  ref={(el) => {
                    if (el) keyInputRefs.current.set(row.id, el);
                    else keyInputRefs.current.delete(row.id);
                  }}
                  value={row.key}
                  readOnly={isMasked}
                  aria-label={`${label} 键名 ${idx + 1}`}
                  placeholder={keyPlaceholder}
                  onPaste={isMasked ? undefined : (e) => handleRowPaste(idx, 'key', e)}
                  onChange={
                    isMasked ? undefined : (e) => handleUpdateRow(idx, { key: e.target.value })
                  }
                  className={cn(
                    'h-7.5 w-[42%] shrink-0 font-mono text-[0.75rem]',
                    isMasked && 'text-ink-2',
                  )}
                />
                <Input
                  value={isMasked ? maskedText : row.value}
                  readOnly={isMasked}
                  aria-label={`${label} 值 ${idx + 1}`}
                  title={isMasked ? '点击右上角「明文」查看或编辑敏感值' : undefined}
                  placeholder={valuePlaceholder}
                  onPaste={isMasked ? undefined : (e) => handleRowPaste(idx, 'value', e)}
                  onChange={
                    isMasked ? undefined : (e) => handleUpdateRow(idx, { value: e.target.value })
                  }
                  className={cn(
                    'h-7.5 min-w-0 flex-1 font-mono text-[0.75rem]',
                    isMasked && 'text-ink-3',
                  )}
                />
                <button
                  type="button"
                  aria-label={`删除${label}第 ${idx + 1} 行`}
                  onClick={() => handleRemoveRow(idx)}
                  className={cn(
                    'grid size-7 shrink-0 place-items-center rounded-[6px] text-ink-3 transition-colors hover:bg-destructive/10 hover:text-destructive cursor-pointer',
                    SHEET_FOCUS_RING,
                  )}
                >
                  <Trash className="size-3.5" />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            onClick={handleAddRow}
            className={cn(
              'inline-flex h-6.5 items-center gap-1 rounded-[6px] px-1.5 text-[0.71875rem] font-medium text-ink-2 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer',
              SHEET_FOCUS_RING,
            )}
          >
            <Plus className="size-3" />
            <span>{addButtonLabel}</span>
          </button>
        </div>
      )}

      <FieldError message={parsedError} />
    </div>
  );
}
