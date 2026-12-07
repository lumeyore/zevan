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
  onReady,
}: {
  open: boolean;
  onReady: (ctrl: UpstreamSheetController) => void;
}) {
  const ctrl = useUpstreamSheetController({
    open,
    onOpenChange: () => {},
    detail: null,
    defaultScope: 'global',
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

    // 单服务或多服务首项包含 fieldError（如非法远程 URL）时拒绝自动填入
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

    // 多服务 JSON 粘贴取首项并填入表单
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

    // 含 fieldError 的 JSON 粘贴不拦截也不覆盖表单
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

    // 发起托管预检并在途时调用 clearPreflight（模拟切换协议/模式）：晚到响应必须被丢弃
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
});
