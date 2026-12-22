import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { SkillSummaryDto } from '@/lib/skills-api';
import { installMiniDom, type MiniElement } from '@/test-utils/mini-dom';
import { WindowedLibraryCatalog } from './WindowedLibraryCatalog';

function makeSkills(count: number): SkillSummaryDto[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `skill-${idx}`,
    dirName: `skill-${idx}`,
    displayName: `Skill ${idx}`,
    description: `Description ${idx}`,
    sourceType: 'local',
    sourceRef: null,
    contentHash: `h-${idx}`,
    tags: [],
    installations: [],
    note: null,
    updatedAt: 0,
    version: 1,
    hasUpdate: false,
  })) as unknown as SkillSummaryDto[];
}

function WindowedCatalogHarness({ skills }: { skills: readonly SkillSummaryDto[] }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  return (
    <div ref={scrollRef} data-testid="viewport">
      <div ref={headerRef} data-testid="header" />
      <WindowedLibraryCatalog
        scrollRef={scrollRef}
        headerRef={headerRef}
        skills={skills}
        collapsed={new Set()}
        viewMode="list"
        renderSkill={(skill) => <div key={skill.id}>{skill.displayName}</div>}
        repoHeader={() => null}
        standaloneHeader={() => null}
      />
    </div>
  );
}

describe('WindowedLibraryCatalog scrollMargin observation', () => {
  let cleanupDom: (() => void) | null = null;

  afterEach(() => {
    cleanupDom?.();
    cleanupDom = null;
  });

  it('observes the explicit headerRef and updates scrollMargin when header height changes', async () => {
    const dom = installMiniDom({ rafMode: 'noop', matchMediaDefault: true, canvasContext: false });
    cleanupDom = dom.cleanup;
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    const observedTargets: Element[] = [];
    const callbacks: ResizeObserverCallback[] = [];
    const origRo = globalThis.ResizeObserver;

    class RecordingResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(cb);
      }
      observe(target: Element) {
        observedTargets.push(target);
      }
      unobserve() {}
      disconnect() {}
    }

    globalThis.ResizeObserver = RecordingResizeObserver as unknown as typeof ResizeObserver;

    let currentHeaderHeight = 84;
    const skills = makeSkills(10);

    try {
      await act(async () => {
        root.render(<WindowedCatalogHarness skills={skills} />);
      });

      const viewport = host.findFirst((el) => el.getAttribute('data-testid') === 'viewport');
      const header = host.findFirst((el) => el.getAttribute('data-testid') === 'header');
      const catalog = host.findFirst((el) => el.getAttribute('data-library-window') === 'true');
      if (!viewport || !header || !catalog) throw new Error('Expected viewport, header, catalog');

      expect(observedTargets).toContain(header as unknown as Element);
      expect(observedTargets).toContain(viewport as unknown as Element);

      (viewport as MiniElement).getBoundingClientRect = () =>
        ({
          top: 0,
          left: 0,
          right: 900,
          bottom: 600,
          width: 900,
          height: 600,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
      (catalog as MiniElement).getBoundingClientRect = () =>
        ({
          top: currentHeaderHeight,
          left: 0,
          right: 900,
          bottom: currentHeaderHeight + 600,
          width: 900,
          height: 600,
          x: 0,
          y: currentHeaderHeight,
          toJSON: () => ({}),
        }) as DOMRect;

      // First measurement after initial header height = 84
      await act(async () => {
        for (const cb of callbacks) cb([], {} as ResizeObserver);
      });
      expect(catalog.getAttribute('data-scroll-margin')).toBe('84');

      // Simulate warm-start header height jump (e.g. CachedLibraryStatus unmount + LibraryTagBar/BulkBar open)
      currentHeaderHeight = 162;
      await act(async () => {
        for (const cb of callbacks) cb([], {} as ResizeObserver);
      });

      expect(catalog.getAttribute('data-scroll-margin')).toBe('162');
      const firstRow = host.findFirst((el) => el.getAttribute('data-index') === '0');
      expect(firstRow?.style.transform).toBe('translateY(8px)');
    } finally {
      await act(async () => root.unmount());
      globalThis.ResizeObserver = origRo;
    }
  });
});
