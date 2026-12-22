import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CollapsibleSectionBody,
  SchemeCTabIndicator,
  SegmentedIconSwitch,
  SlidingSegmentThumb,
} from '@/components/motion/tab-motion';
import { getFilterChipClass } from '@/components/ui/filter-chips';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

let mockReducedMotion = false;

vi.mock('motion/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('motion/react')>();
  return {
    ...actual,
    useReducedMotion: () => mockReducedMotion,
  };
});

function callReactProp(el: MiniElement | null, propName: string): void {
  expect(el).not.toBeNull();
  const key = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  expect(key).toBeDefined();
  const props = (el as unknown as Record<string, Record<string, (() => void) | undefined>>)[
    key as string
  ];
  props[propName]?.();
}

function SwitchHarness() {
  const [mode, setMode] = useState<'card' | 'list'>('card');
  return (
    <SegmentedIconSwitch
      value={mode}
      onChange={setMode}
      ariaLabel="View mode"
      groupAttrs={{ 'data-test-toggle': 'true' }}
      options={[
        {
          value: 'card',
          label: 'Card view',
          icon: <span data-icon="card" />,
          buttonAttrs: { 'data-mode': 'card' },
        },
        {
          value: 'list',
          label: 'List view',
          icon: <span data-icon="list" />,
          buttonAttrs: { 'data-mode': 'list' },
        },
      ]}
    />
  );
}

function CollapseToggleHarness() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" data-toggle="true" onClick={() => setOpen((v) => !v)}>
        Toggle
      </button>
      <CollapsibleSectionBody open={open}>
        <div data-body-content="true">Dynamic content</div>
      </CollapsibleSectionBody>
    </div>
  );
}

describe('shared tab-motion primitives and CSS motion presets', () => {
  let activeCleanup: (() => void) | null = null;

  function resetMount() {
    activeCleanup?.();
    activeCleanup = null;
  }

  afterEach(() => {
    resetMount();
    mockReducedMotion = false;
    vi.restoreAllMocks();
  });

  function mountUi(reduced = false) {
    resetMount();
    mockReducedMotion = reduced;
    const dom = installMiniDom({
      rafMode: 'noop',
      matchMediaDefault: reduced,
      canvasContext: false,
    });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    let mounted = true;
    activeCleanup = () => {
      if (mounted) {
        mounted = false;
        act(() => root.unmount());
      }
      dom.cleanup();
    };
    const render = async (node: React.ReactNode) => {
      await act(async () => {
        root.render(node);
        await Promise.resolve();
      });
    };
    return { host, render };
  }

  it('renders SchemeCTabIndicator and SlidingSegmentThumb with semantic classes and default attributes', async () => {
    const { host, render } = mountUi(false);
    await render(
      <div>
        <div data-host="tab">
          <SchemeCTabIndicator layoutId="zv-tab-test" />
        </div>
        <div data-host="custom-tab">
          <SchemeCTabIndicator layoutId="zv-tab-custom" data-tab-indicator="custom" />
        </div>
        <div data-host="thumb">
          <SlidingSegmentThumb layoutId="zv-seg-test" />
        </div>
      </div>,
    );

    const indicator = host.findFirst((el) => el.getAttribute('data-tab-indicator') === 'active');
    expect(indicator).not.toBeNull();
    expect(indicator?.getAttribute('aria-hidden')).toBe('true');
    expect(indicator?.className).toContain('h-[2px]');
    expect(indicator?.className).toContain('rounded-t-[2px]');
    expect(indicator?.className).toContain('bg-[var(--zv-accent-steel)]');

    const custom = host.findFirst((el) => el.getAttribute('data-tab-indicator') === 'custom');
    expect(custom).not.toBeNull();

    const thumb = host.findFirst((el) => el.getAttribute('data-segment-thumb') === 'true');
    expect(thumb).not.toBeNull();
    expect(thumb?.getAttribute('aria-hidden')).toBe('true');
    expect(thumb?.className).toContain('rounded-[6px]');
    expect(thumb?.className).toContain('shadow-none');
  });

  it('translates SegmentedIconSwitch thumb with GPU translate3d and honors reduced motion', async () => {
    const { host, render } = mountUi(false);
    await render(<SwitchHarness />);

    const group = host.findFirst((el) => el.getAttribute('data-test-toggle') === 'true');
    expect(group?.getAttribute('role')).toBe('group');
    expect(group?.getAttribute('aria-label')).toBe('View mode');

    const thumb = host.findFirst((el) => el.getAttribute('data-segment-thumb') === 'true');
    expect(thumb?.style.transform).toBe('translate3d(0%, 0, 0)');
    expect(String(thumb?.style.transition)).toContain('150ms');

    const listBtn = host.findFirst((el) => el.getAttribute('data-mode') === 'list');
    await act(async () => {
      listBtn?.click();
      await Promise.resolve();
    });

    expect(listBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(thumb?.style.transform).toBe('translate3d(100%, 0, 0)');

    // Under prefers-reduced-motion: reduce, thumb transition collapses to none
    const reduced = mountUi(true);
    await reduced.render(<SwitchHarness />);
    const reducedThumb = reduced.host.findFirst(
      (el) => el.getAttribute('data-segment-thumb') === 'true',
    );
    expect(reducedThumb?.style.transition).toBe('none');
  });

  it('keeps CollapsibleSectionBody overflow visible when initially open and toggles overflow cleanly around animations', async () => {
    const { host, render } = mountUi(false);

    // 1. Starts open on mount -> overflow is immediately visible so card shadows are never clipped
    await render(
      <CollapsibleSectionBody open={true} innerClassName="grid gap-2">
        <div data-body-content="true">Section content</div>
      </CollapsibleSectionBody>,
    );

    const initialBody = host.findFirst((el) => el.getAttribute('data-collapsible-body') === 'true');
    expect(initialBody).not.toBeNull();
    expect(initialBody?.style.overflow).toBe('visible');
    expect(host.textContent).toContain('Section content');

    // 2. Starts collapsed then opens -> overflow stays hidden while animating, then becomes visible
    const toggleMount = mountUi(false);
    await toggleMount.render(<CollapseToggleHarness />);
    expect(
      toggleMount.host.findFirst((el) => el.getAttribute('data-collapsible-body') === 'true'),
    ).toBeNull();

    await act(async () => {
      toggleMount.host.findFirst((el) => el.getAttribute('data-toggle') === 'true')?.click();
      await Promise.resolve();
    });

    const animatedBody = toggleMount.host.findFirst(
      (el) => el.getAttribute('data-collapsible-body') === 'true',
    );
    expect(animatedBody).not.toBeNull();
    expect(animatedBody?.style.overflow).toBe('hidden');

    await act(async () => {
      callReactProp(animatedBody, 'onAnimationStart');
      await Promise.resolve();
    });
    expect(animatedBody?.style.overflow).toBe('hidden');

    // Under reduced motion, newly expanded body is immediately visible with zero clipping
    const reducedMount = mountUi(true);
    await reducedMount.render(<CollapseToggleHarness />);
    await act(async () => {
      reducedMount.host.findFirst((el) => el.getAttribute('data-toggle') === 'true')?.click();
      await Promise.resolve();
    });
    const reducedBody = reducedMount.host.findFirst(
      (el) => el.getAttribute('data-collapsible-body') === 'true',
    );
    expect(reducedBody?.style.overflow).toBe('visible');
  });

  it('keeps CSS entrance presets sticky-safe with transform:none terminal state, reduced-motion reset, and 0ms strip lockstep', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');

    for (const name of ['zv-page-enter', 'zv-tab-enter', 'zv-detail-enter']) {
      const kf = css.match(new RegExp(`@keyframes\\s+${name}\\s*\\{([\\s\\S]*?)\\n\\}`));
      expect(kf, `${name} keyframes must exist`).not.toBeNull();
      expect(kf?.[1]).toContain('transform: none');
      expect(kf?.[1]).not.toContain('translate3d(0, 0, 0)');
      expect(css).toMatch(
        new RegExp(`@media\\s*\\(prefers-reduced-motion:\\s*reduce\\)[\\s\\S]*?\\.${name}`),
      );
    }

    expect(css).toMatch(/\.zv-page-enter\s*\{[^}]*160ms var\(--ease-out\)/);
    expect(css).toMatch(/\.zv-tab-enter\s*\{[^}]*150ms var\(--ease-out\)/);
    expect(css).toMatch(/\.zv-detail-enter\s*\{[^}]*180ms var\(--ease-out\)/);
    // Must not keep forwards fill mode that could lock a containing block over sticky descendants
    expect(css).not.toMatch(/\.zv-(?:page|tab|detail)-enter\s*\{[^}]*\b(?:forwards|both)\b/);

    // Filter chip micro-feedback classes & CSS rules
    const chipCls = getFilterChipClass(false);
    expect(chipCls).toContain('zv-filter-chip');
    expect(chipCls).toContain('zv-control-flat');
    const chipCss = css.match(/\.zv-filter-chip\s*\{([^}]+)\}/)?.[1] ?? '';
    expect(chipCss).toContain('120ms var(--ease-out)');
    expect(css).toMatch(/\.zv-filter-chip:active\s*\{[^}]*scale\(0\.97\)/);
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.zv-filter-chip[\s\S]*?transition:\s*none/,
    );
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.zv-filter-chip:active\s*\{[^}]*transform:\s*none/,
    );
  });
});
