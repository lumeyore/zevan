import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = path.resolve(import.meta.dirname, '..');

const CJK_UI_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/;
const HARDCODED_LOCALE_TAG_RE = /^(zh-CN|en-US)$/;

// Strict allowlist for non-UI files containing native language labels, CJK font names, or query aliases.
const CJK_FILE_ALLOWLIST = new Set<string>([
  'lib/locale-core.ts',
  'lib/call-query.ts',
  'lib/fonts.ts',
]);

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function isProductionSource(relPath: string): boolean {
  if (relPath.startsWith('locales/')) return false;
  if (relPath.startsWith('lib/generated/')) return false;
  if (relPath.startsWith('test-utils/')) return false;
  if (/\.test\.(ts|tsx)$/.test(relPath)) return false;
  return true;
}

function isLocaleSensitiveCall(node: ts.CallExpression | ts.NewExpression): boolean {
  const expr = node.expression;
  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text;
    if (prop === 'localeCompare' || /^toLocale/.test(prop)) {
      return true;
    }
    if (ts.isIdentifier(expr.expression) && expr.expression.text === 'Intl') {
      return true;
    }
  }
  return false;
}

describe('Zero hardcoded CJK UI strings and locale tags AST scan', () => {
  const prodFiles = walkSourceFiles(SRC_ROOT)
    .map((absPath) => ({
      absPath,
      relPath: path.relative(SRC_ROOT, absPath).replace(/\\/g, '/'),
    }))
    .filter(({ relPath }) => isProductionSource(relPath))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));

  it('scans a full set of production TypeScript/TSX source files', () => {
    expect(prodFiles.length).toBeGreaterThanOrEqual(70);
  });

  let violations: ReturnType<typeof scanSource>;
  const scan = () => (violations ??= scanSource(prodFiles));

  it('has zero hardcoded CJK strings or fullwidth punctuation outside locales and allowlist', () => {
    expect(scan().cjk).toEqual([]);
  });

  it('has zero hardcoded zh-CN or en-US locale arguments in Intl, toLocale*, or localeCompare', () => {
    expect(scan().localeTags).toEqual([]);
  });
});

function scanSource(files: readonly { absPath: string; relPath: string }[]) {
  const cjk: string[] = [];
  const localeTags: string[] = [];
  for (const { absPath, relPath } of files) {
    const content = fs.readFileSync(absPath, 'utf8');
    const checkCjk = !CJK_FILE_ALLOWLIST.has(relPath);
    const sf = ts.createSourceFile(
      absPath,
      content,
      ts.ScriptTarget.Latest,
      false,
      relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );

    const visit = (node: ts.Node) => {
      if (
        checkCjk &&
        (ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node) ||
          ts.isJsxText(node)) &&
        CJK_UI_RE.test(node.text)
      ) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        cjk.push(`${relPath}:${line + 1} => ${JSON.stringify(node.text.trim().slice(0, 80))}`);
      }
      if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && isLocaleSensitiveCall(node)) {
        for (const arg of node.arguments ?? []) {
          if (
            (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
            HARDCODED_LOCALE_TAG_RE.test(arg.text)
          ) {
            const { line } = sf.getLineAndCharacterOfPosition(arg.getStart(sf));
            localeTags.push(`${relPath}:${line + 1} => ${node.getText(sf).slice(0, 100)}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { cjk, localeTags };
}
