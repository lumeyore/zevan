import type { ResolvedLanguage } from '@/lib/api';
import { translateForLocale } from '@/lib/locale-store';
import type { MessageKey } from '@/locales/types';

export const UPDATER_ERROR_CODES = [
  'UPDATER_NETWORK_TIMEOUT',
  'UPDATER_RATE_LIMITED',
  'UPDATER_DOWNLOAD_FAILED',
  'UPDATER_SIGNATURE_INVALID',
  'UPDATER_INVALID_URL',
  'UPDATER_INSTALL_LAUNCH_FAILED',
  'UPDATER_PACKAGE_VERIFY_FAILED',
  'UPDATER_UNSUPPORTED_PLATFORM',
] as const;

export type UpdaterErrorCode = (typeof UPDATER_ERROR_CODES)[number];

const UPDATER_ERROR_CODE_SET: ReadonlySet<string> = new Set(UPDATER_ERROR_CODES);
const UPDATER_PREFIX_RE = /^\[(UPDATER_[A-Z_]+)\]\s*(.*)$/s;

export interface ParsedUpdaterError {
  code: UpdaterErrorCode | null;
  detail: string;
  raw: string;
}

export interface FormattedUpdaterError {
  code: UpdaterErrorCode | null;
  summary: string;
  detail: string;
  combined: string;
}

/** Extract a raw string message from an unknown desktop updater error. */
function extractUpdaterErrorText(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message.trim();
  }
  if (typeof err === 'string') {
    return err.trim();
  }
  return '';
}

/** Parse `[UPDATER_*]` structured prefix and technical detail from updater errors. */
export function parseUpdaterError(err: unknown): ParsedUpdaterError {
  const raw = extractUpdaterErrorText(err);
  if (!raw) {
    return { code: null, detail: '', raw: '' };
  }
  const match = UPDATER_PREFIX_RE.exec(raw);
  if (match && UPDATER_ERROR_CODE_SET.has(match[1])) {
    return {
      code: match[1] as UpdaterErrorCode,
      detail: match[2].trim(),
      raw,
    };
  }
  return { code: null, detail: raw, raw };
}

/** Map desktop updater errors to localized messages while preserving technical detail. */
export function formatUpdaterError(
  err: unknown,
  fallback?: string,
  locale?: ResolvedLanguage,
): FormattedUpdaterError {
  const parsed = parseUpdaterError(err);
  if (parsed.code) {
    const key = `updater.error.${parsed.code}` as MessageKey;
    const summary = translateForLocale(key, undefined, locale);
    const detail = parsed.detail;
    return {
      code: parsed.code,
      summary,
      detail,
      combined: detail ? `${summary} (${detail})` : summary,
    };
  }
  const summary =
    parsed.detail || fallback || translateForLocale('updater.error.fallback', undefined, locale);
  return {
    code: null,
    summary,
    detail: '',
    combined: summary,
  };
}
