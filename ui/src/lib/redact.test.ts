import { describe, expect, it } from 'vitest';
import {
  containsRedactedMarker,
  REDACTED_MARKER,
  REDACTED_MASK,
  REDACTED_PLACEHOLDER,
  splitRedactedSegments,
} from '@/lib/redact';

describe('redact display marker helpers', () => {
  it('exposes consistent backend-aligned redaction display markers', () => {
    expect(REDACTED_MASK).toBe('••••••••');
    expect(REDACTED_PLACEHOLDER).toBe('<REDACTED>');
    expect(REDACTED_MARKER).toBe('[REDACTED]');
  });

  it('detects any redaction marker in text', () => {
    expect(containsRedactedMarker('Bearer ••••••••')).toBe(true);
    expect(containsRedactedMarker('token=<REDACTED>')).toBe(true);
    expect(containsRedactedMarker('value=[REDACTED]')).toBe(true);
    expect(containsRedactedMarker('normal plain value')).toBe(false);
  });

  it('splits text into highlighted redaction segments', () => {
    expect(splitRedactedSegments('')).toEqual([]);
    expect(splitRedactedSegments('plain text')).toEqual([{ text: 'plain text', redacted: false }]);
    expect(splitRedactedSegments('a [REDACTED] b [REDACTED]')).toEqual([
      { text: 'a ', redacted: false },
      { text: '[REDACTED]', redacted: true },
      { text: ' b ', redacted: false },
      { text: '[REDACTED]', redacted: true },
    ]);
    expect(splitRedactedSegments('Bearer ••••••••', REDACTED_MASK)).toEqual([
      { text: 'Bearer ', redacted: false },
      { text: '••••••••', redacted: true },
    ]);
  });
});
