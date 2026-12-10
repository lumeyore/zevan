import { type ComponentType, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { countDirtyRuntimeFields } from '@/components/settings-helpers';
import { EMPTY_RUNTIME_ERRORS, SettingsRuntimeCard } from '@/components/settings-runtime-card';
import type { AppConfig } from '@/lib/api';
import { validateIntSetting, validateListenAddress } from '@/pages/settings-page';

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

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
    ...overrides,
  };
}

describe('settings-page runtime validation contract', () => {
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

  it('tracks onDemandToolDiscovery dirty state with false default fallback and renders only the minimal switch in Core Runtime', () => {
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

    const html = renderToStaticMarkup(
      createElement(
        Provider,
        { delay: 0 },
        createElement(SettingsRuntimeCard, {
          dataDir: 'D:/Workspaces/demo/.zevan',
          drafts: baseDraft,
          errors: EMPTY_RUNTIME_ERRORS,
          savedFreezeSessionTools: false,
          frozenPendingSessions: 0,
          syncingTools: false,
          onTextChange: () => {},
          onRecordPayloadsChange: () => {},
          onFreezeSessionToolsChange: () => {},
          onOnDemandToolDiscoveryChange: () => {},
          onSyncTools: () => {},
        }),
      ),
    );
    expect(html).toContain('前缀缓存保护');
    expect(html).toContain('工具按需加载');
    expect(html).not.toContain('onDemandToolThreshold');
  });
});
