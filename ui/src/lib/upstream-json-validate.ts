import type { ResolvedLanguage } from '@/lib/locale-core';
import { translateForLocale } from '@/lib/locale-store';

export const DEFAULT_UPSTREAM_ICON_ID = 'bridge';

/** Check whether value is a non-null plain object */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate upstream service slug format */
export function validateUpstreamSlug(raw: string, locale?: ResolvedLanguage): string | null {
  const value = raw.trim();
  if (!value) {
    return translateForLocale('upstreamsForm.json.slugRequired', undefined, locale);
  }
  if (value.length > 16) {
    return translateForLocale('upstreamsForm.json.slugLength', undefined, locale);
  }
  if (value.startsWith('-') || value.endsWith('-')) {
    return translateForLocale('upstreamsForm.json.slugEdgeHyphen', undefined, locale);
  }
  if (!/^[a-z0-9-]+$/.test(value)) {
    return translateForLocale('upstreamsForm.json.slugChars', undefined, locale);
  }
  if (value === 'zevan') {
    return translateForLocale('upstreamsForm.json.slugReserved', undefined, locale);
  }
  return null;
}

/** Validate service icon identifier against the 1..=32 lowercase slug contract */
export function validateUpstreamIconSlug(raw: unknown, locale?: ResolvedLanguage): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== 'string') {
    return translateForLocale('upstreamsForm.json.iconMustBeString', undefined, locale);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (lower === DEFAULT_UPSTREAM_ICON_ID || lower === 'protocol-bridge') {
    return null;
  }
  if (trimmed.length > 32) {
    return translateForLocale('upstreamsForm.json.iconLength', undefined, locale);
  }
  if (trimmed.startsWith('-') || trimmed.endsWith('-')) {
    return translateForLocale('upstreamsForm.json.iconEdgeHyphen', undefined, locale);
  }
  if (!/^[a-z0-9-]+$/.test(trimmed)) {
    return translateForLocale('upstreamsForm.json.iconChars', undefined, locale);
  }
  return null;
}

/** Normalize persisted service icon slug, returning undefined for default aliases */
export function normalizeUpstreamIconValue(icon?: string | null): string | undefined {
  const clean = (icon || '').trim().toLowerCase();
  if (!clean || clean === DEFAULT_UPSTREAM_ICON_ID || clean === 'protocol-bridge') {
    return undefined;
  }
  if (validateUpstreamIconSlug(clean) !== null) {
    return undefined;
  }
  return clean;
}

/** Sanitize an external key name into a valid service slug */
export function suggestUpstreamSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 16)
    .replace(/-+$/g, '');
  return cleaned;
}

/** Check whether an object directly looks like a bare service definition */
export function looksLikeBareServiceObject(obj: Record<string, unknown>): boolean {
  const serviceKeys = [
    'command',
    'url',
    'serverUrl',
    'httpUrl',
    'transport',
    'type',
    'args',
    'env',
    'headers',
    'cwd',
  ];
  return serviceKeys.some((k) => k in obj);
}

/** Parse a flat string dictionary field */
export function parseStringMap(
  raw: unknown,
  fieldLabel: string,
  locale?: ResolvedLanguage,
): { map?: Record<string, string>; error?: string } {
  if (raw === undefined || raw === null) {
    return { map: {} };
  }
  if (!isPlainObject(raw)) {
    return {
      error: translateForLocale(
        'upstreamsForm.json.fieldMustBeObject',
        { field: fieldLabel },
        locale,
      ),
    };
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!key) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[key] = String(v);
    } else {
      return {
        error: translateForLocale(
          'upstreamsForm.json.fieldEntryMustBeString',
          { field: fieldLabel, key },
          locale,
        ),
      };
    }
  }
  return { map: out };
}

/** Parse a string array field */
export function parseStringArray(
  raw: unknown,
  fieldLabel: string,
  locale?: ResolvedLanguage,
): { list?: string[]; error?: string } {
  if (raw === undefined || raw === null) {
    return { list: [] };
  }
  if (!Array.isArray(raw)) {
    return {
      error: translateForLocale(
        'upstreamsForm.json.fieldMustBeStringArray',
        { field: fieldLabel },
        locale,
      ),
    };
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      out.push(String(item));
    } else {
      return {
        error: translateForLocale(
          'upstreamsForm.json.fieldItemMustBeString',
          { field: fieldLabel, index: i },
          locale,
        ),
      };
    }
  }
  return { list: out };
}

/** Strip line/block comments and trailing commas from JSONC text */
export function stripJsonCommentsAndTrailingCommas(raw: string): string {
  let noComments = '';
  let inString = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    if (inString) {
      noComments += ch;
      if (ch === '\\' && i + 1 < raw.length) {
        noComments += raw[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && raw[i + 1] === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        if (raw[i] === '\n') {
          noComments += '\n';
        }
        i += 1;
      }
      i += 2;
      continue;
    }

    noComments += ch;
    i += 1;
  }

  let out = '';
  inString = false;
  for (let idx = 0; idx < noComments.length; idx += 1) {
    const ch = noComments[idx];
    if (inString) {
      out += ch;
      if (ch === '\\' && idx + 1 < noComments.length) {
        out += noComments[idx + 1];
        idx += 1;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let look = idx + 1;
      while (look < noComments.length && /\s/.test(noComments[look])) {
        look += 1;
      }
      if (noComments[look] === '}' || noComments[look] === ']') {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

export type WrapperKind = 'mcpServers' | 'context_servers' | 'servers' | 'mcp.servers' | 'mcp';

/** Detect common outer client wrapper tables */
export function detectWrapperTable(
  parsed: Record<string, unknown>,
): { kind: WrapperKind; table: unknown } | null {
  if ('mcpServers' in parsed) {
    return { kind: 'mcpServers', table: parsed.mcpServers };
  }
  if ('context_servers' in parsed && !looksLikeBareServiceObject(parsed)) {
    return { kind: 'context_servers', table: parsed.context_servers };
  }
  if ('servers' in parsed && !looksLikeBareServiceObject(parsed)) {
    return { kind: 'servers', table: parsed.servers };
  }
  if ('mcp' in parsed && isPlainObject(parsed.mcp) && !looksLikeBareServiceObject(parsed)) {
    if ('servers' in parsed.mcp && !looksLikeBareServiceObject(parsed.mcp)) {
      return { kind: 'mcp.servers', table: parsed.mcp.servers };
    }
    return { kind: 'mcp', table: parsed.mcp };
  }
  return null;
}

/** Replace one key in an object while preserving original key order */
export function replaceObjectKey(
  obj: Record<string, unknown>,
  oldKey: string,
  newKey: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k === oldKey ? newKey : k] = v;
  }
  return out;
}

/** Validate an optional trimmed non-empty string field */
export function parseOptionalTrimmedString(
  val: unknown,
  field: string,
  locale?: ResolvedLanguage,
): { value?: string; error?: string } {
  if (val === undefined || val === null) return {};
  if (typeof val !== 'string') {
    return { error: translateForLocale('upstreamsForm.json.fieldMustBeString', { field }, locale) };
  }
  const trimmed = val.trim();
  return trimmed ? { value: trimmed } : {};
}

/** Validate an optional boolean field */
export function parseOptionalBoolean(
  val: unknown,
  field: string,
  locale?: ResolvedLanguage,
): { value?: boolean; error?: string } {
  if (val === undefined || val === null) return {};
  if (typeof val !== 'boolean') {
    return {
      error: translateForLocale('upstreamsForm.json.fieldMustBeBoolean', { field }, locale),
    };
  }
  return { value: val };
}

/** Validate an optional finite numeric field and round with lower bound */
export function parseOptionalInt(
  val: unknown,
  field: string,
  min: 0 | 1,
  locale?: ResolvedLanguage,
): { value?: number; error?: string } {
  if (val === undefined || val === null) return {};
  if (typeof val !== 'number' || !Number.isFinite(val) || (min === 1 ? val <= 0 : val < 0)) {
    return {
      error: translateForLocale(
        min === 1
          ? 'upstreamsForm.json.fieldMustBePositive'
          : 'upstreamsForm.json.fieldMustBeNonNegative',
        { field },
        locale,
      ),
    };
  }
  return { value: Math.max(min, Math.round(val)) };
}

/** Validate an optional enum string field */
export function parseOptionalEnum<T extends string>(
  val: unknown,
  field: string,
  allowed: readonly T[],
  hint: string,
  locale?: ResolvedLanguage,
): { value?: T; error?: string } {
  if (val === undefined || val === null) return {};
  if (typeof val !== 'string') {
    return {
      error: translateForLocale(
        'upstreamsForm.json.fieldEnumMustBeString',
        { field, hint },
        locale,
      ),
    };
  }
  const clean = val.trim().toLowerCase() as T;
  if (allowed.includes(clean)) {
    return { value: clean };
  }
  return {
    error: translateForLocale(
      'upstreamsForm.json.fieldEnumInvalid',
      { field, value: val, hint },
      locale,
    ),
  };
}
