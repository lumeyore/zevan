import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SettingsResponse, UpdateSettingsResult } from '@/lib/api';

const apiMocks = vi.hoisted(() => ({
  getSettings: vi.fn<() => Promise<SettingsResponse>>(),
  updateSettings:
    vi.fn<
      (payload: {
        revision: string;
        config: SettingsResponse['config'];
      }) => Promise<UpdateSettingsResult>
    >(),
}));

vi.mock('@/lib/api', () => ({
  getSettings: apiMocks.getSettings,
  updateSettings: apiMocks.updateSettings,
}));

vi.mock('@/lib/tauri', () => ({
  isTauriDesktop: () => false,
  refreshDesktopLocale: vi.fn(() => Promise.resolve()),
}));

import { hasPendingLocalLanguageWrite } from '@/lib/locale-store';
import {
  enqueueSettingsWrite,
  mergeSyncedLanguageSettings,
  persistLanguagePreference,
  resetLanguagePersistQueueForTests,
  subscribeLanguageSettingsSynced,
} from '@/lib/locale-sync';
import { readPageCache, writePageCache } from '@/lib/page-cache';

function makeSettings(revision: string, language: 'system' | 'en' | 'ja'): SettingsResponse {
  return {
    dataDir: '/tmp/zevan-demo',
    version: '0.2.1',
    repositoryUrl: 'https://github.com/lumeyore/zevan',
    revision,
    resolvedLanguage: language === 'system' ? 'en' : language,
    freezeSessionTools: false,
    frozenPendingSessions: 0,
    seenClientNames: [],
    autostart: { supported: false, enabled: false },
    config: {
      listen: '127.0.0.1:18765',
      callLogRetentionDays: 30,
      recordCallPayloads: true,
      freezeSessionTools: false,
      closeToTray: true,
      autoCheckUpdates: true,
      language,
    } as SettingsResponse['config'],
  };
}

describe('locale-sync revision broadcast and ABA persistSeq deduplication', () => {
  afterEach(() => {
    resetLanguagePersistQueueForTests();
    vi.resetAllMocks();
  });

  it('collapses rapid ABA switches (en -> ja -> en) into a single PUT even when first GET is in flight', async () => {
    let releaseFirstGet!: (value: SettingsResponse) => void;
    apiMocks.getSettings
      .mockImplementationOnce(
        () =>
          new Promise<SettingsResponse>((resolve) => {
            releaseFirstGet = resolve;
          }),
      )
      .mockResolvedValueOnce(makeSettings('rev-1', 'en'));
    apiMocks.updateSettings.mockResolvedValueOnce({
      revision: 'rev-2',
      resolvedLanguage: 'en',
      restartRequired: false,
    } as UpdateSettingsResult);

    const p1 = persistLanguagePreference('en');
    // Let p1 enter its in-flight GET before queuing ja -> en.
    await Promise.resolve();
    const p2 = persistLanguagePreference('ja');
    const p3 = persistLanguagePreference('en');

    releaseFirstGet(makeSettings('rev-1', 'en'));

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toBeNull();
    expect(r2).toBeNull();
    expect(r3).toBe('en');
    expect(apiMocks.getSettings).toHaveBeenCalledTimes(2);
    expect(apiMocks.updateSettings).toHaveBeenCalledTimes(1);
    expect(apiMocks.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        revision: 'rev-1',
        config: expect.objectContaining({ language: 'en' }),
      }),
    );
  });

  it('broadcasts updated revision and merges language without clobbering unsaved fields', async () => {
    const initial = makeSettings('rev-1', 'en');
    apiMocks.getSettings.mockResolvedValueOnce(initial);
    apiMocks.updateSettings.mockResolvedValueOnce({
      revision: 'rev-2',
      resolvedLanguage: 'ja',
      restartRequired: false,
    } as UpdateSettingsResult);

    const received: SettingsResponse[] = [];
    const unsubscribe = subscribeLanguageSettingsSynced((updated) => {
      received.push(updated);
    });

    const resolved = await persistLanguagePreference('ja');
    unsubscribe();

    expect(resolved).toBe('ja');
    expect(received).toHaveLength(1);
    expect(received[0]?.revision).toBe('rev-2');
    expect(received[0]?.config.language).toBe('ja');

    const localSnapshot = {
      ...initial,
      config: { ...initial.config, closeToTray: false },
    };
    const merged = mergeSyncedLanguageSettings(localSnapshot, received[0]);
    expect(merged.revision).toBe('rev-2');
    expect(merged.resolvedLanguage).toBe('ja');
    expect(merged.config.language).toBe('ja');
    expect(merged.config.closeToTray).toBe(false);
  });

  it('serializes persistLanguagePreference and enqueueSettingsWrite on one queue sharing the latest revision', async () => {
    const initial = makeSettings('rev-1', 'en');
    writePageCache('settings:data', initial);

    let releaseLangPut!: (value: UpdateSettingsResult) => void;
    apiMocks.getSettings.mockResolvedValueOnce(initial);
    apiMocks.updateSettings
      .mockImplementationOnce(
        () =>
          new Promise<UpdateSettingsResult>((resolve) => {
            releaseLangPut = resolve;
          }),
      )
      .mockResolvedValueOnce({
        revision: 'rev-3',
        resolvedLanguage: 'ja',
        restartRequired: false,
      } as UpdateSettingsResult);

    const langPromise = persistLanguagePreference('ja');
    expect(hasPendingLocalLanguageWrite()).toBe(true);
    await Promise.resolve();
    await Promise.resolve();

    const togglePromise = enqueueSettingsWrite((latest) => ({
      ...latest.config,
      closeToTray: false,
    }));

    // Toggle write must wait for the in-flight language write instead of sending stale rev-1.
    expect(apiMocks.updateSettings).toHaveBeenCalledTimes(1);

    releaseLangPut({
      revision: 'rev-2',
      resolvedLanguage: 'ja',
      restartRequired: false,
    } as UpdateSettingsResult);

    const [langRes, toggleRes] = await Promise.all([langPromise, togglePromise]);
    expect(langRes).toBe('ja');
    expect(toggleRes.result.revision).toBe('rev-3');
    expect(hasPendingLocalLanguageWrite()).toBe(false);
    expect(apiMocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(apiMocks.updateSettings).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        revision: 'rev-1',
        config: expect.objectContaining({ language: 'ja', closeToTray: true }),
      }),
    );
    expect(apiMocks.updateSettings).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        revision: 'rev-2',
        config: expect.objectContaining({ language: 'ja', closeToTray: false }),
      }),
    );
    expect(readPageCache<SettingsResponse>('settings:data')?.revision).toBe('rev-3');
  });

  it('clears pending flag and keeps subsequent settings writes running after a language write failure', async () => {
    const initial = makeSettings('rev-5', 'en');
    writePageCache('settings:data', initial);

    apiMocks.getSettings.mockResolvedValueOnce(initial);
    apiMocks.updateSettings.mockRejectedValueOnce(new Error('disk busy')).mockResolvedValueOnce({
      revision: 'rev-6',
      resolvedLanguage: 'en',
      restartRequired: false,
    } as UpdateSettingsResult);

    const failedLang = persistLanguagePreference('ja');
    const nextWrite = enqueueSettingsWrite((latest) => ({
      ...latest.config,
      autoCheckUpdates: false,
    }));

    await expect(failedLang).rejects.toThrow('disk busy');
    const writeRes = await nextWrite;
    expect(hasPendingLocalLanguageWrite()).toBe(false);
    expect(writeRes.result.revision).toBe('rev-6');
    expect(apiMocks.updateSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        revision: 'rev-5',
        config: expect.objectContaining({ autoCheckUpdates: false }),
      }),
    );
  });
});
