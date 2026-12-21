import { CloudArrowUp, Trash } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import {
  type RemoteTestFeedback,
  SettingsRemoteBackupForm,
} from '@/components/settings/settings-remote-backup-form';
import { SettingsRemoteBackupSyncPanel } from '@/components/settings/settings-remote-backup-sync-panel';
import {
  SETTINGS_COMPACT_DESC_CLS,
  SETTINGS_COMPACT_LABEL_CLS,
  SETTINGS_COMPACT_WRAP_ROW_CLS,
  SettingsSectionGroup,
} from '@/components/settings/settings-section-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label } from '@/components/ui/input';
import type { BackupMode } from '@/lib/api';
import { EASE_OUT } from '@/lib/ease';
import { getErrorMessage } from '@/lib/format';
import { useIsMounted } from '@/lib/hooks/use-mounted-ref';
import { clearPageCache } from '@/lib/page-cache';
import {
  buildRemoteBackupUpdatePayload,
  buildRemotePolicyUpdatePayload,
  createDefaultRemoteBackupConfig,
  deleteRemoteSnapshot,
  formatRemoteEndpointSummary,
  formatSnapshotBytes,
  formatSnapshotTimestamp,
  getRemoteBackupConfig,
  isRemoteBackupConfigured,
  listRemoteSnapshots,
  parseGithubRepoSlug,
  REMOTE_BACKUP_MAX_UPLOAD_MB,
  REMOTE_BACKUP_MIN_UPLOAD_MB,
  type RemoteBackupConfigView,
  type RemoteBackupFormDraft,
  type RemoteBackupPolicyPatch,
  type RemoteBackupProvider,
  type RemoteSnapshotInfo,
  restoreRemoteSnapshot,
  testRemoteBackupConnection,
  toRemoteBackupFormDraft,
  updateRemoteBackupConfig,
  uploadRemoteSnapshot,
} from '@/lib/settings-v3-api';
import { appToast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { type SettingsV3Key, useSettingsV3Text } from '@/locales/v3/settings-cli-backup';

export interface SettingsRemoteBackupCardProps {
  refreshTrigger: number;
  active?: boolean;
  onRestored: () => void;
}

function providerLabelKey(provider: RemoteBackupProvider): SettingsV3Key {
  if (provider === 's3') return 'backup.provider.s3';
  if (provider === 'github') return 'backup.provider.github';
  return 'backup.provider.webdav';
}

/** Unified 3-backend remote snapshot backup card, policy controls, and snapshot management */
export function SettingsRemoteBackupCard({
  refreshTrigger,
  active = true,
  onRestored,
}: SettingsRemoteBackupCardProps) {
  const v3t = useSettingsV3Text();
  const isMounted = useIsMounted();
  const reduce = useReducedMotion() ?? false;

  const [config, setConfig] = useState<RemoteBackupConfigView>(() =>
    createDefaultRemoteBackupConfig(),
  );
  const [draft, setDraft] = useState<RemoteBackupFormDraft>(() =>
    toRemoteBackupFormDraft(createDefaultRemoteBackupConfig()),
  );
  const [editing, setEditing] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<RemoteTestFeedback | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);

  const [snapshots, setSnapshots] = useState<RemoteSnapshotInfo[]>([]);
  const [loadingSnapshots, setLoadingSnapshots] = useState(false);
  const [uploading, setUploading] = useState(false);

  const [restoreTarget, setRestoreTarget] = useState<RemoteSnapshotInfo | null>(null);
  const [restoreMode, setRestoreMode] = useState<BackupMode>('overwrite');
  const [restorePassphrase, setRestorePassphrase] = useState('');
  const [restorePassphraseError, setRestorePassphraseError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<RemoteSnapshotInfo | null>(null);
  const [deleting, setDeleting] = useState(false);

  const fetchSnapshots = useCallback(
    async (silent = false) => {
      setLoadingSnapshots(true);
      try {
        const res = await listRemoteSnapshots();
        if (isMounted()) setSnapshots(res.snapshots);
      } catch (err: unknown) {
        if (isMounted() && !silent) {
          appToast.error(v3t('backup.snapshots.listFailed'), getErrorMessage(err));
        }
      } finally {
        if (isMounted()) setLoadingSnapshots(false);
      }
    },
    [isMounted, v3t],
  );

  const loadConfig = useCallback(async () => {
    try {
      const view = await getRemoteBackupConfig();
      if (!isMounted()) return;
      setConfig(view);
      setDraft(toRemoteBackupFormDraft(view));
      if (isRemoteBackupConfigured(view)) {
        void fetchSnapshots(true);
      } else {
        setSnapshots([]);
      }
    } catch {
      // Keep default empty state when remote config endpoint is unavailable
    }
  }, [fetchSnapshots, isMounted]);

  useEffect(() => {
    if (!active) return;
    void refreshTrigger;
    void loadConfig();
  }, [active, refreshTrigger, loadConfig]);

  const validateDraft = (next: RemoteBackupFormDraft): string | null => {
    if (next.provider === 'webdav' && !next.webdav.url.trim()) {
      return v3t('backup.form.validateWebdavUrl');
    }
    if (next.provider === 's3') {
      if (!next.s3.endpoint.trim()) return v3t('backup.form.validateS3Endpoint');
      if (!next.s3.bucket.trim()) return v3t('backup.form.validateS3Bucket');
    }
    if (next.provider === 'github') {
      const parsed = parseGithubRepoSlug(next.githubRepoSlug);
      if (!parsed.owner || !parsed.repo) return v3t('backup.form.validateGithubRepo');
    }
    if (next.encrypt) {
      const hasEffectivePassphrase =
        next.passphraseInput.length > 0 || (config.hasPassphrase && !next.clearPassphrase);
      if (!hasEffectivePassphrase) return v3t('backup.form.validatePassphrase');
    }
    if (
      !Number.isInteger(next.maxUploadMb) ||
      next.maxUploadMb < REMOTE_BACKUP_MIN_UPLOAD_MB ||
      next.maxUploadMb > REMOTE_BACKUP_MAX_UPLOAD_MB
    ) {
      return v3t('backup.limits.validateRange');
    }
    return null;
  };

  const handleTestConnection = async () => {
    if (testing || saving) return;
    const errMsg = validateDraft(draft);
    if (errMsg) {
      setFormError(errMsg);
      return;
    }
    setFormError(null);
    setTestResult(null);
    setTesting(true);
    try {
      const res = await testRemoteBackupConnection(
        buildRemoteBackupUpdatePayload(draft, config.enabled),
      );
      if (!isMounted()) return;
      setTestResult({ ok: res.ok, message: res.message });
      appToast.success(v3t('backup.form.testSuccess', { message: res.message }));
    } catch (err: unknown) {
      if (!isMounted()) return;
      const msg = getErrorMessage(err);
      setTestResult({ ok: false, message: msg });
      appToast.error(v3t('backup.form.testFailed'), msg);
    } finally {
      if (isMounted()) setTesting(false);
    }
  };

  const handleSaveConfig = async () => {
    if (saving || testing) return;
    const errMsg = validateDraft(draft);
    if (errMsg) {
      setFormError(errMsg);
      return;
    }
    setFormError(null);
    setSaving(true);
    try {
      const updated = await updateRemoteBackupConfig(buildRemoteBackupUpdatePayload(draft, true));
      if (!isMounted()) return;
      setConfig(updated);
      setDraft(toRemoteBackupFormDraft(updated));
      setTestResult(null);
      setEditing(false);
      appToast.success(
        v3t('backup.form.savedToast', { provider: v3t(providerLabelKey(updated.provider)) }),
      );
      void fetchSnapshots(true);
    } catch (err: unknown) {
      if (!isMounted()) return;
      const msg = getErrorMessage(err);
      setFormError(msg);
      appToast.error(v3t('backup.form.saveFailed'), msg);
    } finally {
      if (isMounted()) setSaving(false);
    }
  };

  const handlePolicyChange = async (patch: RemoteBackupPolicyPatch) => {
    if (savingPolicy) return;
    setSavingPolicy(true);
    try {
      const updated = await updateRemoteBackupConfig(buildRemotePolicyUpdatePayload(config, patch));
      if (!isMounted()) return;
      setConfig(updated);
      setDraft(toRemoteBackupFormDraft(updated));
      appToast.success(v3t('backup.policy.updatedToast'));
    } catch (err: unknown) {
      if (isMounted()) appToast.error(v3t('backup.form.saveFailed'), getErrorMessage(err));
    } finally {
      if (isMounted()) setSavingPolicy(false);
    }
  };

  const handleQuickTestSavedConnection = async () => {
    if (testing || uploading || !isRemoteBackupConfigured(config)) return;
    setTesting(true);
    try {
      const res = await testRemoteBackupConnection();
      if (!isMounted()) return;
      appToast.success(v3t('backup.form.testSuccess', { message: res.message }));
    } catch (err: unknown) {
      if (isMounted()) appToast.error(v3t('backup.form.testFailed'), getErrorMessage(err));
    } finally {
      if (isMounted()) setTesting(false);
    }
  };

  const handleBackupNow = async () => {
    if (uploading || !isRemoteBackupConfigured(config)) return;
    setUploading(true);
    try {
      const res = await uploadRemoteSnapshot();
      if (!isMounted()) return;
      const providerName = v3t(providerLabelKey(config.provider));
      const descParts: string[] = [];
      const skippedSkills = res.skippedSkills ?? [];
      if (skippedSkills.length > 0) {
        const first = skippedSkills[0].dirName;
        const names =
          skippedSkills.length === 1
            ? first
            : v3t('backup.snapshots.uploadSkippedMore', {
                first,
                rest: skippedSkills.length - 1,
              });
        descParts.push(
          v3t('backup.snapshots.uploadSkipped', {
            count: skippedSkills.length,
            names,
          }),
        );
      }
      if (res.pruned.length > 0) {
        descParts.push(v3t('backup.snapshots.uploadPruned', { count: res.pruned.length }));
      }
      appToast.success(
        v3t('backup.snapshots.uploadSuccess', { provider: providerName }),
        descParts.length > 0 ? descParts.join(' ') : undefined,
      );
      setSnapshots((prev) => [
        res.snapshot,
        ...prev.filter(
          (item) => item.name !== res.snapshot.name && !res.pruned.includes(item.name),
        ),
      ]);
      void getRemoteBackupConfig()
        .then((view) => {
          if (isMounted()) setConfig(view);
        })
        .catch(() => {});
    } catch (err: unknown) {
      if (isMounted()) {
        appToast.error(v3t('backup.snapshots.uploadFailed'), getErrorMessage(err));
        void getRemoteBackupConfig()
          .then((view) => {
            if (isMounted()) setConfig(view);
          })
          .catch(() => {});
      }
    } finally {
      if (isMounted()) setUploading(false);
    }
  };

  const handleOpenRestore = (snapshot: RemoteSnapshotInfo) => {
    setRestoreTarget(snapshot);
    setRestoreMode('overwrite');
    setRestorePassphrase('');
    setRestorePassphraseError(null);
  };

  const handleConfirmRestore = async () => {
    if (!restoreTarget || restoring) return;
    const trimmedPassphrase = restorePassphrase.trim();
    if (restoreTarget.encrypted && !config.hasPassphrase && !trimmedPassphrase) {
      setRestorePassphraseError(v3t('backup.restore.passphraseRequiredErr'));
      return;
    }
    setRestorePassphraseError(null);
    setRestoring(true);
    try {
      const res = await restoreRemoteSnapshot({
        name: restoreTarget.name,
        mode: restoreMode,
        passphrase: trimmedPassphrase || undefined,
      });
      if (!isMounted()) return;
      clearPageCache('skills:');
      setRestoreTarget(null);
      appToast.toolMutationSuccess(
        v3t('backup.restore.success'),
        v3t('backup.restore.successDesc', { path: res.emergencyBackupPath }),
      );
      onRestored();
    } catch (err: unknown) {
      if (isMounted()) {
        appToast.error(v3t('backup.restore.failed'), getErrorMessage(err));
      }
    } finally {
      if (isMounted()) setRestoring(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await deleteRemoteSnapshot(deleteTarget.name);
      if (!isMounted()) return;
      const removedName = deleteTarget.name;
      setDeleteTarget(null);
      setSnapshots((prev) => prev.filter((item) => item.name !== removedName));
      appToast.success(v3t('backup.deleteSnap.success'));
    } catch (err: unknown) {
      if (isMounted()) {
        appToast.error(v3t('backup.deleteSnap.failed'), getErrorMessage(err));
      }
    } finally {
      if (isMounted()) setDeleting(false);
    }
  };

  const configured = isRemoteBackupConfigured(config);
  const providerLabel = v3t(providerLabelKey(config.provider));
  const endpointSummary = formatRemoteEndpointSummary(config);

  return (
    <div className="space-y-5">
      <SettingsSectionGroup
        title={v3t('backup.remoteSectionLabel')}
        right={
          configured ? (
            <Badge variant="success" dot>
              {providerLabel}
            </Badge>
          ) : undefined
        }
      >
        <div className={SETTINGS_COMPACT_WRAP_ROW_CLS}>
          <div className="min-w-0 flex-1 space-y-1">
            {configured ? (
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span
                  title={endpointSummary}
                  className="max-w-full truncate font-mono text-[0.75rem] font-medium text-foreground"
                >
                  {endpointSummary}
                </span>
                {config.encrypt ? (
                  <Badge variant="success">{v3t('backup.remoteEncrypted')}</Badge>
                ) : (
                  <Badge variant="warning">{v3t('backup.remoteUnencrypted')}</Badge>
                )}
              </div>
            ) : (
              <>
                <div className={SETTINGS_COMPACT_LABEL_CLS}>
                  {v3t('backup.remoteNotConfiguredTitle')}
                </div>
                <div className={SETTINGS_COMPACT_DESC_CLS}>
                  {v3t('backup.remoteNotConfiguredDesc')}
                </div>
              </>
            )}
            {(!configured || editing) && config.lastBackupError && (
              <div className="text-[0.6875rem] text-destructive">
                {v3t('backup.remoteLastError', { error: config.lastBackupError })}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setFormError(null);
                setTestResult(null);
                if (!editing) setDraft(toRemoteBackupFormDraft(config));
                setEditing((prev) => !prev);
              }}
            >
              {editing ? v3t('backup.remoteCollapseBtn') : v3t('backup.remoteConfigureBtn')}
            </Button>
            {!configured || editing ? (
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={!configured || uploading}
                onClick={() => void handleBackupNow()}
              >
                <CloudArrowUp className="size-3.5" aria-hidden="true" />
                <span>
                  {uploading ? v3t('backup.remoteBackingUp') : v3t('backup.remoteBackupNowBtn')}
                </span>
              </Button>
            ) : null}
          </div>
        </div>

        <AnimatePresence initial={false}>
          {editing ? (
            <motion.div
              key="remote-backup-form"
              initial={reduce ? false : { opacity: 0, height: 0 }}
              animate={{
                opacity: 1,
                height: 'auto',
                transition: reduce ? { duration: 0 } : { duration: 0.16, ease: EASE_OUT },
              }}
              exit={
                reduce
                  ? undefined
                  : { opacity: 0, height: 0, transition: { duration: 0.12, ease: EASE_OUT } }
              }
              className="overflow-hidden"
            >
              <SettingsRemoteBackupForm
                draft={draft}
                savedConfig={config}
                formError={formError}
                testing={testing}
                saving={saving}
                testResult={testResult}
                onDraftChange={(updater) => {
                  setDraft(updater);
                  if (formError) setFormError(null);
                }}
                onTest={() => void handleTestConnection()}
                onCancel={() => {
                  setDraft(toRemoteBackupFormDraft(config));
                  setFormError(null);
                  setTestResult(null);
                  setEditing(false);
                }}
                onSave={() => void handleSaveConfig()}
              />
            </motion.div>
          ) : configured ? (
            <motion.div
              key="remote-backup-sync"
              initial={reduce ? false : { opacity: 0, height: 0 }}
              animate={{
                opacity: 1,
                height: 'auto',
                transition: reduce ? { duration: 0 } : { duration: 0.16, ease: EASE_OUT },
              }}
              exit={
                reduce
                  ? undefined
                  : { opacity: 0, height: 0, transition: { duration: 0.12, ease: EASE_OUT } }
              }
              className="overflow-hidden"
            >
              <SettingsRemoteBackupSyncPanel
                config={config}
                savingPolicy={savingPolicy}
                testing={testing}
                uploading={uploading}
                loadingSnapshots={loadingSnapshots}
                onPolicyChange={(patch) => void handlePolicyChange(patch)}
                onQuickTest={() => void handleQuickTestSavedConnection()}
                onBackupNow={() => void handleBackupNow()}
                onRefreshSnapshots={() => void fetchSnapshots(false)}
              />
            </motion.div>
          ) : null}
        </AnimatePresence>
      </SettingsSectionGroup>

      <SettingsSectionGroup
        title={v3t('backup.snapshots.title', { count: snapshots.length })}
        right={<span className="text-[11px] text-ink-3">{v3t('backup.snapshots.subtitle')}</span>}
      >
        {!configured ? (
          <div className="px-3.5 py-3.5 text-[0.75rem] text-ink-3">
            {v3t('backup.snapshots.unconfigured')}
          </div>
        ) : loadingSnapshots && snapshots.length === 0 ? (
          <div className="px-3.5 py-3.5 text-[0.75rem] text-ink-3">
            {v3t('backup.snapshots.loading')}
          </div>
        ) : snapshots.length === 0 ? (
          <div className="px-3.5 py-3.5 text-[0.75rem] text-ink-3">
            {v3t('backup.snapshots.empty')}
          </div>
        ) : (
          snapshots.map((snap) => (
            <div
              key={snap.name}
              className="flex min-h-[48px] flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 transition-colors hover:bg-surface-hover/50"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-[0.75rem] font-medium tabular-nums text-foreground">
                    {formatSnapshotTimestamp(snap.createdAt)}
                  </span>
                  <span className="rounded-[5px] bg-card-subtle px-1.5 py-0.5 font-mono text-[0.6875rem] text-ink-2">
                    {snap.host}
                  </span>
                  <Badge variant={snap.encrypted ? 'success' : 'warning'}>
                    {snap.encrypted
                      ? v3t('backup.snapshots.encryptedBadge')
                      : v3t('backup.snapshots.plainBadge')}
                  </Badge>
                  <Badge variant="secondary">
                    {snap.includeSkills
                      ? v3t('backup.snapshots.withSkillsBadge')
                      : v3t('backup.snapshots.configOnlyBadge')}
                  </Badge>
                </div>
                <div className="flex items-center gap-2 text-[0.6875rem] tabular-nums text-ink-3">
                  <span>{formatSnapshotBytes(snap.sizeBytes)}</span>
                  <span>·</span>
                  <span>{v3t(providerLabelKey(snap.provider))}</span>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => handleOpenRestore(snap)}
                >
                  {v3t('backup.snapshots.restoreBtn')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => setDeleteTarget(snap)}
                >
                  <Trash className="size-3 text-destructive" aria-hidden="true" />
                  <span>{v3t('backup.snapshots.deleteBtn')}</span>
                </Button>
              </div>
            </div>
          ))
        )}
      </SettingsSectionGroup>

      <ConfirmDialog
        open={Boolean(restoreTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !restoring) setRestoreTarget(null);
        }}
        destructive={false}
        title={v3t('backup.restore.title')}
        description={v3t('backup.restore.desc', { name: restoreTarget?.name ?? '' })}
        confirmText={v3t('backup.restore.confirmBtn')}
        busyText={v3t('backup.restore.busyBtn')}
        busy={restoring}
        onConfirm={handleConfirmRestore}
      >
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label className="text-[0.71875rem]">{v3t('backup.restore.modeLabel')}</Label>
            <div
              role="radiogroup"
              aria-label={v3t('backup.restore.modeLabel')}
              className="grid grid-cols-2 gap-1 rounded-[8px] border border-border bg-card-subtle p-0.5"
            >
              {(['overwrite', 'merge'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={restoreMode === mode}
                  disabled={restoring}
                  onClick={() => setRestoreMode(mode)}
                  className={cn(
                    'rounded-[6px] px-2.5 py-1 text-[0.75rem] font-medium transition-colors cursor-pointer',
                    restoreMode === mode
                      ? 'bg-card text-foreground'
                      : 'text-ink-2 hover:text-foreground',
                  )}
                >
                  {mode === 'overwrite'
                    ? v3t('backup.restore.modeOverwrite')
                    : v3t('backup.restore.modeMerge')}
                </button>
              ))}
            </div>
          </div>

          {restoreTarget?.encrypted && (
            <div className="space-y-1">
              <Label htmlFor="rb-restore-passphrase" className="text-[0.71875rem]">
                {v3t('backup.restore.passphraseLabel')}
              </Label>
              <Input
                id="rb-restore-passphrase"
                type="password"
                autoComplete="new-password"
                value={restorePassphrase}
                error={Boolean(restorePassphraseError)}
                placeholder={
                  config.hasPassphrase
                    ? v3t('backup.restore.passphraseSavedPlaceholder')
                    : v3t('backup.restore.passphraseRequiredPlaceholder')
                }
                onChange={(e) => {
                  setRestorePassphrase(e.target.value);
                  if (restorePassphraseError) setRestorePassphraseError(null);
                }}
              />
              <FieldError message={restorePassphraseError} />
            </div>
          )}
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !deleting) setDeleteTarget(null);
        }}
        destructive
        title={v3t('backup.deleteSnap.title')}
        description={v3t('backup.deleteSnap.desc', { name: deleteTarget?.name ?? '' })}
        confirmText={v3t('backup.deleteSnap.confirmBtn')}
        busyText={v3t('backup.deleteSnap.busyBtn')}
        busy={deleting}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
}
