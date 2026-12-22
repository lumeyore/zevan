import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { ThemeProvider } from '@/lib/theme';
import { UpstreamsPage } from '@/pages/upstreams-page';
import { makeLifecycle, makeProjectSummary, makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import type { UpstreamDetailV3, UpstreamSummaryV3 } from './mcp-v3-api';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
      createElement('div', rest, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;

function byAttr(root: MiniElement, attr: string, value?: string): MiniElement | null {
  return root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );
}

function setReactValue(el: MiniElement | null, value: string) {
  expect(el).not.toBeNull();
  const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  const props = (
    el as unknown as Record<string, { onChange?: (ev: { target: { value: string } }) => void }>
  )[propsKey as string];
  props.onChange?.({ target: { value } });
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function makeDetail(name: string, note: string | null): UpstreamDetailV3 {
  return {
    serviceId: `global/${name}`,
    scope: 'global',
    name,
    icon: null,
    note,
    revision: 'rev-1',
    status: 'ready',
    health: 'ready',
    lifecycle: makeLifecycle({ managed: false }),
    estimatedTokens: 900,
    originalEstimatedTokens: 900,
    failure: null,
    projectScope: { mode: 'selected', projects: ['zevan'] },
    definition: {
      transport: 'http',
      enabled: true,
      url: 'http://127.0.0.1:18084/mcp',
      description: 'Remote memory server description',
      note,
      projectScope: { mode: 'selected', projects: ['zevan'] },
    },
    redactedDefinition: {
      transport: 'http',
      enabled: true,
      url: 'http://127.0.0.1:18084/mcp',
      projectScope: { mode: 'selected', projects: ['zevan'] },
    },
    catalogFetchedAt: 1700000000,
    instructions: null,
    instances: [],
    tools: [],
    whereUsed: {
      scope: 'global',
      configuredProjects: ['zevan'],
      visibleAgents: [],
      actualCalls7d: [],
    },
    recentErrors: [],
  };
}

describe('MCP service notes and project group notes', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    clearPageCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    teardown?.();
    teardown = null;
  });

  it('renders note strip above description while preserving HTTP External tag, patches note without probing, and edits project group notes', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    vi.stubGlobal('requestAnimationFrame', dom.win.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.win.cancelAnimationFrame);
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    teardown = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };

    const service: UpstreamSummaryV3 = {
      ...makeUpstreamSummary({
        name: 'openviking',
        transport: 'http',
        managed: false,
        status: 'ready',
        health: 'ready',
        description: 'Remote memory server description',
        projectScope: { mode: 'selected', projects: ['zevan'] },
        definition: {
          transport: 'http',
          enabled: true,
          url: 'http://127.0.0.1:18084/mcp',
          description: 'Remote memory server description',
        },
      }),
      note: 'Local staging note',
    };

    vi.spyOn(api, 'listUpstreams').mockResolvedValue({ globalRevision: 'rev-1', items: [service] });
    vi.spyOn(api, 'listProjects').mockResolvedValue({
      items: [
        makeProjectSummary({
          id: 'zevan',
          name: 'Zevan Gateway',
          color: '#10b981',
          note: 'Primary gateway workspace',
        }),
      ],
    });
    vi.spyOn(api, 'listServiceOverrides').mockResolvedValue({
      revision: 'rev-1',
      serviceId: 'global/openviking',
      orphanedCount: 0,
      items: [],
    });
    vi.spyOn(api, 'scanLocalConfigs').mockResolvedValue({
      files: [],
      conflicts: [],
      candidates: [],
    });
    const testConnSpy = vi.spyOn(api, 'testUpstreamConnection');
    const restartSpy = vi.spyOn(api, 'restartUpstream');
    const patchNoteSpy = vi
      .spyOn(api, 'patchUpstreamNote')
      .mockImplementation(async (_scope, _name, note) => ({
        ok: true,
        revision: 'rev-note-1',
        note,
      }));
    vi.spyOn(api, 'fetchUpstreamDetail').mockResolvedValue(
      makeDetail('openviking', 'Updated staging note'),
    );
    vi.spyOn(api, 'fetchProjectDetail').mockResolvedValue({
      id: 'zevan',
      revision: 'proj-rev-1',
      entryUrl: 'http://127.0.0.1:18765/gateway?project=zevan',
      rootExists: true,
      manifest: {
        name: 'Zevan Gateway',
        root: 'D:/work/zevan',
        description: 'Main workspace',
        note: 'Primary gateway workspace',
        color: '#10b981',
        disabledTools: ['noisy__tool'],
        pinnedTools: ['openviking__search'],
        upstreams: {},
      },
      services: [],
      onlineSessions: [],
      recentCall: null,
      callStats7d: [],
      knownAgents: [],
    });
    const updateProjectSpy = vi.spyOn(api, 'updateProject').mockResolvedValue({
      ok: true,
      id: 'zevan',
      revision: 'proj-rev-2',
    });

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <ThemeProvider>
            <Provider delay={0}>
              <UpstreamsPage refreshTrigger={0} />
            </Provider>
          </ThemeProvider>
        </LocaleProvider>,
      );
      await flushMicrotasks();
    });

    // Single-layer flat MCP card renders compact note pill inside header tags row with zero inner white box
    const card = byAttr(host, 'data-mcp-card', 'openviking');
    expect(card).not.toBeNull();
    expect(card?.className).toContain('zv-mcp-card');
    expect(card?.getAttribute('data-card-tone')).toBeNull();
    expect(card?.textContent).toContain('HTTP · External');
    const headerRow = byAttr(card as MiniElement, 'data-card-header-row', 'true');
    const notePill = byAttr(headerRow as MiniElement, 'data-mcp-note-pill', 'openviking');
    const descEl = byAttr(card as MiniElement, 'data-mcp-card-description', 'openviking');
    expect(notePill?.textContent).toContain('Local staging note');
    expect(notePill?.className).toContain('zv-card-note-pill');
    expect(descEl?.textContent).toBe('Remote memory server description');
    expect(byAttr(card as MiniElement, 'data-ms-card-inner', 'true')).toBeNull();

    // Clicking header note pill opens edit dialog without navigating; trailing X clears directly without modal or detail
    await act(async () => {
      notePill?.click();
      await flushMicrotasks();
    });
    expect(byAttr(host, 'data-mcp-detail-view')).toBeNull();
    const noteInput = byAttr(dom.doc.body, 'data-note-edit-input', 'true');
    await act(async () => {
      setReactValue(noteInput, 'Updated staging note');
      await flushMicrotasks();
    });
    await act(async () => {
      byAttr(dom.doc.body, 'data-note-edit-save', 'true')?.click();
      await flushMicrotasks();
    });
    expect(patchNoteSpy).toHaveBeenCalledWith('global', 'openviking', 'Updated staging note');
    expect(testConnSpy).not.toHaveBeenCalled();
    expect(restartSpy).not.toHaveBeenCalled();
    expect(
      byAttr(headerRow as MiniElement, 'data-mcp-note-pill', 'openviking')?.textContent,
    ).toContain('Updated staging note');
    const clearMcpNoteBtn = byAttr(card as MiniElement, 'data-mcp-note-clear-btn', 'openviking');
    expect(clearMcpNoteBtn).not.toBeNull();
    await act(async () => {
      clearMcpNoteBtn?.click();
      await flushMicrotasks();
    });
    expect(patchNoteSpy).toHaveBeenLastCalledWith('global', 'openviking', null);
    expect(byAttr(host, 'data-mcp-detail-view')).toBeNull();
    expect(byAttr(dom.doc.body, 'data-note-edit-input', 'true')).toBeNull();
    await act(async () => {
      byAttr(card as MiniElement, 'data-mcp-card-note-btn', 'openviking')?.click();
      await flushMicrotasks();
    });
    await act(async () => {
      setReactValue(byAttr(dom.doc.body, 'data-note-edit-input', 'true'), 'Updated staging note');
      await flushMicrotasks();
    });
    await act(async () => {
      byAttr(dom.doc.body, 'data-note-edit-save', 'true')?.click();
      await flushMicrotasks();
    });

    // Project group header shows project note and edits cleanly via updateProject preserving all manifest fields
    const projGroup = byAttr(host, 'data-mcp-scope-group', 'proj:zevan');
    const projNoteBtn = byAttr(projGroup as MiniElement, 'data-group-header-note', 'true');
    expect(projNoteBtn?.textContent).toContain('Primary gateway workspace');
    await act(async () => {
      projNoteBtn?.click();
      await flushMicrotasks();
    });
    const projInput = byAttr(dom.doc.body, 'data-note-edit-input', 'true');
    await act(async () => {
      setReactValue(projInput, 'Updated workspace note');
      await flushMicrotasks();
    });
    await act(async () => {
      byAttr(dom.doc.body, 'data-note-edit-save', 'true')?.click();
      await flushMicrotasks();
    });
    expect(updateProjectSpy).toHaveBeenCalledWith('zevan', {
      revision: 'proj-rev-1',
      name: 'Zevan Gateway',
      root: 'D:/work/zevan',
      description: 'Main workspace',
      note: 'Updated workspace note',
      color: '#10b981',
      disabledTools: ['noisy__tool'],
      pinnedTools: ['openviking__search'],
    });
    expect(
      byAttr(projGroup as MiniElement, 'data-group-header-note', 'true')?.textContent,
    ).toContain('Updated workspace note');

    // Switch to List View: L2 row renders BOTH inline note pill and description alongside HTTP · External
    await act(async () => {
      byAttr(host, 'data-mcp-view-mode', 'list')?.click();
      await flushMicrotasks();
    });
    const row = byAttr(host, 'data-mcp-row', 'openviking');
    expect(row?.textContent).toContain('HTTP · External');
    expect(byAttr(row as MiniElement, 'data-mcp-note-pill', 'openviking')?.textContent).toContain(
      'Updated staging note',
    );
    expect(byAttr(row as MiniElement, 'data-mcp-row-description', 'openviking')?.textContent).toBe(
      'Remote memory server description',
    );

    // Open MCP Detail: inline note pill appears in header and clears cleanly via Clear note button
    await act(async () => {
      row?.click();
      await flushMicrotasks();
    });
    const detailNoteBtn = byAttr(host, 'data-mcp-detail-note', 'true');
    expect(detailNoteBtn?.textContent).toContain('Updated staging note');
    await act(async () => {
      detailNoteBtn?.click();
      await flushMicrotasks();
    });
    await act(async () => {
      byAttr(dom.doc.body, 'data-note-edit-clear', 'true')?.click();
      await flushMicrotasks();
    });
    expect(patchNoteSpy).toHaveBeenLastCalledWith('global', 'openviking', null);
    expect(testConnSpy).not.toHaveBeenCalled();
    expect(restartSpy).not.toHaveBeenCalled();
    expect(byAttr(host, 'data-mcp-detail-note', 'true')?.textContent).toContain('Add note');
  });
});
