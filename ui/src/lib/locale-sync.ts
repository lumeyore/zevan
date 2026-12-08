import {
  type AppConfig,
  getSettings,
  type SettingsResponse,
  type UpdateSettingsResult,
  updateSettings,
} from '@/lib/api';
import { isResolvedLanguage, type ResolvedLanguage, type UiLanguage } from '@/lib/locale-core';
import { beginLocalLanguageWrite } from '@/lib/locale-store';
import { clearPageCache, readPageCache, writePageCache } from '@/lib/page-cache';
import { isTauriDesktop, refreshDesktopLocale } from '@/lib/tauri';

export interface EnqueuedSettingsWriteResult {
  result: UpdateSettingsResult;
  updated: SettingsResponse;
}

let settingsWriteChain: Promise<void> = Promise.resolve();
let latestPersistSeq = 0;
const settingsSyncedListeners = new Set<(updated: SettingsResponse) => void>();

function commitSyncedSettings(updated: SettingsResponse): void {
  writePageCache('settings:data', updated);
  for (const listener of settingsSyncedListeners) {
    listener(updated);
  }
}

/** Subscribes to SettingsResponse updates committed through the shared settings write queue. */
export function subscribeLanguageSettingsSynced(
  listener: (updated: SettingsResponse) => void,
): () => void {
  settingsSyncedListeners.add(listener);
  return () => {
    settingsSyncedListeners.delete(listener);
  };
}

/** Merges synced revision and language into an existing SettingsResponse without clobbering other fields. */
export function mergeSyncedLanguageSettings(
  current: SettingsResponse | null,
  updated: SettingsResponse,
): SettingsResponse {
  if (!current) return updated;
  return {
    ...current,
    revision: updated.revision,
    resolvedLanguage: updated.resolvedLanguage,
    config: {
      ...current.config,
      language: updated.config.language,
    },
  };
}

/**
 * Serializes a settings mutation onto the single module-level write queue shared with
 * language persistence so concurrent writes always read and commit the latest revision.
 */
export function enqueueSettingsWrite(
  buildConfig: (latest: SettingsResponse) => AppConfig,
  getFallback?: () => SettingsResponse | null,
): Promise<EnqueuedSettingsWriteResult> {
  const task = settingsWriteChain.then(async (): Promise<EnqueuedSettingsWriteResult> => {
    const latest =
      readPageCache<SettingsResponse>('settings:data') ?? getFallback?.() ?? (await getSettings());

    const nextConfig = buildConfig(latest);
    const result = await updateSettings({
      revision: latest.revision,
      config: nextConfig,
    });

    const resolved = isResolvedLanguage(result.resolvedLanguage)
      ? result.resolvedLanguage
      : latest.resolvedLanguage;

    const updated: SettingsResponse = {
      ...latest,
      revision: result.revision,
      resolvedLanguage: resolved,
      freezeSessionTools: nextConfig.freezeSessionTools,
      frozenPendingSessions: nextConfig.freezeSessionTools ? latest.frozenPendingSessions : 0,
      config: nextConfig,
    };
    commitSyncedSettings(updated);
    return { result, updated };
  });

  settingsWriteChain = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

/**
 * Persists a UI language preference to `config.json` via `PUT /api/v1/settings`
 * using serialized latest-wins writes keyed by monotonic sequence to prevent ABA duplicate writes.
 */
export function persistLanguagePreference(
  nextLanguage: UiLanguage,
): Promise<ResolvedLanguage | null> {
  const mySeq = ++latestPersistSeq;
  const releasePending = beginLocalLanguageWrite();

  const task = settingsWriteChain
    .then(async (): Promise<ResolvedLanguage | null> => {
      if (mySeq !== latestPersistSeq) {
        return null;
      }

      const latest = await getSettings();
      if (mySeq !== latestPersistSeq) {
        return null;
      }

      const nextConfig: AppConfig = { ...latest.config, language: nextLanguage };
      const res = await updateSettings({
        revision: latest.revision,
        config: nextConfig,
      });

      const resolved = isResolvedLanguage(res.resolvedLanguage)
        ? res.resolvedLanguage
        : latest.resolvedLanguage;

      const updated: SettingsResponse = {
        ...latest,
        revision: res.revision,
        resolvedLanguage: resolved,
        config: nextConfig,
      };
      commitSyncedSettings(updated);

      if (isTauriDesktop()) {
        void refreshDesktopLocale().catch(() => {});
      }

      return resolved;
    })
    .finally(releasePending);

  settingsWriteChain = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

/** Resets serialized persistence queue state between unit tests. */
export function resetLanguagePersistQueueForTests(): void {
  settingsWriteChain = Promise.resolve();
  latestPersistSeq = 0;
  settingsSyncedListeners.clear();
  clearPageCache('settings:data');
}
