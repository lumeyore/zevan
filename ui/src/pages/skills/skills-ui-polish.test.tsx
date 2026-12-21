import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { SkillMarkdownPreview } from '@/components/skills/skill-markdown-preview';
import { LocaleProvider } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import type { SkillImportInspectionDto, SkillsListResponse } from '@/lib/skills-api';
import { enBundle } from '@/locales/en';
import { SkillAddModal } from '@/pages/skills/library/SkillAddModal';
import { SkillsPage, type SkillsPageProps } from '@/pages/skills-page';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

const mocks = vi.hoisted(() => ({
  listSkills: vi.fn(),
  listInstalledSkillClients: vi.fn(),
  inspectLocalSkills: vi.fn(),
  pickSkillDirectory: vi.fn(),
  isTauriDesktop: vi.fn(() => false),
  fetchSkillDetail: vi.fn(),
  listSkillClients: vi.fn(),
  listSkillTags: vi.fn(),
  listUnmanagedSkillFiles: vi.fn(),
  readUnmanagedSkillFile: vi.fn(),
}));

vi.mock('@/lib/skills-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
  return {
    ...actual,
    listSkills: mocks.listSkills,
    listInstalledSkillClients: mocks.listInstalledSkillClients,
    inspectLocalSkills: mocks.inspectLocalSkills,
    pickSkillDirectory: mocks.pickSkillDirectory,
    isTauriDesktop: mocks.isTauriDesktop,
    fetchSkillDetail: mocks.fetchSkillDetail,
    listSkillClients: mocks.listSkillClients,
    listSkillTags: mocks.listSkillTags,
    listUnmanagedSkillFiles: mocks.listUnmanagedSkillFiles,
    readUnmanagedSkillFile: mocks.readUnmanagedSkillFile,
  };
});

vi.mock('@/components/ui/overlays', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/overlays')>()),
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
}));

vi.mock('@/components/ui/controls', () => ({
  Checkbox: (props: Record<string, unknown>) => {
    const { checked, disabled, onCheckedChange, onClick, ...rest } = props as {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
      onClick?: (ev: unknown) => void;
    };
    return (
      <button
        type="button"
        role="checkbox"
        aria-checked={checked ? 'true' : 'false'}
        disabled={disabled}
        {...rest}
        onClick={(ev) => {
          onClick?.(ev);
          onCheckedChange?.(!checked);
        }}
      />
    );
  },
}));

const m = enBundle.messages;

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

async function flush() {
  for (let i = 0; i < 12; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function setInputValue(el: MiniElement | null, value: string) {
  const target = must(el, 'input');
  const key = Object.keys(target).find((k) => k.startsWith('__reactProps$'));
  const props = key
    ? (
        target as unknown as Record<
          string,
          { onChange?: (ev: { target: { value: string } }) => void }
        >
      )[key]
    : undefined;
  props?.onChange?.({ target: { value } });
}

describe('Skills v0.3.0 UI & interaction polish regressions', () => {
  let teardown: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    clearPageCache();
    mocks.isTauriDesktop.mockReturnValue(false);
    mocks.listSkills.mockResolvedValue({
      storeDir: '/store',
      defaultInstallMode: 'link',
      gitExclude: true,
      sharedDir: '/mock/.agents/skills',
      skills: [],
      tags: [],
      targets: [],
      groupNotes: {},
    } satisfies SkillsListResponse);
    mocks.listInstalledSkillClients.mockResolvedValue({ clients: [] });
    mocks.listSkillClients.mockResolvedValue({ targets: [] });
    mocks.listUnmanagedSkillFiles.mockResolvedValue({ files: [] });
    vi.stubGlobal('sessionStorage', { getItem: () => 'zv_adm_test' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/skills/scan/stream')) {
          const chunk = new TextEncoder().encode(
            'data: {"type":"scan_completed","scanId":"empty","generation":1,"completedSources":0,"failedSources":0}\n\n',
          );
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (c) => {
                c.enqueue(chunk);
                c.close();
              },
            }),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        }
        return new Response(JSON.stringify({ rows: [], failedSources: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
  });

  afterEach(() => {
    teardown?.();
    teardown = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function mountUi(node: ReactNode) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    vi.stubGlobal('requestAnimationFrame', dom.win.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.win.cancelAnimationFrame);
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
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
    const render = async (next: ReactNode = node) => {
      await act(async () => {
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <TooltipProvider delay={0}>{next}</TooltipProvider>
          </LocaleProvider>,
        );
      });
      await flush();
    };
    return { dom, host, render };
  }

  it('returns from external preview via resetSignal to dual-tab Library root and avoids leading plus in empty states', async () => {
    const onDirtyChange = vi.fn();

    const baseProps: SkillsPageProps = {
      onDirtyChange,
      resetSignal: 0,
      navigationRequest: {
        nonce: 1,
        externalPreview: {
          dirName: 'repo-skill',
          displayName: 'Repo Skill',
          description: 'Previewed from project',
          path: '/repo/.agents/skills/repo-skill',
          targetName: 'Claude Code',
        },
        returnProjectId: 'proj-1',
        returnProjectName: 'Demo Project',
      },
    };
    const { host, render } = mountUi(<SkillsPage {...baseProps} />);
    await render();

    expect(
      host.findFirst((el) => el.getAttribute('data-skill-detail-view') === 'external'),
    ).not.toBeNull();

    // Incrementing resetSignal returns cleanly from external preview to dual-tab root
    await render(<SkillsPage {...baseProps} resetSignal={1} />);
    expect(
      host.findFirst((el) => el.getAttribute('data-skill-detail-view') === 'external'),
    ).toBeNull();
    expect(onDirtyChange).toHaveBeenCalledWith(false);

    // Dual-tab header shows Library and Local Skills tabs plus single Refresh icon button and Add Skill actions (no Scan Local)
    expect(host.findFirst((el) => el.getAttribute('data-skills-tab') === 'library')).not.toBeNull();
    expect(host.findFirst((el) => el.getAttribute('data-skills-tab') === 'local')).not.toBeNull();
    expect(host.findFirst((el) => el.getAttribute('data-skills-scan-btn') === 'true')).toBeNull();
    const headerRefreshBtn = must(
      host.findFirst((el) => el.getAttribute('data-skills-refresh-btn') === 'true'),
      'header refresh btn',
    );
    expect(headerRefreshBtn.getAttribute('aria-label')).toBe('Refresh');
    const headerAddBtn = must(
      host.findFirst((el) => el.getAttribute('data-skills-add-btn') === 'true'),
      'header add btn',
    );
    expect(headerAddBtn.textContent.trim().startsWith('+')).toBe(false);

    // Empty library hides filter toolbar while keeping empty-state Local Skills and Add actions free of leading "+"
    expect(
      host.findFirst((el) => el.getAttribute('data-skills-library-view') === 'true'),
    ).not.toBeNull();
    expect(host.findFirst((el) => el.getAttribute('data-library-toolbar') === 'true')).toBeNull();
    expect(
      host.findFirst((el) => el.getAttribute('data-library-empty-scan') === 'true'),
    ).toBeNull();
    const emptyLocalBtn = must(
      host.findFirst((el) => el.getAttribute('data-library-empty-local') === 'true'),
      'empty local btn',
    );
    const emptyAddBtn = must(
      host.findFirst((el) => el.getAttribute('data-library-empty-add') === 'true'),
      'empty add btn',
    );
    expect(emptyLocalBtn.textContent.trim()).toBe('Local Skills');
    expect(emptyAddBtn.textContent.trim().startsWith('+')).toBe(false);
  });

  it('renders frontmatter description full-width with expand/collapse toggle and non-uppercase YAML keys', async () => {
    const longDesc = `${'Detailed guidance for repository auditing and verification workflows. '.repeat(6)}End.`;
    const md = [
      '---',
      'name: audit-skill',
      `description: ${longDesc}`,
      'version: 1.2.0',
      '---',
      '',
      '# Body',
    ].join('\n');

    const { host, render } = mountUi(<SkillMarkdownPreview content={md} />);
    await render();

    const descWrap = must(
      host.findFirst((el) => el.getAttribute('data-frontmatter-field') === 'description'),
      'description field',
    );
    expect(descWrap.className).toContain('sm:col-span-2');
    const dt = must(
      descWrap.findFirst((el) => el.tagName === 'DT'),
      'dt',
    );
    expect(dt.className).not.toContain('uppercase');
    const dd = must(
      descWrap.findFirst((el) => el.getAttribute('data-frontmatter-value') === 'description'),
      'dd',
    );
    expect(dd.className).toContain('line-clamp-3');

    const toggle = must(
      descWrap.findFirst((el) => el.getAttribute('data-frontmatter-toggle') === 'description'),
      'expand toggle',
    );
    expect(toggle.textContent.trim()).toBe(m['skills.detail.expandDescription']);

    await act(async () => toggle.click());
    expect(dd.className).not.toContain('line-clamp-3');
    expect(toggle.textContent.trim()).toBe(m['skills.detail.collapseDescription']);
  });

  it('auto-inspects picked local folder and simplifies blank skill form in SkillAddModal', async () => {
    mocks.isTauriDesktop.mockReturnValue(true);
    mocks.pickSkillDirectory.mockResolvedValue('/picked/my-skill');
    mocks.inspectLocalSkills.mockResolvedValue({
      stagingId: 'stg-local',
      sourceType: 'local',
      sourceRef: '/picked/my-skill',
      sourceCommit: null,
      fallbackReason: null,
      candidates: [
        {
          subpath: '.',
          dirName: 'my-skill',
          displayName: 'My Skill',
          description: 'Picked automatically',
          tags: [],
          contentHash: 'h1',
          fileCount: 1,
          totalBytes: 64,
          warnings: [],
        },
      ],
    } satisfies SkillImportInspectionDto);

    const { host, render } = mountUi(
      <SkillAddModal open defaultTab="local" onOpenChange={vi.fn()} />,
    );
    await render();

    await act(async () => {
      must(
        host.findFirst((el) => el.getAttribute('data-add-pick-folder') === 'true'),
        'pick folder btn',
      ).click();
    });
    await flush();
    expect(mocks.inspectLocalSkills).toHaveBeenCalledWith({ path: '/picked/my-skill' });
    expect(
      host.findFirst((el) => el.getAttribute('data-add-inspection-stage') === 'true'),
    ).not.toBeNull();

    // Blank tab: submit disabled when dirName empty, no variantNote input, optional fields collapsed by default
    await render(<SkillAddModal open defaultTab="blank" onOpenChange={vi.fn()} />);
    const submitBtn = must(
      host.findFirst((el) => el.getAttribute('data-add-blank-submit') === 'true'),
      'blank submit btn',
    );
    expect(submitBtn.disabled).toBe(true);
    expect(host.findFirst((el) => el.getAttribute('id') === 'add-blank-note')).toBeNull();
    expect(
      host.findFirst((el) => el.getAttribute('data-add-blank-more-panel') === 'true'),
    ).toBeNull();

    await act(async () => {
      must(
        host.findFirst((el) => el.getAttribute('data-add-blank-more-toggle') === 'true'),
        'more options toggle',
      ).click();
    });
    expect(
      host.findFirst((el) => el.getAttribute('data-add-blank-more-panel') === 'true'),
    ).not.toBeNull();

    await act(async () => {
      setInputValue(
        host.findFirst((el) => el.getAttribute('data-add-blank-dir') === 'true'),
        'new-helper',
      );
    });
    expect(submitBtn.disabled).toBe(false);
  });

  it('hits 15s TTL on normal tab switches while manual refresh and Ctrl+K forceRefreshTrigger bypass TTL across Library and Local views', async () => {
    // Prevent the 50ms deferred Local badge-warming timer from firing mid-render under parallel test load
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const initialLocalEntry = {
      dirName: 'disk-alpha',
      displayName: 'Disk Alpha',
      description: 'Initial local skill',
      targetKind: 'shared' as const,
      targetId: 'shared',
      targetClientId: '',
      targetName: 'Shared',
      iconId: 'shared',
      path: '/mock/.agents/skills/disk-alpha',
      isLink: false,
      contentHash: 'h-alpha',
      fileCount: 1,
      totalBytes: 64,
      mtimeSecs: 1700000000,
      isManaged: false,
      installId: null,
      installMode: null,
      librarySkillId: null,
      librarySkillNote: null,
      status: 'unmanaged',
      hasLibraryConflict: false,
      gitExcluded: false,
      warnings: [],
    };
    const updatedLocalEntry = {
      ...initialLocalEntry,
      dirName: 'disk-beta',
      displayName: 'Disk Beta',
      path: '/mock/.agents/skills/disk-beta',
    };
    const makeLocalRes = (entries: (typeof initialLocalEntry)[]) => ({
      clients: [
        {
          targetId: 'shared',
          targetKind: 'shared' as const,
          displayName: 'Shared Directory',
          iconId: 'shared',
          rootDir: '/mock/.agents/skills',
          entries,
        },
      ],
    });
    mocks.listInstalledSkillClients
      .mockResolvedValueOnce(makeLocalRes([initialLocalEntry]))
      .mockResolvedValueOnce(makeLocalRes([initialLocalEntry, updatedLocalEntry]))
      .mockResolvedValueOnce(makeLocalRes([updatedLocalEntry]));

    const { host, render } = mountUi(<SkillsPage forceRefreshTrigger={0} />);
    await render(<SkillsPage forceRefreshTrigger={0} />);
    expect(mocks.listSkills).toHaveBeenCalledTimes(1);
    expect(mocks.listInstalledSkillClients).toHaveBeenCalledTimes(0);

    // First switch to Local Skills populates the 15s cache
    await act(async () => {
      must(
        host.findFirst((el) => el.getAttribute('data-skills-tab') === 'local'),
        'local tab',
      ).click();
    });
    await flush();
    expect(mocks.listInstalledSkillClients).toHaveBeenCalledTimes(1);
    expect(
      host.findFirst((el) => el.getAttribute('data-local-skill-card') === 'disk-alpha'),
    ).not.toBeNull();

    // Switching Library <-> Local within 15s hits cache without rescanning
    await act(async () => {
      must(
        host.findFirst((el) => el.getAttribute('data-skills-tab') === 'library'),
        'library tab',
      ).click();
    });
    await flush();
    await act(async () => {
      must(
        host.findFirst((el) => el.getAttribute('data-skills-tab') === 'local'),
        'local tab again',
      ).click();
    });
    await flush();
    expect(mocks.listInstalledSkillClients).toHaveBeenCalledTimes(1);
    expect(mocks.listSkills).toHaveBeenCalledTimes(1);

    // Manual refresh icon button in SkillsPage header bypasses 15s TTL across both Local and Library views
    expect(host.findFirst((el) => el.getAttribute('data-local-refresh-btn') === 'true')).toBeNull();
    await act(async () => {
      must(
        host.findFirst((el) => el.getAttribute('data-skills-refresh-btn') === 'true'),
        'skills header refresh btn',
      ).click();
    });
    await flush();
    expect(mocks.listInstalledSkillClients).toHaveBeenCalledTimes(2);
    expect(mocks.listSkills).toHaveBeenCalledTimes(2);
    expect(
      host.findFirst((el) => el.getAttribute('data-local-skill-card') === 'disk-beta'),
    ).not.toBeNull();

    // Ctrl+K forceRefreshTrigger bypasses 15s TTL and refreshes both Library and Local Skills
    await render(<SkillsPage forceRefreshTrigger={1} />);
    expect(mocks.listSkills).toHaveBeenCalledTimes(3);
    expect(mocks.listInstalledSkillClients).toHaveBeenCalledTimes(3);
    expect(
      host.findFirst((el) => el.getAttribute('data-local-skill-card') === 'disk-alpha'),
    ).toBeNull();
    expect(
      host.findFirst((el) => el.getAttribute('data-local-skill-card') === 'disk-beta'),
    ).not.toBeNull();
  });
});
