#!/usr/bin/env node
/**
 * Cross-platform release verifier, latest.json assembler, and SHA256SUMS generator (zero dependencies)
 *
 * Usage
 * - `node scripts/assemble-release.mjs --version <ver> [--tag <tag>] [--stage-dir <dir>] [--changelog <path>] [--notes-out <path>]`
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const UPDATER_PLATFORMS = Object.freeze([
  'windows-x86_64',
  'windows-aarch64',
  'darwin-aarch64',
  'darwin-x86_64',
  'linux-x86_64',
  'linux-aarch64',
]);

const GENERATED_ASSET_NAMES = new Set(['latest.json', 'SHA256SUMS.txt']);
const VERSION_RE = /^[0-9A-Za-z._+-]+$/;

function asciiCompare(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Normalize and validate a semantic version string
 */
export function normalizeVersion(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Release version must be a non-empty string');
  }
  const version = raw.trim().replace(/^[vV]+/, '');
  if (!version || !VERSION_RE.test(version)) {
    throw new Error(`Invalid release version: ${JSON.stringify(raw)}`);
  }
  return version;
}

/**
 * Return required artifacts and updater manifest mapping across all 3 platforms x 2 architectures
 */
export function expectedReleaseSpec(rawVersion) {
  const version = normalizeVersion(rawVersion);
  const baseAssets = [
    `Zevan_${version}_x64-setup.exe`,
    `Zevan_${version}_arm64-setup.exe`,
    `Zevan_${version}_x64-portable.exe`,
    `Zevan_${version}_arm64-portable.exe`,
    `Zevan_${version}_aarch64.dmg`,
    `Zevan_${version}_x64.dmg`,
    `Zevan_${version}_amd64.deb`,
    `Zevan_${version}_x86_64.rpm`,
    `Zevan_${version}_amd64.AppImage`,
    `Zevan_${version}_arm64.deb`,
    `Zevan_${version}_aarch64.rpm`,
    `Zevan_${version}_aarch64.AppImage`,
  ];
  const updaterAssets = {
    'windows-x86_64': `Zevan_${version}_x64-setup.exe`,
    'windows-aarch64': `Zevan_${version}_arm64-setup.exe`,
    'darwin-aarch64': `Zevan_${version}_aarch64.app.tar.gz`,
    'darwin-x86_64': `Zevan_${version}_x64.app.tar.gz`,
    'linux-x86_64': `Zevan_${version}_amd64.AppImage`,
    'linux-aarch64': `Zevan_${version}_aarch64.AppImage`,
  };
  const signedOnlyAssets = [updaterAssets['darwin-aarch64'], updaterAssets['darwin-x86_64']];
  const signedSigFiles = UPDATER_PLATFORMS.map((platform) => `${updaterAssets[platform]}.sig`);
  return { version, baseAssets, signedOnlyAssets, signedSigFiles, updaterAssets };
}

/**
 * Extract release notes for the given version from CHANGELOG.md
 */
export function extractChangelogNotes(changelogText, rawVersion) {
  const version = normalizeVersion(rawVersion);
  const lines = changelogText.split(/\r?\n/);
  const headingPrefix = `## [${version}]`;

  let startIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (
      line === headingPrefix ||
      (line.startsWith(headingPrefix) && /^[\s-]/.test(line.slice(headingPrefix.length)))
    ) {
      startIdx = i + 1;
      break;
    }
  }
  if (startIdx === -1) {
    throw new Error(`Missing CHANGELOG.md section for version [${version}]`);
  }

  let endIdx = lines.length;
  for (let i = startIdx; i < lines.length; i += 1) {
    if (lines[i].startsWith('## [')) {
      endIdx = i;
      break;
    }
  }

  const notes = lines.slice(startIdx, endIdx).join('\n').trim();
  if (!notes) {
    throw new Error(`Empty CHANGELOG.md section for version [${version}]`);
  }
  return notes;
}

function sha256FileHex(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function listRegularFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort(asciiCompare);
}

function assertNoForbiddenArchives(inputAssets, allowedTarGzSet) {
  for (const name of inputAssets) {
    const lower = name.toLowerCase();
    if (lower.endsWith('.zip')) {
      throw new Error(
        `Forbidden .zip portable archive found in release assets: ${name} (portable releases must be standalone executables)`,
      );
    }
    if (lower.endsWith('.tar.gz') && !allowedTarGzSet.has(name)) {
      throw new Error(
        `Unexpected .tar.gz archive in release assets: ${name} (only arch-qualified macOS .app.tar.gz updater bundles are permitted)`,
      );
    }
  }
}

function assertNonEmptyFiles(assetsDir, requiredNames, label) {
  const missing = [];
  for (const name of requiredNames) {
    const abs = path.join(assetsDir, name);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      missing.push(name);
      continue;
    }
    if (fs.statSync(abs).size <= 0) {
      throw new Error(`Release asset is empty (0 bytes): ${name}`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Missing required ${label} release assets: ${missing.join(', ')}`);
  }
}

function validateAndCollectUpdaterPlatforms(assetsDir, metaDir, metaFiles, spec) {
  const expectedSet = new Set(UPDATER_PLATFORMS);
  const foundByPlatform = new Map();

  for (const metaName of metaFiles) {
    const metaPath = path.join(metaDir, metaName);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    } catch (err) {
      throw new Error(`Invalid updater metadata JSON in ${metaName}: ${err.message}`);
    }

    const { platform, url, signature, size } = data ?? {};
    if (typeof platform !== 'string' || !expectedSet.has(platform)) {
      throw new Error(`Unexpected updater platform in ${metaName}: ${JSON.stringify(platform)}`);
    }
    if (foundByPlatform.has(platform)) {
      throw new Error(`Duplicate updater metadata for platform ${platform}`);
    }

    const expectedAsset = spec.updaterAssets[platform];
    const encodedAsset = encodeURIComponent(expectedAsset);
    if (typeof url !== 'string' || !url.startsWith('https://')) {
      throw new Error(`Invalid updater url in ${metaName}: ${JSON.stringify(url)}`);
    }
    if (url.toLowerCase().includes('-portable.exe')) {
      throw new Error(`Updater url must not reference portable executable in ${metaName}: ${url}`);
    }
    if (!url.endsWith(`/${encodedAsset}`)) {
      throw new Error(
        `Updater url mismatch for ${platform}: expected path ending with /${encodedAsset}, got ${url}`,
      );
    }
    if (typeof signature !== 'string' || !signature.trim()) {
      throw new Error(`Empty updater signature in ${metaName}`);
    }
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
      throw new Error(`Invalid updater size in ${metaName}: ${JSON.stringify(size)}`);
    }

    const assetPath = path.join(assetsDir, expectedAsset);
    if (!fs.existsSync(assetPath) || !fs.statSync(assetPath).isFile()) {
      throw new Error(`Missing updater payload for ${platform}: ${expectedAsset}`);
    }
    const actualSize = fs.statSync(assetPath).size;
    if (actualSize !== size) {
      throw new Error(
        `Updater size mismatch for ${platform}: metadata=${size}, actual=${actualSize} (${expectedAsset})`,
      );
    }

    const sigName = `${expectedAsset}.sig`;
    const sigPath = path.join(assetsDir, sigName);
    if (!fs.existsSync(sigPath) || !fs.statSync(sigPath).isFile()) {
      throw new Error(`Missing updater signature file for ${platform}: ${sigName}`);
    }
    const diskSig = fs.readFileSync(sigPath, 'utf8').trim();
    if (!diskSig || diskSig !== signature.trim()) {
      throw new Error(`Updater signature content mismatch between ${metaName} and ${sigName}`);
    }

    foundByPlatform.set(platform, {
      signature: signature.trim(),
      url,
      size,
    });
  }

  const missingPlatforms = UPDATER_PLATFORMS.filter((p) => !foundByPlatform.has(p));
  if (missingPlatforms.length > 0) {
    throw new Error(
      `Incomplete updater signatures: missing platforms [${missingPlatforms.join(', ')}]; refusing to publish partial latest.json`,
    );
  }

  return foundByPlatform;
}

/**
 * Validate cross-platform assets, extract release notes, assemble latest.json, and write SHA256SUMS.txt
 */
export function assembleRelease(options) {
  const {
    version: rawVersion,
    tag: rawTag,
    stageDir = 'release-stage',
    changelogPath = 'CHANGELOG.md',
    notesOut = 'release-notes.md',
    pubDate = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    onWarning = (msg) => console.log(`::warning::${msg}`),
  } = options;

  const spec = expectedReleaseSpec(rawVersion ?? rawTag);
  const tag = rawTag?.trim() || `v${spec.version}`;
  const assetsDir = path.join(stageDir, 'assets');
  const metaDir = path.join(stageDir, 'meta');

  if (!fs.existsSync(assetsDir) || !fs.statSync(assetsDir).isDirectory()) {
    throw new Error(`Missing merged assets directory: ${assetsDir}`);
  }

  const inputAssets = listRegularFiles(assetsDir).filter((name) => !GENERATED_ASSET_NAMES.has(name));
  const allowedTarGz = new Set(spec.signedOnlyAssets);
  assertNoForbiddenArchives(inputAssets, allowedTarGz);
  assertNonEmptyFiles(assetsDir, spec.baseAssets, 'base');

  const metaFiles =
    fs.existsSync(metaDir) && fs.statSync(metaDir).isDirectory()
      ? listRegularFiles(metaDir).filter((name) => name.endsWith('.json'))
      : [];
  const sigFiles = inputAssets.filter((name) => name.endsWith('.sig'));

  const signed = metaFiles.length > 0;
  let platformsMap = null;
  if (!signed) {
    if (sigFiles.length > 0) {
      throw new Error(
        `Found stray .sig files without updater metadata: ${sigFiles.join(', ')}`,
      );
    }
    const allowedUnsigned = new Set(spec.baseAssets);
    const unexpected = inputAssets.filter((name) => !allowedUnsigned.has(name));
    if (unexpected.length > 0) {
      throw new Error(
        `Unexpected or conflicting release assets in unsigned build: ${unexpected.join(', ')}`,
      );
    }
    onWarning('No updater metadata generated for any platform; skipping latest.json.');
  } else {
    assertNonEmptyFiles(assetsDir, spec.signedOnlyAssets, 'signed macOS updater');
    assertNonEmptyFiles(assetsDir, spec.signedSigFiles, 'updater signature');
    const allowedSigned = new Set([
      ...spec.baseAssets,
      ...spec.signedOnlyAssets,
      ...spec.signedSigFiles,
    ]);
    const unexpected = inputAssets.filter((name) => !allowedSigned.has(name));
    if (unexpected.length > 0) {
      throw new Error(
        `Unexpected or conflicting release assets in signed build: ${unexpected.join(', ')}`,
      );
    }
    platformsMap = validateAndCollectUpdaterPlatforms(assetsDir, metaDir, metaFiles, spec);
  }

  const changelogText = fs.readFileSync(changelogPath, 'utf8');
  const notes = extractChangelogNotes(changelogText, spec.version);
  fs.mkdirSync(path.dirname(path.resolve(notesOut)), { recursive: true });
  fs.writeFileSync(notesOut, `${notes}\n`, 'utf8');

  const latestJsonPath = path.join(assetsDir, 'latest.json');
  if (signed && platformsMap) {
    const platforms = {};
    for (const p of UPDATER_PLATFORMS) {
      platforms[p] = platformsMap.get(p);
    }
    const manifest = {
      version: spec.version,
      notes,
      pub_date: pubDate,
      platforms,
    };
    fs.writeFileSync(latestJsonPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  } else if (fs.existsSync(latestJsonPath)) {
    fs.rmSync(latestJsonPath);
  }

  const finalAssets = listRegularFiles(assetsDir).filter((name) => name !== 'SHA256SUMS.txt');
  const checksumLines = finalAssets.map((name) => {
    const digest = sha256FileHex(path.join(assetsDir, name));
    return `${digest}  ${name}`;
  });
  const checksumPath = path.join(assetsDir, 'SHA256SUMS.txt');
  fs.writeFileSync(checksumPath, `${checksumLines.join('\n')}\n`, 'utf8');

  return {
    version: spec.version,
    tag,
    signed,
    assetCount: finalAssets.length,
    latestJsonPath: signed ? latestJsonPath : null,
    checksumPath,
    checksumLines,
    notesPath: notesOut,
  };
}

/**
 * Parse CLI arguments
 */
export function parseCliArgs(argv) {
  const opts = {
    version: process.env.VERSION || undefined,
    tag: process.env.TAG || undefined,
    stageDir: 'release-stage',
    changelogPath: 'CHANGELOG.md',
    notesOut: 'release-notes.md',
    pubDate: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      throw new Error(`Missing value for option ${arg}`);
    }
    if (arg === '--version') {
      opts.version = next;
      i += 1;
    } else if (arg === '--tag') {
      opts.tag = next;
      i += 1;
    } else if (arg === '--stage-dir') {
      opts.stageDir = next;
      i += 1;
    } else if (arg === '--changelog') {
      opts.changelogPath = next;
      i += 1;
    } else if (arg === '--notes-out') {
      opts.notesOut = next;
      i += 1;
    } else if (arg === '--pub-date') {
      opts.pubDate = next;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!opts.version && !opts.tag) {
    throw new Error('Either --version or --tag (or VERSION/TAG env) is required');
  }
  return opts;
}

function runCli(argv) {
  try {
    const opts = parseCliArgs(argv);
    const result = assembleRelease(opts);
    console.log(
      `Assembled ${result.signed ? 'signed' : 'unsigned'} release ${result.tag} (${result.assetCount} assets):`,
    );
    for (const line of result.checksumLines) {
      console.log(`  ${line}`);
    }
    return 0;
  } catch (err) {
    console.error(`Release assembly failed: ${err.message}`);
    return 1;
  }
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  process.exitCode = runCli(process.argv.slice(2));
}
