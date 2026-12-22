import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildBackupDiffEntries,
  countDirtyRuntimeFields,
  exportAndDownloadBackup,
  summarizeBackupImportCounts,
} from '@/components/settings-helpers';
import type { AppConfig } from '@/lib/api';
import type { BackupImportResult, BackupPreviewResult } from '@/lib/generated';
import { validateIntSetting, validateListenAddress } from '@/pages/settings-page';
import { makeRemoteBackupConfig } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

function makeAppConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    schemaVersion: 2,
    listen: '127.0.0.1:18765',
    adminToken: 'zv_adm_test',
    entryTokens: [],
    agents: {},
    toolNameBudget: 64,
    idleStopMinutes: 10,
    sessionIdleMinutes: 30,
    callLogRetentionDays: 30,
    callIdleTimeoutSec: 300,
    recordCallPayloads: true,
    closeToTray: true,
    autoCheckUpdates: false,
    freezeSessionTools: false,
    onDemandToolDiscovery: false,
    onDemandToolThreshold: 8,
    language: 'system',
    skills: {
      defaultInstallMode: 'link',
      storeDir: null,
      gitExclude: true,
      maxVersionsPerSkill: 20,
    },
    remoteBackup: makeRemoteBackupConfig(),
    ...overrides,
  };
}

describe('settings-page runtime validation contract', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('allows only 127.0.0.1 loopback listen addresses and rejects IPv6 or invalid ports', () => {
    expect(validateListenAddress('127.0.0.1:18765')).toBeNull();
    expect(validateListenAddress('127.0.0.1:1')).toBeNull();
    expect(validateListenAddress('127.0.0.1:65535')).toBeNull();

    expect(validateListenAddress('[::1]:18765')).not.toBeNull();
    expect(validateListenAddress('0.0.0.0:18765')).not.toBeNull();
    expect(validateListenAddress('localhost:18765')).not.toBeNull();
    expect(validateListenAddress('127.0.0.1:0')).not.toBeNull();
    expect(validateListenAddress('127.0.0.1:65536')).not.toBeNull();
    expect(validateListenAddress('')).not.toBeNull();
  });

  it('enforces backend bounds for retentionDays integer setting', () => {
    expect(validateIntSetting('1', 1, 3650, '日志保留')).toBeNull();
    expect(validateIntSetting('3650', 1, 3650, '日志保留')).toBeNull();
    expect(validateIntSetting('0', 1, 3650, '日志保留')).not.toBeNull();
    expect(validateIntSetting('3651', 1, 3650, '日志保留')).not.toBeNull();
    expect(validateIntSetting('3.5', 1, 3650, '日志保留')).not.toBeNull();
    expect(validateIntSetting('', 1, 3650, '日志保留')).not.toBeNull();
  });

  it('tracks onDemandToolDiscovery dirty state with false default fallback', () => {
    const cfg = makeAppConfig({ onDemandToolDiscovery: false, onDemandToolThreshold: 12 });
    const baseDraft = {
      listen: cfg.listen,
      retentionDays: String(cfg.callLogRetentionDays),
      recordPayloads: cfg.recordCallPayloads,
      freezeSessionTools: cfg.freezeSessionTools,
      onDemandToolDiscovery: false,
    };
    expect(countDirtyRuntimeFields(baseDraft, cfg)).toBe(0);
    expect(countDirtyRuntimeFields({ ...baseDraft, onDemandToolDiscovery: true }, cfg)).toBe(1);
    const omittedCfg = {
      ...cfg,
      onDemandToolDiscovery: undefined as unknown as boolean,
    };
    expect(countDirtyRuntimeFields(baseDraft, omittedCfg)).toBe(0);
    expect(countDirtyRuntimeFields({ ...baseDraft, onDemandToolDiscovery: true }, omittedCfg)).toBe(
      1,
    );
  });

  it('passes includeSkills to backup exporter and builds skills diff/import summary', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    try {
      vi.stubGlobal('URL', {
        createObjectURL: vi.fn(() => 'blob:mock'),
        revokeObjectURL: vi.fn(),
      });
      const exporter = vi.fn().mockResolvedValue({
        skills: { skills: [{ dirName: 'code-review' }, { dirName: 'docs-writer' }] },
      });

      const desc = await exportAndDownloadBackup({
        redact: true,
        includeSkills: true,
        exporter,
        buildDesc: (file, count) => `${file} (${count})`,
      });
      expect(exporter).toHaveBeenCalledWith({ redact: true, includeSkills: true });
      expect(desc).toContain('(2)');

      const preview: BackupPreviewResult = {
        mode: 'merge',
        redactedFieldCount: 0,
        global: { added: ['g1'], overwritten: [], skipped: [] },
        projects: { added: [], overwritten: [], skipped: [] },
        projectUpstreams: { added: [], overwritten: [], skipped: [] },
        skills: { added: ['skill-a'], overwritten: ['skill-b'], skipped: [] },
        warnings: [],
      };
      const entries = buildBackupDiffEntries(
        preview,
        { global: 'Global', projects: 'Projects', projectUpstreams: 'PU', skills: 'Skills' },
        0,
        2,
      );
      expect(entries.map((e) => e.label)).toEqual(['Global', 'Projects', 'Skills']);

      const importRes: BackupImportResult = {
        ok: true,
        mode: 'merge',
        backupDir: '/tmp/bak',
        global: { added: ['g1'], overwritten: [], skipped: [] },
        projects: { added: ['p1'], overwritten: [], skipped: [] },
        projectUpstreams: { added: [], overwritten: [], skipped: [] },
        skills: { added: ['s1'], overwritten: ['s2'], skipped: [] },
        probedCount: 1,
      };
      expect(summarizeBackupImportCounts(importRes)).toEqual({
        services: 1,
        projects: 1,
        skills: 2,
      });
    } finally {
      dom.cleanup();
    }
  });
});
