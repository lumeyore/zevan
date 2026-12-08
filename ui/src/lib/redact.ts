export const REDACTED_MASK = '••••••••';
export const REDACTED_PLACEHOLDER = '<REDACTED>';
export const REDACTED_MARKER = '[REDACTED]';

export interface RedactedTextSegment {
  // Text slice content
  text: string;
  // Whether this slice is a redaction placeholder marker
  redacted: boolean;
}

/** Check whether text contains a redaction placeholder marker */
export function containsRedactedMarker(text: string): boolean {
  return (
    text.includes(REDACTED_MASK) ||
    text.includes(REDACTED_PLACEHOLDER) ||
    text.includes(REDACTED_MARKER)
  );
}

/** Split text into segments around redaction markers for highlighted rendering */
export function splitRedactedSegments(
  text: string,
  marker: string = REDACTED_MARKER,
): RedactedTextSegment[] {
  if (!text) return [];
  if (!marker || !text.includes(marker)) {
    return [{ text, redacted: false }];
  }
  const parts = text.split(marker);
  const out: RedactedTextSegment[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i]) {
      out.push({ text: parts[i], redacted: false });
    }
    if (i < parts.length - 1) {
      out.push({ text: marker, redacted: true });
    }
  }
  return out;
}
