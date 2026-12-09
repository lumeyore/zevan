import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RuntimeDraftValues, SettingsRuntimeCard } from '@/components/settings-runtime-card';
import type { SettingsResponse } from '@/lib/api';
import * as api from '@/lib/api';
import { resetCacheProtectionState } from '@/lib/cache-protection';
import { clearPageCache } from '@/lib/page-cache';
import { appToast } from '@/lib/toast';
import { SettingsPage } from '@/pages/settings-page';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/info-tooltip', () => ({
  InfoTooltip: ({ ariaLabel, content }: { ariaLabel: string; content: ReactNode }) =>
    createElement(
      'button',
      { type: 'button', 'aria-label': ariaLabel, 'data-tooltip-content': String(content) },
      'i',
    ),
}));

vi.mock('@/components/motion/button/stateful', () => ({
  StatefulButton: ({
    children,
    onClick,
    className,
  }: {
    children?: ReactNode;
    onClick?: () => void;
    className?: string;
  }) => createElement('button', { type: 'button', onClick, className }, children),
}));

const BASE_DRAFTS: RuntimeDraftValues = {
  listen: '127.0.0.1:18765',
  retentionDays: '30',
  recordPayloads: true,
  freezeSessionTools: false,
  onDemandToolDiscovery: false,
};

const EMPTY_ERRORS = {
  listen: null,
  retentionDays: null,
};

function makeSettingsResponse(overrides?: {
  freezeSessionTools?: boolean;
  frozenPendingSessions?: number;
}): SettingsResponse {
  const freezeSessionTools = overrides?.freezeSessionTools ?? false;
  return {
    revision: 'rev-1',
    dataDir: 'D:/Workspaces/zevan-test',
    version: '0.2.0-rc0',
    repositoryUrl: 'https://github.com/lumeyore/zevan',
    freezeSessionTools,
    frozenPendingSessions: overrides?.frozenPendingSessions ?? 0,
    resolvedLanguage: 'en',
    seenClientNames: [],
    autostart: { supported: false, enabled: false },
    config: {
      schemaVersion: 1,
      listen: '127.0.0.1:18765',
      adminToken: 'zv_adm_test_1',
      entryTokens: [],
      agents: {},
      idleStopMinutes: 15,
      sessionIdleMinutes: 30,
      toolNameBudget: 48,
      callLogRetentionDays: 30,
      callIdleTimeoutSec: 300,
      recordCallPayloads: true,
      freezeSessionTools,
      onDemandToolDiscovery: false,
      onDemandToolThreshold: 30,
      language: 'system',
      closeToTray: true,
      autoCheckUpdates: true,
    },
  };
}

function invokeReactClick(el: MiniElement | null) {
  const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  expect(propsKey).toBeDefined();
  const props = (el as unknown as Record<string, { onClick?: () => void }>)[propsKey as string];
  props.onClick?.();
}

describe('SettingsRuntimeCard & SettingsPage cache protection', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    resetCacheProtectionState();
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  it('renders only the 5 retained runtime fields with InfoTooltips and matches sync button states', () => {
    const offHtml = renderToStaticMarkup(
      createElement(SettingsRuntimeCard, {
        dataDir: 'D:/Workspaces/zevan-test',
        drafts: BASE_DRAFTS,
        errors: EMPTY_ERRORS,
        savedFreezeSessionTools: false,
        frozenPendingSessions: 0,
        syncingTools: false,
        onTextChange: () => {},
        onRecordPayloadsChange: () => {},
        onFreezeSessionToolsChange: () => {},
        onOnDemandToolDiscoveryChange: () => {},
        onSyncTools: () => {},
      }),
    );

    const expectedTooltips: Array<[string, string]> = [
      ['监听地址说明', '本地网关监听的 IP 与端口，默认仅监听本机回环地址，修改后需重启生效。'],
      ['日志保留说明', '本地调用日志的保留天数，超出后自动清理旧记录。'],
      ['记录调用入参/出参说明', '开启后自动脱敏并记录每次工具调用的请求入参与返回结果'],
      [
        '前缀缓存保护说明',
        '开启后，进行中的对话不再自动刷新工具列表，可减少前缀缓存失效；新增或停用服务需新开对话生效，或点右侧「同步」手动推送。',
      ],
      [
        '工具按需发现说明',
        '开启后，可见工具数超过 10 个时自动折叠为 zevan__find_tools 与 zevan__call_tool 按需发现；如需全量暴露，可在网关地址后加 ?tools=all。',
      ],
    ];
    for (const [ariaLabel, snippet] of expectedTooltips) {
      expect(offHtml).toContain(`aria-label="${ariaLabel}"`);
      expect(offHtml).toContain(snippet);
    }
    expect(offHtml).not.toContain('Claude Code');
    expect(offHtml).not.toContain('Antigravity');
    for (const removed of ['实例空闲回收', '会话超时', '工具名长度上限']) {
      expect(offHtml).not.toContain(removed);
    }
    expect(offHtml).toContain('修改后需重启');
    expect(offHtml).not.toContain('已同步');
    expect(offHtml).not.toContain('同步 (');

    // Saved enabled + 0 pending syncs: shows muted disabled "Synced" button without pill radius
    const syncedHtml = renderToStaticMarkup(
      createElement(SettingsRuntimeCard, {
        dataDir: 'D:/Workspaces/zevan-test',
        drafts: { ...BASE_DRAFTS, freezeSessionTools: true },
        errors: EMPTY_ERRORS,
        savedFreezeSessionTools: true,
        frozenPendingSessions: 0,
        syncingTools: false,
        onTextChange: () => {},
        onRecordPayloadsChange: () => {},
        onFreezeSessionToolsChange: () => {},
        onOnDemandToolDiscoveryChange: () => {},
        onSyncTools: () => {},
      }),
    );
    expect(syncedHtml).toContain('已同步');
    expect(syncedHtml).toContain('rounded-[6px]');
    expect(syncedHtml).not.toContain('rounded-full border');

    // Saved enabled + 2 pending syncs: shows amber dot and "Sync (2)" button
    const pendingHtml = renderToStaticMarkup(
      createElement(SettingsRuntimeCard, {
        dataDir: 'D:/Workspaces/zevan-test',
        drafts: { ...BASE_DRAFTS, freezeSessionTools: true },
        errors: EMPTY_ERRORS,
        savedFreezeSessionTools: true,
        frozenPendingSessions: 2,
        syncingTools: false,
        onTextChange: () => {},
        onRecordPayloadsChange: () => {},
        onFreezeSessionToolsChange: () => {},
        onOnDemandToolDiscoveryChange: () => {},
        onSyncTools: () => {},
      }),
    );
    expect(pendingHtml).toContain('同步 (2)');
    expect(pendingHtml).toContain('bg-amber-500');
  });

  it('tracks dirty state, saves freezeSessionTools, and syncs pending sessions', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const getSettingsSpy = vi
      .spyOn(api, 'getSettings')
      .mockResolvedValueOnce(
        makeSettingsResponse({ freezeSessionTools: true, frozenPendingSessions: 2 }),
      )
      .mockResolvedValueOnce(
        makeSettingsResponse({ freezeSessionTools: false, frozenPendingSessions: 0 }),
      );
    const updateSettingsSpy = vi.spyOn(api, 'updateSettings').mockResolvedValueOnce({
      ok: true,
      revision: 'rev-2',
      restartRequired: false,
      resolvedLanguage: 'en',
    });
    const syncSpy = vi.spyOn(api, 'syncSessionTools').mockResolvedValueOnce({ synced: 2 });
    const toastSpy = vi.spyOn(appToast, 'success');
    const onSaved = vi.fn();
    const onDirtyChange = vi.fn();

    try {
      await act(async () => {
        root.render(createElement(SettingsPage, { refreshTrigger: 0, onSaved, onDirtyChange }));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(getSettingsSpy).toHaveBeenCalledTimes(1);
      const syncBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && (el.textContent || '').includes('同步 (2)'),
      );
      expect(syncBtn).not.toBeNull();
      expect(syncBtn?.getAttribute('class') || '').toContain('rounded-[6px]');
      expect(syncBtn?.getAttribute('class') || '').not.toContain('rounded-full');

      await act(async () => {
        invokeReactClick(syncBtn);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(toastSpy).toHaveBeenCalledWith('已同步 2 个进行中的对话');
      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain('已同步');

      // Toggling prefix cache protection increments dirty count and preserves hidden backend fields on save
      const freezeSwitch = host.findFirst((el) => el.getAttribute('aria-label') === '前缀缓存保护');
      expect(freezeSwitch).not.toBeNull();
      await act(async () => {
        invokeReactClick(freezeSwitch);
      });
      expect(onDirtyChange).toHaveBeenLastCalledWith(1);

      const saveBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && (el.textContent || '').trim() === '保存',
      );
      expect(saveBtn).not.toBeNull();
      await act(async () => {
        invokeReactClick(saveBtn);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(updateSettingsSpy).toHaveBeenCalledTimes(1);
      expect(updateSettingsSpy.mock.calls[0]?.[0].config).toMatchObject({
        listen: '127.0.0.1:18765',
        callLogRetentionDays: 30,
        recordCallPayloads: true,
        freezeSessionTools: false,
        idleStopMinutes: 15,
        sessionIdleMinutes: 30,
        toolNameBudget: 48,
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
