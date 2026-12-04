#!/usr/bin/env node
/**
 * Git commit-msg 校验脚本，与 docs/CONTRIBUTING.md 提交信息规范对齐
 *
 * 规则说明
 * - 自动放行 Git 自动生成的 Merge / Revert / fixup! / squash! / amend! 提交
 * - 强制要求 Conventional Commits 格式 `<type>: <subject>`，`<scope>` 与 `!` 可选
 * - `<type>` 限于 feat / fix / refactor / docs / test / chore / perf / build / ci
 * - `<subject>` 简要说明改动，不限制语言，4–100 字符且末尾无标点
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
  console.error('✖ 提交信息未通过规范校验（见 docs/CONTRIBUTING.md「提交信息规范」）');
  console.error(`  原因：${reason}`);
  if (header) {
    console.error(`  当前标题：${header}`);
  }
  console.error('');
  console.error('  期望格式：<type>: <改动说明>，<scope> 可选，如 <type>(<scope>): <改动说明>');
  console.error(`  允许 type：${ALLOWED_TYPES.join(' | ')}`);
  console.error('  推荐 scope：core | import | desktop | ui | docs | ci，跨模块改动直接省略');
  console.error('');
  console.error('  合规示例：');
  console.error('    feat(core): 支持调用日志按项目与状态组合分页查询');
  console.error('    fix(ui): restore dist/.gitkeep after build to keep the worktree clean');
  console.error('    ci: 新增 Windows 与 Linux 跨平台 GitHub Actions 校验');
  console.error('');
  process.exit(1);
}

const msgFile = process.argv[2];
if (!msgFile) {
  fail('未提供提交信息文件路径参数', '');
}

let rawContent = '';
try {
  rawContent = fs.readFileSync(msgFile, 'utf8');
} catch (err) {
  const detail = err instanceof Error ? err.message : String(err);
  fail(`无法读取提交信息文件（${detail}）`, '');
}

// 去除 BOM 并提取首条非注释、非空白的提交标题行
const lines = rawContent
  .replace(/^\uFEFF/, '')
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.length > 0 && !line.startsWith('#'));

if (lines.length === 0) {
  fail('提交信息不能为空', '');
}

const header = lines[0];

if (AUTO_BYPASS_PATTERNS.some((pattern) => pattern.test(header))) {
  process.exit(0);
}

const match = HEADER_PATTERN.exec(header);
if (!match) {
  fail(
    '标题不符合 Conventional Commits 格式，需为 `<type>: <subject>`，可选 `<scope>`，英文冒号后保留单个空格，type/scope 须为小写',
    header,
  );
}

const subject = match[4].trim();

const subjectLen = Array.from(subject).length;
if (subjectLen < 4 || subjectLen > 100) {
  fail(`\`<subject>\` 长度需在 4–100 个字符之间（当前 ${subjectLen} 个字符）`, header);
}

if (/[。.!！]$/.test(subject)) {
  fail('`<subject>` 末尾不要添加句号或感叹号', header);
}

process.exit(0);
