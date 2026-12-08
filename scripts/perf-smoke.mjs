#!/usr/bin/env node
// Minimal local performance smoke collector for Zevan (zero external dependencies, manual run)

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

export const HELP_TEXT = `Usage: node scripts/perf-smoke.mjs [options]

Measure frontend build artifacts (entryJsKB / totalJsKB / gzipKB / cssKB), desktop executable and
NSIS installer sizes, plus optional cold/hot HTTP latency (P50 / P95 / P99) against a local gateway.

Options:
  -h, --help                Show this help text and exit
  --dist-dir <dir>          Frontend dist directory (default: ui/dist)
  --exe <path>              Desktop executable path (default: probe target/release/zevan-desktop.exe)
  --nsis <path>             NSIS installer path (default: probe target/release/bundle/nsis/*-setup.exe)
  --gateway-url <url>       Gateway HTTP base URL (e.g. http://127.0.0.1:18765)
  --token <token>           Optional admin token (omitted from output report)
  --endpoint <path>         Endpoint path (defaults to /api/v1/overview with token, else /health)
  --iterations <n>          Hot sample count, range 1..500 (default: 20)
  --warmup <n>              Warmup request count, range 0..100 (default: 3)
  --timeout-ms <n>          Per-request timeout in ms, range 100..60000 (default: 5000)
  --json                    Print output as JSON
  --out <file>              Write the JSON report to the specified path
`;

function round2(value) {
  return Math.round(value * 100) / 100;
}

function parseIntInRange(raw, flagName, min, max) {
  if (!/^-?\d+$/.test(String(raw ?? ''))) {
    throw new Error(`${flagName} requires an integer value, got: ${raw}`);
  }
  const num = Number.parseInt(raw, 10);
  if (num < min || num > max) {
    throw new Error(`${flagName} out of allowed range [${min}, ${max}], got: ${num}`);
  }
  return num;
}

/** Parse and validate CLI arguments */
export function parseArgs(argv, cwd = REPO_ROOT) {
  const opts = {
    help: false,
    distDir: path.join(cwd, 'ui', 'dist'),
    exePath: null,
    nsisPath: null,
    gatewayUrl: null,
    token: null,
    endpoint: null,
    iterations: 20,
    warmup: 3,
    timeoutMs: 5000,
    json: false,
    outPath: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const readNext = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for argument ${arg}`);
      }
      i += 1;
      return argv[i];
    };

    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--dist-dir') {
      opts.distDir = path.resolve(cwd, readNext());
    } else if (arg === '--exe') {
      opts.exePath = path.resolve(cwd, readNext());
    } else if (arg === '--nsis') {
      opts.nsisPath = path.resolve(cwd, readNext());
    } else if (arg === '--gateway-url') {
      const rawUrl = readNext();
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        throw new Error(`--gateway-url is not a valid URL: ${rawUrl}`);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`--gateway-url only supports http/https: ${rawUrl}`);
      }
      opts.gatewayUrl = parsed.origin;
    } else if (arg === '--token') {
      opts.token = readNext();
    } else if (arg === '--endpoint') {
      const ep = readNext();
      if (!ep.startsWith('/')) {
        throw new Error(`--endpoint must start with /, got: ${ep}`);
      }
      opts.endpoint = ep;
    } else if (arg === '--iterations') {
      opts.iterations = parseIntInRange(readNext(), '--iterations', 1, 500);
    } else if (arg === '--warmup') {
      opts.warmup = parseIntInRange(readNext(), '--warmup', 0, 100);
    } else if (arg === '--timeout-ms') {
      opts.timeoutMs = parseIntInRange(readNext(), '--timeout-ms', 100, 60000);
    } else if (arg === '--out') {
      opts.outPath = path.resolve(cwd, readNext());
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.endpoint) {
    opts.endpoint = opts.token ? '/api/v1/overview' : '/health';
  }
  return opts;
}

/** Compute percentile on a sorted numeric array using linear interpolation */
export function percentile(sortedValues, ratio) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) {
    return null;
  }
  const clamped = Math.min(1, Math.max(0, ratio));
  const idx = (sortedValues.length - 1) * clamped;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return round2(sortedValues[lo]);
  const weight = idx - lo;
  return round2(sortedValues[lo] * (1 - weight) + sortedValues[hi] * weight);
}

/** Aggregate cold and hot latency statistics */
export function computeLatencyStats(samplesMs, coldMs = null) {
  if (!Array.isArray(samplesMs) || samplesMs.length === 0) {
    return {
      count: 0,
      coldMs: coldMs === null ? null : round2(coldMs),
      minMs: null,
      meanMs: null,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
    };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const total = sorted.reduce((sum, v) => sum + v, 0);
  return {
    count: sorted.length,
    coldMs: coldMs === null ? null : round2(coldMs),
    minMs: round2(sorted[0]),
    meanMs: round2(total / sorted.length),
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: round2(sorted[sorted.length - 1]),
  };
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function resolveDistRelativeScript(distDir, rawSrc) {
  const cleaned = rawSrc.split(/[?#]/)[0].trim();
  if (!cleaned || /^[a-z][a-z0-9+.-]*:/i.test(cleaned) || cleaned.startsWith('//')) {
    return null;
  }
  const rel = cleaned.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!rel) return null;
  const distRoot = path.resolve(distDir);
  const candidates = [rel];
  if (rel.startsWith('ui/')) {
    candidates.push(rel.slice(3));
  }
  for (const candidate of candidates) {
    const abs = path.resolve(distRoot, candidate);
    if (!abs.startsWith(`${distRoot}${path.sep}`)) continue;
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return path.relative(distRoot, abs).replace(/\\/g, '/');
    }
  }
  return null;
}

function detectEntryJsRelativePaths(distDir) {
  const indexHtmlPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) return [];
  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  const results = [];
  const scriptRe = /<script\b[^>]*\bsrc=["']([^"']+\.js(?:\?[^"']*)?)["'][^>]*>/gi;
  let match = scriptRe.exec(html);
  while (match !== null) {
    const resolved = resolveDistRelativeScript(distDir, match[1]);
    if (resolved) {
      results.push(resolved);
    }
    match = scriptRe.exec(html);
  }
  return results;
}

/** Measure JS, CSS, and gzipped sizes of frontend build artifacts */
export function measureDistArtifacts(distDir) {
  if (!fs.existsSync(distDir)) {
    return {
      present: false,
      distDir,
      entryJsBytes: 0,
      entryJsKB: 0,
      totalJsBytes: 0,
      totalJsKB: 0,
      gzipBytes: 0,
      gzipKB: 0,
      cssBytes: 0,
      cssKB: 0,
      jsFileCount: 0,
      cssFileCount: 0,
      entryFiles: [],
    };
  }

  const allFiles = walkFiles(distDir);
  const entryCandidates = new Set(detectEntryJsRelativePaths(distDir));
  let entryJsBytes = 0;
  let totalJsBytes = 0;
  let gzipBytes = 0;
  let cssBytes = 0;
  let jsFileCount = 0;
  let cssFileCount = 0;
  const entryFiles = [];
  const fallbackJs = [];

  for (const fullPath of allFiles) {
    const rel = path.relative(distDir, fullPath).replace(/\\/g, '/');
    const ext = path.extname(fullPath).toLowerCase();
    if (ext === '.js') {
      const buf = fs.readFileSync(fullPath);
      const gz = zlib.gzipSync(buf, { level: 9 });
      totalJsBytes += buf.length;
      gzipBytes += gz.length;
      jsFileCount += 1;
      if (entryCandidates.has(rel)) {
        entryJsBytes += buf.length;
        entryFiles.push(rel);
      } else {
        fallbackJs.push({ rel, size: buf.length });
      }
    } else if (ext === '.css') {
      const buf = fs.readFileSync(fullPath);
      cssBytes += buf.length;
      cssFileCount += 1;
    }
  }

  if (entryFiles.length === 0 && fallbackJs.length > 0) {
    fallbackJs.sort((a, b) => b.size - a.size);
    const chosen = fallbackJs.find((item) => /(^|\/)index[-.]/i.test(item.rel)) ?? fallbackJs[0];
    entryJsBytes = chosen.size;
    entryFiles.push(chosen.rel);
  }

  return {
    present: true,
    distDir,
    entryJsBytes,
    entryJsKB: round2(entryJsBytes / 1024),
    totalJsBytes,
    totalJsKB: round2(totalJsBytes / 1024),
    gzipBytes,
    gzipKB: round2(gzipBytes / 1024),
    cssBytes,
    cssKB: round2(cssBytes / 1024),
    jsFileCount,
    cssFileCount,
    entryFiles: entryFiles.sort(),
  };
}

/** Measure the size of a single binary or installer artifact */
export function measureBinaryFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return {
      present: false,
      path: filePath ?? null,
      bytes: 0,
      mib: 0,
    };
  }
  const stat = fs.statSync(filePath);
  return {
    present: true,
    path: filePath,
    bytes: stat.size,
    mib: round2(stat.size / (1024 * 1024)),
  };
}

function findDefaultExePath(repoRoot) {
  const candidates = [
    path.join(repoRoot, 'target', 'x86_64-pc-windows-msvc', 'dist', 'zevan-desktop.exe'),
    path.join(repoRoot, 'target', 'dist', 'zevan-desktop.exe'),
    path.join(repoRoot, 'target', 'release', 'zevan-desktop.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[candidates.length - 1];
}

function findLatestNsisInstaller(repoRoot) {
  const nsisDirs = [
    path.join(repoRoot, 'target', 'x86_64-pc-windows-msvc', 'dist', 'bundle', 'nsis'),
    path.join(repoRoot, 'target', 'dist', 'bundle', 'nsis'),
    path.join(repoRoot, 'target', 'release', 'bundle', 'nsis'),
  ];
  const candidates = [];
  for (const nsisDir of nsisDirs) {
    if (!fs.existsSync(nsisDir)) continue;
    for (const name of fs.readdirSync(nsisDir)) {
      if (!name.toLowerCase().endsWith('-setup.exe')) continue;
      const full = path.join(nsisDir, name);
      candidates.push({ full, mtimeMs: fs.statSync(full).mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.full ?? null;
}

function singleHttpRequest(targetUrl, token, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const client = parsed.protocol === 'https:' ? https : http;
    const headers = { Accept: 'application/json' };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const start = performance.now();
    const req = client.request(
      parsed,
      {
        method: 'GET',
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const durationMs = performance.now() - start;
          const bytes = chunks.reduce((sum, buf) => sum + buf.length, 0);
          resolve({
            statusCode: res.statusCode ?? 0,
            durationMs,
            bytes,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out (>${timeoutMs}ms)`));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Run cold request, warmup, and hot percentile sampling against a gateway endpoint */
export async function measureEndpointLatency({
  gatewayUrl,
  endpoint,
  token = null,
  iterations = 20,
  warmup = 3,
  timeoutMs = 5000,
}) {
  const targetUrl = new URL(endpoint, gatewayUrl).toString();
  const coldResp = await singleHttpRequest(targetUrl, token, timeoutMs);
  let errorCount = coldResp.statusCode >= 200 && coldResp.statusCode < 300 ? 0 : 1;

  for (let i = 0; i < warmup; i += 1) {
    const res = await singleHttpRequest(targetUrl, token, timeoutMs);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      errorCount += 1;
    }
  }

  const hotSamples = [];
  let lastStatusCode = coldResp.statusCode;
  for (let i = 0; i < iterations; i += 1) {
    const res = await singleHttpRequest(targetUrl, token, timeoutMs);
    lastStatusCode = res.statusCode;
    if (res.statusCode >= 200 && res.statusCode < 300) {
      hotSamples.push(res.durationMs);
    } else {
      errorCount += 1;
    }
  }

  return {
    gatewayUrl,
    endpoint,
    authenticated: Boolean(token),
    warmup,
    iterations,
    lastStatusCode,
    errorCount,
    stats: computeLatencyStats(hotSamples, coldResp.durationMs),
  };
}

/** Format human-readable summary report */
export function formatTextReport(report) {
  const lines = [
    `Zevan Performance Smoke Summary (${report.timestamp})`,
    `Frontend artifacts (${report.artifacts.dist.present ? 'present' : 'missing'}):`,
    `  entryJsKB : ${report.artifacts.dist.entryJsKB} KB`,
    `  totalJsKB : ${report.artifacts.dist.totalJsKB} KB (${report.artifacts.dist.jsFileCount} files)`,
    `  gzipKB    : ${report.artifacts.dist.gzipKB} KB`,
    `  cssKB     : ${report.artifacts.dist.cssKB} KB (${report.artifacts.dist.cssFileCount} files)`,
    `Desktop binaries:`,
    `  exe       : ${report.artifacts.exe.present ? `${report.artifacts.exe.mib} MiB (${report.artifacts.exe.bytes} bytes)` : 'not built'}`,
    `  nsis      : ${report.artifacts.nsis.present ? `${report.artifacts.nsis.mib} MiB (${report.artifacts.nsis.bytes} bytes)` : 'not built'}`,
  ];
  if (report.latency) {
    const s = report.latency.stats;
    lines.push(
      `Endpoint latency (${report.latency.gatewayUrl}${report.latency.endpoint}):`,
      `  cold      : ${s.coldMs ?? 'n/a'} ms`,
      `  hot P50   : ${s.p50Ms ?? 'n/a'} ms`,
      `  hot P95   : ${s.p95Ms ?? 'n/a'} ms`,
      `  hot P99   : ${s.p99Ms ?? 'n/a'} ms`,
      `  errors    : ${report.latency.errorCount}`,
    );
  }
  return lines.join('\n');
}

/** Execute the full CLI collection workflow */
export async function runCli(argv, cwd = REPO_ROOT) {
  const opts = parseArgs(argv, cwd);
  if (opts.help) {
    return { exitCode: 0, stdout: HELP_TEXT, report: null };
  }

  const exePath = opts.exePath ?? findDefaultExePath(cwd);
  const nsisPath = opts.nsisPath ?? findLatestNsisInstaller(cwd);

  const report = {
    timestamp: new Date().toISOString(),
    artifacts: {
      dist: measureDistArtifacts(opts.distDir),
      exe: measureBinaryFile(exePath),
      nsis: measureBinaryFile(nsisPath),
    },
    latency: null,
  };

  if (opts.gatewayUrl) {
    report.latency = await measureEndpointLatency({
      gatewayUrl: opts.gatewayUrl,
      endpoint: opts.endpoint,
      token: opts.token,
      iterations: opts.iterations,
      warmup: opts.warmup,
      timeoutMs: opts.timeoutMs,
    });
  }

  if (opts.outPath) {
    fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
    fs.writeFileSync(opts.outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  const stdout = opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatTextReport(report)}\n`;
  return { exitCode: 0, stdout, report };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runCli(process.argv.slice(2))
    .then(({ exitCode, stdout }) => {
      process.stdout.write(stdout);
      process.exit(exitCode);
    })
    .catch((err) => {
      process.stderr.write(`[perf-smoke] ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
