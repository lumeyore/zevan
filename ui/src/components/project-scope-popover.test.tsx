import { act, type ComponentType, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { ProjectScopeEditor, ProjectScopePopover } from '@/components/project-scope-popover';
import type { ProjectScope } from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { DEFAULT_ROUTE_COLOR_HEX } from '@/lib/palette';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

function triggerReactInputChange(el: MiniElement | null, nextValue: string) {
  expect(el).not.toBeNull();
  const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  expect(propsKey).toBeDefined();
  const props = (
    el as unknown as Record<string, { onChange?: (ev: { target: { value: string } }) => void }>
  )[propsKey as string];
  props.onChange?.({ target: { value: nextValue } });
}

describe('ProjectScopeEditor & ProjectScopePopover vertical multi-select list', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    vi.restoreAllMocks();
    teardown?.();
    teardown = null;
  });

  function mountDom() {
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
    return { dom, host, root };
  }

  it('renders vertical checkbox rows with route color dots, distinct IDs, and hides search for <= 4 projects', async () => {
    const { host, root } = mountDom();
    const onToggle = vi.fn();
    const projects = [
      { id: 'alpha', name: 'Alpha Studio', color: '#2CAF42' },
      { id: 'beta', name: 'beta', color: null },
      { id: 'gamma', name: 'Gamma Lab' },
    ];

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <ProjectScopeEditor
            mode="selected"
            selectedProjects={['alpha']}
            projects={projects}
            onModeChange={() => {}}
            onToggleProject={onToggle}
          />
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    // Search input stays hidden when project count is 4 or fewer
    expect(
      host.findFirst((el) => el.getAttribute('data-testid') === 'project-scope-search'),
    ).toBeNull();
    expect(
      host.findFirst((el) => el.getAttribute('data-testid') === 'project-scope-list'),
    ).not.toBeNull();

    const alphaRow = host.findFirst((el) => el.getAttribute('data-project-scope-id') === 'alpha');
    const betaRow = host.findFirst((el) => el.getAttribute('data-project-scope-id') === 'beta');
    const gammaRow = host.findFirst((el) => el.getAttribute('data-project-scope-id') === 'gamma');

    expect(alphaRow?.getAttribute('role')).toBe('checkbox');
    expect(alphaRow?.getAttribute('aria-checked')).toBe('true');
    expect(alphaRow?.textContent).toContain('Alpha Studio');
    expect(alphaRow?.textContent).toContain('alpha');

    // Identical display name and ID should not duplicate text
    expect(betaRow?.getAttribute('role')).toBe('checkbox');
    expect(betaRow?.getAttribute('aria-checked')).toBe('false');
    expect(betaRow?.textContent?.trim()).toBe('beta');

    // Explicit color and fallback color dots render cleanly
    const alphaDot = host.findFirst((el) => el.getAttribute('data-project-color-dot') === 'alpha');
    const betaDot = host.findFirst((el) => el.getAttribute('data-project-color-dot') === 'beta');
    const gammaDot = host.findFirst((el) => el.getAttribute('data-project-color-dot') === 'gamma');
    expect(alphaDot?.style.backgroundColor).toBe('#2caf42');
    expect(betaDot?.style.backgroundColor).toBe(DEFAULT_ROUTE_COLOR_HEX);
    expect(gammaDot?.style.backgroundColor).toBe(DEFAULT_ROUTE_COLOR_HEX);

    await act(async () => {
      gammaRow?.click();
      await Promise.resolve();
    });
    expect(onToggle).toHaveBeenCalledWith('gamma');
  });

  it('shows compact search when > 4 projects, filters by name or ID, and shows empty state', async () => {
    const { host, root } = mountDom();
    const projects = [
      { id: 'proj-alpha', name: 'Alpha Workspace', color: '#3226B5' },
      { id: 'proj-beta', name: 'Beta Core', color: '#2CAF42' },
      { id: 'proj-gamma', name: 'Gamma Ops', color: '#16A8C5' },
      { id: 'proj-delta', name: 'Delta Web', color: '#D36E09' },
      { id: 'proj-epsilon', name: 'Epsilon CLI', color: '#792AB2' },
    ];

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <ProjectScopeEditor
            mode="selected"
            selectedProjects={['proj-alpha']}
            projects={projects}
            onModeChange={() => {}}
            onToggleProject={() => {}}
          />
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const searchInput = host.findFirst(
      (el) => el.getAttribute('data-testid') === 'project-scope-search',
    );
    expect(searchInput).not.toBeNull();
    expect(host.findAll((el) => el.getAttribute('role') === 'checkbox')).toHaveLength(5);

    // Filter by display name substring
    await act(async () => {
      triggerReactInputChange(searchInput, 'delta');
      await Promise.resolve();
    });
    const afterNameFilter = host.findAll((el) => el.getAttribute('role') === 'checkbox');
    expect(afterNameFilter).toHaveLength(1);
    expect(afterNameFilter[0]?.getAttribute('data-project-scope-id')).toBe('proj-delta');

    // Filter by project ID substring
    await act(async () => {
      triggerReactInputChange(searchInput, 'proj-eps');
      await Promise.resolve();
    });
    const afterIdFilter = host.findAll((el) => el.getAttribute('role') === 'checkbox');
    expect(afterIdFilter).toHaveLength(1);
    expect(afterIdFilter[0]?.getAttribute('data-project-scope-id')).toBe('proj-epsilon');

    // Non-matching query displays empty search state
    await act(async () => {
      triggerReactInputChange(searchInput, 'nonexistent-xyz');
      await Promise.resolve();
    });
    expect(host.findAll((el) => el.getAttribute('role') === 'checkbox')).toHaveLength(0);
    const emptyState = host.findFirst(
      (el) => el.getAttribute('data-testid') === 'project-scope-search-empty',
    );
    expect(emptyState?.textContent).toContain('No matching projects');
  });

  it('supports ProjectScopePopover checkbox toggle, cancel reset, and save persistence', async () => {
    const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
    const { dom, host, root } = mountDom();
    const onSave = vi.fn(async (_next: ProjectScope) => true);

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          {createElement(
            Provider,
            { delay: 0 },
            createElement(ProjectScopePopover, {
              upstreamKey: 'global/demo',
              projectScope: { mode: 'selected', projects: ['alpha'] },
              projects: [
                { id: 'alpha', name: 'Alpha Studio', color: '#3226B5' },
                { id: 'beta', name: 'Beta Core', color: '#2CAF42' },
                { id: 'gamma', name: 'Gamma Lab', color: '#16A8C5' },
              ],
              onSave,
            }),
          )}
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const findTrigger = () =>
      host.findFirst((el) => el.getAttribute('data-project-scope-trigger') === 'selected');

    // Open, toggle beta, then cancel -> onSave must not fire and draft resets on reopen
    await act(async () => {
      findTrigger()?.click();
      await Promise.resolve();
    });
    let dialog = dom.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog');
    const betaRowFirst = dialog?.findFirst(
      (el) => el.getAttribute('data-project-scope-id') === 'beta',
    );
    await act(async () => {
      betaRowFirst?.click();
      await Promise.resolve();
    });
    expect(betaRowFirst?.getAttribute('aria-checked')).toBe('true');

    const cancelBtn = dialog?.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Cancel',
    );
    expect(cancelBtn).not.toBeNull();
    await act(async () => {
      cancelBtn?.click();
      await Promise.resolve();
    });
    expect(findTrigger()?.getAttribute('aria-expanded')).toBe('false');
    expect(onSave).not.toHaveBeenCalled();

    // Reopen -> beta should be unchecked again; select gamma and save
    await act(async () => {
      findTrigger()?.click();
      await Promise.resolve();
    });
    expect(findTrigger()?.getAttribute('aria-expanded')).toBe('true');
    const dialogs = dom.doc.body.findAll((el) => el.getAttribute('role') === 'dialog');
    dialog = dialogs[dialogs.length - 1] ?? null;
    const betaRowReopened = dialog?.findFirst(
      (el) => el.getAttribute('data-project-scope-id') === 'beta',
    );
    const gammaRow = dialog?.findFirst(
      (el) => el.getAttribute('data-project-scope-id') === 'gamma',
    );
    expect(betaRowReopened?.getAttribute('aria-checked')).toBe('false');

    await act(async () => {
      gammaRow?.click();
      await Promise.resolve();
    });
    expect(gammaRow?.getAttribute('aria-checked')).toBe('true');

    const saveBtn = dialog?.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Save',
    );
    await act(async () => {
      saveBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith({
      mode: 'selected',
      projects: ['alpha', 'gamma'],
    });
  });

  it('keeps the selected count badge visible at 0 selected without header jump and guides users to Unbound', async () => {
    const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
    const { dom, host, root } = mountDom();

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          {createElement(
            Provider,
            { delay: 0 },
            createElement(ProjectScopePopover, {
              upstreamKey: 'global/demo',
              projectScope: { mode: 'selected', projects: ['alpha'] },
              projects: [{ id: 'alpha', name: 'Alpha Studio', color: '#3226B5' }],
              onSave: async () => true,
            }),
          )}
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-project-scope-trigger') === 'selected')?.click();
      await Promise.resolve();
    });

    const dialog = dom.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog');
    expect(
      dialog
        ?.findFirst((el) => el.getAttribute('data-testid') === 'project-scope-popover-count')
        ?.textContent.trim(),
    ).toBe('1 selected');

    // Unchecking the last selected project keeps the counter badge mounted as "0 selected"
    await act(async () => {
      dialog?.findFirst((el) => el.getAttribute('data-project-scope-id') === 'alpha')?.click();
      await Promise.resolve();
    });
    const zeroCountBadge = dialog?.findFirst(
      (el) => el.getAttribute('data-testid') === 'project-scope-popover-count',
    );
    expect(zeroCountBadge).not.toBeNull();
    expect(zeroCountBadge?.textContent.trim()).toBe('0 selected');
    expect(dialog?.textContent).toContain('Unbound');
  });

  it('supports horizontal and vertical arrow roving radio navigation in ProjectScopeEditor', async () => {
    const { host, root } = mountDom();
    const onModeChange = vi.fn();

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <ProjectScopeEditor
            mode="all"
            selectedProjects={[]}
            projects={[{ id: 'alpha', name: 'Alpha Studio' }]}
            onModeChange={onModeChange}
            onToggleProject={() => {}}
          />
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const globalRadio = host.findFirst(
      (el) => el.getAttribute('data-project-scope-mode') === 'all',
    );
    const propsKey = Object.keys(globalRadio ?? {}).find((k) => k.startsWith('__reactProps$'));
    const onKeyDown = (
      globalRadio as unknown as Record<
        string,
        { onKeyDown?: (ev: { key: string; preventDefault: () => void }) => void }
      >
    )[propsKey as string]?.onKeyDown;

    onKeyDown?.({ key: 'ArrowRight', preventDefault: () => {} });
    expect(onModeChange).toHaveBeenLastCalledWith('selected');

    onKeyDown?.({ key: 'ArrowLeft', preventDefault: () => {} });
    expect(onModeChange).toHaveBeenLastCalledWith('unassigned');

    onKeyDown?.({ key: 'ArrowDown', preventDefault: () => {} });
    expect(onModeChange).toHaveBeenLastCalledWith('selected');

    onKeyDown?.({ key: 'ArrowUp', preventDefault: () => {} });
    expect(onModeChange).toHaveBeenLastCalledWith('unassigned');
  });

  it('coordinates nested pinned InfoTooltip pointer and Escape layering without closing ProjectScopePopover prematurely', async () => {
    const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
    const { dom, host, root } = mountDom();
    vi.stubGlobal('requestAnimationFrame', window.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', window.cancelAnimationFrame);
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const winHandlers = new Map<string, Set<EventListener>>();
    const origAdd = dom.win.addEventListener as (type: string, fn: EventListener) => void;
    const origRemove = dom.win.removeEventListener as (type: string, fn: EventListener) => void;
    dom.win.addEventListener = (type: string, fn: EventListener) => {
      origAdd(type, fn);
      const set = winHandlers.get(type) ?? new Set();
      set.add(fn);
      winHandlers.set(type, set);
    };
    dom.win.removeEventListener = (type: string, fn: EventListener) => {
      origRemove(type, fn);
      winHandlers.get(type)?.delete(fn);
    };
    const dispatchWin = (type: string, ev: Record<string, unknown>) => {
      const payload = {
        preventDefault: () => {},
        stopPropagation: () => {},
        ...ev,
      } as unknown as Event;
      if (type === 'keydown') {
        for (const fn of Array.from(dom.doc.listeners.get('keydown') ?? [])) fn(payload);
      }
      for (const fn of Array.from(winHandlers.get(type) ?? [])) fn(payload);
    };

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            {createElement(
              Provider,
              { delay: 0 },
              createElement(ProjectScopePopover, {
                upstreamKey: 'global/demo',
                projectScope: { mode: 'all', projects: [] },
                projects: [{ id: 'alpha', name: 'Alpha Studio', color: '#3226B5' }],
                onSave: async () => true,
              }),
            )}
          </LocaleProvider>,
        );
        await Promise.resolve();
      });

      const findTrigger = () =>
        host.findFirst((el) => el.getAttribute('data-project-scope-trigger') === 'all');
      await act(async () => {
        findTrigger()?.click();
        await Promise.resolve();
      });
      expect(findTrigger()?.getAttribute('aria-expanded')).toBe('true');

      const dialog = dom.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog');
      const infoTrigger = dialog?.findFirst(
        (el) => el.tagName === 'BUTTON' && el.hasAttribute('aria-expanded'),
      );
      expect(infoTrigger).not.toBeNull();

      // Pin the nested InfoTooltip open
      await act(async () => {
        infoTrigger?.click();
        await Promise.resolve();
      });
      expect(infoTrigger?.getAttribute('aria-expanded')).toBe('true');
      const tooltipSurface = dom.doc.body.findFirst(
        (el) =>
          el.getAttribute('role') === 'tooltip' ||
          Boolean(el.getAttribute('id')?.endsWith('-content')),
      );
      expect(tooltipSurface).not.toBeNull();

      // Pointerdown inside portaled tooltip surface must NOT close the popover or tooltip
      await act(async () => {
        dispatchWin('pointerdown', { target: tooltipSurface });
        await Promise.resolve();
      });
      expect(infoTrigger?.getAttribute('aria-expanded')).toBe('true');
      expect(findTrigger()?.getAttribute('aria-expanded')).toBe('true');

      // First Escape dismisses only the pinned tooltip; popover remains open
      await act(async () => {
        dispatchWin('keydown', { key: 'Escape' });
        await Promise.resolve();
      });
      expect(infoTrigger?.getAttribute('aria-expanded')).toBe('false');
      expect(findTrigger()?.getAttribute('aria-expanded')).toBe('true');

      // Second Escape closes the popover itself
      await act(async () => {
        dispatchWin('keydown', { key: 'Escape' });
        await Promise.resolve();
      });
      expect(findTrigger()?.getAttribute('aria-expanded')).toBe('false');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps ProjectScopePopover open and resets saving state without unhandled rejections when onSave returns false', async () => {
    const Provider = TooltipProvider as ComponentType<{ delay?: number; children?: ReactNode }>;
    const { dom, host, root } = mountDom();
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onUnhandled);

    let resolveSave!: (ok: boolean) => void;
    const onSave = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve;
        }),
    );

    try {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            {createElement(
              Provider,
              { delay: 0 },
              createElement(ProjectScopePopover, {
                upstreamKey: 'global/demo',
                projectScope: { mode: 'all', projects: [] },
                projects: [{ id: 'alpha', name: 'Alpha Studio', color: '#3226B5' }],
                onSave,
              }),
            )}
          </LocaleProvider>,
        );
        await Promise.resolve();
      });

      const findTrigger = () =>
        host.findFirst((el) => el.getAttribute('data-project-scope-trigger') === 'all');
      await act(async () => {
        findTrigger()?.click();
        await Promise.resolve();
      });
      const dialog = dom.doc.body.findFirst((el) => el.getAttribute('role') === 'dialog');
      const unboundRadio = dialog?.findFirst(
        (el) => el.getAttribute('data-project-scope-mode') === 'unassigned',
      );
      await act(async () => {
        unboundRadio?.click();
        await Promise.resolve();
      });

      const saveBtn = dialog?.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Save',
      );
      await act(async () => {
        saveBtn?.click();
        await Promise.resolve();
      });

      // Clicking the trigger while save is in flight must not collapse the popover
      await act(async () => {
        findTrigger()?.click();
        await Promise.resolve();
      });
      expect(findTrigger()?.getAttribute('aria-expanded')).toBe('true');

      await act(async () => {
        resolveSave(false);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(onSave).toHaveBeenCalledTimes(1);
      expect(findTrigger()?.getAttribute('aria-expanded')).toBe('true');
      const saveBtnAfter = dialog?.findFirst(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Save',
      );
      expect(saveBtnAfter).not.toBeNull();
      expect(saveBtnAfter?.hasAttribute('disabled')).toBe(false);
      expect(rejections).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('uses safe line-height and tooltip titles on segmented scope buttons so CJK fallback glyphs do not clip vertically', async () => {
    const { host, root } = mountDom();

    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
          <ProjectScopeEditor
            mode="all"
            selectedProjects={[]}
            projects={[]}
            onModeChange={() => {}}
            onToggleProject={() => {}}
          />
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const radios = host.findAll((el) => el.getAttribute('role') === 'radio');
    expect(radios).toHaveLength(3);
    for (const radio of radios) {
      const cls = radio.getAttribute('class') ?? '';
      expect(cls).toContain('leading-normal');
      expect(cls).toContain('min-w-0');
      expect(cls).not.toContain('leading-none');
      expect(radio.getAttribute('title')).toBe(radio.textContent.trim());
    }
  });
});
