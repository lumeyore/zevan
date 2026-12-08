import type { ErrorCode, ResolvedLanguage } from '@/lib/api';
import { translateForLocale } from '@/lib/locale-store';
import type { MessageKey } from '@/locales/types';

export interface FormattedConnectionError {
  summary: string;
  detail: string;
}

export interface FormatConnectionErrorOptions {
  code?: ErrorCode | string | null;
  locale?: ResolvedLanguage;
}

const CONNECTION_CODE_MESSAGE_MAP: Partial<Record<string, MessageKey>> = {
  UPSTREAM_TIMEOUT: 'connectionError.upstreamTimeout',
  UPSTREAM_OFFLINE: 'connectionError.upstreamOffline',
  UNAUTHORIZED: 'connectionError.unauthorized',
  FORBIDDEN: 'connectionError.forbidden',
};

/** Strip Rust generic type paths and transport wrapper noise from raw errors. */
function stripRustTypeNoise(text: string): string {
  let out = text;
  for (let i = 0; i < 4; i += 1) {
    const next = out.replace(/[a-zA-Z_][a-zA-Z0-9_]*(?:::[a-zA-Z_][a-zA-Z0-9_]*)+<[^<>]*>/g, '');
    if (next === out) break;
    out = next;
  }
  return out
    .replace(/[a-zA-Z_][a-zA-Z0-9_]*(?:::[a-zA-Z_][a-zA-Z0-9_]*){2,}/g, '')
    .replace(/^(?:Streamable HTTP|SSE|stdio)\s*MCP\s*handshake\s*failed:\s*/i, '')
    .replace(/Send\s+message\s+error\s*/gi, '')
    .replace(/Transport\s*(?:\[[^\]]*\]\s*)?(?:send\s+|worker\s+)?error:?\s*/gi, '')
    .replace(/Client\s+error:?\s*/gi, '')
    .replace(/Worker\s+error:?\s*/gi, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s*:\s*:\s*/g, ': ')
    .replace(/^\s*[:,-]+\s*/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Classify raw upstream connection errors via ErrorCode and stable English signatures. */
export function formatConnectionError(
  raw?: string | null,
  options?: FormatConnectionErrorOptions,
): FormattedConnectionError {
  const locale = options?.locale;
  const source = (raw || '').trim();
  const cleaned = source ? stripRustTypeNoise(source) : '';

  const codeKey = options?.code ? CONNECTION_CODE_MESSAGE_MAP[options.code] : undefined;
  let summary = codeKey ? translateForLocale(codeKey, undefined, locale) : '';

  if (!summary && !source) {
    return {
      summary: translateForLocale('connectionError.failed', undefined, locale),
      detail: '',
    };
  }

  if (!summary && source) {
    const lower = source.toLowerCase();
    if (
      /\b401\b/.test(source) ||
      lower.includes('unauthorized') ||
      lower.includes('auth required')
    ) {
      summary = translateForLocale('connectionError.http401', undefined, locale);
    } else if (/\b403\b/.test(source) || lower.includes('forbidden')) {
      summary = translateForLocale('connectionError.http403', undefined, locale);
    } else if (/\b404\b/.test(source) || lower.includes('not found')) {
      summary = translateForLocale('connectionError.http404', undefined, locale);
    } else {
      const httpStatus = source.match(/\b([45]\d{2})\b/);
      if (httpStatus) {
        summary = translateForLocale(
          'connectionError.httpStatus',
          { status: httpStatus[1] },
          locale,
        );
      } else if (
        lower.includes('timed out') ||
        lower.includes('timeout') ||
        lower.includes('deadline')
      ) {
        summary = translateForLocale('connectionError.timeout', undefined, locale);
      } else if (
        lower.includes('connection refused') ||
        lower.includes('econnrefused') ||
        /\bos error (?:10061|61|111)\b/i.test(source)
      ) {
        summary = translateForLocale('connectionError.refused', undefined, locale);
      } else if (
        lower.includes('error sending request for url') ||
        lower.includes('connection reset') ||
        lower.includes('broken pipe') ||
        lower.includes('network unreachable') ||
        lower.includes('econnreset') ||
        lower.includes('epipe')
      ) {
        summary = translateForLocale('connectionError.unreachable', undefined, locale);
      } else if (
        lower.includes('dns') ||
        lower.includes('failed to lookup') ||
        lower.includes('name or service not known') ||
        lower.includes('no such host') ||
        lower.includes('could not resolve host') ||
        lower.includes('failed to resolve host') ||
        lower.includes('eai_again') ||
        lower.includes('enotfound')
      ) {
        summary = translateForLocale('connectionError.dns', undefined, locale);
      } else if (
        lower.includes('invalid header') ||
        lower.includes('header name') ||
        lower.includes('header value')
      ) {
        summary = translateForLocale('connectionError.invalidHeaders', undefined, locale);
      } else if (
        lower.includes('invalid url') ||
        lower.includes('relative url without a base') ||
        lower.includes('empty host') ||
        lower.includes('unsupported scheme')
      ) {
        summary = translateForLocale('connectionError.invalidUrl', undefined, locale);
      }
    }
  }

  if (!summary) {
    const firstLine = cleaned.split(/\r?\n/)[0] || source;
    summary = firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine;
  }

  const detail = cleaned && cleaned.toLowerCase() !== summary.toLowerCase() ? cleaned : '';
  return { summary, detail };
}
