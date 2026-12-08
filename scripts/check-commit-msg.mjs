#!/usr/bin/env node
/**
 * Git commit-msg validator aligned with the commit guidelines in docs/CONTRIBUTING.md
 *
 * Rules
 * - Allow Git-generated Merge / Revert / fixup! / squash! / amend! commits automatically
 * - Require Conventional Commits format `<type>: <subject>` with optional `<scope>` and `!`
 * - Restrict `<type>` to feat / fix / refactor / docs / test / chore / perf / build / ci
 * - `<subject>` summarizes the change in any language, 4-100 chars, without trailing punctuation
 */

import fs from 'node:fs';

const ALLOWED_TYPES = [
  'feat',
  'fix',
  'refactor',
  'docs',
  'test',
  'chore',
  'perf',
  'build',
  'ci',
];

const AUTO_BYPASS_PATTERNS = [
  /^Merge\b/,
  /^Revert\s+"/,
  /^(?:fixup|squash|amend)!\s+/,
];

const HEADER_PATTERN = new RegExp(
  `^(${ALLOWED_TYPES.join('|')})(?:\\(([a-z0-9][a-z0-9_-]*)\\))?(!)?:\\s+(.+)$`,
);

function fail(reason, header) {
  console.error('');
  console.error('✖ Commit message failed validation (see commit guidelines in docs/CONTRIBUTING.md)');
  console.error(`  Reason: ${reason}`);
  if (header) {
    console.error(`  Header: ${header}`);
  }
  console.error('');
  console.error('  Expected format: <type>: <subject>, optional <scope> as <type>(<scope>): <subject>');
  console.error(`  Allowed types: ${ALLOWED_TYPES.join(' | ')}`);
  console.error('  Suggested scopes: core | import | desktop | ui | docs | ci (omit for cross-module changes)');
  console.error('');
  console.error('  Valid examples:');
  console.error('    feat(core): support paginated call log queries by project and status');
  console.error('    fix(ui): restore dist/.gitkeep after build to keep the worktree clean');
  console.error('    ci: add cross-platform Windows and Linux GitHub Actions checks');
  console.error('');
  process.exit(1);
}

const msgFile = process.argv[2];
if (!msgFile) {
  fail('Commit message file path argument is missing', '');
}

let rawContent = '';
try {
  rawContent = fs.readFileSync(msgFile, 'utf8');
} catch (err) {
  const detail = err instanceof Error ? err.message : String(err);
  fail(`Unable to read commit message file (${detail})`, '');
}

// Strip BOM and extract the first non-comment, non-empty commit header line
const lines = rawContent
  .replace(/^\uFEFF/, '')
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.length > 0 && !line.startsWith('#'));

if (lines.length === 0) {
  fail('Commit message cannot be empty', '');
}

const header = lines[0];

if (AUTO_BYPASS_PATTERNS.some((pattern) => pattern.test(header))) {
  process.exit(0);
}

const match = HEADER_PATTERN.exec(header);
if (!match) {
  fail(
    'Header must follow Conventional Commits (`<type>: <subject>`, optional `<scope>`, lowercase type/scope, single space after colon)',
    header,
  );
}

const subject = match[4].trim();

const subjectLen = Array.from(subject).length;
if (subjectLen < 4 || subjectLen > 100) {
  fail(`\`<subject>\` length must be 4-100 characters (got ${subjectLen})`, header);
}

if (/[。.!！]$/.test(subject)) {
  fail('`<subject>` must not end with a period or exclamation mark', header);
}

process.exit(0);
