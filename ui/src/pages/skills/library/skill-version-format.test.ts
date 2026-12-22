import { describe, expect, it } from 'vitest';
import type { TranslateFn } from '@/lib/i18n';
import { interpolateTemplate, type ResolvedLanguage } from '@/lib/locale-core';
import deBundle from '@/locales/de';
import { enBundle } from '@/locales/en';
import esBundle from '@/locales/es';
import frBundle from '@/locales/fr';
import jaBundle from '@/locales/ja';
import koBundle from '@/locales/ko';
import type { LocaleBundle, MessageKey } from '@/locales/types';
import zhCnBundle from '@/locales/zh-CN';
import zhTwBundle from '@/locales/zh-TW';
import {
  formatSkillVersionNote,
  formatSkillVersionTrigger,
  localizeVersionSource,
} from './skill-version-format';

const ALL_BUNDLES: Record<ResolvedLanguage, LocaleBundle> = {
  en: enBundle,
  'zh-CN': zhCnBundle,
  'zh-TW': zhTwBundle,
  ja: jaBundle,
  ko: koBundle,
  de: deBundle,
  fr: frBundle,
  es: esBundle,
};

const ALL_LOCALES = Object.keys(ALL_BUNDLES) as ResolvedLanguage[];

function makeTranslator(locale: ResolvedLanguage): TranslateFn {
  const bundle = ALL_BUNDLES[locale];
  return ((key: MessageKey, params?: Record<string, string | number>) => {
    const template = bundle.messages[key];
    return params ? interpolateTemplate(template, params, locale) : template;
  }) as TranslateFn;
}

describe('skill-version-format', () => {
  it('renders localized restore trigger labels across all 8 locales including legacy edit rows', () => {
    const expectedRestoreLabels: Record<ResolvedLanguage, string> = {
      'zh-CN': '恢复版本',
      'zh-TW': '還原版本',
      en: 'Restored version',
      ja: 'バージョン復元',
      ko: '버전 복원',
      de: 'Version wiederhergestellt',
      fr: 'Version restaurée',
      es: 'Versión restaurada',
    };

    for (const locale of ALL_LOCALES) {
      const t = makeTranslator(locale);
      const expected = expectedRestoreLabels[locale];
      expect(
        formatSkillVersionTrigger({ trigger: 'restore', note: 'Restored v1' }, t),
        locale,
      ).toBe(expected);
      expect(
        formatSkillVersionTrigger({ trigger: 'edit', note: 'Restored v12' }, t),
        `${locale}:legacy`,
      ).toBe(expected);
      expect(
        formatSkillVersionTrigger({ trigger: 'edit', note: 'Edited SKILL.md' }, t),
        `${locale}:edit`,
      ).toBe(ALL_BUNDLES[locale].messages['skills.detail.versionTriggerEdit']);
      expect(formatSkillVersionTrigger({ trigger: 'custom_trigger', note: null }, t)).toBe(
        'custom_trigger',
      );
    }
  });

  it('localizes all backend system version note patterns across all 8 locales without leaking English', () => {
    const systemNotes: ReadonlyArray<{ raw: string; expectedSubstring?: string }> = [
      { raw: 'Restored v1', expectedSubstring: 'v1' },
      { raw: 'Backup before restoring v3', expectedSubstring: 'v3' },
      { raw: 'Edited SKILL.md', expectedSubstring: 'SKILL.md' },
      { raw: 'Created references/guide.md', expectedSubstring: 'references/guide.md' },
      { raw: 'Deleted obsolete.txt', expectedSubstring: 'obsolete.txt' },
      { raw: 'Adopted from Shared Directory' },
      { raw: 'Adopted from Claude Code', expectedSubstring: 'Claude Code' },
      { raw: 'Imported from git' },
      { raw: 'Imported from local' },
      { raw: 'Imported from archive' },
      { raw: 'Kept separate from Shared Directory' },
      { raw: 'Backup before writeback from Cursor', expectedSubstring: 'Cursor' },
      { raw: 'Writeback from Cursor', expectedSubstring: 'Cursor' },
      { raw: 'overwrite_backup:shared' },
      { raw: 'overwrite_backup:claude-code', expectedSubstring: 'Claude Code' },
      { raw: 'overwrite_backup:project:demo-app:codex', expectedSubstring: 'demo-app (Codex)' },
      { raw: 'Initial import' },
      { raw: 'Created blank skill' },
      { raw: 'Backup before upstream Git pull' },
      { raw: 'Upstream update' },
      { raw: 'Backup before archive restore overwrite' },
      { raw: 'Backup import overwrite' },
      { raw: 'Restored from backup' },
      { raw: 'Install built-in zevan-cli skill', expectedSubstring: 'zevan-cli' },
    ];

    for (const locale of ALL_LOCALES) {
      const t = makeTranslator(locale);
      const sharedLabel = ALL_BUNDLES[locale].messages['skills.common.sharedDir'];

      for (const { raw, expectedSubstring } of systemNotes) {
        const formatted = formatSkillVersionNote(raw, t);
        expect(formatted, `${locale}:${raw}`).toBeTruthy();
        if (expectedSubstring) {
          expect(formatted, `${locale}:${raw}`).toContain(expectedSubstring);
        }
        if (raw.includes('Shared Directory') || raw === 'overwrite_backup:shared') {
          expect(formatted, `${locale}:${raw}`).toContain(sharedLabel);
          expect(formatted, `${locale}:${raw}`).not.toContain('Shared Directory');
        }
        if (locale !== 'en') {
          expect(formatted, `${locale}:${raw} leaked raw English`).not.toBe(raw);
        }
      }
    }

    const zhT = makeTranslator('zh-CN');
    expect(formatSkillVersionNote('Adopted from Shared Directory', zhT)).toBe('导入自 通用目录');
    expect(formatSkillVersionNote('Edited SKILL.md', zhT)).toBe('编辑了 SKILL.md');
    expect(formatSkillVersionNote('Backup before restoring v1', zhT)).toBe('恢复 v1 前自动保留');
    expect(formatSkillVersionNote('Restored v1', zhT)).toBe('恢复自 v1');
    expect(formatSkillVersionNote('Created blank skill', zhT)).toBe('新建空白技能');
    expect(formatSkillVersionNote('Imported from git', zhT)).toBe('从 Git 仓库 导入');
  });

  it('preserves unknown custom notes untouched and handles empty values', () => {
    const zhT = makeTranslator('zh-CN');
    expect(formatSkillVersionNote('Manual checkpoint before release', zhT)).toBe(
      'Manual checkpoint before release',
    );
    expect(formatSkillVersionNote('', zhT)).toBeNull();
    expect(formatSkillVersionNote('   ', zhT)).toBeNull();
    expect(formatSkillVersionNote(null, zhT)).toBeNull();
    expect(formatSkillVersionNote(undefined, zhT)).toBeNull();
    expect(localizeVersionSource('Shared Directory', zhT)).toBe('通用目录');
    expect(localizeVersionSource('roo-code', zhT)).toBe('Roo Code');
  });
});
