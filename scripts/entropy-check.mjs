#!/usr/bin/env node
/**
 * Zevan entropy baseline and dependency-direction gate script (zero dependencies)
 *
 * Usage
 * - `node scripts/entropy-check.mjs`
 * - `node scripts/entropy-check.mjs --require-dist` (require ui/dist JS build outputs)
 * - `node scripts/entropy-check.mjs --json` (print current measured metrics as JSON)
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOTSPOTS, ICON_OUTPUTS, sliceRustProd, splitRustText } from './preflight-scan.mjs';

export { sliceRustProd };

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
 * Collect all current repository entropy metrics
 */
export function collectMetrics(repoRoot, options = {}) {
  const baseline = options.baseline ?? null;
  const newFileMax = baseline?.newFileMax ?? 800;
  const newTestFileMax = baseline?.newTestFileMax ?? 600;

  const rsFiles = ['crates', 'apps'].flatMap((dir) =>
    walkFiles(path.join(repoRoot, dir), (p) => /^(crates|apps)\/[^/]+\/src\/.+\.rs$/.test(toRelPosix(repoRoot, p))),
  );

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
 * Verify inter-module dependency direction constraints
 */
export function checkDependencyDirections(repoRoot) {
  const violations = [];

  // 1. store.rs and files under store/ may only reference crate::error and crate::store, and must stay free of ts_rs/TS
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
    const raw = fs.readFileSync(abs, 'utf8');
    const prod = sliceRustProd(raw);
    const { code } = splitRustText(prod);
    const { code: fullCode } = splitRustText(raw);
    const matches = code.matchAll(/\bcrate::([A-Za-z_]\w*)(?:::[A-Za-z_]\w*)*/g);
    const seen = new Set();
    for (const m of matches) {
      const full = m[0];
      const modName = `crate::${m[1]}`;
      if (!allowedStoreRefs.has(modName) && !seen.has(full)) {
        seen.add(full);
        violations.push(`Dependency direction violation: ${rel} must not reference ${full}`);
      }
    }
    if (/\bts_rs\b/.test(fullCode) || /\bderive\s*\([^)]*\bTS\b[^)]*\)/.test(fullCode)) {
      violations.push(
        `Dependency direction violation: ${rel} must not reference ts_rs or derive TS (keep HTTP/TS transport contracts out of store)`,
      );
    }
  }

  // 2. Subsystems under state/ must not reference each other; files within a directory subsystem may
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
            violations.push(`Dependency direction violation: ${rel} must not reference sibling subsystem ${other}`);
          }
        }
      }
    }
  }

  // 3. One-way crate dependencies: zevan-desktop -> zevan-core -> zevan-import; zevan-cli stays a thin HTTP client
  const crateChecks = [
    {
      manifest: 'crates/zevan-import/Cargo.toml',
      srcDir: 'crates/zevan-import/src',
      forbiddenDeps: ['zevan-core', 'zevan-desktop'],
      forbiddenIdents: ['zevan_core', 'zevan_desktop'],
    },
    {
      manifest: 'crates/zevan-core/Cargo.toml',
      srcDir: 'crates/zevan-core/src',
      forbiddenDeps: ['zevan-desktop'],
      forbiddenIdents: ['zevan_desktop'],
    },
    {
      manifest: 'crates/zevan-cli/Cargo.toml',
      srcDir: 'crates/zevan-cli/src',
      forbiddenDeps: ['zevan-core', 'zevan-import', 'rmcp', 'rusqlite', 'tauri'],
      forbiddenIdents: ['zevan_core', 'zevan_import', 'rmcp', 'rusqlite', 'tauri'],
    },
    {
      manifest: 'apps/zevan-desktop/Cargo.toml',
      srcDir: null,
      forbiddenDeps: ['zevan-import', 'rmcp', 'rusqlite'],
      forbiddenIdents: [],
    },
  ];
  for (const check of crateChecks) {
    const manifestAbs = path.join(repoRoot, check.manifest);
    if (fs.existsSync(manifestAbs)) {
      const text = fs.readFileSync(manifestAbs, 'utf8');
      for (const dep of check.forbiddenDeps) {
        if (new RegExp(`(?:^|\\W)${dep}(?:\\W|$)`).test(text)) {
          violations.push(`Dependency direction violation: ${check.manifest} must not depend on ${dep}`);
        }
      }
    }
    if (check.srcDir && check.forbiddenIdents.length > 0) {
      for (const abs of walkFiles(path.join(repoRoot, check.srcDir), (p) => p.endsWith('.rs'))) {
        const rel = toRelPosix(repoRoot, abs);
        const { code } = splitRustText(fs.readFileSync(abs, 'utf8'));
        for (const ident of check.forbiddenIdents) {
          if (new RegExp(`\\b${ident}\\b`).test(code)) {
            violations.push(`Dependency direction violation: ${rel} must not reference ${ident}`);
          }
        }
      }
    }
  }

  // 4. One-way frontend dependencies: App -> pages -> components -> lib
  const uiSrcDir = path.join(repoRoot, 'ui', 'src');
  const legacyLibComponentBridge = new Set([
    'ui/src/lib/toast.tsx::@/components/motion/animated-toast-stack',
  ]);
  const uiProdFiles = walkFiles(
    uiSrcDir,
    (p) =>
      /\.(?:ts|tsx)$/.test(p) &&
      !/\.test\.(?:ts|tsx)$/.test(p) &&
      !p.includes(`${path.sep}generated${path.sep}`) &&
      !p.includes(`${path.sep}test-utils${path.sep}`),
  );
  const importStmtRe = /^\s*(?:import|export)\s+(type\s+)?[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/gm;
  const resolveUiTarget = (fileAbs, spec) => {
    if (spec.startsWith('@/')) return spec.slice(2);
    if (!spec.startsWith('.')) return null;
    const resolved = path.resolve(path.dirname(fileAbs), spec);
    if (!resolved.startsWith(`${uiSrcDir}${path.sep}`)) return null;
    return toRelPosix(uiSrcDir, resolved).replace(/\.(?:ts|tsx)$/, '');
  };
  for (const abs of uiProdFiles) {
    const rel = toRelPosix(repoRoot, abs);
    const raw = fs.readFileSync(abs, 'utf8');
    const isComponent = rel.startsWith('ui/src/components/');
    const isLib = rel.startsWith('ui/src/lib/');
    importStmtRe.lastIndex = 0;
    for (const m of raw.matchAll(importStmtRe)) {
      const isTypeOnly = Boolean(m[1]);
      const spec = m[2];
      const target = resolveUiTarget(abs, spec);
      if (!target) continue;
      if (target === 'App' && rel !== 'ui/src/main.tsx' && rel !== 'ui/src/App.tsx') {
        violations.push(`Dependency direction violation: ${rel} must not import @/App`);
      } else if ((isComponent || isLib) && (target === 'pages' || target.startsWith('pages/'))) {
        violations.push(`Dependency direction violation: ${rel} must not import ${spec}`);
      } else if (
        isLib &&
        !isTypeOnly &&
        (target === 'components' || target.startsWith('components/')) &&
        !legacyLibComponentBridge.has(`${rel}::${spec}`)
      ) {
        violations.push(
          `Dependency direction violation: ${rel} must not have runtime import from ${spec}`,
        );
      }
    }
  }

  return violations;
}

/**
 * Verify static gate path configs have not drifted from real repository files
 */
export function checkGateAntiDrift(repoRoot) {
  const violations = [];
  for (const h of HOTSPOTS) {
    const abs = path.join(repoRoot, h.prefix);
    if (!fs.existsSync(abs)) {
      violations.push(`Gate anti-drift violation: preflight-scan HOTSPOTS path does not exist: ${h.prefix}`);
    }
  }
  for (const iconRel of ICON_OUTPUTS) {
    if (!fs.existsSync(path.join(repoRoot, iconRel))) {
      violations.push(`Gate anti-drift violation: preflight-scan ICON_OUTPUTS path does not exist: ${iconRel}`);
    }
  }
  const importClippy = path.join(repoRoot, 'crates', 'zevan-import', 'clippy.toml');
  if (!fs.existsSync(importClippy)) {
    violations.push('Gate anti-drift violation: missing crates/zevan-import/clippy.toml');
  }
  const biomePath = path.join(repoRoot, 'ui', 'biome.json');
  if (fs.existsSync(biomePath)) {
    const biome = JSON.parse(fs.readFileSync(biomePath, 'utf8'));
    for (const ov of biome.overrides ?? []) {
      for (const pat of ov.includes ?? []) {
        const stripped = pat.replace(/^\*\*\//, '');
        if (!/[*?[\]{}]/.test(stripped) && !fs.existsSync(path.join(repoRoot, 'ui', stripped))) {
          violations.push(`Gate anti-drift violation: ui/biome.json override target does not exist: ${pat}`);
        }
      }
    }
  }
  const lefthookPath = path.join(repoRoot, 'lefthook.yml');
  if (fs.existsSync(lefthookPath)) {
    const text = fs.readFileSync(lefthookPath, 'utf8');
    const seen = new Set();
    for (const m of text.matchAll(/\bscripts\/[A-Za-z0-9._-]+\.mjs\b/g)) {
      if (seen.has(m[0])) continue;
      seen.add(m[0]);
      if (!fs.existsSync(path.join(repoRoot, m[0]))) {
        violations.push(`Gate anti-drift violation: lefthook.yml references missing script: ${m[0]}`);
      }
    }
  }
  return violations;
}

/**
 * Verify #[ts(optional = nullable)] is applied only to Option<...> fields in Rust DTOs
 */
export function checkTsOptionalNullableGuards(repoRoot) {
  const violations = [];
  const rsFiles = walkFiles(path.join(repoRoot, 'crates'), (p) => p.endsWith('.rs'));
  for (const abs of rsFiles) {
    const rel = toRelPosix(repoRoot, abs);
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (!/\bts\([^)]*\boptional\s*=\s*nullable\b/.test(lines[i])) continue;
      let j = i + 1;
      while (
        j < lines.length &&
        (/^\s*#\[/.test(lines[j]) || /^\s*\/\//.test(lines[j]) || /^\s*$/.test(lines[j]))
      ) {
        j += 1;
      }
      const fieldLine = lines[j] ?? '';
      if (!/:\s*(?:std::option::)?Option\s*</.test(fieldLine)) {
        violations.push(
          `ts-rs contract violation: ${rel}:${i + 1} applies optional = nullable to non-Option field (${fieldLine.trim()})`,
        );
      }
    }
  }
  return violations;
}

const BASELINE_LINE_LIMIT_MAPS = new Set([
  'rsProdLines',
  'rustProdLines',
  'tsProdLines',
  'testFileLines',
]);

// Bounded total-chunk evolution allowance for feature branches adding lazy UI surfaces.
// Entry bundle (`jsEntryKB`), quality/zero-tolerance scalars, dependency counts, and file line limits remain strictly non-inflatable.
const JS_CHUNK_EVOLUTION_MIN_KB = 128;
const JS_CHUNK_EVOLUTION_RATIO = 0.05;

function compareBaselineNode(headVal, curVal, keyPath, headRoot, measuredMetrics, violations) {
  if (typeof headVal === 'number') {
    if (typeof curVal === 'number' && curVal > headVal) {
      if (keyPath === 'jsChunkKB') {
        const maxDelta = Math.max(
          JS_CHUNK_EVOLUTION_MIN_KB,
          Math.ceil(headVal * JS_CHUNK_EVOLUTION_RATIO),
        );
        const ceiling = headVal + maxDelta;
        if (curVal > ceiling) {
          violations.push(
            `Baseline inflation violation: ${DEFAULT_BASELINE_REL} increased jsChunkKB from ${headVal} to ${curVal} (exceeds bounded feature ceiling ${ceiling})`,
          );
        } else if (
          typeof measuredMetrics?.jsChunkKB === 'number' &&
          curVal > measuredMetrics.jsChunkKB
        ) {
          violations.push(
            `Baseline inflation violation: ${DEFAULT_BASELINE_REL} padded jsChunkKB to ${curVal} above measured ${measuredMetrics.jsChunkKB}`,
          );
        }
        return;
      }
      violations.push(
        `Baseline inflation violation: ${DEFAULT_BASELINE_REL} increased ${keyPath} from ${headVal} to ${curVal}`,
      );
    }
    return;
  }
  if (!headVal || typeof headVal !== 'object' || Array.isArray(headVal)) return;
  if (!curVal || typeof curVal !== 'object' || Array.isArray(curVal)) return;

  for (const [key, prev] of Object.entries(headVal)) {
    if (!Object.hasOwn(curVal, key)) continue;
    const nextPath = keyPath ? `${keyPath}.${key}` : key;
    compareBaselineNode(prev, curVal[key], nextPath, headRoot, measuredMetrics, violations);
  }

  if (BASELINE_LINE_LIMIT_MAPS.has(keyPath)) {
    const fallbackCap =
      keyPath === 'testFileLines' ? headRoot?.newTestFileMax : headRoot?.newFileMax;
    if (typeof fallbackCap === 'number') {
      for (const [key, next] of Object.entries(curVal)) {
        if (!Object.hasOwn(headVal, key) && typeof next === 'number' && next > fallbackCap) {
          violations.push(
            `Baseline inflation violation: ${DEFAULT_BASELINE_REL} added ${keyPath}.${key}=${next} exceeding HEAD limit ${fallbackCap}`,
          );
        }
      }
    }
  }
}

/**
 * Verify scripts/entropy-baseline.json numeric thresholds have not been inflated relative to HEAD
 */
export function checkBaselineNotInflated(
  repoRoot,
  currentBaseline = null,
  measuredMetrics = null,
) {
  const baselinePath = path.join(repoRoot, DEFAULT_BASELINE_REL);
  if (!currentBaseline && !fs.existsSync(baselinePath)) return [];

  let headRaw;
  try {
    headRaw = execFileSync('git', ['show', `HEAD:${DEFAULT_BASELINE_REL}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return [];
  }

  let headBaseline;
  try {
    headBaseline = JSON.parse(headRaw);
  } catch {
    return [];
  }

  const curBaseline = currentBaseline ?? JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const violations = [];
  compareBaselineNode(headBaseline, curBaseline, '', headBaseline, measuredMetrics, violations);
  return violations;
}

/**
 * Compare measured metrics against baseline and return failures and ratchet hints
 */
export function evaluateBaseline(metrics, baseline, options = {}) {
  const { requireDist = false } = options;
  const failures = [];
  const ratchets = [];

  const checkScalar = (name, current, limit) => {
    if (current > limit) {
      failures.push(`Metric exceeded: ${name} is ${current} > baseline ${limit}`);
    } else if (current < limit) {
      ratchets.push(`Ratchet opportunity: ${name} is ${current} < baseline ${limit}`);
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
      failures.push('Missing frontend build artifacts ui/dist/**/*.js; cannot verify jsChunkKB');
    }
  } else {
    checkScalar('jsChunkKB', metrics.jsChunkKB, baseline.jsChunkKB);
  }

  if (typeof baseline.jsEntryKB === 'number') {
    if (metrics.jsEntryKB === null) {
      if (requireDist) {
        failures.push(
          metrics.jsChunkKB === null
            ? 'Missing frontend entry build artifact; cannot verify jsEntryKB'
            : 'Unable to locate frontend entry script from ui/dist/index.html; cannot verify jsEntryKB',
        );
      }
    } else {
      checkScalar('jsEntryKB', metrics.jsEntryKB, baseline.jsEntryKB);
    }
  }

  const checkLineLimits = (kind, keyName, maxName, allMap, limitsMap, defaultMax) => {
    for (const rel of Object.keys(limitsMap)) {
      if (!Object.hasOwn(allMap, rel)) {
        failures.push(`Stale baseline entry for deleted ${kind} file: ${keyName}["${rel}"]`);
      }
    }
    for (const [rel, lines] of Object.entries(allMap)) {
      if (Object.hasOwn(limitsMap, rel)) {
        if (lines > limitsMap[rel]) {
          failures.push(`Hotspot ${kind} file exceeded: ${rel} has ${lines} lines > baseline ${limitsMap[rel]}`);
        } else if (lines < limitsMap[rel]) {
          ratchets.push(`Ratchet opportunity: ${keyName}["${rel}"] is ${lines} < baseline ${limitsMap[rel]}`);
        }
      } else if (lines > defaultMax) {
        failures.push(`New/non-hotspot ${kind} file exceeded: ${rel} has ${lines} lines > ${maxName} (${defaultMax})`);
      }
    }
  };

  checkLineLimits(
    'Rust',
    'rsProdLines',
    'newFileMax',
    metrics.allRsProdLines,
    baseline.rsProdLines ?? {},
    baseline.newFileMax,
  );
  checkLineLimits(
    'TS',
    'tsProdLines',
    'newFileMax',
    metrics.allTsProdLines,
    baseline.tsProdLines ?? {},
    baseline.newFileMax,
  );
  if (typeof baseline.newTestFileMax === 'number' || baseline.testFileLines) {
    checkLineLimits(
      'test',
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
      throw new Error(`Unknown argument: ${arg}`);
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
    console.error(`Missing entropy baseline file: ${DEFAULT_BASELINE_REL}`);
    return 2;
  }

  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const metrics = collectMetrics(repoRoot, { baseline });
  const { failures, ratchets } = evaluateBaseline(metrics, baseline, {
    requireDist: args.requireDist,
  });
  const baselineInflationViolations = checkBaselineNotInflated(repoRoot, baseline, metrics);
  const depViolations = checkDependencyDirections(repoRoot);
  const driftViolations = checkGateAntiDrift(repoRoot);
  const tsGuardViolations = checkTsOptionalNullableGuards(repoRoot);
  const allFailures = [
    ...failures,
    ...baselineInflationViolations,
    ...depViolations,
    ...driftViolations,
    ...tsGuardViolations,
  ];

  console.log('=== Zevan Entropy Baseline & Dependency Direction Check ===');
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
    console.log('\n[Ratchet Hint] Metrics decreased; consider tightening scripts/entropy-baseline.json in the same change:');
    for (const r of ratchets) console.log(`  - ${r}`);
  }

  if (allFailures.length > 0) {
    console.log(`\n✗ Check failed with ${allFailures.length} failure(s):`);
    for (const f of allFailures) console.log(`  - ${f}`);
    return 1;
  }

  console.log('\n✓ Entropy baseline and dependency direction checks passed.');
  return 0;
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  process.exitCode = runCli(process.argv.slice(2));
}
