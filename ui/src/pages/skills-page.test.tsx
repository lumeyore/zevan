import { act, type ComponentType, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GatewayEvent } from '@/lib/api';
import * as api from '@/lib/api';
import { LocaleProvider, type LocaleProviderProps } from '@/lib/i18n';
import type { ResolvedLanguage } from '@/lib/locale-core';
import { clearPageCache, readPageCache, writePageCache } from '@/lib/page-cache';
import * as skillsApi from '@/lib/skills-api';
import koBundle from '@/locales/ko';
import type { SkillsLibraryViewProps } from '@/pages/skills/library';
import type { LocalSkillsViewProps } from '@/pages/skills/local';
import { SkillsPage, type SkillsPageProps } from '@/pages/skills-page';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';

interface CapturedDetailProps {
  mode?: 'library' | 'external';
  skillId?: string;
  initialTab?: string;
  backLabel?: string;
  onBack?: () => void;
  onDeleted?: (skillId: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSaveExternalFile?: (dirPath: string, relPath: string, content: string) => Promise<unknown>;
  externalPreview?: {
    dirPath: string;
    dirName: string;
    displayName?: string;
    description?: string;
    sourceName: string;
    sourceClientId?: string | null;
    hasLibraryConflict?: boolean;
    librarySkillId?: string | null;
    librarySkillNote?: string | null;
    backLabel: string;
    onBack: () => void;
    onAdopted: (newSkillId: string) => void;
  };
}

let latestLocalProps: LocalSkillsViewProps | null = null;
let latestDetailProps: CapturedDetailProps | null = null;
let latestCompareProps: {
  targetName: string;
  librarySkillId: string;
  onResolved?: () => void;
} | null = null;
let localMountCount = 0;
let blankCreatedFn: ((skill: { id: string }) => void) | null = null;
let importedFn: (() => void) | null = null;

vi.mock('@/pages/skills/library', () => ({
  SkillsLibraryView: (props: SkillsLibraryViewProps) => {
    return createElement(
      'div',
      {
        'data-testid': 'skills-library-view',
        'data-refresh': String(props.refreshTrigger ?? 0),
        'data-search': props.search ?? '',
        'data-tag': props.selectedTagId ?? '',
        'data-view': props.viewMode ?? 'grid',
        'data-bulk': String(Boolean(props.bulkMode)),
      },
      createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'library-mutate-filters',
          onClick: () => {
            props.onSearchChange?.('review');
            props.onSelectedTagIdChange?.('tag-1');
            props.onViewModeChange?.('list');
            props.onBulkModeChange?.(true);
          },
        },
        'Mutate Library Filters',
      ),
      createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'library-open-skill',
          onClick: () => props.onOpenSkill('skill-lib-1'),
        },
        'Open Library Skill',
      ),
    );
  },
  SkillDetailView: (props: CapturedDetailProps) => {
    latestDetailProps = props;
    return createElement(
      'div',
      { 'data-testid': `skill-detail-${props.mode ?? 'library'}` },
      props.mode === 'external'
        ? props.externalPreview?.backLabel
        : props.backLabel || props.skillId,
    );
  },
  SkillAddModal: ({
    open,
    onImported,
    onCreatedBlank,
  }: {
    open: boolean;
    onImported?: () => void;
    onCreatedBlank?: (s: { id: string }) => void;
  }) => {
    importedFn = onImported ?? null;
    blankCreatedFn = onCreatedBlank ?? null;
    return open ? createElement('div', { 'data-testid': 'skill-add-modal' }, 'ADD') : null;
  },
  SkillVersionCompareModal: (props: {
    open: boolean;
    targetName: string;
    librarySkillId: string;
    onResolved?: () => void;
  }) => {
    latestCompareProps = props;
    return props.open
      ? createElement(
          'div',
          { 'data-testid': 'skill-compare-modal' },
          `${props.targetName}:${props.librarySkillId}`,
        )
      : null;
  },
}));

vi.mock('@/pages/skills/local', () => ({
  LocalSkillsView: (props: LocalSkillsViewProps) => {
    latestLocalProps = props;
    useEffect(() => {
      localMountCount += 1;
    }, []);
    return createElement(
      'div',
      {
        'data-testid': 'local-skills-view',
        'data-refresh': String(props.refreshTrigger ?? 0),
        'data-active': String(props.active ?? true),
        'data-target': props.activeTargetId ?? '',
        'data-search': props.searchQuery ?? '',
        'data-filter': props.filter ?? 'all',
        'data-bulk': String(Boolean(props.bulkMode)),
      },
      createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'local-mutate-filters',
          onClick: () => {
            props.onActiveTargetIdChange?.('claude-code');
            props.onSearchQueryChange?.('lint');
            props.onFilterChange?.('not_in_library');
            props.onBulkModeChange?.(true);
          },
        },
        'Mutate Local Filters',
      ),
    );
  },
  ALL_LOCAL_CLIENTS_TARGET_ID: '__all__',
  isSharedSkillTarget: (c: { targetId?: string; id?: string }) =>
    c.targetId === 'shared' || c.id === 'shared',
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const I18nProvider = LocaleProvider as ComponentType<Partial<LocaleProviderProps>>;

function findByAttr(root: MiniElement, attr: string, value: string): MiniElement | null {
  return root.findFirst((el) => el.getAttribute(attr) === value);
}

describe('SkillsPage dual-tab shell and state preservation', () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    latestLocalProps = null;
    latestDetailProps = null;
    latestCompareProps = null;
    localMountCount = 0;
    blankCreatedFn = null;
    importedFn = null;
    clearPageCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function mountPage(initialProps: SkillsPageProps, locale: ResolvedLanguage = 'en') {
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
              { initialLocale: locale, initialPreference: locale, persist: false },
              createElement(SkillsPage, props),
            ),
          );
          await Promise.resolve();
        });
      },
    };
  }

  it('loads the online market from the skills tab', async () => {
    const view = mountPage({});
    vi.spyOn(api, 'apiRequest').mockResolvedValue({
      data: { skills: [{ id: 'test/item', display_name: 'Market fixture' }] },
    });
    await view.render();
    await act(async () => {
      findByAttr(view.host, 'data-skills-tab', 'market')?.click();
      await import('./market/Market');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(view.host.textContent).toContain('Market fixture');
  });

  it('batches SSE skill changes, reloads immediately on resync_required, and ignores upstream status events', async () => {
    vi.useFakeTimers();
    const listeners = new Set<(event: GatewayEvent) => void>();
    const onSubscribeGatewayEvent: NonNullable<SkillsPageProps['onSubscribeGatewayEvent']> = (
      listener,
    ) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const onChanged = vi.fn();
    const view = mountPage({ onSubscribeGatewayEvent, onChanged });
    const version = () =>
      findByAttr(view.host, 'data-testid', 'skills-library-view')?.getAttribute('data-refresh');
    const emit = (event: GatewayEvent) =>
      act(async () => {
        for (const listener of listeners) listener(event);
      });
    await view.render();

    await emit({
      type: 'upstream_status_changed',
      scope: 'global',
      name: 'demo',
      status: 'running',
      ts: 1,
    });
    expect(version()).toBe('0');
    await emit({ type: 'skills_changed', ts: 2 });
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(version()).toBe('1');
    await emit({ type: 'resync_required', skipped: 2 });
    expect(version()).toBe('2');
    await emit({ type: 'skills_changed', ts: 3 });
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(version()).toBe('3');
    expect(onChanged).not.toHaveBeenCalled();
    cleanup?.();
    cleanup = null;
    expect(listeners.size).toBe(0);
  });

  it('wires dual tabs, refresh, modals, compare, and preserves filter state across detail returns', async () => {
    const onChanged = vi.fn();
    const view = mountPage({ onChanged });
    await view.render();

    const libraryTab = findByAttr(view.host, 'data-skills-tab', 'library');
    const localTab = findByAttr(view.host, 'data-skills-tab', 'local');
    expect(libraryTab?.getAttribute('aria-selected')).toBe('true');
    expect(localTab?.getAttribute('aria-selected')).toBe('false');
    expect(findByAttr(view.host, 'data-testid', 'skills-library-view')).not.toBeNull();
    expect(findByAttr(view.host, 'data-skills-scan-btn', 'true')).toBeNull();

    // Header refresh button invalidates caches and bumps view refresh triggers across tabs
    writePageCache('skills:local:clients', { clients: [], fetchedAt: Date.now() });
    await act(async () => {
      findByAttr(view.host, 'data-skills-refresh-btn', 'true')?.click();
    });
    expect(readPageCache('skills:local:clients')).toBeUndefined();
    expect(
      findByAttr(view.host, 'data-testid', 'skills-library-view')?.getAttribute('data-refresh'),
    ).toBe('1');

    // Mutate Library search/tag/viewMode/bulkMode, open detail, verify Library backLabel and preserved state
    await act(async () => {
      findByAttr(view.host, 'data-testid', 'library-mutate-filters')?.click();
    });
    await act(async () => {
      findByAttr(view.host, 'data-testid', 'library-open-skill')?.click();
    });
    expect(findByAttr(view.host, 'data-testid', 'skills-library-view')).toBeNull();
    expect(latestDetailProps?.skillId).toBe('skill-lib-1');
    expect(latestDetailProps?.backLabel).toBe('Back');

    await act(async () => {
      latestDetailProps?.onBack?.();
    });
    const restoredLibrary = findByAttr(view.host, 'data-testid', 'skills-library-view');
    expect(restoredLibrary?.getAttribute('data-search')).toBe('review');
    expect(restoredLibrary?.getAttribute('data-tag')).toBe('tag-1');
    expect(restoredLibrary?.getAttribute('data-view')).toBe('list');
    expect(restoredLibrary?.getAttribute('data-bulk')).toBe('true');

    // Add modal: import refreshes, blank skill opens files tab with Back label
    await act(async () => {
      findByAttr(view.host, 'data-skills-add-btn', 'true')?.click();
    });
    expect(findByAttr(view.host, 'data-testid', 'skill-add-modal')).not.toBeNull();
    await act(async () => importedFn?.());
    expect(onChanged).toHaveBeenCalledTimes(1);
    await act(async () => blankCreatedFn?.({ id: 'blank-1' }));
    expect(latestDetailProps?.skillId).toBe('blank-1');
    expect(latestDetailProps?.initialTab).toBe('files');
    expect(latestDetailProps?.backLabel).toBe('Back');
    await act(async () => latestDetailProps?.onBack?.());

    // Switch to Local Skills, mutate activeTarget/search/filter/bulkMode, open detail & external preview, verify preserved state
    await act(async () => findByAttr(view.host, 'data-skills-tab', 'local')?.click());
    expect(findByAttr(view.host, 'data-skills-tab', 'local')?.getAttribute('aria-selected')).toBe(
      'true',
    );
    await act(async () => {
      findByAttr(view.host, 'data-testid', 'local-mutate-filters')?.click();
    });
    await act(async () => {
      latestLocalProps?.onOpenLibrarySkill?.('skill-42');
    });
    expect(latestDetailProps?.skillId).toBe('skill-42');
    expect(latestDetailProps?.backLabel).toBe('Back');
    await act(async () => latestDetailProps?.onBack?.());

    const restoredLocal = findByAttr(view.host, 'data-testid', 'local-skills-view');
    expect(restoredLocal?.getAttribute('data-target')).toBe('claude-code');
    expect(restoredLocal?.getAttribute('data-search')).toBe('lint');
    expect(restoredLocal?.getAttribute('data-filter')).toBe('not_in_library');
    expect(restoredLocal?.getAttribute('data-bulk')).toBe('true');

    // External preview forwards sourceClientId and preserves Local Skills return target across adoption
    await act(async () => {
      latestLocalProps?.onOpenExternalPreview?.({
        dirPath: '/mock/claude/ext-skill',
        dirName: 'ext-skill',
        displayName: 'Ext Skill',
        description: 'External',
        sourceName: 'Claude Code',
        sourceClientId: 'claude-code',
        hasLibraryConflict: true,
        librarySkillId: 'skill-42',
        librarySkillNote: 'local-fork',
      });
    });
    expect(latestDetailProps?.mode).toBe('external');
    expect(latestDetailProps?.externalPreview?.sourceClientId).toBe('claude-code');
    expect(latestDetailProps?.externalPreview?.hasLibraryConflict).toBe(true);
    expect(latestDetailProps?.externalPreview?.librarySkillId).toBe('skill-42');
    expect(latestDetailProps?.externalPreview?.librarySkillNote).toBe('local-fork');
    expect(latestDetailProps?.externalPreview?.backLabel).toBe('Back');
    await act(async () => {
      latestDetailProps?.externalPreview?.onAdopted('adopted-99');
    });
    expect(latestDetailProps?.mode).toBe('library');
    expect(latestDetailProps?.skillId).toBe('adopted-99');
    expect(latestDetailProps?.backLabel).toBe('Back');
    await act(async () => latestDetailProps?.onBack?.());
    expect(findByAttr(view.host, 'data-testid', 'local-skills-view')).not.toBeNull();

    // Version compare and client settings navigation work directly from Local Skills
    await act(async () => {
      latestLocalProps?.onCompareVersion?.({
        entry: {
          dirName: 'code-review',
          displayName: 'Code Review',
          path: '/mock/.codex/skills/code-review',
          librarySkillId: 'skill-42',
        } as never,
        client: { targetId: 'shared', displayName: 'Shared' } as never,
      });
    });
    expect(latestCompareProps?.librarySkillId).toBe('skill-42');
    expect(latestCompareProps?.targetName).toBe('Shared');
    await act(async () => latestCompareProps?.onResolved?.());
    expect(findByAttr(view.host, 'data-testid', 'skill-compare-modal')).toBeNull();
  });

  it('handles project external preview deep links, local subTab navigation, and localized tab-matched backLabel', async () => {
    const onBackToProject = vi.fn();
    const view = mountPage({
      onBackToProject,
      navigationRequest: {
        nonce: 7,
        externalPreview: {
          dirName: 'repo-lint',
          displayName: 'Repo Lint',
          description: 'Checks formatting',
          path: '/mock/repo/.agents/skills/repo-lint',
          targetName: 'Claude Code',
          sourceClientId: 'claude-code',
          hasLibraryConflict: true,
          librarySkillId: 'skill-repo-1',
          librarySkillNote: 'repo-fork',
        },
        returnProjectId: 'proj-alpha',
        returnProjectName: 'Alpha Studio',
      },
    });
    await view.render();

    expect(findByAttr(view.host, 'data-testid', 'skills-library-view')).toBeNull();
    expect(findByAttr(view.host, 'data-testid', 'skill-detail-external')).not.toBeNull();
    expect(latestDetailProps?.externalPreview?.backLabel).toBe('Back to Alpha Studio');
    expect(latestDetailProps?.externalPreview?.sourceClientId).toBe('claude-code');
    expect(latestDetailProps?.externalPreview?.hasLibraryConflict).toBe(true);
    expect(latestDetailProps?.externalPreview?.librarySkillId).toBe('skill-repo-1');
    expect(latestDetailProps?.externalPreview?.librarySkillNote).toBe('repo-fork');

    await act(async () => {
      latestDetailProps?.externalPreview?.onBack();
    });
    expect(onBackToProject).toHaveBeenCalledWith('proj-alpha');

    // Deep link with subTab: 'local' switches directly to Local Skills
    await view.render({
      onBackToProject,
      navigationRequest: {
        nonce: 8,
        subTab: 'local',
      },
    });
    expect(findByAttr(view.host, 'data-testid', 'local-skills-view')).not.toBeNull();
    expect(findByAttr(view.host, 'data-skills-tab', 'local')?.getAttribute('aria-selected')).toBe(
      'true',
    );

    // Korean locale: backLabel uses localized common.back
    cleanup?.();
    cleanup = null;
    const koView = mountPage({}, 'ko');
    await koView.render();
    await act(async () => {
      findByAttr(koView.host, 'data-testid', 'library-open-skill')?.click();
    });
    expect(latestDetailProps?.backLabel).toBe(koBundle.messages['common.back']);
  });

  it('keeps LocalSkillsView mounted across tab switches and suppresses trailing SSE echoes after local writes', async () => {
    vi.useFakeTimers();
    const listeners = new Set<(event: GatewayEvent) => void>();
    const onSubscribeGatewayEvent: NonNullable<SkillsPageProps['onSubscribeGatewayEvent']> = (
      listener,
    ) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const emit = (event: GatewayEvent) =>
      act(async () => {
        for (const listener of listeners) listener(event);
      });
    const view = mountPage({ onSubscribeGatewayEvent });
    await view.render();

    const libTick = () =>
      findByAttr(view.host, 'data-testid', 'skills-library-view')?.getAttribute('data-refresh');
    const localTick = () =>
      findByAttr(view.host, 'data-testid', 'local-skills-view')?.getAttribute('data-refresh');

    // Local pane stays unmounted before first visit, then mounts once across Library <-> Local switches
    expect(findByAttr(view.host, 'data-testid', 'local-skills-view')).toBeNull();
    await act(async () => findByAttr(view.host, 'data-skills-tab', 'local')?.click());
    expect(localMountCount).toBe(1);
    expect(
      findByAttr(view.host, 'data-skills-pane', 'local')?.getAttribute('aria-hidden'),
    ).toBeNull();
    await act(async () => findByAttr(view.host, 'data-skills-tab', 'library')?.click());
    expect(findByAttr(view.host, 'data-skills-pane', 'local')?.getAttribute('aria-hidden')).toBe(
      'true',
    );
    expect(
      findByAttr(view.host, 'data-testid', 'local-skills-view')?.getAttribute('data-active'),
    ).toBe('false');
    await act(async () => findByAttr(view.host, 'data-skills-tab', 'local')?.click());
    expect(localMountCount).toBe(1);
    expect(
      findByAttr(view.host, 'data-skills-pane', 'local')?.getAttribute('aria-hidden'),
    ).toBeNull();

    // Self-reloaded Local mutation updates Library once, leaves Local unchanged, and suppresses one trailing SSE echo
    await act(async () => {
      latestLocalProps?.onSkillsChanged?.();
    });
    expect(libTick()).toBe('1');
    expect(localTick()).toBe('0');
    await emit({ type: 'skills_changed', ts: 10 });
    await act(async () => vi.advanceTimersByTimeAsync(60));
    expect(libTick()).toBe('1');
    expect(localTick()).toBe('0');

    // Subsequent external event reloads both panes once echo suppression was consumed
    await emit({ type: 'skills_changed', ts: 11 });
    await act(async () => vi.advanceTimersByTimeAsync(60));
    expect(libTick()).toBe('2');
    expect(localTick()).toBe('1');

    // Modal import suppresses one late SSE echo after its 50ms reload, then still accepts later events
    await act(async () => findByAttr(view.host, 'data-skills-add-btn', 'true')?.click());
    await act(async () => importedFn?.());
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(libTick()).toBe('3');
    await emit({ type: 'skills_changed', ts: 12 });
    await act(async () => vi.advanceTimersByTimeAsync(60));
    expect(libTick()).toBe('3');

    await emit({ type: 'skills_changed', ts: 13 });
    await act(async () => vi.advanceTimersByTimeAsync(60));
    expect(libTick()).toBe('4');
  });

  it('wires writeExternalSkillFile, clears cache, forwards external dirty state, and locks height overflow', async () => {
    const updatedMd = '---\nname: Grill Me\ndescription: Updated external desc\n---\n\nBody';
    const writeSpy = vi.spyOn(skillsApi, 'writeExternalSkillFile').mockResolvedValue({
      relPath: 'SKILL.md',
      isBinary: false,
      isTooLarge: false,
      sizeBytes: updatedMd.length,
      contentHash: 'h-ext-2',
      text: updatedMd,
    });
    const onDirtyChange = vi.fn();
    writePageCache('skills:local:clients', { clients: [] });
    const view = mountPage({ onDirtyChange });
    await view.render();

    const rootEl = view.host.findFirst((el) => el !== view.host && el.tagName === 'DIV');
    expect(rootEl?.className).toContain('overflow-hidden');
    expect(rootEl?.className).toContain('h-full');
    await act(async () => findByAttr(view.host, 'data-skills-tab', 'local')?.click());
    await act(async () => {
      latestLocalProps?.onOpenExternalPreview?.({
        dirPath: '/mock/.claude/skills/grill-me',
        dirName: 'grill-me',
        description: 'Initial desc',
        sourceName: 'Claude Code',
        sourceClientId: 'claude-code',
      });
    });

    expect(findByAttr(view.host, 'data-testid', 'skill-detail-external')).not.toBeNull();
    latestDetailProps?.onDirtyChange?.(true);
    await view.render({ onDirtyChange });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    await act(async () => {
      await latestDetailProps?.onSaveExternalFile?.(
        '/mock/.claude/skills/grill-me',
        'SKILL.md',
        updatedMd,
      );
    });
    expect(writeSpy).toHaveBeenCalledWith('/mock/.claude/skills/grill-me', 'SKILL.md', updatedMd);
    expect(readPageCache('skills:local:clients')).toBeUndefined();
    expect(latestDetailProps?.externalPreview?.description).toBe('Updated external desc');

    await act(async () => {
      latestDetailProps?.externalPreview?.onBack();
    });
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });
});
