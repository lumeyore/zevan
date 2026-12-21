import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GroupHeaderBar } from '@/components/group-header-bar';
import { installMiniDom } from '@/test-utils/mini-dom';

describe('GroupHeaderBar unified sticky & full-bar click-to-collapse', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.restoreAllMocks();
  });

  function mountBar(node: React.ReactNode) {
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
    act(() => root.render(node));
    return { host };
  }

  it('applies zero-shift frameless sticky top-0 z-30 canvas bar when expanded and toggles collapse without double-firing on nested controls', () => {
    const onToggleCollapse = vi.fn();
    const onToggleSelectGroup = vi.fn();
    const onRightAction = vi.fn();
    const onLeftAction = vi.fn();

    const { host } = mountBar(
      <GroupHeaderBar
        title="anthropic/skills"
        count={4}
        collapsed={false}
        bulkMode={true}
        checkedState={false}
        checkboxAriaLabel="Select group"
        onToggleSelectGroup={onToggleSelectGroup}
        onToggleCollapse={onToggleCollapse}
        headerAttrs={{ 'data-test-header': 'demo' }}
        toggleAttrs={{ 'data-test-toggle': 'demo' }}
        labelAttrs={{ 'data-test-label': 'demo' }}
        countAttrs={{ 'data-test-count': 'demo' }}
        checkboxAttrs={{ 'data-test-checkbox': 'demo' }}
        leftActions={
          <button type="button" data-test-left-action="true" onClick={onLeftAction}>
            Open
          </button>
        }
        rightContent={
          <div data-test-middle-blank="true" className="flex flex-1 justify-end">
            <button
              type="button"
              data-test-right-action="true"
              onClick={(e) => {
                e.stopPropagation();
                onRightAction();
              }}
            >
              Sleep Group
            </button>
          </div>
        }
      />,
    );

    const shield = host.findFirst((el) => el.hasAttribute('data-sticky-group-header'));
    const shieldTokens = (shield?.className ?? '').split(/\s+/).filter(Boolean);
    expect(shield?.getAttribute('data-sticky-group-header')).toBe('true');
    expect(shieldTokens).toContain('sticky');
    expect(shieldTokens).toContain('top-0');
    expect(shieldTokens).toContain('z-30');
    expect(shieldTokens).toContain('zv-canvas-surface');
    expect(shieldTokens).toContain('py-0');
    expect(shieldTokens).not.toContain('pt-2');
    expect(shieldTokens).toContain('-mx-5');
    expect(shieldTokens).toContain('px-5');
    expect(shieldTokens).toContain('before:pointer-events-none');
    expect(shieldTokens).toContain('before:absolute');
    expect(shieldTokens).toContain('before:inset-x-0');
    expect(shieldTokens).toContain('before:-top-px');
    expect(shieldTokens).toContain('before:h-px');
    expect(shield?.className).not.toContain('before:bottom-');
    expect(shield?.className).not.toMatch(/\/90|\/95|\/45|\/60|backdrop-blur|opacity-/);

    const bar = host.findFirst((el) => el.getAttribute('data-test-header') === 'demo');
    const barTokens = (bar?.className ?? '').split(/\s+/).filter(Boolean);
    expect(bar?.getAttribute('data-group-header-bar')).toBe('true');
    expect(barTokens).toContain('relative');
    expect(barTokens).toContain('z-10');
    expect(barTokens).toContain('zv-group-header-surface');
    expect(barTokens).toContain('h-[30px]');
    expect(barTokens).toContain('rounded-[7px]');
    expect(barTokens).toContain('border-0');
    expect(barTokens).toContain('bg-[var(--row-surface)]');
    expect(barTokens).toContain('cursor-pointer');
    expect(barTokens).not.toContain('bg-transparent');
    expect(barTokens).not.toContain('bg-white');

    // 13px semibold group title and bare 11.5px muted count (zero pill box)
    const labelEl = host.findFirst((el) => el.getAttribute('data-test-label') === 'demo');
    expect(labelEl?.className).toContain('text-[13px]');
    expect(labelEl?.className).toContain('font-semibold');
    expect(labelEl?.className).toContain('tracking-[-0.01em]');
    expect(labelEl?.className).toContain('text-[#475569]');
    expect(labelEl?.className).toContain('dark:text-slate-300');
    const countEl = host.findFirst((el) => el.getAttribute('data-test-count') === 'demo');
    expect(countEl?.className).toContain('text-[11.5px]');
    expect(countEl?.className).toContain('tabular-nums');
    expect(countEl?.className).not.toContain('bg-card-subtle');
    expect(countEl?.className).not.toContain('rounded-[5px]');

    // Clicking the outer bar (empty middle area) toggles collapse
    act(() => {
      bar?.click();
    });
    expect(onToggleCollapse).toHaveBeenCalledTimes(1);

    // Clicking the left title toggle button toggles collapse exactly once (no double bubble)
    const toggleBtn = host.findFirst((el) => el.getAttribute('data-test-toggle') === 'demo');
    const chevron = toggleBtn?.findFirst((el) => el.tagName.toLowerCase() === 'svg');
    expect(chevron?.className).toContain('transition-transform');
    expect(chevron?.className).toContain('duration-150');
    expect(chevron?.className).toContain('ease-[var(--ease-out)]');
    expect(chevron?.className).toContain('motion-reduce:transition-none');
    act(() => {
      toggleBtn?.click();
    });
    expect(onToggleCollapse).toHaveBeenCalledTimes(2);

    // Clicking left/right interactive buttons must NOT trigger collapse
    act(() => {
      host.findFirst((el) => el.getAttribute('data-test-left-action') === 'true')?.click();
      host.findFirst((el) => el.getAttribute('data-test-right-action') === 'true')?.click();
    });
    expect(onLeftAction).toHaveBeenCalledTimes(1);
    expect(onRightAction).toHaveBeenCalledTimes(1);
    expect(onToggleCollapse).toHaveBeenCalledTimes(2);
  });

  it('keeps identical py-0 and h-[30px] with mb-0.5 when collapsed and keeps instant 0ms strip surfaces in CSS', () => {
    const { host } = mountBar(
      <GroupHeaderBar
        title="Global"
        count={2}
        collapsed={true}
        titleVariant="sans"
        onToggleCollapse={vi.fn()}
        headerAttrs={{ 'data-test-header': 'collapsed' }}
      />,
    );

    const shield = host.findFirst((el) => el.hasAttribute('data-sticky-group-header'));
    const shieldTokens = (shield?.className ?? '').split(/\s+/).filter(Boolean);
    expect(shield?.getAttribute('data-sticky-group-header')).toBe('false');
    expect(shieldTokens).toContain('static');
    expect(shieldTokens).toContain('py-0');
    expect(shieldTokens).toContain('mb-0.5');
    expect(shieldTokens).not.toContain('sticky');
    expect(shieldTokens).not.toContain('z-30');
    const bar = host.findFirst((el) => el.getAttribute('data-test-header') === 'collapsed');
    expect(bar?.className).toContain('h-[30px]');

    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
    const stripMatch = css.match(/\.zv-strip-surface\s*\{([^}]+)\}/);
    expect(stripMatch).not.toBeNull();
    expect(stripMatch?.[1]).toContain('background-color: var(--row-surface');
    expect(stripMatch?.[1]).toContain('transition-property: none');
    expect(stripMatch?.[1]).not.toContain('linear-gradient');
    expect(stripMatch?.[1]).not.toContain('transparent');

    const groupMatch = css.match(/\.zv-group-header-surface,[\s\S]*?\{([^}]+)\}/);
    expect(groupMatch?.[1]).toContain('--row-surface: var(--zv-canvas)');
    expect(groupMatch?.[1]).toContain('background-color: var(--row-surface)');

    const footerMatch = css.match(/\.zv-card-footer\s*\{([^}]+)\}/);
    expect(footerMatch).not.toBeNull();
    expect(footerMatch?.[1]).toContain('--row-surface: var(--zv-card-strip-bg)');
    expect(footerMatch?.[1]).toContain('background-color: transparent');
  });

  it('supports custom full-bleed gutters for sticky group headers', () => {
    const { host } = mountBar(
      <GroupHeaderBar
        title="Project Group"
        count={3}
        collapsed={false}
        stickyBleedClass="-mx-6 px-6"
        onToggleCollapse={vi.fn()}
      />,
    );
    const shield = host.findFirst((el) => el.hasAttribute('data-sticky-group-header'));
    expect(shield?.className).toContain('-mx-6');
    expect(shield?.className).toContain('px-6');
    expect(shield?.className).not.toContain('-mx-5');
  });

  it('renders inline note button and invokes onEditNote without toggling collapse', () => {
    const onToggleCollapse = vi.fn();
    const onEditNote = vi.fn();

    const { host } = mountBar(
      <GroupHeaderBar
        title="anthropic/skills"
        count={4}
        collapsed={false}
        note="Core repo note"
        editNoteLabel="Edit note"
        onEditNote={onEditNote}
        onToggleCollapse={onToggleCollapse}
      />,
    );

    const noteBtn = host.findFirst((el) => el.getAttribute('data-group-header-note') === 'true');
    expect(noteBtn?.tagName).toBe('BUTTON');
    expect(noteBtn?.textContent).toContain('· Core repo note');
    expect(noteBtn?.getAttribute('title')).toBe('Core repo note');
    expect(noteBtn?.className).toContain('max-w-[260px]');
    expect(noteBtn?.className).toContain('truncate');

    act(() => {
      noteBtn?.click();
    });
    expect(onEditNote).toHaveBeenCalledTimes(1);
    expect(onToggleCollapse).not.toHaveBeenCalled();

    // Non-interactive span when onEditNote is omitted
    teardown?.();
    teardown = null;
    const { host: readOnlyHost } = mountBar(
      <GroupHeaderBar
        title="anthropic/skills"
        count={4}
        collapsed={false}
        note="Read-only note"
        onToggleCollapse={onToggleCollapse}
      />,
    );
    const noteSpan = readOnlyHost.findFirst(
      (el) => el.getAttribute('data-group-header-note') === 'true',
    );
    expect(noteSpan?.tagName).toBe('SPAN');
    expect(noteSpan?.textContent).toContain('· Read-only note');
  });

  it('renders hover-revealed edit button when note is empty and invokes onEditNote without toggling collapse', () => {
    const onToggleCollapse = vi.fn();
    const onEditNote = vi.fn();

    const { host } = mountBar(
      <GroupHeaderBar
        title="anthropic/skills"
        count={4}
        collapsed={false}
        note=""
        editNoteLabel="Add note"
        onEditNote={onEditNote}
        onToggleCollapse={onToggleCollapse}
      />,
    );

    const bar = host.findFirst((el) => el.getAttribute('data-group-header-bar') === 'true');
    expect(bar?.className).toContain('group/header');

    const editBtn = host.findFirst(
      (el) => el.getAttribute('data-group-header-edit-note') === 'true',
    );
    expect(editBtn?.tagName).toBe('BUTTON');
    expect(editBtn?.getAttribute('aria-label')).toBe('Add note');
    expect(editBtn?.textContent).toContain('Add note');
    expect(editBtn?.className).toContain('opacity-0');
    expect(editBtn?.className).toContain('group-hover/header:opacity-100');
    expect(editBtn?.className).toContain('focus-visible:opacity-100');

    act(() => {
      editBtn?.click();
    });
    expect(onEditNote).toHaveBeenCalledTimes(1);
    expect(onToggleCollapse).not.toHaveBeenCalled();
  });
});
