import { describe, expect, it } from 'vitest';
import type { TranslateFn } from '@/lib/i18n';
import { interpolateTemplate } from '@/lib/locale-core';
import {
  doesClientReadGlobalUniversal,
  formatDirLinkAliasHint,
  formatGitInspectFallbackReason,
  formatInstallConflictDialog,
  formatInstallFallbackReason,
  formatScopeConflictHint,
  formatSecurityWarning,
  formatShadowWarningHint,
  isSafeManagedDirPath,
  summarizeInstallFallbackReasons,
} from '@/lib/skill-boundary';
import { enBundle } from '@/locales/en';
import type { MessageKey } from '@/locales/types';
import zhCnBundle from '@/locales/zh-CN';

function createTranslator(messages: Record<MessageKey, string>): TranslateFn {
  return (key, params) => interpolateTemplate(messages[key], params);
}

describe('skill-boundary helpers', () => {
  const tEn = createTranslator(enBundle.messages);
  const tZh = createTranslator(zhCnBundle.messages);

  it('falls back to readsShared when readsGlobalUniversal is omitted', () => {
    expect(doesClientReadGlobalUniversal({ readsShared: true, readsGlobalUniversal: false })).toBe(
      false,
    );
    expect(doesClientReadGlobalUniversal({ readsShared: false, readsGlobalUniversal: true })).toBe(
      true,
    );
    expect(doesClientReadGlobalUniversal({ readsShared: true })).toBe(true);
  });

  it('formats fallbackReason codes without leaking raw enum identifiers', () => {
    const winMsg = formatInstallFallbackReason('windows_junction_incompatible', tZh);
    expect(winMsg).toContain('Windows');
    expect(winMsg).toContain('独立复制');
    expect(winMsg).not.toContain('windows_junction_incompatible');

    const wslMsg = formatInstallFallbackReason('wsl_path', tEn);
    expect(wslMsg).toContain('WSL');
    expect(wslMsg).not.toContain('wsl_path');

    const symMsg = formatInstallFallbackReason('symlink_unsupported', tEn);
    expect(symMsg).toContain('independent copy');
    expect(symMsg).not.toContain('symlink_unsupported');

    const unknownMsg = formatInstallFallbackReason('future_fs_reason', tEn);
    expect(unknownMsg).not.toContain('future_fs_reason');

    const summary = summarizeInstallFallbackReasons(
      ['antigravity: windows_junction_incompatible', 'other: windows_junction_incompatible'],
      tEn,
    );
    expect(summary).toContain('Developer Mode');
    expect(summary).not.toContain('antigravity');
  });

  it('formats scopeConflict and directory alias hints cleanly', () => {
    const userPref = formatScopeConflictHint({ scopePrecedence: 'user_over_project' }, tZh);
    expect(userPref).toContain('全局版本');
    expect(userPref).not.toContain('user_over_project');

    const projPref = formatScopeConflictHint({ scopePrecedence: 'project_over_user' }, tEn);
    expect(projPref).toContain('project version');
    expect(projPref).not.toContain('project_over_user');

    const sharedAlias = formatDirLinkAliasHint('shared', [], tEn);
    expect(sharedAlias).toContain('Shared Directory');

    const targetAlias = formatDirLinkAliasHint(
      'codex',
      [{ targetId: 'codex', displayName: 'Codex' }],
      tEn,
    );
    expect(targetAlias).toContain('Codex');

    const genericAlias = formatDirLinkAliasHint(null, [], tZh);
    expect(genericAlias).toContain('软链接');
  });

  it('maps all 8 security warning codes and falls back gracefully when unknown', () => {
    const codes = [
      'secret_leak',
      'risky_command',
      'symlink_escape',
      'dynamic_shell_preprocess',
      'frontmatter_hooks',
      'broad_allowed_tools',
      'invisible_unicode',
      'hidden_prompt_injection',
    ] as const;

    for (const code of codes) {
      const formattedEn = formatSecurityWarning(
        {
          code,
          category: code,
          filePath: 'SKILL.md',
          line: code === 'symlink_escape' ? 0 : 12,
          message: `raw-${code}`,
        },
        tEn,
      );
      expect(formattedEn.label).not.toBe(code);
      expect(formattedEn.hint).not.toContain(`raw-${code}`);
      expect(formattedEn.location).toBe(code === 'symlink_escape' ? 'SKILL.md' : 'SKILL.md:12');

      const formattedZh = formatSecurityWarning(
        {
          code,
          category: code,
          filePath: 'SKILL.md',
          line: 4,
          message: `raw-${code}`,
        },
        tZh,
      );
      expect(formattedZh.label).not.toBe(code);
      expect(formattedZh.hint.length).toBeGreaterThan(4);
    }

    const fallback = formatSecurityWarning(
      {
        code: 'unrecognized_code',
        category: 'custom',
        filePath: 'run.sh',
        line: 5,
        message: 'Custom backend message',
      },
      tEn,
    );
    expect(fallback).toEqual({
      label: 'custom',
      hint: 'Custom backend message',
      location: 'run.sh:5',
    });
  });

  it('rejects empty, roots, bare home, OS system dirs, and tilde hijacks in isSafeManagedDirPath', () => {
    for (const unsafe of [
      '',
      '   ',
      '/',
      '\\',
      'C:',
      'C:\\',
      'C:/',
      '~',
      '~/',
      '~\\',
      '$HOME',
      '%USERPROFILE%',
      'C:\\Windows',
      'C:\\Windows\\System32',
      '/etc',
      '/usr',
      '/System',
      '/Library',
      '/home/runner',
      'C:\\Users\\Public',
      '~/C:\\hijack',
      '~//etc/skills',
      '~/.agents/../../escape',
    ]) {
      expect(isSafeManagedDirPath(unsafe)).toBe(false);
    }

    for (const safe of [
      '~/.agents/skills',
      '~/.my-agent/skills',
      '~/Library/Application Support/Code/skills',
      '/tmp/mock-zevan/skills',
      '/home/runner/.claude/skills',
      'D:\\shared-skills',
      'C:\\Users\\Public\\.cursor\\skills',
    ]) {
      expect(isSafeManagedDirPath(safe)).toBe(true);
    }
  });

  it('maps Wave 2 security warning codes (binary_artifact, dangling_symlink) and shadow/conflict helpers without leaking raw codes', () => {
    const t = createTranslator(enBundle.messages);

    const binary = formatSecurityWarning(
      {
        code: 'binary_artifact',
        category: 'binary',
        filePath: 'bin/helper.so',
        line: 0,
        message: 'compiled shared library detected',
      },
      t,
    );
    expect(binary.label).toBe(enBundle.messages['skills.security.binaryArtifactLabel']);
    expect(binary.hint).toBe(enBundle.messages['skills.security.binaryArtifactHint']);
    expect(binary.location).toBe('bin/helper.so');

    const dangling = formatSecurityWarning(
      {
        code: 'dangling_symlink',
        category: 'symlink',
        filePath: 'scripts/link',
        line: 0,
        message: 'dangling link',
      },
      t,
    );
    expect(dangling.label).toBe(enBundle.messages['skills.security.danglingSymlinkLabel']);
    expect(dangling.hint).toBe(enBundle.messages['skills.security.danglingSymlinkHint']);

    expect(formatShadowWarningHint(t)).toBe(enBundle.messages['skills.shadowWarning.tip']);

    const gitBlocked = formatInstallConflictDialog(
      { targetPath: '/repo/.agents/skills/demo', existingFileCount: 2, gitTracked: true },
      'demo',
      t,
      'project',
    );
    expect(gitBlocked.hideConfirm).toBe(true);
    expect(gitBlocked.title).toBe(enBundle.messages['skills.library.conflictGitTrackedTitle']);
    expect(gitBlocked.description).toContain('/repo/.agents/skills/demo');

    const normalProject = formatInstallConflictDialog(
      { targetPath: '/repo/.agents/skills/demo', existingFileCount: 3, gitTracked: false },
      'demo',
      t,
      'project',
    );
    expect(normalProject.hideConfirm).toBe(false);
    expect(normalProject.confirmText).toBe(enBundle.messages['skills.project.conflictConfirm']);

    expect(formatGitInspectFallbackReason('git binary unavailable: exit 127', t)).toBe(
      enBundle.messages['skills.add.fallbackGitUnavailable'],
    );
    expect(formatGitInspectFallbackReason('git clone fallback: timeout', t)).toBe(
      enBundle.messages['skills.add.fallbackGitFailed'],
    );
    expect(formatGitInspectFallbackReason('https archive download requested', t)).toBe(
      enBundle.messages['skills.add.fallbackArchiveRequested'],
    );
  });
});
