import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { clearFlightSlotText, setFlightSlotText } from '@/lib/flight-slot';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { FlightTextSlot } from './flight-text-slot';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

describe('FlightTextSlot isolation guard', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    cleanupDom?.();
    cleanupDom = null;
  });

  it('keeps data-flight-live self-closing and childless in source', () => {
    const src = fs.readFileSync(path.join(THIS_DIR, 'flight-text-slot.tsx'), 'utf8');
    expect(src).toMatch(/<span\s+data-flight-base=""/);
    expect(src).toMatch(/<span\s+data-flight-live=""[^>]*\/>/);
    expect(src).not.toMatch(/<span\s+data-flight-live=""[^>]*>[\s\S]*<\/span>/);
  });

  it('preserves direct DOM live text across React base text re-renders', () => {
    const env = installMiniDom();
    cleanupDom = env.cleanup;
    const host = env.doc.createElement('div');
    env.doc.body.appendChild(host);

    const root = createRoot(host as unknown as HTMLElement);
    act(() => {
      root.render(
        <div id="slot-wrap">
          <FlightTextSlot>待命</FlightTextSlot>
        </div>,
      );
    });

    const wrap = host.firstChild as unknown as HTMLElement;
    const baseEl = (wrap as unknown as MiniElement).querySelector('[data-flight-base]');
    const liveEl = (wrap as unknown as MiniElement).querySelector('[data-flight-live]');
    if (!baseEl || !liveEl) throw new Error('missing flight slot elements');
    expect(baseEl.textContent).toBe('待命');
    expect(liveEl.style.display).toBe('none');

    setFlightSlotText(wrap, '调用中 · search');
    expect(baseEl.style.display).toBe('none');
    expect(liveEl.style.display).toBe('');
    expect(liveEl.textContent).toBe('调用中 · search');

    act(() => {
      root.render(
        <div id="slot-wrap">
          <FlightTextSlot>12ms</FlightTextSlot>
        </div>,
      );
    });
    expect(baseEl.textContent).toBe('12ms');
    expect(liveEl.textContent).toBe('调用中 · search');

    clearFlightSlotText(wrap, '12ms');
    expect(baseEl.style.display).toBe('');
    expect(liveEl.style.display).toBe('none');
    expect(liveEl.textContent).toBe('');

    act(() => {
      root.unmount();
    });
  });
});
