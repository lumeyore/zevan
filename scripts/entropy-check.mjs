#!/usr/bin/env node
/**
 * Zevan 熵基线与依赖方向门禁脚本，零第三方依赖
 *
 * 用法
 * - `node scripts/entropy-check.mjs`
 * - `node scripts/entropy-check.mjs --require-dist`（要求存在 ui/dist JS 构建产物）
 * - `node scripts/entropy-check.mjs --json`（输出当前实测指标 JSON）
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitRustText } from './preflight-scan.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_BASELINE_REL = 'scripts/entropy-baseline.json';

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(abs, predicate, out);
    } else if (predicate(abs)) {
      out.push(abs);
    }
  }
  return out;
}

function toRelPosix(repoRoot, absPath) {
  return path.relative(repoRoot, absPath).split(path.sep).join('/');
}

/**
 * 截取 Rust 文件 `#[cfg(test)] mod tests` 之前的生产代码文本
 */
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

function countLines(text) {
  if (text.length === 0) return 0;
  const normalized = text.replace(/\r?\n$/, '');
  if (normalized.length === 0) return 0;
  return normalized.split(/\r?\n/).length;
}

function readViteBasePrefix(repoRoot) {
  const configPath = path.join(repoRoot, 'ui', 'vite.config.ts');
  if (fs.existsSync(configPath)) {
    const src = fs.readFileSync(configPath, 'utf8');
    const m = src.match(/\bbase\s*:\s*['"]([^'"]+)['"]/);
    if (m?.[1]) {
      const normalized = m[1].replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      return normalized ? `${normalized}/` : '';
    }
  }
  return 'ui/';
}

function resolveDistScriptPath(distDir, rawSrc, repoRoot) {
  const cleaned = rawSrc.split(/[?#]/)[0].trim();
  if (!cleaned || /^[a-z][a-z0-9+.-]*:/i.test(cleaned) || cleaned.startsWith('//')) {
    return null;
  }
  const rel = cleaned.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!rel) return null;
  const distRoot = path.resolve(distDir);
  const candidates = [rel];
  const basePrefix = readViteBasePrefix(repoRoot);
  if (basePrefix && rel.startsWith(basePrefix)) {
    candidates.push(rel.slice(basePrefix.length));
  }
  for (const candidate of candidates) {
    const abs = path.resolve(distRoot, candidate);
    if (!abs.startsWith(`${distRoot}${path.sep}`)) continue;
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return abs;
    }
  }
  return null;
}

/**
 * 统计仓库当前的全部熵指标
 */
export function collectMetrics(repoRoot, options = {}) {
  const baseline = options.baseline ?? null;
  const newFileMax = baseline?.newFileMax ?? 800;
  const newTestFileMax = baseline?.newTestFileMax ?? 600;

  const rsFiles = [
    ...walkFiles(path.join(repoRoot, 'crates'), (p) => p.endsWith('.rs') && p.includes(`${path.sep}src${path.sep}`)),
    ...walkFiles(path.join(repoRoot, 'apps'), (p) => p.endsWith('.rs') && p.includes(`${path.sep}src${path.sep}`)),
  ];

  const allRsProdLines = {};
  let jsonMacroProd = 0;
  let pubMod = 0;
  let allowAttr = 0;

  for (const abs of rsFiles) {
    const rel = toRelPosix(repoRoot, abs);
    const raw = fs.readFileSync(abs, 'utf8');
    const prod = sliceRustProd(raw);
    const lineCount = countLines(prod);
    allRsProdLines[rel] = lineCount;

    const { code } = splitRustText(prod);

    const allowMatches = code.match(/#\[allow\s*\(/g);
    if (allowMatches) allowAttr += allowMatches.length;

    if (/^crates\/[^/]+\/src\/api\//.test(rel)) {
      const jsonMatches = code.match(/\bjson!\s*\(/g);
      if (jsonMatches) jsonMacroProd += jsonMatches.length;
    }

    if (/^crates\/[^/]+\/src\/lib\.rs$/.test(rel)) {
      const pubModMatches = code.match(/^\s*pub\s+mod\s+\w+/gm);
      if (pubModMatches) pubMod += pubModMatches.length;
    }
  }

  const tsFiles = walkFiles(
    path.join(repoRoot, 'ui', 'src'),
    (p) =>
      /\.(?:ts|tsx)$/.test(p) &&
      !/\.test\.(?:ts|tsx)$/.test(p) &&
      !p.includes(`${path.sep}generated${path.sep}`) &&
      !p.includes(`${path.sep}test-utils${path.sep}`),
  );
  const allTsProdLines = {};
  let lucideImports = 0;

  for (const abs of tsFiles) {
    const rel = toRelPosix(repoRoot, abs);
    const raw = fs.readFileSync(abs, 'utf8');
    allTsProdLines[rel] = countLines(raw);
    if (/from\s+['"]lucide-react['"]|import\s*\(\s*['"]lucide-react['"]\s*\)/.test(raw)) {
      lucideImports += 1;
    }
  }

  const testFiles = [
    ...walkFiles(
      path.join(repoRoot, 'crates'),
      (p) => p.endsWith('.rs') && p.includes(`${path.sep}tests${path.sep}`),
    ),
    ...walkFiles(
      path.join(repoRoot, 'apps'),
      (p) => p.endsWith('.rs') && p.includes(`${path.sep}tests${path.sep}`),
    ),
    ...walkFiles(
      path.join(repoRoot, 'ui', 'src'),
      (p) =>
        (/\.(?:ts|tsx)$/.test(p) && p.includes(`${path.sep}test-utils${path.sep}`)) ||
        (/\.test\.(?:ts|tsx)$/.test(p) && !p.includes(`${path.sep}generated${path.sep}`)),
    ),
    ...walkFiles(path.join(repoRoot, 'scripts'), (p) => /\.test\.mjs$/.test(p)),
  ];
  const allTestFileLines = {};
  for (const abs of testFiles) {
    const rel = toRelPosix(repoRoot, abs);
    allTestFileLines[rel] = countLines(fs.readFileSync(abs, 'utf8'));
  }

  const lockPath = path.join(repoRoot, 'Cargo.lock');
  const lockText = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, 'utf8') : '';
  const cargoLockPkgs = (lockText.match(/^\[\[package\]\]$/gm) ?? []).length;

  const pkgPath = path.join(repoRoot, 'ui', 'package.json');
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {};
  const uiDeps =
    Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length;

  const distDir = path.join(repoRoot, 'ui', 'dist');
  const distJsFiles = walkFiles(distDir, (p) => p.endsWith('.js'));
  let jsChunkKB = null;
  let jsEntryKB = null;
  if (distJsFiles.length > 0) {
    let totalBytes = 0;
    for (const abs of distJsFiles) {
      totalBytes += fs.statSync(abs).size;
    }
    jsChunkKB = Math.ceil(totalBytes / 1024);

    let entryAbs = null;
    const indexHtmlPath = path.join(distDir, 'index.html');
    if (fs.existsSync(indexHtmlPath)) {
      const html = fs.readFileSync(indexHtmlPath, 'utf8');
      const moduleScriptMatch = html.match(
        /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+\.js(?:\?[^"']*)?)["']|<script\b[^>]*\bsrc=["']([^"']+\.js(?:\?[^"']*)?)["'][^>]*\btype=["']module["']/i,
      );
      const rawSrc = moduleScriptMatch?.[1] ?? moduleScriptMatch?.[2] ?? '';
      if (rawSrc) {
        entryAbs = resolveDistScriptPath(distDir, rawSrc, repoRoot);
      }
    }
    if (entryAbs) {
      jsEntryKB = Math.ceil(fs.statSync(entryAbs).size / 1024);
    }
  }

  const rsTrackedKeys = baseline?.rsProdLines ? Object.keys(baseline.rsProdLines) : null;
  const rsProdLines = {};
  for (const [rel, lines] of Object.entries(allRsProdLines).sort(([a], [b]) => a.localeCompare(b))) {
    if (rsTrackedKeys ? rsTrackedKeys.includes(rel) : lines > newFileMax) {
      rsProdLines[rel] = lines;
    }
  }

  const tsTrackedKeys = baseline?.tsProdLines ? Object.keys(baseline.tsProdLines) : null;
  const tsProdLines = {};
  for (const [rel, lines] of Object.entries(allTsProdLines).sort(([a], [b]) => a.localeCompare(b))) {
    if (tsTrackedKeys ? tsTrackedKeys.includes(rel) : lines > newFileMax) {
      tsProdLines[rel] = lines;
    }
  }

  const testTrackedKeys = baseline?.testFileLines ? Object.keys(baseline.testFileLines) : null;
  const testFileLines = {};
  for (const [rel, lines] of Object.entries(allTestFileLines).sort(([a], [b]) => a.localeCompare(b))) {
    if (testTrackedKeys ? testTrackedKeys.includes(rel) : lines > newTestFileMax) {
      testFileLines[rel] = lines;
    }
  }

  return {
    rsProdLines,
    tsProdLines,
    testFileLines,
    allRsProdLines,
    allTsProdLines,
    allTestFileLines,
    newFileMax,
    newTestFileMax,
    jsonMacroProd,
    pubMod,
    allowAttr,
    lucideImports,
    cargoLockPkgs,
    uiDeps,
    jsEntryKB,
    jsChunkKB,
  };
}

/**
 * 校验模块间依赖方向约束
 */
export function checkDependencyDirections(repoRoot) {
  const violations = [];

  // 1. store.rs 与 store/ 下文件只允许引用 crate::error 与自身模块 crate::store
  const storeFiles = [];
  const storePath = path.join(repoRoot, 'crates', 'zevan-core', 'src', 'store.rs');
  if (fs.existsSync(storePath)) {
    storeFiles.push(storePath);
  }
  const storeDir = path.join(repoRoot, 'crates', 'zevan-core', 'src', 'store');
  storeFiles.push(...walkFiles(storeDir, (p) => p.endsWith('.rs')));
  const allowedStoreRefs = new Set(['crate::error', 'crate::store']);
  for (const abs of storeFiles) {
    const rel = toRelPosix(repoRoot, abs);
    const prod = sliceRustProd(fs.readFileSync(abs, 'utf8'));
    const { code } = splitRustText(prod);
    const matches = code.matchAll(/\bcrate::([A-Za-z_]\w*)(?:::[A-Za-z_]\w*)*/g);
    const seen = new Set();
    for (const m of matches) {
      const full = m[0];
      const modName = `crate::${m[1]}`;
      if (!allowedStoreRefs.has(modName) && !seen.has(full)) {
        seen.add(full);
        violations.push(`依赖方向违规: ${rel} 不得引用 ${full}`);
      }
    }
  }

  // 2. state/ 下的子系统之间不得互相引用，目录子系统内部文件可互相引用
  const stateDir = path.join(repoRoot, 'crates', 'zevan-core', 'src', 'state');
  if (fs.existsSync(stateDir) && fs.statSync(stateDir).isDirectory()) {
    const dirEntries = fs
      .readdirSync(stateDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    const subsystems = [];
    for (const entry of dirEntries) {
      if (entry.isFile() && entry.name.endsWith('.rs') && entry.name !== 'mod.rs') {
        subsystems.push({
          name: entry.name.slice(0, -3),
          files: [path.join(stateDir, entry.name)],
        });
      } else if (entry.isDirectory()) {
        const nested = walkFiles(path.join(stateDir, entry.name), (p) => p.endsWith('.rs'));
        if (nested.length > 0) {
          subsystems.push({ name: entry.name, files: nested });
        }
      }
    }
    const allNames = subsystems.map((s) => s.name);
    for (const sub of subsystems) {
      for (const abs of sub.files) {
        const rel = toRelPosix(repoRoot, abs);
        const prod = sliceRustProd(fs.readFileSync(abs, 'utf8'));
        const { code } = splitRustText(prod);
        for (const other of allNames) {
          if (other === sub.name) continue;
          const directRe = new RegExp(`\\b(?:(?:super::)+|crate::state::)${other}\\b`);
          const bracedRe = new RegExp(
            `\\b(?:(?:super::)+|crate::state::)\\{[^}]*\\b${other}\\b[^}]*\\}`,
          );
          if (directRe.test(code) || bracedRe.test(code)) {
            violations.push(`依赖方向违规: ${rel} 不得引用同级子系统 ${other}`);
          }
        }
      }
    }
  }

  // 3. zevan-import 不得依赖或引用 zevan-core
  const importManifest = path.join(repoRoot, 'crates', 'zevan-import', 'Cargo.toml');
  if (fs.existsSync(importManifest)) {
    const text = fs.readFileSync(importManifest, 'utf8');
    if (/(?:^|\W)zevan-core(?:\W|$)/.test(text)) {
      violations.push('依赖方向违规: crates/zevan-import/Cargo.toml 不得依赖 zevan-core');
    }
  }
  const importRsFiles = walkFiles(path.join(repoRoot, 'crates', 'zevan-import', 'src'), (p) =>
    p.endsWith('.rs'),
  );
  for (const abs of importRsFiles) {
    const rel = toRelPosix(repoRoot, abs);
    const { code } = splitRustText(fs.readFileSync(abs, 'utf8'));
    if (/\bzevan_core\b/.test(code)) {
      violations.push(`依赖方向违规: ${rel} 不得引用 zevan_core`);
    }
  }

  return violations;
}

/**
 * 对比当前实测指标与基线，返回失败列表与棘轮提示列表
 */
export function evaluateBaseline(metrics, baseline, options = {}) {
  const { requireDist = false } = options;
  const failures = [];
  const ratchets = [];

  const checkScalar = (name, current, limit) => {
    if (current > limit) {
      failures.push(`指标超限: ${name} 当前 ${current} > 基线 ${limit}`);
    } else if (current < limit) {
      ratchets.push(`可下调基线: ${name} 当前 ${current} < 基线 ${limit}`);
    }
  };

  checkScalar('jsonMacroProd', metrics.jsonMacroProd, baseline.jsonMacroProd);
  checkScalar('pubMod', metrics.pubMod, baseline.pubMod);
  checkScalar('allowAttr', metrics.allowAttr, baseline.allowAttr);
  checkScalar('lucideImports', metrics.lucideImports, baseline.lucideImports);
  checkScalar('cargoLockPkgs', metrics.cargoLockPkgs, baseline.cargoLockPkgs);
  checkScalar('uiDeps', metrics.uiDeps, baseline.uiDeps);

  if (metrics.jsChunkKB === null) {
    if (requireDist) {
      failures.push('缺少前端构建产物 ui/dist/**/*.js，无法校验 jsChunkKB');
    }
  } else {
    checkScalar('jsChunkKB', metrics.jsChunkKB, baseline.jsChunkKB);
  }

  if (typeof baseline.jsEntryKB === 'number') {
    if (metrics.jsEntryKB === null) {
      if (requireDist) {
        failures.push(
          metrics.jsChunkKB === null
            ? '缺少前端入口构建产物，无法校验 jsEntryKB'
            : '无法从 ui/dist/index.html 定位前端入口脚本，无法校验 jsEntryKB',
        );
      }
    } else {
      checkScalar('jsEntryKB', metrics.jsEntryKB, baseline.jsEntryKB);
    }
  }

  const checkLineLimits = (kind, keyName, maxName, allMap, limitsMap, defaultMax) => {
    for (const rel of Object.keys(limitsMap)) {
      if (!Object.hasOwn(allMap, rel)) {
        failures.push(`基线残留已删除${kind}文件: ${keyName}["${rel}"]`);
      }
    }
    for (const [rel, lines] of Object.entries(allMap)) {
      if (Object.hasOwn(limitsMap, rel)) {
        if (lines > limitsMap[rel]) {
          failures.push(`热点${kind}文件超限: ${rel} 当前 ${lines} 行 > 基线 ${limitsMap[rel]} 行`);
        } else if (lines < limitsMap[rel]) {
          ratchets.push(`可下调基线: ${keyName}["${rel}"] 当前 ${lines} < 基线 ${limitsMap[rel]}`);
        }
      } else if (lines > defaultMax) {
        failures.push(`新增/非热点${kind}文件超限: ${rel} 当前 ${lines} 行 > ${maxName} (${defaultMax})`);
      }
    }
  };

  checkLineLimits(
    ' Rust ',
    'rsProdLines',
    'newFileMax',
    metrics.allRsProdLines,
    baseline.rsProdLines ?? {},
    baseline.newFileMax,
  );
  checkLineLimits(
    ' TS ',
    'tsProdLines',
    'newFileMax',
    metrics.allTsProdLines,
    baseline.tsProdLines ?? {},
    baseline.newFileMax,
  );
  if (typeof baseline.newTestFileMax === 'number' || baseline.testFileLines) {
    checkLineLimits(
      '测试',
      'testFileLines',
      'newTestFileMax',
      metrics.allTestFileLines ?? {},
      baseline.testFileLines ?? {},
      baseline.newTestFileMax ?? 600,
    );
  }

  return { failures, ratchets };
}

function parseCliArgs(argv) {
  let requireDist = Boolean(process.env.CI);
  let printJson = false;
  for (const arg of argv) {
    if (arg === '--require-dist') {
      requireDist = true;
    } else if (arg === '--json') {
      printJson = true;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return { requireDist, printJson };
}

function runCli(argv) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    console.error(err.message);
    return 2;
  }

  const repoRoot = DEFAULT_REPO_ROOT;
  const baselinePath = path.join(repoRoot, DEFAULT_BASELINE_REL);

  if (args.printJson) {
    const metrics = collectMetrics(repoRoot);
    const snapshot = {
      newFileMax: metrics.newFileMax,
      newTestFileMax: metrics.newTestFileMax,
      jsonMacroProd: metrics.jsonMacroProd,
      pubMod: metrics.pubMod,
      allowAttr: metrics.allowAttr,
      lucideImports: metrics.lucideImports,
      cargoLockPkgs: metrics.cargoLockPkgs,
      uiDeps: metrics.uiDeps,
      jsEntryKB: metrics.jsEntryKB,
      jsChunkKB: metrics.jsChunkKB,
      rsProdLines: metrics.rsProdLines,
      tsProdLines: metrics.tsProdLines,
      testFileLines: metrics.testFileLines,
    };
    console.log(JSON.stringify(snapshot, null, 2));
    return 0;
  }

  if (!fs.existsSync(baselinePath)) {
    console.error(`缺少熵基线文件: ${DEFAULT_BASELINE_REL}`);
    return 2;
  }

  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const metrics = collectMetrics(repoRoot, { baseline });
  const { failures, ratchets } = evaluateBaseline(metrics, baseline, {
    requireDist: args.requireDist,
  });
  const depViolations = checkDependencyDirections(repoRoot);
  const allFailures = [...failures, ...depViolations];

  console.log('=== Zevan 熵基线与依赖方向检查 ===');
  console.log(
    `jsonMacroProd=${metrics.jsonMacroProd}/${baseline.jsonMacroProd}  pubMod=${metrics.pubMod}/${baseline.pubMod}  allowAttr=${metrics.allowAttr}/${baseline.allowAttr}  lucideImports=${metrics.lucideImports}/${baseline.lucideImports}`,
  );
  const entryDisplay =
    typeof baseline.jsEntryKB === 'number'
      ? `  jsEntryKB=${metrics.jsEntryKB ?? 'skip'}/${baseline.jsEntryKB}`
      : `  jsEntryKB=${metrics.jsEntryKB ?? 'skip'}`;
  console.log(
    `cargoLockPkgs=${metrics.cargoLockPkgs}/${baseline.cargoLockPkgs}  uiDeps=${metrics.uiDeps}/${baseline.uiDeps}${entryDisplay}  jsChunkKB=${metrics.jsChunkKB ?? 'skip'}/${baseline.jsChunkKB}`,
  );

  if (ratchets.length > 0) {
    console.log('\n[棘轮提示] 以下指标已下降，建议在同一改动中下调 scripts/entropy-baseline.json：');
    for (const r of ratchets) console.log(`  - ${r}`);
  }

  if (allFailures.length > 0) {
    console.log(`\n✗ 检查未通过，共 ${allFailures.length} 项失败：`);
    for (const f of allFailures) console.log(`  - ${f}`);
    return 1;
  }

  console.log('\n✓ 熵基线与依赖方向检查通过。');
  return 0;
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  process.exitCode = runCli(process.argv.slice(2));
}
