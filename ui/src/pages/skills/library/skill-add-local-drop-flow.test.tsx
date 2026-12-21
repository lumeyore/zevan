import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { LocaleProvider } from '@/lib/i18n';
import type { SkillImportInspectionDto } from '@/lib/skills-api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  inspectLocalSkills: vi.fn(),
  inspectArchiveSkills: vi.fn(),
  commitSkillImport: vi.fn(),
  installSkill: vi.fn(),
  listSkillClients: vi.fn(),
  listSkills: vi.fn(),
  listProjects: vi.fn(),
  isTauriDesktop: vi.fn(() => false),
  appToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    inspectLocalSkills: mocks.inspectLocalSkills,
    inspectArchiveSkills: mocks.inspectArchiveSkills,
    commitSkillImport: mocks.commitSkillImport,
    installSkill: mocks.installSkill,
    listSkillClients: mocks.listSkillClients,
    listSkills: mocks.listSkills,
    isTauriDesktop: mocks.isTauriDesktop,
  };
});

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, listProjects: mocks.listProjects };
});

vi.mock('@/lib/toast', () => ({ appToast: mocks.appToast, copyWithToast: vi.fn() }));

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <div data-mock-dialog="true">{children}</div> : null,
    DialogContent: ({ children, ...rest }: Record<string, unknown>) => (
      <div {...rest}>{children as ReactNode}</div>
    ),
    DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
    DialogFooter: ({ children, ...rest }: Record<string, unknown>) => (
      <div {...rest}>{children as ReactNode}</div>
    ),
  };
});

import { SkillAddModal } from './SkillAddModal';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function byAttr(root: MiniElement, attr: string, value?: string): MiniElement | null {
  return root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );
}

function getReactProps(el: MiniElement): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  return key ? ((el as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
}

function setInput(el: MiniElement, value: string) {
  const onChange = getReactProps(el).onChange as
    | ((ev: { target: { value: string } }) => void)
    | undefined;
  onChange?.({ target: { value } });
}

function makeInspection(dirName: string, sourceRef: string): SkillImportInspectionDto {
  return {
    stagingId: `stg-${dirName}`,
    sourceType: 'local',
    sourceRef,
    sourceCommit: null,
    fallbackReason: null,
    candidates: [
      {
        subpath: `skills/${dirName}`,
        dirName,
        displayName: dirName,
        description: `Summary for ${dirName}`,
        tags: [],
        contentHash: `hash-${dirName}`,
        fileCount: 2,
        totalBytes: 512,
        warnings: [],
      },
    ],
  };
}

describe('Skills Add Local Dropzone & Tauri Desktop Drag-Drop Flows (21, P0-2)', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isTauriDesktop.mockReturnValue(false);
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    cleanupDom = dom.cleanup;
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);
    mocks.listSkillClients.mockResolvedValue({ targets: [] });
    mocks.listProjects.mockResolvedValue({ items: [] });
    mocks.listSkills.mockResolvedValue({ storeDir: '/mock/store/skills', skills: [] });
  });

  afterEach(async () => {
    delete (window as unknown as Record<string, unknown>).__TAURI__;
    await act(async () => {
      root.unmount();
    });
    cleanupDom();
  });

  const renderModal = async (node: ReactNode) => {
    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider delay={0}>{node}</TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();
  };

  it('scenario 21: unified local dropzone auto-previews archive and folder without installing and recovers from errors', async () => {
    mocks.inspectArchiveSkills.mockResolvedValueOnce(makeInspection('pkg-skill', 'demo.skill'));
    mocks.inspectLocalSkills.mockResolvedValueOnce(
      makeInspection('dir-skill', '/mock/local/dir-skill'),
    );

    await renderModal(<SkillAddModal open defaultTab="local" onOpenChange={vi.fn()} />);

    const dropzone = must(byAttr(container, 'data-add-local-dropzone', 'true'), 'dropzone');
    const onDrop = getReactProps(dropzone).onDrop as
      | ((ev: { preventDefault: () => void; dataTransfer: unknown }) => void)
      | undefined;

    await act(async () => {
      onDrop?.({
        preventDefault: vi.fn(),
        dataTransfer: { files: [{ name: 'notes.txt', size: 12, type: 'text/plain' }], items: [] },
      });
    });
    expect(container.textContent).toContain('Unsupported item');
    expect(mocks.inspectArchiveSkills).not.toHaveBeenCalled();

    await act(async () => {
      onDrop?.({
        preventDefault: vi.fn(),
        dataTransfer: {
          files: [{ name: 'demo.skill', size: 100, path: '/mock/downloads/demo.skill' }],
          items: [],
        },
      });
    });
    await flush();
    expect(mocks.inspectArchiveSkills).toHaveBeenCalledWith({ path: '/mock/downloads/demo.skill' });
    expect(byAttr(container, 'data-add-inspection-stage', 'true')).not.toBeNull();
    expect(mocks.commitSkillImport).not.toHaveBeenCalled();
    expect(mocks.installSkill).not.toHaveBeenCalled();

    await act(async () => {
      must(byAttr(container, 'data-add-change-source', 'true')).click();
    });
    await act(async () => {
      setInput(
        must(byAttr(container, 'data-add-local-path-input', 'true')),
        '/mock/local/dir-skill',
      );
    });
    await act(async () => {
      must(byAttr(container, 'data-add-inspect-folder', 'true')).click();
    });
    await flush();
    expect(mocks.inspectLocalSkills).toHaveBeenCalledWith({ path: '/mock/local/dir-skill' });
    expect(byAttr(container, 'data-add-candidate', 'skills/dir-skill')).not.toBeNull();
  });

  it('P0-2: subscribes to Tauri 2 webview onDragDropEvent for folder and archive paths and cleans up on tab switch and async unmount', async () => {
    mocks.isTauriDesktop.mockReturnValue(true);
    mocks.inspectLocalSkills.mockResolvedValueOnce(
      makeInspection('desktop-dir', 'D:\\mock-skills\\desktop-dir'),
    );
    mocks.inspectArchiveSkills.mockResolvedValueOnce(
      makeInspection('desktop-pkg', 'D:\\mock-skills\\desktop-pkg.skill'),
    );

    let capturedHandler: ((ev: { payload?: { type?: string; paths?: string[] } }) => void) | null =
      null;
    const unlistenFirst = vi.fn();
    const onDragDropEvent = vi.fn<
      (
        handler: (ev: { payload?: { type?: string; paths?: string[] } }) => void,
      ) => Promise<() => void>
    >((handler) => {
      capturedHandler = handler;
      return Promise.resolve(unlistenFirst);
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = {
      webview: {
        getCurrentWebview: () => ({ onDragDropEvent }),
      },
    };

    await renderModal(<SkillAddModal open defaultTab="local" onOpenChange={vi.fn()} />);
    expect(onDragDropEvent).toHaveBeenCalledTimes(1);

    const dropzone = must(byAttr(container, 'data-add-local-dropzone', 'true'), 'dropzone');
    expect(dropzone.getAttribute('data-drag-active')).toBe('false');

    await act(async () => {
      capturedHandler?.({ payload: { type: 'enter', paths: ['D:\\mock-skills\\desktop-dir'] } });
    });
    expect(dropzone.getAttribute('data-drag-active')).toBe('true');

    await act(async () => {
      capturedHandler?.({ payload: { type: 'leave' } });
    });
    expect(dropzone.getAttribute('data-drag-active')).toBe('false');

    await act(async () => {
      capturedHandler?.({ payload: { type: 'over' } });
    });
    expect(dropzone.getAttribute('data-drag-active')).toBe('true');

    await act(async () => {
      capturedHandler?.({ payload: { type: 'drop', paths: ['D:\\mock-skills\\desktop-dir'] } });
    });
    await flush();
    expect(mocks.inspectLocalSkills).toHaveBeenCalledWith({ path: 'D:\\mock-skills\\desktop-dir' });
    expect(byAttr(container, 'data-add-candidate', 'skills/desktop-dir')).not.toBeNull();
    expect(unlistenFirst).toHaveBeenCalledTimes(1);

    const unlistenSecond = vi.fn();
    onDragDropEvent.mockImplementationOnce(
      (handler: (ev: { payload?: { type?: string; paths?: string[] } }) => void) => {
        capturedHandler = handler;
        return Promise.resolve(unlistenSecond);
      },
    );
    await act(async () => {
      must(byAttr(container, 'data-add-change-source', 'true')).click();
    });
    await flush();
    await act(async () => {
      capturedHandler?.({
        payload: { type: 'drop', paths: ['D:\\mock-skills\\desktop-pkg.skill'] },
      });
    });
    await flush();
    expect(mocks.inspectArchiveSkills).toHaveBeenCalledWith({
      path: 'D:\\mock-skills\\desktop-pkg.skill',
    });
    expect(unlistenSecond).toHaveBeenCalledTimes(1);

    let resolvePendingUnlisten!: (fn: () => void) => void;
    const unlistenLate = vi.fn();
    let lateHandler: ((ev: { payload?: { type?: string; paths?: string[] } }) => void) | null =
      null;
    onDragDropEvent.mockImplementationOnce(
      (handler: (ev: { payload?: { type?: string; paths?: string[] } }) => void) => {
        lateHandler = handler;
        return new Promise<() => void>((resolve) => {
          resolvePendingUnlisten = resolve;
        });
      },
    );
    await act(async () => {
      must(byAttr(container, 'data-add-change-source', 'true')).click();
    });
    await renderModal(<SkillAddModal open={false} defaultTab="local" onOpenChange={vi.fn()} />);

    await act(async () => {
      resolvePendingUnlisten(unlistenLate);
      await Promise.resolve();
    });
    expect(unlistenLate).toHaveBeenCalledTimes(1);

    await act(async () => {
      lateHandler?.({ payload: { type: 'drop', paths: ['D:\\mock-skills\\ignored'] } });
    });
    expect(mocks.inspectLocalSkills).toHaveBeenCalledTimes(1);
  });

  it('P0-2 fallback: listens to tauri://drag-* events when webview bridge is absent and cleans up all 4 listeners', async () => {
    mocks.isTauriDesktop.mockReturnValue(true);
    mocks.inspectLocalSkills.mockResolvedValueOnce(
      makeInspection('event-dir', 'D:\\mock-skills\\event-dir'),
    );

    const listeners = new Map<string, (ev: { payload?: unknown }) => void>();
    const unlisteners = new Map<string, ReturnType<typeof vi.fn>>();
    const listen = vi.fn((eventName: string, handler: (ev: { payload?: unknown }) => void) => {
      listeners.set(eventName, handler);
      const un = vi.fn();
      unlisteners.set(eventName, un);
      return Promise.resolve(un);
    });
    (window as unknown as Record<string, unknown>).__TAURI__ = { event: { listen } };

    await renderModal(<SkillAddModal open defaultTab="local" onOpenChange={vi.fn()} />);
    expect(Array.from(listeners.keys()).sort()).toEqual([
      'tauri://drag-drop',
      'tauri://drag-enter',
      'tauri://drag-leave',
      'tauri://drag-over',
    ]);

    const dropzone = must(byAttr(container, 'data-add-local-dropzone', 'true'), 'dropzone');
    await act(async () => {
      listeners.get('tauri://drag-enter')?.({ payload: { paths: ['D:\\mock-skills\\event-dir'] } });
    });
    expect(dropzone.getAttribute('data-drag-active')).toBe('true');

    await act(async () => {
      listeners.get('tauri://drag-drop')?.({ payload: { paths: ['D:\\mock-skills\\event-dir'] } });
    });
    await flush();
    expect(mocks.inspectLocalSkills).toHaveBeenCalledWith({ path: 'D:\\mock-skills\\event-dir' });
    for (const un of unlisteners.values()) {
      expect(un).toHaveBeenCalledTimes(1);
    }
  });
});
