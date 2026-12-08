import { describe, expect, it } from 'vitest';
import { isBuiltinGatewayUpstream, normalizeUpstreamQueryInput } from '@/lib/call-helpers';
import { formatConnectionError } from '@/lib/error-format';
import { formatUpdaterError, parseUpdaterError, UPDATER_ERROR_CODES } from '@/lib/updater-error';
import deBundle from '@/locales/de';
import jaBundle from '@/locales/ja';
import { registerLocaleBundle } from '@/locales/loader';

describe('formatUpdaterError and [UPDATER_*] structured codes', () => {
  it.each(UPDATER_ERROR_CODES)(
    'parses and localizes %s while preserving technical detail',
    (code) => {
      registerLocaleBundle('de', deBundle);
      registerLocaleBundle('ja', jaBundle);

      const raw = `[${code}] upstream detail: status=503`;
      const parsed = parseUpdaterError(new Error(raw));
      expect(parsed).toEqual({
        code,
        detail: 'upstream detail: status=503',
        raw,
      });

      const enFormatted = formatUpdaterError(raw, undefined, 'en');
      const zhFormatted = formatUpdaterError(raw, undefined, 'zh-CN');
      const deFormatted = formatUpdaterError(raw, undefined, 'de');
      const jaFormatted = formatUpdaterError(raw, undefined, 'ja');

      expect(enFormatted.code).toBe(code);
      expect(enFormatted.detail).toBe('upstream detail: status=503');
      expect(enFormatted.combined).toContain(enFormatted.summary);
      expect(enFormatted.combined).toContain('upstream detail: status=503');
      expect(zhFormatted.summary).not.toBe(enFormatted.summary);
      expect(deFormatted.summary).not.toBe(enFormatted.summary);
      expect(jaFormatted.summary).not.toBe(enFormatted.summary);
    },
  );

  it('falls back cleanly for non-coded or empty updater errors', () => {
    expect(parseUpdaterError('plain network failure')).toEqual({
      code: null,
      detail: 'plain network failure',
      raw: 'plain network failure',
    });
    expect(formatUpdaterError('plain network failure', 'fallback', 'en')).toEqual({
      code: null,
      summary: 'plain network failure',
      detail: '',
      combined: 'plain network failure',
    });
    expect(formatUpdaterError('', 'custom fallback', 'en').combined).toBe('custom fallback');
    expect(formatUpdaterError(null, undefined, 'en').combined).toBe('Update operation failed.');
  });
});

describe('formatConnectionError structured ErrorCode and English transport signatures', () => {
  it('prioritizes structured ErrorCode over raw message heuristics', () => {
    registerLocaleBundle('de', deBundle);

    expect(
      formatConnectionError('raw socket error', { code: 'UPSTREAM_TIMEOUT', locale: 'en' }).summary,
    ).toBe('Upstream request timed out');
    expect(
      formatConnectionError('raw socket error', { code: 'UPSTREAM_OFFLINE', locale: 'zh-CN' })
        .summary,
    ).toBe('上游服务已离线');
    expect(
      formatConnectionError('raw socket error', { code: 'UNAUTHORIZED', locale: 'de' }).summary,
    ).toBe('Authentifizierung erforderlich oder abgelehnt');
    expect(
      formatConnectionError('raw socket error', { code: 'FORBIDDEN', locale: 'en' }).summary,
    ).toBe('Access forbidden by target service');
  });

  it('classifies HTTP status codes and English transport errors without Chinese keyword coupling', () => {
    expect(
      formatConnectionError('HTTP 401 unauthorized from upstream', { locale: 'en' }).summary,
    ).toBe('HTTP 401 Unauthorized');
    expect(formatConnectionError('HTTP 403 forbidden', { locale: 'en' }).summary).toBe(
      'HTTP 403 Forbidden',
    );
    expect(formatConnectionError('server returned 404 not found', { locale: 'en' }).summary).toBe(
      'HTTP 404 Not Found',
    );
    expect(formatConnectionError('upstream status 502 bad gateway', { locale: 'en' }).summary).toBe(
      'HTTP 502',
    );
    expect(
      formatConnectionError('operation timed out after 10s', { locale: 'zh-CN' }).summary,
    ).toBe('连接超时');
    expect(
      formatConnectionError('tcp connect error: connection refused (os error 10061)', {
        locale: 'en',
      }).summary,
    ).toBe('Target service refused connection');
    expect(
      formatConnectionError('error sending request for url (http://127.0.0.1:9999/mcp)', {
        locale: 'en',
      }).summary,
    ).toBe('Unable to reach target service');
    expect(
      formatConnectionError('dns error: failed to lookup address information', { locale: 'en' })
        .summary,
    ).toBe('DNS resolution failed');
    expect(
      formatConnectionError('could not resolve host: mcp.example.invalid', { locale: 'en' })
        .summary,
    ).toBe('DNS resolution failed');
    expect(
      formatConnectionError('getaddrinfo ENOTFOUND mcp.example.invalid', { locale: 'en' }).summary,
    ).toBe('DNS resolution failed');
    expect(
      formatConnectionError('failed to resolve tool schema for read_file', { locale: 'en' })
        .summary,
    ).toBe('failed to resolve tool schema for read_file');
    expect(
      formatConnectionError('cannot resolve module @scope/pkg', { locale: 'en' }).summary,
    ).toBe('cannot resolve module @scope/pkg');
    expect(
      formatConnectionError('invalid header value in Authorization', { locale: 'en' }).summary,
    ).toBe('Invalid HTTP headers');
    expect(
      formatConnectionError('relative URL without a base: not-a-url', { locale: 'en' }).summary,
    ).toBe('Invalid URL format');

    // Strips Rust rmcp generic paths from detail.
    const rustRaw =
      'Streamable HTTP MCP handshake failed: rmcp::transport::worker::WorkerTransport<ReqwestClient>: Client error: connection refused';
    const formatted = formatConnectionError(rustRaw, { locale: 'en' });
    expect(formatted.summary).toBe('Target service refused connection');
    expect(formatted.detail).not.toContain('rmcp::');
    expect(formatted.detail).toContain('connection refused');

    // Does NOT rely on Chinese keywords to classify errors.
    expect(formatConnectionError('自定义中文说明：请求头异常', { locale: 'en' }).summary).toBe(
      '自定义中文说明：请求头异常',
    );
  });
});

describe('built-in gateway upstream protocol marker decoupling', () => {
  it('recognizes only stable zevan marker and drops Chinese display label reverse lookup', () => {
    expect(isBuiltinGatewayUpstream('zevan')).toBe(true);
    expect(isBuiltinGatewayUpstream(' ZEVAN ')).toBe(true);
    expect(isBuiltinGatewayUpstream('github')).toBe(false);

    expect(normalizeUpstreamQueryInput('zevan')).toBe('zevan');
    expect(normalizeUpstreamQueryInput(' ZEVAN ')).toBe('zevan');
    expect(normalizeUpstreamQueryInput('网关内置')).toBe('网关内置');
    expect(normalizeUpstreamQueryInput('网关内置 (zevan)')).toBe('网关内置 (zevan)');
  });
});
