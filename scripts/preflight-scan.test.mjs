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
const FIXTURE_REL = 'scripts/preflight-scan.test.mjs';
const RS = 'crates/zevan-core/src/demo.rs';

const ip = (...parts) => parts.join('.');
const scan = (relPath, text, changedLines = 'all') => scanText(relPath, text, { changedLines });
const hasRule = (findings, ruleId) => findings.some((f) => f.ruleId === ruleId);

test('local-path: matches personal home directories and allows public dirs and placeholders', () => {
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

test('private-ip: matches private ranges and allows loopback and public addresses', () => {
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

test('secret-prefix: matches real secret shapes, allows placeholders, and masks excerpts', () => {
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

test('line rule severity: BLOCKER on modified lines, WARN on old lines, all BLOCKER in --all mode', () => {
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

test('log-token: detects plaintext tokens in single-line and multi-line macros', () => {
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

test('log-token: ignores suffixes, names, strings, and non-macro code', () => {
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

test('log-token: reports BLOCKER if any line of a multi-line macro changed, otherwise WARN', () => {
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

test('splitRustText: preserves length, separates code and strings, and keeps lifetimes', () => {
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

test('layering: zevan-import forbids tokio and reqwest while delegating other rules to clippy', () => {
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

test('layering: zevan-import manifest forbids tokio and reqwest dependencies', () => {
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

test('frontend layering: child components must not import @/App', () => {
  const positives = ["import { App } from '@/App';", 'import { App } from "@/App";'];
  for (const text of positives) {
    assert.ok(hasRule(scan('ui/src/pages/home.tsx', text), 'ui-import-app'), text);
  }
  assert.deepEqual(scan('ui/src/pages/home.tsx', "import './App.css';\nimport x from '@/App.css';"), []);
  assert.deepEqual(scan('ui/src/main.tsx', "import { App } from '@/App';"), []);
  assert.deepEqual(scan('ui/src/App.tsx', "import { App } from '@/App';"), []);
  assert.deepEqual(scan('crates/zevan-core/src/demo.rs', "from '@/App'"), []);
});

test('rule delegation: Biome blocks fetch/EventSource and clippy blocks disk writes/subprocesses', () => {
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

test('fixture allowlist: allows exact file, ruleId, and matched text entries only', () => {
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

test('self-scan: skills and scripts directories are scanned cleanly with zero findings', () => {
  const collected = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else collected.push(abs);
    }
  };
  walk(path.join(REPO_ROOT, '.agents', 'skills', 'zevan-code-review'));
  walk(SCRIPTS_DIR);

  const rels = collected.map((abs) => path.relative(REPO_ROOT, abs).split(path.sep).join('/'));
  assert.ok(rels.includes(FIXTURE_REL) && rels.some((r) => r.endsWith('SKILL.md')));
  for (const [i, abs] of collected.entries()) {
    const findings = scan(rels[i], fs.readFileSync(abs, 'utf8'));
    assert.deepEqual(findings, [], rels[i]);
  }
});

test('review notice: detects modified files executed or read as instructions during review', () => {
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

test('generated assets: warns when icons change without modifying the generator script', () => {
  const icon = 'apps/zevan-desktop/icons/icon.png';
  assert.equal(checkGeneratedIcons([icon])?.level, 'WARN');
  assert.equal(checkGeneratedIcons([icon, 'ui/scripts/gen-icons.mjs']), null);
  assert.equal(checkGeneratedIcons(['README.md']), null);
});

test('parseUnifiedDiffChangedLines: parses multi-hunk, single-line hunk, and new files', () => {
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

test('parseUnifiedDiffChangedLines: handles deleted files, pure renames, and tricky content lines', () => {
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

test('parseArgs: defaults to master and enforces mutual exclusion among modes', () => {
  assert.deepEqual(parseArgs([]), { mode: 'base', baseRef: 'master' });
  assert.deepEqual(parseArgs(['--base', 'develop']), { mode: 'base', baseRef: 'develop' });
  assert.deepEqual(parseArgs(['--staged']), { mode: 'staged', baseRef: 'master' });
  assert.deepEqual(parseArgs(['--all']), { mode: 'all', baseRef: 'master' });

  assert.throws(() => parseArgs(['--staged', '--all']), /mutually exclusive/);
  assert.throws(() => parseArgs(['--base', 'dev', '--staged']), /mutually exclusive/);
  assert.throws(() => parseArgs(['--base']), /--base requires/);
  assert.throws(() => parseArgs(['--base', '--staged']), /--base requires/);
  assert.throws(() => parseArgs(['--unknown']), /Unknown argument/);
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

test('--base: scans nothing on a clean master worktree without falling back to full scan', () => {
  const repo = makeRepo();
  const run = runCli(repo);
  assert.equal(run.code, 0);
  assert.deepEqual(run.findings, []);
  assert.match(run.out, /No changes to scan/);
  assert.match(run.out, /against master/);

  const all = runCli(repo, '--all');
  assert.equal(all.code, 1);
  assert.deepEqual(all.findings, ['crates/zevan-core/src/old.rs:1 BLOCKER']);
});

test('--base: combines branch commits, worktree edits, and untracked files; BLOCKER only on changed lines', () => {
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
    'crates/zevan-core/src/fresh.rs WARN',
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
  assert.deepEqual([...fromHead.findings].sort(), [expected[0], expected[1], expected[2]]);

  const all = runCli(repo, '--all');
  assert.ok(all.findings.length >= 4);
  assert.ok(all.findings.every((f) => f.endsWith(' BLOCKER')));
  assert.ok(all.findings.includes('crates/zevan-core/src/old.rs:1 BLOCKER'));
});

test('--base: exits with error when base ref does not exist', () => {
  const repo = makeRepo();
  const run = runCli(repo, '--base', 'no-such-branch');
  assert.equal(run.code, 2);
  assert.match(run.err, /Unable to resolve base ref no-such-branch/);
  assert.throws(() => resolveBase(repo, 'no-such-branch'), /Unable to resolve base ref/);

  const resolved = resolveBase(repo, 'master');
  assert.equal(resolved.ref, 'master');
  assert.equal(resolved.mergeBase, git(repo, 'rev-parse', 'HEAD').trim());
});

test('--base: uses merge-base after base advances without flagging new master commits', () => {
  const repo = makeRepo();
  git(repo, 'checkout', '-q', '-b', 'feature');
  const solid = Array.from({ length: 25 }, (_, i) => `pub fn mine_${i}() -> usize { ${i} }`).join('\n');
  writeFile(repo, 'crates/zevan-core/src/mine.rs', `${solid}\n`);
  commitAll(repo, 'feature work');
  git(repo, 'checkout', '-q', 'master');
  writeFile(repo, 'crates/zevan-core/src/theirs.rs', 'let t = "192.168.1.10";\n');
  commitAll(repo, 'master moves on');
  git(repo, 'checkout', '-q', 'feature');

  const ctx = collectTargetContext(repo, { mode: 'base', baseRef: 'master' });
  assert.deepEqual(ctx.files, ['crates/zevan-core/src/mine.rs']);
  assert.deepEqual(runCli(repo).findings, []);
});

test('--base: treats pure renames as untouched lines and reports WARN only', () => {
  const repo = makeRepo();
  git(repo, 'checkout', '-q', '-b', 'feature');
  git(repo, 'mv', 'crates/zevan-core/src/old.rs', 'crates/zevan-core/src/moved.rs');
  commitAll(repo, 'rename only');

  const run = runCli(repo);
  assert.equal(run.code, 0);
  assert.deepEqual(run.findings, ['crates/zevan-core/src/moved.rs:1 WARN']);
});

test('--staged: scans only staged content and staged modified lines', () => {
  const repo = makeRepo();
  writeFile(repo, 'crates/zevan-core/src/clean.rs', 'fn clean() {}\nlet staged = "192.168.1.10";\n');
  git(repo, 'add', 'crates/zevan-core/src/clean.rs');
  writeFile(repo, 'crates/zevan-core/src/clean.rs', 'fn clean() {}\nlet staged = "192.168.1.10";\nlet later = 1;\n');
  writeFile(repo, 'crates/zevan-core/src/fresh.rs', 'let t = "172.16.0.9";\n');

  const run = runCli(repo, '--staged');
  assert.equal(run.code, 1);
  assert.deepEqual(run.findings, ['crates/zevan-core/src/clean.rs:2 BLOCKER']);
});

test('review notice: prints notice for skills, scripts, or hook changes and omits it in --all mode', () => {
  const repo = makeRepo();
  assert.doesNotMatch(runCli(repo).out, /Review Notice/);

  writeFile(repo, 'scripts/helper.mjs', 'export const x = 1;\n');
  writeFile(repo, 'AGENTS.md', '# demo\n');
  writeFile(repo, 'ui/scripts/gen.mjs', 'export const y = 1;\n');
  writeFile(repo, 'ui/package.json', '{}\n');
  const run = runCli(repo);
  assert.equal(run.code, 0);
  assert.match(run.out, /\[Review Notice\]/);
  assert.match(run.out, /- AGENTS\.md/);
  assert.match(run.out, /- scripts\/helper\.mjs/);
  assert.match(run.out, /- ui\/scripts\/gen\.mjs/);
  assert.match(run.out, /- ui\/package\.json/);
  assert.match(run.out, /use AGENTS\.md, skills, and scripts from master/);

  assert.doesNotMatch(runCli(repo, '--all').out, /Review Notice/);
});

test('build guard: reports BLOCKER when ui/dist/.gitkeep is missing', () => {
  const repo = makeRepo();
  fs.rmSync(path.join(repo, 'ui/dist/.gitkeep'));
  const run = runCli(repo);
  assert.equal(run.code, 1);
  assert.deepEqual(run.findings, ['ui/dist/.gitkeep BLOCKER']);
});

test('core hotspot notice: prints hint when crates/zevan-core/src/state/ modules change', () => {
  const repo = makeRepo();
  writeFile(repo, 'crates/zevan-core/src/state/config_coord.rs', 'pub fn ok() {}\n');
  const run = runCli(repo);
  assert.equal(run.code, 0);
  assert.match(run.out, /\[Core Hotspot Notice\]/);
  assert.match(run.out, /crates\/zevan-core\/src\/state\//);
});
