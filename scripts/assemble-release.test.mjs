import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assembleRelease,
  expectedReleaseSpec,
  extractChangelogNotes,
  parseCliArgs,
  UPDATER_PLATFORMS,
} from './assemble-release.mjs';

const SCRIPT = fileURLToPath(new URL('./assemble-release.mjs', import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(SCRIPT), '..');
const SAMPLE_VERSION = '0.2.0-rc0';
const SAMPLE_TAG = `v${SAMPLE_VERSION}`;
const SAMPLE_PUB_DATE = '2026-12-06T08:00:00Z';
const SAMPLE_CHANGELOG = [
  '# Changelog',
  '',
  '## [0.2.0-rc0] - 2026-12-04',
  '',
  '### Added',
  '- Support cross-platform installers and standalone portable builds.',
  '',
  '## [0.1.0] - 2026-12-01',
  '',
  '### Added',
  '- Initial release.',
  '',
].join('\n');

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function makeFixture({ version = SAMPLE_VERSION, signed = true, changelog = SAMPLE_CHANGELOG } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zevan-release-test-'));
  tempDirs.push(root);

  const stageDir = path.join(root, 'release-stage');
  const assetsDir = path.join(stageDir, 'assets');
  const metaDir = path.join(stageDir, 'meta');
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });

  const spec = expectedReleaseSpec(version);
  for (const name of spec.baseAssets) {
    fs.writeFileSync(path.join(assetsDir, name), `payload:${name}\n`);
  }

  if (signed) {
    for (const name of spec.signedOnlyAssets) {
      fs.writeFileSync(path.join(assetsDir, name), `updater-archive:${name}\n`);
    }
    for (const platform of UPDATER_PLATFORMS) {
      const assetName = spec.updaterAssets[platform];
      const assetPath = path.join(assetsDir, assetName);
      const sig = `test-sig-${platform}`;
      fs.writeFileSync(`${assetPath}.sig`, `${sig}\n`);
      const meta = {
        platform,
        url: `https://github.com/lumeyore/zevan/releases/download/v${version}/${encodeURIComponent(assetName)}`,
        signature: sig,
        size: fs.statSync(assetPath).size,
      };
      fs.writeFileSync(path.join(metaDir, `${platform}.json`), `${JSON.stringify(meta, null, 2)}\n`);
    }
  }

  const changelogPath = path.join(root, 'CHANGELOG.md');
  fs.writeFileSync(changelogPath, changelog);
  const notesOut = path.join(root, 'release-notes.md');
  return { root, stageDir, assetsDir, metaDir, changelogPath, notesOut, spec };
}

test('complete 6-platform signed release generates latest.json, release-notes.md, and SHA256SUMS.txt', () => {
  const fx = makeFixture({ signed: true });
  const warnings = [];
  const res = assembleRelease({
    version: SAMPLE_VERSION,
    tag: SAMPLE_TAG,
    stageDir: fx.stageDir,
    changelogPath: fx.changelogPath,
    notesOut: fx.notesOut,
    pubDate: SAMPLE_PUB_DATE,
    onWarning: (msg) => warnings.push(msg),
  });

  assert.equal(res.signed, true);
  assert.deepEqual(warnings, []);
  // 12 base + 2 macOS .app.tar.gz + 6 .sig + 1 latest.json = 21
  assert.equal(res.assetCount, 21);

  const notes = fs.readFileSync(fx.notesOut, 'utf8');
  assert.equal(notes, '### Added\n- Support cross-platform installers and standalone portable builds.\n');

  const manifest = JSON.parse(fs.readFileSync(path.join(fx.assetsDir, 'latest.json'), 'utf8'));
  assert.equal(manifest.version, SAMPLE_VERSION);
  assert.equal(manifest.pub_date, SAMPLE_PUB_DATE);
  assert.deepEqual(Object.keys(manifest.platforms), [...UPDATER_PLATFORMS]);
  for (const platform of UPDATER_PLATFORMS) {
    const assetName = fx.spec.updaterAssets[platform];
    assert.equal(
      manifest.platforms[platform].url,
      `https://github.com/lumeyore/zevan/releases/download/${SAMPLE_TAG}/${assetName}`,
    );
    assert.equal(manifest.platforms[platform].signature, `test-sig-${platform}`);
    assert.equal(manifest.platforms[platform].size, fs.statSync(path.join(fx.assetsDir, assetName)).size);
  }

  const sums = fs.readFileSync(path.join(fx.assetsDir, 'SHA256SUMS.txt'), 'utf8').trim().split('\n');
  assert.equal(sums.length, 21);
  const names = sums.map((line) => line.split('  ')[1]);
  assert.deepEqual(names, [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  for (const line of sums) {
    const [hex, name] = line.split('  ');
    const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(fx.assetsDir, name))).digest('hex');
    assert.equal(hex, actual, name);
  }
});

test('missing any installer or standalone portable asset blocks release', () => {
  const spec = expectedReleaseSpec(SAMPLE_VERSION);
  for (const required of [...spec.baseAssets, ...spec.signedOnlyAssets]) {
    const fx = makeFixture({ signed: true });
    fs.rmSync(path.join(fx.assetsDir, required));
    assert.throws(
      () =>
        assembleRelease({
          version: SAMPLE_VERSION,
          stageDir: fx.stageDir,
          changelogPath: fx.changelogPath,
          notesOut: fx.notesOut,
        }),
      new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      `missing ${required} must fail`,
    );
  }
});

test('forbidden zip archive, arch conflict, invalid naming, and manifest mismatch block release', () => {
  const cases = [
    {
      name: 'reject .zip portable archive',
      mutate: (fx) => fs.writeFileSync(path.join(fx.assetsDir, `Zevan_${SAMPLE_VERSION}_x64-portable.zip`), 'zip'),
      match: /Forbidden \.zip/,
    },
    {
      name: 'reject unarch-qualified macOS Zevan.app.tar.gz',
      mutate: (fx) => fs.writeFileSync(path.join(fx.assetsDir, 'Zevan.app.tar.gz'), 'tar'),
      match: /Unexpected \.tar\.gz/,
    },
    {
      name: 'reject extra conflicting arch installer',
      mutate: (fx) => fs.writeFileSync(path.join(fx.assetsDir, `Zevan_${SAMPLE_VERSION}_x86_64.dmg`), 'dmg'),
      match: /Unexpected or conflicting/,
    },
    {
      name: 'reject Windows updater URL pointing to portable exe',
      mutate: (fx) => {
        const metaPath = path.join(fx.metaDir, 'windows-x86_64.json');
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        meta.url = `https://github.com/lumeyore/zevan/releases/download/${SAMPLE_TAG}/Zevan_${SAMPLE_VERSION}_x64-portable.exe`;
        fs.writeFileSync(metaPath, JSON.stringify(meta));
      },
      match: /must not reference portable executable/,
    },
    {
      name: 'reject mismatched signature file and metadata',
      mutate: (fx) => {
        fs.writeFileSync(path.join(fx.assetsDir, `Zevan_${SAMPLE_VERSION}_amd64.AppImage.sig`), 'tampered-sig\n');
      },
      match: /signature content mismatch/i,
    },
    {
      name: 'reject mismatched file size and metadata',
      mutate: (fx) => {
        const metaPath = path.join(fx.metaDir, 'darwin-aarch64.json');
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        meta.size += 128;
        fs.writeFileSync(metaPath, JSON.stringify(meta));
      },
      match: /size mismatch/i,
    },
    {
      name: 'reject 0-byte corrupted artifact',
      mutate: (fx) => fs.writeFileSync(path.join(fx.assetsDir, `Zevan_${SAMPLE_VERSION}_arm64-portable.exe`), ''),
      match: /empty \(0 bytes\)/,
    },
  ];

  for (const tc of cases) {
    const fx = makeFixture({ signed: true });
    tc.mutate(fx);
    assert.throws(
      () =>
        assembleRelease({
          version: SAMPLE_VERSION,
          stageDir: fx.stageDir,
          changelogPath: fx.changelogPath,
          notesOut: fx.notesOut,
        }),
      tc.match,
      tc.name,
    );
  }
});

test('partial signatures (1-5 platforms or stray .sig) block release; fully unsigned skips latest.json', () => {
  for (const keepCount of [1, 2, 5]) {
    const fx = makeFixture({ signed: true });
    for (const platform of UPDATER_PLATFORMS.slice(keepCount)) {
      fs.rmSync(path.join(fx.metaDir, `${platform}.json`));
    }
    assert.throws(
      () =>
        assembleRelease({
          version: SAMPLE_VERSION,
          stageDir: fx.stageDir,
          changelogPath: fx.changelogPath,
          notesOut: fx.notesOut,
        }),
      /Incomplete updater signatures/,
      `partial ${keepCount}/6 must fail`,
    );
    assert.equal(fs.existsSync(path.join(fx.assetsDir, 'latest.json')), false);
  }

  const straySigFx = makeFixture({ signed: false });
  fs.writeFileSync(path.join(straySigFx.assetsDir, `Zevan_${SAMPLE_VERSION}_x64-setup.exe.sig`), 'orphan\n');
  assert.throws(
    () =>
      assembleRelease({
        version: SAMPLE_VERSION,
        stageDir: straySigFx.stageDir,
        changelogPath: straySigFx.changelogPath,
        notesOut: straySigFx.notesOut,
      }),
    /stray \.sig/,
  );

  const unsignedFx = makeFixture({ signed: false });
  const warnings = [];
  const res = assembleRelease({
    version: SAMPLE_VERSION,
    stageDir: unsignedFx.stageDir,
    changelogPath: unsignedFx.changelogPath,
    notesOut: unsignedFx.notesOut,
    onWarning: (msg) => warnings.push(msg),
  });
  assert.equal(res.signed, false);
  assert.equal(res.latestJsonPath, null);
  assert.equal(res.assetCount, 12);
  assert.equal(fs.existsSync(path.join(unsignedFx.assetsDir, 'latest.json')), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /skipping latest\.json/);
});

test('CHANGELOG.md extraction and CLI end-to-end argument validation', () => {
  const crlfLog = SAMPLE_CHANGELOG.replace(/\n/g, '\r\n');
  assert.equal(extractChangelogNotes(crlfLog, '0.2.0-rc0'), '### Added\n- Support cross-platform installers and standalone portable builds.');
  assert.equal(extractChangelogNotes(crlfLog, 'v0.1.0'), '### Added\n- Initial release.');
  assert.throws(() => extractChangelogNotes(crlfLog, '9.9.9'), /Missing CHANGELOG\.md section/);
  assert.throws(() => extractChangelogNotes('## [0.3.0]\n\n## [0.2.0]\n- ok\n', '0.3.0'), /Empty CHANGELOG\.md/);

  const parsed = parseCliArgs(['--version', '0.2.0-rc0', '--stage-dir', 'stage']);
  assert.equal(parsed.version, '0.2.0-rc0');
  assert.equal(parsed.stageDir, 'stage');
  assert.throws(() => parseCliArgs(['--unknown', 'x']), /Unknown option/);

  const fx = makeFixture({ signed: false });
  const cli = spawnSync(
    process.execPath,
    [
      SCRIPT,
      '--version',
      SAMPLE_VERSION,
      '--tag',
      SAMPLE_TAG,
      '--stage-dir',
      fx.stageDir,
      '--changelog',
      fx.changelogPath,
      '--notes-out',
      fx.notesOut,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Assembled unsigned release v0\.2\.0-rc0 \(12 assets\)/);
  assert.ok(fs.existsSync(path.join(fx.assetsDir, 'SHA256SUMS.txt')));
});

test('multi-platform icon headers, dimensions, and ICNS container structure are valid', () => {
  const iconsDir = path.join(REPO_ROOT, 'apps', 'zevan-desktop', 'icons');
  const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const readPngSize = (buf) => {
    assert.ok(buf.length >= 24 && buf.subarray(0, 8).equals(pngMagic), 'valid PNG signature');
    assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR');
    return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
  };

  for (const [file, expectedSize] of [
    ['32x32.png', 32],
    ['128x128.png', 128],
    ['128x128@2x.png', 256],
    ['icon.png', 512],
    ['tray.png', 32],
    ['tray-win-light.png', 32],
    ['tray-win-dark.png', 32],
  ]) {
    const buf = fs.readFileSync(path.join(iconsDir, file));
    assert.deepEqual(readPngSize(buf), [expectedSize, expectedSize], file);
  }

  const icns = fs.readFileSync(path.join(iconsDir, 'icon.icns'));
  assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns');
  assert.equal(icns.readUInt32BE(4), icns.length);

  const chunks = [];
  let offset = 8;
  while (offset < icns.length) {
    const type = icns.subarray(offset, offset + 4).toString('ascii');
    const len = icns.readUInt32BE(offset + 4);
    assert.ok(len > 8 && offset + len <= icns.length, `valid chunk length for ${type}`);
    const payload = icns.subarray(offset + 8, offset + len);
    chunks.push([type, ...readPngSize(payload)]);
    offset += len;
  }
  assert.equal(offset, icns.length);
  assert.deepEqual(chunks, [
    ['icp4', 16, 16],
    ['icp5', 32, 32],
    ['icp6', 64, 64],
    ['ic07', 128, 128],
    ['ic08', 256, 256],
    ['ic09', 512, 512],
  ]);
});

test('tauri.conf.json and platform bundle configs have valid metadata', () => {
  const desktopDir = path.join(REPO_ROOT, 'apps', 'zevan-desktop');
  const conf = JSON.parse(fs.readFileSync(path.join(desktopDir, 'tauri.conf.json'), 'utf8'));
  const bundle = conf.bundle;

  assert.equal(bundle.active, true);
  assert.equal(bundle.targets, 'all');
  assert.equal(bundle.category, 'DeveloperTool');
  assert.ok(typeof bundle.shortDescription === 'string' && bundle.shortDescription.length > 0);
  assert.equal(bundle.macOS?.minimumSystemVersion, '11.0');
  assert.ok(bundle.linux?.deb && bundle.linux?.rpm && bundle.linux?.appimage);

  for (const requiredIcon of [
    'icons/32x32.png',
    'icons/128x128.png',
    'icons/128x128@2x.png',
    'icons/icon.icns',
    'icons/icon.ico',
    'icons/icon.png',
  ]) {
    assert.ok(bundle.icon.includes(requiredIcon), `missing bundle.icon entry ${requiredIcon}`);
    assert.ok(fs.existsSync(path.join(desktopDir, requiredIcon)), `missing icon file ${requiredIcon}`);
  }

  for (const [file, expectedTargets] of [
    ['tauri.windows.conf.json', ['nsis']],
    ['tauri.macos.conf.json', ['app', 'dmg']],
    ['tauri.linux.conf.json', ['deb', 'rpm', 'appimage']],
  ]) {
    const plat = JSON.parse(fs.readFileSync(path.join(desktopDir, file), 'utf8'));
    assert.deepEqual(plat.bundle?.targets, expectedTargets, file);
  }
});

test('Windows NSIS installer follows system display language across all 8 locales without selector dialogs', () => {
  const desktopDir = path.join(REPO_ROOT, 'apps', 'zevan-desktop');
  const winConf = JSON.parse(fs.readFileSync(path.join(desktopDir, 'tauri.windows.conf.json'), 'utf8'));
  const nsis = winConf.bundle?.windows?.nsis;
  const expectedLanguages = [
    'English',
    'SimpChinese',
    'TradChinese',
    'Japanese',
    'Korean',
    'German',
    'French',
    'Spanish',
  ];

  assert.equal(nsis?.displayLanguageSelector, false);
  assert.deepEqual(nsis?.languages, expectedLanguages);
  assert.equal(nsis?.installerHooks, './nsis/hooks.nsh');

  const hooksBytes = fs.readFileSync(path.join(desktopDir, 'nsis', 'hooks.nsh'));
  assert.ok(
    hooksBytes[0] === 0xef && hooksBytes[1] === 0xbb && hooksBytes[2] === 0xbf,
    'hooks.nsh must be UTF-8 with BOM',
  );
  const hooksText = hooksBytes.toString('utf8');
  assert.equal(hooksText.includes('\r'), false, 'hooks.nsh must use LF line endings');
  assert.equal(hooksText.includes('$LANGUAGE = 2052'), false, 'hooks.nsh must use LangString instead of LCID branches');
  assert.ok(hooksText.includes('$(ZevanAddCliToPath)'), 'hooks.nsh must reference $(ZevanAddCliToPath)');
  assert.ok(
    hooksText.includes('!macroundef MUI_UNGETLANGUAGE') && hooksText.includes('"${DISPLAYLANGUAGESELECTOR}" == "true"'),
    'hooks.nsh must guard MUI_UNGETLANGUAGE behind DISPLAYLANGUAGESELECTOR',
  );

  for (const lang of expectedLanguages) {
    const macroName = `LANG_${lang.toUpperCase()}`;
    assert.match(hooksText, new RegExp(`^!define /ifndef ${macroName} \\d+$`, 'm'), `missing ${macroName} define`);
    assert.match(
      hooksText,
      new RegExp(`^LangString ZevanAddCliToPath \\$\\{${macroName}\\} "[^"]+"$`, 'm'),
      `missing ${macroName} ZevanAddCliToPath translation`,
    );
  }

  const releaseYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.equal(releaseYml.includes('displayLanguageSelector'), false, 'release.yml must not override displayLanguageSelector');
  assert.equal(releaseYml.includes('languages ='), false, 'release.yml must not override nsis languages');
});
