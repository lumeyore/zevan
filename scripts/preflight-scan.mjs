#!/usr/bin/env node
/**
 * Zevan 提交前预检脚本，零第三方依赖
 *
 * 用法
 * - 默认：扫描相对 master 的改动，含工作区与未跟踪文件
 * - `--base <ref>`：改为相对指定分支
 * - `--staged`：只扫描暂存区
 * - `--all`：扫描全部受控文件，命中一律按阻断项处理
 *
 * 行规则只对改动行报 BLOCKER，未改动的旧行报 WARN
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_BASE = 'master';
const USAGE = '用法: node scripts/preflight-scan.mjs [--base <ref> | --staged | --all]';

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
 * 解析 `git diff -U0`，返回各文件的新增行号集合
 */
export function parseUnifiedDiffChangedLines(diffText) {
  const changedByFile = new Map();
  let lineSet = null;
  let oldLeft = 0;
  let newLeft = 0;
  let newLine = 0;

  for (const line of diffText.split(/\r?\n/)) {
    // 块内按行数消耗，避免内容行被当成文件头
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
 * 测试夹具白名单，按文件、规则与命中文本精确放行
 * 取值用拼接构造，避免脚本自身命中规则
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
    category: '开源脱敏',
    message: '疑似本机个人目录绝对路径，测试与示例请改用临时目录或中性占位路径',
    pattern:
      /(?:[A-Za-z]:[\\/]+Users[\\/]+(?!Public\b|<)[^\\/\s"'`]+|\/Users\/(?!<)[^/\s"'`]+|\/home\/(?!runner\b|<)[^/\s"'`]+)/,
  },
  {
    id: 'private-ip',
    category: '开源脱敏',
    message: '疑似私有内网 IPv4 地址，仅允许 127.0.0.1 回环地址',
    pattern:
      /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/,
  },
  {
    id: 'secret-prefix',
    category: '开源脱敏',
    message: '疑似真实密钥前缀，测试请改用明显虚构的 test-secret-* 或 zv_*_test 占位值',
    maskExcerpt: true,
    pattern:
      /\b(?:sk-live-[A-Za-z0-9_-]{4,}|sk_live_[A-Za-z0-9_-]{4,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/,
  },
  {
    id: 'import-runtime-dep',
    category: '分层边界',
    message: 'zevan-import 不得引用 tokio 或 reqwest。写盘、子进程与网络调用由该 crate 的 clippy.toml 拦截',
    fileFilter: (f) => f.startsWith('crates/zevan-import/') && f.endsWith('.rs'),
    pattern: /\b(?:tokio|reqwest)::/,
  },
  {
    id: 'import-runtime-manifest',
    category: '分层边界',
    message: 'zevan-import 不得依赖 tokio 或 reqwest',
    fileFilter: (f) => f === 'crates/zevan-import/Cargo.toml',
    pattern:
      /^\s*(?:tokio|reqwest)(?:-[\w-]+)?\s*[=.]|^\s*\[(?:dev-|build-)?dependencies\.(?:tokio|reqwest)(?:-[\w-]+)?\]/,
  },
  {
    id: 'ui-import-app',
    category: '前端分层',
    message: '禁止子组件或页面反向 import @/App 制造循环依赖',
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

/**
 * 拆分 Rust 源码，返回同长度的两份文本
 * code 只留代码，非代码片段与字符串内容替换为空格
 * strings 只留字符串内容，其余替换为空格
 */
export function splitRustText(src) {
  const n = src.length;
  const code = src.split('');
  const strs = code.map((ch) => (ch === '\n' || ch === '\r' ? ch : ' '));
  const isBreak = (i) => src[i] === '\n' || src[i] === '\r';
  const blank = (i) => {
    if (!isBreak(i)) code[i] = ' ';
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
        blank(i);
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      let depth = 0;
      while (i < n) {
        if (src[i] === '/' && src[i + 1] === '*') {
          depth += 1;
          blank(i);
          blank(i + 1);
          i += 2;
        } else if (src[i] === '*' && src[i + 1] === '/') {
          depth -= 1;
          blank(i);
          blank(i + 1);
          i += 2;
          if (depth === 0) break;
        } else {
          blank(i);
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

  return { code: code.join(''), strings: strs.join('') };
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
 * 查找 tracing 日志宏中输出令牌明文的位置
 * 按整个宏调用匹配，跨行写法同样命中
 * 放行 `token_suffix(...)` 包裹的取值，以及 `token_suffix`、`token_name` 等不同名标识符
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

const HOTSPOTS = [
  { prefix: 'crates/zevan-core/src/mcp_server.rs', hint: '触及 /gateway 协议入口与鉴权守卫，须核对受保护契约' },
  { prefix: 'crates/zevan-core/src/state/', hint: '触及全局共享状态，须核对锁作用域不跨 .await 与后台任务取消退出' },
  { prefix: 'crates/zevan-core/src/upstream.rs', hint: '触及上游生命周期，须核对双平台进程树回收与验活序号保护' },
  { prefix: 'crates/zevan-core/src/config/', hint: '触及本地配置结构，字段变更须在 CHANGELOG 说明是否需要重建' },
  { prefix: 'crates/zevan-core/src/managed/', hint: '触及托管进程与容器生命周期，须核对端口预检、单飞取消与进程树清理' },
  { prefix: 'crates/zevan-core/src/store', hint: '触及 SQLite 存储与调用脱敏，表结构变更须在 CHANGELOG 说明是否需要重建' },
  { prefix: 'crates/zevan-core/src/backup.rs', hint: '触及备份导入导出，须核对 env/headers/args/url 全字段默认脱敏' },
  { prefix: 'crates/zevan-core/src/api/', hint: '触及管理接口，须核对路径参数校验、双令牌隔离与纯展示字段不泄漏至协议面' },
  { prefix: 'ui/src/components/route-topology.tsx', hint: '触及总览拓扑画布核心组件，须核对 SSE 订阅与卸载清理' },
];

const REVIEW_SENSITIVE_RE =
  /^(?:\.agents\/skills\/|AGENTS\.md$|lefthook\.yml$|scripts\/|ui\/scripts\/|ui\/package\.json$)/;

/**
 * 找出评审时会被执行或当作指令读取的改动文件
 */
export function findReviewSensitivePaths(files) {
  return files.filter((f) => REVIEW_SENSITIVE_RE.test(f));
}

const ICON_OUTPUTS = [
  'apps/zevan-desktop/icons/32x32.png',
  'apps/zevan-desktop/icons/128x128.png',
  'apps/zevan-desktop/icons/128x128@2x.png',
  'apps/zevan-desktop/icons/icon.icns',
  'apps/zevan-desktop/icons/icon.png',
  'apps/zevan-desktop/icons/icon.ico',
  'apps/zevan-desktop/icons/tray.png',
  'ui/public/favicon.svg',
];

/**
 * 图标产物有改动但生成脚本没改时返回提示
 */
export function checkGeneratedIcons(files) {
  const changed = ICON_OUTPUTS.filter((f) => files.includes(f));
  if (changed.length === 0 || files.includes('ui/scripts/gen-icons.mjs')) return null;
  return {
    level: 'WARN',
    category: '生成产物',
    location: changed.join(', '),
    message: '未修改 ui/scripts/gen-icons.mjs，但图标文件有变动。请确认这不是 pnpm build 附带的无关差异',
  };
}

function excerptOf(line, rule, matched) {
  const text = rule.maskExcerpt ? line.replace(matched, `${matched.slice(0, 8)}…`) : line;
  return text.trim().slice(0, 120);
}

/**
 * 扫描单个文件并返回检出列表
 * changedLines 为改动行号 Set、'all' 或 null，改动行报 BLOCKER，其余报 WARN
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
        message: `${rule.message}\n    摘录: ${excerptOf(line, rule, hit[0])}`,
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
        category: '日志脱敏',
        ruleId: 'log-token',
        location: `${relPath}:${hit.line}`,
        line: hit.line,
        message: `禁止在日志宏中输出 ${hit.ident} 明文，需要尾号时使用 token_suffix\n    摘录: ${lines[hit.line - 1].trim().slice(0, 120)}`,
      });
    }
  }

  return findings;
}

/**
 * 解析命令行参数，默认相对 master
 */
export function parseArgs(argv) {
  let mode = null;
  let baseRef = DEFAULT_BASE;
  const setMode = (next) => {
    if (mode && mode !== next) throw new Error('--base、--staged 与 --all 只能选择其一');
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
      if (!value || value.startsWith('-')) throw new Error('--base 需要指定分支或提交');
      setMode('base');
      baseRef = value;
      i += 1;
    } else {
      throw new Error(`未知参数 ${arg}`);
    }
  }

  return { mode: mode ?? 'base', baseRef };
}

/**
 * 解析基准分支及其与 HEAD 的最近公共祖先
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
  throw new Error(`无法解析基准分支 ${baseRef}，请用 --base <ref> 指定`);
}

/**
 * 收集待扫描文件及其改动行
 */
export function collectTargetContext(repoRoot, { mode, baseRef }) {
  if (mode === 'staged') {
    const files = splitLines(runGit(['diff', '--cached', '--name-only', '--diff-filter=ACMR'], repoRoot));
    const diffText = runGit(['diff', '--cached', ...DIFF_FLAGS], repoRoot);
    return {
      label: '暂存区 (--staged)',
      files,
      changedByFile: parseUnifiedDiffChangedLines(diffText),
      untracked: new Set(),
    };
  }

  if (mode === 'all') {
    return {
      label: '全仓受控文件 (--all)',
      files: splitLines(runGit(['ls-files', '-co', '--exclude-standard'], repoRoot)),
      changedByFile: new Map(),
      untracked: new Set(),
    };
  }

  const { ref, mergeBase } = resolveBase(repoRoot, baseRef);
  const tracked = splitLines(
    runGit(['diff', '--name-only', '--diff-filter=ACMR', mergeBase, '--'], repoRoot),
  );
  const untrackedFiles = splitLines(runGit(['ls-files', '--others', '--exclude-standard'], repoRoot));
  const diffText = runGit(['diff', ...DIFF_FLAGS, mergeBase, '--'], repoRoot);
  return {
    label: `相对 ${ref} 的改动，含工作区与未跟踪文件（merge-base ${mergeBase.slice(0, 7)}）`,
    files: Array.from(new Set([...tracked, ...untrackedFiles])).sort(),
    changedByFile: parseUnifiedDiffChangedLines(diffText),
    untracked: new Set(untrackedFiles),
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
    console.error(`参数错误: ${err.message}\n${USAGE}`);
    return 2;
  }

  let repoRoot;
  let ctx;
  try {
    repoRoot = runGit(['rev-parse', '--show-toplevel'], process.cwd()).trim();
    ctx = collectTargetContext(repoRoot, args);
  } catch (err) {
    console.error(`预检失败: ${gitErrorMessage(err)}`);
    return 2;
  }

  const { label, files, changedByFile, untracked } = ctx;
  const findings = [];

  if (!fs.existsSync(path.join(repoRoot, 'ui/dist/.gitkeep'))) {
    findings.push({
      level: 'BLOCKER',
      category: '构建守卫',
      location: 'ui/dist/.gitkeep',
      message: '缺少占位文件 ui/dist/.gitkeep，会导致未构建前端时 cargo 编译失败',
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
  }

  console.log('=== Zevan 提交前预检 ===');
  console.log(`扫描范围: ${label}，共 ${files.length} 个文件`);

  if (args.mode !== 'all') {
    const sensitive = findReviewSensitivePaths(files);
    if (sensitive.length > 0) {
      console.log('\n[评审提示] 本次改动包含评审时会被执行或当作指令读取的文件：');
      for (const f of sensitive.slice(0, 10)) console.log(`  - ${f}`);
      if (sensitive.length > 10) console.log(`  - 另有 ${sensitive.length - 10} 个文件`);
      console.log('  评审外部 PR 时，请使用 master 上的 AGENTS.md、技能和脚本，不要执行 PR 中被改动的版本。');
    }

    const hitHotspots = HOTSPOTS.filter((h) => files.some((f) => f.startsWith(h.prefix)));
    if (hitHotspots.length > 0) {
      console.log('\n[触及核心热点提示]');
      for (const h of hitHotspots) console.log(`  - ${h.prefix}: ${h.hint}`);
    }
  }

  if (files.length === 0) {
    console.log('\n没有需要扫描的改动。需要扫描全仓时请使用 --all。');
  }

  const blockers = findings.filter((f) => f.level === 'BLOCKER');
  const warnings = findings.filter((f) => f.level === 'WARN');

  if (findings.length === 0) {
    console.log('\n✓ 预检通过：0 阻断项，0 警告项。');
    return 0;
  }

  console.log(`\n检出结果：${blockers.length} 个阻断项 (BLOCKER)，${warnings.length} 个警告项 (WARN)\n`);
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
