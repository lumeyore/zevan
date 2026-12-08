import { Eye, EyeSlash, FileText, Plus, Trash } from '@phosphor-icons/react';
import { type ClipboardEvent, useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { FieldError, Input } from '@/components/ui/input';
import { FieldLabel, SHEET_FOCUS_RING } from '@/components/upstream-sheet-fields';
import type { ResolvedLanguage } from '@/lib/api';
import { parseKvInput } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { translateForLocale } from '@/lib/locale-store';
import { containsRedactedMarker, REDACTED_MASK } from '@/lib/redact';
import { appToast, readClipboardText } from '@/lib/toast';
import { cn } from '@/lib/utils';

export interface KvRow {
  // Unique row identifier
  id: string;
  // Key name
  key: string;
  // Raw value
  value: string;
  // Whether untouched redacted secret from original config
  maskedOriginal?: boolean;
  // Redacted display text
  maskedDisplay?: string;
}

export interface KvRowsMapResult {
  // Parsed key-value object
  map: Record<string, string>;
  // Valid key-value entry count
  count: number;
  // Inline validation error
  error: string | null;
}

const TEMPLATE_REF_RE = /^\$\{[^}]+\}$/;

let kvRowSeq = 0;

/** Generate a stable row-level unique identifier */
export function nextKvRowId(): string {
  kvRowSeq += 1;
  return `kv-${kvRowSeq}`;
}

/** Check whether a value string is a template variable reference */
export function isTemplateVariableRef(value: string): boolean {
  return TEMPLATE_REF_RE.test(value.trim());
}

/** Convert backend key-value map and redacted copy into structured edit rows */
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

/** Convert draft key-value text into structured rows while preserving untouched redacted secrets */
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

/** Assemble structured key-value rows into submission object without losing untouched redacted secrets */
export function kvRowsToMap(
  rows: readonly KvRow[],
  originalMap?: Record<string, string>,
  originalRedactedMap?: Record<string, string>,
  locale?: ResolvedLanguage,
): KvRowsMapResult {
  const map: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    const hasVal = row.value.length > 0;
    if (!key && !hasVal) continue;
    if (!key) {
      return {
        map: {},
        count: 0,
        error: translateForLocale('upstreamsForm.kv.missingKey', undefined, locale),
      };
    }
    if (/\s/.test(key)) {
      return {
        map: {},
        count: 0,
        error: translateForLocale('upstreamsForm.kv.keyHasSpaces', { key }, locale),
      };
    }
    if (Object.hasOwn(map, key)) {
      return {
        map: {},
        count: 0,
        error: translateForLocale('upstreamsForm.kv.duplicateKey', { key }, locale),
      };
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

/** Parse pasted multiline .env, Header, or JSON object text */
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

/** Merge parsed pasted key-value entries into existing rows */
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

/** Render compact structured key-value row editor with batch paste and secret masking */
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
  const { t, plural } = useI18n();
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
      appToast.success(
        plural(
          entries.length,
          {
            one: t('upstreamsForm.kv.splitFilledOne'),
            other: t('upstreamsForm.kv.splitFilledOther'),
          },
          { count: entries.length, label },
        ),
      );
    }
  };

  const handlePasteFromClipboard = async () => {
    const raw = await readClipboardText();
    if (!raw) return;
    const entries = parseKvPasteText(raw, 'button', '');
    if (!entries) {
      appToast.error(t('upstreamsForm.kv.pasteInvalid', { label }));
      return;
    }
    onChange(mergeKvPasteIntoRows(rows, null, entries), true);
    appToast.success(
      plural(
        entries.length,
        {
          one: t('upstreamsForm.kv.pastedOne'),
          other: t('upstreamsForm.kv.pastedOther'),
        },
        { count: entries.length, label },
      ),
    );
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
              {showSecrets ? t('upstreamsForm.kv.maskBtn') : t('upstreamsForm.kv.plaintextBtn')}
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
            {t('upstreamsForm.kv.pasteBtn')}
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
                  aria-label={t('upstreamsForm.kv.keyInputAria', { label, index: idx + 1 })}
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
                  aria-label={t('upstreamsForm.kv.valueInputAria', { label, index: idx + 1 })}
                  title={isMasked ? t('upstreamsForm.kv.maskedValueTip') : undefined}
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
                  aria-label={t('upstreamsForm.kv.deleteRowAria', { label, index: idx + 1 })}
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
