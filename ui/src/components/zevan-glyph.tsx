import { cn } from '@/lib/utils';

export type NavTab =
  | 'overview'
  | 'upstreams'
  | 'projects'
  | 'tokens'
  | 'import'
  | 'calls'
  | 'settings';

export type ZevanGlyphVariant = 'monochrome' | 'gloss' | 'adaptive';

// 64x64 坐标系下 D1 折光菱镜矢量路径
export const ZEVAN_GLYPH_PATHS = {
  stem: 'M13 17C13 14.8 14.8 13 17 13H23.5V51H17C14.8 51 13 49.2 13 47V17Z',
  upperWing: 'M28 13H47C49.2 13 51 14.8 51 17V23.5L36.5 38H28V13Z',
  lowerCorner: 'M51 30.5V47C51 49.2 49.2 51 47 51H30.5L51 30.5Z',
} as const;

export interface ZevanGlyphProps {
  // 图标附加类名
  className?: string;
  // 图标宽高尺寸
  size?: number | string;
  // 填充模式：monochrome 单色，gloss 暗瓷微光，adaptive 随深浅主题切换
  variant?: ZevanGlyphVariant;
}

/** 渲染折光菱镜品牌图形 */
export function ZevanGlyph({ className, size, variant = 'monochrome' }: ZevanGlyphProps) {
  const mainFill = variant === 'monochrome' ? 'currentColor' : '#ffffff';
  const accentFill = variant === 'monochrome' ? 'currentColor' : '#d4d6dc';
  const mainClass = variant === 'adaptive' ? 'fill-[#ffffff] dark:fill-[#111214]' : undefined;
  const accentClass = variant === 'adaptive' ? 'fill-[#d4d6dc] dark:fill-[#111214]' : undefined;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={cn(size === undefined && 'size-3.5', className)}
    >
      <path d={ZEVAN_GLYPH_PATHS.stem} fill={mainFill} className={mainClass} />
      <path d={ZEVAN_GLYPH_PATHS.upperWing} fill={mainFill} className={mainClass} />
      <path d={ZEVAN_GLYPH_PATHS.lowerCorner} fill={accentFill} className={accentClass} />
    </svg>
  );
}
