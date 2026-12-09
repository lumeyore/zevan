import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { UpstreamSidebarList } from '@/components/upstream-sidebar-list';
import type { ProjectSummary, UpstreamSummary } from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { groupUpstreamsByScope, type UpstreamScopeGroupMeta } from '@/lib/upstream-groups';
import { makeUpstreamSummary } from '@/test-utils/fixtures';
import { installMiniDom } from '@/test-utils/mini-dom';

describe('UpstreamSidebarList icon-aligned project tag chips', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
  });

  function mountSidebar(opts: {
    items: UpstreamSummary[];
    projects: Array<Pick<ProjectSummary, 'id' | 'name' | 'color'>>;
    scopeTab: 'all' | 'project';
    selectedRowKey: string | null;
  }) {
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

    const projectMeta = new Map<string, UpstreamScopeGroupMeta>();
    for (const p of opts.projects) {
      projectMeta.set(p.id, { name: p.name, color: p.color });
    }
    const filtered =
      opts.scopeTab === 'project'
        ? opts.items.filter((u) => u.projectScope?.mode !== 'all')
        : opts.items;
    const grouped = groupUpstreamsByScope(
      filtered,
      opts.scopeTab,
      projectMeta,
      opts.projects.map((p) => p.id),
      'en',
    );

    const render = () =>
      act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <UpstreamSidebarList
              items={opts.items}
              filtered={filtered}
              groupedFiltered={grouped}
              activeSummary={filtered[0] ?? null}
              selectedRowKey={opts.selectedRowKey}
              projects={opts.projects}
              scopeTab={opts.scopeTab}
              selectedProjectChips={[]}
              managedFilter="all"
              managedUpstreamCount={0}
              globalUpstreamCount={opts.items.filter((u) => u.projectScope?.mode === 'all').length}
              projectUpstreamCount={opts.items.filter((u) => u.projectScope?.mode !== 'all').length}
              unboundUpstreamCount={
                opts.items.filter((u) => u.projectScope?.mode === 'unassigned').length
              }
              query=""
              offlineScopeSummary={{
                offlineCount: 0,
                recheckableRemoteCount: 0,
                recheckScopes: [],
              }}
              recheckingOffline={false}
              healthSummary={{
                running: 0,
                ready: opts.items.length,
                unprobed: 0,
                offline: 0,
                disabled: 0,
              }}
              onScopeTabChange={() => {}}
              onToggleProjectChip={() => {}}
              onClearProjectChips={() => {}}
              onManagedFilterChange={() => {}}
              onQueryChange={() => {}}
              onResetFilters={() => {}}
              onAddService={() => {}}
              onRecheckOffline={() => {}}
              onSelectItem={() => {}}
              onEditItem={() => {}}
              onTestItem={() => {}}
            />
          </LocaleProvider>,
        );
        await Promise.resolve();
      });

    return { host, render };
  }

  it('renders icon-aligned project tag chips with +N overflow for selected services and omits them for global/unbound', async () => {
    const projects = [
      { id: 'alpha', name: 'Alpha', color: '#2CAF42' },
      { id: 'beta', name: 'Beta Studio', color: '#3226B5' },
      { id: 'gamma', name: 'Gamma', color: '#16A8C5' },
    ];
    const items: UpstreamSummary[] = [
      makeUpstreamSummary({
        name: 'svc-global',
        title: 'Global Search',
        projectScope: { mode: 'all', projects: [] },
      }),
      makeUpstreamSummary({
        name: 'svc-query',
        title: 'Query Service',
        projectScope: { mode: 'selected', projects: ['alpha', 'beta', 'gamma', 'ghost-proj'] },
      }),
      makeUpstreamSummary({
        name: 'svc-unbound',
        title: 'Unbound Service',
        projectScope: { mode: 'unassigned', projects: [] },
      }),
    ];

    const { host, render } = mountSidebar({
      items,
      projects,
      scopeTab: 'all',
      selectedRowKey: 'selected/svc-query',
    });
    await render();

    // Global and Unbound rows must not render any project tag chip strip
    const globalRow = host.findFirst(
      (el) => el.getAttribute('data-row-key') === 'global/svc-global',
    );
    const unboundRow = host.findFirst(
      (el) => el.getAttribute('data-row-key') === 'unassigned/svc-unbound',
    );
    expect(globalRow?.findFirst((el) => el.hasAttribute('data-project-tag-chips'))).toBeNull();
    expect(unboundRow?.findFirst((el) => el.hasAttribute('data-project-tag-chips'))).toBeNull();

    // Selected-project row renders chips as a direct child of the button (flush-left with icon, not nested in text column)
    const queryRow = host.findFirst(
      (el) => el.getAttribute('data-row-key') === 'selected/svc-query',
    );
    expect(queryRow).not.toBeNull();
    const chipsRow = queryRow?.findFirst((el) => el.hasAttribute('data-project-tag-chips')) ?? null;
    expect(chipsRow).not.toBeNull();
    expect(chipsRow?.parentNode).toBe(queryRow);
    expect(chipsRow?.getAttribute('class') ?? '').not.toContain('pl-');

    // Narrow sidebar caps visible chips at 2 + +2 overflow with full localized tooltip and non-pill 5px radius
    const chips = chipsRow?.findAll((el) => el.hasAttribute('data-project-tag-chip')) ?? [];
    expect(chips.map((el) => el.getAttribute('data-project-tag-chip'))).toEqual(['alpha', 'beta']);
    expect(chips[0]?.textContent).toContain('Alpha');
    expect(chips[1]?.textContent).toContain('Beta Studio');
    for (const chip of chips) {
      const cls = chip.getAttribute('class') ?? '';
      expect(cls).toContain('rounded-[5px]');
      expect(cls).not.toContain('rounded-full');
      // Selected row chips lift to card surface for readable contrast
      expect(cls).toContain('bg-card');
    }

    const overflow =
      chipsRow?.findFirst((el) => el.getAttribute('data-project-tag-overflow') === '2') ?? null;
    expect(overflow).not.toBeNull();
    expect(overflow?.textContent).toBe('+2');
    expect(overflow?.getAttribute('title')).toBe('Alpha, Beta Studio, Gamma, ghost-proj');
  });

  it('falls back to raw project ID and neutral dot for unknown project IDs across project tab rows', async () => {
    const projects = [{ id: 'alpha', name: 'Alpha', color: '#2CAF42' }];
    const items: UpstreamSummary[] = [
      makeUpstreamSummary({
        name: 'svc-orphan',
        title: 'Orphan Ref Service',
        projectScope: { mode: 'selected', projects: ['missing-proj'] },
      }),
    ];

    const { host, render } = mountSidebar({
      items,
      projects,
      scopeTab: 'project',
      selectedRowKey: null,
    });
    await render();

    const chip = host.findFirst(
      (el) => el.getAttribute('data-project-tag-chip') === 'missing-proj',
    );
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain('missing-proj');
    const dot = chip?.findFirst((el) => el.getAttribute('aria-hidden') === 'true') ?? null;
    expect(dot?.getAttribute('class') ?? '').toContain('bg-ink-3/60');
  });
});
