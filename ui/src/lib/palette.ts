/**
 * Shared route color and project badge palette utilities
 */

import { translate } from '@/lib/locale-store';
import type { MessageKey } from '@/locales/types';

export interface RouteColorFamily {
  // Color family identifier
  id: string;
  // Localized color family label
  readonly label: string;
  // Four shades from dark to light
  steps: readonly [string, string, string, string];
}

function makeColorFamily(
  id: string,
  labelKey: MessageKey,
  steps: readonly [string, string, string, string],
): RouteColorFamily {
  return {
    id,
    get label() {
      return translate(labelKey);
    },
    steps,
  };
}

/** Standard 12-family x 4-shade route color palette. */
export const ROUTE_COLOR_FAMILIES: readonly RouteColorFamily[] = [
  makeColorFamily('orange', 'projects.color.orange', ['#D36E09', '#F58514', '#F79E45', '#F9BA7B']),
  makeColorFamily('yellow', 'projects.color.yellow', ['#D6AC05', '#F9CA10', '#FAD542', '#FCE179']),
  makeColorFamily('lime', 'projects.color.lime', ['#8AB526', '#A4D435', '#B7DD5F', '#CCE78D']),
  makeColorFamily('green', 'projects.color.green', ['#2CAF42', '#3BCE54', '#64D877', '#91E39F']),
  makeColorFamily('teal', 'projects.color.teal', ['#2EAD94', '#3ECCAF', '#66D6C0', '#92E2D2']),
  makeColorFamily('cyan', 'projects.color.cyan', ['#16A8C5', '#23C6E7', '#51D2EC', '#83DFF1']),
  makeColorFamily('blue', 'projects.color.blue', ['#105ECB', '#1D73ED', '#4C90F0', '#80B0F5']),
  makeColorFamily('indigo', 'projects.color.indigo', ['#3226B5', '#4235D4', '#6A5FDD', '#958DE7']),
  makeColorFamily('purple', 'projects.color.purple', ['#792AB2', '#9139D0', '#A862DA', '#C18FE5']),
  makeColorFamily('pink', 'projects.color.pink', ['#C01B6E', '#E02985', '#E7559E', '#EE87BA']),
  makeColorFamily('brown', 'projects.color.brown', ['#9F653C', '#BC7B4E', '#CA9772', '#D9B59B']),
  makeColorFamily('gray', 'projects.color.gray', ['#52525B', '#71717A', '#A1A1AA', '#D4D4D8']),
];

/** Default project accent color */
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

/** Validate a 6-digit hex color string */
export function isHexColor(value: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(value.trim());
}

/** Normalize a color tag to uppercase hex */
export function normalizePickerColorHex(color: string | null | undefined): string {
  const raw = (color || '').trim();
  if (isHexColor(raw)) {
    return raw.toUpperCase();
  }
  return DEFAULT_ROUTE_COLOR_HEX;
}

/** Check whether a color belongs to the preset tonal ramp */
export function isPresetRouteColor(hex: string): boolean {
  return ALL_PRESET_HEX_SET.has(hex.trim().toUpperCase());
}

/** Pick the next unused primary accent color from the top row */
export function nextAvailableRouteColor(usedColors: Array<string | null | undefined>): string {
  const usedPrimary = new Set<string>();
  for (const item of usedColors) {
    if (!item) continue;
    usedPrimary.add(normalizePickerColorHex(item));
  }
  // Rotate across the first 11 chromatic primary swatches first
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

/** Resolve hex color value for a token */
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

/** Resolve primary hex color value for a project */
export function resolveProjectColorHex(color: string | null | undefined): string {
  const raw = (color || '').trim().toLowerCase();
  if (isHexColor(raw)) {
    return raw;
  }
  return DEFAULT_ROUTE_COLOR_HEX;
}

export interface ProjectTagStyle {
  // Primary color value
  hex: string;
  // Soft tinted background color
  backgroundColor: string;
  // Border color
  borderColor: string;
  // Readable foreground text color
  color: string;
  // Highlighted background color
  activeBackgroundColor: string;
  // Highlighted border color
  activeBorderColor: string;
}

/** Generate readable project badge colors for light and dark themes */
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

/** Compute a stable color for an upstream service node */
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

/** Append a two-digit alpha hex suffix to #RRGGBB */
export function withHexAlpha(hex: string, alphaHex: string): string {
  const clean = hex.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(clean)) {
    return `${clean}${alphaHex}`;
  }
  return clean;
}

/** Parse a 6-digit hex color into an RGB tuple */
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

/** Convert RGB components to an uppercase hex color string */
export function rgbToHex(r: number, g: number, b: number): string {
  const toByte = (n: number) =>
    Math.max(0, Math.min(255, Math.round(Number.isFinite(n) ? n : 0)))
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

/** Determine whether a background requires light or dark foreground icons */
export function isLightHexSurface(hex: string): boolean {
  const { r, g, b } = hexToRgb(hex);
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq >= 175;
}

/** Generate a two-character uppercase monogram badge */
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
