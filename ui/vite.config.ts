import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import ts from 'typescript';
import { defineConfig, type Plugin, transformWithEsbuild } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Restore empty `dist/.gitkeep` after build
 * Keeps `ui/dist` present for `rust-embed` and Tauri asset resolution
 */
function preserveDistGitkeep(): Plugin {
  return {
    name: 'preserve-dist-gitkeep',
    apply: 'build',
    async closeBundle() {
      const distDir = path.resolve(__dirname, 'dist');
      mkdirSync(distDir, { recursive: true });
      writeFileSync(path.join(distDir, '.gitkeep'), '', 'utf8');
      const bootPath = path.join(distDir, 'theme-boot.js');
      try {
        const res = await transformWithEsbuild(readFileSync(bootPath, 'utf8'), bootPath, {
          minify: true,
        });
        writeFileSync(bootPath, res.code, 'utf8');
      } catch (err) {
        console.error('[preserve-dist-gitkeep] Failed to minify theme-boot.js:', err);
        throw err;
      }
    },
  };
}

const VALID_PHOSPHOR_WEIGHTS = new Set(['thin', 'light', 'regular', 'bold', 'fill', 'duotone']);
const FALLBACK_PHOSPHOR_WEIGHTS = new Set(['regular']);
// Allowed weights for Phosphor icons passed across components (currently none; sidebar uses custom dual-state SVGs)
export const CROSS_FILE_ICON_WEIGHTS: Record<string, readonly string[]> = {};

/** Recursively collect frontend TS/TSX source files, excluding tests */
function collectUiSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'test-utils') continue;
      files.push(...collectUiSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.includes('.test.')) {
      files.push(full);
    }
  }
  return files;
}

/** Read JSX opening tag attributes while skipping `>` inside braced expressions */
function extractJsxTagAttrs(source: string, tagStartAfterName: number): string | null {
  let braceDepth = 0;
  let quote: string | null = null;
  for (let i = tagStartAfterName; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (ch === '>' && braceDepth === 0) {
      return source.slice(tagStartAfterName, i);
    }
  }
  return null;
}

/** Extract Phosphor icon weights used in a single JSX attribute slice */
function extractWeightsFromJsxAttrs(attrs: string): string[] {
  const staticMatch = /\bweight\s*=\s*(?:"([a-z]+)"|'([a-z]+)')/.exec(attrs);
  if (staticMatch) {
    const w = staticMatch[1] || staticMatch[2];
    return VALID_PHOSPHOR_WEIGHTS.has(w) ? [w] : ['regular'];
  }
  const exprStart = /\bweight\s*=\s*\{/.exec(attrs);
  if (!exprStart) {
    return ['regular'];
  }
  let depth = 1;
  let idx = exprStart.index + exprStart[0].length;
  const start = idx;
  while (idx < attrs.length && depth > 0) {
    const ch = attrs[idx];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    idx += 1;
  }
  const expr = attrs.slice(start, Math.max(start, idx - 1));
  const found: string[] = [];
  const litRe = /['"]([a-z]+)['"]/g;
  let m: RegExpExecArray | null = litRe.exec(expr);
  while (m !== null) {
    if (VALID_PHOSPHOR_WEIGHTS.has(m[1])) {
      found.push(m[1]);
    }
    m = litRe.exec(expr);
  }
  return found.length > 0 ? found : ['regular', 'bold', 'fill'];
}

/** Scan source files to build the exact set of Phosphor weights used per icon */
export function scanUsedPhosphorWeights(srcDir: string): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  const addWeight = (iconName: string, weight: string) => {
    let set = result.get(iconName);
    if (!set) {
      set = new Set<string>();
      result.set(iconName, set);
    }
    set.add(weight);
  };

  for (const [iconName, extraWeights] of Object.entries(CROSS_FILE_ICON_WEIGHTS)) {
    for (const w of extraWeights) {
      addWeight(iconName, w);
    }
  }

  const importRe = /import\s*\{([^}]+)\}\s*from\s*['"]@phosphor-icons\/react['"]/g;
  for (const filePath of collectUiSourceFiles(srcDir)) {
    const source = readFileSync(filePath, 'utf8');
    const localToOrig = new Map<string, string>();
    importRe.lastIndex = 0;
    let impMatch: RegExpExecArray | null = importRe.exec(source);
    while (impMatch !== null) {
      for (const rawPart of impMatch[1].split(',')) {
        const part = rawPart.trim();
        if (!part || part.startsWith('type ')) continue;
        const aliasMatch = /^(\w+)\s+as\s+(\w+)$/.exec(part);
        const orig = aliasMatch ? aliasMatch[1] : part;
        const local = aliasMatch ? aliasMatch[2] : part;
        localToOrig.set(local, orig);
      }
      impMatch = importRe.exec(source);
    }
    if (localToOrig.size === 0) continue;

    // Collect weights rendered via dynamic icon variables in the same file (e.g. <Icon weight={...} /> / <Glyph ... />)
    const dynamicTagWeights = new Set<string>();
    const dynTagRe = /<(Icon|Glyph|IconComp|IconComponent)\b(?=[\s/>])/g;
    let dynMatch: RegExpExecArray | null = dynTagRe.exec(source);
    while (dynMatch !== null) {
      const attrs = extractJsxTagAttrs(source, dynMatch.index + dynMatch[0].length);
      if (attrs !== null) {
        for (const w of extractWeightsFromJsxAttrs(attrs)) {
          dynamicTagWeights.add(w);
        }
      }
      dynMatch = dynTagRe.exec(source);
    }

    const sourceWithoutImports = source.replace(importRe, '');
    for (const [local, orig] of localToOrig) {
      const jsxRe = new RegExp(`<${local}\\b(?=[\\s/>])`, 'g');
      let jsxHits = 0;
      let jm: RegExpExecArray | null = jsxRe.exec(source);
      while (jm !== null) {
        const attrs = extractJsxTagAttrs(source, jm.index + jm[0].length);
        if (attrs !== null) {
          jsxHits += 1;
          for (const w of extractWeightsFromJsxAttrs(attrs)) {
            addWeight(orig, w);
          }
        }
        jm = jsxRe.exec(source);
      }

      const valueRefRe = new RegExp(`(?<!<)\\b${local}\\b`);
      if (jsxHits === 0 || valueRefRe.test(sourceWithoutImports)) {
        if (dynamicTagWeights.size > 0) {
          for (const w of dynamicTagWeights) {
            addWeight(orig, w);
          }
        } else {
          addWeight(orig, 'regular');
        }
      }
    }
  }

  return result;
}

/** Prune unused Phosphor icon weight definitions based on source usage */
function pruneUnusedPhosphorWeights(): Plugin {
  let usedWeights = new Map<string, Set<string>>();
  return {
    name: 'prune-unused-phosphor-weights',
    apply: 'build',
    buildStart() {
      usedWeights = scanUsedPhosphorWeights(path.resolve(__dirname, 'src'));
    },
    transform(code, id) {
      const normalized = id.replaceAll('\\', '/');
      const defMatch = /\/@phosphor-icons\/react\/dist\/defs\/([A-Za-z0-9_]+)\.es\.js$/.exec(
        normalized,
      );
      if (!defMatch) {
        return null;
      }
      const iconName = defMatch[1];
      const allowedWeights = usedWeights.get(iconName) ?? FALLBACK_PHOSPHOR_WEIGHTS;
      const lines = code.split(/\r?\n/);
      const out: string[] = [];
      let i = 0;
      while (i < lines.length) {
        if (lines[i] === '  [' && i + 1 < lines.length) {
          const weightMatch = /^\s+"([a-z]+)",$/.exec(lines[i + 1]);
          let end = i + 1;
          while (end < lines.length && lines[end] !== '  ],' && lines[end] !== '  ]') {
            end += 1;
          }
          if (weightMatch && end < lines.length) {
            if (allowedWeights.has(weightMatch[1])) {
              for (let k = i; k < end; k += 1) {
                out.push(lines[k]);
              }
              out.push('  ],');
            }
            i = end + 1;
            continue;
          }
        }
        out.push(lines[i]);
        i += 1;
      }
      return { code: out.join('\n'), map: null };
    },
  };
}

const BUNDLED_LOCALES = ['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'de', 'fr', 'es'];

/** Evaluates a pure TypeScript locale directory into a static JSON asset at build time */
function evaluateLocaleBundleModule(entryAbs: string, srcRoot: string): unknown {
  const cache = new Map<string, Record<string, unknown>>();
  const context = vm.createContext();
  const loadTs = (fileAbs: string): Record<string, unknown> => {
    const cached = cache.get(fileAbs);
    if (cached) return cached;
    const source = readFileSync(fileAbs, 'utf8');
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
      fileName: fileAbs,
    });
    const mod: { exports: Record<string, unknown> } = { exports: {} };
    cache.set(fileAbs, mod.exports);
    const localRequire = (spec: string): unknown => {
      let resolved = spec.startsWith('@/')
        ? path.resolve(srcRoot, spec.slice(2))
        : path.resolve(path.dirname(fileAbs), spec);
      if (!resolved.endsWith('.ts')) resolved += '.ts';
      return loadTs(resolved);
    };
    vm.compileFunction(transpiled.outputText, ['exports', 'module', 'require'], {
      parsingContext: context,
    })(mod.exports, mod, localRequire);
    cache.set(fileAbs, mod.exports);
    return mod.exports;
  };
  const exportsObj = loadTs(entryAbs);
  return exportsObj.default ?? exportsObj;
}

/** Emit 8 locale dictionaries as immutable JSON assets instead of JS chunks */
export function externalizeLocaleBundles(): Plugin {
  const srcRoot = path.resolve(__dirname, 'src');
  return {
    name: 'externalize-locale-bundles',
    apply: 'build',
    load(id) {
      if (
        id.split('?')[0].replaceAll('\\', '/') !==
        path.join(srcRoot, 'locales/bundle-source.ts').replaceAll('\\', '/')
      )
        return null;
      const entries = BUNDLED_LOCALES.map((locale) => {
        const bundle = evaluateLocaleBundleModule(
          path.join(srcRoot, 'locales', locale, 'index.ts'),
          srcRoot,
        );
        const refId = this.emitFile({
          type: 'asset',
          name: `locale-${locale}.json`,
          source: JSON.stringify(bundle),
        });
        return `${JSON.stringify(locale)}: import.meta.ROLLUP_FILE_URL_${refId}`;
      });
      return {
        code: `import { fetchLocaleJson } from '@/lib/api';
const urls = { ${entries.join(', ')} };
export const loadBundledLocale = (locale) => fetchLocaleJson(urls[locale]);`,
        map: null,
      };
    },
  };
}

export default defineConfig({
  base: '/ui/',
  plugins: [
    react(),
    tailwindcss(),
    pruneUnusedPhosphorWeights(),
    externalizeLocaleBundles(),
    preserveDistGitkeep(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  esbuild: {
    legalComments: 'none',
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    modulePreload: {
      resolveDependencies: (_filename, dependencies, { hostType }) =>
        hostType === 'js'
          ? dependencies.filter((dependency) => !/\/(?:react|ui)-vendor-/.test(dependency))
          : dependencies,
    },
    rollupOptions: {
      output: {
        hoistTransitiveImports: false,
        manualChunks(id) {
          const norm = id.replace(/\\/g, '/');
          if (!norm.includes('/node_modules/')) return undefined;
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(norm)) {
            return 'react-vendor';
          }
          if (
            /\/node_modules\/(?:motion|motion-dom|motion-utils|framer-motion)\//.test(norm) ||
            norm.includes('/node_modules/@radix-ui/') ||
            norm.includes('/node_modules/@floating-ui/') ||
            norm.includes('/node_modules/@phosphor-icons/react/') ||
            /\/node_modules\/(?:tailwind-merge|class-variance-authority)\//.test(norm)
          ) {
            return 'ui-vendor';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:18765',
      '/health': 'http://127.0.0.1:18765',
      '/gateway': 'http://127.0.0.1:18765',
    },
  },
});
