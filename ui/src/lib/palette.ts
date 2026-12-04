/**
 * 全站路由色标与项目标签配色工具
 */

export interface RouteColorFamily {
  // 色系标识
  id: string;
  // 色系名称
  label: string;
  // 由深到浅四阶色值
  steps: readonly [string, string, string, string];
}

/** 12 色系 × 4 阶标准路由色板 */
export const ROUTE_COLOR_FAMILIES: readonly RouteColorFamily[] = [
  { id: 'orange', label: '橙', steps: ['#D36E09', '#F58514', '#F79E45', '#F9BA7B'] },
  { id: 'yellow', label: '黄', steps: ['#D6AC05', '#F9CA10', '#FAD542', '#FCE179'] },
  { id: 'lime', label: '黄绿', steps: ['#8AB526', '#A4D435', '#B7DD5F', '#CCE78D'] },
  { id: 'green', label: '绿', steps: ['#2CAF42', '#3BCE54', '#64D877', '#91E39F'] },
  { id: 'teal', label: '青绿', steps: ['#2EAD94', '#3ECCAF', '#66D6C0', '#92E2D2'] },
  { id: 'cyan', label: '青', steps: ['#16A8C5', '#23C6E7', '#51D2EC', '#83DFF1'] },
  { id: 'blue', label: '蓝', steps: ['#105ECB', '#1D73ED', '#4C90F0', '#80B0F5'] },
  { id: 'indigo', label: '靛蓝', steps: ['#3226B5', '#4235D4', '#6A5FDD', '#958DE7'] },
  { id: 'purple', label: '紫', steps: ['#792AB2', '#9139D0', '#A862DA', '#C18FE5'] },
  { id: 'pink', label: '粉', steps: ['#C01B6E', '#E02985', '#E7559E', '#EE87BA'] },
  { id: 'brown', label: '棕', steps: ['#9F653C', '#BC7B4E', '#CA9772', '#D9B59B'] },
  { id: 'gray', label: '中性灰', steps: ['#52525B', '#71717A', '#A1A1AA', '#D4D4D8'] },
] as const;

/** 默认项目主色值 */
export const DEFAULT_ROUTE_COLOR_HEX = '#3226B5';

const ROUTE_PRIMARY_HEXES: readonly string[] = ROUTE_COLOR_FAMILIES.map((fam) => fam.steps[0]);

const ALL_PRESET_HEX_SET = new Set<string>(
  ROUTE_COLOR_FAMILIES.flatMap((fam) => fam.steps.map((s) => s.toUpperCase())),
);

const SERVER_HEX_CYCLE: readonly string[] = [
  '#2CAF42',
  '#792AB2',
  '#16A8C5',
  '#2EAD94',
  '#3226B5',
  '#D36E09',
  '#C01B6E',
];

function fnv1aHash(input: string): number {
  let hash = 2166136261;
  const norm = input.trim().toLowerCase();
  for (let i = 0; i < norm.length; i += 1) {
    hash ^= norm.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/** 校验六位十六进制颜色字符串 */
export function isHexColor(value: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(value.trim());
}

/** 归一化色标为大写十六进制色值 */
export function normalizePickerColorHex(color: string | null | undefined): string {
  const raw = (color || '').trim();
  if (isHexColor(raw)) {
    return raw.toUpperCase();
  }
  return DEFAULT_ROUTE_COLOR_HEX;
}

/** 判断颜色是否属于预设阶梯色 */
export function isPresetRouteColor(hex: string): boolean {
  return ALL_PRESET_HEX_SET.has(hex.trim().toUpperCase());
}

/** 挑选下一个未占用的首行主色 */
export function nextAvailableRouteColor(usedColors: Array<string | null | undefined>): string {
  const usedPrimary = new Set<string>();
  for (const item of usedColors) {
    if (!item) continue;
    usedPrimary.add(normalizePickerColorHex(item));
  }
  // 优先轮换前十一列彩色主色
  for (let i = 0; i < 11; i += 1) {
    if (!usedPrimary.has(ROUTE_PRIMARY_HEXES[i])) {
      return ROUTE_PRIMARY_HEXES[i];
    }
  }
  if (!usedPrimary.has(ROUTE_PRIMARY_HEXES[11])) {
    return ROUTE_PRIMARY_HEXES[11];
  }
  return ROUTE_PRIMARY_HEXES[usedColors.length % ROUTE_PRIMARY_HEXES.length];
}

/** 解析令牌十六进制色值 */
export function resolveTokenColorHex(
  color: string | null | undefined,
  fallbackSeed = 'default',
): string {
  const raw = (color || '').trim().toLowerCase();
  if (isHexColor(raw)) {
    return raw;
  }
  return ROUTE_PRIMARY_HEXES[fnv1aHash(fallbackSeed) % ROUTE_PRIMARY_HEXES.length];
}

/** 解析项目十六进制主色值 */
export function resolveProjectColorHex(color: string | null | undefined): string {
  const raw = (color || '').trim().toLowerCase();
  if (isHexColor(raw)) {
    return raw;
  }
  return DEFAULT_ROUTE_COLOR_HEX;
}

export interface ProjectTagStyle {
  // 主色值
  hex: string;
  // 浅染背景色
  backgroundColor: string;
  // 边框色
  borderColor: string;
  // 可读文字色
  color: string;
  // 高亮背景色
  activeBackgroundColor: string;
  // 高亮边框色
  activeBorderColor: string;
}

/** 生成项目徽章在亮暗双主题下的可读配色 */
export function resolveProjectTagStyle(
  color: string | null | undefined,
  isDark: boolean,
): ProjectTagStyle {
  const raw = (color || '').trim().toLowerCase();
  const hex = isHexColor(raw) ? raw : DEFAULT_ROUTE_COLOR_HEX;
  return {
    hex,
    backgroundColor: withHexAlpha(hex, isDark ? '24' : '14'),
    borderColor: withHexAlpha(hex, isDark ? '4d' : '38'),
    color: isDark
      ? `color-mix(in srgb, ${hex} 62%, #ffffff)`
      : `color-mix(in srgb, ${hex} 74%, #111214)`,
    activeBackgroundColor: withHexAlpha(hex, isDark ? '38' : '22'),
    activeBorderColor: withHexAlpha(hex, isDark ? '7a' : '5c'),
  };
}

/** 计算上游服务节点稳定色值 */
export function resolveServerColorHex(serverId: string): string {
  const lower = serverId.trim().toLowerCase();
  if (lower.includes('github') || lower.includes('git')) {
    return '#792AB2';
  }
  if (lower.includes('file') || lower.includes('fs')) {
    return '#16A8C5';
  }
  return SERVER_HEX_CYCLE[fnv1aHash(lower) % SERVER_HEX_CYCLE.length];
}

/** 为 #RRGGBB 附加两位透明度后缀 */
export function withHexAlpha(hex: string, alphaHex: string): string {
  const clean = hex.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(clean)) {
    return `${clean}${alphaHex}`;
  }
  return clean;
}

/** 解析六位十六进制颜色为 RGB 三元组 */
export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    return { r: 50, g: 38, b: 181 };
  }
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16),
  };
}

/** 转换 RGB 分量为大写十六进制色值 */
export function rgbToHex(r: number, g: number, b: number): string {
  const toByte = (n: number) =>
    Math.max(0, Math.min(255, Math.round(Number.isFinite(n) ? n : 0)))
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

/** 判断背景色上应使用亮色或暗色前景图标 */
export function isLightHexSurface(hex: string): boolean {
  const { r, g, b } = hexToRgb(hex);
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq >= 175;
}

/** 生成两字符大写缩写微标 */
export function buildNodeMonogram(name: string): string {
  const clean = name.trim();
  if (!clean) return 'MC';
  const words = clean.split(/[\s\-_./]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  if (clean.toLowerCase() === 'github') return 'GH';
  if (clean.toLowerCase() === 'filesystem') return 'FS';
  const chars = Array.from(clean);
  if (chars.length === 1) return chars[0].toUpperCase();
  return `${chars[0]}${chars[1]}`.toUpperCase();
}
