import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import {
  SharedDirBadge,
  SkillDiffViewer,
  type SkillTagItem,
  SkillTagPickerModal,
} from '@/components/skills';
import { LocaleProvider } from '@/lib/i18n';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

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

function setReactInputValue(el: MiniElement | null, value: string) {
  expect(el).not.toBeNull();
  const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  const props = (
    el as unknown as Record<string, { onChange?: (ev: { target: { value: string } }) => void }>
  )[propsKey as string];
  props.onChange?.({ target: { value } });
}

describe('Skill UI primitives: SharedDirBadge, SkillDiffViewer, SkillTagPickerModal', () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.restoreAllMocks();
  });

  it('SharedDirBadge renders 5px radius states and blocks click bubbling when configured', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const onParentClick = vi.fn();
    const onToggle = vi.fn();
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

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <TooltipProvider>
            <div onClick={onParentClick}>
              <SharedDirBadge
                active
                status="stale"
                sharedPath="~/.agents/skills"
                onToggle={onToggle}
              />
            </div>
          </TooltipProvider>
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const badgeBtn = host.findFirst((el) => el.getAttribute('data-shared-status') === 'stale');
    expect(badgeBtn).not.toBeNull();
    expect(badgeBtn?.className).toContain('rounded-[5px]');

    await act(async () => {
      badgeBtn?.click();
    });
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onParentClick).not.toHaveBeenCalled();
  });

  it('SkillDiffViewer computes line diffs and expands collapsed unchanged context blocks', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const oldLines = Array.from({ length: 12 }, (_, idx) => `line ${idx + 1}`).join('\n');
    const newLines = Array.from({ length: 12 }, (_, idx) =>
      idx === 1 ? 'line 2 updated' : `line ${idx + 1}`,
    ).join('\n');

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

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <SkillDiffViewer
            filePath="SKILL.md"
            oldLabel="v1"
            newLabel="v2"
            oldText={oldLines}
            newText={newLines}
            contextLines={2}
          />
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    expect(host.findFirst((el) => el.getAttribute('data-diff-added-count') === '1')).not.toBeNull();
    expect(
      host.findFirst((el) => el.getAttribute('data-diff-removed-count') === '1'),
    ).not.toBeNull();

    const foldBtn = host.findFirst((el) => el.hasAttribute('data-diff-fold-toggle'));
    expect(foldBtn).not.toBeNull();
    const initialCtxCount = host.findAll(
      (el) => el.getAttribute('data-diff-line') === 'ctx',
    ).length;

    await act(async () => {
      foldBtn?.click();
      await Promise.resolve();
    });
    const expandedCtxCount = host.findAll(
      (el) => el.getAttribute('data-diff-line') === 'ctx',
    ).length;
    expect(expandedCtxCount).toBeGreaterThan(initialCtxCount);
  });

  it('SkillTagPickerModal filters tags, creates new tag when missing, and shows local-DB note', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const initialTags: SkillTagItem[] = [
      { id: 't1', name: 'workflow', skillCount: 3 },
      { id: 't2', name: 'rust', skillCount: 1 },
    ];
    const onSelectionChange = vi.fn();
    const onCreateTag = vi.fn(async (name: string) => ({ id: 't3', name, skillCount: 1 }));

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

    await act(async () => {
      root.render(
        <LocaleProvider locale="en">
          <SkillTagPickerModal
            open
            onOpenChange={() => {}}
            skillName="release-helper"
            tags={initialTags}
            selectedTagIds={['t1']}
            onSelectionChange={onSelectionChange}
            onCreateTag={onCreateTag}
          />
        </LocaleProvider>,
      );
      await Promise.resolve();
    });

    const modal = dom.doc.body.findFirst(
      (el) => el.getAttribute('data-skill-tag-picker-modal') === 'true',
    );
    expect(modal).not.toBeNull();
    expect(modal?.textContent).toContain('without modifying SKILL.md');

    const searchInput = modal?.findFirst(
      (el) => el.getAttribute('data-tag-picker-search') === 'true',
    );
    await act(async () => {
      setReactInputValue(searchInput ?? null, 'automation');
      await Promise.resolve();
    });

    const createBtn = modal?.findFirst(
      (el) => el.getAttribute('data-tag-picker-create') === 'true',
    );
    expect(createBtn).not.toBeNull();

    await act(async () => {
      createBtn?.click();
      await Promise.resolve();
    });

    expect(onCreateTag).toHaveBeenCalledWith('automation');
    expect(onSelectionChange).toHaveBeenCalledWith(['t1', 't3']);
  });
});
