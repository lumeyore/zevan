import { findPresetClient } from '@/lib/format';
import type { TranslateFn } from '@/lib/i18n';
import type { SkillVersionDto } from '@/lib/skills-api';
import type { MessageKey } from '@/locales/types';

const VERSION_TRIGGER_LABELS: Record<string, MessageKey> = {
  import: 'skills.detail.versionTriggerImport',
  edit: 'skills.detail.versionTriggerEdit',
  restore: 'skills.detail.versionTriggerRestore',
  pre_update: 'skills.detail.versionTriggerPreUpdate',
  pre_restore: 'skills.detail.versionTriggerPreRestore',
};

const STATIC_NOTE_KEYS: Record<string, MessageKey> = {
  'Initial import': 'skills.detail.versionNoteInitialImport',
  'Created blank skill': 'skills.detail.versionNoteCreatedBlank',
  'Backup before upstream Git pull': 'skills.detail.versionNoteBackupBeforeGitPull',
  'Upstream update': 'skills.detail.versionNoteUpstreamUpdate',
  'Backup before archive restore overwrite': 'skills.detail.versionNoteBackupBeforeArchiveRestore',
  'Backup import overwrite': 'skills.detail.versionNoteBackupImportOverwrite',
  'Restored from backup': 'skills.detail.versionNoteRestoredFromBackup',
  'Install built-in zevan-cli skill': 'skills.detail.versionNoteInstallBuiltinCli',
};

const SOURCE_TYPE_KEYS: Record<string, MessageKey> = {
  'shared directory': 'skills.common.sharedDir',
  shared: 'skills.common.sharedDir',
  universal: 'skills.common.sharedDir',
  git: 'skills.detail.sourceGit',
  local: 'skills.common.localImport',
  archive: 'skills.detail.sourceArchive',
  blank: 'skills.detail.sourceBlank',
  adopted: 'skills.detail.sourceAdopted',
};

const EXTRA_CLIENT_LABELS: Record<string, string> = {
  'roo-code': 'Roo Code',
};

const RESTORED_NOTE_RE = /^Restored v(\d+)$/;
const BACKUP_BEFORE_RESTORE_RE = /^Backup before restoring v(\d+)$/;
const EDITED_FILE_RE = /^Edited (.+)$/;
const CREATED_FILE_RE = /^Created (.+)$/;
const DELETED_FILE_RE = /^Deleted (.+)$/;
const ADOPTED_FROM_RE = /^Adopted from (.+)$/;
const IMPORTED_FROM_RE = /^Imported from (.+)$/;
const KEPT_SEPARATE_FROM_RE = /^Kept separate from (.+)$/;
const BACKUP_BEFORE_WRITEBACK_RE = /^Backup before writeback from (.+)$/;
const WRITEBACK_FROM_RE = /^Writeback from (.+)$/;
const OVERWRITE_PROJECT_BACKUP_RE = /^overwrite_backup:project:([^:]+):(.+)$/;
const OVERWRITE_BACKUP_RE = /^overwrite_backup:(.+)$/;

/** Resolves a version trigger into a localized label, mapping legacy restore rows stored as `edit` */
export function formatSkillVersionTrigger(
  version: Pick<SkillVersionDto, 'trigger' | 'note'>,
  t: TranslateFn,
): string {
  const note = version.note?.trim() ?? '';
  if (
    version.trigger === 'restore' ||
    (version.trigger === 'edit' && RESTORED_NOTE_RE.test(note))
  ) {
    return t('skills.detail.versionTriggerRestore');
  }
  const key = VERSION_TRIGGER_LABELS[version.trigger];
  return key ? t(key) : version.trigger;
}

/** Localizes known source names, source types, and client slugs embedded in version notes */
export function localizeVersionSource(rawSource: string, t: TranslateFn): string {
  const trimmed = rawSource.trim();
  if (!trimmed) return rawSource;
  const normalized = trimmed.toLowerCase();
  const sourceKey = SOURCE_TYPE_KEYS[normalized];
  if (sourceKey) {
    return t(sourceKey);
  }
  if (!trimmed.includes(' ')) {
    const preset = findPresetClient(trimmed);
    if (preset) {
      return preset.name;
    }
    if (EXTRA_CLIENT_LABELS[normalized]) {
      return EXTRA_CLIENT_LABELS[normalized];
    }
  }
  return trimmed;
}

/** Formats known backend-generated skill version notes into the active UI locale */
export function formatSkillVersionNote(
  note: string | null | undefined,
  t: TranslateFn,
): string | null {
  if (!note) return null;
  const trimmed = note.trim();
  if (!trimmed) return null;

  const staticKey = STATIC_NOTE_KEYS[trimmed];
  if (staticKey) {
    return t(staticKey);
  }

  let match = RESTORED_NOTE_RE.exec(trimmed);
  if (match) {
    return t('skills.detail.versionNoteRestored', { num: match[1] });
  }

  match = BACKUP_BEFORE_RESTORE_RE.exec(trimmed);
  if (match) {
    return t('skills.detail.versionNoteBackupBeforeRestore', { num: match[1] });
  }

  match = EDITED_FILE_RE.exec(trimmed);
  if (match) {
    return t('skills.detail.versionNoteEditedFile', { file: match[1] });
  }

  match = CREATED_FILE_RE.exec(trimmed);
  if (match) {
    return t('skills.detail.versionNoteCreatedFile', { file: match[1] });
  }

  match = DELETED_FILE_RE.exec(trimmed);
  if (match) {
    return t('skills.detail.versionNoteDeletedFile', { file: match[1] });
  }

  match = ADOPTED_FROM_RE.exec(trimmed);
  if (match) {
    return t('skills.detail.versionNoteAdoptedFrom', {
      source: localizeVersionSource(match[1], t),
    });
  }

  match = IMPORTED_FROM_RE.exec(trimmed);
  if (match) {
    return t('skills.detail.versionNoteImportedFrom', {
      source: localizeVersionSource(match[1], t),
    });
  }

  match = KEPT_SEPARATE_FROM_RE.exec(trimmed);
  if (match) {
    return t('skills.detail.versionNoteKeptSeparateFrom', {
      source: localizeVersionSource(match[1], t),
    });
  }

  match = BACKUP_BEFORE_WRITEBACK_RE.exec(trimmed);
  if (match) {
    return t('skills.detail.versionNoteBackupBeforeWriteback', {
      source: localizeVersionSource(match[1], t),
    });
  }

  match = WRITEBACK_FROM_RE.exec(trimmed);
  if (match) {
    return t('skills.detail.versionNoteWritebackFrom', {
      source: localizeVersionSource(match[1], t),
    });
  }

  match = OVERWRITE_PROJECT_BACKUP_RE.exec(trimmed);
  if (match) {
    const target = `${match[1]} (${localizeVersionSource(match[2], t)})`;
    return t('skills.detail.versionNoteOverwriteBackup', { target });
  }

  match = OVERWRITE_BACKUP_RE.exec(trimmed);
  if (match) {
    return t('skills.detail.versionNoteOverwriteBackup', {
      target: localizeVersionSource(match[1], t),
    });
  }

  return note;
}
