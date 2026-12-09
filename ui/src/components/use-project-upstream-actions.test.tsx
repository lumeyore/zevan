import {
  act,
  type ComponentType,
  createElement,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ProjectDetailSection } from '@/components/project-detail-section';
import { useProjectDetailController } from '@/components/use-project-detail-controller';
import { useProjectUpstreamActions } from '@/components/use-project-upstream-actions';
import type { ProjectDetail, UpdateProjectServicesResponse } from '@/lib/api';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { makeEmptyOverview, makeProjectSummary, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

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

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function ActionsHarness({
  projectId,
  mountedRef,
  activeProjectRef,
  latestDetailRef,
  globalRevisionRef,
  onDetailUpdated,
  onGlobalRevisionUpdated,
  loadDetail,
  onChanged,
  onReady,
}: {
  projectId: string;
  mountedRef: MutableRefObject<boolean>;
  activeProjectRef: MutableRefObject<string>;
  latestDetailRef: MutableRefObject<ProjectDetail | null>;
  globalRevisionRef: { readonly current: string };
  onDetailUpdated?: (next: ProjectDetail) => void;
  onGlobalRevisionUpdated: (nextRev: string) => void;
  loadDetail: (targetId?: string) => Promise<void>;
  onChanged: () => void;
  onReady: (actions: ReturnType<typeof useProjectUpstreamActions>) => void;
}) {
  const actions = useProjectUpstreamActions({
    projectId,
    mountedRef,
    activeProjectRef,
    latestDetailRef,
    globalRevisionRef,
    onDetailUpdated,
    onGlobalRevisionUpdated,
    loadDetail,
    onChanged,
  });
  onReady(actions);
  return null;
}

function ControllerHarness({
  projectId,
  onReady,
}: {
  projectId: string;
  onReady: (controller: ReturnType<typeof useProjectDetailController>) => void;
}) {
  const controller = useProjectDetailController({
    projectId,
    refreshTrigger: 0,
    onSubscribeGatewayEvent: () => () => {},
  });
  onReady(controller);
  return createElement(
    'div',
    { 'data-rev': controller.globalRevision },
    controller.detail?.services?.map((svc) => svc.name).join(',') ?? '',
  );
}

describe('useProjectUpstreamActions serialized service removal', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    cleanupDom?.();
    cleanupDom = null;
  });

  it('serializes rapid sequential remove clicks with fresh detail state and global revision', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const svcA = makeUpstreamSummary({
      name: 'svc-a',
      title: 'Service A',
      projectScope: { mode: 'selected', projects: ['alpha'] },
    });
    const svcB = makeUpstreamSummary({
      name: 'svc-b',
      title: 'Service B',
      projectScope: { mode: 'selected', projects: ['alpha'] },
    });
    const svcC = makeUpstreamSummary({
      name: 'svc-c',
      title: 'Service C',
      projectScope: { mode: 'selected', projects: ['alpha', 'beta'] },
    });

    const initialDetail: ProjectDetail = {
      id: 'alpha',
      revision: 'rev-p1',
      entryUrl: 'http://127.0.0.1:18765/gateway?project=alpha',
      rootExists: true,
      manifest: {
        name: 'Alpha Studio',
        root: 'D:/Workspaces/alpha',
        description: null,
        note: null,
        color: '#2CAF42',
        upstreams: {
          'svc-a': svcA.definition,
          'svc-b': svcB.definition,
          'svc-c': svcC.definition,
        },
        disabledTools: [],
      },
      services: [svcA, svcB, svcC],
      onlineSessions: [],
      recentCall: null,
      callStats7d: [],
      knownAgents: [],
    };

    const mountedRef = { current: true };
    const activeProjectRef = { current: 'alpha' };
    const latestDetailRef: MutableRefObject<ProjectDetail | null> = { current: initialDetail };
    const globalRevisionRef = { current: 'rev-g1' };
    const onGlobalRevisionUpdated = vi.fn((nextRev: string) => {
      globalRevisionRef.current = nextRev;
    });
    const loadDetail = vi.fn(async () => {});
    const onChanged = vi.fn();

    const firstPut = deferred<UpdateProjectServicesResponse>();
    const secondPut = deferred<UpdateProjectServicesResponse>();
    const putSpy = vi
      .spyOn(api, 'updateProjectServices')
      .mockReturnValueOnce(firstPut.promise)
      .mockReturnValueOnce(secondPut.promise);

    let latestActions!: ReturnType<typeof useProjectUpstreamActions>;
    await act(async () => {
      root.render(
        createElement(ActionsHarness, {
          projectId: 'alpha',
          mountedRef,
          activeProjectRef,
          latestDetailRef,
          globalRevisionRef,
          onGlobalRevisionUpdated,
          loadDetail,
          onChanged,
          onReady: (actions) => {
            latestActions = actions;
          },
        }),
      );
      await Promise.resolve();
    });

    // Fire two removals back-to-back before the first PUT resolves
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = latestActions.handleRemoveServiceFromProject('svc-a', 'Service A');
      p2 = latestActions.handleRemoveServiceFromProject('svc-b', 'Service B');
    });
    await Promise.resolve();

    // Only the first PUT is in flight; the second waits in the serial queue
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy).toHaveBeenNthCalledWith(1, 'alpha', {
      serviceNames: ['svc-b', 'svc-c'],
      revision: 'rev-g1',
    });

    await act(async () => {
      firstPut.resolve({
        ok: true,
        projectId: 'alpha',
        globalRevision: 'rev-g2',
        serviceNames: ['svc-b', 'svc-c'],
        added: [],
        removed: ['svc-a'],
        transitionedToUnassigned: ['svc-a'],
      });
      await p1;
      await Promise.resolve();
    });

    // First write updated globalRevisionRef and latestDetailRef without premature loadDetail
    expect(loadDetail).not.toHaveBeenCalled();
    expect(putSpy).toHaveBeenCalledTimes(2);
    expect(putSpy).toHaveBeenNthCalledWith(2, 'alpha', {
      serviceNames: ['svc-c'],
      revision: 'rev-g2',
    });

    await act(async () => {
      secondPut.resolve({
        ok: true,
        projectId: 'alpha',
        globalRevision: 'rev-g3',
        serviceNames: ['svc-c'],
        added: [],
        removed: ['svc-b'],
        transitionedToUnassigned: ['svc-b'],
      });
      await p2;
      await Promise.resolve();
    });

    expect(globalRevisionRef.current).toBe('rev-g3');
    expect(onGlobalRevisionUpdated).toHaveBeenNthCalledWith(1, 'rev-g2');
    expect(onGlobalRevisionUpdated).toHaveBeenNthCalledWith(2, 'rev-g3');
    expect(latestDetailRef.current?.services?.map((s) => s.name)).toEqual(['svc-c']);
    expect(loadDetail).toHaveBeenCalledTimes(1);
    expect(loadDetail).toHaveBeenCalledWith('alpha');
    expect(onChanged).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });

  it('preserves updated globalRevision across controller re-renders during back-to-back removals', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    cleanupDom = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };

    const svcA = makeUpstreamSummary({
      name: 'svc-a',
      title: 'Service A',
      projectScope: { mode: 'selected', projects: ['alpha'] },
    });
    const svcB = makeUpstreamSummary({
      name: 'svc-b',
      title: 'Service B',
      projectScope: { mode: 'selected', projects: ['alpha'] },
    });
    const svcC = makeUpstreamSummary({
      name: 'svc-c',
      title: 'Service C',
      projectScope: { mode: 'selected', projects: ['alpha'] },
    });
    vi.spyOn(api, 'fetchProjectDetail').mockResolvedValue({
      id: 'alpha',
      revision: 'rev-p1',
      entryUrl: 'http://127.0.0.1:18765/gateway?project=alpha',
      rootExists: true,
      manifest: {
        name: 'Alpha Studio',
        root: 'D:/Workspaces/alpha',
        description: null,
        note: null,
        color: '#2CAF42',
        upstreams: {
          'svc-a': svcA.definition,
          'svc-b': svcB.definition,
          'svc-c': svcC.definition,
        },
        disabledTools: [],
      },
      services: [svcA, svcB, svcC],
      onlineSessions: [],
      recentCall: null,
      callStats7d: [],
      knownAgents: [],
    });
    vi.spyOn(api, 'previewProjectTools').mockResolvedValue({
      project: 'alpha',
      agent: 'all',
      totalTools: 0,
      estimatedTokens: 0,
      instructions: null,
      tools: [],
    });
    vi.spyOn(api, 'listUpstreams').mockResolvedValue({
      globalRevision: 'rev-1',
      items: [svcA, svcB, svcC],
    });
    vi.spyOn(api, 'listProjects').mockResolvedValue({
      items: [makeProjectSummary({ id: 'alpha', name: 'Alpha Studio' })],
    });
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: 'rev-t1',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });
    vi.spyOn(api, 'fetchOverview').mockResolvedValue(makeEmptyOverview());

    const firstPut = deferred<UpdateProjectServicesResponse>();
    const secondPut = deferred<UpdateProjectServicesResponse>();
    const putSpy = vi
      .spyOn(api, 'updateProjectServices')
      .mockReturnValueOnce(firstPut.promise)
      .mockReturnValueOnce(secondPut.promise);

    let controller!: ReturnType<typeof useProjectDetailController>;
    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <ControllerHarness
            projectId="alpha"
            onReady={(next) => {
              controller = next;
            }}
          />
        </LocaleProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(controller.globalRevision).toBe('rev-1');

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = controller.handleRemoveServiceFromProject('svc-a', 'Service A');
      p2 = controller.handleRemoveServiceFromProject('svc-b', 'Service B');
    });
    await Promise.resolve();
    expect(putSpy).toHaveBeenNthCalledWith(1, 'alpha', {
      serviceNames: ['svc-b', 'svc-c'],
      revision: 'rev-1',
    });

    // Resolve first PUT so onDetailUpdated + onGlobalRevisionUpdated re-render the controller
    await act(async () => {
      firstPut.resolve({
        ok: true,
        projectId: 'alpha',
        globalRevision: 'rev-2',
        serviceNames: ['svc-b', 'svc-c'],
        added: [],
        removed: ['svc-a'],
        transitionedToUnassigned: ['svc-a'],
      });
      await p1;
      await Promise.resolve();
    });
    expect(controller.globalRevision).toBe('rev-2');
    expect(putSpy).toHaveBeenNthCalledWith(2, 'alpha', {
      serviceNames: ['svc-c'],
      revision: 'rev-2',
    });

    await act(async () => {
      secondPut.resolve({
        ok: true,
        projectId: 'alpha',
        globalRevision: 'rev-3',
        serviceNames: ['svc-c'],
        added: [],
        removed: ['svc-b'],
        transitionedToUnassigned: ['svc-b'],
      });
      await p2;
      await Promise.resolve();
    });
  });

  it('omits the unbind sentence in project delete confirm when all bound services are shared (willUnbind === 0)', async () => {
    const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    cleanupDom = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };

    const sharedSvc = makeUpstreamSummary({
      name: 'docs',
      title: 'Docs',
      projectScope: { mode: 'selected', projects: ['alpha', 'beta'] },
    });
    vi.spyOn(api, 'fetchProjectDetail').mockResolvedValue({
      id: 'beta',
      revision: 'rev-b1',
      entryUrl: 'http://127.0.0.1:18765/gateway?project=beta',
      rootExists: true,
      manifest: {
        name: 'Beta App',
        root: 'D:/Workspaces/beta',
        description: null,
        note: null,
        color: '#3B82F6',
        upstreams: { docs: sharedSvc.definition },
        disabledTools: [],
      },
      services: [sharedSvc],
      onlineSessions: [],
      recentCall: null,
      callStats7d: [],
      knownAgents: [],
    });
    vi.spyOn(api, 'previewProjectTools').mockResolvedValue({
      project: 'beta',
      agent: 'all',
      totalTools: 0,
      estimatedTokens: 0,
      instructions: null,
      tools: [],
    });
    vi.spyOn(api, 'listUpstreams').mockResolvedValue({
      globalRevision: 'rev-g1',
      items: [sharedSvc],
    });
    vi.spyOn(api, 'listProjects').mockResolvedValue({
      items: [
        makeProjectSummary({ id: 'alpha', name: 'Alpha Studio' }),
        makeProjectSummary({ id: 'beta', name: 'Beta App' }),
      ],
    });
    vi.spyOn(api, 'fetchTokens').mockResolvedValue({
      revision: 'rev-t1',
      listen: '127.0.0.1:18765',
      mcpBaseUrl: 'http://127.0.0.1:18765/gateway',
      adminToken: 'zv_adm_test',
      entryTokens: [],
    });
    vi.spyOn(api, 'fetchOverview').mockResolvedValue(makeEmptyOverview());

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <Provider delay={0}>
            <ProjectDetailSection
              projectId="beta"
              onBack={() => {}}
              onRenamed={() => {}}
              refreshTrigger={0}
              onSubscribeGatewayEvent={() => () => {}}
            />
          </Provider>
        </LocaleProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      host
        .findFirst((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Delete')
        ?.click();
    });
    const dialog = host.findFirst((el) => el.getAttribute('data-testid') === 'mock-dialog');
    expect(dialog?.textContent).toContain('1 bound MCP service is preserved.');
    expect(dialog?.textContent).not.toContain('automatically become Unbound');
    expect(dialog?.textContent).not.toContain('0 service');
  });
});
