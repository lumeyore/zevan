import { act, type ClipboardEvent, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveFormPastedJsonCandidate,
  type UpstreamSheetController,
  useUpstreamSheetController,
} from '@/components/use-upstream-sheet-controller';
import type { ManagedPreflightResult } from '@/lib/api';
import * as api from '@/lib/api';
import { LocaleProvider, useI18n } from '@/lib/i18n';
import { enBundle } from '@/locales/en';
import zhCnBundle from '@/locales/zh-CN';
import { installMiniDom } from '@/test-utils/mini-dom';

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function ControllerHarness({
  open,
  defaultProjectId,
  onReady,
  onI18n,
}: {
  open: boolean;
  defaultProjectId?: string;
  onReady: (ctrl: UpstreamSheetController) => void;
  onI18n?: (i18n: ReturnType<typeof useI18n>) => void;
}) {
  const i18n = useI18n();
  onI18n?.(i18n);
  const ctrl = useUpstreamSheetController({
    open,
    onOpenChange: () => {},
    detail: null,
    defaultProjectId,
    onSaved: () => {},
  });
  onReady(ctrl);
  return null;
}

describe('useUpstreamSheetController paste resolution and preflight seq guard', () => {
  let teardownDom: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardownDom?.();
    teardownDom = null;
  });

  it('resolves multi-service JSON first candidate and rejects candidates with fieldError', () => {
    const multiJson = JSON.stringify({
      mcpServers: {
        alpha: { type: 'http', url: 'http://127.0.0.1:18080/mcp' },
        beta: { type: 'http', url: 'http://127.0.0.1:18081/mcp' },
      },
    });
    const picked = resolveFormPastedJsonCandidate(multiJson);
    expect(picked).not.toBeNull();
    expect(picked?.rawName).toBe('alpha');
    expect(picked?.draft.transport).toBe('http');
    expect(picked?.draft.url).toBe('http://127.0.0.1:18080/mcp');

    // Reject auto-fill when single service or first multi-service entry has a fieldError (e.g. invalid remote URL)
    const invalidSingle = JSON.stringify({
      mcpServers: {
        broken: { type: 'http', url: 'not-a-valid-url' },
      },
    });
    expect(resolveFormPastedJsonCandidate(invalidSingle)).toBeNull();

    const invalidMulti = JSON.stringify({
      mcpServers: {
        first: { type: 'http', url: 'ftp://invalid-scheme.local/mcp' },
        second: { type: 'http', url: 'http://127.0.0.1:18082/mcp' },
      },
    });
    expect(resolveFormPastedJsonCandidate(invalidMulti)).toBeNull();
  });

  it('fills form on multi-service paste, ignores invalid paste, and discards stale preflight responses', async () => {
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });

    const firstPreflight = deferred<ManagedPreflightResult>();
    const preflightSpy = vi
      .spyOn(api, 'preflightManagedUpstream')
      .mockReturnValueOnce(firstPreflight.promise);

    const env = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    let latestCtrl!: UpstreamSheetController;
    const renderHarness = (open: boolean) =>
      act(async () => {
        root.render(
          createElement(ControllerHarness, {
            open,
            onReady: (ctrl) => {
              latestCtrl = ctrl;
            },
          }),
        );
        await Promise.resolve();
      });

    await renderHarness(true);

    // Pasting multi-service JSON selects the first entry and fills the form
    const multiText = JSON.stringify({
      mcpServers: {
        svc1: { type: 'http', url: 'http://127.0.0.1:19100/mcp' },
        svc2: { type: 'http', url: 'http://127.0.0.1:19101/mcp' },
      },
    });
    const preventMulti = vi.fn();
    act(() => {
      latestCtrl.handleFormJsonPaste({
        clipboardData: { getData: () => multiText },
        preventDefault: preventMulti,
      } as unknown as ClipboardEvent<HTMLInputElement>);
    });
    expect(preventMulti).toHaveBeenCalledTimes(1);
    expect(latestCtrl.name).toBe('svc1');
    expect(latestCtrl.form.transport).toBe('http');
    expect(latestCtrl.form.url).toBe('http://127.0.0.1:19100/mcp');

    // Pasting JSON with fieldError neither intercepts nor overwrites the form
    const preventBad = vi.fn();
    act(() => {
      latestCtrl.handleFormJsonPaste({
        clipboardData: {
          getData: () => JSON.stringify({ mcpServers: { bad: { type: 'http', url: 'bad-url' } } }),
        },
        preventDefault: preventBad,
      } as unknown as ClipboardEvent<HTMLInputElement>);
    });
    expect(preventBad).not.toHaveBeenCalled();
    expect(latestCtrl.name).toBe('svc1');

    // Calling clearPreflight while preflight is in flight (protocol/mode switch) must discard the late response
    act(() => {
      latestCtrl.patchForm({
        managedEnabled: true,
        managedRuntime: 'node',
        managedCommand: 'node server.js',
      });
    });
    act(() => {
      void latestCtrl.actions.handlePreflightManaged();
    });
    expect(preflightSpy).toHaveBeenCalledTimes(1);
    expect(latestCtrl.actions.preflightLoading).toBe(true);

    act(() => {
      latestCtrl.actions.clearPreflight();
    });
    expect(latestCtrl.actions.preflightLoading).toBe(false);

    await act(async () => {
      firstPreflight.resolve({
        available: true,
        runtime: 'node',
        executable: 'node',
        resolvedExecutable: 'node',
        resolvedArgs: ['server.js'],
        commandPreview: 'node server.js',
        serviceDataDir: '/tmp/zevan-demo',
        targetPort: 19100,
        portAvailable: true,
        dockerConnected: null,
        containerName: null,
        containerExists: null,
        warnings: [],
        error: null,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestCtrl.actions.preflightResult).toBeNull();
    expect(latestCtrl.actions.preflightLoading).toBe(false);

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });

  it('re-translates kvMaps, idleSleepError, jsonAnalysis, and jsonBlockingError immediately on locale switch', async () => {
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });

    const env = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    let ctrl!: UpstreamSheetController;
    let i18n!: ReturnType<typeof useI18n>;
    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <ControllerHarness
            open
            onReady={(next) => {
              ctrl = next;
            }}
            onI18n={(next) => {
              i18n = next;
            }}
          />
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    act(() => {
      ctrl.patchForm({
        envRows: [{ id: 'row-1', key: '', value: 'secret-val' }],
        sleepPolicy: 'on_demand',
        idleSleepMinutes: '0',
      });
      ctrl.handleSwitchMode('json');
      ctrl.handleJsonInputChange('{}');
    });

    expect(ctrl.kvMaps.env.error).toBe(enBundle.messages['upstreamsForm.kv.missingKey']);
    expect(ctrl.idleSleepError).toBe(enBundle.messages['upstreamsForm.fields.idleMinutesError']);
    expect(ctrl.jsonAnalysis.kind).toBe('error');
    if (ctrl.jsonAnalysis.kind === 'error') {
      expect(ctrl.jsonAnalysis.error).toBe(enBundle.messages['upstreamsForm.json.emptyObject']);
    }
    expect(ctrl.jsonBlockingError).toBe(enBundle.messages['upstreamsForm.json.emptyObject']);

    // Switching language updates all four derived strings without editing form inputs.
    await act(async () => {
      await i18n.setLanguage('zh-CN');
    });

    expect(ctrl.kvMaps.env.error).toBe(zhCnBundle.messages['upstreamsForm.kv.missingKey']);
    expect(ctrl.idleSleepError).toBe(zhCnBundle.messages['upstreamsForm.fields.idleMinutesError']);
    expect(ctrl.jsonAnalysis.kind).toBe('error');
    if (ctrl.jsonAnalysis.kind === 'error') {
      expect(ctrl.jsonAnalysis.error).toBe(zhCnBundle.messages['upstreamsForm.json.emptyObject']);
    }
    expect(ctrl.jsonBlockingError).toBe(zhCnBundle.messages['upstreamsForm.json.emptyObject']);

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });

  it('initializes defaultProjectId, preserves projectScope on JSON paste, and disables save when selected has 0 projects', async () => {
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: '',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });

    const env = installMiniDom({
      rafMode: 'manual',
      matchMediaDefault: true,
      canvasContext: false,
    });
    teardownDom = env.cleanup;
    const container = env.doc.createElement('div');
    env.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    let ctrl!: UpstreamSheetController;
    let i18n!: ReturnType<typeof useI18n>;
    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <ControllerHarness
            open
            defaultProjectId="alpha"
            onReady={(next) => {
              ctrl = next;
            }}
            onI18n={(next) => {
              i18n = next;
            }}
          />
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    expect(ctrl.form.projectScopeMode).toBe('selected');
    expect(ctrl.form.selectedProjects).toEqual(['alpha']);
    expect(ctrl.isSubmitDisabledByProjectScope).toBe(false);

    // Pasting JSON preserves the active projectScope binding
    act(() => {
      ctrl.handleFormJsonPaste({
        clipboardData: {
          getData: () =>
            JSON.stringify({
              mcpServers: { docs: { type: 'http', url: 'http://127.0.0.1:19200/mcp' } },
            }),
        },
        preventDefault: () => {},
      } as unknown as ClipboardEvent<HTMLInputElement>);
    });
    expect(ctrl.form.projectScopeMode).toBe('selected');
    expect(ctrl.form.selectedProjects).toEqual(['alpha']);

    // Unchecking the last project disables Save and surfaces a localized validation error
    act(() => {
      ctrl.handleToggleProjectScopeId('alpha');
    });
    expect(ctrl.form.selectedProjects).toEqual([]);
    expect(ctrl.isSubmitDisabledByProjectScope).toBe(true);
    expect(ctrl.projectScopeError).toBe(
      enBundle.messages['upstreams.projectScope.selectAtLeastOne'],
    );

    await act(async () => {
      await i18n.setLanguage('zh-CN');
    });
    expect(ctrl.projectScopeError).toBe(
      zhCnBundle.messages['upstreams.projectScope.selectAtLeastOne'],
    );

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });
});
