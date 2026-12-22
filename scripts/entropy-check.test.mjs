import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import {
  checkDependencyDirections,
  collectMetrics,
  evaluateBaseline,
  sliceRustProd,
} from './entropy-check.mjs';

const tempDirs = [];

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function writeTempFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function makeFakeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zevan-entropy-'));
  tempDirs.push(root);
  writeTempFile(root, 'Cargo.lock', '[[package]]\nname = "a"\n[[package]]\nname = "b"\n');
  writeTempFile(
    root,
    'ui/package.json',
    JSON.stringify({ dependencies: { react: '19.0.0' }, devDependencies: { vite: '6.0.0' } }),
  );
  writeTempFile(root, 'ui/dist/assets/index.js', 'a'.repeat(2048));
  writeTempFile(root, 'crates/zevan-core/src/lib.rs', 'pub mod api;\npub mod store;\n');
  writeTempFile(
    root,
    'crates/zevan-core/src/api/mod.rs',
    'fn ok() { let _ = json!({}); }\n#[cfg(test)]\nmod tests {\n  fn t() { let _ = json!({}); }\n}\n',
  );
  writeTempFile(
    root,
    'crates/zevan-core/src/store.rs',
    'use crate::error::ZevanResult;\nfn f() -> ZevanResult<()> { Ok(()) }\n',
  );
  writeTempFile(root, 'crates/zevan-import/Cargo.toml', '[package]\nname = "zevan-import"\n');
  writeTempFile(root, 'crates/zevan-import/src/lib.rs', 'pub mod redact;\n');
  writeTempFile(root, 'ui/src/App.tsx', "import { Check } from 'lucide-react';\nexport const x = Check;\n");
  return root;
}

test('sliceRustProd truncates #[cfg(test)] mod tests without truncating inline #[cfg(test)] fields', () => {
  const src = [
    'struct S {',
    '  #[cfg(test)]',
    '  debug: bool,',
    '}',
    'fn prod() {}',
    '#[cfg(test)]',
    'mod tests {',
    '  fn test_only() {}',
    '}',
  ].join('\n');
  const prod = sliceRustProd(src);
  assert.ok(prod.includes('fn prod()'));
  assert.ok(!prod.includes('test_only'));
});

test('collectMetrics and evaluateBaseline block metric regressions and report ratchet opportunities', () => {
  const repo = makeFakeRepo();
  const baseline = {
    newFileMax: 800,
    jsonMacroProd: 1,
    pubMod: 3,
    allowAttr: 0,
    lucideImports: 1,
    cargoLockPkgs: 2,
    uiDeps: 2,
    jsChunkKB: 2,
    rsProdLines: {},
    tsProdLines: {},
  };

  const okMetrics = collectMetrics(repo, { baseline });
  assert.equal(okMetrics.jsonMacroProd, 1);
  assert.equal(okMetrics.pubMod, 3);
  assert.equal(okMetrics.lucideImports, 1);
  assert.equal(okMetrics.jsChunkKB, 2);
  assert.deepEqual(evaluateBaseline(okMetrics, baseline, { requireDist: true }).failures, []);

  // Adding an extra json!( call must trigger a failure
  writeTempFile(
    repo,
    'crates/zevan-core/src/api/mod.rs',
    'fn ok() { let _ = json!({}); let _ = json!({"a": 1}); }\n',
  );
  const badMetrics = collectMetrics(repo, { baseline });
  const res = evaluateBaseline(badMetrics, baseline, { requireDist: true });
  assert.ok(res.failures.some((msg) => msg.includes('jsonMacroProd')));
});

test('checkDependencyDirections blocks forbidden references from store.rs, state/ submodules, and zevan-import', () => {
  const repo = makeFakeRepo();
  assert.deepEqual(checkDependencyDirections(repo), []);

  writeTempFile(
    repo,
    'crates/zevan-core/src/store.rs',
    'use crate::state::GatewayState;\nuse crate::redact::redact_error_text;\nuse crate::tool_overrides::estimate_tool_schema_tokens;\nuse crate::error::ZevanResult;\n',
  );
  writeTempFile(
    repo,
    'crates/zevan-core/src/state/config_coord.rs',
    'use super::session_registry::SessionRegistry;\n',
  );
  writeTempFile(repo, 'crates/zevan-core/src/state/session_registry.rs', 'pub struct SessionRegistry;\n');
  writeTempFile(
    repo,
    'crates/zevan-import/Cargo.toml',
    '[dependencies]\nzevan-core = { path = "../zevan-core" }\n',
  );

  const violations = checkDependencyDirections(repo);
  assert.ok(violations.some((v) => v.includes('store.rs') && v.includes('crate::state')));
  assert.ok(violations.some((v) => v.includes('store.rs') && v.includes('crate::redact')));
  assert.ok(violations.some((v) => v.includes('store.rs') && v.includes('crate::tool_overrides')));
  assert.ok(violations.some((v) => v.includes('config_coord.rs') && v.includes('session_registry')));
  assert.ok(violations.some((v) => v.includes('zevan-import/Cargo.toml')));
});

test('checkDependencyDirections keeps zevan-cli as a thin HTTP client', () => {
  const repo = makeFakeRepo();
  writeTempFile(
    repo,
    'crates/zevan-cli/Cargo.toml',
    '[package]\nname = "zevan-cli"\n[dependencies]\nreqwest = "0.13"\n',
  );
  writeTempFile(repo, 'crates/zevan-cli/src/main.rs', 'fn main() {}\n');
  assert.deepEqual(checkDependencyDirections(repo), []);

  writeTempFile(
    repo,
    'crates/zevan-cli/Cargo.toml',
    [
      '[dependencies]',
      'zevan-core = { path = "../zevan-core" }',
      'zevan-import = { path = "../zevan-import" }',
      'rmcp = "3"',
      'rusqlite = "0.43"',
      'tauri = "2"',
    ].join('\n'),
  );
  writeTempFile(
    repo,
    'crates/zevan-cli/src/main.rs',
    'use zevan_core::start_gateway;\nuse tauri::App;\n',
  );

  const violations = checkDependencyDirections(repo);
  for (const dep of ['zevan-core', 'zevan-import', 'rmcp', 'rusqlite', 'tauri']) {
    assert.ok(
      violations.some((v) => v.includes('zevan-cli/Cargo.toml') && v.includes(dep)),
      `expected forbidden dep ${dep}`,
    );
  }
  assert.ok(violations.some((v) => v.includes('zevan-cli/src/main.rs') && v.includes('zevan_core')));
  assert.ok(violations.some((v) => v.includes('zevan-cli/src/main.rs') && v.includes('tauri')));
});

test('checkDependencyDirections allows intra-subsystem refs under state/ and blocks cross-subsystem refs', () => {
  const repo = makeFakeRepo();
  writeTempFile(repo, 'crates/zevan-core/src/state/mod.rs', 'mod config_coord;\nmod session_registry;\nmod probe_scheduler;\n');
  writeTempFile(repo, 'crates/zevan-core/src/state/config_coord.rs', 'pub struct ConfigCoord;\n');
  writeTempFile(
    repo,
    'crates/zevan-core/src/state/session_registry/mod.rs',
    'mod sessions;\nmod streams;\npub struct SessionRegistry;\n',
  );
  writeTempFile(
    repo,
    'crates/zevan-core/src/state/session_registry/sessions.rs',
    'use super::streams::StreamRecord;\npub fn ok(_: StreamRecord) {}\n',
  );
  writeTempFile(
    repo,
    'crates/zevan-core/src/state/session_registry/streams.rs',
    'pub struct StreamRecord;\n',
  );
  writeTempFile(
    repo,
    'crates/zevan-core/src/state/probe_scheduler/mod.rs',
    'mod runner;\npub struct ProbeScheduler;\n',
  );
  writeTempFile(
    repo,
    'crates/zevan-core/src/state/probe_scheduler/runner.rs',
    'use super::ProbeScheduler;\npub fn run(_: &ProbeScheduler) {}\n',
  );

  // Intra-subsystem references are allowed
  assert.deepEqual(checkDependencyDirections(repo), []);

  // Cross-subsystem references via super::super, crate::state, or braced imports must be blocked
  writeTempFile(
    repo,
    'crates/zevan-core/src/state/session_registry/sessions.rs',
    'use super::super::config_coord::ConfigCoord;\nuse crate::state::{probe_scheduler};\n',
  );
  writeTempFile(
    repo,
    'crates/zevan-core/src/state/config_coord.rs',
    'use super::{session_registry};\n',
  );

  const violations = checkDependencyDirections(repo);
  assert.ok(
    violations.some(
      (v) => v.includes('state/session_registry/sessions.rs') && v.includes('config_coord'),
    ),
  );
  assert.ok(
    violations.some(
      (v) => v.includes('state/session_registry/sessions.rs') && v.includes('probe_scheduler'),
    ),
  );
  assert.ok(
    violations.some((v) => v.includes('state/config_coord.rs') && v.includes('session_registry')),
  );
});

test('checkDependencyDirections recursively scans store/ subdirectories and blocks out-of-bounds refs', () => {
  const repo = makeFakeRepo();
  writeTempFile(
    repo,
    'crates/zevan-core/src/store/calls.rs',
    'use crate::error::ZevanResult;\nuse crate::store::CallRecord;\npub fn ok() -> ZevanResult<CallRecord> { todo!() }\n',
  );
  assert.deepEqual(checkDependencyDirections(repo), []);

  writeTempFile(
    repo,
    'crates/zevan-core/src/store/calls.rs',
    'use crate::state::GatewayState;\nuse crate::error::ZevanResult;\npub fn bad(_: GatewayState) -> ZevanResult<()> { Ok(()) }\n',
  );
  const violations = checkDependencyDirections(repo);
  assert.ok(violations.some((v) => v.includes('store/calls.rs') && v.includes('crate::state')));
});

test('evaluateBaseline blocks stale baseline entries and distinguishes jsEntryKB from total jsChunkKB', () => {
  const repo = makeFakeRepo();
  writeTempFile(
    repo,
    'ui/dist/index.html',
    '<!doctype html><script type="module" src="/assets/index-abc.js"></script>',
  );
  writeTempFile(repo, 'ui/dist/assets/index-abc.js', 'a'.repeat(1024));
  writeTempFile(repo, 'ui/dist/assets/lazy-chunk.js', 'b'.repeat(4096));
  fs.rmSync(path.join(repo, 'ui/dist/assets/index.js'));

  const baseline = {
    newFileMax: 800,
    jsonMacroProd: 1,
    pubMod: 3,
    allowAttr: 0,
    lucideImports: 1,
    cargoLockPkgs: 2,
    uiDeps: 2,
    jsEntryKB: 1,
    jsChunkKB: 5,
    rsProdLines: {
      'crates/zevan-core/src/state/deleted_mod.rs': 120,
    },
    tsProdLines: {
      'ui/src/pages/deleted-page.tsx': 300,
    },
  };

  const metrics = collectMetrics(repo, { baseline });
  assert.equal(metrics.jsEntryKB, 1);
  assert.equal(metrics.jsChunkKB, 5);

  const res = evaluateBaseline(metrics, baseline, { requireDist: true });
  assert.ok(res.failures.some((msg) => msg.includes('deleted_mod.rs')));
  assert.ok(res.failures.some((msg) => msg.includes('deleted-page.tsx')));
});

test('testFileLines and newTestFileMax block oversized new tests, hotspot regressions, and deleted test baselines', () => {
  const repo = makeFakeRepo();
  const makeLines = (n) => Array.from({ length: n }, (_, i) => `// line ${i}`).join('\n');
  writeTempFile(repo, 'crates/zevan-core/tests/integration/big.rs', makeLines(15));
  writeTempFile(repo, 'ui/src/pages/new-big.test.tsx', makeLines(12));
  writeTempFile(repo, 'scripts/sample.test.mjs', makeLines(8));

  const baseline = {
    newFileMax: 800,
    newTestFileMax: 10,
    jsonMacroProd: 1,
    pubMod: 3,
    allowAttr: 0,
    lucideImports: 1,
    cargoLockPkgs: 2,
    uiDeps: 2,
    jsChunkKB: 2,
    rsProdLines: {},
    tsProdLines: {},
    testFileLines: {
      'crates/zevan-core/tests/integration/big.rs': 14,
      'scripts/removed.test.mjs': 20,
    },
  };

  const metrics = collectMetrics(repo, { baseline });
  assert.equal(metrics.allTestFileLines['crates/zevan-core/tests/integration/big.rs'], 15);
  assert.equal(metrics.allTestFileLines['ui/src/pages/new-big.test.tsx'], 12);
  assert.equal(metrics.allTestFileLines['scripts/sample.test.mjs'], 8);

  const res = evaluateBaseline(metrics, baseline, { requireDist: true });
  assert.ok(res.failures.some((msg) => msg.includes('big.rs') && msg.includes('baseline 14')));
  assert.ok(res.failures.some((msg) => msg.includes('new-big.test.tsx') && msg.includes('newTestFileMax (10)')));
  assert.ok(res.failures.some((msg) => msg.includes('removed.test.mjs')));

  // Shrinking hotspots passes validation and emits a ratchet hint
  writeTempFile(repo, 'crates/zevan-core/tests/integration/big.rs', makeLines(12));
  writeTempFile(repo, 'ui/src/pages/new-big.test.tsx', makeLines(9));
  delete baseline.testFileLines['scripts/removed.test.mjs'];
  const okRes = evaluateBaseline(collectMetrics(repo, { baseline }), baseline, { requireDist: true });
  assert.deepEqual(okRes.failures, []);
  assert.ok(okRes.ratchets.some((msg) => msg.includes('testFileLines["crates/zevan-core/tests/integration/big.rs"]')));
});

test('jsEntryKB strips /ui/ prefix to locate entry and fails under --require-dist when entry is missing', () => {
  const repo = makeFakeRepo();
  fs.rmSync(path.join(repo, 'ui/dist/assets/index.js'));
  writeTempFile(
    repo,
    'ui/dist/index.html',
    '<!doctype html><script src="/ui/theme-boot.js"></script><script type="module" crossorigin src="/ui/assets/index-ZZZ.js"></script>',
  );
  // Alphabetically earlier lazy index-*.js chunk is smaller and must not be mistaken for the entry script
  writeTempFile(repo, 'ui/dist/assets/index-AAA.js', 'a'.repeat(1024));
  writeTempFile(repo, 'ui/dist/assets/index-ZZZ.js', 'b'.repeat(4096));

  const baseline = {
    newFileMax: 800,
    jsonMacroProd: 1,
    pubMod: 3,
    allowAttr: 0,
    lucideImports: 1,
    cargoLockPkgs: 2,
    uiDeps: 2,
    jsEntryKB: 4,
    jsChunkKB: 5,
    rsProdLines: {},
    tsProdLines: {},
  };

  const metrics = collectMetrics(repo, { baseline });
  assert.equal(metrics.jsEntryKB, 4);
  assert.equal(metrics.jsChunkKB, 5);
  assert.deepEqual(evaluateBaseline(metrics, baseline, { requireDist: true }).failures, []);

  // Fail immediately instead of falling back to index-AAA.js when index.html points to a missing entry
  writeTempFile(
    repo,
    'ui/dist/index.html',
    '<!doctype html><script type="module" src="/ui/assets/index-MISSING.js"></script>',
  );
  const brokenMetrics = collectMetrics(repo, { baseline });
  assert.equal(brokenMetrics.jsEntryKB, null);
  const brokenRes = evaluateBaseline(brokenMetrics, baseline, { requireDist: true });
  assert.ok(brokenRes.failures.some((msg) => msg.includes('Unable to locate frontend entry script from ui/dist/index.html')));
});

test('Rust production metrics ignore src in checkout ancestors', () => {
  const root = makeFakeRepo();
  const nested = path.join(root, 'src', 'checkout');
  fs.mkdirSync(nested, { recursive: true });
  for (const child of ['Cargo.lock', 'ui']) fs.cpSync(path.join(root, child), path.join(nested, child), { recursive: true });
  writeTempFile(nested, 'crates/a/tests/fixture.rs', '#[allow(dead_code)]\nfn fixture() {}');
  writeTempFile(nested, 'crates/a/src/live.rs', '#[allow(dead_code)]\nfn live() {}');
  assert.equal(collectMetrics(nested).allowAttr, 1);
});
