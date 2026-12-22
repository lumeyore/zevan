import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillSummaryDto } from '@/lib/api';
import * as api from '@/lib/api';
import type { InstalledClientsOverviewResponse } from '@/lib/generated/InstalledClientsOverviewResponse';
import { translate } from '@/lib/locale-store';
import { clearPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import { resetTabPreloadState } from '@/pages/lazy-tabs';
import { makeEmptyOverview } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';
import { App } from './App';

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    onOpenChange,
    onConfirm,
  }: {
    open: boolean;
    title: string;
    onOpenChange: (open: boolean) => void;
    onConfirm: () => void;
  }) =>
    open ? (
      <div data-test-confirm="true">
        {title}
        <button type="button" onClick={() => onOpenChange(false)}>
          Cancel
        </button>
        <button data-test-accept="true" type="button" onClick={onConfirm}>
          Confirm
        </button>
      </div>
    ) : null,
}));

vi.mock('@/pages/overview-page', () => ({
  OverviewPage: ({ data }: { data: api.OverviewResponse | null }) => (
    <div data-overview-ready={Boolean(data)} />
  ),
}));

vi.mock('@/pages/skills/library/SkillAddModal', () => ({
  SkillAddModal: ({ open, onImported }: { open: boolean; onImported: () => void }) =>
    open ? (
      <button type="button" data-import-test-skill="true" onClick={() => onImported()}>
        Import fixture
      </button>
    ) : null,
}));

function skillReadsFor(calls: readonly (readonly [string, ...unknown[]])[]) {
  return calls
    .map(([endpoint]) => endpoint)
    .filter((p) => p === '/skills' || p === '/skills/count');
}

function makeSkill(id: string): SkillSummaryDto {
  return {
    id,
    dirName: id,
    displayName: id,
    description: '',
    variantNote: null,
    sourceType: 'manual',
    sourceRef: null,
    sourceSubpath: null,
    sourceCommit: null,
    hasUpstreamUpdate: false,
    libraryDir: `/library/${id}`,
    contentHash: 'hash',
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

function catalog(ids: readonly string[]): api.SkillsListResponse {
  return {
    storeDir: '/library',
    defaultInstallMode: 'link',
    gitExclude: true,
    sharedDir: '/shared',
    skills: ids.map(makeSkill),
    targets: [],
    tags: [],
    groupNotes: {},
  };
}

function installedClients(dirNames: readonly string[]): InstalledClientsOverviewResponse {
  const client = {
    targetId: 'cursor',
    targetKind: 'client',
    displayName: 'Cursor',
    iconId: 'cursor',
    rootDir: '/clients/cursor',
    entries: dirNames.map((dirName) => ({
      dirName,
      displayName: dirName,
      description: '',
      targetKind: 'client',
      targetId: 'cursor',
      targetClientId: 'cursor',
      targetName: 'Cursor',
      iconId: 'cursor',
      path: `/clients/cursor/${dirName}`,
      isLink: false,
      contentHash: `hash-${dirName}`,
      fileCount: 1,
      totalBytes: 64,
      mtimeSecs: 100,
      isManaged: false,
      status: 'unmanaged',
      hasLibraryConflict: false,
      gitExcluded: false,
      warnings: [],
    })),
  };
  return { clients: [client] };
}

function readReactProps<T>(node: unknown): T {
  const key = Object.keys(node as object).find((k) => k.startsWith('__reactProps$'));
  if (!key) throw new Error('Missing React props on element');
  return (node as Record<string, T>)[key];
}

describe('App skill catalog refresh', () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
    clearPageCache();
    resetTabPreloadState();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function mount() {
    vi.useFakeTimers();
    vi.stubGlobal('sessionStorage', { getItem: () => 'zv_adm_test' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }),
    );
    const overview = vi.spyOn(api, 'fetchOverview').mockResolvedValue(makeEmptyOverview());
    vi.spyOn(api, 'listUpstreams').mockResolvedValue({ items: [], globalRevision: 'test' });
    vi.spyOn(api, 'getSettings').mockRejectedValue(new Error('No settings fixture'));
    const unsubscribe = vi.fn();
    const subscribe = vi.spyOn(api, 'subscribeGatewayEvents').mockReturnValue(unsubscribe);
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    dom.win.requestIdleCallback = vi.fn(() => 1);
    dom.win.cancelIdleCallback = vi.fn();
    vi.stubGlobal('requestAnimationFrame', dom.win.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.win.cancelAnimationFrame);
    const keyListeners = new Set<(ev: unknown) => void>();
    const origAdd = dom.win.addEventListener as (t: string, fn: (ev: unknown) => void) => void;
    const origRemove = dom.win.removeEventListener as (
      t: string,
      fn: (ev: unknown) => void,
    ) => void;
    dom.win.addEventListener = (t: string, fn: (ev: unknown) => void) => {
      if (t === 'keydown') keyListeners.add(fn);
      origAdd(t, fn);
    };
    dom.win.removeEventListener = (t: string, fn: (ev: unknown) => void) => {
      if (t === 'keydown') keyListeners.delete(fn);
      origRemove(t, fn);
    };
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    const unmount = async () => {
      if (!mounted) return;
      mounted = false;
      await act(async () => root.unmount());
    };
    cleanup = async () => {
      try {
        await unmount();
      } finally {
        dom.cleanup();
      }
    };
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(App))));
    const [onEvent, onStatus] = subscribe.mock.calls[0];
    const nav = (key: 'nav.skills' | 'nav.overview') =>
      host.findFirst(
        (node) => node.tagName === 'BUTTON' && node.textContent.includes(translate(key)),
      );
    const waitForSkillRow = async (id: string) => {
      await act(async () => {
        await import('@/pages/skills-page');
        await Promise.resolve();
        await Promise.resolve();
      });
      await vi.waitFor(async () => {
        await act(async () => {
          await Promise.resolve();
        });
        expect(
          host.findFirst((node) => node.getAttribute('data-skill-card') === id),
        ).not.toBeNull();
      });
    };
    return {
      overview,
      doc: dom.doc,
      unmount,
      unsubscribe,
      waitForSkillRow,
      pressKey: (ev: Record<string, unknown>) =>
        act(async () => {
          for (const listener of [...keyListeners]) listener(ev);
        }),
      emit: (event: api.GatewayEvent) => act(async () => onEvent(event)),
      status: (connected: boolean) => act(async () => onStatus?.(connected)),
      navigate: (key: 'nav.skills' | 'nav.overview') => act(async () => nav(key)?.click()),
      badge: () => nav('nav.skills')?.textContent,
      find: (attr: string, value: string) =>
        host.findFirst((node) => node.getAttribute(attr) === value),
    };
  }

  it('shows overview while the first skill count is pending and cancels it on unmount', async () => {
    const request = vi.spyOn(api, 'apiRequest').mockImplementation(() => new Promise(() => {}));
    const view = await mount();
    expect(view.find('data-overview-ready', 'true')).not.toBeNull();
    expect(request).toHaveBeenCalledExactlyOnceWith('/skills/count', {
      signal: expect.any(AbortSignal),
    });
    await view.status(true);
    const signal = request.mock.calls[0][1]?.signal;
    expect(signal?.aborted).toBe(false);

    await view.unmount();
    expect(signal?.aborted).toBe(true);
    expect(view.unsubscribe).toHaveBeenCalledTimes(1);
    await view.emit({ type: 'skills_changed', ts: 1 });
    await view.status(true);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('shares one catalog read per skill event, offline local mutation, and reconnect', async () => {
    const catalogIds = ['skill-alpha'];
    const request = vi.spyOn(api, 'apiRequest').mockImplementation(async (endpoint) => {
      if (endpoint === '/skills/count') return catalogIds.length;
      if (endpoint === '/skills') return catalog(catalogIds);
      if (endpoint === '/skills/clients') return { targets: [] };
      if (endpoint === '/skills/installed') return { clients: [] };
      throw new Error(`Unexpected API request: ${endpoint}`);
    });
    const reads = () => skillReadsFor(request.mock.calls).length;
    const view = await mount();
    expect(reads()).toBe(1);
    expect(view.badge()).toContain('1');
    await view.status(true);
    expect(reads()).toBe(1);

    await view.navigate('nav.skills');
    await view.waitForSkillRow('skill-alpha');
    expect(reads()).toBe(2);
    const oldOverviewReads = view.overview.mock.calls.length;
    await view.emit({
      type: 'upstream_status_changed',
      scope: 'global',
      name: 'demo',
      status: 'running',
      ts: 1,
    });
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(view.overview.mock.calls.length).toBe(oldOverviewReads + 1);
    expect(reads()).toBe(2);

    catalogIds.push('skill-beta');
    await view.emit({ type: 'skills_changed', ts: 2 });
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(view.find('data-skill-card', 'skill-beta')).not.toBeNull();
    expect(view.badge()).toContain('2');
    expect(reads()).toBe(3);

    await view.status(false);
    catalogIds.push('skill-gamma');
    await act(async () => view.find('data-skills-add-btn', 'true')?.click());
    await act(async () => view.find('data-import-test-skill', 'true')?.click());
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(view.find('data-skill-card', 'skill-gamma')).not.toBeNull();
    expect(view.badge()).toContain('3');
    expect(reads()).toBe(4);

    catalogIds.push('skill-delta');
    await view.status(true);
    await view.status(true);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(view.find('data-skill-card', 'skill-delta')).not.toBeNull();
    expect(view.badge()).toContain('4');
    expect(reads()).toBe(5);

    await view.navigate('nav.overview');
    catalogIds.pop();
    await view.emit({ type: 'skills_changed', ts: 3 });
    expect(view.badge()).toContain('3');
    expect(reads()).toBe(6);
    const expectedReads = ['/skills/count', ...Array(4).fill('/skills'), '/skills/count'];
    expect(skillReadsFor(request.mock.calls)).toEqual(expectedReads);
    await view.unmount();
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await view.emit({ type: 'resync_required', skipped: 1 });
    expect(view.unsubscribe).toHaveBeenCalledTimes(1);
    expect(reads()).toBe(6);
  });

  it.each(['event first', 'response first'])(
    'batches a local import and its event with %s and preserves other changes',
    async (order) => {
      const ids = ['original'];
      const request = vi.spyOn(api, 'apiRequest').mockImplementation(async (endpoint) => {
        if (endpoint === '/skills/count') return ids.length;
        if (endpoint === '/skills') return catalog(ids);
        if (endpoint === '/skills/clients') return { targets: [] };
        if (endpoint === '/skills/installed') return { clients: [] };
        return catalog(ids);
      });
      const skillReads = () => skillReadsFor(request.mock.calls).length;
      const view = await mount();
      await view.status(true);
      await view.navigate('nav.skills');
      await view.waitForSkillRow('original');
      await act(async () => view.find('data-skills-add-btn', 'true')?.click());
      const localDone = () => act(async () => view.find('data-import-test-skill', 'true')?.click());
      const notify = (ts: number) => view.emit({ type: 'skills_changed', ts });
      ids.push('imported');
      if (order === 'event first') {
        await notify(1);
        await act(async () => vi.advanceTimersByTimeAsync(25));
        await localDone();
      } else {
        await localDone();
        await act(async () => vi.advanceTimersByTimeAsync(25));
        await notify(1);
      }
      ids.push('concurrent');
      await notify(2);
      expect(skillReads()).toBe(2);
      await act(async () => vi.advanceTimersByTimeAsync(50));
      expect(skillReads()).toBe(3);
      expect(view.find('data-skill-card', 'imported')).not.toBeNull();
      expect(view.find('data-skill-card', 'concurrent')).not.toBeNull();
      expect(view.badge()).toContain('3');

      ids.push('later');
      await notify(3);
      await view.navigate('nav.overview');
      await act(async () => vi.advanceTimersByTimeAsync(50));
      expect(skillReads()).toBe(4);
      expect(view.badge()).toContain('4');
    },
  );

  it('reloads changed files on reconnect and protects an edited file changed in another window', async () => {
    let content: string | null = 'original';
    let contentHash = 'hash-1';
    const file = () => ({ relPath: 'note.md', isBinary: false, sizeBytes: 10, contentHash });
    const request = vi.spyOn(api, 'apiRequest').mockImplementation(async (endpoint) => {
      if (endpoint === '/skills/count') return ['example'].length;
      if (endpoint === '/skills') return catalog(['example']);
      if (endpoint === '/skills/example') {
        return {
          skill: makeSkill('example'),
          files: content === null ? [] : [file()],
          versions: [],
        };
      }
      if (endpoint.startsWith('/skills/example/files/read')) {
        if (content === null) throw new api.ApiError('File deleted', 404);
        return { ...file(), text: content, editHash: `edit-${contentHash}` };
      }
      if (endpoint === '/skills/tags') return { tags: [] };
      if (endpoint === '/skills/clients') return { targets: [] };
      if (endpoint === '/skills/installed') return { clients: [] };
      throw new Error(`Unexpected API request: ${endpoint}`);
    });
    const write = vi.spyOn(api, 'sendJson').mockImplementation(async (_endpoint, _method, body) => {
      const { expectedEditHash, content: draft } = body as {
        expectedEditHash: string;
        content: string;
      };
      if (content === null || expectedEditHash !== `edit-${contentHash}`) {
        throw new api.ApiError('File changed', 409);
      }
      content = draft;
      contentHash = 'saved';
      return { file: { ...file(), editHash: 'edit-saved' }, staleInstallCount: 0 };
    });
    const view = await mount();
    await view.status(true);
    await view.navigate('nav.skills');
    await view.waitForSkillRow('example');
    await act(async () => view.find('data-skill-card', 'example')?.click());
    await act(async () => view.find('data-detail-tab', 'files')?.click());
    await act(async () => view.find('data-workbench-mode', 'edit')?.click());
    const editor = () => view.find('data-workbench-editor', 'true');
    expect(editor()?.value).toBe('original');
    await view.status(false);
    content = 'updated after reconnect';
    contentHash = 'hash-2';
    await view.status(true);
    expect(editor()?.value).toBe(content);

    const input = editor();
    if (!input) throw new Error('Missing editor');
    const props = readReactProps<{ onChange: (e: unknown) => void }>(input);
    await act(async () => props.onChange({ target: { value: 'unsaved draft' } }));
    content = 'changed in second window';
    contentHash = 'hash-3';
    await view.emit({ type: 'skills_changed', ts: 1 });
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(editor()?.value).toBe('unsaved draft');
    expect(view.find('data-workbench-unsaved', 'true')).not.toBeNull();
    expect(
      request.mock.calls.filter(([endpoint]) => endpoint.includes('/files/read')),
    ).toHaveLength(2);

    await act(async () => view.find('data-workbench-save', 'true')?.click());
    expect(write).not.toHaveBeenCalled();
    const dialog = view.find('data-test-confirm', 'true');
    expect(dialog?.textContent).toContain(translate('skills.detail.fileChangedTitle'));
    await act(async () =>
      dialog
        ?.findFirst(
          (el) => el.tagName === 'BUTTON' && el.textContent === translate('common.cancel'),
        )
        ?.click(),
    );
    expect(editor()?.value).toBe('unsaved draft');
    await act(async () => view.find('data-workbench-revert', 'true')?.click());
    expect(editor()?.value).toBe(content);

    const saveDraft = () => act(async () => view.find('data-workbench-save', 'true')?.click());
    const confirmSave = () => act(async () => view.find('data-test-accept', 'true')?.click());
    const expectWrite = (expectedEditHash: string, draft: string) =>
      expect(write).toHaveBeenLastCalledWith('/skills/example/files', 'PUT', {
        path: 'note.md',
        content: draft,
        createOnly: false,
        expectedEditHash,
      });

    await act(async () => props.onChange({ target: { value: 'draft before SSE' } }));
    content = 'second window saved again';
    contentHash = 'hash-4';
    await view.emit({ type: 'skills_changed', ts: 2 });
    await saveDraft();
    expectWrite('edit-hash-3', 'draft before SSE');
    expect(editor()?.value).toBe('draft before SSE');
    expect(content).toBe('second window saved again');
    expect(view.find('data-test-confirm', 'true')).not.toBeNull();

    content = 'changed after dialog opened';
    contentHash = 'hash-5';
    await confirmSave();
    expectWrite('edit-hash-4', 'draft before SSE');
    expect(content).toBe('changed after dialog opened');
    expect(editor()?.value).toBe('draft before SSE');
    expect(view.find('data-test-confirm', 'true')).not.toBeNull();
    await confirmSave();
    expectWrite('edit-hash-5', 'draft before SSE');
    expect(content).toBe('draft before SSE');
    expect(view.find('data-workbench-unsaved', 'true')).toBeNull();

    await act(async () => props.onChange({ target: { value: 'draft after deletion' } }));
    content = 'second window saved before deletion';
    contentHash = 'hash-6';
    await saveDraft();
    expectWrite('edit-saved', 'draft after deletion');
    expect(view.find('data-test-confirm', 'true')).not.toBeNull();
    content = null;
    await confirmSave();
    expectWrite('edit-hash-6', 'draft after deletion');
    expect(content).toBeNull();
    expect(view.find('data-test-confirm', 'true')).toBeNull();
    expect(editor()?.value).toBe('draft after deletion');
    expect(view.find('data-workbench-unsaved', 'true')).not.toBeNull();
  });

  it('refreshes the sidebar when a library read is superseded by leaving the page', async () => {
    let settleOldRead: ((data: api.SkillsListResponse) => void) | undefined;
    const oldRead = new Promise<api.SkillsListResponse>((resolve) => {
      settleOldRead = resolve;
    });
    let skillReadCount = 0;
    const request = vi.spyOn(api, 'apiRequest').mockImplementation(async (endpoint) => {
      if (endpoint === '/skills/clients') return { targets: [] };
      if (endpoint === '/skills/installed') return { clients: [] };
      if (endpoint === '/skills/count' || endpoint === '/skills') {
        skillReadCount += 1;
        if (skillReadCount === 1) return 1;
        if (skillReadCount === 2) return oldRead;
        return 2;
      }
      return catalog(['skill-alpha', 'skill-beta']);
    });
    const skillReads = () => skillReadsFor(request.mock.calls).length;
    const view = await mount();
    await view.navigate('nav.skills');
    await act(async () => {
      await import('@/pages/skills-page');
      await Promise.resolve();
    });
    await vi.waitFor(async () => {
      await act(async () => {
        await Promise.resolve();
      });
      expect(skillReads()).toBe(2);
    });
    await view.navigate('nav.overview');

    expect(skillReads()).toBe(3);
    expect(view.badge()).toContain('2');
    await act(async () => settleOldRead?.(catalog(['skill-alpha'])));
    expect(view.badge()).toContain('2');
  });

  it('bypasses the 15s cache when triggering Ctrl+K refresh on the skills page', async () => {
    let libraryIds = ['skill-alpha'];
    let localDirs = ['disk-initial'];
    const request = vi.spyOn(api, 'apiRequest').mockImplementation(async (endpoint) => {
      if (endpoint === '/skills/count') return libraryIds.length;
      if (endpoint === '/skills') return catalog(libraryIds);
      if (endpoint === '/skills/clients') return { targets: [] };
      if (endpoint === '/skills/installed') return installedClients(localDirs);
      return catalog(libraryIds);
    });
    const readsFor = (target: string) =>
      request.mock.calls.filter(([endpoint]) => endpoint === target).length;

    const view = await mount();
    await view.navigate('nav.skills');
    await view.waitForSkillRow('skill-alpha');
    const skillReadsBefore = readsFor('/skills');

    await act(async () => view.find('data-skills-tab', 'local')?.click());
    await vi.waitFor(() => expect(readsFor('/skills/installed')).toBe(1));
    expect(view.find('data-local-skill-card', 'disk-initial')).not.toBeNull();

    // Switching tabs within 15s TTL reuses the cached installed-skills snapshot
    await act(async () => view.find('data-skills-tab', 'library')?.click());
    await act(async () => view.find('data-skills-tab', 'local')?.click());
    expect(readsFor('/skills/installed')).toBe(1);
    expect(readsFor('/skills')).toBe(skillReadsBefore);

    libraryIds = ['skill-alpha', 'skill-beta'];
    localDirs = ['disk-updated'];

    // Opening Ctrl+K palette and executing Refresh bypasses TTL on Library and Local
    await view.pressKey({ key: 'k', ctrlKey: true, isComposing: false, preventDefault: vi.fn() });
    await act(async () => {
      await import('@/components/app-command-palette');
      await Promise.resolve();
      await Promise.resolve();
    });
    const dialog = view.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog');
    const combobox = dialog?.findFirst((el) => el.getAttribute('role') === 'combobox');
    if (!dialog || !combobox) throw new Error('Missing command palette dialog/combobox');
    const comboProps = readReactProps<{ onChange: (e: unknown) => void }>(combobox);
    await act(async () =>
      comboProps.onChange({ target: { value: translate('palette.action.refresh') } }),
    );
    const refreshOption = dialog.findFirst(
      (el) =>
        el.getAttribute('role') === 'option' &&
        el.textContent.includes(translate('palette.action.refresh')),
    );
    if (!refreshOption) throw new Error('Missing refresh option in command palette');
    await act(async () => refreshOption.click());

    await vi.waitFor(() => {
      expect(readsFor('/skills')).toBeGreaterThan(skillReadsBefore);
      expect(readsFor('/skills/installed')).toBe(2);
    });
    expect(view.find('data-local-skill-card', 'disk-updated')).not.toBeNull();
    expect(view.find('data-local-skill-card', 'disk-initial')).toBeNull();
    expect(view.badge()).toContain('2');
  });
});
