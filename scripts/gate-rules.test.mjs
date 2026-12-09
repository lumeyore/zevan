import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkBaselineNotInflated,
  checkDependencyDirections,
  checkGateAntiDrift,
  checkTsOptionalNullableGuards,
} from './entropy-check.mjs';
import {
  checkShallowNewFiles,
  countEffectiveCodeLines,
  findNonEnglishComments,
  findUnpooledHttpClients,
  HOTSPOTS,
  ICON_OUTPUTS,
  scanText,
} from './preflight-scan.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs = [];

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function mkTempRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zevan-gate-rules-'));
  tempDirs.push(root);
  return root;
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

test('non-english-comment: detects CJK/Kana/Hangul comments across languages while ignoring strings and locales', () => {
  const zh = '\u4e2d\u6587\u6ce8\u91ca';
  const ja = '\u30b3\u30e1\u30f3\u30c8';
  const ko = '\ud55c\uad6d\uc5b4';

  // Rust line/block comments vs strings and raw strings
  const rsSrc = [
    `let s = "// ${zh}";`,
    `let raw = r#"/* ${zh} */"#;`,
    `// ${zh}`,
    `/* ${ja} */`,
    '// Plain English comment',
  ].join('\n');
  assert.deepEqual(
    findNonEnglishComments('crates/zevan-core/src/demo.rs', rsSrc).map((h) => h.line),
    [3, 4],
  );

  // TS/JS comments vs strings, URLs, and regex literals
  const tsSrc = [
    `const url = "https://example.com/${zh}";`,
    `const re = /[\\u3400-\\u9FFF]/g; // English`,
    `// ${ko}`,
    `/* multi\n * ${zh}\n */`,
  ].join('\n');
  assert.deepEqual(
    findNonEnglishComments('ui/src/lib/demo.ts', tsSrc).map((h) => h.line),
    [3, 5],
  );

  // TOML/YAML hash comments vs quoted values
  const tomlSrc = [`label = "# ${zh}"`, `# ${zh}`, '# English comment'].join('\n');
  assert.deepEqual(
    findNonEnglishComments('Cargo.toml', tomlSrc).map((h) => h.line),
    [2],
  );

  // Locale dictionaries and generated bindings are excluded
  assert.deepEqual(findNonEnglishComments('ui/src/locales/zh-CN/common.ts', `// ${zh}`), []);
  assert.deepEqual(findNonEnglishComments('ui/src/lib/generated/Demo.ts', `// ${zh}`), []);

  // Integration through scanText respects changedLines BLOCKER vs WARN
  const findings = scanText('ui/src/lib/demo.ts', tsSrc, { changedLines: new Set([3]) });
  const commentFindings = findings.filter((f) => f.ruleId === 'non-english-comment');
  assert.deepEqual(
    commentFindings.map((f) => `${f.line}:${f.level}`),
    ['3:BLOCKER', '5:WARN'],
  );
});

test('unpooled-http-client: blocks direct reqwest::Client construction in zevan-core prod outside sse_client.rs', () => {
  const badRs = [
    'fn probe() {',
    '    let c = reqwest::Client::new();',
    '    let b = reqwest::Client::builder().build();',
    '    let cb = reqwest::ClientBuilder::new().build();',
    '    // reqwest::Client::new() in comment is ignored',
    '    let s = "reqwest::Client::new()";',
    '}',
    '#[cfg(test)]',
    'mod tests {',
    '    fn ok_in_test() { let _ = reqwest::Client::new(); }',
    '}',
  ].join('\n');

  assert.deepEqual(
    findUnpooledHttpClients('crates/zevan-core/src/upstream.rs', badRs).map((h) => h.line),
    [2, 3, 4],
  );
  assert.deepEqual(findUnpooledHttpClients('crates/zevan-core/src/sse_client.rs', badRs), []);
  assert.deepEqual(findUnpooledHttpClients('apps/zevan-desktop/src/updater.rs', badRs), []);

  const findings = scanText('crates/zevan-core/src/upstream.rs', badRs, {
    changedLines: new Set([2]),
  });
  const poolFindings = findings.filter((f) => f.ruleId === 'unpooled-http-client');
  assert.deepEqual(
    poolFindings.map((f) => `${f.line}:${f.level}`),
    ['2:BLOCKER', '3:WARN', '4:WARN'],
  );
});

test('checkDependencyDirections enforces crate and frontend one-way layering', () => {
  const repo = mkTempRepo();
  writeFile(repo, 'crates/zevan-core/Cargo.toml', '[dependencies]\nzevan-desktop = "0.1"\n');
  writeFile(repo, 'apps/zevan-desktop/Cargo.toml', '[dependencies]\nrmcp = "1"\nrusqlite = "1"\nzevan-import = "0.1"\n');
  writeFile(repo, 'ui/src/components/bad.tsx', "import { Overview } from '@/pages/overview-page';\nexport const x = Overview;\n");
  writeFile(
    repo,
    'ui/src/lib/bad.ts',
    [
      "import { Bad } from '@/components/bad';",
      "import type { NavTab } from '@/components/zevan-glyph';",
      "import { Home } from '../pages/home';",
      'export type T = NavTab;',
      'export const y = [Bad, Home];',
    ].join('\n'),
  );
  writeFile(
    repo,
    'ui/src/lib/toast.tsx',
    "import { AnimatedToastStack } from '@/components/motion/animated-toast-stack';\nexport const T = AnimatedToastStack;\n",
  );

  const violations = checkDependencyDirections(repo);
  assert.ok(violations.some((v) => v.includes('zevan-core/Cargo.toml') && v.includes('zevan-desktop')));
  assert.ok(violations.some((v) => v.includes('zevan-desktop/Cargo.toml') && v.includes('rmcp')));
  assert.ok(violations.some((v) => v.includes('zevan-desktop/Cargo.toml') && v.includes('rusqlite')));
  assert.ok(violations.some((v) => v.includes('zevan-desktop/Cargo.toml') && v.includes('zevan-import')));
  assert.ok(violations.some((v) => v.includes('ui/src/components/bad.tsx') && v.includes('@/pages/overview-page')));
  assert.ok(violations.some((v) => v.includes('ui/src/lib/bad.ts') && v.includes('@/components/bad')));
  assert.ok(violations.some((v) => v.includes('ui/src/lib/bad.ts') && v.includes('../pages/home')));
  // Type-only component import and documented toast bridge are allowed
  assert.ok(!violations.some((v) => v.includes('zevan-glyph')));
  assert.ok(!violations.some((v) => v.includes('ui/src/lib/toast.tsx')));
});

test('checkGateAntiDrift and checkTsOptionalNullableGuards catch drift and pass on the real repo', () => {
  assert.deepEqual(checkGateAntiDrift(REPO_ROOT), []);
  assert.deepEqual(checkTsOptionalNullableGuards(REPO_ROOT), []);

  const repo = mkTempRepo();
  for (const h of HOTSPOTS) {
    const target = h.prefix.endsWith('/') ? `${h.prefix}keep.rs` : h.prefix;
    writeFile(repo, target, '// ok\n');
  }
  for (const icon of ICON_OUTPUTS) {
    writeFile(repo, icon, 'ok');
  }
  writeFile(repo, 'crates/zevan-import/clippy.toml', '# ok\n');
  writeFile(
    repo,
    'ui/biome.json',
    JSON.stringify({ overrides: [{ includes: ['**/src/lib/missing.ts'] }] }),
  );
  writeFile(repo, 'lefthook.yml', 'run: node scripts/missing-hook.mjs\n');

  const drift = checkGateAntiDrift(repo);
  assert.ok(drift.some((v) => v.includes('missing.ts')));
  assert.ok(drift.some((v) => v.includes('scripts/missing-hook.mjs')));

  writeFile(
    repo,
    'crates/zevan-core/src/dto.rs',
    [
      'struct BadDto {',
      '    #[cfg_attr(test, ts(optional = nullable))]',
      '    pub ok: Option<String>,',
      '    #[cfg_attr(test, ts(optional = nullable))]',
      '    pub broken: bool,',
      '}',
    ].join('\n'),
  );
  const tsViolations = checkTsOptionalNullableGuards(repo);
  assert.equal(tsViolations.length, 1);
  assert.ok(tsViolations[0].includes('broken: bool'));
});

const GIT_TEST_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'gate-test',
  GIT_AUTHOR_EMAIL: 'gate-test@example.com',
  GIT_COMMITTER_NAME: 'gate-test',
  GIT_COMMITTER_EMAIL: 'gate-test@example.com',
};

function runGit(repo, ...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: GIT_TEST_ENV, stdio: 'pipe' });
}

test('checkBaselineNotInflated blocks inflated thresholds, bounds jsChunkKB evolution, allows tightening/deletions, and skips non-git repos', () => {
  // Non-git directory safely skips instead of throwing
  const nonGit = mkTempRepo();
  writeFile(nonGit, 'scripts/entropy-baseline.json', JSON.stringify({ newFileMax: 999 }));
  assert.deepEqual(checkBaselineNotInflated(nonGit), []);

  // Git repo with committed HEAD baseline
  const repo = mkTempRepo();
  runGit(repo, 'init', '-q');
  runGit(repo, 'config', 'commit.gpgsign', 'false');
  const baseJson = {
    newFileMax: 800,
    newTestFileMax: 600,
    allowAttr: 17,
    jsEntryKB: 364,
    jsChunkKB: 2387,
    rsProdLines: {
      'crates/zevan-core/src/store.rs': 1536,
      'crates/zevan-core/src/old.rs': 900,
    },
    tsProdLines: {
      'ui/src/lib/api.ts': 721,
    },
    testFileLines: {
      'scripts/preflight-scan.test.mjs': 618,
    },
  };
  writeFile(repo, 'scripts/entropy-baseline.json', JSON.stringify(baseJson, null, 2));
  runGit(repo, 'add', 'scripts/entropy-baseline.json');
  runGit(repo, 'commit', '-q', '--no-verify', '-m', 'init baseline');

  // Unchanged baseline passes
  assert.deepEqual(checkBaselineNotInflated(repo), []);

  // Tightening values, deleting removed-file keys, and bounded exact-measured jsChunkKB growth pass
  const tightened = {
    newFileMax: 780,
    newTestFileMax: 600,
    allowAttr: 16,
    jsEntryKB: 356,
    jsChunkKB: 2454,
    rsProdLines: {
      'crates/zevan-core/src/store.rs': 1500,
    },
    tsProdLines: {
      'ui/src/lib/api.ts': 700,
    },
    testFileLines: {
      'scripts/preflight-scan.test.mjs': 610,
    },
  };
  writeFile(repo, 'scripts/entropy-baseline.json', JSON.stringify(tightened, null, 2));
  assert.deepEqual(checkBaselineNotInflated(repo, tightened, { jsChunkKB: 2454 }), []);

  // Padding jsChunkKB above measured output fails
  const paddedChunkViolations = checkBaselineNotInflated(repo, tightened, { jsChunkKB: 2420 });
  assert.ok(paddedChunkViolations.some((v) => v.includes('padded jsChunkKB')));

  // Inflating scalar, jsEntryKB, runaway jsChunkKB, hotspot, or adding an over-cap file key fails
  const inflated = {
    ...baseJson,
    allowAttr: 18,
    jsEntryKB: 370,
    jsChunkKB: 2600,
    rsProdLines: {
      ...baseJson.rsProdLines,
      'crates/zevan-core/src/store.rs': 1600,
      'crates/zevan-core/src/new_big.rs': 850,
    },
  };
  writeFile(repo, 'scripts/entropy-baseline.json', JSON.stringify(inflated, null, 2));
  const violations = checkBaselineNotInflated(repo);
  assert.ok(violations.some((v) => v.includes('allowAttr')));
  assert.ok(violations.some((v) => v.includes('jsEntryKB')));
  assert.ok(violations.some((v) => v.includes('jsChunkKB') && v.includes('bounded feature ceiling')));
  assert.ok(violations.some((v) => v.includes('rsProdLines.crates/zevan-core/src/store.rs')));
  assert.ok(violations.some((v) => v.includes('rsProdLines.crates/zevan-core/src/new_big.rs')));
});

test('checkDependencyDirections forbids ts_rs and derive(TS) inside store.rs and store/**/*.rs', () => {
  const repo = mkTempRepo();
  writeFile(
    repo,
    'crates/zevan-core/src/store.rs',
    'use crate::error::ZevanResult;\n// mentions ts_rs in comment only\npub fn ok() -> ZevanResult<()> { Ok(()) }\n',
  );
  writeFile(
    repo,
    'crates/zevan-core/src/store/calls.rs',
    '#[cfg_attr(test, derive(ts_rs::TS))]\npub struct LeakedDto { pub id: i64 }\n',
  );
  writeFile(
    repo,
    'crates/zevan-core/src/store/extra.rs',
    '#[derive(Debug, TS)]\npub struct AnotherDto { pub id: i64 }\n',
  );

  const violations = checkDependencyDirections(repo);
  assert.ok(!violations.some((v) => v.includes('store.rs')));
  assert.ok(violations.some((v) => v.includes('store/calls.rs') && v.includes('ts_rs')));
  assert.ok(violations.some((v) => v.includes('store/extra.rs') && v.includes('ts_rs')));
});

test('checkShallowNewFiles warns on thin new production modules and skips tests, barrels, generated, locales, and >=25-line files', () => {
  const thinRs = [
    '// Wrapper file with comments and blanks',
    '',
    'pub fn a() -> i32 { 1 }',
    'pub fn b() -> i32 { 2 }',
    '/* multi-line',
    '   comment */',
    '#[cfg(test)]',
    'mod tests {',
    ...Array.from({ length: 30 }, (_, i) => `    fn t_${i}() {}`),
    '}',
  ].join('\n');
  assert.equal(countEffectiveCodeLines('crates/zevan-core/src/thin.rs', thinRs), 2);

  const thinTs = [
    '// Thin wrapper',
    '/* block',
    '   comment */',
    'export function helper(x: number): number {',
    '  return x + 1;',
    '}',
  ].join('\n');
  assert.equal(countEffectiveCodeLines('ui/src/lib/thin.ts', thinTs), 3);

  const solidTs = Array.from({ length: 25 }, (_, i) => `export const v${i} = ${i};`).join('\n');
  const findings = checkShallowNewFiles([
    { relPath: 'crates/zevan-core/src/thin.rs', content: thinRs },
    { relPath: 'ui/src/lib/thin.ts', content: thinTs },
    { relPath: 'ui/src/lib/solid.ts', content: solidTs },
    { relPath: 'crates/zevan-core/src/foo/mod.rs', content: 'pub mod bar;\n' },
    { relPath: 'ui/src/lib/index.ts', content: "export * from './solid';\n" },
    { relPath: 'ui/src/lib/generated/Demo.ts', content: 'export type Demo = string;\n' },
    { relPath: 'ui/src/locales/en/common.ts', content: 'export const x = {};\n' },
    { relPath: 'ui/src/lib/thin.test.ts', content: 'export const t = 1;\n' },
    { relPath: 'crates/zevan-core/tests/small.rs', content: 'fn t() {}\n' },
  ]);

  assert.deepEqual(
    findings.map((f) => `${f.level}:${f.ruleId}:${f.location}`),
    [
      'WARN:shallow-new-module:crates/zevan-core/src/thin.rs',
      'WARN:shallow-new-module:ui/src/lib/thin.ts',
    ],
  );
});

test('agent instructions and zevan-code-review skill metadata and referenced paths stay valid', () => {
  const skillDir = path.join(REPO_ROOT, '.agents', 'skills', 'zevan-code-review');
  const skillMd = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
  const openAiYaml = fs.readFileSync(path.join(skillDir, 'agents', 'openai.yaml'), 'utf8');
  const agentsMd = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');

  assert.match(skillMd, /^---\r?\nname:\s*zevan-code-review\r?\n/);
  assert.match(openAiYaml, /allow_implicit_invocation:\s*false/);

  const refMatches = Array.from(skillMd.matchAll(/`(references\/[a-z0-9-]+\.md)`/g), (m) => m[1]);
  assert.deepEqual([...new Set(refMatches)].sort(), [
    'references/entropy-criteria.md',
    'references/frontend-perf-and-ui.md',
    'references/perf-and-metrics.md',
    'references/zevan-audit-checklist.md',
  ]);
  for (const relRef of refMatches) {
    assert.ok(fs.existsSync(path.join(skillDir, relRef)), `Missing skill reference: ${relRef}`);
  }

  const repoPathRe =
    /`((?:\.github|\.agents|docs|scripts|crates|apps|ui)\/[A-Za-z0-9._/-]+|CHANGELOG\.md|AGENTS\.md|DESIGN\.md)`/g;
  const docsToCheck = [
    ['AGENTS.md', agentsMd],
    ['.agents/skills/zevan-code-review/SKILL.md', skillMd],
    ...refMatches.map((relRef) => [
      `.agents/skills/zevan-code-review/${relRef}`,
      fs.readFileSync(path.join(skillDir, relRef), 'utf8'),
    ]),
  ];
  for (const [source, text] of docsToCheck) {
    for (const m of text.matchAll(repoPathRe)) {
      const target = m[1].replace(/\/$/, '');
      if (target === 'ui/dist') continue;
      assert.ok(fs.existsSync(path.join(REPO_ROOT, target)), `${source} references missing path: ${m[1]}`);
    }
  }
});
