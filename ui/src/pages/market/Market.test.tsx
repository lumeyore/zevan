import { act, createElement, type ReactNode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/motion/tooltip';
import { CatalogLogo } from '@/components/skills/CatalogLogo';
import * as api from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { McpAddModal } from '../servers/McpAddModal';
import type { MarketDraft } from './catalog';
import Market, { logoThumbnail } from './Market';
import { useSources } from './sources';

vi.mock('@/components/ui/overlays', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/overlays')>();
  const box = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    ...actual,
    Dialog: ({
      children,
      onOpenChange,
    }: {
      children?: ReactNode;
      onOpenChange: (open: boolean) => void;
    }) => (
      <div>
        {children}
        <button type="button" onClick={() => onOpenChange(false)}>
          Dismiss
        </button>
      </div>
    ),
    DialogContent: box,
    DialogDescription: box,
    DialogFooter: box,
    DialogTitle: box,
    DialogHeader: box,
  };
});
afterEach(() => {
  vi.restoreAllMocks();
});
it.each(['skills', 'mcp'] as const)('browses %s and waits for explicit review', async (kind) => {
  const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
  const host = dom.doc.createElement('div');
  dom.doc.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  const next = vi.fn();
  const data =
    kind === 'skills'
      ? {
          data: {
            skills: [
              {
                id: 'test/item',
                display_name: 'sample',
                logo_url: 'https://example.org/icon.png',
                source_url: 'https://example.org/sample',
              },
            ],
          },
        }
      : {
          servers: [
            {
              server: {
                name: 'org.example/sample',
                remotes: [{ type: 'streamable-http', url: 'https://example.org/mcp' }],
              },
            },
          ],
        };
  const spy = vi.spyOn(api, 'apiRequest').mockImplementation(async (path) => {
    if (path === '/market/catalog') return data;
    if (path === '/market/logo') return 'data:image/png;base64,iVBORw==';
    if (path === '/market/skills/preview') {
      return {
        mode: 'memory_zip',
        preview_id: 'mprev_sample',
        files: [{ path: 'SKILL.md', size: 12, is_dir: false }],
        default_file: 'SKILL.md',
        default_content: {
          path: 'SKILL.md',
          content: '# Sample',
          size: 12,
          binary: false,
          truncated: false,
        },
      };
    }
    if (path === '/skills/import/stage') {
      return {
        stagingId: 'stg-staged',
        sourceType: 'archive',
        sourceRef: 'sample.zip',
        candidates: [
          {
            subpath: '.',
            dirName: 'sample',
            displayName: 'sample',
            description: '',
            tags: [],
            contentHash: 'h1',
            fileCount: 1,
            totalBytes: 12,
            warnings: [],
          },
        ],
      };
    }
    return { removed: true };
  });
  const click = async (label: string) => {
    const button = host.findFirst((el) => el.tagName === 'BUTTON' && el.textContent === label);
    expect(button, host.textContent).toBeTruthy();
    await act(async () => button?.click());
  };
  try {
    await act(async () => {
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          {kind === 'skills' ? (
            <Market kind="skills" refresh={0} onInspect={next} />
          ) : (
            <Market kind="mcp" refresh={0} onConfigure={next} />
          )}
        </LocaleProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(host.textContent).toContain('sample');
    await click('Manage Data Sources');
    expect(host.textContent).not.toContain('Delete');
    expect(host.textContent).not.toContain('Edit');
    expect(host.textContent).toContain('Add Data Source');
    await click('Dismiss');
    await click('View details');
    if (kind === 'skills') {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 90));
      });
      expect(next).not.toHaveBeenCalled();
      expect(
        host.findFirst((el) => el.getAttribute('data-market-skill-detail') === 'true'),
      ).not.toBeNull();
      await click('Import to Library');
      expect(next).toHaveBeenCalledTimes(1);
      const staged = spy.mock.calls.find(([path]) => path === '/skills/import/stage');
      expect(JSON.parse(String(staged?.[1]?.body))).toMatchObject({
        name: 'sample',
        preview_id: 'mprev_sample',
      });
      expect(String(staged?.[1]?.body)).not.toContain('logo');
      expect(spy.mock.calls.filter(([path]) => path === '/market/logo')).toHaveLength(1);
    } else {
      expect(next).not.toHaveBeenCalled();
      expect(spy.mock.calls.some(([path]) => path === '/market/inspect')).toBe(false);
      await click('Add and configure');
      expect(next).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledTimes(1);
    }
  } finally {
    await act(async () => root.unmount());
    dom.cleanup();
  }
});

it('snapshots only decoded previews to bounded PNG and tolerates failed conversion', () => {
  const image = { naturalWidth: 512, naturalHeight: 256 } as HTMLImageElement;
  const drawImage = vi.fn();
  const canvas = {
    getContext: () => ({ drawImage }),
    toDataURL: () => 'data:image/png;base64,iVBORw==',
  };
  vi.stubGlobal('document', { createElement: () => canvas });
  try {
    expect(logoThumbnail(image)).toBe('data:image/png;base64,iVBORw==');
    expect(drawImage).toHaveBeenCalledWith(image, 0, 0, 64, 32);
    drawImage.mockImplementationOnce(() => {
      throw new Error('unsupported');
    });
    expect(logoThumbnail(image)).toBeUndefined();
    expect(logoThumbnail(null)).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

function Probe({ report }: { report: (value: ReturnType<typeof useSources>) => void }) {
  const state = useSources('skills');
  useEffect(() => {
    report(state);
  }, [state, report]);
  return null;
}

it('persists custom directories, protects built-ins and falls back after removal', async () => {
  const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
  const root = createRoot(dom.doc.createElement('div') as unknown as Element);
  let sources!: ReturnType<typeof useSources>;
  const mount = async (key: string) =>
    act(async () =>
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <Probe
            key={key}
            report={(value) => {
              sources = value;
            }}
          />
        </LocaleProvider>,
      ),
    );
  try {
    await mount('first');
    const initial = sources.current;
    await act(async () => sources.save({ ...initial, name: 'Changed' }));
    await act(async () => sources.remove(initial.id));
    expect(sources.current).toEqual(initial);
    const added = { id: 'custom-1', name: 'Team', url: 'https://example.org/index.json' };
    await act(async () => sources.save(added));
    await act(async () => sources.choose(added.id));
    await mount('second');
    expect(sources.current).toEqual(added);
    await act(async () => sources.save({ ...added, name: 'Edited' }));
    expect(sources.current.name).toBe('Edited');
    await act(async () => sources.remove(added.id));
    expect(sources.current).toEqual(initial);
    expect(sources.all).not.toContainEqual(added);
  } finally {
    await act(async () => root.unmount());
    dom.cleanup();
  }
});

it('retries the failed registry page with its cursor instead of remounting at page one', async () => {
  const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
  const host = dom.doc.createElement('div');
  dom.doc.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  const spy = vi
    .spyOn(api, 'apiRequest')
    .mockResolvedValueOnce({ servers: [{ name: 'first' }], metadata: { nextCursor: 'c2' } })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ servers: [{ name: 'second' }], metadata: {} });
  const click = async (label: string) => {
    const button = host.findFirst((el) => el.tagName === 'BUTTON' && el.textContent === label);
    expect(button, host.textContent).toBeTruthy();
    await act(async () => button?.click());
  };
  vi.useFakeTimers();
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
          <Market kind="mcp" refresh={0} onConfigure={vi.fn()} />
        </LocaleProvider>,
      ),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    await click('Next');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    await click('Retry');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(host.textContent).toContain('second');
    expect(spy.mock.calls).toHaveLength(3);
    expect(spy.mock.calls[2][1]?.body).toEqual(spy.mock.calls[1][1]?.body);
    expect(
      new URL(JSON.parse(String(spy.mock.calls[2][1]?.body)).url).searchParams.get('cursor'),
    ).toBe('c2');
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    dom.cleanup();
  }
});

function setReactControlValue(el: MiniElement | null, value: string) {
  expect(el).not.toBeNull();
  const propsKey = Object.keys(el ?? {}).find((k) => k.startsWith('__reactProps$'));
  const props = (
    el as unknown as Record<string, { onChange?: (ev: { target: { value: string } }) => void }>
  )[propsKey as string];
  props.onChange?.({ target: { value } });
}

function ConfigureMarket() {
  const [draft, setDraft] = useState<MarketDraft>();
  return (
    <>
      <Market kind="mcp" refresh={0} onConfigure={setDraft} />
      {draft && (
        <McpAddModal
          initialDraft={draft}
          projects={[]}
          open
          onOpenChange={() => setDraft(undefined)}
          onCreated={() => {}}
        />
      )}
    </>
  );
}
it.each(['http', 'stdio'])(
  'blocks market %s testing and saving until required fields are supplied',
  async (transport) => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    const remote = transport === 'http';
    const key = remote ? 'Authorization' : 'DEMO_KEY';
    const fields = [{ name: key, isRequired: true, value: 'not-copied' }];
    const entry = remote
      ? {
          remotes: [{ type: 'streamable-http', url: 'https://example.org/mcp', headers: fields }],
        }
      : {
          packages: [
            {
              registryType: 'npm',
              identifier: 'example',
              version: '1.0.0',
              transport: { type: 'stdio' },
              environmentVariables: fields,
            },
          ],
        };
    vi.spyOn(api, 'apiRequest').mockResolvedValue({
      servers: [{ server: { name: 'org.example/demo', ...entry } }],
      metadata: {},
    });
    const test = vi
      .spyOn(api, 'testUpstreamConnection')
      .mockRejectedValue(new Error('unexpected test'));
    const save = vi
      .spyOn(api, 'createUpstream')
      .mockResolvedValue({ ok: true, revision: 'rev-2', autoProbing: false });
    vi.useFakeTimers();
    try {
      await act(async () =>
        root.render(
          <LocaleProvider initialLocale="en" initialPreference="en" persist={false}>
            <TooltipProvider>
              <ConfigureMarket />
            </TooltipProvider>
          </LocaleProvider>,
        ),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      const click = async (predicate: (el: MiniElement) => boolean) => {
        const btn = host.findFirst((el) => el.tagName === 'BUTTON' && predicate(el));
        expect(btn, host.textContent).toBeTruthy();
        await act(async () => btn?.click());
      };
      await click((el) => el.textContent === 'org.example/demo');
      await click((el) => el.textContent === 'Add and configure');
      expect(host.textContent).toContain(key);
      expect(host.textContent).not.toContain('not-copied');
      const saveMatch = (el: MiniElement) => el.getAttribute('data-mcp-add-submit') === 'true';
      await click((el) => el.getAttribute('data-mcp-add-test') === 'true');
      await click(saveMatch);
      expect(test).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      const value = host.findFirst(
        (el) =>
          el.tagName === 'INPUT' &&
          el.getAttribute('placeholder') === (remote ? 'Bearer ...' : 'VALUE'),
      );
      await act(async () => setReactControlValue(value, 'test-secret-demo'));
      await click(saveMatch);
      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0][0].definition).toMatchObject({
        enabled: false,
        transport,
        [remote ? 'headers' : 'env']: { [key]: 'test-secret-demo' },
      });
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
      dom.cleanup();
    }
  },
);

it('retries a failed card preview when opening details without refetching a successful one', async () => {
  const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
  const host = dom.doc.createElement('div');
  const root = createRoot(host as unknown as Element);
  const preview = {};
  const spy = vi
    .spyOn(api, 'apiRequest')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue('data:image/png;base64,iVBORw==');
  try {
    for (const count of [1, 2, 3]) {
      await act(async () => {
        root.render(
          ['card', 'review', 'another']
            .slice(0, count)
            .map((key) => (
              <CatalogLogo key={key} preview={preview} url="https://example.org/icon.png" />
            )),
        );
      });
      expect(spy).toHaveBeenCalledTimes(Math.min(count, 2));
      expect(!!host.findFirst((el) => el.tagName === 'IMG')).toBe(count > 1);
    }
  } finally {
    await act(async () => root.unmount());
    dom.cleanup();
  }
});
