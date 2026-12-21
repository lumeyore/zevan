import { type ComponentProps, type ComponentType, createElement, lazy } from 'react';
import type { SettingsSectionId } from '@/components/settings/settings-nav';
import type { NavTab } from '@/components/zevan-glyph';
import type { ProjectDetailTab } from '@/lib/project-helpers';
import type { SkillsNavigationRequest } from '@/pages/skills-page';
import type { McpSubTab } from '@/pages/upstreams-page';

export type NavTarget = {
  tab: NavTab;
  projectId?: string;
  callId?: number | null;
  projectTab?: ProjectDetailTab;
  upstream?: { scope: string; name: string };
  upstreamsSubTab?: McpSubTab;
  settingsSection?: SettingsSectionId;
  skills?: Omit<SkillsNavigationRequest, 'nonce'>;
};

/** Build a type-stable lazy tab entry that renders synchronously once preloaded */
function createLazyEntry<P extends object>(loader: () => Promise<ComponentType<P>>) {
  let active: ComponentType<P> | null = null;
  let pending: Promise<{ default: ComponentType<P> }> | null = null;

  const load = () => {
    if (!pending) {
      pending = loader().then(
        (comp) => {
          if (!active) active = comp;
          return { default: comp };
        },
        (err) => {
          pending = null;
          throw err;
        },
      );
    }
    return pending;
  };

  const Lazy = lazy(load);
  return {
    render(props: ComponentProps<typeof Lazy>) {
      if (!active) active = Lazy;
      return createElement(active, props as P);
    },
    preload: () => load().then(() => undefined),
  };
}

export const upstreamsEntry = createLazyEntry(() =>
  import('@/pages/upstreams-page').then((m) => m.UpstreamsPage),
);
export const skillsEntry = createLazyEntry(() =>
  import('@/pages/skills-page').then((m) => m.SkillsPage),
);
export const projectsEntry = createLazyEntry(() =>
  import('@/pages/projects-page').then((m) => m.ProjectsPage),
);
export const tokensEntry = createLazyEntry(() =>
  import('@/pages/tokens-page').then((m) => m.TokensPage),
);
export const callsEntry = createLazyEntry(() =>
  import('@/pages/calls-page').then((m) => m.CallsPage),
);
export const settingsEntry = createLazyEntry(() =>
  import('@/pages/settings-page').then((m) => m.SettingsPage),
);
export const commandPaletteEntry = createLazyEntry(() =>
  import('@/components/app-command-palette').then((m) => m.AppCommandPalette),
);
export const adminTokenDialogEntry = createLazyEntry(() =>
  import('@/components/admin-token-dialog').then((m) => m.AdminTokenDialog),
);
export const confirmDialogEntry = createLazyEntry(() =>
  import('@/components/confirm-dialog').then((m) => m.ConfirmDialog),
);
export const infoTooltipEntry = createLazyEntry(() =>
  import('@/components/info-tooltip').then((m) => m.InfoTooltip),
);
export const skillBatchJobCardEntry = createLazyEntry(() =>
  import('@/components/skills/SkillBatchJobCard').then((m) => m.SkillBatchJobCard),
);

export const TAB_PRELOADERS: Partial<Record<NavTab, () => Promise<unknown>>> = {
  upstreams: upstreamsEntry.preload,
  skills: skillsEntry.preload,
  projects: projectsEntry.preload,
  tokens: tokensEntry.preload,
  calls: callsEntry.preload,
  settings: settingsEntry.preload,
};

const IDLE_PRELOAD_TIMEOUT_MS = 1200;
const IDLE_PRELOAD_FALLBACK_MS = 400;
const preloadedTabs = new Set<NavTab>();

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, options?: { timeout?: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
};

/** Idempotently preload a specific view chunk */
export function preloadTab(key: NavTab): void {
  const resolvedKey: NavTab = key === 'import' ? 'upstreams' : key;
  const loader = TAB_PRELOADERS[resolvedKey];
  if (!loader || preloadedTabs.has(resolvedKey)) return;
  preloadedTabs.add(resolvedKey);
  void loader().catch(() => {
    preloadedTabs.delete(resolvedKey);
  });
}

/** Idempotently preload the command palette chunk */
export function preloadCommandPalette(): void {
  void commandPaletteEntry.preload().catch(() => {});
}

/** Silently warm up remaining view chunks during idle time after initial mount settles */
export function scheduleIdleTabPreload(
  preload: (key: NavTab) => void = preloadTab,
  host: IdleWindow | undefined = typeof window !== 'undefined' ? (window as IdleWindow) : undefined,
): () => void {
  if (!host) return () => {};
  let cancelled = false;
  const run = () => {
    if (cancelled) return;
    for (const key of Object.keys(TAB_PRELOADERS) as NavTab[]) {
      preload(key);
    }
  };

  if (typeof host.requestIdleCallback === 'function') {
    const id = host.requestIdleCallback(run, { timeout: IDLE_PRELOAD_TIMEOUT_MS });
    return () => {
      cancelled = true;
      host.cancelIdleCallback?.(id);
    };
  }

  const timer = host.setTimeout(run, IDLE_PRELOAD_FALLBACK_MS);
  return () => {
    cancelled = true;
    host.clearTimeout(timer);
  };
}

/** Reset idempotent preload tracking state */
export function resetTabPreloadState(): void {
  preloadedTabs.clear();
}
