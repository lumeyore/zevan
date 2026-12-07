import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkGeneratedIcons,
  collectTargetContext,
  FIXTURE_ALLOWLIST,
  findLogTokenLeaks,
  findReviewSensitivePaths,
  parseArgs,
  parseUnifiedDiffChangedLines,
  resolveBase,
  scanText,
  splitRustText,
} from './preflight-scan.mjs';

const SCRIPT = fileURLToPath(new URL('./preflight-scan.mjs', import.meta.url));
const SCRIPTS_DIR = path.dirname(SCRIPT);
const REPO_ROOT = path.resolve(SCRIPTS_DIR, '..');
const SKILL_ROOT = path.join(REPO_ROOT, '.agents', 'skills', 'zevan-code-review');
const FIXTURE_REL = 'scripts/preflight-scan.test.mjs';
const RS = 'crates/zevan-core/src/demo.rs';

const ip = (...parts) => parts.join('.');
const scan = (relPath, text, changedLines = 'all') => scanText(relPath, text, { changedLines });
const hasRule = (findings, ruleId) => findings.some((f) => f.ruleId === ruleId);

test('本机路径：命中个人目录，放行公共目录与占位符', () => {
  const cases = [
    [String.raw`const p = "C:\Users\alice\work";`, true],
    ['const p = "/Users/alice/work";', true],
    ['const p = "/home/alice/work";', true],
    [`const p = "${['C:', 'Users', 'bob'].join('/')}/work";`, true],
    [String.raw`const p = "C:\Users\Public\Documents";`, false],
    [String.raw`const p = "C:\Users\<name>\work";`, false],
    ['const p = "/home/runner/work";', false],
    ['const p = "/home/<user>/work";', false],
    ['const p = "/Users/<name>/work";', false],
    ['const p = "/usr/local/bin";', false],
  ];
  for (const [line, expected] of cases) {
    assert.equal(hasRule(scan(RS, line), 'local-path'), expected, line);
  }
});

test('内网地址：命中私有网段，放行回环与公网地址', () => {
  const cases = [
    ['const h = "192.168.1.10";', true],
    ['const h = "10.0.0.5";', true],
    ['const h = "172.16.0.9";', true],
    [`const h = "${ip(172, 31, 255, 255)}";`, true],
    ['const h = "127.0.0.1";', false],
    ['const h = "172.32.0.1";', false],
    ['const h = "172.15.0.1";', false],
    ['const h = "8.8.8.8";', false],
    ['const h = "110.0.0.5";', false],
    ['const v = "v10.0.0.5";', false],
  ];
  for (const [line, expected] of cases) {
    assert.equal(hasRule(scan(RS, line), 'private-ip'), expected, line);
  }
});

test('密钥前缀：命中真实密钥形态，放行占位值，输出摘录已打码', () => {
  const cases = [
    ['const k = "sk-live-abcd1234";', true],
    ['const k = "sk_live_abcd1234";', true],
    ['const k = "ghp_abcdefghijklmnop1234";', true],
    ['const k = "github_pat_abcdefghijklmnopqrstuv";', true],
    ['const k = "AKIAABCDEFGHIJKLMNOP";', true],
    ['const k = "test-secret-abcd1234";', false],
    ['const k = "zv_adm_test_abcd1234";', false],
    ['const k = "sk-live-ab";', false],
    ['const k = "ghp_short";', false],
    ['const k = "AKIAABCDEFGHIJKLMNO";', false],
  ];
  for (const [line, expected] of cases) {
    assert.equal(hasRule(scan(RS, line), 'secret-prefix'), expected, line);
  }

  const [finding] = scan(RS, 'const k = "ghp_abcdefghijklmnop1234";');
  assert.ok(!finding.message.includes('abcdefghijklmnop1234'));
});

test('行规则级别：改动行报 BLOCKER，旧行报 WARN，全量模式全部 BLOCKER', () => {
  const src = ['let old = "10.0.0.5";', 'let added = "192.168.1.10";'].join('\n');

  const partial = scan(RS, src, new Set([2]));
  assert.deepEqual(
    partial.map((f) => `${f.line}:${f.level}`),
    ['1:WARN', '2:BLOCKER'],
  );
  assert.deepEqual(
    scan(RS, src, null).map((f) => f.level),
    ['WARN', 'WARN'],
  );
  assert.deepEqual(
    scan(RS, src, 'all').map((f) => f.level),
    ['BLOCKER', 'BLOCKER'],
  );
});

const MULTI_LINE_MACRO = [
  'fn run() {',
  '    tracing::warn!(',
  '        target: "zevan::gateway",',
  '        token = %self.entry_token,',
  '        "request failed"',
  '    );',
  '}',
].join('\n');

test('日志脱敏：单行与多行宏中的令牌明文均被检出', () => {
  const positives = [
    'tracing::info!(token = %entry_token, "gateway started");',
    'tracing::error!(url = %admin_ui_url, "ready");',
    'tracing::debug!("{}", default_entry_token);',
    'warn!(admin_token = ?cfg.admin_token);',
    'tracing::info!("url {admin_ui_url} ready");',
    'tracing::info!("token {admin_token:?}");',
    'tracing::event!(Level::INFO, token = %entry_token);',
    MULTI_LINE_MACRO,
    'tracing::info!("a)", ch = \')\', token = %entry_token);',
  ];
  for (const text of positives) {
    assert.ok(hasRule(scan(RS, text), 'log-token'), text);
  }

  const [hit] = findLogTokenLeaks(MULTI_LINE_MACRO);
  assert.deepEqual(hit, { ident: 'entry_token', line: 4, startLine: 2, endLine: 6 });
});

test('日志脱敏：不误判尾号、名称、字符串与非宏调用代码', () => {
  const negatives = [
    'tracing::info!(token = %token_name, token_suffix = %suffix, "ok");',
    'tracing::info!(entry_token_suffix = %suffix, "ok");',
    'tracing::info!(token = %token_suffix(&entry_token), "ok");',
    'tracing::info!(token = %token_suffix(&self.entry_token), "ok");',
    '// tracing::info!(token = %entry_token);',
    '/* tracing::info!(token = %entry_token); */',
    'tracing::info!("admin_token rotated");',
    'tracing::info!("literal {{entry_token}} braces");',
    'tracing::info!("suffix {entry_token_suffix}");',
    'let entry_token = make();\nstore(entry_token);',
    'tracing::info!("closing ) paren");\nlet _ = entry_token;',
  ];
  for (const text of negatives) {
    assert.deepEqual(findLogTokenLeaks(text), [], text);
  }

  const text = 'tracing::info!(token = %entry_token);';
  assert.ok(!hasRule(scan('ui/src/lib/demo.ts', text), 'log-token'));
});

test('日志脱敏：多行宏任一行被改动即报 BLOCKER，未触及则报 WARN', () => {
  const levelOf = (changedLines) => scan(RS, MULTI_LINE_MACRO, changedLines)[0].level;

  assert.equal(levelOf(new Set([4])), 'BLOCKER');
  assert.equal(levelOf(new Set([2])), 'BLOCKER');
  assert.equal(levelOf(new Set([6])), 'BLOCKER');
  assert.equal(levelOf(new Set([1])), 'WARN');
  assert.equal(levelOf(new Set([7])), 'WARN');
  assert.equal(levelOf(null), 'WARN');
  assert.equal(levelOf('all'), 'BLOCKER');

  const [finding] = scan(RS, MULTI_LINE_MACRO, 'all');
  assert.equal(finding.location, `${RS}:4`);
});

test('splitRustText：保持长度，分离代码与字符串，保留生命周期标记', () => {
  const src = [
    'let a = "x(y)"; // tail ) here',
    "let c = ')'; /* ( */ let r = r#\"a\"b\"#;",
    "let l: &'a str = \"q\";",
  ].join('\n');
  const { code, strings } = splitRustText(src);

  assert.equal(code.length, src.length);
  assert.equal(strings.length, src.length);
  assert.equal(code.split('\n').length, 3);
  assert.ok(!code.includes('x(y)') && !code.includes('tail') && !code.includes('/*'));
  assert.ok(code.includes("&'a str"));
  assert.ok(strings.includes('x(y)') && strings.includes('a"b') && strings.includes('q'));
});

test('分层边界：zevan-import 禁止引用 tokio 与 reqwest，其余交给 clippy', () => {
  const importRs = 'crates/zevan-import/src/scan.rs';
  assert.ok(hasRule(scan(importRs, 'use tokio::fs;'), 'import-runtime-dep'));
  assert.ok(hasRule(scan(importRs, 'let r = reqwest::get(url);'), 'import-runtime-dep'));
  assert.ok(!hasRule(scan('crates/zevan-core/src/net.rs', 'use tokio::fs;'), 'import-runtime-dep'));

  const delegated = [
    'std::fs::write(path, data)?;',
    'let c = std::process::Command::new("node");',
    'let f = OpenOptions::new().read(true);',
    'std::fs::remove_file(path)?;',
  ];
  for (const text of delegated) {
    assert.deepEqual(scan(importRs, text), [], text);
  }
});

test('分层边界：zevan-import 清单禁止声明 tokio 与 reqwest 依赖', () => {
  const manifest = 'crates/zevan-import/Cargo.toml';
  const positives = [
    'tokio = "1"',
    'tokio.workspace = true',
    'tokio-util = "0.7"',
    'reqwest = { workspace = true }',
    '[dependencies.tokio]',
  ];
  for (const text of positives) {
    assert.ok(hasRule(scan(manifest, text), 'import-runtime-manifest'), text);
  }

  const negatives = ['serde.workspace = true', 'description = "tokio free"', '# tokio = "1"'];
  for (const text of negatives) {
    assert.deepEqual(scan(manifest, text), [], text);
  }
  assert.deepEqual(scan('crates/zevan-core/Cargo.toml', 'tokio = "1"'), []);
});

test('前端分层：子组件禁止反向 import @/App', () => {
  const positives = ["import { App } from '@/App';", 'import { App } from "@/App";'];
  for (const text of positives) {
    assert.ok(hasRule(scan('ui/src/pages/home.tsx', text), 'ui-import-app'), text);
  }
  assert.deepEqual(scan('ui/src/pages/home.tsx', "import './App.css';\nimport x from '@/App.css';"), []);
  assert.deepEqual(scan('ui/src/main.tsx', "import { App } from '@/App';"), []);
  assert.deepEqual(scan('ui/src/App.tsx', "import { App } from '@/App';"), []);
  assert.deepEqual(scan('crates/zevan-core/src/demo.rs', "from '@/App'"), []);
});

test('规则委托：fetch 与 EventSource 由 Biome 拦截，写盘与子进程由 clippy 拦截', () => {
  assert.deepEqual(scan('ui/src/pages/home.tsx', "fetch('/api/v1/x');\nnew EventSource('/events');"), []);
  assert.deepEqual(
    scan('ui/src/pages/home.tsx', "window.fetch('/x');\nnew globalThis.EventSource('/e');"),
    [],
  );

  const biome = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ui/biome.json'), 'utf8'));
  const rules = biome.linter.rules;
  const denied = rules.style.noRestrictedGlobals.options.deniedGlobals;
  assert.ok('fetch' in denied && 'EventSource' in denied);

  const restricted = rules.nursery.noJsRestrictedProperties;
  assert.equal(restricted.level, 'error');
  for (const object of ['window', 'globalThis', 'self']) {
    for (const property of ['fetch', 'EventSource']) {
      const covered = restricted.options.entries.some((e) => e.object === object && e.property === property);
      assert.ok(covered, `${object}.${property}`);
    }
  }

  const apiOverride = biome.overrides.find((o) => o.includes.includes('**/src/lib/api.ts'));
  assert.equal(apiOverride.linter.rules.style.noRestrictedGlobals, 'off');
  assert.equal(apiOverride.linter.rules.nursery.noJsRestrictedProperties, 'off');

  const clippy = fs.readFileSync(path.join(REPO_ROOT, 'crates/zevan-import/clippy.toml'), 'utf8');
  for (const method of [
    'std::fs::write',
    'std::fs::File::create',
    'std::fs::OpenOptions::open',
    'std::fs::remove_file',
    'std::process::Command::new',
    'std::net::TcpStream::connect',
  ]) {
    assert.ok(clippy.includes(`path = "${method}"`), method);
  }
});

test('夹具白名单：按文件、规则与命中文本精确放行', () => {
  const allowed = [
    String.raw`const p = "C:\Users\alice\work";`,
    'const p = "/Users/alice/work";',
    'const p = "/home/alice/work";',
    'const h = "192.168.1.10";',
    'const h = "10.0.0.5";',
    'const h = "172.16.0.9";',
    'const k = "sk-live-abcd1234";',
    'const k = "sk_live_abcd1234";',
    'const k = "ghp_abcdefghijklmnop1234";',
    'const k = "github_pat_abcdefghijklmnopqrstuv";',
    'const k = "AKIAABCDEFGHIJKLMNOP";',
  ];
  for (const text of allowed) {
    assert.deepEqual(scan(FIXTURE_REL, text), [], text);
    assert.equal(scan(RS, text).length, 1, text);
  }

  const notListed = [
    `const p = "${['C:', 'Users', 'bob'].join('\\')}";`,
    `const h = "${ip(192, 168, 9, 9)}";`,
    `const k = "${['sk', 'live', 'zzzz9999'].join('-')}";`,
  ];
  for (const text of notListed) {
    assert.equal(scan(FIXTURE_REL, text).length, 1, text);
  }

  assert.ok(FIXTURE_ALLOWLIST.every((e) => e.file === FIXTURE_REL && e.text.length > 0));
});

test('自扫描：技能目录与脚本目录下的全部文件不再被整体跳过且扫描结果为空', () => {
  const collected = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else collected.push(abs);
    }
  };
  walk(SKILL_ROOT);
  walk(SCRIPTS_DIR);

  const rels = collected.map((abs) => path.relative(REPO_ROOT, abs).split(path.sep).join('/'));
  assert.ok(rels.includes(FIXTURE_REL));
  assert.ok(rels.some((r) => r.endsWith('SKILL.md')));
  for (const [i, abs] of collected.entries()) {
    const findings = scan(rels[i], fs.readFileSync(abs, 'utf8'));
    assert.deepEqual(findings, [], rels[i]);
  }
});

test('评审提示：识别评审时会被执行或读取的改动文件', () => {
  const files = [
    '.agents/skills/zevan-code-review/SKILL.md',
    'AGENTS.md',
    'lefthook.yml',
    'scripts/check-commit-msg.mjs',
    'ui/scripts/gen-icons.mjs',
    'ui/package.json',
    'docs/AGENTS.md',
    'ui/src/lib/api.ts',
    'ui/tsconfig.json',
    'ui/public/scripts/app.js',
    'crates/zevan-core/src/lib.rs',
    'my-scripts/run.mjs',
    'package.json',
  ];
  assert.deepEqual(findReviewSensitivePaths(files), files.slice(0, 6));
  assert.deepEqual(findReviewSensitivePaths(['README.md']), []);
});

test('生成产物：图标有改动但生成脚本未改时提示', () => {
  const icon = 'apps/zevan-desktop/icons/icon.png';
  assert.equal(checkGeneratedIcons([icon])?.level, 'WARN');
  assert.equal(checkGeneratedIcons([icon, 'ui/scripts/gen-icons.mjs']), null);
  assert.equal(checkGeneratedIcons(['README.md']), null);
});

test('parseUnifiedDiffChangedLines：解析多块、单行块与新文件', () => {
  const diff = [
    'diff --git a/crates/zevan-core/src/a.rs b/crates/zevan-core/src/a.rs',
    '--- a/crates/zevan-core/src/a.rs',
    '+++ b/crates/zevan-core/src/a.rs',
    '@@ -10 +10 @@',
    '-old',
    '+new',
    '@@ -20,2 +20,0 @@ fn demo()',
    '-removed',
    '-removed',
    '@@ -30,0 +29,2 @@',
    '+added one',
    '+added two',
    'diff --git a/docs/new.md b/docs/new.md',
    '--- /dev/null',
    '+++ b/docs/new.md',
    '@@ -0,0 +1,3 @@',
    '+a',
    '+b',
    '+c',
  ].join('\n');

  const map = parseUnifiedDiffChangedLines(diff);
  assert.deepEqual(Array.from(map.get('crates/zevan-core/src/a.rs')), [10, 29, 30]);
  assert.deepEqual(Array.from(map.get('docs/new.md')), [1, 2, 3]);
});

test('parseUnifiedDiffChangedLines：删除文件、纯重命名与内容行不影响解析', () => {
  const diff = [
    'diff --git a/gone.rs b/gone.rs',
    '--- a/gone.rs',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-x',
    '-y',
    'diff --git a/moved.rs b/renamed.rs',
    'similarity index 100%',
    'rename from moved.rs',
    'rename to renamed.rs',
    'diff --git a/tricky.txt b/tricky.txt',
    '--- a/tricky.txt',
    '+++ b/tricky.txt',
    '@@ -4 +4,2 @@',
    '-before',
    '+++ b/other.txt',
    '+line after',
    '\\ No newline at end of file',
    '@@ -9 +10 @@',
    '-tail',
    '+tail changed',
  ].join('\n');

  const map = parseUnifiedDiffChangedLines(diff);
  assert.deepEqual(Array.from(map.keys()), ['tricky.txt']);
  assert.deepEqual(Array.from(map.get('tricky.txt')), [4, 5, 10]);
});

test('parseArgs：默认相对 master，三种模式互斥', () => {
  assert.deepEqual(parseArgs([]), { mode: 'base', baseRef: 'master' });
  assert.deepEqual(parseArgs(['--base', 'develop']), { mode: 'base', baseRef: 'develop' });
  assert.deepEqual(parseArgs(['--staged']), { mode: 'staged', baseRef: 'master' });
  assert.deepEqual(parseArgs(['--all']), { mode: 'all', baseRef: 'master' });

  assert.throws(() => parseArgs(['--staged', '--all']), /只能选择其一/);
  assert.throws(() => parseArgs(['--base', 'dev', '--staged']), /只能选择其一/);
  assert.throws(() => parseArgs(['--base']), /--base 需要/);
  assert.throws(() => parseArgs(['--base', '--staged']), /--base 需要/);
  assert.throws(() => parseArgs(['--unknown']), /未知参数/);
});

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'preflight',
  GIT_AUTHOR_EMAIL: 'preflight@example.com',
  GIT_COMMITTER_NAME: 'preflight',
  GIT_COMMITTER_EMAIL: 'preflight@example.com',
};
const tempRepos = [];

after(() => {
  for (const dir of tempRepos) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function git(repo, ...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: GIT_ENV, stdio: 'pipe' });
}

function writeFile(repo, rel, text) {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

function commitAll(repo, message) {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '--no-verify', '-m', message);
}

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'zevan-preflight-'));
  tempRepos.push(repo);
  git(repo, 'init', '-q');
  git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/master');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFile(repo, 'ui/dist/.gitkeep', '');
  writeFile(repo, 'crates/zevan-core/src/old.rs', 'let legacy = "10.0.0.5";\nlet keep = 1;\n');
  writeFile(repo, 'crates/zevan-core/src/clean.rs', 'fn clean() {}\n');
  commitAll(repo, 'base');
  return repo;
}

function runCli(repo, ...args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: GIT_ENV,
  });
  const findings = result.stdout
    .split('\n')
    .filter((line) => /^\[(?:BLOCKER|WARN)\] /.test(line))
    .map((line) => {
      const [, level, , location] = /^\[(\w+)\] \[([^\]]+)\] (.+)$/.exec(line.trim());
      return `${location} ${level}`;
    });
  return { code: result.status, out: result.stdout, err: result.stderr, findings };
}

test('--base：master 工作区干净时不扫描任何文件，不回退全仓', () => {
  const repo = makeRepo();
  const run = runCli(repo);
  assert.equal(run.code, 0);
  assert.deepEqual(run.findings, []);
  assert.match(run.out, /没有需要扫描的改动/);
  assert.match(run.out, /相对 master/);

  const all = runCli(repo, '--all');
  assert.equal(all.code, 1);
  assert.deepEqual(all.findings, ['crates/zevan-core/src/old.rs:1 BLOCKER']);
});

test('--base：合并分支提交、工作区改动与未跟踪文件，只对改动行报 BLOCKER', () => {
  const repo = makeRepo();
  git(repo, 'checkout', '-q', '-b', 'feature');
  writeFile(
    repo,
    'crates/zevan-core/src/old.rs',
    'let legacy = "10.0.0.5";\nlet keep = 1;\nlet added = "192.168.1.10";\n',
  );
  commitAll(repo, 'feature commit');
  writeFile(repo, 'crates/zevan-core/src/clean.rs', 'fn clean() {}\nlet wip = "192.168.1.10";\n');
  writeFile(repo, 'crates/zevan-core/src/fresh.rs', 'let t = "172.16.0.9";\n');

  const expected = [
    'crates/zevan-core/src/clean.rs:2 BLOCKER',
    'crates/zevan-core/src/fresh.rs:1 BLOCKER',
    'crates/zevan-core/src/old.rs:1 WARN',
    'crates/zevan-core/src/old.rs:3 BLOCKER',
  ];
  const byDefault = runCli(repo);
  assert.equal(byDefault.code, 1);
  assert.deepEqual([...byDefault.findings].sort(), expected);

  const explicit = runCli(repo, '--base', 'master');
  assert.deepEqual(explicit.findings, byDefault.findings);

  const fromHead = runCli(repo, '--base', 'HEAD');
  assert.deepEqual([...fromHead.findings].sort(), [expected[0], expected[1]]);

  const all = runCli(repo, '--all');
  assert.ok(all.findings.length >= 4);
  assert.ok(all.findings.every((f) => f.endsWith(' BLOCKER')));
  assert.ok(all.findings.includes('crates/zevan-core/src/old.rs:1 BLOCKER'));
});

test('--base：基准分支不存在时报错退出', () => {
  const repo = makeRepo();
  const run = runCli(repo, '--base', 'no-such-branch');
  assert.equal(run.code, 2);
  assert.match(run.err, /无法解析基准分支 no-such-branch/);
  assert.throws(() => resolveBase(repo, 'no-such-branch'), /无法解析基准分支/);

  const resolved = resolveBase(repo, 'master');
  assert.equal(resolved.ref, 'master');
  assert.equal(resolved.mergeBase, git(repo, 'rev-parse', 'HEAD').trim());
});

test('--base：基准分支前进后以 merge-base 为准，不把 master 的新提交当作改动', () => {
  const repo = makeRepo();
  git(repo, 'checkout', '-q', '-b', 'feature');
  writeFile(repo, 'crates/zevan-core/src/mine.rs', 'fn mine() {}\n');
  commitAll(repo, 'feature work');
  git(repo, 'checkout', '-q', 'master');
  writeFile(repo, 'crates/zevan-core/src/theirs.rs', 'let t = "192.168.1.10";\n');
  commitAll(repo, 'master moves on');
  git(repo, 'checkout', '-q', 'feature');

  const ctx = collectTargetContext(repo, { mode: 'base', baseRef: 'master' });
  assert.deepEqual(ctx.files, ['crates/zevan-core/src/mine.rs']);
  assert.deepEqual(runCli(repo).findings, []);
});

test('--base：纯重命名的文件按旧行处理，只报 WARN', () => {
  const repo = makeRepo();
  git(repo, 'checkout', '-q', '-b', 'feature');
  git(repo, 'mv', 'crates/zevan-core/src/old.rs', 'crates/zevan-core/src/moved.rs');
  commitAll(repo, 'rename only');

  const run = runCli(repo);
  assert.equal(run.code, 0);
  assert.deepEqual(run.findings, ['crates/zevan-core/src/moved.rs:1 WARN']);
});

test('--staged：只扫描暂存区内容与暂存的改动行', () => {
  const repo = makeRepo();
  writeFile(repo, 'crates/zevan-core/src/clean.rs', 'fn clean() {}\nlet staged = "192.168.1.10";\n');
  git(repo, 'add', 'crates/zevan-core/src/clean.rs');
  writeFile(repo, 'crates/zevan-core/src/clean.rs', 'fn clean() {}\nlet staged = "192.168.1.10";\nlet later = 1;\n');
  writeFile(repo, 'crates/zevan-core/src/fresh.rs', 'let t = "172.16.0.9";\n');

  const run = runCli(repo, '--staged');
  assert.equal(run.code, 1);
  assert.deepEqual(run.findings, ['crates/zevan-core/src/clean.rs:2 BLOCKER']);
});

test('评审提示：改动含技能、脚本或钩子配置时输出提示，全量模式不输出', () => {
  const repo = makeRepo();
  assert.doesNotMatch(runCli(repo).out, /评审提示/);

  writeFile(repo, 'scripts/helper.mjs', 'export const x = 1;\n');
  writeFile(repo, 'AGENTS.md', '# demo\n');
  writeFile(repo, 'ui/scripts/gen.mjs', 'export const y = 1;\n');
  writeFile(repo, 'ui/package.json', '{}\n');
  const run = runCli(repo);
  assert.equal(run.code, 0);
  assert.match(run.out, /\[评审提示\]/);
  assert.match(run.out, /- AGENTS\.md/);
  assert.match(run.out, /- scripts\/helper\.mjs/);
  assert.match(run.out, /- ui\/scripts\/gen\.mjs/);
  assert.match(run.out, /- ui\/package\.json/);
  assert.match(run.out, /使用 master 上的 AGENTS\.md、技能和脚本/);

  assert.doesNotMatch(runCli(repo, '--all').out, /评审提示/);
});

test('构建守卫：缺少 ui/dist/.gitkeep 时报 BLOCKER', () => {
  const repo = makeRepo();
  fs.rmSync(path.join(repo, 'ui/dist/.gitkeep'));
  const run = runCli(repo);
  assert.equal(run.code, 1);
  assert.deepEqual(run.findings, ['ui/dist/.gitkeep BLOCKER']);
});

test('核心热点提示：触及 crates/zevan-core/src/state/ 下模块时输出提示', () => {
  const repo = makeRepo();
  writeFile(repo, 'crates/zevan-core/src/state/config_coord.rs', 'pub fn ok() {}\n');
  const run = runCli(repo);
  assert.equal(run.code, 0);
  assert.match(run.out, /\[触及核心热点提示\]/);
  assert.match(run.out, /crates\/zevan-core\/src\/state\//);
});
