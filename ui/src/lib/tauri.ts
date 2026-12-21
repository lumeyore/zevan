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

export interface CliPathStatus {
  binaryFound: boolean;
  binaryPath: string | null;
  inPath: boolean;
}

export interface WindowBackdropSupport {
  nativeAcrylic: boolean;
  backdrop: 'mica_alt' | 'mica' | 'none';
}

/** Controlled Tauri IPC command signature table matching main.rs and capabilities/default.json */
export interface TauriMainWindowCommandMap {
  get_desktop_admin_token: { args: undefined; result: string | null };
  check_app_update: { args: undefined; result: AppUpdateCheckResult };
  download_app_update: { args: undefined; result: number };
  install_downloaded_update: { args: undefined; result: undefined };
  open_external_url: { args: { url: string }; result: undefined };
  open_web_url: { args: { url: string }; result: undefined };
  list_system_fonts: { args: undefined; result: SystemFontOption[] };
  pick_directory: { args: { initialDir?: string }; result: string | null };
  pick_compose_files: { args: { initialDir?: string }; result: string[] };
  pick_skill_archive: { args: { initialDir?: string }; result: string | null };
  open_skill_path: { args: { path: string }; result: string };
  reveal_directory: { args: { path: string }; result: string };
  refresh_desktop_locale: { args: undefined; result: string };
  get_cli_path_status: { args: undefined; result: CliPathStatus };
  install_cli_to_path: { args: undefined; result: CliPathStatus };
  uninstall_cli_from_path: { args: undefined; result: CliPathStatus };
  notify_main_window_ready: { args: undefined; result: undefined };
  set_desktop_theme_mode: { args: { mode: string }; result: undefined };
  set_window_theme_appearance: { args: { dark: boolean }; result: undefined };
  get_window_backdrop_support: { args: undefined; result: WindowBackdropSupport };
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
  'open_web_url',
  'list_system_fonts',
  'pick_directory',
  'pick_compose_files',
  'pick_skill_archive',
  'open_skill_path',
  'reveal_directory',
  'refresh_desktop_locale',
  'get_cli_path_status',
  'install_cli_to_path',
  'uninstall_cli_from_path',
  'notify_main_window_ready',
  'set_desktop_theme_mode',
  'set_window_theme_appearance',
  'get_window_backdrop_support',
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
let mainWindowReadyNotified = false;

declare global {
  interface Window {
    __ZEVAN_NATIVE_ACRYLIC__?: boolean;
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

function getTauriInvoker() {
  if (!isTauriDesktop()) return null;
  return window.__TAURI__?.core?.invoke ?? window.__TAURI_INTERNALS__?.invoke ?? null;
}

async function invokeTauri<K extends TauriMainWindowCommand>(
  cmd: K,
  ...rest: TauriCommandInvokeArgs<K>
): Promise<TauriMainWindowCommandMap[K]['result'] | null> {
  const invoker = getTauriInvoker();
  if (!invoker) return null;
  try {
    return await invoker<TauriMainWindowCommandMap[K]['result']>(
      cmd,
      rest[0] as Record<string, unknown> | undefined,
    );
  } catch {
    return null;
  }
}

export async function minimizeDesktopWindow(): Promise<void> {
  const win = getTauriWindow();
  await (win ? win.minimize() : invokeTauri('plugin:window|minimize', { label: 'main' }));
}

export async function toggleMaximizeDesktopWindow(): Promise<boolean> {
  const win = getTauriWindow();
  if (win) {
    await win.toggleMaximize();
    return win.isMaximized();
  }
  await invokeTauri('plugin:window|toggle_maximize', { label: 'main' });
  return Boolean(await invokeTauri('plugin:window|is_maximized', { label: 'main' }));
}

export async function closeDesktopWindow(): Promise<void> {
  const win = getTauriWindow();
  await (win ? win.close() : invokeTauri('plugin:window|close', { label: 'main' }));
}

export async function isDesktopWindowMaximized(): Promise<boolean> {
  const win = getTauriWindow();
  if (win) {
    return win.isMaximized().catch(() => false);
  }
  return Boolean(await invokeTauri('plugin:window|is_maximized', { label: 'main' }));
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
  if (!isTauriDesktop()) throw new Error(translate('common.tauriNotDesktop'));
  const invoker = getTauriInvoker();
  if (!invoker) throw new Error(translate('common.tauriBridgeUnavailable'));
  return rest.length > 0
    ? invoker<TauriMainWindowCommandMap[K]['result']>(
        cmd,
        rest[0] as Record<string, unknown> | undefined,
      )
    : invoker<TauriMainWindowCommandMap[K]['result']>(cmd);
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

export { hasUnsafeWebUrlChars, openWebUrl, sanitizeWebUrl } from './git-url';

export async function launchDesktopBrowserUrl(
  cmd: 'open_external_url' | 'open_web_url',
  url: string,
): Promise<void> {
  if (isTauriDesktop()) {
    await invokeTauriStrict(cmd, { url });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** Open an allowlisted official repository external link */
export async function openExternalUrl(url: string): Promise<void> {
  if (!isTauriDesktop() && !isAllowedExternalUrl(url)) {
    throw new Error(translate('common.tauriExternalUrlDenied'));
  }
  await launchDesktopBrowserUrl('open_external_url', url);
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

async function pickDesktopPath(
  cmd: 'pick_directory' | 'pick_skill_archive',
  initialDir?: string,
): Promise<string | null> {
  if (!isTauriDesktop()) return null;
  const trimmed = initialDir?.trim();
  const picked = await invokeTauri(cmd, { initialDir: trimmed || undefined });
  return typeof picked === 'string' && picked.trim().length > 0 ? picked : null;
}

async function openDesktopFsPath(
  cmd: 'open_skill_path' | 'reveal_directory',
  path: string,
): Promise<string | null> {
  const trimmed = path.trim();
  if (!trimmed || !isTauriDesktop()) return null;
  return invokeTauriStrict(cmd, { path: trimmed });
}

/** Open the native desktop folder picker */
export function pickProjectDirectory(initialDir?: string): Promise<string | null> {
  return pickDesktopPath('pick_directory', initialDir);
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

/** Open the native desktop picker for a `.zip` or `.skill` archive, returning null outside desktop */
export function pickSkillArchive(initialDir?: string): Promise<string | null> {
  return pickDesktopPath('pick_skill_archive', initialDir);
}

/** Open a skill or client directory in the OS file manager, returning null outside desktop */
export function openSkillPath(path: string): Promise<string | null> {
  return openDesktopFsPath('open_skill_path', path);
}

/** Reveal any directory or its existing parent in the OS file manager, returning null outside desktop */
export function revealDirectory(path: string): Promise<string | null> {
  return openDesktopFsPath('reveal_directory', path);
}

/** Refreshes tray menu labels and window titles immediately after a language switch. */
export async function refreshDesktopLocale(): Promise<string | null> {
  return invokeTauri('refresh_desktop_locale');
}

/** Query whether bundled zevan CLI binary is present and registered on user PATH */
export function getCliPathStatus(): Promise<CliPathStatus> {
  return invokeTauriStrict('get_cli_path_status');
}

/** Register bundled zevan CLI binary on current user PATH without admin privileges */
export function installCliToPath(): Promise<CliPathStatus> {
  return invokeTauriStrict('install_cli_to_path');
}

/** Remove zevan CLI binary directory from current user PATH */
export function uninstallCliFromPath(): Promise<CliPathStatus> {
  return invokeTauriStrict('uninstall_cli_from_path');
}

/** Notifies the desktop shell that the main window has committed its first painted frame. */
export async function notifyMainWindowReady(): Promise<void> {
  await invokeTauri('notify_main_window_ready');
}

/** Persists the active theme mode in the desktop shell and syncs native window backdrop polarity. */
export async function syncDesktopThemeMode(mode: 'system' | 'light' | 'dark'): Promise<void> {
  await invokeTauri('set_desktop_theme_mode', { mode });
}

/** Safely syncs resolved light/dark appearance with desktop DWM dark mode when supported */
export async function syncWindowThemeAppearance(resolved: 'light' | 'dark'): Promise<void> {
  await invokeTauri('set_window_theme_appearance', { dark: resolved === 'dark' });
}

/** Queries whether Windows 11 native DWM acrylic backdrop is currently active on the main window */
export async function getWindowBackdropSupport(): Promise<WindowBackdropSupport | null> {
  return invokeTauri('get_window_backdrop_support');
}

/** Resets the one-shot first-frame ready guard for unit tests. */
export function resetMainWindowReadyForTests(): void {
  mainWindowReadyNotified = false;
}

const HIDDEN_READY_FALLBACK_MS = 32;

/** Schedules the one-shot desktop main-window reveal after two frames, racing a short timer when hidden */
export function scheduleMainWindowReady(): () => void {
  if (mainWindowReadyNotified || !isTauriDesktop()) return () => {};
  let dead = false;
  let id1: number | null = null;
  let id2: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  const cleanup = () => {
    if (id1 !== null) {
      window.cancelAnimationFrame?.(id1);
      id1 = null;
    }
    if (id2 !== null) {
      window.cancelAnimationFrame?.(id2);
      id2 = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };
  const fire = () => {
    if (dead || mainWindowReadyNotified) return;
    mainWindowReadyNotified = true;
    cleanup();
    void invokeTauri('notify_main_window_ready');
  };
  const raf = window.requestAnimationFrame;
  if (typeof raf !== 'function') {
    fire();
    return () => {
      dead = true;
    };
  }
  if (
    typeof document !== 'undefined' &&
    (document.hidden || document.visibilityState === 'hidden')
  ) {
    timerId = setTimeout(fire, HIDDEN_READY_FALLBACK_MS);
  }
  id1 = raf(() => {
    id1 = null;
    if (!dead) {
      id2 = raf(() => {
        id2 = null;
        fire();
      });
    }
  });
  return () => {
    dead = true;
    cleanup();
  };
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
