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

const ALLOWED_EXTERNAL_PREFIX = 'https://github.com/lumeyore/zevan';
const UPDATE_PROGRESS_EVENT = 'zevan://update-download-progress';

type UpdateCheckListener = (result: AppUpdateCheckResult) => void;

let cachedUpdateCheck: AppUpdateCheckResult | null = null;
let inFlightUpdateCheck: Promise<AppUpdateCheckResult> | null = null;
let autoCheckStarted = false;
const updateCheckListeners = new Set<UpdateCheckListener>();
let cachedSystemFonts: SystemFontOption[] | null = null;
let inFlightSystemFonts: Promise<SystemFontOption[] | null> | null = null;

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

async function invokeTauri<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T | null> {
  if (!isTauriDesktop()) return null;
  const invoker = window.__TAURI__?.core?.invoke ?? window.__TAURI_INTERNALS__?.invoke;
  if (!invoker) return null;
  try {
    return await invoker<T>(cmd, args);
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
  const max = await invokeTauri<boolean>('plugin:window|is_maximized', { label: 'main' });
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
  const max = await invokeTauri<boolean>('plugin:window|is_maximized', { label: 'main' });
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
 * 刷新页面或轮换令牌后静默续期管理令牌
 */
export async function fetchDesktopAdminToken(): Promise<string | null> {
  const token = await invokeTauri<string | null>('get_desktop_admin_token');
  return typeof token === 'string' && token.trim() ? token.trim() : null;
}

/** 严格调用桌面端受控命令并透传错误 */
async function invokeTauriStrict<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriDesktop()) {
    throw new Error('当前环境不是 Zevan 桌面端');
  }
  const invoker = window.__TAURI__?.core?.invoke ?? window.__TAURI_INTERNALS__?.invoke;
  if (!invoker) {
    throw new Error('桌面端桥接通道不可用');
  }
  return invoker<T>(cmd, args);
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
  const promise = invokeTauriStrict<AppUpdateCheckResult>('check_app_update')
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
  return invokeTauriStrict<number>('download_app_update');
}

/** 停止网关并安装已下载更新包 */
export async function installDownloadedUpdate(): Promise<void> {
  await invokeTauriStrict<void>('install_downloaded_update');
}

/** 打开官方仓库白名单外链 */
export async function openExternalUrl(url: string): Promise<void> {
  if (isTauriDesktop()) {
    await invokeTauriStrict<void>('open_external_url', { url });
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

  const promise = invokeTauri<SystemFontOption[]>('list_system_fonts')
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
  const picked = await invokeTauri<string | null>('pick_directory', {
    initialDir: trimmed || undefined,
  });
  return typeof picked === 'string' && picked.trim().length > 0 ? picked : null;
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
