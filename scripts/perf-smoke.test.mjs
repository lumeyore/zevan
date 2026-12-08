import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  computeLatencyStats,
  measureBinaryFile,
  measureDistArtifacts,
  parseArgs,
  percentile,
  runCli,
} from './perf-smoke.mjs';

const SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'perf-smoke.mjs');

test('parseArgs handles defaults, help flag, and rejects invalid arguments', () => {
  const helpOpts = parseArgs(['--help']);
  assert.equal(helpOpts.help, true);

  const authOpts = parseArgs(['--gateway-url', 'http://127.0.0.1:18765', '--token', 'zv_adm_demo']);
  assert.equal(authOpts.endpoint, '/api/v1/overview');
  assert.equal(authOpts.iterations, 20);

  assert.throws(() => parseArgs(['--unknown-flag']), /Unknown argument/);
  assert.throws(() => parseArgs(['--iterations', '0']), /out of allowed range/);
  assert.throws(() => parseArgs(['--gateway-url', 'ftp://127.0.0.1:18765']), /only supports http\/https/);
  assert.throws(() => parseArgs(['--endpoint', 'health']), /must start with \//);
});

test('CLI prints help with exit code 0 and rejects invalid flag with non-zero exit', () => {
  const helpRes = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /entryJsKB/);

  const badRes = spawnSync(process.execPath, [SCRIPT_PATH, '--bogus'], { encoding: 'utf8' });
  assert.notEqual(badRes.status, 0);
  assert.match(badRes.stderr, /Unknown argument/);
});

test('percentile and computeLatencyStats return deterministic values', () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([10, 20, 30, 40, 50], 0.5), 30);
  assert.equal(percentile([10, 20, 30, 40, 50], 0.95), 48);

  const stats = computeLatencyStats([12.5, 4.2, 8.8, 20.1, 6.4], 42.345);
  assert.equal(stats.count, 5);
  assert.equal(stats.coldMs, 42.35);
  assert.equal(stats.minMs, 4.2);
  assert.equal(stats.maxMs, 20.1);
  assert.equal(stats.p50Ms, 8.8);
});

test('measureDistArtifacts and measureBinaryFile compute bundle and binary sizes accurately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zevan-perf-smoke-'));
  try {
    const distDir = path.join(tmpDir, 'dist');
    const assetsDir = path.join(distDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(
      path.join(distDir, 'index.html'),
      '<!doctype html><script src="/ui/theme-boot.js"></script><script type="module" src="/ui/assets/index-abc.js"></script>',
      'utf8',
    );
    fs.writeFileSync(path.join(distDir, 'theme-boot.js'), 'window.__boot = 1;'.repeat(10));
    fs.writeFileSync(path.join(assetsDir, 'index-abc.js'), 'console.log("entry");'.repeat(100));
    fs.writeFileSync(path.join(assetsDir, 'chunk-1.js'), 'export const x = 1;'.repeat(50));
    fs.writeFileSync(path.join(assetsDir, 'style.css'), 'body{margin:0;}'.repeat(40));

    const fakeExe = path.join(tmpDir, 'zevan-desktop.exe');
    fs.writeFileSync(fakeExe, Buffer.alloc(1024 * 1024));

    const dist = measureDistArtifacts(distDir);
    assert.equal(dist.present, true);
    assert.equal(dist.jsFileCount, 3);
    assert.equal(dist.cssFileCount, 1);
    assert.deepEqual(dist.entryFiles, ['assets/index-abc.js', 'theme-boot.js']);
    assert.ok(dist.entryJsBytes > 0 && dist.totalJsBytes > dist.entryJsBytes);
    assert.ok(dist.gzipBytes > 0 && dist.gzipBytes < dist.totalJsBytes);
    assert.ok(dist.cssBytes > 0);

    const exe = measureBinaryFile(fakeExe);
    assert.equal(exe.present, true);
    assert.equal(exe.bytes, 1024 * 1024);
    assert.equal(exe.mib, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runCli probes an ephemeral local HTTP server and omits secret token from JSON output', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zevan-perf-http-'));
  const secretToken = 'zv_adm_placeholder_not_leaked';
  let observedAuthHeader = null;
  const server = http.createServer((req, res) => {
    observedAuthHeader = req.headers.authorization ?? null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const outPath = path.join(tmpDir, 'report.json');

  try {
    const result = await runCli(
      [
        '--dist-dir',
        path.join(tmpDir, 'missing-dist'),
        '--gateway-url',
        `http://127.0.0.1:${addr.port}`,
        '--token',
        secretToken,
        '--warmup',
        '1',
        '--iterations',
        '5',
        '--json',
        '--out',
        outPath,
      ],
      tmpDir,
    );

    assert.equal(result.exitCode, 0);
    assert.equal(observedAuthHeader, `Bearer ${secretToken}`);
    assert.ok(!result.stdout.includes(secretToken));

    const saved = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(saved.latency.endpoint, '/api/v1/overview');
    assert.equal(saved.latency.authenticated, true);
    assert.equal(saved.latency.errorCount, 0);
    assert.equal(saved.latency.stats.count, 5);
    assert.ok(typeof saved.latency.stats.p95Ms === 'number');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
