import { describe, expect, it } from 'vitest';
import type { TranslateFn } from '@/lib/i18n';
import type { ResolvedLanguage } from '@/lib/locale-core';
import { formatInstallFallbackReason, formatSecurityWarning } from '@/lib/skill-boundary';
import deBundle from '@/locales/de';
import { enBundle } from '@/locales/en';
import esBundle from '@/locales/es';
import frBundle from '@/locales/fr';
import jaBundle from '@/locales/ja';
import koBundle from '@/locales/ko';
import type { LocaleBundle, MessageKey } from '@/locales/types';
import zhCnBundle from '@/locales/zh-CN';
import zhTwBundle from '@/locales/zh-TW';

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

const DYNAMIC_FALLBACK_CASES: ReadonlyArray<{ code: string; key: MessageKey }> = [
  {
    code: 'windows_junction_incompatible',
    key: 'skills.fallback.windowsJunctionIncompatible',
  },
  { code: 'wsl_path', key: 'skills.fallback.wslPath' },
  { code: 'symlink_unsupported', key: 'skills.fallback.symlinkUnsupported' },
  { code: 'unmapped_reason', key: 'skills.fallback.generic' },
];

const DYNAMIC_SECURITY_CASES: ReadonlyArray<{
  code: string;
  labelKey: MessageKey;
  hintKey: MessageKey;
}> = [
  {
    code: 'secret_leak',
    labelKey: 'skills.security.secretLeakLabel',
    hintKey: 'skills.security.secretLeakHint',
  },
  {
    code: 'risky_command',
    labelKey: 'skills.security.riskyCommandLabel',
    hintKey: 'skills.security.riskyCommandHint',
  },
  {
    code: 'symlink_escape',
    labelKey: 'skills.security.symlinkEscapeLabel',
    hintKey: 'skills.security.symlinkEscapeHint',
  },
  {
    code: 'dynamic_shell_preprocess',
    labelKey: 'skills.security.dynamicShellPreprocessLabel',
    hintKey: 'skills.security.dynamicShellPreprocessHint',
  },
  {
    code: 'frontmatter_hooks',
    labelKey: 'skills.security.frontmatterHooksLabel',
    hintKey: 'skills.security.frontmatterHooksHint',
  },
  {
    code: 'broad_allowed_tools',
    labelKey: 'skills.security.broadAllowedToolsLabel',
    hintKey: 'skills.security.broadAllowedToolsHint',
  },
  {
    code: 'invisible_unicode',
    labelKey: 'skills.security.invisibleUnicodeLabel',
    hintKey: 'skills.security.invisibleUnicodeHint',
  },
  {
    code: 'hidden_prompt_injection',
    labelKey: 'skills.security.hiddenPromptInjectionLabel',
    hintKey: 'skills.security.hiddenPromptInjectionHint',
  },
  {
    code: 'binary_artifact',
    labelKey: 'skills.security.binaryArtifactLabel',
    hintKey: 'skills.security.binaryArtifactHint',
  },
  {
    code: 'dangling_symlink',
    labelKey: 'skills.security.danglingSymlinkLabel',
    hintKey: 'skills.security.danglingSymlinkHint',
  },
];

const REMOVED_DEAD_SKILL_KEYS: readonly string[] = [
  'skills.add.archiveDesc',
  'skills.add.archiveTitle',
  'skills.add.blankDisplayLabel',
  'skills.add.localDirDesc',
  'skills.add.localDirTitle',
  'skills.detail.externalReadOnlyHint',
  'skills.project.gitExcludeOff',
  'skills.project.gitExcludeOn',
  'skills.project.installAction',
  'skills.project.installModalEmpty',
  'skills.project.installModalGitNote',
  'skills.workspace.tabAllSkills',
  'skills.workspace.tabByClient',
  'skills.workspace.selectByClientBtn',
  'skills.workspace.locationCountOther',
  'skills.detail.overviewOpenFilesBtn',
  'skills.detail.overviewEditFileBtn',
  'skills.detail.tabOverview',
  'skills.projectInstall.title',
  'skills.projectInstall.empty',
  'skills.projectInstall.gitExcludeOn',
  'skills.projectInstall.gitExcludeOff',
  'skills.projectInstall.gitExcludeInfoAria',
  'skills.projectInstall.savedToast',
  'skills.workspace.dirBudgetWarningBadge',
  'skills.local.descriptionBudgetAria',
  'skills.local.descriptionBudgetExceededTip',
  'skills.local.descriptionBudgetExceededNoLimitTip',
  'clients.sharedDirectoryTitle',
  'clients.sharedDirectoryBadge',
  'skills.clients.sectionSubtitle',
  'skills.clients.addCustomBtn',
  'skills.clients.detectedCardTitle',
  'skills.clients.showAllToggle',
  'skills.clients.hideUndetectedToggle',
  'skills.clients.pathOverriddenBadge',
  'skills.clients.customBadge',
  'skills.clients.readsSharedBadge',
  'skills.clients.globalDirPrefix',
  'skills.clients.projectDirPrefix',
  'skills.clients.emptyDetected',
  'skills.clients.editDialogTitle',
  'skills.clients.customDialogTitle',
  'skills.clients.nameLabel',
  'skills.clients.namePlaceholder',
  'skills.clients.globalDirLabel',
  'skills.clients.globalDirPlaceholder',
  'skills.clients.projectRelLabel',
  'skills.clients.projectRelPlaceholder',
  'skills.clients.readsSharedLabel',
  'skills.clients.nameRequired',
  'skills.clients.globalDirRequired',
  'skills.clients.projectRelInvalid',
  'skills.clients.savedToast',
  'skills.clients.createdToast',
  'skills.clients.saveFailed',
  'skills.clients.deleteTitle',
  'skills.clients.deleteDesc',
  'skills.clients.deleteConfirm',
  'skills.clients.deletedToast',
  'skills.clients.deleteFailed',
  'skills.clients.deleteAria',
  'skills.local.statusImported',
  'skills.local.moreActionsAria',
  'skills.local.searchResultsTitle',
  'skills.local.manageCustomClients',
  'skills.local.filterAttention',
  'skills.local.badgeSameClientConflict',
  'skills.local.bulkClear',
  'skills.local.editPathTitle',
  'skills.local.editPathDesc',
  'skills.local.editPathGlobalPlaceholder',
  'skills.local.editPathDefaultHint',
  'skills.local.editPathProjectLabel',
  'skills.local.editPathProjectPlaceholder',
  'skills.local.editPathSave',
  'skills.local.editPathRequired',
  'skills.local.editPathSaved',
  'skills.local.sharedWithCommonBadge',
  'skills.local.duplicateInClients',
  'skills.library.scanLocalBtn',
  'skills.scan.title',
  'skills.scan.subtitle',
  'skills.scan.scanning',
  'skills.scan.emptyTitle',
  'skills.scan.emptyDesc',
  'skills.scan.conflictsHeader',
  'skills.scan.variantCountBadge',
  'skills.scan.showDiff',
  'skills.scan.hideDiff',
  'skills.scan.fileCountLabel',
  'skills.scan.strategyPick',
  'skills.scan.strategyKeepBoth',
  'skills.scan.strategySkip',
  'skills.scan.syncOthersLabel',
  'skills.scan.skipHint',
  'skills.scan.cleanHeader',
  'skills.scan.warningsTooltipAria',
  'skills.strip.allInstallTip',
  'skills.strip.allRemoveTip',
  'skills.strip.installedCopyTip',
  'skills.strip.viaSharedTip',
  'skills.strip.viaSharedSameDirTip',
  'skills.common.notInLibrary',
  'skills.common.browse',
  'skills.common.editPath',
  'skills.common.pathResetDone',
  'skills.detail.installToProject',
  'skills.add.commitBtn',
  'skills.add.moreOptions',
  'skills.targets.takeOverConfirmDesc',
  'skills.project.importToLibraryAction',
  'skills.workspace.dirMenuBtn',
  'skills.workspace.dirMenuAria',
  'skills.workspace.dirPathLabel',
  'skills.workspace.copyPathBtn',
  'skills.workspace.editPathBtn',
  'skills.workspace.clearSelectionBtn',
  'skills.workspace.dirLinkBadge',
  'skills.workspace.dirLinkDanglingBadge',
  'skills.workspace.dirLinkUnknownBadge',
];

function createStrictTranslator(bundle: LocaleBundle): TranslateFn {
  return ((key: MessageKey) => bundle.messages[key] ?? `__MISSING__:${key}`) as TranslateFn;
}

describe('Skills dynamic i18n keys regression across all 8 locales', () => {
  it('resolves all 4 dynamically assembled skills.fallback.* keys through formatInstallFallbackReason', () => {
    for (const locale of ALL_LOCALES) {
      const bundle = ALL_BUNDLES[locale];
      const t = createStrictTranslator(bundle);
      const genericText = formatInstallFallbackReason('unmapped_reason', t);
      expect(genericText, `${locale}:generic`).toBe(bundle.messages['skills.fallback.generic']);
      expect(genericText.trim().length, `${locale}:generic non-empty`).toBeGreaterThan(0);

      for (const { code, key } of DYNAMIC_FALLBACK_CASES) {
        const rendered = formatInstallFallbackReason(code, t);
        expect(rendered, `${locale}:${key}`).toBe(bundle.messages[key]);
        expect(rendered, `${locale}:${key} missing`).not.toContain('__MISSING__');
        expect(rendered, `${locale}:${key} raw code`).not.toContain(code);
        if (code !== 'unmapped_reason') {
          expect(rendered, `${locale}:${key} distinct from generic`).not.toBe(genericText);
        }
      }
    }
  });

  it('resolves all 20 dynamically assembled skills.security.* Label/Hint keys through formatSecurityWarning', () => {
    for (const locale of ALL_LOCALES) {
      const bundle = ALL_BUNDLES[locale];
      const t = createStrictTranslator(bundle);
      const unknownLabel = bundle.messages['skills.security.unknownLabel'];

      for (const { code, labelKey, hintKey } of DYNAMIC_SECURITY_CASES) {
        const rawFallbackMessage = `raw-message-${code}`;
        const formatted = formatSecurityWarning(
          {
            code,
            category: code,
            filePath: 'SKILL.md',
            line: 7,
            message: rawFallbackMessage,
          },
          t,
        );

        expect(formatted.label, `${locale}:${labelKey}`).toBe(bundle.messages[labelKey]);
        expect(formatted.hint, `${locale}:${hintKey}`).toBe(bundle.messages[hintKey]);
        expect(formatted.label, `${locale}:${labelKey} missing`).not.toContain('__MISSING__');
        expect(formatted.hint, `${locale}:${hintKey} missing`).not.toContain('__MISSING__');
        expect(formatted.label, `${locale}:${labelKey} fallback`).not.toBe(unknownLabel);
        expect(formatted.hint, `${locale}:${hintKey} raw message`).not.toBe(rawFallbackMessage);
        expect(formatted.location).toBe('SKILL.md:7');
      }
    }
  });

  it('keeps verified zero-reference legacy and removed workspace skill keys absent from all 8 locales', () => {
    for (const locale of ALL_LOCALES) {
      const messages = ALL_BUNDLES[locale].messages as Record<string, string>;
      for (const deadKey of REMOVED_DEAD_SKILL_KEYS) {
        expect(deadKey in messages, `${locale}:${deadKey}`).toBe(false);
      }
    }
  });

  it('retains restored dual-view, directory popover, and client-selection keys across all 8 locales', () => {
    const requiredKeys: readonly MessageKey[] = [
      'skills.library.viewList',
      'skills.library.viewGrid',
      'skills.local.adoptTitleBatch',
      'skills.local.selectUnimported',
      'skills.local.dirLinkDanglingTip',
      'skills.local.dirLinkUnknownTip',
      'skills.workspace.selectAllLabel',
      'skills.workspace.deselectAllLabel',
      'skills.local.allClients',
      'skills.local.statusFilterAria',
      'skills.local.bulkRemoveMultiClientTitle',
      'skills.local.bulkRemoveDescMultiManaged',
    ];
    for (const locale of ALL_LOCALES) {
      const messages = ALL_BUNDLES[locale].messages;
      for (const key of requiredKeys) {
        expect(messages[key].trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }
    }

    const skillsZhTerms: ReadonlyArray<[MessageKey, string, string]> = [
      ['skills.tabs.library', '技能库', '技能庫'],
      ['skills.tabs.local', '本机技能', '本機技能'],
      ['skills.sharedDir.label', '通用目录', '通用目錄'],
      ['skills.common.adoptToLibrary', '导入技能库', '匯入技能庫'],
      ['skills.adopt.confirmBtn', '导入技能库', '匯入技能庫'],
      ['skills.common.independentCopy', '独立复制', '獨立複製'],
      ['skills.settingsModeLink', '软链接（推荐）', '軟連結（推薦）'],
    ];
    for (const [key, zhCn, zhTw] of skillsZhTerms) {
      expect(zhCnBundle.messages[key], `zh-CN:${key}`).toBe(zhCn);
      expect(zhTwBundle.messages[key], `zh-TW:${key}`).toBe(zhTw);
    }
  });

  it('normalizes bulkDone exit copy and removes stale edit claim from adopt valueExplain across all 8 locales', () => {
    const expectedBulkDone: Record<ResolvedLanguage, string> = {
      'zh-CN': '完成',
      'zh-TW': '完成',
      en: 'Done',
      ja: '完了',
      ko: '완료',
      de: 'Fertig',
      fr: 'Terminé',
      es: 'Listo',
    };
    const staleAdoptEditPatterns: Record<ResolvedLanguage, RegExp> = {
      'zh-CN': /可编辑/,
      'zh-TW': /可編輯/,
      en: /lets you edit/i,
      ja: /コピーすると編集/,
      ko: /복사하면 편집/,
      de: /bearbeiten/i,
      fr: /permet de modifier/i,
      es: /permite editar/i,
    };
    for (const locale of ALL_LOCALES) {
      const msgs = ALL_BUNDLES[locale].messages;
      expect(msgs['skills.common.bulkDone'], `${locale}:bulkDone`).toBe(expectedBulkDone[locale]);
      expect(msgs['skills.adopt.valueExplain'], `${locale}:valueExplain`).not.toMatch(
        staleAdoptEditPatterns[locale],
      );
    }
  });

  it('includes all Slice 4 skills keys and unified imported/not-imported terminology across all 8 locales', () => {
    const slice4Keys: readonly MessageKey[] = [
      'skills.local.allClients',
      'skills.local.filterInLibrary',
      'skills.local.filterNotInLibrary',
      'skills.local.searchPlaceholder',
      'skills.local.bulkDedupNote',
      'skills.library.searchInLocalBtn',
      'skills.strip.viaUniversalTip',
      'skills.strip.copyInstalledTip',
      'skills.strip.toggleAllTip',
      'skills.strip.toggleAllRemoveTip',
      'skills.targets.unmanagedSectionTitle',
      'skills.targets.unmanagedSectionHint',
      'skills.targets.takeOverBtn',
      'skills.targets.takeOverConfirmTitle',
      'skills.targets.takeOverSuccess',
      'skills.files.resizeTreeAria',
      'skills.local.migrateToSharedAction',
      'skills.local.migrateSupportedTitle',
      'skills.local.migrateSupportedDesc',
      'skills.local.migrateUnsupportedTitle',
      'skills.local.migrateUnsupportedDesc',
      'skills.local.migrateKeepSourceBtn',
      'skills.local.migrateMoveAndRemoveBtn',
      'skills.local.migrateConflictDesc',
      'skills.local.migrateSuccessMoved',
      'skills.local.migrateSuccessCopied',
    ];

    const expectedImported: Record<ResolvedLanguage, string> = {
      'zh-CN': '已导入',
      'zh-TW': '已匯入',
      en: 'Imported',
      ja: 'インポート済み',
      ko: '가져옴',
      de: 'Importiert',
      fr: 'Importé',
      es: 'Importado',
    };

    const expectedNotImported: Record<ResolvedLanguage, string> = {
      'zh-CN': '未导入',
      'zh-TW': '未匯入',
      en: 'Not imported',
      ja: '未インポート',
      ko: '가져오지 않음',
      de: 'Nicht importiert',
      fr: 'Non importé',
      es: 'No importado',
    };

    for (const locale of ALL_LOCALES) {
      const msgs = ALL_BUNDLES[locale].messages;
      for (const key of slice4Keys) {
        expect(msgs[key].trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }
      expect(msgs['skills.local.filterInLibrary'], `${locale}:filterInLibrary`).toBe(
        expectedImported[locale],
      );
      expect(msgs['skills.local.filterNotInLibrary'], `${locale}:filterNotInLibrary`).toBe(
        expectedNotImported[locale],
      );
      expect(msgs['skills.detail.externalBadge'], `${locale}:externalBadge`).toContain(
        expectedNotImported[locale],
      );
    }

    expect(zhCnBundle.messages['skills.local.searchPlaceholder']).toBe('搜索本机技能…');
    expect(zhTwBundle.messages['skills.local.searchPlaceholder']).toBe('搜尋本機技能…');
    expect(enBundle.messages['skills.local.searchPlaceholder']).toBe('Search local skills…');
    expect(zhCnBundle.messages['skills.local.selectUnimported']).toBe('全选未导入 ({count})');
    expect(zhTwBundle.messages['skills.local.selectUnimported']).toBe('全選未匯入 ({count})');
    expect(enBundle.messages['skills.local.selectUnimported']).toBe(
      'Select not imported ({count})',
    );
  });

  it('includes all 35 Wave 1 v5 local-skills, 3-case aggregation, batch migrate, and conflict snapshot keys across all 8 locales', () => {
    const wave1V5Keys: readonly MessageKey[] = [
      'skills.install.conflictSnapshotNote',
      'skills.install.conflictCompareBtn',
      'skills.install.conflictSameContentNote',
      'skills.install.conflictDiffContentNote',
      'skills.local.clientsWithSkills',
      'skills.local.expandEmptyClients',
      'skills.local.collapseEmptyClients',
      'skills.local.openDirShort',
      'skills.local.scopeReadsUniversal',
      'skills.local.scopeOwnDirOnly',
      'skills.local.scopeUniversalHint',
      'skills.local.versionsDiffLabel',
      'skills.local.compareVersionsBtn',
      'skills.local.viewFileShort',
      'skills.local.importThisVersion',
      'skills.local.alreadyInUniversalHint',
      'skills.local.importedTooltip',
      'skills.local.hoverSameSource',
      'skills.local.hoverIdenticalCopies',
      'skills.local.hoverDiffVersions',
      'skills.local.hoverSingleLocation',
      'skills.local.diffFromLibraryNote',
      'skills.local.removeSelectLocationsTitle',
      'skills.local.removeSelectLocationsDesc',
      'skills.local.removeSelectedLocationsConfirm',
      'skills.local.batchMigrateBtn',
      'skills.local.batchMigrateTitle',
      'skills.local.batchMigrateSummary',
      'skills.local.batchMigrateConflictSkipped',
      'skills.local.batchMigrateCleanSupported',
      'skills.local.batchMigrateUnsupportedWarn',
      'skills.local.migrateShadowingWarn',
      'skills.local.batchMigrateConfirm',
      'skills.local.batchMigrateSuccess',
      'skills.local.batchMigratePartial',
    ];

    for (const locale of ALL_LOCALES) {
      const msgs = ALL_BUNDLES[locale].messages;
      for (const key of wave1V5Keys) {
        expect(msgs[key].trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }
    }

    expect(zhCnBundle.messages['skills.local.hoverIdenticalCopies']).toContain('独立复制');
    expect(zhCnBundle.messages['skills.local.batchMigrateCleanSupported']).toContain('独立复制');
    expect(zhTwBundle.messages['skills.local.hoverIdenticalCopies']).toContain('獨立複製');
    expect(zhTwBundle.messages['skills.local.batchMigrateCleanSupported']).toContain('獨立複製');
    expect(zhTwBundle.messages['skills.install.conflictCompareBtn']).toBe('比對版本');
    expect(zhTwBundle.messages['skills.local.compareVersionsBtn']).toBe('比對版本');
  });
});
