import type { TransportKind, UpstreamDef } from '@/lib/api';
import type { McpV3Messages } from '@/locales/v3/mcp-redesign';

const LAUNCHER_SKIP_FLAGS = new Set([
  '-y',
  '--yes',
  '-q',
  '--quiet',
  '-m',
  '--from',
  '--with',
  '--no-install',
]);

function extractBasename(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

function isAbsoluteOrDeepPath(token: string): boolean {
  return (
    /^[a-zA-Z]:[\\/]/.test(token) ||
    token.startsWith('/') ||
    token.startsWith('~/') ||
    token.startsWith('~\\') ||
    token.split(/[\\/]/).length >= 3
  );
}

/** Formats a concise clean target fallback (URL host/path or binary basename) without raw long paths */
export function formatConciseMcpTargetSummary(def?: Partial<UpstreamDef> | null): string {
  if (!def) return '';
  if (def.transport === 'http' || def.transport === 'sse') {
    const rawUrl = def.url?.trim() || '';
    if (!rawUrl) return '';
    try {
      const parsed = new URL(rawUrl);
      const pathname = parsed.pathname.replace(/\/+$/, '');
      return `${parsed.host}${pathname}`;
    } catch {
      return rawUrl.replace(/^https?:\/\//i, '').replace(/[?#].*$/, '');
    }
  }

  const rawCmd = def.command?.trim() || '';
  if (!rawCmd) return '';
  const bin = extractBasename(rawCmd).replace(/\.(exe|cmd|bat)$/i, '');
  const args = (def.args ?? []).map((a) => a.trim()).filter(Boolean);
  const meaningful: string[] = [];
  for (let i = 0; i < args.length && meaningful.length < 2; i += 1) {
    const token = args[i];
    if (token.startsWith('-')) {
      if (LAUNCHER_SKIP_FLAGS.has(token.toLowerCase())) continue;
      if ((token === '--directory' || token === '--cwd' || token === '-C') && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    meaningful.push(isAbsoluteOrDeepPath(token) ? extractBasename(token) : token);
  }
  return meaningful.length > 0 ? `${bin} ${meaningful.join(' ')}` : bin;
}

/** Format concise transport and hosting tag label for a service */
export function formatMcpTransportLabel(
  item: {
    transport: TransportKind;
    managed?: boolean | null;
    definition?: Pick<UpstreamDef, 'managed'>;
  },
  text: Pick<McpV3Messages, 'transport'>,
): string {
  const managedCfg = item.definition?.managed;
  if (managedCfg?.enabled && managedCfg.runtime === 'docker') {
    return text.transport.dockerManaged;
  }
  if (item.transport === 'stdio') {
    return text.transport.stdioManaged;
  }
  if (item.managed || managedCfg?.enabled) {
    return item.transport === 'sse' ? text.transport.sseManaged : text.transport.httpManaged;
  }
  return item.transport === 'sse' ? text.transport.sseExternal : text.transport.httpExternal;
}
