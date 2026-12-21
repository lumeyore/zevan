import { CheckCircle, ShieldWarning, WarningCircle } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { SlidingSegmentThumb } from '@/components/motion/tab-motion';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/controls';
import { FieldError, Input, Label } from '@/components/ui/input';
import { useI18n } from '@/lib/i18n';
import {
  clampRemoteBackupUploadMb,
  GITHUB_BACKUP_WARN_THRESHOLD_MB,
  REMOTE_BACKUP_DEFAULT_UPLOAD_MB,
  REMOTE_BACKUP_MAX_UPLOAD_MB,
  REMOTE_BACKUP_MIN_UPLOAD_MB,
  type RemoteBackupConfigView,
  type RemoteBackupFormDraft,
  type RemoteBackupProvider,
  type RemoteBackupTestResult,
} from '@/lib/settings-v3-api';
import { cn } from '@/lib/utils';
import { useSettingsV3Text } from '@/locales/v3/settings-cli-backup';

const PROVIDERS: readonly RemoteBackupProvider[] = ['webdav', 's3', 'github'];
const SKIP_SKILL_OPTIONS = [10, 20, 50] as const;

export interface SettingsRemoteBackupFormProps {
  draft: RemoteBackupFormDraft;
  savedConfig: RemoteBackupConfigView;
  formError: string | null;
  testing: boolean;
  saving: boolean;
  testResult: { ok: boolean; message: string } | null;
  onDraftChange: (updater: (prev: RemoteBackupFormDraft) => RemoteBackupFormDraft) => void;
  onTest: () => void;
  onCancel: () => void;
  onSave: () => void;
}

function SecretFieldRow({
  id,
  label,
  hint,
  value,
  hasSaved,
  cleared,
  mono = false,
  placeholderWhenEmpty,
  onValueChange,
  onToggleClear,
}: {
  id: string;
  label: string;
  hint?: string;
  value: string;
  hasSaved: boolean;
  cleared: boolean;
  mono?: boolean;
  placeholderWhenEmpty?: string;
  onValueChange: (val: string) => void;
  onToggleClear: () => void;
}) {
  const v3t = useSettingsV3Text();
  const placeholder = cleared
    ? v3t('backup.secret.clearedPlaceholder')
    : hasSaved
      ? v3t('backup.secret.savedPlaceholder')
      : placeholderWhenEmpty || v3t('backup.secret.enterPlaceholder');

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={id} className="flex min-w-0 items-center gap-1.5 text-[0.71875rem]">
          <span>{label}</span>
          {hint && <span className="truncate font-normal text-ink-3">{hint}</span>}
        </Label>
        {hasSaved && value.length === 0 && (
          <button
            type="button"
            onClick={onToggleClear}
            className="shrink-0 text-[0.6875rem] font-medium text-ink-3 underline-offset-2 hover:text-foreground hover:underline cursor-pointer"
          >
            {cleared ? v3t('backup.secret.undoClearBtn') : v3t('backup.secret.clearBtn')}
          </button>
        )}
      </div>
      <Input
        id={id}
        type="password"
        autoComplete="new-password"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onValueChange(e.target.value)}
        className={cn('h-8 text-[0.75rem]', mono && 'font-mono')}
      />
    </div>
  );
}

/** Collapsible 3-backend (WebDAV, S3-compatible, GitHub) remote backup configuration form */
export function SettingsRemoteBackupForm({
  draft,
  savedConfig,
  formError,
  testing,
  saving,
  testResult,
  onDraftChange,
  onTest,
  onCancel,
  onSave,
}: SettingsRemoteBackupFormProps) {
  const { t } = useI18n();
  const v3t = useSettingsV3Text();
  const busy = testing || saving;
  const [maxUploadInput, setMaxUploadInput] = useState(() => String(draft.maxUploadMb));

  useEffect(() => {
    setMaxUploadInput(String(draft.maxUploadMb));
  }, [draft.maxUploadMb]);

  const showGithubLimitWarning =
    draft.provider === 'github' &&
    draft.includeSkills &&
    draft.maxUploadMb > GITHUB_BACKUP_WARN_THRESHOLD_MB;
  const skipValue = draft.skipSkillOverMb ? String(draft.skipSkillOverMb) : '0';
  const hasCustomSkipValue =
    draft.skipSkillOverMb !== null &&
    !SKIP_SKILL_OPTIONS.includes(draft.skipSkillOverMb as 10 | 20 | 50);

  const providerHintKey =
    draft.provider === 'webdav'
      ? 'backup.providerHint.webdav'
      : draft.provider === 's3'
        ? 'backup.providerHint.s3'
        : 'backup.providerHint.github';

  return (
    <div className="space-y-3.5 bg-card-subtle/60 px-3.5 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div
          role="radiogroup"
          aria-label={v3t('backup.provider.ariaLabel')}
          className="inline-flex shrink-0 items-center rounded-[8px] border border-border bg-muted/60 p-0.5 dark:border-white/[0.11] dark:bg-[#0f1015]"
        >
          {PROVIDERS.map((provider) => {
            const active = draft.provider === provider;
            const labelKey =
              provider === 'webdav'
                ? 'backup.provider.webdav'
                : provider === 's3'
                  ? 'backup.provider.s3'
                  : 'backup.provider.github';
            return (
              <button
                key={provider}
                type="button"
                role="radio"
                aria-checked={active}
                data-remote-provider={provider}
                disabled={busy}
                onClick={() => onDraftChange((prev) => ({ ...prev, provider }))}
                className={cn(
                  'relative rounded-[6px] px-2.5 py-1 text-[0.75rem] font-medium transition-colors duration-150 motion-reduce:transition-none cursor-pointer select-none',
                  active
                    ? 'text-foreground dark:text-[#f4f5f7]'
                    : 'text-ink-2 hover:text-foreground',
                )}
              >
                {active ? (
                  <SlidingSegmentThumb
                    layoutId="zv-seg-backup-provider"
                    className="rounded-[6px]"
                  />
                ) : null}
                <span className="relative z-10">{v3t(labelKey)}</span>
              </button>
            );
          })}
        </div>
        <span className="text-[0.71875rem] text-ink-3">{v3t(providerHintKey)}</span>
      </div>

      {draft.provider === 'webdav' && (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label
              htmlFor="rb-webdav-url"
              className="flex items-center justify-between text-[0.71875rem]"
            >
              <span>{v3t('backup.field.webdavUrl')}</span>
              <span className="font-normal text-ink-3">{v3t('backup.field.webdavUrlHint')}</span>
            </Label>
            <Input
              id="rb-webdav-url"
              value={draft.webdav.url}
              placeholder={v3t('backup.field.webdavUrlPlaceholder')}
              onChange={(e) =>
                onDraftChange((prev) => ({
                  ...prev,
                  webdav: { ...prev.webdav, url: e.target.value },
                }))
              }
              className="h-8 font-mono text-[0.75rem]"
            />
          </div>

          <div className="space-y-1">
            <Label
              htmlFor="rb-webdav-path"
              className="flex items-center justify-between text-[0.71875rem]"
            >
              <span>{v3t('backup.field.webdavBasePath')}</span>
              <span className="font-normal text-ink-3">
                {v3t('backup.field.webdavBasePathHint')}
              </span>
            </Label>
            <Input
              id="rb-webdav-path"
              value={draft.webdav.basePath}
              placeholder="/zevan-backups"
              onChange={(e) =>
                onDraftChange((prev) => ({
                  ...prev,
                  webdav: { ...prev.webdav, basePath: e.target.value },
                }))
              }
              className="h-8 font-mono text-[0.75rem]"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="rb-webdav-user" className="text-[0.71875rem]">
              {v3t('backup.field.webdavUsername')}
            </Label>
            <Input
              id="rb-webdav-user"
              value={draft.webdav.username}
              onChange={(e) =>
                onDraftChange((prev) => ({
                  ...prev,
                  webdav: { ...prev.webdav, username: e.target.value },
                }))
              }
              className="h-8 text-[0.75rem]"
            />
          </div>

          <SecretFieldRow
            id="rb-webdav-pass"
            label={v3t('backup.field.webdavPassword')}
            hint={v3t('backup.field.webdavPasswordHint')}
            value={draft.passwordInput}
            hasSaved={savedConfig.hasPassword}
            cleared={draft.clearPassword}
            onValueChange={(val) =>
              onDraftChange((prev) => ({
                ...prev,
                passwordInput: val,
                clearPassword: val.length > 0 ? false : prev.clearPassword,
              }))
            }
            onToggleClear={() =>
              onDraftChange((prev) => ({ ...prev, clearPassword: !prev.clearPassword }))
            }
          />
        </div>
      )}

      {draft.provider === 's3' && (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label
              htmlFor="rb-s3-endpoint"
              className="flex items-center justify-between text-[0.71875rem]"
            >
              <span>{v3t('backup.field.s3Endpoint')}</span>
              <span className="font-normal text-ink-3">{v3t('backup.field.s3EndpointHint')}</span>
            </Label>
            <Input
              id="rb-s3-endpoint"
              value={draft.s3.endpoint}
              placeholder={v3t('backup.field.s3EndpointPlaceholder')}
              onChange={(e) =>
                onDraftChange((prev) => ({
                  ...prev,
                  s3: { ...prev.s3, endpoint: e.target.value },
                }))
              }
              className="h-8 font-mono text-[0.75rem]"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="rb-s3-bucket" className="text-[0.71875rem]">
              {v3t('backup.field.s3Bucket')}
            </Label>
            <Input
              id="rb-s3-bucket"
              value={draft.s3.bucket}
              placeholder="zevan-vault"
              onChange={(e) =>
                onDraftChange((prev) => ({
                  ...prev,
                  s3: { ...prev.s3, bucket: e.target.value },
                }))
              }
              className="h-8 font-mono text-[0.75rem]"
            />
          </div>

          <div className="space-y-1">
            <Label
              htmlFor="rb-s3-region"
              className="flex items-center justify-between text-[0.71875rem]"
            >
              <span>{v3t('backup.field.s3Region')}</span>
              <span className="font-normal text-ink-3">{v3t('backup.field.s3RegionHint')}</span>
            </Label>
            <Input
              id="rb-s3-region"
              value={draft.s3.region}
              placeholder="auto"
              onChange={(e) =>
                onDraftChange((prev) => ({
                  ...prev,
                  s3: { ...prev.s3, region: e.target.value },
                }))
              }
              className="h-8 font-mono text-[0.75rem]"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="rb-s3-prefix" className="text-[0.71875rem]">
              {v3t('backup.field.s3Prefix')}
            </Label>
            <Input
              id="rb-s3-prefix"
              value={draft.s3.prefix}
              placeholder="zevan-backups/"
              onChange={(e) =>
                onDraftChange((prev) => ({
                  ...prev,
                  s3: { ...prev.s3, prefix: e.target.value },
                }))
              }
              className="h-8 font-mono text-[0.75rem]"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="rb-s3-access" className="text-[0.71875rem]">
              {v3t('backup.field.s3AccessKeyId')}
            </Label>
            <Input
              id="rb-s3-access"
              value={draft.s3.accessKeyId}
              onChange={(e) =>
                onDraftChange((prev) => ({
                  ...prev,
                  s3: { ...prev.s3, accessKeyId: e.target.value },
                }))
              }
              className="h-8 font-mono text-[0.75rem]"
            />
          </div>

          <SecretFieldRow
            id="rb-s3-secret"
            label={v3t('backup.field.s3SecretKey')}
            hint={v3t('backup.field.s3SecretKeyHint')}
            value={draft.secretKeyInput}
            hasSaved={savedConfig.hasSecretKey}
            cleared={draft.clearSecretKey}
            mono
            onValueChange={(val) =>
              onDraftChange((prev) => ({
                ...prev,
                secretKeyInput: val,
                clearSecretKey: val.length > 0 ? false : prev.clearSecretKey,
              }))
            }
            onToggleClear={() =>
              onDraftChange((prev) => ({ ...prev, clearSecretKey: !prev.clearSecretKey }))
            }
          />

          <label
            htmlFor="rb-s3-path-style"
            className="inline-flex cursor-pointer items-center gap-2 text-[0.75rem] text-ink-2 select-none hover:text-foreground sm:col-span-2"
          >
            <Checkbox
              id="rb-s3-path-style"
              checked={draft.s3.pathStyle}
              onCheckedChange={(checked) =>
                onDraftChange((prev) => ({
                  ...prev,
                  s3: { ...prev.s3, pathStyle: checked === true },
                }))
              }
              aria-label={v3t('backup.field.s3PathStyle')}
              className="rounded-[6px]"
            />
            <span>{v3t('backup.field.s3PathStyle')}</span>
          </label>
        </div>
      )}

      {draft.provider === 'github' && (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label
              htmlFor="rb-gh-repo"
              className="flex items-center justify-between text-[0.71875rem]"
            >
              <span>{v3t('backup.field.githubRepo')}</span>
              <span className="font-normal text-ink-3">{v3t('backup.field.githubRepoHint')}</span>
            </Label>
            <Input
              id="rb-gh-repo"
              value={draft.githubRepoSlug}
              placeholder={v3t('backup.field.githubRepoPlaceholder')}
              onChange={(e) =>
                onDraftChange((prev) => ({ ...prev, githubRepoSlug: e.target.value }))
              }
              className="h-8 font-mono text-[0.75rem]"
            />
          </div>

          <div className="grid grid-cols-[6rem_1fr] gap-2">
            <div className="space-y-1">
              <Label htmlFor="rb-gh-branch" className="text-[0.71875rem]">
                {v3t('backup.field.githubBranch')}
              </Label>
              <Input
                id="rb-gh-branch"
                value={draft.githubBranch}
                placeholder="main"
                onChange={(e) =>
                  onDraftChange((prev) => ({ ...prev, githubBranch: e.target.value }))
                }
                className="h-8 font-mono text-[0.75rem]"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="rb-gh-path" className="text-[0.71875rem]">
                {v3t('backup.field.githubPath')}
              </Label>
              <Input
                id="rb-gh-path"
                value={draft.githubPath}
                placeholder="zevan-backups"
                onChange={(e) => onDraftChange((prev) => ({ ...prev, githubPath: e.target.value }))}
                className="h-8 font-mono text-[0.75rem]"
              />
            </div>
          </div>

          <div className="sm:col-span-2">
            <SecretFieldRow
              id="rb-gh-token"
              label={v3t('backup.field.githubToken')}
              hint={v3t('backup.field.githubTokenHint')}
              value={draft.tokenInput}
              hasSaved={savedConfig.hasToken}
              cleared={draft.clearToken}
              mono
              onValueChange={(val) =>
                onDraftChange((prev) => ({
                  ...prev,
                  tokenInput: val,
                  clearToken: val.length > 0 ? false : prev.clearToken,
                }))
              }
              onToggleClear={() =>
                onDraftChange((prev) => ({ ...prev, clearToken: !prev.clearToken }))
              }
            />
          </div>

          <div className="flex items-start gap-2 rounded-[7px] border border-border bg-card px-3 py-2 text-[0.71875rem] leading-relaxed text-ink-2 sm:col-span-2">
            <ShieldWarning className="mt-0.5 size-3.5 shrink-0 text-ink-2" aria-hidden="true" />
            <span>{v3t('backup.field.githubSafetyBanner')}</span>
          </div>
        </div>
      )}

      <div className="space-y-2.5 border-t border-border pt-3">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <label
            htmlFor="rb-encrypt"
            className="inline-flex cursor-pointer items-center gap-2 text-[0.75rem] text-foreground select-none"
          >
            <Checkbox
              id="rb-encrypt"
              checked={draft.encrypt}
              onCheckedChange={(checked) =>
                onDraftChange((prev) => ({ ...prev, encrypt: checked === true }))
              }
              aria-label={v3t('backup.field.encryptLabel')}
              className="rounded-[6px]"
            />
            <span>{v3t('backup.field.encryptLabel')}</span>
          </label>

          <label
            htmlFor="rb-include-skills"
            className="inline-flex cursor-pointer items-center gap-2 text-[0.75rem] text-ink-2 select-none hover:text-foreground"
          >
            <Checkbox
              id="rb-include-skills"
              checked={draft.includeSkills}
              onCheckedChange={(checked) =>
                onDraftChange((prev) => ({ ...prev, includeSkills: checked === true }))
              }
              aria-label={v3t('backup.field.includeSkillsLabel')}
              className="rounded-[6px]"
            />
            <span>{v3t('backup.field.includeSkillsLabel')}</span>
          </label>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label
              htmlFor="rb-max-upload-mb"
              className="flex items-center justify-between text-[0.71875rem]"
            >
              <span>{v3t('backup.limits.maxUploadLabel')}</span>
              <span className="font-normal tabular-nums text-ink-3">
                {v3t('backup.limits.maxUploadHint')}
              </span>
            </Label>
            <div className="relative">
              <Input
                id="rb-max-upload-mb"
                type="number"
                min={REMOTE_BACKUP_MIN_UPLOAD_MB}
                max={REMOTE_BACKUP_MAX_UPLOAD_MB}
                step={1}
                disabled={busy}
                aria-label={v3t('backup.limits.maxUploadAria')}
                value={maxUploadInput}
                onChange={(e) => {
                  const raw = e.target.value;
                  setMaxUploadInput(raw);
                  const parsed = Number(raw);
                  if (raw.trim() !== '' && Number.isFinite(parsed)) {
                    onDraftChange((prev) => ({ ...prev, maxUploadMb: Math.round(parsed) }));
                  }
                }}
                onBlur={() => {
                  const parsed =
                    maxUploadInput.trim() === ''
                      ? REMOTE_BACKUP_DEFAULT_UPLOAD_MB
                      : Number(maxUploadInput);
                  const clamped = clampRemoteBackupUploadMb(parsed);
                  setMaxUploadInput(String(clamped));
                  onDraftChange((prev) => ({ ...prev, maxUploadMb: clamped }));
                }}
                className="h-7.5 pr-10 text-[0.75rem] tabular-nums"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-[0.6875rem] font-medium text-ink-3"
              >
                MB
              </span>
            </div>
          </div>

          <div className="space-y-1">
            <Label className="text-[0.71875rem]">{v3t('backup.limits.skipSkillLabel')}</Label>
            <Select
              value={skipValue}
              disabled={busy}
              onValueChange={(next) => {
                const parsed = Number(next);
                onDraftChange((prev) => ({
                  ...prev,
                  skipSkillOverMb: parsed > 0 ? parsed : null,
                }));
              }}
            >
              <SelectTrigger
                data-backup-skip-skill-select="true"
                aria-label={v3t('backup.limits.skipSkillAria')}
                className="h-7.5 tabular-nums"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start" className="rounded-[9px]">
                <SelectItem value="0" className="rounded-[6px]">
                  {v3t('backup.limits.skipOff')}
                </SelectItem>
                {SKIP_SKILL_OPTIONS.map((mb) => (
                  <SelectItem key={mb} value={String(mb)} className="rounded-[6px]">
                    {v3t('backup.limits.skipOption', { mb })}
                  </SelectItem>
                ))}
                {hasCustomSkipValue && draft.skipSkillOverMb !== null && (
                  <SelectItem value={String(draft.skipSkillOverMb)} className="rounded-[6px]">
                    {v3t('backup.limits.skipOption', { mb: draft.skipSkillOverMb })}
                  </SelectItem>
                )}
              </SelectContent>
            </Select>
          </div>
        </div>

        {showGithubLimitWarning ? (
          <div
            data-backup-github-limit-warning="true"
            className="flex items-start gap-2 rounded-[7px] border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[0.71875rem] leading-relaxed text-amber-800 dark:text-amber-200"
          >
            <WarningCircle weight="fill" className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{v3t('backup.limits.githubWarning')}</span>
          </div>
        ) : null}

        {draft.encrypt ? (
          <SecretFieldRow
            id="rb-passphrase"
            label={v3t('backup.field.passphraseLabel')}
            value={draft.passphraseInput}
            hasSaved={savedConfig.hasPassphrase}
            cleared={draft.clearPassphrase}
            placeholderWhenEmpty={v3t('backup.field.passphrasePlaceholder')}
            onValueChange={(val) =>
              onDraftChange((prev) => ({
                ...prev,
                passphraseInput: val,
                clearPassphrase: val.length > 0 ? false : prev.clearPassphrase,
              }))
            }
            onToggleClear={() =>
              onDraftChange((prev) => ({ ...prev, clearPassphrase: !prev.clearPassphrase }))
            }
          />
        ) : (
          <div className="flex items-start gap-2 rounded-[7px] border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[0.71875rem] leading-relaxed text-amber-800 dark:text-amber-200">
            <WarningCircle weight="fill" className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{v3t('backup.field.unencryptedWarning')}</span>
          </div>
        )}
      </div>

      <FieldError message={formError} />

      {testResult && (
        <div
          className={cn(
            'flex items-start gap-2 rounded-[7px] border px-3 py-2 text-[0.71875rem]',
            testResult.ok
              ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
              : 'border-destructive/30 bg-destructive/10 text-destructive',
          )}
        >
          {testResult.ok ? (
            <CheckCircle weight="fill" className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <WarningCircle weight="fill" className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          )}
          <span className="break-words">{testResult.message}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-remote-test-btn="true"
          disabled={busy}
          onClick={onTest}
        >
          {testing ? v3t('backup.form.testing') : v3t('backup.form.testBtn')}
        </Button>

        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button type="button" variant="default" size="sm" disabled={busy} onClick={onSave}>
            {saving ? v3t('backup.form.saving') : v3t('backup.form.saveBtn')}
          </Button>
        </div>
      </div>
    </div>
  );
}

export type RemoteTestFeedback = Pick<RemoteBackupTestResult, 'ok' | 'message'>;
