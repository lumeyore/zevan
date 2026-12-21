import { act, type ComponentType, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import { SkillsPage, type SkillsPageProps } from '@/pages/skills-page';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

let importedFn: ((skills?: unknown[], stagingId?: string) => void) | null = null;
let latestAddModalProps: {
  open: boolean;
  initialInspection?: { stagingId: string };
  preserveStagingOnCancel?: boolean;
  onOpenChange?: (open: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
} | null = null;

vi.mock('@/pages/skills/library', () => ({
  SkillsLibraryView: () => createElement('div', { 'data-testid': 'skills-library-view' }),
  SkillDetailView: () => createElement('div', { 'data-testid': 'skill-detail-library' }),
  SkillAddModal: (props: {
    open: boolean;
    initialInspection?: { stagingId: string };
    preserveStagingOnCancel?: boolean;
    onOpenChange?: (open: boolean) => void;
    onBusyChange?: (busy: boolean) => void;
    onImported?: (skills?: unknown[], stagingId?: string) => void;
  }) => {
    latestAddModalProps = props;
    importedFn = props.onImported ?? null;
    return props.open ? createElement('div', { 'data-testid': 'skill-add-modal' }, 'ADD') : null;
  },
  SkillVersionCompareModal: () => null,
}));

vi.mock('@/pages/skills/local', () => ({
  LocalSkillsView: () => createElement('div', { 'data-testid': 'local-skills-view' }),
  ALL_LOCAL_CLIENTS_TARGET_ID: '__all__',
  isSharedSkillTarget: () => false,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const I18nProvider = LocaleProvider as ComponentType<Partial<LocaleProviderProps>>;

function findByAttr(root: MiniElement, attr: string, value: string): MiniElement | null {
  return root.findFirst((el) => el.getAttribute(attr) === value);
}

describe('SkillsPage market zero-disk preview and staging lifecycle', () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    importedFn = null;
    latestAddModalProps = null;
    clearPageCache();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function mountPage(initialProps: SkillsPageProps) {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    cleanup = () => {
      act(() => root.unmount());
      dom.cleanup();
    };
    return {
      host,
      async render(props: SkillsPageProps = initialProps) {
        await act(async () => {
          root.render(
            createElement(
              I18nProvider,
              { initialLocale: 'en', initialPreference: 'en', persist: false },
              createElement(SkillsPage, props),
            ),
          );
          await Promise.resolve();
        });
      },
    };
  }

  it('uses zero-disk preview on detail open, stages with preview_id on Import click, guards resetSignal by busy state, and never sends detail-level DELETE', async () => {
    const view = mountPage({ resetSignal: 0 });
    let stageSeq = 0;
    const apiSpy = vi.spyOn(api, 'apiRequest').mockImplementation(async (path, init) => {
      if (path === '/market/skills/preview') {
        return {
          mode: 'memory_zip',
          preview_id: 'prev-market-1',
          files: [
            {
              relPath: 'SKILL.md',
              isBinary: false,
              isTooLarge: false,
              sizeBytes: 20,
              contentHash: 'h1',
            },
          ],
          default_path: 'SKILL.md',
          default_content: '# Demo Skill',
        };
      }
      if (path === '/skills/import/stage') {
        stageSeq += 1;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.preview_id).toBe('prev-market-1');
        return {
          stagingId: `stg-market-${stageSeq}`,
          sourceType: 'archive',
          sourceRef: 'demo.zip',
          candidates: [
            {
              subpath: '.',
              dirName: 'demo-skill',
              displayName: 'Demo Skill',
              description: 'desc',
              tags: [],
              contentHash: 'h1',
              fileCount: 1,
              totalBytes: 20,
              warnings: [],
            },
          ],
        };
      }
      return {
        data: {
          skills: [
            {
              id: 'test/demo-skill',
              display_name: 'Demo Skill',
              archive_url: 'https://example.com/demo.zip',
            },
          ],
        },
      };
    });

    await view.render({ resetSignal: 0 });
    await act(async () => {
      findByAttr(view.host, 'data-skills-tab', 'market')?.click();
      await import('./market/Market');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    const openMarketDetailAndModal = async () => {
      const card = view.host.findFirst(
        (el) =>
          el.getAttribute('data-market-item') !== null || el.textContent.includes('Demo Skill'),
      );
      const clickable =
        view.host.findFirst(
          (el) => el.tagName === 'ARTICLE' && el.textContent.includes('Demo Skill'),
        ) ?? card;
      await act(async () => clickable?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 35));
      });
      const importBtn = findByAttr(view.host, 'data-market-detail-import', 'true');
      expect(importBtn).not.toBeNull();
      await act(async () => importBtn?.click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(latestAddModalProps?.open).toBe(true);
    };

    // 1. resetSignal while busy keeps modal + market detail intact
    await openMarketDetailAndModal();
    expect(latestAddModalProps?.initialInspection?.stagingId).toBe('stg-market-1');
    expect(latestAddModalProps?.preserveStagingOnCancel).toBe(false);
    await act(async () => latestAddModalProps?.onBusyChange?.(true));
    await view.render({ resetSignal: 1 });
    expect(latestAddModalProps?.open).toBe(true);
    expect(findByAttr(view.host, 'data-market-skill-detail', 'true')).not.toBeNull();

    // 2. resetSignal while idle closes modal and detail without issuing detail-level DELETE
    await act(async () => latestAddModalProps?.onBusyChange?.(false));
    await view.render({ resetSignal: 2 });
    expect(latestAddModalProps?.open).toBe(false);
    expect(latestAddModalProps?.initialInspection).toBeUndefined();
    expect(findByAttr(view.host, 'data-market-skill-detail', 'true')).toBeNull();
    expect(apiSpy.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);

    // 3. Committing import keeps market detail mounted while modal stays open, then switches to library on close
    await openMarketDetailAndModal();
    expect(latestAddModalProps?.initialInspection?.stagingId).toBe('stg-market-2');
    await act(async () => importedFn?.([], 'stg-market-2'));
    expect(findByAttr(view.host, 'data-market-skill-detail', 'true')).not.toBeNull();
    await act(async () => latestAddModalProps?.onOpenChange?.(false));
    expect(findByAttr(view.host, 'data-skills-tab', 'library')?.getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(apiSpy.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });
});
