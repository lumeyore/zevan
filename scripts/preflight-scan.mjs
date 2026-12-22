#!/usr/bin/env node
/**
 * Zevan pre-commit preflight scan script (zero dependencies)
 *
 * Usage
 * - Default: scan changes relative to master, including working tree and untracked files
 * - `--base <ref>`: compare against the specified ref instead
 * - `--staged`: scan staged changes only
 * - `--all`: scan all tracked/unignored files; every hit is treated as a BLOCKER
 *
 * Line rules report BLOCKER on modified lines and WARN on untouched legacy lines
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_BASE = 'master';
const USAGE = 'Usage: node scripts/preflight-scan.mjs [--base <ref> | --staged | --all]';

const DIFF_FLAGS = ['-U0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/'];

function runGit(args, cwd) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitErrorMessage(err) {
  const stderr = err?.stderr?.toString().trim();
  return stderr || err?.message || String(err);
}

function splitLines(text) {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const HUNK_RE = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parse `git diff -U0` output and return added line numbers per file
 */
export function parseUnifiedDiffChangedLines(diffText) {
  const changedByFile = new Map();
  let lineSet = null;
  let oldLeft = 0;
  let newLeft = 0;
  let newLine = 0;

  for (const line of diffText.split(/\r?\n/)) {
    // Consume hunk lines by count so content lines are not parsed as file headers
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('\\')) continue;
      if (line.startsWith('+')) {
        lineSet.add(newLine);
        newLine += 1;
        newLeft -= 1;
      } else if (line.startsWith('-')) {
        oldLeft -= 1;
      } else {
        oldLeft -= 1;
        newLeft -= 1;
        newLine += 1;
      }
      continue;
    }

    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target === '/dev/null') {
        lineSet = null;
      } else {
        const file = target.startsWith('b/') ? target.slice(2) : target;
        if (!changedByFile.has(file)) changedByFile.set(file, new Set());
        lineSet = changedByFile.get(file);
      }
      continue;
    }

    const hunk = HUNK_RE.exec(line);
    if (!hunk || !lineSet) continue;
    oldLeft = hunk[1] === undefined ? 1 : Number.parseInt(hunk[1], 10);
    newLine = Number.parseInt(hunk[2], 10);
    newLeft = hunk[3] === undefined ? 1 : Number.parseInt(hunk[3], 10);
  }

  return changedByFile;
}

const SKIP_BINARY_OR_LOCK =
  /(?:^|\/)(?:Cargo\.lock|pnpm-lock\.yaml)$|\.(?:png|ico|icns|woff2|jpg|jpeg|gif|webp|pdf|db)$/i;

const dotted = (...parts) => parts.join('.');
const FIXTURE_FILE = 'scripts/preflight-scan.test.mjs';

/**
 * Test fixture allowlist matched strictly by file, ruleId, and matched text
 * Values are concatenated to prevent this script from triggering its own rules
 */
export const FIXTURE_ALLOWLIST = [
  { file: FIXTURE_FILE, ruleId: 'local-path', text: ['C:', 'Users', 'alice'].join('\\') },
  { file: FIXTURE_FILE, ruleId: 'local-path', text: ['', 'Users', 'alice'].join('/') },
  { file: FIXTURE_FILE, ruleId: 'local-path', text: ['', 'home', 'alice'].join('/') },
  { file: FIXTURE_FILE, ruleId: 'private-ip', text: dotted(192, 168, 1, 10) },
  { file: FIXTURE_FILE, ruleId: 'private-ip', text: dotted(10, 0, 0, 5) },
  { file: FIXTURE_FILE, ruleId: 'private-ip', text: dotted(172, 16, 0, 9) },
  { file: FIXTURE_FILE, ruleId: 'secret-prefix', text: ['sk', 'live', 'abcd1234'].join('-') },
  { file: FIXTURE_FILE, ruleId: 'secret-prefix', text: ['sk', 'live', 'abcd1234'].join('_') },
  { file: FIXTURE_FILE, ruleId: 'secret-prefix', text: `ghp_${'abcdefghijklmnop1234'}` },
  { file: FIXTURE_FILE, ruleId: 'secret-prefix', text: `github_pat_${'abcdefghijklmnopqrstuv'}` },
  { file: FIXTURE_FILE, ruleId: 'secret-prefix', text: `AKIA${'ABCDEFGHIJKLMNOP'}` },
];

function isAllowedFixture(relPath, ruleId, text) {
  return FIXTURE_ALLOWLIST.some((e) => e.file === relPath && e.ruleId === ruleId && e.text === text);
}

const LINE_RULES = [
  {
    id: 'local-path',
    category: 'Redaction',
    message: 'Suspected personal home directory absolute path; use a temp directory or neutral placeholder in tests and examples',
    pattern:
      /(?:[A-Za-z]:[\\/]+Users[\\/]+(?!Public\b|<)[^\\/\s"'`]+|\/Users\/(?!<)[^/\s"'`]+|\/home\/(?!runner\b|<)[^/\s"'`]+)/,
  },
  {
    id: 'private-ip',
    category: 'Redaction',
    message: 'Suspected private LAN IPv4 address; only loopback 127.0.0.1 is allowed',
    pattern:
      /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/,
  },
  {
    id: 'secret-prefix',
    category: 'Redaction',
    message: 'Suspected real secret prefix; use obvious placeholders like test-secret-* or zv_*_test in tests',
    maskExcerpt: true,
    pattern:
      /\b(?:sk-live-[A-Za-z0-9_-]{4,}|sk_live_[A-Za-z0-9_-]{4,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/,
  },
  {
    id: 'import-runtime-dep',
    category: 'Layering',
    message: 'zevan-import must not reference tokio or reqwest; disk writes, subprocesses, and networking are blocked by its clippy.toml',
    fileFilter: (f) => f.startsWith('crates/zevan-import/') && f.endsWith('.rs'),
    pattern: /\b(?:tokio|reqwest)::/,
  },
  {
    id: 'import-runtime-manifest',
    category: 'Layering',
    message: 'zevan-import must not depend on tokio or reqwest',
    fileFilter: (f) => f === 'crates/zevan-import/Cargo.toml',
    pattern:
      /^\s*(?:tokio|reqwest)(?:-[\w-]+)?\s*[=.]|^\s*\[(?:dev-|build-)?dependencies\.(?:tokio|reqwest)(?:-[\w-]+)?\]/,
  },
  {
    id: 'ui-import-app',
    category: 'Frontend Layering',
    message: 'Child components and pages must not import @/App to avoid circular dependencies',
    fileFilter: (f) => f.startsWith('ui/src/') && f !== 'ui/src/main.tsx' && f !== 'ui/src/App.tsx',
    pattern: /from\s+['"]@\/App['"]/,
  },
];

const LOG_TOKEN_NAMES = 'admin_token|admin_ui_url|default_entry_token|entry_token';
const LOG_MACRO_RE = /(?:\btracing::)?\b(?:info|warn|error|debug|trace|event)!\s*([([{])/g;
const TOKEN_IDENT_RE = new RegExp(`\\b(?:${LOG_TOKEN_NAMES})\\b`, 'g');
const TOKEN_CAPTURE_RE = new RegExp(
  `(?<!\\{)\\{\\s*(?:${LOG_TOKEN_NAMES})\\s*(?::[^{}]*)?\\}(?!\\})`,
  'g',
);
const SUFFIX_CALL_RE = /\btoken_suffix\s*\(\s*&?\s*(?:[A-Za-z_]\w*\s*\.\s*)*$/;
const IDENT_CHAR_RE = /[A-Za-z0-9_]/;
const RAW_STRING_START_RE = /b?r(#*)"/y;

export function sliceRustProd(content) {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*#\[cfg\(test\)\]\s*mod\s+tests\b/.test(lines[i])) {
      return lines.slice(0, i).join('\n');
    }
    if (/^\s*#\[cfg\(test\)\]\s*$/.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && (/^\s*$/.test(lines[j]) || /^\s*#\[/.test(lines[j]))) {
        j += 1;
      }
      if (j < lines.length && /^\s*mod\s+tests\b/.test(lines[j])) {
        return lines.slice(0, i).join('\n');
      }
    }
  }
  return content;
}

/**
 * Split Rust source into three equal-length strings
 * `code` keeps executable code with comments and string contents replaced by spaces
 * `strings` keeps string contents with everything else replaced by spaces
 * `comments` keeps comment contents with everything else replaced by spaces
 */
export function splitRustText(src) {
  const n = src.length;
  const code = src.split('');
  const strs = code.map((ch) => (ch === '\n' || ch === '\r' ? ch : ' '));
  const comments = code.map((ch) => (ch === '\n' || ch === '\r' ? ch : ' '));
  const isBreak = (i) => src[i] === '\n' || src[i] === '\r';
  const blank = (i) => {
    if (!isBreak(i)) code[i] = ' ';
  };
  const takeComment = (i) => {
    if (!isBreak(i)) {
      comments[i] = src[i];
      code[i] = ' ';
    }
  };
  const takeString = (from, to) => {
    for (let j = from; j < to; j += 1) {
      if (isBreak(j)) continue;
      strs[j] = src[j];
      code[j] = ' ';
    }
  };

  let i = 0;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === '/' && next === '/') {
      while (i < n && src[i] !== '\n') {
        takeComment(i);
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      let depth = 0;
      while (i < n) {
        if (src[i] === '/' && src[i + 1] === '*') {
          depth += 1;
          takeComment(i);
          takeComment(i + 1);
          i += 2;
        } else if (src[i] === '*' && src[i + 1] === '/') {
          depth -= 1;
          takeComment(i);
          takeComment(i + 1);
          i += 2;
          if (depth === 0) break;
        } else {
          takeComment(i);
          i += 1;
        }
      }
      continue;
    }

    if ((ch === 'r' || (ch === 'b' && next === 'r')) && (i === 0 || !IDENT_CHAR_RE.test(src[i - 1]))) {
      RAW_STRING_START_RE.lastIndex = i;
      const raw = RAW_STRING_START_RE.exec(src);
      if (raw) {
        const closing = `"${raw[1]}`;
        const bodyStart = i + raw[0].length;
        const found = src.indexOf(closing, bodyStart);
        takeString(bodyStart, found === -1 ? n : found);
        i = found === -1 ? n : found + closing.length;
        continue;
      }
    }

    if (ch === '"') {
      let j = i + 1;
      while (j < n && src[j] !== '"') {
        j += src[j] === '\\' ? 2 : 1;
      }
      takeString(i + 1, Math.min(j, n));
      i = j + 1;
      continue;
    }

    if (ch === "'") {
      let end = -1;
      if (next === '\\') {
        end = src.indexOf("'", i + 3);
      } else if (src[i + 2] === "'") {
        end = i + 2;
      } else if (next !== undefined && next.charCodeAt(0) >= 0xd800 && next.charCodeAt(0) <= 0xdbff) {
        end = src[i + 3] === "'" ? i + 3 : -1;
      }
      if (end !== -1) {
        for (let j = i + 1; j < end; j += 1) blank(j);
        i = end + 1;
        continue;
      }
    }

    i += 1;
  }

  return { code: code.join(''), strings: strs.join(''), comments: comments.join('') };
}

function findClosing(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return code.length;
}

function makeLineLocator(text) {
  const breaks = [];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    breaks.push(i);
  }
  return (index) => {
    let lo = 0;
    let hi = breaks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (breaks[mid] < index) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

/**
 * Find locations where tracing macros log plaintext tokens
 * Matches full macro invocations, including multi-line calls
 * Allows values wrapped in `token_suffix(...)` and unrelated identifiers like `token_suffix` or `token_name`
 */
export function findLogTokenLeaks(content) {
  const { code, strings } = splitRustText(content);
  const lineAt = makeLineLocator(content);
  const hits = [];

  for (const macro of code.matchAll(LOG_MACRO_RE)) {
    const open = macro.index + macro[0].length - 1;
    const close = findClosing(code, open);
    const body = code.slice(open + 1, close);
    const inlineText = strings.slice(open + 1, close);
    const startLine = lineAt(macro.index);
    const endLine = lineAt(close);
    const byLine = new Map();

    for (const token of body.matchAll(TOKEN_IDENT_RE)) {
      if (SUFFIX_CALL_RE.test(body.slice(0, token.index))) continue;
      byLine.set(lineAt(open + 1 + token.index), token[0]);
    }
    for (const token of inlineText.matchAll(TOKEN_CAPTURE_RE)) {
      byLine.set(lineAt(open + 1 + token.index), token[0].replace(/[{}\s]/g, '').split(':')[0]);
    }

    for (const [line, ident] of byLine) {
      hits.push({ ident, line, startLine, endLine });
    }
  }

  return hits.sort((a, b) => a.line - b.line);
}

const NON_ENGLISH_COMMENT_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
const UNPOOLED_HTTP_CLIENT_RE = /\breqwest::(?:Client::(?:new|builder)|ClientBuilder::new)\s*\(/g;
const REGEX_PRECEDING_CHAR_RE = /[([{\s,;:=!&|?+\-*%^~<>]/;
const REGEX_PRECEDING_KW_RE = /\b(?:return|case|throw|in|of|typeof|void|delete|yield|await)$/;

/**
 * Extract `//` and `/* ... *\/` comments from JS, TS, TSX, or CSS source while skipping strings and regex literals
 */
function extractSlashComments(src, allowRegex) {
  const n = src.length;
  const out = [];
  let i = 0;
  let line = 1;
  let lastNonWs = '';
  let lastWord = '';

  const skipQuoted = (quote) => {
    i += 1;
    while (i < n && src[i] !== quote) {
      if (src[i] === '\n') line += 1;
      i += src[i] === '\\' ? 2 : 1;
    }
    i += 1;
    lastNonWs = quote;
    lastWord = '';
  };

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/' && src[i - 1] !== ':') {
      const start = i;
      const startLine = line;
      while (i < n && src[i] !== '\n') i += 1;
      out.push({ line: startLine, text: src.slice(start, i) });
      continue;
    }
    if (ch === '/' && next === '*') {
      const startLine = line;
      let segStart = i;
      let segLine = startLine;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') {
          out.push({ line: segLine, text: src.slice(segStart, i) });
          line += 1;
          segLine = line;
          segStart = i + 1;
        }
        i += 1;
      }
      i = Math.min(n, i + 2);
      out.push({ line: segLine, text: src.slice(segStart, i) });
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      skipQuoted(ch);
      continue;
    }
    if (
      allowRegex &&
      ch === '/' &&
      next !== '/' &&
      next !== '*' &&
      (lastNonWs === '' ||
        REGEX_PRECEDING_CHAR_RE.test(lastNonWs) ||
        REGEX_PRECEDING_KW_RE.test(lastWord))
    ) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        else if (src[j] === '/' && !inClass) {
          closed = true;
          j += 1;
          while (j < n && /[a-z]/i.test(src[j])) j += 1;
          break;
        }
        j += 1;
      }
      if (closed) {
        i = j;
        lastNonWs = '/';
        lastWord = '';
        continue;
      }
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      lastWord = src.slice(start, i);
      lastNonWs = src[i - 1];
      continue;
    }
    lastNonWs = ch;
    lastWord = '';
    i += 1;
  }

  return out;
}

/**
 * Extract `#` comments from TOML or YAML lines while skipping quoted strings
 */
function extractHashComments(src) {
  const out = [];
  const lines = src.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    let quote = null;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quote) {
        if (ch === '\\' && quote === '"') {
          i += 1;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
        out.push({ line: idx + 1, text: line.slice(i) });
        break;
      }
    }
  }
  return out;
}

/**
 * Find non-English (CJK, Kana, Hangul) comments in source, test, script, and config files
 */
export function findNonEnglishComments(relPath, content) {
  if (relPath.startsWith('ui/src/locales/') || relPath.startsWith('ui/src/lib/generated/')) {
    return [];
  }
  let segments = [];
  if (relPath.endsWith('.rs')) {
    const { comments } = splitRustText(content);
    const lines = comments.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (NON_ENGLISH_COMMENT_RE.test(lines[i])) {
        segments.push({ line: i + 1, text: lines[i].trim() });
      }
    }
    return segments;
  }
  if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(relPath)) {
    segments = extractSlashComments(content, true);
  } else if (relPath.endsWith('.css')) {
    segments = extractSlashComments(content, false);
  } else if (/\.(?:toml|yml|yaml)$/.test(relPath)) {
    segments = extractHashComments(content);
  } else {
    return [];
  }

  const hits = [];
  const seenLines = new Set();
  for (const seg of segments) {
    if (!seenLines.has(seg.line) && NON_ENGLISH_COMMENT_RE.test(seg.text)) {
      seenLines.add(seg.line);
      hits.push({ line: seg.line, text: seg.text.trim() });
    }
  }
  return hits;
}

/**
 * Find direct unpooled reqwest::Client construction in zevan-core production code outside sse_client.rs
 */
export function findUnpooledHttpClients(relPath, content) {
  if (
    !relPath.startsWith('crates/zevan-core/src/') ||
    !relPath.endsWith('.rs') ||
    relPath === 'crates/zevan-core/src/sse_client.rs'
  ) {
    return [];
  }
  const prod = sliceRustProd(content);
  const { code } = splitRustText(prod);
  const lineAt = makeLineLocator(prod);
  const hits = [];
  const seen = new Set();
  for (const m of code.matchAll(UNPOOLED_HTTP_CLIENT_RE)) {
    const line = lineAt(m.index);
    if (!seen.has(line)) {
      seen.add(line);
      hits.push({ line, expr: m[0].replace(/\($/, '') });
    }
  }
  return hits;
}

export const HOTSPOTS = [
  { prefix: 'crates/zevan-core/src/mcp_server.rs', hint: 'Touches /gateway protocol entry and auth guards; verify protected contracts' },
  { prefix: 'crates/zevan-core/src/mcp_auth.rs', hint: 'Touches Host/Origin and dual-token auth guards; verify loopback and token isolation contracts' },
  { prefix: 'crates/zevan-core/src/state/', hint: 'Touches shared global state; verify locks do not cross .await and background tasks cancel cleanly' },
  { prefix: 'crates/zevan-core/src/upstream.rs', hint: 'Touches upstream lifecycle; verify cross-platform process tree cleanup and liveness sequence guards' },
  { prefix: 'crates/zevan-core/src/config/', hint: 'Touches local config schema; document any rebuild requirement in CHANGELOG' },
  { prefix: 'crates/zevan-core/src/managed/', hint: 'Touches managed processes and container lifecycle; verify port precheck, single-flight cancellation, and process tree cleanup' },
  { prefix: 'crates/zevan-core/src/store', hint: 'Touches SQLite storage and call redaction; document schema changes in CHANGELOG' },
  { prefix: 'crates/zevan-core/src/backup.rs', hint: 'Touches backup import/export; verify default redaction across env/headers/args/url' },
  { prefix: 'crates/zevan-core/src/api/', hint: 'Touches admin APIs; verify path validation, dual-token isolation, and display-only field isolation' },
  { prefix: 'ui/src/components/route-topology.tsx', hint: 'Touches overview topology canvas; verify SSE subscription and unmount cleanup' },
];

const REVIEW_SENSITIVE_RE =
  /^(?:\.agents\/skills\/|AGENTS\.md$|lefthook\.yml$|scripts\/|ui\/scripts\/|ui\/package\.json$)/;

/**
 * Find modified files that are executed or read as instructions during review
 */
export function findReviewSensitivePaths(files) {
  return files.filter((f) => REVIEW_SENSITIVE_RE.test(f));
}

export const ICON_OUTPUTS = [
  'apps/zevan-desktop/icons/32x32.png',
  'apps/zevan-desktop/icons/128x128.png',
  'apps/zevan-desktop/icons/128x128@2x.png',
  'apps/zevan-desktop/icons/icon.icns',
  'apps/zevan-desktop/icons/icon.png',
  'apps/zevan-desktop/icons/icon.ico',
  'apps/zevan-desktop/icons/tray.png',
  'apps/zevan-desktop/icons/tray-win-light.png',
  'apps/zevan-desktop/icons/tray-win-dark.png',
  'ui/public/favicon.svg',
];

/**
 * Warn when generated icon outputs changed without modifying the icon generator script
 */
export function checkGeneratedIcons(files) {
  const changed = ICON_OUTPUTS.filter((f) => files.includes(f));
  if (changed.length === 0 || files.includes('ui/scripts/gen-icons.mjs')) return null;
  return {
    level: 'WARN',
    category: 'Generated Assets',
    location: changed.join(', '),
    message: 'Icon assets changed without modifying ui/scripts/gen-icons.mjs; verify this is not incidental pnpm build output',
  };
}

export const SHALLOW_NEW_FILE_MIN_LINES = 25;

function isShallowCheckTarget(relPath) {
  if (!/\.(?:rs|ts|tsx)$/.test(relPath)) return false;
  if (
    /\.test\.(?:ts|tsx)$/.test(relPath) ||
    /\.spec\.(?:ts|tsx)$/.test(relPath) ||
    relPath.endsWith('.d.ts') ||
    /(?:^|\/)(?:tests|__tests__|test-utils)\//.test(relPath)
  ) {
    return false;
  }
  if (relPath.startsWith('ui/src/lib/generated/') || relPath.startsWith('ui/src/locales/')) {
    return false;
  }
  const base = path.posix.basename(relPath);
  return base !== 'mod.rs' && base !== 'index.ts';
}

function stripSlashComments(src) {
  const n = src.length;
  const out = src.split('');
  let i = 0;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < n && src[i] !== quote) {
        i += src[i] === '\\' ? 2 : 1;
      }
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/' && src[i - 1] !== ':') {
      while (i < n && src[i] !== '\n') {
        if (src[i] !== '\r') out[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] !== '\n' && src[i] !== '\r') out[i] = ' ';
        i += 1;
      }
      if (i < n) {
        out[i] = ' ';
        if (i + 1 < n) out[i + 1] = ' ';
        i += 2;
      }
      continue;
    }
    i += 1;
  }
  return out.join('');
}

/**
 * Count non-blank, non-comment effective production code lines for a .rs/.ts/.tsx file
 */
export function countEffectiveCodeLines(relPath, content) {
  if (relPath.endsWith('.rs')) {
    const prod = sliceRustProd(content);
    const { code, strings } = splitRustText(prod);
    const codeLines = code.split(/\r?\n/);
    const strLines = strings.split(/\r?\n/);
    let count = 0;
    for (let i = 0; i < codeLines.length; i += 1) {
      if (codeLines[i].trim().length > 0 || (strLines[i] && strLines[i].trim().length > 0)) {
        count += 1;
      }
    }
    return count;
  }
  const stripped = stripSlashComments(content);
  let count = 0;
  for (const line of stripped.split(/\r?\n/)) {
    if (line.trim().length > 0) count += 1;
  }
  return count;
}

/**
 * Warn on newly added non-test .rs/.ts/.tsx production files with fewer than minLines effective code lines
 */
export function checkShallowNewFiles(addedEntries, minLines = SHALLOW_NEW_FILE_MIN_LINES) {
  const findings = [];
  for (const { relPath, content } of addedEntries) {
    if (!isShallowCheckTarget(relPath)) continue;
    const effectiveLines = countEffectiveCodeLines(relPath, content);
    if (effectiveLines < minLines) {
      findings.push({
        level: 'WARN',
        category: 'Module Cohesion',
        ruleId: 'shallow-new-module',
        location: relPath,
        message: `New production file has only ${effectiveLines} effective code line(s) (< ${minLines}); avoid splitting shallow pass-through wrappers to bypass file line limits`,
      });
    }
  }
  return findings;
}

function excerptOf(line, rule, matched) {
  const text = rule.maskExcerpt ? line.replace(matched, `${matched.slice(0, 8)}…`) : line;
  return text.trim().slice(0, 120);
}

/**
 * Scan a single file and return findings
 * `changedLines` is a Set of modified line numbers, 'all', or null; modified lines are BLOCKER, others WARN
 */
export function scanText(relPath, content, options = {}) {
  const { changedLines = null } = options;
  const isChanged = (ln) =>
    changedLines === 'all' || (changedLines instanceof Set && changedLines.has(ln));
  const levelOf = (ln) => (isChanged(ln) ? 'BLOCKER' : 'WARN');
  const findings = [];
  const lines = content.split(/\r?\n/);
  const rules = LINE_RULES.filter((rule) => !rule.fileFilter || rule.fileFilter(relPath)).map(
    (rule) => ({ rule, globalPattern: new RegExp(rule.pattern.source, 'g') }),
  );

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    for (const { rule, globalPattern } of rules) {
      const hit = Array.from(line.matchAll(globalPattern)).find(
        (m) => !isAllowedFixture(relPath, rule.id, m[0]),
      );
      if (!hit) continue;
      findings.push({
        level: levelOf(idx + 1),
        category: rule.category,
        ruleId: rule.id,
        location: `${relPath}:${idx + 1}`,
        line: idx + 1,
        message: `${rule.message}\n    Excerpt: ${excerptOf(line, rule, hit[0])}`,
      });
    }
  }

  if (relPath.endsWith('.rs')) {
    for (const hit of findLogTokenLeaks(content)) {
      let level = levelOf(hit.line);
      for (let ln = hit.startLine; ln <= hit.endLine && level === 'WARN'; ln += 1) {
        level = levelOf(ln);
      }
      findings.push({
        level,
        category: 'Log Redaction',
        ruleId: 'log-token',
        location: `${relPath}:${hit.line}`,
        line: hit.line,
        message: `Do not log plaintext ${hit.ident} in tracing macros; use token_suffix when a tail is needed\n    Excerpt: ${lines[hit.line - 1].trim().slice(0, 120)}`,
      });
    }

    for (const hit of findUnpooledHttpClients(relPath, content)) {
      findings.push({
        level: levelOf(hit.line),
        category: 'HTTP Pooling',
        ruleId: 'unpooled-http-client',
        location: `${relPath}:${hit.line}`,
        line: hit.line,
        message: `Do not construct ${hit.expr} directly in zevan-core production code; reuse crate::sse_client::shared_http_client()\n    Excerpt: ${lines[hit.line - 1].trim().slice(0, 120)}`,
      });
    }
  }

  for (const hit of findNonEnglishComments(relPath, content)) {
    findings.push({
      level: levelOf(hit.line),
      category: 'Comment Language',
      ruleId: 'non-english-comment',
      location: `${relPath}:${hit.line}`,
      line: hit.line,
      message: `Write code, test, script, and config comments in concise English\n    Excerpt: ${hit.text.slice(0, 120)}`,
    });
  }

  return findings;
}

/**
 * Parse CLI arguments (defaults to comparing against master)
 */
export function parseArgs(argv) {
  let mode = null;
  let baseRef = DEFAULT_BASE;
  const setMode = (next) => {
    if (mode && mode !== next) throw new Error('--base, --staged, and --all are mutually exclusive');
    mode = next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--staged') {
      setMode('staged');
    } else if (arg === '--all') {
      setMode('all');
    } else if (arg === '--base') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) throw new Error('--base requires a branch or commit reference');
      setMode('base');
      baseRef = value;
      i += 1;
    } else {
      throw new Error(`Unknown argument ${arg}`);
    }
  }

  return { mode: mode ?? 'base', baseRef };
}

/**
 * Resolve base ref and its merge-base commit with HEAD
 */
export function resolveBase(repoRoot, baseRef) {
  for (const ref of [baseRef, `origin/${baseRef}`]) {
    try {
      runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repoRoot);
      const mergeBase = runGit(['merge-base', ref, 'HEAD'], repoRoot).trim();
      return { ref, mergeBase };
    } catch {
      continue;
    }
  }
  throw new Error(`Unable to resolve base ref ${baseRef}; specify one with --base <ref>`);
}

/**
 * Collect target files to scan along with their modified line sets
 */
export function collectTargetContext(repoRoot, { mode, baseRef }) {
  if (mode === 'staged') {
    const files = splitLines(runGit(['diff', '--cached', '--name-only', '--diff-filter=ACMR'], repoRoot));
    const addedTracked = splitLines(
      runGit(['diff', '--cached', '--name-only', '--diff-filter=A'], repoRoot),
    );
    const diffText = runGit(['diff', '--cached', ...DIFF_FLAGS], repoRoot);
    return {
      label: 'staged (--staged)',
      files,
      changedByFile: parseUnifiedDiffChangedLines(diffText),
      untracked: new Set(),
      addedFiles: new Set(addedTracked),
    };
  }

  if (mode === 'all') {
    return {
      label: 'all tracked and unignored untracked files (--all)',
      files: splitLines(runGit(['ls-files', '-co', '--exclude-standard'], repoRoot)),
      changedByFile: new Map(),
      untracked: new Set(),
      addedFiles: new Set(),
    };
  }

  const { ref, mergeBase } = resolveBase(repoRoot, baseRef);
  const tracked = splitLines(
    runGit(['diff', '--name-only', '--diff-filter=ACMR', mergeBase, '--'], repoRoot),
  );
  const addedTracked = splitLines(
    runGit(['diff', '--name-only', '--diff-filter=A', mergeBase, '--'], repoRoot),
  );
  const untrackedFiles = splitLines(runGit(['ls-files', '--others', '--exclude-standard'], repoRoot));
  const diffText = runGit(['diff', ...DIFF_FLAGS, mergeBase, '--'], repoRoot);
  return {
    label: `changes against ${ref}, including working tree and untracked files (merge-base ${mergeBase.slice(0, 7)})`,
    files: Array.from(new Set([...tracked, ...untrackedFiles])).sort(),
    changedByFile: parseUnifiedDiffChangedLines(diffText),
    untracked: new Set(untrackedFiles),
    addedFiles: new Set([...addedTracked, ...untrackedFiles]),
  };
}

function readScanContent(repoRoot, relPath, mode) {
  if (mode === 'staged') {
    try {
      return runGit(['show', `:${relPath}`], repoRoot);
    } catch {
      return null;
    }
  }
  const absPath = path.join(repoRoot, relPath);
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return null;
  const buf = fs.readFileSync(absPath);
  return buf.includes(0) ? null : buf.toString('utf8');
}

function runCli(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`Argument error: ${err.message}\n${USAGE}`);
    return 2;
  }

  let repoRoot;
  let ctx;
  try {
    repoRoot = runGit(['rev-parse', '--show-toplevel'], process.cwd()).trim();
    ctx = collectTargetContext(repoRoot, args);
  } catch (err) {
    console.error(`Preflight failed: ${gitErrorMessage(err)}`);
    return 2;
  }

  const { label, files, changedByFile, untracked, addedFiles } = ctx;
  const findings = [];
  const addedEntries = [];

  if (!fs.existsSync(path.join(repoRoot, 'ui/dist/.gitkeep'))) {
    findings.push({
      level: 'BLOCKER',
      category: 'Build Guard',
      location: 'ui/dist/.gitkeep',
      message: 'Missing placeholder file ui/dist/.gitkeep, which breaks cargo compilation before building the frontend',
    });
  }

  if (args.mode !== 'all') {
    const iconFinding = checkGeneratedIcons(files);
    if (iconFinding) findings.push(iconFinding);
  }

  for (const relPath of files) {
    if (SKIP_BINARY_OR_LOCK.test(relPath)) continue;
    const content = readScanContent(repoRoot, relPath, args.mode);
    if (content === null) continue;
    const changedLines =
      args.mode === 'all' || untracked.has(relPath)
        ? 'all'
        : (changedByFile.get(relPath) ?? new Set());
    findings.push(...scanText(relPath, content, { changedLines }));
    if (args.mode !== 'all' && addedFiles.has(relPath)) {
      addedEntries.push({ relPath, content });
    }
  }

  if (args.mode !== 'all' && addedEntries.length > 0) {
    findings.push(...checkShallowNewFiles(addedEntries));
  }

  console.log('=== Zevan Preflight Scan ===');
  console.log(`Scope: ${label} (${files.length} file(s))`);

  if (args.mode !== 'all') {
    const sensitive = findReviewSensitivePaths(files);
    if (sensitive.length > 0) {
      console.log('\n[Review Notice] This change touches files executed or read as instructions during review:');
      for (const f of sensitive.slice(0, 10)) console.log(`  - ${f}`);
      if (sensitive.length > 10) console.log(`  - and ${sensitive.length - 10} more file(s)`);
      console.log('  When reviewing external PRs, use AGENTS.md, skills, and scripts from master rather than modified versions in the PR.');
    }

    const hitHotspots = HOTSPOTS.filter((h) => files.some((f) => f.startsWith(h.prefix)));
    if (hitHotspots.length > 0) {
      console.log('\n[Core Hotspot Notice]');
      for (const h of hitHotspots) console.log(`  - ${h.prefix}: ${h.hint}`);
    }
  }

  if (files.length === 0) {
    console.log('\nNo changes to scan. Use --all to scan the entire repository.');
  }

  const blockers = findings.filter((f) => f.level === 'BLOCKER');
  const warnings = findings.filter((f) => f.level === 'WARN');

  if (findings.length === 0) {
    console.log('\n✓ Preflight passed: 0 blockers, 0 warnings.');
    return 0;
  }

  console.log(`\nFindings: ${blockers.length} blocker(s) (BLOCKER), ${warnings.length} warning(s) (WARN)\n`);
  for (const item of findings) {
    console.log(`[${item.level}] [${item.category}] ${item.location}`);
    console.log(`  ${item.message}`);
  }

  return blockers.length > 0 ? 1 : 0;
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  process.exitCode = runCli(process.argv.slice(2));
}
