import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectServicesPickerDialog } from '@/components/project-services-picker-dialog';
import { LocaleProvider } from '@/lib/i18n';
import { makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-picker-dialog' }, children) : null,
    DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});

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
    onCheckedChange?: () => void;
    'aria-label'?: string;
  }) =>
    createElement('button', {
      id,
      type: 'button',
      role: 'checkbox',
      'aria-checked': checked ? 'true' : 'false',
      'aria-label': ariaLabel,
      disabled,
      onClick: () => onCheckedChange?.(),
    }),
}));

function triggerReactInputChange(el: MiniElement | null, nextValue: string) {
  expect(el).not.toBeNull();
  const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  expect(propsKey).toBeDefined();
  const props = (
    el as unknown as Record<string, { onChange?: (ev: { target: { value: string } }) => void }>
  )[propsKey as string];
  props.onChange?.({ target: { value: nextValue } });
}

describe('ProjectServicesPickerDialog draft preservation and pluralization', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  it('preserves unsaved search and checkbox edits across background SSE prop refreshes while open', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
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

    const baseUpstreams = [
      makeUpstreamSummary({
        name: 'global-svc',
        title: 'Global MCP',
        projectScope: { mode: 'all', projects: [] },
      }),
      makeUpstreamSummary({
        name: 'docs',
        title: 'Docs MCP',
        projectScope: { mode: 'selected', projects: ['alpha'] },
      }),
      makeUpstreamSummary({
        name: 'search',
        title: 'Search MCP',
        projectScope: { mode: 'selected', projects: ['beta', 'gamma'] },
      }),
      makeUpstreamSummary({
        name: 'spare',
        title: 'Spare MCP',
        projectScope: { mode: 'unassigned', projects: [] },
      }),
    ];

    const allProjects = [
      { id: 'alpha', name: 'Alpha', color: '#3226B5' },
      { id: 'beta', name: 'Beta', color: '#2CAF42' },
      { id: 'gamma', name: 'Gamma', color: '#16A8C5' },
    ];

    const renderDialog = (props: {
      open: boolean;
      projectId: string;
      currentlyBoundNames: ReadonlySet<string>;
      allUpstreams?: typeof baseUpstreams;
    }) =>
      act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <ProjectServicesPickerDialog
              open={props.open}
              onOpenChange={() => {}}
              projectId={props.projectId}
              projectName={props.projectId}
              allUpstreams={props.allUpstreams ?? baseUpstreams}
              allProjects={allProjects}
              currentlyBoundNames={props.currentlyBoundNames}
              globalRevision="rev-1"
              onSaved={() => {}}
            />
          </LocaleProvider>,
        );
        await Promise.resolve();
      });

    await renderDialog({
      open: true,
      projectId: 'alpha',
      currentlyBoundNames: new Set(['docs']),
    });

    // Single-project service displays its direct project name while multi-project shows pluralized count
    expect(host.textContent).toContain('Alpha');
    expect(host.textContent).not.toContain('1 project');
    expect(host.textContent).toContain('2 projects');
    expect(host.textContent).toContain('1 global service applies automatically');

    // User toggles Spare MCP checkbox and filters search input
    const spareCheckbox = host.findFirst(
      (el: MiniElement) =>
        el.getAttribute('role') === 'checkbox' && el.getAttribute('aria-label') === 'Spare MCP',
    );
    expect(spareCheckbox?.getAttribute('aria-checked')).toBe('false');
    act(() => {
      spareCheckbox?.click();
    });
    expect(spareCheckbox?.getAttribute('aria-checked')).toBe('true');

    const searchInput = host.findFirst((el: MiniElement) => el.tagName === 'INPUT');
    act(() => {
      triggerReactInputChange(searchInput, 'spare');
    });
    expect(host.findFirst((el: MiniElement) => el.tagName === 'INPUT')?.value).toBe('spare');
    expect(host.textContent).toContain('Spare MCP');
    expect(host.textContent).not.toContain('Docs MCP');

    // Clear search button resets query cleanly
    const clearBtn = host.findFirst(
      (el: MiniElement) => el.getAttribute('aria-label') === 'Clear service search',
    );
    expect(clearBtn).not.toBeNull();

    // Non-matching search shows distinct no-match message + global note instead of truly-empty text
    act(() => {
      triggerReactInputChange(searchInput, 'global-svc');
    });
    expect(host.textContent).toContain('No services match "global-svc"');
    expect(host.textContent).toContain('Global services apply to all projects automatically');
    expect(host.textContent).not.toContain('No non-global services available to link.');

    // Clicking clear search restores candidates
    act(() => {
      host
        .findFirst((el: MiniElement) => el.getAttribute('aria-label') === 'Clear service search')
        ?.click();
    });
    expect(host.findFirst((el: MiniElement) => el.tagName === 'INPUT')?.value).toBe('');
    expect(host.textContent).toContain('Docs MCP');

    // Re-apply search query to verify SSE refresh preserves unsaved search and checkbox edits
    act(() => {
      triggerReactInputChange(
        host.findFirst((el: MiniElement) => el.tagName === 'INPUT'),
        'spare',
      );
    });

    // Background SSE refresh passes a fresh Set and cloned upstreams array while dialog stays open
    await renderDialog({
      open: true,
      projectId: 'alpha',
      currentlyBoundNames: new Set(['docs']),
      allUpstreams: baseUpstreams.map((u) => ({ ...u })),
    });

    // Unsaved search text, filtered candidate view, and checkbox edit must remain intact
    const inputAfterSse = host.findFirst((el: MiniElement) => el.tagName === 'INPUT');
    expect(inputAfterSse?.value).toBe('spare');
    expect(host.textContent).not.toContain('Docs MCP');
    const spareAfterSse = host.findFirst(
      (el: MiniElement) =>
        el.getAttribute('role') === 'checkbox' && el.getAttribute('aria-label') === 'Spare MCP',
    );
    expect(spareAfterSse?.getAttribute('aria-checked')).toBe('true');

    // Switching project resets search and syncs draft selection from the new project's bound names
    await renderDialog({
      open: true,
      projectId: 'beta',
      currentlyBoundNames: new Set(['search']),
    });
    expect(host.findFirst((el: MiniElement) => el.tagName === 'INPUT')?.value).toBe('');
    expect(
      host
        .findFirst(
          (el: MiniElement) =>
            el.getAttribute('role') === 'checkbox' && el.getAttribute('aria-label') === 'Spare MCP',
        )
        ?.getAttribute('aria-checked'),
    ).toBe('false');
    expect(
      host
        .findFirst(
          (el: MiniElement) =>
            el.getAttribute('role') === 'checkbox' &&
            el.getAttribute('aria-label') === 'Search MCP',
        )
        ?.getAttribute('aria-checked'),
    ).toBe('true');

    // Truly empty non-global list displays empty state + global note
    await renderDialog({
      open: true,
      projectId: 'beta',
      currentlyBoundNames: new Set(),
      allUpstreams: [baseUpstreams[0]],
    });
    expect(host.textContent).toContain('No non-global services available to link.');
    expect(host.textContent).toContain('Global services apply to all projects automatically');
  });
});
