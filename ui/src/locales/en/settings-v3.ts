import { enBackupSync } from '@/locales/v3/settings-backup-sync';

export const enSettingsV3 = {
  // 5-section navigation
  'nav.ariaLabel': 'Settings sections',
  'nav.general': 'General',
  'nav.gateway': 'MCP Gateway',
  'nav.skills': 'Skills',
  'nav.cli': 'CLI & AI',
  'nav.backup': 'Backup & Data',
  'nav.unsavedAria': 'Unsaved changes',

  // Section headings and cards
  'general.preferencesCard': 'Preferences & Startup',
  'general.typographyCard': 'Typography',

  'gateway.toolsCard': 'Tool Loading & Cache',
  'gateway.networkCard': 'Listener & Logs',
  'gateway.thresholdLabel': 'Per-service limit',
  'gateway.thresholdAria': 'Per-service on-demand tool threshold',
  'gateway.pinnedTitle': 'Global Pinned Tools',
  'gateway.pinnedDescNone':
    'No globally pinned tools yet; pinned tools stay directly visible when on-demand loading is enabled.',
  'gateway.pinnedDescCount':
    '{count} pinned tool(s) stay directly visible when on-demand loading is enabled.',
  'gateway.saveBarDirty': 'Gateway settings have unsaved changes ({count})',
  'gateway.saveBarReset': 'Revert',

  // CLI & AI section
  'cli.cardTitle': 'Command Line & Built-in Skill',
  'cli.pathTitle': 'zevan CLI',
  'cli.pathDesc':
    'Bundled with the desktop app and connects directly to the running local gateway.',
  'cli.pathInPath': 'In PATH',
  'cli.pathNotInPath': 'Not in PATH',
  'cli.pathNotFound': 'Binary not found',
  'cli.pathBrowserOnly': 'Desktop only',
  'cli.pathBrowserNotice': 'Automatic PATH registration is available in the Zevan desktop app.',
  'cli.pathBinaryMissingHint': 'zevan CLI binary was not detected next to the desktop executable.',
  'cli.pathAddBtn': 'Add to PATH',
  'cli.pathRemoveBtn': 'Remove from PATH',
  'cli.pathUpdating': 'Updating…',
  'cli.pathAddedToast': 'Added zevan to user PATH',
  'cli.pathAddedToastDesc': 'Open a new terminal and run zevan status --json to verify.',
  'cli.pathRemovedToast': 'Removed zevan from user PATH',
  'cli.pathUpdateFailed': 'Failed to update PATH',
  'cli.copyVerifyBtn': 'Copy verify command',
  'cli.copyVerifyCopied': 'Copied command: {cmd}',
  'cli.copyFailed': 'Failed to copy command',

  'cli.skillTitle': 'Built-in zevan-cli Skill',
  'cli.skillDesc':
    'Installs to the universal directory (~/.agents/skills) and detected dedicated-dir clients such as Claude Code so AI clients can manage Zevan via CLI.',
  'cli.skillInstalled': 'Installed',
  'cli.skillNeedsSync': 'Needs sync',
  'cli.skillNotInstalled': 'Not installed',
  'cli.skillInstallBtn': 'Install Skill',
  'cli.skillSyncBtn': 'Sync Skill',
  'cli.skillUpdateBtn': 'Update Skill',
  'cli.skillResyncBtn': 'Resync',
  'cli.skillInstalling': 'Installing…',
  'cli.skillSyncing': 'Syncing…',
  'cli.skillUpdating': 'Updating…',
  'cli.skillUpToDate': 'v{version}',
  'cli.skillUpgradeHint': 'v{installed} → v{builtin}',
  'cli.skillUniversalTarget': 'Universal',
  'cli.skillMissingTarget': 'Needs sync: {name}',
  'cli.skillInstalledToast': 'Installed zevan-cli skill',
  'cli.skillSyncedToast': 'Synced zevan-cli skill to all detected clients',
  'cli.skillUpdatedToast': 'Updated zevan-cli skill to v{version}',
  'cli.skillFailed': 'Failed to install zevan-cli skill',
  'cli.skillSyncFailed': 'Failed to sync zevan-cli skill',
  'cli.skillUpdateFailed': 'Failed to update zevan-cli skill',
  'cli.skillLoadFailed': 'Failed to check zevan-cli skill status',

  // Backup & Data section
  'backup.remoteSectionLabel': 'Remote Snapshot Backup',
  'backup.remoteNotConfiguredTitle': 'Remote backup not configured',
  'backup.remoteNotConfiguredDesc':
    'Back up and restore across devices via WebDAV, S3-compatible storage, or private GitHub repos.',
  'backup.remoteEncrypted': 'E2E Encrypted',
  'backup.remoteUnencrypted': 'Unencrypted',
  'backup.remoteConfigureBtn': 'Configure',
  'backup.remoteCollapseBtn': 'Hide form',
  'backup.remoteBackupNowBtn': 'Backup Now',
  'backup.remoteBackingUp': 'Backing up…',
  'backup.remoteLastError': 'Last error: {error}',

  'backup.provider.webdav': 'WebDAV',
  'backup.provider.s3': 'S3 Compatible',
  'backup.provider.github': 'GitHub',
  'backup.provider.ariaLabel': 'Remote backup provider',
  'backup.providerHint.webdav':
    'Works with Jianguoyun, Nextcloud, Synology NAS, Alist, and standard WebDAV servers.',
  'backup.providerHint.s3':
    'Compatible with Cloudflare R2, AWS S3, MinIO, Aliyun OSS, Tencent COS, and more.',
  'backup.providerHint.github':
    'Reads and writes a private repository via GitHub REST API without local Git credentials.',

  'backup.field.webdavUrl': 'WebDAV URL',
  'backup.field.webdavUrlHint': 'HTTPS or local LAN NAS',
  'backup.field.webdavUrlPlaceholder': 'https://dav.example.com/dav/',
  'backup.field.webdavBasePath': 'Remote Directory',
  'backup.field.webdavBasePathHint': 'Created automatically if missing',
  'backup.field.webdavUsername': 'Username',
  'backup.field.webdavPassword': 'Password',
  'backup.field.webdavPasswordHint': 'Use an app password if required',

  'backup.field.s3Endpoint': 'Endpoint URL',
  'backup.field.s3EndpointHint': 'R2 / OSS / MinIO endpoint',
  'backup.field.s3EndpointPlaceholder': 'https://<account>.r2.cloudflarestorage.com',
  'backup.field.s3Bucket': 'Bucket',
  'backup.field.s3Region': 'Region',
  'backup.field.s3RegionHint': 'Use auto for Cloudflare R2',
  'backup.field.s3Prefix': 'Prefix',
  'backup.field.s3AccessKeyId': 'Access Key ID',
  'backup.field.s3SecretKey': 'Secret Access Key',
  'backup.field.s3SecretKeyHint': 'Saved securely on this device',
  'backup.field.s3PathStyle': 'Use path-style URLs (recommended for MinIO and self-hosted S3)',

  'backup.field.githubRepo': 'Private Repository',
  'backup.field.githubRepoHint': 'owner/repo',
  'backup.field.githubRepoPlaceholder': 'owner/zevan-backups',
  'backup.field.githubBranch': 'Branch',
  'backup.field.githubPath': 'Directory Path',
  'backup.field.githubToken': 'Access Token (Fine-grained PAT)',
  'backup.field.githubTokenHint': 'Needs Contents read/write access on this private repo only',
  'backup.field.githubSafetyBanner':
    'Private repositories only; public repositories are blocked to prevent credential leaks.',

  'backup.secret.savedPlaceholder': 'Saved (leave blank to keep existing)',
  'backup.secret.clearedPlaceholder': 'Will be cleared on save',
  'backup.secret.enterPlaceholder': 'Enter secret',
  'backup.secret.clearBtn': 'Clear saved',
  'backup.secret.undoClearBtn': 'Keep saved',

  'backup.field.encryptLabel': 'Encrypt locally before upload (recommended)',
  'backup.field.includeSkillsLabel': 'Include Skill Library files',
  'backup.field.passphraseLabel': 'Encryption Passphrase',
  'backup.field.passphrasePlaceholder':
    'Set encryption passphrase (required for cross-device restore)',
  'backup.field.unencryptedWarning':
    'Without encryption, MCP environment variables and backup contents are stored unencrypted in remote storage.',

  'backup.form.testBtn': 'Test Connection',
  'backup.form.testing': 'Testing…',
  'backup.form.saveBtn': 'Save Config',
  'backup.form.saving': 'Saving…',
  'backup.form.testSuccess': '{message}',
  'backup.form.savedToast': 'Saved {provider} remote backup settings',
  'backup.form.saveFailed': 'Failed to save remote backup settings',
  'backup.form.testFailed': 'Connection test failed',
  'backup.form.validateWebdavUrl': 'Please enter a WebDAV URL',
  'backup.form.validateS3Endpoint': 'Please enter an S3 Endpoint URL',
  'backup.form.validateS3Bucket': 'Please enter a Bucket name',
  'backup.form.validateGithubRepo': 'Please enter a repository in owner/repo format',
  'backup.form.validatePassphrase':
    'Please set an encryption passphrase before enabling encryption',

  'backup.policy.keepLabel': 'Keep Remote',
  'backup.policy.keepOption': 'Latest {count}',
  'backup.policy.refreshBtn': 'Refresh List',
  'backup.policy.refreshing': 'Refreshing…',
  'backup.policy.updatedToast': 'Remote backup policy updated',
  ...enBackupSync,

  'backup.snapshots.title': 'Remote Snapshots ({count})',
  'backup.snapshots.subtitle': 'Cross-device restore & rollback',
  'backup.snapshots.loading': 'Loading remote snapshots…',
  'backup.snapshots.empty':
    'No remote snapshots found yet. Click Backup Now to upload your first snapshot.',
  'backup.snapshots.unconfigured':
    'Save a remote backup provider configuration to view and manage remote snapshots.',
  'backup.snapshots.encryptedBadge': 'Encrypted',
  'backup.snapshots.plainBadge': 'Unencrypted',
  'backup.snapshots.withSkillsBadge': 'With skills',
  'backup.snapshots.configOnlyBadge': 'Config only',
  'backup.snapshots.restoreBtn': 'Restore',
  'backup.snapshots.deleteBtn': 'Delete',
  'backup.snapshots.uploadSuccess': 'Uploaded snapshot to {provider}',
  'backup.snapshots.uploadPruned': 'Pruned {count} older snapshot(s).',
  'backup.snapshots.uploadFailed': 'Remote snapshot upload failed',
  'backup.snapshots.listFailed': 'Failed to load remote snapshots',

  'backup.restore.title': 'Restore Remote Snapshot',
  'backup.restore.desc':
    'Zevan will automatically back up your current local configuration before restoring snapshot {name}.',
  'backup.restore.modeLabel': 'Restore Mode',
  'backup.restore.modeOverwrite': 'Overwrite matching items',
  'backup.restore.modeMerge': 'Incremental merge',
  'backup.restore.passphraseLabel': 'Decryption Passphrase',
  'backup.restore.passphraseSavedPlaceholder':
    'Leave blank to use saved passphrase, or enter another',
  'backup.restore.passphraseRequiredPlaceholder': 'Enter passphrase used to encrypt this snapshot',
  'backup.restore.passphraseRequiredErr': 'Passphrase is required to decrypt this snapshot',
  'backup.restore.confirmBtn': 'Restore Snapshot',
  'backup.restore.busyBtn': 'Restoring…',
  'backup.restore.success': 'Remote snapshot restored',
  'backup.restore.successDesc': 'Local auto-backup saved to {path}',
  'backup.restore.failed': 'Failed to restore remote snapshot',

  'backup.deleteSnap.title': 'Delete Remote Snapshot',
  'backup.deleteSnap.desc':
    'Permanently delete snapshot {name} from remote storage? Cannot be undone; local config is unaffected.',
  'backup.deleteSnap.confirmBtn': 'Delete Snapshot',
  'backup.deleteSnap.busyBtn': 'Deleting…',
  'backup.deleteSnap.success': 'Deleted remote snapshot',
  'backup.deleteSnap.failed': 'Failed to delete remote snapshot',

  'backup.local.sectionLabel': 'Local Backup & Data',
  'backup.local.dataDirTitle': 'Local Data Directory',
  'backup.local.dataDirDesc': 'Stores local configuration, call logs, and automatic backups.',

  'backup.danger.sectionLabel': 'Danger Zone',
  'backup.danger.clearLogsTitle': 'Clear Call Logs',
  'backup.danger.clearLogsDesc':
    'Remove historical call records while keeping 30-day statistics by default.',
  'backup.danger.clearBtn': 'Clear',
  'backup.danger.dialogTitle': 'Clear All Call Logs',
  'backup.danger.dialogDesc': 'Permanently delete all historical call logs? This cannot be undone.',
  'backup.danger.resetStatsLabel': 'Also reset call statistics and 30-day tool frequency',
  'backup.danger.resetStatsDesc':
    'Resets hourly overview statistics and 30-day tool frequency counts used for pin recommendations.',
  'backup.danger.confirmBtn': 'Clear Logs',
  'backup.danger.busyBtn': 'Clearing…',
  'backup.danger.clearedToast': 'Cleared {count} call log record(s)',
  'backup.danger.clearFailed': 'Failed to clear call logs',
} as const;
