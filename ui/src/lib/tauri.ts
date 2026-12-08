/**
 * Tauri 2 desktop runtime bridge
 * Relies on `withGlobalTauri: true` in tauri.conf.json and window capabilities
 * Degrades safely to no-ops in standard browser environments
 */

import { translate } from '@/lib/locale-store';

interface TauriWindowHandle {
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  close: () => Promise<void>;
  isMaximized: () => Promise<boolean>;
  startDragging: () => Promise<void>;
  onResized?: (cb: () => void) => Promise<() => void>;
}

interface GlobalTauriApi {
  core?: {
    invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  };
  event?: {
    listen: <T = unknown>(
      event: string,
      handler: (event: { payload: T }) => void,
    ) => Promise<() => void>;
  };
  window?: {
    getCurrentWindow: () => TauriWindowHandle;
  };
}

export interface AppUpdateCheckResult {
  // Current application version
  currentVersion: string;
  // Latest remote version
  latestVersion: string;
  // Whether an upgradeable version is available
  hasUpdate: boolean;
  // Remote release notes summary
  notes?: string | null;
  // Remote release publication date
  pubDate?: string | null;
  // Estimated installer size in bytes
  downloadSize?: number | null;
  // Whether in-app installation is supported
  canAutoInstall: boolean;
  // External URL to the matching release page
  releaseUrl: string;
}

export interface UpdateDownloadProgress {
  // Downloaded byte count
  downloaded: number;
  // Total byte count
  total?: number | null;
  // Download completion percentage
  percent?: number | null;
}

export interface SystemFontOption {
  // Canonical CSS font family name
  family: string;
  // Preferred localized display name
  label: string;
  // Whether this is a Chinese or East Asian font
  isCjk: boolean;
}

/** Controlled Tauri IPC command signature table matching main.rs and capabilities/default.json */
export interface TauriMainWindowCommandMap {
  get_desktop_admin_token: { args: undefined; result: string | null };
  check_app_update: { args: undefined; result: AppUpdateCheckResult };
  download_app_update: { args: undefined; result: number };
  install_downloaded_update: { args: undefined; result: undefined };
  open_external_url: { args: { url: string }; result: undefined };
  list_system_fonts: { args: undefined; result: SystemFontOption[] };
  pick_directory: { args: { initialDir?: string }; result: string | null };
  pick_compose_files: { args: { initialDir?: string }; result: string[] };
  refresh_desktop_locale: { args: undefined; result: string };
  'plugin:window|minimize': { args: { label: 'main' }; result: undefined };
  'plugin:window|toggle_maximize': { args: { label: 'main' }; result: undefined };
  'plugin:window|is_maximized': { args: { label: 'main' }; result: boolean };
  'plugin:window|close': { args: { label: 'main' }; result: undefined };
}

export type TauriMainWindowCommand = keyof TauriMainWindowCommandMap;

export const TAURI_MAIN_WINDOW_CUSTOM_COMMANDS = [
  'get_desktop_admin_token',
  'check_app_update',
  'download_app_update',
  'install_downloaded_update',
  'open_external_url',
  'list_system_fonts',
  'pick_directory',
  'pick_compose_files',
  'refresh_desktop_locale',
] as const;

type TauriCommandInvokeArgs<K extends TauriMainWindowCommand> =
  TauriMainWindowCommandMap[K]['args'] extends undefined
    ? []
    : [args: TauriMainWindowCommandMap[K]['args']];

const ALLOWED_EXTERNAL_PREFIX = 'https://github.com/lumeyore/zevan';
const UPDATE_PROGRESS_EVENT = 'zevan://update-download-progress';

type UpdateCheckListener = (result: AppUpdateCheckResult) => void;

let cachedUpdateCheck: AppUpdateCheckResult | null = null;
let inFlightUpdateCheck: Promise<AppUpdateCheckResult> | null = null;
let autoCheckStarted = false;
const updateCheckListeners = new Set<UpdateCheckListener>();
let cachedSystemFonts: SystemFontOption[] | null = null;
let inFlightSystemFonts: Promise<SystemFontOption[] | null> | null = null;
let inFlightDesktopAdminToken: Promise<string | null> | null = null;

declare global {
  interface Window {
    __TAURI__?: GlobalTauriApi;
    __TAURI_INTERNALS__?: {
      invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    };
  }
}

export function isTauriDesktop(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
}

function getTauriWindow(): TauriWindowHandle | null {
  if (!isTauriDesktop()) return null;
  try {
    return window.__TAURI__?.window?.getCurrentWindow() ?? null;
  } catch {
    return null;
  }
}

async function invokeTauri<K extends TauriMainWindowCommand>(
  cmd: K,
  ...rest: TauriCommandInvokeArgs<K>
): Promise<TauriMainWindowCommandMap[K]['result'] | null> {
  if (!isTauriDesktop()) return null;
  const invoker = window.__TAURI__?.core?.invoke ?? window.__TAURI_INTERNALS__?.invoke;
  if (!invoker) return null;
  try {
    const args = rest[0] as Record<string, unknown> | undefined;
    return await invoker<TauriMainWindowCommandMap[K]['result']>(cmd, args);
  } catch {
    return null;
  }
}

export async function minimizeDesktopWindow(): Promise<void> {
  const win = getTauriWindow();
  if (win) {
    await win.minimize();
    return;
  }
  await invokeTauri('plugin:window|minimize', { label: 'main' });
}

export async function toggleMaximizeDesktopWindow(): Promise<boolean> {
  const win = getTauriWindow();
  if (win) {
    await win.toggleMaximize();
    return win.isMaximized();
  }
  await invokeTauri('plugin:window|toggle_maximize', { label: 'main' });
  const max = await invokeTauri('plugin:window|is_maximized', { label: 'main' });
  return Boolean(max);
}

export async function closeDesktopWindow(): Promise<void> {
  const win = getTauriWindow();
  if (win) {
    await win.close();
    return;
  }
  await invokeTauri('plugin:window|close', { label: 'main' });
}

export async function isDesktopWindowMaximized(): Promise<boolean> {
  const win = getTauriWindow();
  if (win) {
    try {
      return await win.isMaximized();
    } catch {
      return false;
    }
  }
  const max = await invokeTauri('plugin:window|is_maximized', { label: 'main' });
  return Boolean(max);
}

export function subscribeDesktopWindowResize(onChange: (maximized: boolean) => void): () => void {
  if (!isTauriDesktop()) return () => {};
  let disposed = false;
  let unlisten: (() => void) | null = null;

  const sync = async () => {
    const maximized = await isDesktopWindowMaximized();
    if (!disposed) onChange(maximized);
  };

  void sync();

  const win = getTauriWindow();
  if (win?.onResized) {
    void win
      .onResized(() => {
        void sync();
      })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});
  }

  const onBrowserResize = () => {
    void sync();
  };
  window.addEventListener('resize', onBrowserResize);

  return () => {
    disposed = true;
    window.removeEventListener('resize', onBrowserResize);
    if (unlisten) unlisten();
  };
}

/**
 * Fetch the active admin token from the running gateway via Tauri IPC
 * Concurrent callers share the in-flight request
 */
export async function fetchDesktopAdminToken(): Promise<string | null> {
  if (inFlightDesktopAdminToken) {
    return inFlightDesktopAdminToken;
  }
  const req = invokeTauri('get_desktop_admin_token')
    .then((token) => (typeof token === 'string' && token.trim() ? token.trim() : null))
    .finally(() => {
      if (inFlightDesktopAdminToken === req) {
        inFlightDesktopAdminToken = null;
      }
    });
  inFlightDesktopAdminToken = req;
  return req;
}

/** Strictly invoke a controlled desktop command and propagate errors */
async function invokeTauriStrict<K extends TauriMainWindowCommand>(
  cmd: K,
  ...rest: TauriCommandInvokeArgs<K>
): Promise<TauriMainWindowCommandMap[K]['result']> {
  if (!isTauriDesktop()) {
    throw new Error(translate('common.tauriNotDesktop'));
  }
  const invoker = window.__TAURI__?.core?.invoke ?? window.__TAURI_INTERNALS__?.invoke;
  if (!invoker) {
    throw new Error(translate('common.tauriBridgeUnavailable'));
  }
  const args = rest[0] as Record<string, unknown> | undefined;
  return invoker<TauriMainWindowCommandMap[K]['result']>(cmd, args);
}

/** Read the cached result from the most recent update check */
export function getCachedAppUpdateCheck(): AppUpdateCheckResult | null {
  return cachedUpdateCheck;
}

/** Check whether the automatic silent update check ran this session */
export function hasAutoCheckedAppUpdate(): boolean {
  return autoCheckStarted;
}

/** Mark the automatic silent update check as triggered for this session */
export function markAutoCheckedAppUpdate(): void {
  autoCheckStarted = true;
}

/** Subscribe to update check result broadcasts */
export function subscribeAppUpdateCheck(listener: UpdateCheckListener): () => void {
  updateCheckListeners.add(listener);
  return () => {
    updateCheckListeners.delete(listener);
  };
}

/** Validate allowlisted external URLs for browser fallback */
function isAllowedExternalUrl(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed === ALLOWED_EXTERNAL_PREFIX || trimmed.startsWith(`${ALLOWED_EXTERNAL_PREFIX}/`);
}

/** Check for desktop application updates */
export async function checkAppUpdate(): Promise<AppUpdateCheckResult> {
  if (inFlightUpdateCheck) {
    return inFlightUpdateCheck;
  }
  const promise = invokeTauriStrict('check_app_update')
    .then((res) => {
      cachedUpdateCheck = res;
      for (const listener of updateCheckListeners) {
        listener(res);
      }
      return res;
    })
    .finally(() => {
      inFlightUpdateCheck = null;
    });
  inFlightUpdateCheck = promise;
  return promise;
}

/** Download and verify the pending update package */
export async function downloadAppUpdate(): Promise<number> {
  return invokeTauriStrict('download_app_update');
}

/** Stop the gateway and install the downloaded update package */
export async function installDownloadedUpdate(): Promise<void> {
  await invokeTauriStrict('install_downloaded_update');
}

/** Open an allowlisted official repository external link */
export async function openExternalUrl(url: string): Promise<void> {
  if (isTauriDesktop()) {
    await invokeTauriStrict('open_external_url', { url });
    return;
  }
  if (!isAllowedExternalUrl(url)) {
    throw new Error(translate('common.tauriExternalUrlDenied'));
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** Clear desktop font cache for unit tests */
export function resetDesktopSystemFontsCacheForTests(): void {
  cachedSystemFonts = null;
  inFlightSystemFonts = null;
}

/** Read installed system fonts from the desktop runtime */
export async function listDesktopSystemFonts(): Promise<SystemFontOption[] | null> {
  if (!isTauriDesktop()) return null;
  if (cachedSystemFonts) return cachedSystemFonts;
  if (inFlightSystemFonts) return inFlightSystemFonts;

  const promise = invokeTauri('list_system_fonts')
    .then((res) => {
      if (Array.isArray(res)) {
        cachedSystemFonts = res;
        return res;
      }
      return null;
    })
    .finally(() => {
      inFlightSystemFonts = null;
    });
  inFlightSystemFonts = promise;
  return promise;
}

/** Open the native desktop folder picker */
export async function pickProjectDirectory(initialDir?: string): Promise<string | null> {
  if (!isTauriDesktop()) return null;
  const trimmed = initialDir?.trim();
  const picked = await invokeTauri('pick_directory', {
    initialDir: trimmed || undefined,
  });
  return typeof picked === 'string' && picked.trim().length > 0 ? picked : null;
}

/** Open the native desktop multi-file picker for Docker Compose files */
export async function pickComposeFiles(initialDir?: string): Promise<string[]> {
  if (!isTauriDesktop()) return [];
  const trimmed = initialDir?.trim();
  const picked = await invokeTauri('pick_compose_files', {
    initialDir: trimmed || undefined,
  });
  return Array.isArray(picked)
    ? picked.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

/** Refreshes tray menu labels and window titles immediately after a language switch. */
export async function refreshDesktopLocale(): Promise<string | null> {
  return invokeTauri('refresh_desktop_locale');
}

/** Subscribe to update download progress events */
export function subscribeUpdateDownloadProgress(
  onProgress: (progress: UpdateDownloadProgress) => void,
): () => void {
  const listen = window.__TAURI__?.event?.listen;
  if (!isTauriDesktop() || !listen) {
    return () => {};
  }
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void listen<UpdateDownloadProgress>(UPDATE_PROGRESS_EVENT, (ev) => {
    if (!disposed && ev.payload) {
      onProgress(ev.payload);
    }
  })
    .then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    })
    .catch(() => {});

  return () => {
    disposed = true;
    if (unlisten) unlisten();
  };
}
