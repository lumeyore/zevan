import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RuntimeDraftValues, SettingsRuntimeCard } from '@/components/settings-runtime-card';
import type { SettingsResponse } from '@/lib/api';
import * as api from '@/lib/api';
import { resetCacheProtectionState } from '@/lib/cache-protection';
import { clearPageCache, readPageCache, writePageCache } from '@/lib/page-cache';
import * as pinnedApi from '@/lib/pinned-tools-api';
import { appToast } from '@/lib/toast';
import { SettingsPage } from '@/pages/settings-page';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/info-tooltip', () => ({
  InfoTooltip: ({
    ariaLabel,
    content,
    align,
  }: {
    ariaLabel: string;
    content: ReactNode;
    align?: string;
  }) =>
    createElement(
      'button',
      {
        type: 'button',
        'aria-label': ariaLabel,
        'data-tooltip-align': align ?? 'center',
        'data-tooltip-content': String(content),
      },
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

vi.mock('@/components/ui/controls', () => ({
  Checkbox: ({
    id,
    checked,
    disabled,
    onCheckedChange,
    'aria-label': ariaLabel,
  }: {
    id?: string;
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (next: boolean) => void;
    'aria-label'?: string;
  }) =>
    createElement('button', {
      id,
      type: 'button',
      role: 'checkbox',
      'aria-checked': checked ? 'true' : 'false',
      'aria-label': ariaLabel,
      disabled,
      onClick: () => onCheckedChange?.(!checked),
    }),
}));

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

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
  revision?: string;
  freezeSessionTools?: boolean;
  frozenPendingSessions?: number;
  onDemandToolDiscovery?: boolean;
  pinnedTools?: string[];
}): SettingsResponse {
  const freezeSessionTools = overrides?.freezeSessionTools ?? false;
  return {
    revision: overrides?.revision ?? 'rev-1',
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
      onDemandToolDiscovery: overrides?.onDemandToolDiscovery ?? false,
      onDemandToolThreshold: 30,
      pinnedTools: overrides?.pinnedTools,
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
        '工具按需加载说明',
        '开启后，超过 8 个工具的服务会折叠成一个入口，用到时再加载参数，8 个以内和已置顶的工具保持直接可用。Claude Code、Codex、Antigravity、Cursor、Qoder、pi、OpenCode、Kiro CLI、Kimi 和 ZCode 已自带工具搜索，无论是否开启都会收到全部工具；如需强制折叠，可在地址后加上 ?tools=on-demand。',
      ],
    ];
    for (const [ariaLabel, snippet] of expectedTooltips) {
      expect(offHtml).toContain(`aria-label="${ariaLabel}"`);
      expect(offHtml).toContain(snippet);
    }
    for (const nativeClient of [
      'Claude Code',
      'Codex',
      'Antigravity',
      'Cursor',
      'Qoder',
      'pi',
      'OpenCode',
      'Kiro CLI',
      'Kimi',
      'ZCode',
    ]) {
      expect(offHtml).toContain(nativeClient);
    }
    expect((offHtml.match(/data-tooltip-align="start"/g) ?? []).length).toBe(5);
    expect(offHtml).not.toContain('>*</span>');
    expect(offHtml).toContain('w-16 text-right tabular-nums');
    for (const removed of ['实例空闲回收', '会话超时', '工具名长度上限']) {
      expect(offHtml).not.toContain(removed);
    }
    expect(offHtml).toContain('修改后需重启');
    expect(offHtml).not.toContain('已同步');
    expect(offHtml).not.toContain('同步 (');
    const offVisibleText = offHtml.replace(/data-tooltip-content="[^"]*"/g, '');
    expect(offVisibleText).not.toContain('置顶常用工具');
    expect(offVisibleText).not.toContain('已置顶');

    // Enabling on-demand tool discovery reveals the global pin trigger button
    const onDemandHtml = renderToStaticMarkup(
      createElement(SettingsRuntimeCard, {
        dataDir: 'D:/Workspaces/zevan-test',
        drafts: { ...BASE_DRAFTS, onDemandToolDiscovery: true },
        errors: EMPTY_ERRORS,
        savedFreezeSessionTools: false,
        frozenPendingSessions: 0,
        syncingTools: false,
        globalPinnedCount: 3,
        onTextChange: () => {},
        onRecordPayloadsChange: () => {},
        onFreezeSessionToolsChange: () => {},
        onOnDemandToolDiscoveryChange: () => {},
        onSyncTools: () => {},
      }),
    );
    expect(onDemandHtml).toContain('已置顶 3');

    // Saved enabled + 0 pending syncs: hides the sync button completely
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
    expect(syncedHtml).not.toContain('已同步');
    expect(syncedHtml).not.toContain('同步 (');

    // Saved enabled + syncing in progress: keeps the sync button visible in syncing state
    const syncingHtml = renderToStaticMarkup(
      createElement(SettingsRuntimeCard, {
        dataDir: 'D:/Workspaces/zevan-test',
        drafts: { ...BASE_DRAFTS, freezeSessionTools: true },
        errors: EMPTY_ERRORS,
        savedFreezeSessionTools: true,
        frozenPendingSessions: 0,
        syncingTools: true,
        onTextChange: () => {},
        onRecordPayloadsChange: () => {},
        onFreezeSessionToolsChange: () => {},
        onOnDemandToolDiscoveryChange: () => {},
        onSyncTools: () => {},
      }),
    );
    expect(syncingHtml).toContain('同步中');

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
      expect(host.textContent).not.toContain('已同步');
      expect(host.textContent).not.toContain('同步 (');
      // Decorative card header badges and title-echoing autostart subtitle are omitted
      expect(host.textContent).not.toContain('即时生效');
      expect(host.textContent).not.toContain('安全迁移');
      expect(host.textContent).not.toContain('登录后后台静默启动');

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

  it('invalidates settings:data cache on global pin writes and avoids stale revision on immediate SettingsPage write', async () => {
    vi.spyOn(api, 'sendJson').mockResolvedValue({ project: null, pinnedTools: ['gh__search'] });
    writePageCache('settings:data', makeSettingsResponse({ revision: 'rev-1' }));

    await pinnedApi.updatePinnedTools({ project: 'alpha', pinnedTools: ['gh__search'] });
    expect(readPageCache<SettingsResponse>('settings:data')?.revision).toBe('rev-1');

    await pinnedApi.updatePinnedTools({ project: null, pinnedTools: ['gh__search'] });
    expect(readPageCache<SettingsResponse>('settings:data')).toBeUndefined();

    let resolveReload!: (res: SettingsResponse) => void;
    const reloadPromise = new Promise<SettingsResponse>((resolve) => {
      resolveReload = resolve;
    });
    const rev1 = makeSettingsResponse({ revision: 'rev-1', onDemandToolDiscovery: true });
    const rev2 = makeSettingsResponse({
      revision: 'rev-2',
      onDemandToolDiscovery: true,
      pinnedTools: ['gh__search'],
    });
    const getSettingsSpy = vi
      .spyOn(api, 'getSettings')
      .mockResolvedValueOnce(rev1)
      .mockReturnValueOnce(reloadPromise)
      .mockResolvedValueOnce(rev2);
    vi.spyOn(pinnedApi, 'fetchPinRecommendations').mockResolvedValue({
      project: null,
      totalCalls30d: 10,
      baseAlwaysExposedCalls30d: 0,
      baseExposedTools: 0,
      baseEstimatedTokens: 0,
      maxExposedTools: 24,
      maxRecommendedPins: 15,
      currentPinnedTools: [],
      candidates: [
        {
          toolId: 'gh__search',
          upstream: 'gh',
          toolName: 'search',
          calls30d: 10,
          estimatedTokens: 300,
          currentlyPinned: false,
          recommended: true,
        },
      ],
    });
    const updateSettingsSpy = vi.spyOn(api, 'updateSettings').mockResolvedValueOnce({
      ok: true,
      revision: 'rev-3',
      restartRequired: false,
      resolvedLanguage: 'en',
    });

    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      await act(async () => {
        root.render(createElement(SettingsPage, { refreshTrigger: 0, onSaved: () => {} }));
        await Promise.resolve();
        await Promise.resolve();
      });

      await import('@/components/pin-tools-dialog');
      const pinTrigger = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('置顶常用'),
      );
      expect(pinTrigger).not.toBeNull();
      await act(async () => {
        invokeReactClick(pinTrigger);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const savePinsBtn = host.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.includes('保存置顶'),
      );
      expect(savePinsBtn).not.toBeNull();
      await act(async () => {
        invokeReactClick(savePinsBtn);
        await Promise.resolve();
        await Promise.resolve();
      });

      // Immediately toggle closeToTray while loadSettings() from onGlobalPinsSaved is still in flight
      const closeToTraySwitch = host.findFirst(
        (el) => el.getAttribute('aria-label') === '关闭窗口时最小化到系统托盘',
      );
      expect(closeToTraySwitch).not.toBeNull();
      await act(async () => {
        invokeReactClick(closeToTraySwitch);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(getSettingsSpy).toHaveBeenCalledTimes(3);
      expect(updateSettingsSpy).toHaveBeenCalledWith(
        expect.objectContaining({ revision: 'rev-2' }),
      );
      resolveReload(rev2);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
