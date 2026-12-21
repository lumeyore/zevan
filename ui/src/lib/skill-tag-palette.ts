import { hashSemanticSeed } from '@/lib/semantic-icon';
import { cn } from '@/lib/utils';

/** Calibrated 8-hue tone identifiers shared by all skill tags across the app */
export type SkillTagTone =
  | 'blue'
  | 'emerald'
  | 'violet'
  | 'amber'
  | 'red'
  | 'cyan'
  | 'orange'
  | 'pink';

/** Ordered list of the 8 exact skill tag tones */
export const SKILL_TAG_TONES: readonly SkillTagTone[] = [
  'blue',
  'emerald',
  'violet',
  'amber',
  'red',
  'cyan',
  'orange',
  'pink',
];

function normalizeTagKey(name: string): string {
  return name.trim().toLowerCase() || 'tag';
}

/** Deterministically maps a skill tag name to one of the 8 calibrated tones */
export function resolveSkillTagTone(name: string): SkillTagTone {
  const normalized = normalizeTagKey(name);
  return SKILL_TAG_TONES[hashSemanticSeed(normalized) % SKILL_TAG_TONES.length];
}

/** Returns the tone-scoped CSS variable class for a skill tag name */
export function getSkillTagToneClass(name: string): string {
  return `zv-tag-tone-${resolveSkillTagTone(name)}`;
}

/** Returns borderless flat pastel chip classes for cards, list rows, and detail headers */
export function getSkillTagChipClass(name: string, className?: string): string {
  return cn('zv-skill-tag border-transparent', getSkillTagToneClass(name), className);
}

/** Returns compact borderless 22px flat pill classes for popovers and picker lists */
export function getSkillTagPillClass(name: string, className?: string): string {
  return cn(
    'zv-skill-tag zv-skill-tag-pill border-transparent',
    getSkillTagToneClass(name),
    className,
  );
}

/** Returns paired 13%-tint idle / 100%-solid active filter chip classes (6px radius, 22px height) */
export function getSkillTagFilterChipClass(
  name: string,
  active: boolean,
  className?: string,
): string {
  return cn(
    'zv-skill-filter-chip rounded-[6px]',
    getSkillTagToneClass(name),
    active ? 'zv-skill-filter-chip-active' : 'zv-skill-filter-chip-idle border-transparent',
    className,
  );
}
