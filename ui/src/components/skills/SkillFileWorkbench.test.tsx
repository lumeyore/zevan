import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSkillFileTree, type SkillFileEntry, SkillFileWorkbench } from '@/components/skills';
import { LocaleProvider } from '@/lib/i18n';
import { enBundle } from '@/locales/en';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  const divWrap = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog' }, children) : null,
    DialogContent: divWrap,
    DialogHeader: divWrap,
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: divWrap,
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

const SAMPLE_FILES: SkillFileEntry[] = [
  { path: 'scripts/run.sh', name: 'run.sh', content: '#!/usr/bin/env bash\necho "ok"\n' },
  {
    path: 'SKILL.md',
    name: 'SKILL.md',
    content:
      '---\nname: release-helper\ndescription: Guide release checks cleanly\n---\n\n# Release Helper\n\nRun `pnpm test` before tagging.',
  },
  {
    path: 'references/guide.md',
    name: 'guide.md',
    content: '## Reference\n\nCheck changelog notes.\n',
  },
];

const renderWorkbench = async (
  root: ReturnType<typeof createRoot>,
  props: Omit<React.ComponentProps<typeof SkillFileWorkbench>, 'onSelectFile'> & {
    onSelectFile?: (path: string) => void;
  },
) => {
  await act(async () => {
    root.render(
      <LocaleProvider locale="en">
        <SkillFileWorkbench onSelectFile={() => {}} {...props} />
      </LocaleProvider>,
    );
    await Promise.resolve();
  });
};

describe('buildSkillFileTree', () => {
  it('pins SKILL.md first at root and groups nested directories before files', () => {
    const tree = buildSkillFileTree(SAMPLE_FILES);
    expect(tree.map((node) => `${node.isDir ? 'dir' : 'file'}:${node.path}`)).toEqual([
      'file:SKILL.md',
      'dir:references',
      'dir:scripts',
    ]);
    expect(tree[1]?.children.map((c) => c.path)).toEqual(['references/guide.md']);
    expect(tree[2]?.children.map((c) => c.path)).toEqual(['scripts/run.sh']);
  });
});

describe('SkillFileWorkbench', () => {
  let teardown: (() => void) | null = null;

  const setupDom = (storageInit?: Record<string, string>) => {
    const dom = installMiniDom({
      rafMode: 'noop',
      matchMediaDefault: false,
      canvasContext: false,
      storageInit,
    });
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
  };

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.restoreAllMocks();
  });

  it('keeps edits typed while a save is in flight dirty against the saved snapshot', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    const host = dom.doc.body;
    const root = createRoot(host as unknown as Element);
    teardown = () => {
      act(() => root.unmount());
      dom.cleanup();
    };
    let completeSave: (() => void) | undefined;
    const writing = new Promise<void>((resolve) => {
      completeSave = resolve;
    });
    const onDirtyChange = vi.fn();
    const onSaveFile = vi.fn(async (_path: string, content: string) => {
      if (content === 'A') await writing;
      render(content);
    });
    const render = (content: string) =>
      root.render(
        <LocaleProvider locale="en">
          <SkillFileWorkbench
            files={SAMPLE_FILES}
            activeFilePath="scripts/run.sh"
            activeFileContent={content}
            onSelectFile={vi.fn()}
            onSaveFile={onSaveFile}
            onDirtyChange={onDirtyChange}
          />
        </LocaleProvider>,
      );
    const find = (attr: string) => host.findFirst((el) => el.getAttribute(attr) === 'true');
    await act(async () => render('original'));
    await act(async () => setReactInputValue(find('data-workbench-editor'), 'A'));
    await act(async () => find('data-workbench-save')?.click());
    expect(onSaveFile).toHaveBeenLastCalledWith('scripts/run.sh', 'A');
    await act(async () => setReactInputValue(find('data-workbench-editor'), 'B'));
    await act(async () => completeSave?.());
    expect(find('data-workbench-editor')?.value).toBe('B');
    expect(find('data-workbench-unsaved')).not.toBeNull();
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await act(async () => find('data-workbench-save')?.click());
    expect(onSaveFile).toHaveBeenLastCalledWith('scripts/run.sh', 'B');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('hides write controls in readOnly mode while rendering Markdown preview safely', async () => {
    const { host, root } = setupDom();

    await renderWorkbench(root, {
      files: SAMPLE_FILES,
      activeFilePath: 'SKILL.md',
      readOnly: true,
      onSaveFile: async () => {},
      onCreateFile: async () => {},
    });

    expect(
      host.findFirst((el) => el.getAttribute('data-workbench-new-file') === 'true'),
    ).toBeNull();
    expect(host.findFirst((el) => el.getAttribute('data-workbench-save') === 'true')).toBeNull();
    expect(host.findFirst((el) => el.getAttribute('data-workbench-revert') === 'true')).toBeNull();
    expect(host.findFirst((el) => el.getAttribute('data-workbench-mode') === 'edit')).toBeNull();

    const preview = host.findFirst(
      (el) => el.getAttribute('data-skill-markdown-preview') === 'true',
    );
    expect(preview).not.toBeNull();
    expect(preview?.textContent).toContain('release-helper');
    expect(preview?.textContent).toContain('Release Helper');
    await act(async () => {
      host
        .findFirst((el) => el.getAttribute('data-frontmatter-collapse-toggle') === 'true')
        ?.click();
    });
    expect(preview?.textContent).not.toContain('release-helper');
    await act(async () => {
      host
        .findFirst((el) => el.getAttribute('data-frontmatter-collapse-toggle') === 'true')
        ?.click();
    });
    expect(preview?.textContent).toContain('release-helper');

    // Non-SKILL.md markdown keeps frontmatter expanded instead of collapsing
    await renderWorkbench(root, {
      files: SAMPLE_FILES,
      activeFilePath: 'references/guide.md',
      activeFileContent: '---\nauthor: team-a\n---\n\n# Guide',
      readOnly: true,
    });
    expect(
      host.findFirst((el) => el.getAttribute('data-frontmatter-collapse-toggle') === 'true'),
    ).toBeNull();
    expect(
      host.findFirst((el) => el.getAttribute('data-skill-markdown-preview') === 'true')
        ?.textContent,
    ).toContain('team-a');
  });

  it('tracks dirty edits, prompts ConfirmDialog before switching files, and saves updated text', async () => {
    const { dom, host, root } = setupDom();
    const onSelectFile = vi.fn();
    const onSaveFile = vi.fn(async () => {});
    const onCreateFile = vi.fn(async () => {});

    await renderWorkbench(root, {
      files: SAMPLE_FILES,
      activeFilePath: 'SKILL.md',
      onSelectFile,
      onSaveFile,
      onCreateFile,
    });

    // Clean Preview hides Revert/Save until switching to Edit (or becoming dirty)
    expect(host.findFirst((el) => el.getAttribute('data-workbench-save') === 'true')).toBeNull();
    expect(host.findFirst((el) => el.getAttribute('data-workbench-revert') === 'true')).toBeNull();
    const editTab = host.findFirst((el) => el.getAttribute('data-workbench-mode') === 'edit');
    expect(editTab).not.toBeNull();
    await act(async () => {
      editTab?.click();
      await Promise.resolve();
    });

    const editor = host.findFirst((el) => el.getAttribute('data-workbench-editor') === 'true');
    expect(editor).not.toBeNull();

    // Mutate editor text to mark file dirty
    await act(async () => {
      setReactInputValue(editor, '# Updated Title\n');
      await Promise.resolve();
    });

    // Switch back to Preview while dirty: Save & Revert stay visible
    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-workbench-mode') === 'preview')?.click();
    });
    expect(
      host.findFirst((el) => el.getAttribute('data-workbench-save') === 'true'),
    ).not.toBeNull();
    expect(
      host.findFirst((el) => el.getAttribute('data-workbench-revert') === 'true'),
    ).not.toBeNull();
    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-workbench-mode') === 'edit')?.click();
    });

    const unsavedBadge = host.findFirst(
      (el) => el.getAttribute('data-workbench-unsaved') === 'true',
    );
    expect(unsavedBadge).not.toBeNull();

    // Selecting another file while dirty opens ConfirmDialog instead of switching immediately
    const otherFileBtn = host.findFirst(
      (el) => el.getAttribute('data-file-tree-file') === 'references/guide.md',
    );
    await act(async () => {
      otherFileBtn?.click();
      await Promise.resolve();
    });
    expect(onSelectFile).not.toHaveBeenCalled();

    const confirmBtn = dom.doc.body.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('Discard edits'),
    );
    expect(confirmBtn).not.toBeNull();

    // Keep editing, then verify Save passes the updated content
    const cancelBtn = dom.doc.body.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('Keep editing'),
    );
    await act(async () => {
      cancelBtn?.click();
      await Promise.resolve();
    });

    const saveBtn = host.findFirst((el) => el.getAttribute('data-workbench-save') === 'true');
    await act(async () => {
      saveBtn?.click();
      await Promise.resolve();
    });
    expect(onSaveFile).toHaveBeenCalledWith('SKILL.md', '# Updated Title\n');

    // Updating initialContent after Save preserves 'edit' mode for Markdown files.
    await renderWorkbench(root, {
      files: SAMPLE_FILES.map((file) =>
        file.path === 'SKILL.md' ? { ...file, content: '# Updated Title\n' } : file,
      ),
      activeFilePath: 'SKILL.md',
      onSelectFile,
      onSaveFile,
      onCreateFile,
    });
    const editTabAfterSave = host.findFirst(
      (el) => el.getAttribute('data-workbench-mode') === 'edit',
    );
    expect(editTabAfterSave?.getAttribute('aria-selected')).toBe('true');
    expect(
      host.findFirst((el) => el.getAttribute('data-workbench-editor') === 'true'),
    ).not.toBeNull();

    // Escape in the new-file input stops propagation so parent Esc handlers do not fire.
    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-workbench-new-file') === 'true')?.click();
      await Promise.resolve();
    });
    const newFileInput = host.findFirst(
      (el) => el.getAttribute('data-workbench-new-file-input') === 'true',
    );
    expect(newFileInput).not.toBeNull();
    const stopPropagation = vi.fn();
    const preventDefault = vi.fn();
    const inputPropsKey = Object.keys(newFileInput ?? {}).find((k) =>
      k.startsWith('__reactProps$'),
    );
    const inputReactProps = (
      newFileInput as unknown as Record<string, { onKeyDown?: (ev: unknown) => void }>
    )[inputPropsKey as string];
    await act(async () => {
      inputReactProps.onKeyDown?.({
        key: 'Escape',
        nativeEvent: { isComposing: false },
        preventDefault,
        stopPropagation,
      });
      await Promise.resolve();
    });
    expect(preventDefault).toHaveBeenCalled();
    expect(stopPropagation).toHaveBeenCalled();
    expect(
      host.findFirst((el) => el.getAttribute('data-workbench-new-file-input') === 'true'),
    ).toBeNull();
  });

  it('shows a restrained read-only guard and disables edit/save controls for > 1 MiB files', async () => {
    const { host, root } = setupDom();
    const onOpenDirectory = vi.fn();
    const onDirtyChange = vi.fn();

    await renderWorkbench(root, {
      files: [{ path: 'SKILL.md', name: 'SKILL.md', sizeBytes: 2 * 1024 * 1024, isTooLarge: true }],
      activeFilePath: 'SKILL.md',
      activeFileContent: '',
      activeFileIsTooLarge: true,
      onSaveFile: async () => {},
      onOpenDirectory,
      onDirtyChange,
    });

    const guard = host.findFirst((el) => el.getAttribute('data-workbench-too-large') === 'true');
    expect(guard).not.toBeNull();
    expect(guard?.textContent).toContain('1 MB');
    expect(host.findFirst((el) => el.getAttribute('data-workbench-editor') === 'true')).toBeNull();
    expect(host.findFirst((el) => el.getAttribute('data-workbench-mode') === 'edit')).toBeNull();
    expect(host.findFirst((el) => el.getAttribute('data-workbench-save') === 'true')).toBeNull();
    expect(host.findFirst((el) => el.getAttribute('data-workbench-revert') === 'true')).toBeNull();
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);

    const openBtn = host.findFirst(
      (el) => el.getAttribute('data-workbench-too-large-open-dir') === 'true',
    );
    await act(async () => {
      openBtn?.click();
    });
    expect(onOpenDirectory).toHaveBeenCalledTimes(1);
  });

  it('retains new-file input when onCreateFile returns false or rejects, and clears on success', async () => {
    const { host, root } = setupDom();
    const onCreateFile = vi
      .fn<(path: string) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('permission denied'))
      .mockResolvedValueOnce(true);

    await renderWorkbench(root, { files: SAMPLE_FILES, activeFilePath: 'SKILL.md', onCreateFile });

    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-workbench-new-file') === 'true')?.click();
      await Promise.resolve();
    });
    const input = host.findFirst(
      (el) => el.getAttribute('data-workbench-new-file-input') === 'true',
    );
    await act(async () => {
      setReactInputValue(input, 'references/new.md');
      await Promise.resolve();
    });

    const createBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create',
    );
    await act(async () => {
      createBtn?.click();
      await Promise.resolve();
    });
    expect(onCreateFile).toHaveBeenCalledWith('references/new.md');
    const inputAfterFalse = host.findFirst(
      (el) => el.getAttribute('data-workbench-new-file-input') === 'true',
    );
    expect(inputAfterFalse).not.toBeNull();
    expect(inputAfterFalse?.value).toBe('references/new.md');

    await act(async () => {
      createBtn?.click();
      await Promise.resolve();
    });
    const inputAfterReject = host.findFirst(
      (el) => el.getAttribute('data-workbench-new-file-input') === 'true',
    );
    expect(inputAfterReject).not.toBeNull();
    expect(inputAfterReject?.value).toBe('references/new.md');
    expect(host.textContent).toContain('permission denied');

    await act(async () => {
      createBtn?.click();
      await Promise.resolve();
    });
    expect(
      host.findFirst((el) => el.getAttribute('data-workbench-new-file-input') === 'true'),
    ).toBeNull();
  });

  it('locks editing when activeFileLoadError is set, strips BOM/rejects unsafe Markdown links, and guards dirty file creation', async () => {
    const { host, root } = setupDom();
    const onRetry = vi.fn();
    const onDirtyChange = vi.fn();
    const onCreateFile = vi.fn().mockResolvedValue(true);

    // 1. Read failure locks save/revert and renders Retry
    await renderWorkbench(root, {
      files: SAMPLE_FILES,
      activeFilePath: 'SKILL.md',
      activeFileContent: '',
      activeFileLoadError: 'disk timeout',
      onSaveFile: vi.fn(),
      onRetryLoadFile: onRetry,
      onDirtyChange,
    });

    expect(
      host.findFirst((el) => el.getAttribute('data-workbench-load-error') === 'true'),
    ).not.toBeNull();
    expect(host.findFirst((el) => el.getAttribute('data-workbench-save') === 'true')).toBeNull();
    expect(host.findFirst((el) => el.getAttribute('data-workbench-editor') === 'true')).toBeNull();
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);

    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-workbench-retry') === 'true')?.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    // 2. BOM frontmatter + block scalar + duplicate nested YAML keys + safe vs unsafe links
    const mdBom = [
      '\uFEFF---',
      'name: bom-skill',
      'description: |',
      '  Multi-line',
      '  summary',
      'metadata:',
      '  name: nested-dup',
      '---',
      '',
      '[Docs](https://example.com) and [Evil](//evil.example/x) and [Rel](./guide.md)',
    ].join('\n');

    await renderWorkbench(root, {
      files: SAMPLE_FILES,
      activeFilePath: 'SKILL.md',
      activeFileContent: mdBom,
      onSaveFile: vi.fn(),
      onCreateFile,
    });

    const previewText =
      host.findFirst((el) => el.getAttribute('data-skill-markdown-preview') === 'true')
        ?.textContent ?? '';
    expect(previewText).toContain('bom-skill');
    expect(previewText).toContain('Multi-line summary');
    expect(previewText).toContain('nested-dup');
    const links = host.findAll((el) => el.tagName === 'A');
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://example.com']);

    // 3. Edit mode -> duplicate case-insensitive check + dirty confirmation on new file creation
    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-workbench-mode') === 'edit')?.click();
      await Promise.resolve();
    });
    await act(async () => {
      setReactInputValue(
        host.findFirst((el) => el.getAttribute('data-workbench-editor') === 'true'),
        'edited body',
      );
      await Promise.resolve();
    });
    await act(async () => {
      host.findFirst((el) => el.getAttribute('data-workbench-new-file') === 'true')?.click();
      await Promise.resolve();
    });
    const newInput = host.findFirst(
      (el) => el.getAttribute('data-workbench-new-file-input') === 'true',
    );
    await act(async () => {
      setReactInputValue(newInput, 'skill.md');
      await Promise.resolve();
    });
    const createBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create',
    );
    await act(async () => {
      createBtn?.click();
      await Promise.resolve();
    });
    expect(host.textContent).toContain('already exists');

    await act(async () => {
      setReactInputValue(newInput, 'references/fresh.md');
      await Promise.resolve();
    });
    await act(async () => {
      createBtn?.click();
      await Promise.resolve();
    });
    expect(onCreateFile).not.toHaveBeenCalled();
    expect(host.findFirst((el) => el.getAttribute('data-testid') === 'mock-dialog')).not.toBeNull();
    const discardBtn = host.findFirst(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Discard edits',
    );
    await act(async () => {
      discardBtn?.click();
      await Promise.resolve();
    });
    expect(onCreateFile).toHaveBeenCalledWith('references/fresh.md');
  });

  it('drags and clamps tree pane width (180-380px), resets on double-click, and persists to localStorage', async () => {
    const { dom, host, root } = setupDom({ 'zevan:skill-file-tree-width': '290' });
    const win = dom.win as unknown as {
      addEventListener: Window['addEventListener'];
      localStorage: Storage;
    };
    const winHandlers: Record<string, ((ev: unknown) => void) | undefined> = {};
    const origAdd = win.addEventListener.bind(win);
    win.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject) => {
      if (typeof fn === 'function') winHandlers[type] = fn as (ev: unknown) => void;
      return origAdd(type, fn);
    }) as Window['addEventListener'];

    await renderWorkbench(root, {
      files: SAMPLE_FILES,
      activeFilePath: 'SKILL.md',
      readOnly: true,
    });

    const attr = (k: string) => host.findFirst((el) => el.getAttribute(k) === 'true');
    const width = () => attr('data-workbench-tree-pane')?.getAttribute('data-tree-width');
    const stored = () => win.localStorage.getItem('zevan:skill-file-tree-width');
    const sep = attr('data-workbench-tree-resizer');
    expect([width(), sep?.getAttribute('role')]).toEqual(['290', 'separator']);
    expect(sep?.getAttribute('aria-label')).toBe(
      (enBundle.messages as Record<string, string>)['skills.files.resizeTreeAria'] ??
        'skills.files.resizeTreeAria',
    );

    const rKey = Object.keys(sep ?? {}).find((k) => k.startsWith('__reactProps$')) as string;
    const sepProps = (sep as unknown as Record<string, Record<string, (ev: unknown) => void>>)[
      rKey
    ];

    await act(async () =>
      sepProps.onPointerDown?.({
        pointerType: 'mouse',
        button: 0,
        clientX: 290,
        preventDefault: () => {},
      }),
    );
    await act(async () => winHandlers.pointermove?.({ clientX: 520 }));
    expect(width()).toBe('380');
    await act(async () => winHandlers.pointermove?.({ clientX: 60 }));
    expect(width()).toBe('180');
    await act(async () => winHandlers.pointermove?.({ clientX: 315 }));
    await act(async () => winHandlers.pointerup?.({}));
    expect([width(), stored()]).toEqual(['315', '315']);

    await act(async () => sepProps.onDoubleClick?.({}));
    expect([width(), stored()]).toEqual(['240', '240']);

    await act(async () => sepProps.onKeyDown?.({ key: 'Home', preventDefault: () => {} }));
    expect(width()).toBe('180');
    await act(async () => sepProps.onKeyDown?.({ key: 'End', preventDefault: () => {} }));
    expect(width()).toBe('380');
  });
});
