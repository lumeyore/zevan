import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { SkillFileWorkbench } from '@/components/skills/SkillFileWorkbench';
import { SkillMarkdownPreview } from '@/components/skills/skill-markdown-preview';
import { LocaleProvider } from '@/lib/i18n';
import type { SkillDetailResponse } from '@/lib/skills-api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  fetchSkillDetail: vi.fn(),
  listSkillClients: vi.fn(),
  listSkillTags: vi.fn(),
  readSkillFile: vi.fn(),
  saveSkillFile: vi.fn(),
  appToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  copyWithToast: vi.fn(),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    fetchSkillDetail: mocks.fetchSkillDetail,
    listSkillClients: mocks.listSkillClients,
    listSkillTags: mocks.listSkillTags,
    readSkillFile: mocks.readSkillFile,
    saveSkillFile: mocks.saveSkillFile,
  };
});

vi.mock('@/lib/toast', () => ({
  appToast: mocks.appToast,
  copyWithToast: mocks.copyWithToast,
}));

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

import { SkillDetailView } from './SkillDetailView';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

function byAttr(root: MiniElement, attr: string, value?: string): MiniElement | null {
  return root.findFirst((el) =>
    value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value,
  );
}

function setControlValue(el: MiniElement | null, value: string) {
  if (!el) throw new Error('Missing control element');
  const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propsKey
    ? (el as unknown as Record<string, Record<string, unknown>>)[propsKey]
    : null;
  const onChange = reactProps?.onChange as
    | ((event: { target: { value: string } }) => void)
    | undefined;
  onChange?.({ target: { value } });
}

function triggerKeyDown(el: MiniElement | null, event: { key: string; ctrlKey?: boolean }) {
  if (!el) throw new Error('Missing element for keydown');
  const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propsKey
    ? (el as unknown as Record<string, Record<string, unknown>>)[propsKey]
    : null;
  const onKeyDown = reactProps?.onKeyDown as
    | ((ev: {
        key: string;
        ctrlKey: boolean;
        metaKey: boolean;
        altKey: boolean;
        shiftKey: boolean;
        nativeEvent: { isComposing: boolean };
        preventDefault: () => void;
      }) => void)
    | undefined;
  onKeyDown?.({
    key: event.key,
    ctrlKey: Boolean(event.ctrlKey),
    metaKey: false,
    altKey: false,
    shiftKey: false,
    nativeEvent: { isComposing: false },
    preventDefault: () => {},
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

const SAMPLE_DETAIL: SkillDetailResponse = {
  skill: {
    id: 'sk-relentless',
    dirName: 'ask-questions-if-underspecified',
    displayName: 'Ask Questions If Underspecified',
    description:
      'Interview the user relentlessly before writing code when requirements are ambiguous or underspecified.',
    variantNote: null,
    sourceType: 'git',
    sourceRef: 'https://github.com/acme/skills',
    sourceSubpath: null,
    sourceCommit: 'abc1234',
    hasUpstreamUpdate: false,
    libraryDir: '/library/ask-questions-if-underspecified',
    contentHash: 'h1',
    tags: [],
    installs: [],
    indirectClients: [],
    hasStaleCopy: false,
    hasBrokenLink: false,
    createdAt: 1700000000,
    updatedAt: 1700000100,
  },
  versions: [],
  files: [{ relPath: 'SKILL.md', isBinary: false, sizeBytes: 180, contentHash: 'h1' }],
};

describe('Skill detail full-bleed workbench, editor action ordering, and clean metadata panel', () => {
  let cleanupDom: () => void;
  let root: ReturnType<typeof createRoot>;
  let container: MiniElement;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: false, canvasContext: false });
    cleanupDom = dom.cleanup;
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    mocks.fetchSkillDetail.mockResolvedValue(SAMPLE_DETAIL);
    mocks.listSkillClients.mockResolvedValue({ targets: [] });
    mocks.listSkillTags.mockResolvedValue({ tags: [] });
    mocks.readSkillFile.mockResolvedValue({
      path: 'SKILL.md',
      text: '---\nname: ask-questions-if-underspecified\ndescription: Interview the user relentlessly before writing code when requirements are ambiguous or underspecified.\n---\n\n# Overview\nBody text.',
      isBinary: false,
      size: 180,
    });
    mocks.saveSkillFile.mockResolvedValue({ versionNumber: 3 });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cleanupDom();
  });

  it('removes redundant header description row and renders edge-to-edge full-bleed workbench in library detail', async () => {
    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
          <TooltipProvider delay={0}>
            <SkillDetailView skillId="sk-relentless" onBack={vi.fn()} />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    await flush();

    // Header omits duplicate description block while SKILL.md metadata below renders full description
    const header = must(
      container.findFirst((el) => el.tagName.toLowerCase() === 'header'),
      'library header',
    );
    expect(byAttr(header, 'data-skill-summary-text', 'true')).toBeNull();
    expect(header.textContent).not.toContain('Interview the user relentlessly');
    expect(
      must(byAttr(container, 'data-skill-markdown-preview', 'true'), 'preview').textContent,
    ).toContain('Interview the user relentlessly');

    // Zero outer p-5 wrapper or rounded-[10px] border frame around SkillFileWorkbench
    const wbRoot = must(byAttr(container, 'data-skill-file-workbench', 'true'), 'workbench root');
    expect(wbRoot.className).not.toContain('rounded-[10px]');
    expect(wbRoot.className).not.toContain('border-border');
    expect((wbRoot.parentNode as MiniElement | null)?.className ?? '').not.toContain('p-5');
    expect(must(byAttr(container, 'role', 'tabpanel'), 'files tabpanel').className).not.toContain(
      'p-5',
    );
  });

  it('anchors Preview | Edit at far right, shows Revert / Save to its left in edit mode, hides them in clean preview, and keeps editor borderless', async () => {
    const onSaveFile = vi.fn(async () => undefined);
    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
          <SkillFileWorkbench
            files={[{ path: 'SKILL.md', name: 'SKILL.md', content: '# Hello\nOriginal' }]}
            activeFilePath="SKILL.md"
            activeFileContent="# Hello\nOriginal"
            onSelectFile={vi.fn()}
            onSaveFile={onSaveFile}
          />
        </LocaleProvider>,
      );
    });
    await flush();

    const headerActions = must(
      byAttr(container, 'data-workbench-header-actions', 'true'),
      'workbench header actions',
    );
    expect(byAttr(headerActions, 'data-workbench-write-actions', 'true')).toBeNull();
    const lastChildPreview = headerActions.children[headerActions.children.length - 1];
    expect(lastChildPreview?.getAttribute('data-workbench-mode-tabs')).toBe('true');

    // Switch to Edit mode: Revert + Save + divider appear to the LEFT of locked Preview | Edit
    await act(async () => {
      must(byAttr(container, 'data-workbench-mode', 'edit'), 'edit tab').click();
    });
    expect(headerActions.children).toHaveLength(2);
    expect(headerActions.children[0]?.getAttribute('data-workbench-write-actions')).toBe('true');
    expect(headerActions.children[1]?.getAttribute('data-workbench-mode-tabs')).toBe('true');
    expect(byAttr(headerActions, 'data-workbench-actions-divider', 'true')).not.toBeNull();
    expect(
      (
        must(
          byAttr(headerActions, 'data-workbench-revert', 'true'),
          'revert btn',
        ) as unknown as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        must(
          byAttr(headerActions, 'data-workbench-save', 'true'),
          'save btn',
        ) as unknown as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    // Full-bleed borderless textarea and Ctrl+S keyboard save shortcut
    const editor = must(byAttr(container, 'data-workbench-editor', 'true'), 'editor textarea');
    expect(editor.className).toContain('border-0');
    expect(editor.className).toContain('rounded-none');
    expect(editor.className).toContain('bg-transparent');

    await act(async () => {
      setControlValue(editor, '# Hello\nUpdated');
    });
    expect(
      (
        must(
          byAttr(headerActions, 'data-workbench-save', 'true'),
          'save btn',
        ) as unknown as HTMLButtonElement
      ).disabled,
    ).toBe(false);

    await act(async () => {
      triggerKeyDown(editor, { key: 's', ctrlKey: true });
    });
    await flush();
    expect(onSaveFile).toHaveBeenCalledWith('SKILL.md', '# Hello\nUpdated');
  });

  it('never renders a stray nested expand button inside the expanded SKILL.md metadata box', async () => {
    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="zh-CN" initialPreference="zh-CN" persist={false}>
          <SkillMarkdownPreview
            content={
              '---\nname: ask-questions-if-underspecified\ndescription: "A complete two-line description that fits cleanly inside expanded metadata."\n---\n\n# Heading'
            }
            collapseFrontmatter
            frontmatterInitiallyExpanded
          />
        </LocaleProvider>,
      );
    });

    const collapsible = must(
      byAttr(container, 'data-frontmatter-collapsible', 'true'),
      'metadata box',
    );
    expect(byAttr(collapsible, 'data-frontmatter-toggle', 'true')).toBeNull();
    expect(
      must(byAttr(collapsible, 'data-frontmatter-value', 'description'), 'description').textContent,
    ).toContain('A complete two-line description');
  });
});
