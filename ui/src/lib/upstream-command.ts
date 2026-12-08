import type { TransportKind } from '@/lib/api';
import { formatPlural, translate } from '@/lib/locale-store';
import {
  type ParsedServiceCandidate,
  parseSingleUpstreamJson,
  resolveCandidateServiceName,
  suggestUpstreamSlug,
} from '@/lib/upstream-json';

export type SmartPasteResult =
  | {
      kind: 'json';
      candidate: ParsedServiceCandidate;
      totalCandidates: number;
      rawJson: string;
      summary: string;
    }
  | {
      kind: 'url';
      transport: 'http' | 'sse';
      url: string;
      headers: Record<string, string>;
      suggestedName: string | null;
      summary: string;
    }
  | {
      kind: 'command';
      command: string;
      args: string[];
      env: Record<string, string>;
      suggestedName: string | null;
      summary: string;
    };

const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const KNOWN_RUNNERS = new Set(
  'npx pnpx bunx uvx uv node python python3 py deno bun docker podman mcp java go cargo pwsh cmd'.split(
    ' ',
  ),
);
const PACKAGE_RUNNERS = new Set('npx pnpx bunx uvx'.split(' '));
const SCRIPT_RUNNERS = new Set('node python python3 py deno bun'.split(' '));
const VALUE_FLAGS = new Set(
  '-p --package --from --with -m --directory --project --python -c'.split(' '),
);
const GENERIC_SEGMENTS = new Set(
  'mcp sse api v1 v2 server servers index main app dist build src bin www localhost'.split(' '),
);

/** Check whether command or arguments contain newlines */
export function hasMultilineCommandArgs(command: string, args: readonly string[]): boolean {
  if (/[\r\n]/.test(command)) return true;
  return args.some((arg) => /[\r\n]/.test(arg));
}

/** Split a single-line command into args using shell quoting and Windows path compatibility rules */
export function tokenizeCommandLine(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      i += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === '\\') {
        let bsCount = 0;
        while (i + bsCount < input.length && input[i + bsCount] === '\\') {
          bsCount += 1;
        }
        if (input[i + bsCount] === '"') {
          current += '\\'.repeat(Math.floor(bsCount / 2));
          if (bsCount % 2 === 1) {
            current += '"';
          } else {
            quote = null;
          }
          i += bsCount + 1;
          continue;
        }
        current += '\\'.repeat(bsCount);
        i += bsCount;
        continue;
      }
      if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      i += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      i += 1;
      continue;
    }

    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1];
      if (next === ' ' || next === '\t' || next === '"' || next === "'") {
        current += next;
        hasToken = true;
        i += 2;
        continue;
      }
    }

    current += ch;
    hasToken = true;
    i += 1;
  }

  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

/** Split a single-line command into executable and argument list */
export function splitCommandLine(input: string): { command: string; args: string[] } {
  const tokens = tokenizeCommandLine(input);
  if (tokens.length === 0) {
    return { command: '', args: [] };
  }
  return { command: tokens[0], args: tokens.slice(1) };
}

/** Reversibly quote command arguments containing spaces, quotes, or trailing backslashes */
export function quoteCommandToken(token: string): string {
  if (token === '') return '""';
  if (!/[\s"']|\\$/.test(token)) return token;
  const escaped = token.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  return `"${escaped}"`;
}

/** Losslessly format executable and argument array into a single-line command */
export function formatCommandLine(command: string, args: readonly string[]): string {
  const cleanCmd = command.trim();
  if (!cleanCmd && args.length === 0) return '';
  const tokens = cleanCmd ? [cleanCmd, ...args] : [...args];
  return tokens.map(quoteCommandToken).join(' ');
}

/** Shorten long file path labels while preserving root prefix and trailing two segments */
export function formatCommandChipDisplay(raw: string, maxLen = 56): string {
  if (raw.length <= maxLen) return raw;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) return raw;
  if (/^[{[\s]/.test(raw) || /[\r\n"'|;&<>]/.test(raw)) return raw;
  const hasBackslash = raw.includes('\\');
  const hasSlash = raw.includes('/');
  if (!hasBackslash && !hasSlash) return raw;

  const sep = hasBackslash ? '\\' : '/';
  let root = '';
  let rest = raw;

  const uncMatch = /^(\\\\[^\\]+\\[^\\]+)\\(.*)$/.exec(raw);
  const driveMatch = /^([A-Za-z]:[/\\])(.*)$/.exec(raw);
  if (uncMatch) {
    root = `${uncMatch[1]}\\`;
    rest = uncMatch[2];
  } else if (driveMatch) {
    root = driveMatch[1];
    rest = driveMatch[2];
  } else if (raw.startsWith('/')) {
    root = '/';
    rest = raw.slice(1);
  } else if (
    raw.startsWith('./') ||
    raw.startsWith('../') ||
    raw.startsWith('.\\') ||
    raw.startsWith('..\\')
  ) {
    const idx = raw.indexOf(sep);
    root = raw.slice(0, idx + 1);
    rest = raw.slice(idx + 1);
  }

  const segments = rest.split(/[/\\]+/).filter(Boolean);
  if (segments.length < 3 || (!root && segments.length < 4)) {
    return raw;
  }

  const tailTwo = segments.slice(-2).join(sep);
  const firstSeg = segments[0];

  if (segments.length >= 4) {
    const withFirst = `${root}${firstSeg}${sep}…${sep}${tailTwo}`;
    if (withFirst.length <= maxLen && withFirst.length < raw.length) {
      return withFirst;
    }
  }

  if (root) {
    const withRootTwo = `${root}…${sep}${tailTwo}`;
    if (withRootTwo.length <= maxLen && withRootTwo.length < raw.length) {
      return withRootTwo;
    }
  }

  const tailOne = segments[segments.length - 1];
  const fallback = root ? `${root}…${sep}${tailOne}` : `${firstSeg}${sep}…${sep}${tailOne}`;
  return fallback.length < raw.length ? fallback : raw;
}

/** Extract path basename and strip common executable extensions */
function baseExecutableName(raw: string): string {
  const leaf = raw.split(/[/\\]/).filter(Boolean).pop() ?? raw;
  return leaf.replace(/\.(?:exe|cmd|bat|ps1|sh|mjs|cjs|js|ts|py)$/i, '');
}

/** Sanitize a package or script name into a suggested service slug */
function slugFromPackageOrPath(raw: string): string | null {
  let clean = raw.trim();
  if (!clean) return null;
  if (clean.startsWith('@') && clean.includes('/')) {
    clean = clean.slice(clean.indexOf('/') + 1);
  }
  clean = clean.replace(/@[0-9A-Za-z._+-]+$/, '');
  const parts = clean.split(/[/\\]/).filter(Boolean);
  let candidate = parts.length > 0 ? baseExecutableName(parts[parts.length - 1]) : clean;
  if (GENERIC_SEGMENTS.has(candidate.toLowerCase()) && parts.length >= 2) {
    candidate = parts[parts.length - 2];
  }
  const stripped = candidate
    .replace(/^(?:mcp[-_]?server[-_]?|server[-_]?|mcp[-_]?)/i, '')
    .replace(/(?:[-_]?mcp[-_]?server|[-_]?mcp|[-_]?server)$/i, '');
  return suggestUpstreamSlug(stripped || candidate) || null;
}

/** Infer a suggested service name from command and argument list */
export function inferServiceNameFromCommand(
  command: string,
  args: readonly string[],
): string | null {
  const cmdBase = baseExecutableName(command.trim()).toLowerCase();
  if (!cmdBase) return null;

  if (PACKAGE_RUNNERS.has(cmdBase) || SCRIPT_RUNNERS.has(cmdBase) || cmdBase === 'uv') {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i].trim();
      if (!arg) continue;
      if (VALUE_FLAGS.has(arg)) {
        const val = args[i + 1]?.trim();
        if (val && (arg === '-p' || arg === '--package' || arg === '--from' || arg === '-m')) {
          return slugFromPackageOrPath(val);
        }
        i += 1;
        continue;
      }
      if (arg.startsWith('-')) continue;
      if (cmdBase === 'uv' && (arg === 'run' || arg === 'tool')) continue;
      return slugFromPackageOrPath(arg);
    }
  }

  return slugFromPackageOrPath(cmdBase);
}

/** Infer a suggested service name from a remote URL */
export function inferServiceNameFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const pathParts = parsed.pathname
      .split('/')
      .map((s) => s.trim())
      .filter((s) => s && !GENERIC_SEGMENTS.has(s.toLowerCase()));
    if (pathParts.length > 0) {
      const fromPath = suggestUpstreamSlug(pathParts[pathParts.length - 1]);
      if (fromPath) return fromPath;
    }
    const hostParts = parsed.hostname
      .split('.')
      .filter((s) => s && !/^\d+$/.test(s) && !GENERIC_SEGMENTS.has(s.toLowerCase()));
    if (hostParts.length >= 2) {
      const candidate = hostParts[hostParts.length - 2];
      const slug = suggestUpstreamSlug(candidate);
      if (slug) return slug;
    }
    if (hostParts.length === 1) {
      const slug = suggestUpstreamSlug(hostParts[0]);
      if (slug) return slug;
    }
  } catch {
    return null;
  }
  return null;
}

/** Check whether a URL defaults to a legacy SSE endpoint */
function inferRemoteTransport(url: string): 'http' | 'sse' {
  const withoutQuery = url.split(/[?#]/)[0] ?? url;
  return withoutQuery.replace(/\/+$/, '').toLowerCase().endsWith('/sse') ? 'sse' : 'http';
}

/** Parse URL and request headers from a curl command */
function parseCurlCommand(raw: string): SmartPasteResult | null {
  const joined = raw.replace(/\\\r?\n/g, ' ').trim();
  const tokens = tokenizeCommandLine(joined);
  if (tokens.length < 2 || baseExecutableName(tokens[0]).toLowerCase() !== 'curl') {
    return null;
  }
  let url = '';
  const headers: Record<string, string> = {};
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if ((tok === '-H' || tok === '--header') && i + 1 < tokens.length) {
      const headerRaw = tokens[i + 1];
      const colonIdx = headerRaw.indexOf(':');
      if (colonIdx > 0) {
        const key = headerRaw.slice(0, colonIdx).trim();
        const val = headerRaw.slice(colonIdx + 1).trim();
        if (key) headers[key] = val;
      }
      i += 1;
      continue;
    }
    if (!tok.startsWith('-') && /^https?:\/\//i.test(tok) && !url) {
      url = tok;
    }
  }
  if (!url) return null;
  const transport = inferRemoteTransport(url);
  const suggestedName = inferServiceNameFromUrl(url);
  const headerCount = Object.keys(headers).length;
  const transportLabel = transport === 'sse' ? 'SSE' : 'Streamable HTTP';
  const summary =
    headerCount > 0
      ? formatPlural(
          headerCount,
          {
            one: translate('upstreamsForm.paste.urlWithHeadersOne'),
            other: translate('upstreamsForm.paste.urlWithHeadersOther'),
          },
          { transport: transportLabel, count: headerCount },
        )
      : translate('upstreamsForm.paste.urlSimple', { transport: transportLabel });
  return { kind: 'url', transport, url, headers, suggestedName, summary };
}

/** Format short transport protocol label for smart-paste hints */
function formatTransportShort(transport: TransportKind): string {
  if (transport === 'stdio') return 'STDIO';
  return transport === 'sse' ? 'SSE' : 'Streamable HTTP';
}

/** Auto-detect MCP JSON, URL, curl, or single-line STDIO command from clipboard text */
export function parseSmartPasteInput(raw: string): SmartPasteResult | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{')) {
    const parsed = parseSingleUpstreamJson(trimmed, null);
    if (parsed.kind === 'single' && !parsed.item.fieldError) {
      const name = resolveCandidateServiceName(parsed.item);
      const tLabel = formatTransportShort(parsed.item.draft.transport);
      return {
        kind: 'json',
        candidate: parsed.item,
        totalCandidates: 1,
        rawJson: trimmed,
        summary: name
          ? translate('upstreamsForm.paste.jsonWithName', { name, transport: tLabel })
          : translate('upstreamsForm.paste.jsonGeneric', { transport: tLabel }),
      };
    }
    if (parsed.kind === 'multi' && parsed.candidates[0]) {
      const picked = parseSingleUpstreamJson(trimmed, parsed.candidates[0]);
      if (picked.kind === 'multi' && picked.selected && !picked.selected.fieldError) {
        const name = resolveCandidateServiceName(picked.selected) ?? parsed.candidates[0];
        return {
          kind: 'json',
          candidate: picked.selected,
          totalCandidates: parsed.candidates.length,
          rawJson: trimmed,
          summary: translate('upstreamsForm.paste.jsonMulti', {
            count: parsed.candidates.length,
            name,
          }),
        };
      }
    }
    return null;
  }

  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    const transport = inferRemoteTransport(trimmed);
    const suggestedName = inferServiceNameFromUrl(trimmed);
    const tLabel = formatTransportShort(transport);
    return {
      kind: 'url',
      transport,
      url: trimmed,
      headers: {},
      suggestedName,
      summary: suggestedName
        ? translate('upstreamsForm.paste.urlWithName', {
            transport: tLabel,
            name: suggestedName,
          })
        : translate('upstreamsForm.paste.urlSimple', { transport: tLabel }),
    };
  }

  const curlHit = parseCurlCommand(trimmed);
  if (curlHit) return curlHit;

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  if (lines.length === 0) return null;

  const env: Record<string, string> = {};
  let cmdLineIdx = 0;
  while (cmdLineIdx < lines.length - 1) {
    const m = ENV_ASSIGN_RE.exec(lines[cmdLineIdx].replace(/^export\s+/, ''));
    if (!m) return null;
    env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    cmdLineIdx += 1;
  }

  const cmdLine = lines[cmdLineIdx].replace(/^\$\s+/, '');
  const tokens = tokenizeCommandLine(cmdLine);
  let start = 0;
  if (tokens[0] === 'env') start = 1;
  while (start < tokens.length) {
    const m = ENV_ASSIGN_RE.exec(tokens[start]);
    if (!m) break;
    env[m[1]] = m[2];
    start += 1;
  }
  const rest = tokens.slice(start);
  if (rest.length === 0) return null;

  const [command, ...args] = rest;
  const cmdBase = baseExecutableName(command).toLowerCase();
  const hasCliArgSignal = args.some(
    (arg) => arg.startsWith('-') || arg.startsWith('@') || arg.includes('/') || arg.includes('\\'),
  );
  const looksLikeCommand =
    KNOWN_RUNNERS.has(cmdBase) ||
    /[/\\]/.test(command) ||
    /\.(?:exe|cmd|bat|ps1|sh|js|mjs|cjs|py|jar)$/i.test(command) ||
    Object.keys(env).length > 0 ||
    hasCliArgSignal ||
    (args.length > 0 && /[-_]/.test(command));
  if (!looksLikeCommand) return null;

  const suggestedName = inferServiceNameFromCommand(command, args);
  const envCount = Object.keys(env).length;
  const parts = [
    translate('upstreamsForm.paste.cmdBase', { command: baseExecutableName(command) || command }),
  ];
  if (args.length > 0) {
    parts.push(
      formatPlural(
        args.length,
        {
          one: translate('upstreamsForm.paste.cmdArgsOne'),
          other: translate('upstreamsForm.paste.cmdArgsOther'),
        },
        { count: args.length },
      ),
    );
  }
  if (envCount > 0) {
    parts.push(
      formatPlural(
        envCount,
        {
          one: translate('upstreamsForm.paste.cmdEnvOne'),
          other: translate('upstreamsForm.paste.cmdEnvOther'),
        },
        { count: envCount },
      ),
    );
  }

  return {
    kind: 'command',
    command,
    args,
    env,
    suggestedName,
    summary: parts.join(translate('upstreamsForm.paste.listSep')),
  };
}
