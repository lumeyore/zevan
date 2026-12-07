/**
 * Tauri 2 桌面运行时桥接层
 * 依赖 tauri.conf.json 中的 `withGlobalTauri: true` 与 capabilities 窗口权限
 * 普通浏览器环境下安全降级为无操作
 */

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
  // 当前应用版本号
  currentVersion: string;
  // 远端最新版本号
  latestVersion: string;
  // 是否存在可升级版本
  hasUpdate: boolean;
  // 远端更新摘要
  notes?: string | null;
  // 远端发布日期
  pubDate?: string | null;
  // 安装包预估字节数
  downloadSize?: number | null;
  // 是否支持应用内安装
  canAutoInstall: boolean;
  // 对应发行页外链
  releaseUrl: string;
}

export interface UpdateDownloadProgress {
  // 已下载字节数
  downloaded: number;
  // 总字节数
  total?: number | null;
  // 下载百分比进度
  percent?: number | null;
}

export interface SystemFontOption {
  // CSS 规范字体族名
  family: string;
  // 优先简体中文展示名称
  label: string;
  // 是否为中文或东亚字体
  isCjk: boolean;
}

/** 桌面主窗口受控 Tauri IPC 命令签名表，与 main.rs 与 capabilities/default.json 一一对应 */
export interface TauriMainWindowCommandMap {
  get_desktop_admin_token: { args: undefined; result: string | null };
  check_app_update: { args: undefined; result: AppUpdateCheckResult };
  download_app_update: { args: undefined; result: number };
  install_downloaded_update: { args: undefined; result: undefined };
  open_external_url: { args: { url: string }; result: undefined };
  list_system_fonts: { args: undefined; result: SystemFontOption[] };
  pick_directory: { args: { initialDir?: string }; result: string | null };
  pick_compose_files: { args: { initialDir?: string }; result: string[] };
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
 * 通过 Tauri IPC 获取运行中网关的有效管理令牌
 * 并发调用共享在途请求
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

/** 严格调用桌面端受控命令并透传错误 */
async function invokeTauriStrict<K extends TauriMainWindowCommand>(
  cmd: K,
  ...rest: TauriCommandInvokeArgs<K>
): Promise<TauriMainWindowCommandMap[K]['result']> {
  if (!isTauriDesktop()) {
    throw new Error('当前环境不是 Zevan 桌面端');
  }
  const invoker = window.__TAURI__?.core?.invoke ?? window.__TAURI_INTERNALS__?.invoke;
  if (!invoker) {
    throw new Error('桌面端桥接通道不可用');
  }
  const args = rest[0] as Record<string, unknown> | undefined;
  return invoker<TauriMainWindowCommandMap[K]['result']>(cmd, args);
}

/** 读取已缓存的最近一次更新检查结果 */
export function getCachedAppUpdateCheck(): AppUpdateCheckResult | null {
  return cachedUpdateCheck;
}

/** 查询本会话是否已执行自动静默检查 */
export function hasAutoCheckedAppUpdate(): boolean {
  return autoCheckStarted;
}

/** 标记本会话已触发自动静默检查 */
export function markAutoCheckedAppUpdate(): void {
  autoCheckStarted = true;
}

/** 订阅更新检查结果推送 */
export function subscribeAppUpdateCheck(listener: UpdateCheckListener): () => void {
  updateCheckListeners.add(listener);
  return () => {
    updateCheckListeners.delete(listener);
  };
}

/** 校验浏览器降级外链白名单 */
function isAllowedExternalUrl(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed === ALLOWED_EXTERNAL_PREFIX || trimmed.startsWith(`${ALLOWED_EXTERNAL_PREFIX}/`);
}

/** 检查桌面端应用更新 */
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

/** 下载并验签待安装更新包 */
export async function downloadAppUpdate(): Promise<number> {
  return invokeTauriStrict('download_app_update');
}

/** 停止网关并安装已下载更新包 */
export async function installDownloadedUpdate(): Promise<void> {
  await invokeTauriStrict('install_downloaded_update');
}

/** 打开官方仓库白名单外链 */
export async function openExternalUrl(url: string): Promise<void> {
  if (isTauriDesktop()) {
    await invokeTauriStrict('open_external_url', { url });
    return;
  }
  if (!isAllowedExternalUrl(url)) {
    throw new Error('仅允许访问 Zevan 官方仓库页面');
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** 清空桌面字体模块缓存供单元测试使用 */
export function resetDesktopSystemFontsCacheForTests(): void {
  cachedSystemFonts = null;
  inFlightSystemFonts = null;
}

/** 读取桌面端已安装的系统字体列表 */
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

/** 打开桌面端系统文件夹选择器 */
export async function pickProjectDirectory(initialDir?: string): Promise<string | null> {
  if (!isTauriDesktop()) return null;
  const trimmed = initialDir?.trim();
  const picked = await invokeTauri('pick_directory', {
    initialDir: trimmed || undefined,
  });
  return typeof picked === 'string' && picked.trim().length > 0 ? picked : null;
}

/** 打开桌面端系统文件选择器多选 Docker Compose 文件 */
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

/** 订阅更新包下载进度事件 */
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
