import { cx } from 'class-variance-authority';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: Parameters<typeof cx>) {
  return twMerge(cx(inputs));
}

/** Formats byte counts into compact short units (`B`, `KB`, `MB`). */
export function formatBytesShort(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const CARD_GRADIENT_TONES = ['mint', 'sky', 'emerald'] as const;

export type CardGradientTone = (typeof CARD_GRADIENT_TONES)[number];

/** Deterministically maps a card identity key or index onto the three-tone teal family */
export function resolveCardGradientTone(seed: string | number): CardGradientTone {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return CARD_GRADIENT_TONES[Math.abs(Math.trunc(seed)) % 3];
  }
  const normalized = String(seed).trim().toLowerCase();
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return CARD_GRADIENT_TONES[(hash >>> 0) % 3];
}
