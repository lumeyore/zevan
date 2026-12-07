export const REDACTED_MASK = '••••••••';
export const REDACTED_PLACEHOLDER = '<REDACTED>';
export const REDACTED_MARKER = '[REDACTED]';

export interface RedactedTextSegment {
  // 文本切片内容
  text: string;
  // 是否为脱敏占位标记
  redacted: boolean;
}

/** 判断文本是否包含脱敏占位标记 */
export function containsRedactedMarker(text: string): boolean {
  return (
    text.includes(REDACTED_MASK) ||
    text.includes(REDACTED_PLACEHOLDER) ||
    text.includes(REDACTED_MARKER)
  );
}

/** 按脱敏占位标记拆分文本片段供高亮渲染 */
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
