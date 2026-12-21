import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { expect, it, vi } from 'vitest';
import { externalizeLocaleBundles } from '../../vite.config';
import type { LocaleChunkLoader } from './loader';

it('retries a production ESM locale asset after HTTP 503 in the same module instance', async () => {
  const src = path.resolve(import.meta.dirname, '..');
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    resolve: { alias: { '@': src } },
    plugins: [externalizeLocaleBundles()],
    build: {
      write: false,
      minify: false,
      lib: {
        entry: path.join(src, 'locales/loader.ts'),
        formats: ['es'],
        fileName: () => 'loader.mjs',
      },
    },
  });
  if (!Array.isArray(output)) throw new Error('Expected a Vite library build');
  const files = output.flatMap((result) => result.output);
  const entry = files.find((file) => file.type === 'chunk' && file.isEntry);
  const asset = files.find(
    (file) => file.type === 'asset' && file.names.includes('locale-ja.json'),
  );
  if (entry?.type !== 'chunk' || asset?.type !== 'asset') throw new Error('Missing locale output');
  expect(
    files.filter((file) => file.type === 'asset' && file.fileName.endsWith('.json')),
  ).toHaveLength(8);
  expect(entry.dynamicImports).toEqual([]);
  for (const [locale, title, mcpTab] of [
    ['zh-CN', '自动备份', '我的服务'],
    ['zh-TW', '自動備份', '我的服務'],
  ]) {
    const dictionary = files.find(
      (file) => file.type === 'asset' && file.names.includes(`locale-${locale}.json`),
    );
    if (dictionary?.type !== 'asset') throw new Error('Missing settings locale');
    const parsed = JSON.parse(String(dictionary.source));
    expect(parsed.settingsV3['backup.sync.autoTitle']).toBe(title);
    expect(parsed.mcpV3.tabs.myServices).toBe(mcpTab);
  }

  const cwd = await mkdtemp(path.join(tmpdir(), 'zevan-locale-esm-'));
  try {
    const modulePath = path.join(cwd, 'loader.mjs');
    await writeFile(modulePath, entry.code);
    // Load the emitted ESM with Node's native loader inside the current process
    const module = createRequire(import.meta.url)(modulePath) as {
      loadLocaleBundle: LocaleChunkLoader;
      [Symbol.toStringTag]: string;
    };
    expect(module[Symbol.toStringTag]).toBe('Module');
    const { loadLocaleBundle } = module;
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(asset.source));
    vi.stubGlobal('fetch', fetch);
    await expect(loadLocaleBundle('ja')).rejects.toThrow('HTTP 503');
    const bundle = await loadLocaleBundle('ja');
    expect(bundle.messages['nav.skills']).toBe('\u30b9\u30ad\u30eb');
    expect(await loadLocaleBundle('ja')).toBe(bundle);
    expect(fetch).toHaveBeenCalledTimes(2);
    const assetUrl = new URL(asset.fileName, pathToFileURL(modulePath));
    for (const [url] of fetch.mock.calls) expect(url).toBe(assetUrl.href);
  } finally {
    vi.unstubAllGlobals();
    await rm(cwd, { recursive: true, force: true });
  }
});
