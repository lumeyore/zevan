import { defaultRangeExtractor, observeElementRect, useVirtualizer } from '@tanstack/react-virtual';
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { SkillSummaryDto } from '@/lib/skills-api';
import type { SkillsScrollBridge } from '@/pages/skills/use-skills-scroll';
import type { SkillsLibraryViewMode } from './SkillsLibraryView';
import {
  type SkillLibraryPartitions,
  type SkillRepoGroup,
  STANDALONE_GROUP_KEY,
} from './skill-repo-groups';

type CatalogRow =
  | { kind: 'header'; key: string; group?: SkillRepoGroup }
  | {
      kind: 'items';
      key: string;
      skills: readonly SkillSummaryDto[];
      inRepoGroup: boolean;
      first: boolean;
      last: boolean;
    };

function planRows(
  skills: readonly SkillSummaryDto[],
  partitions: SkillLibraryPartitions | undefined,
  collapsed: ReadonlySet<string>,
  columns: number,
): CatalogRow[] {
  const rows: CatalogRow[] = [];
  const append = (items: readonly SkillSummaryDto[], inRepoGroup: boolean) => {
    for (let i = 0; i < items.length; i += columns) {
      const row = items.slice(i, i + columns);
      rows.push({
        kind: 'items',
        key: `item:${row[0]?.id}:${row.at(-1)?.id}`,
        skills: row,
        inRepoGroup,
        first: i === 0,
        last: i + columns >= items.length,
      });
    }
  };
  if (!partitions) append(skills, false);
  else {
    for (const group of partitions.repoGroups) {
      rows.push({ kind: 'header', key: group.key, group });
      if (!collapsed.has(group.key)) append(group.skills, group.kind === 'repo');
    }
    if (partitions.standaloneSkills.length) {
      rows.push({ kind: 'header', key: STANDALONE_GROUP_KEY });
      if (!collapsed.has(STANDALONE_GROUP_KEY)) append(partitions.standaloneSkills, false);
    }
  }
  return rows;
}

interface WindowedLibraryCatalogProps {
  scrollRef: RefObject<HTMLDivElement | null>;
  headerRef?: RefObject<HTMLDivElement | null>;
  scrollBridge?: SkillsScrollBridge;
  skills: readonly SkillSummaryDto[];
  partitions?: SkillLibraryPartitions;
  collapsed: ReadonlySet<string>;
  viewMode: SkillsLibraryViewMode;
  renderSkill: (skill: SkillSummaryDto, inRepoGroup?: boolean) => ReactNode;
  repoHeader: (group: SkillRepoGroup) => ReactNode;
  standaloneHeader: () => ReactNode;
}

const FALLBACK_RECT = { width: 0, height: 600 };
const TAB_STOPS = 'button:not([disabled]), a[href], input:not([disabled]), [tabindex="0"]';
const SKILL_TITLES = '[data-skill-title]';

function tabStops(row: HTMLElement | null) {
  return Array.from(row?.querySelectorAll<HTMLElement>(TAB_STOPS) ?? []).filter(
    (el) => el.tabIndex >= 0 && !el.matches?.(':disabled') && el.getClientRects().length > 0,
  );
}

export function WindowedLibraryCatalog({
  scrollRef,
  headerRef,
  scrollBridge,
  skills,
  partitions,
  collapsed,
  viewMode,
  renderSkill,
  repoHeader,
  standaloneHeader,
}: WindowedLibraryCatalogProps) {
  const [viewportWidth, setViewportWidth] = useState(0);
  const [scrollMargin, setScrollMargin] = useState(0);
  const catalog = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // A warm mount can commit before the parent attaches the scroll viewport ref.
    if (!scrollRef.current) setViewportWidth(-1);
  }, [scrollRef]);
  const hasViewport = Boolean(scrollRef.current);
  const hasHeader = Boolean(headerRef?.current);
  useLayoutEffect(() => {
    void hasViewport;
    void hasHeader;
    const viewport = scrollRef.current;
    const node = catalog.current;
    if (!viewport || !node) return;
    const measureOffset = () => {
      const next = Math.max(
        0,
        Math.round(
          node.getBoundingClientRect().top -
            viewport.getBoundingClientRect().top +
            (viewport.scrollTop ?? 0),
        ),
      );
      setScrollMargin((prev) => (prev === next ? prev : next));
    };
    measureOffset();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measureOffset);
    const headerEl = headerRef?.current;
    if (headerEl) ro.observe(headerEl);
    ro.observe(viewport);
    return () => ro.disconnect();
  }, [scrollRef, headerRef, hasViewport, hasHeader]);
  const width = Math.max(0, viewportWidth - (partitions ? 40 : 0));
  const [focusedKey, setFocusedKey] = useState<string>();
  const pending = useRef<{ index: number; back?: boolean; skill?: string; key: string } | null>(
    null,
  );
  const columns = viewMode === 'list' ? 1 : width >= 840 ? 3 : width >= 560 ? 2 : 1;
  const rows = useMemo(
    () => planRows(skills, partitions, collapsed, columns),
    [skills, partitions, collapsed, columns],
  );
  const indexByKey = useMemo(() => new Map(rows.map((row, i) => [row.key, i])), [rows]);
  const getKey = useCallback((i: number) => rows[i]?.key ?? i, [rows]);
  const focused = focusedKey === undefined ? undefined : indexByKey.get(focusedKey);

  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: getKey,
    initialRect: FALLBACK_RECT,
    initialOffset: () => scrollBridge?.getSaved().container ?? 0,
    scrollMargin,
    paddingStart: 8,
    paddingEnd: 24,
    overscan: 4,
    estimateSize: (i) => (rows[i]?.kind === 'header' ? 32 : viewMode === 'list' ? 68 : 168),
    observeElementRect: (instance, cb) =>
      observeElementRect(instance, (rect) => {
        const visibleWidth = scrollRef.current?.clientWidth;
        if (visibleWidth) setViewportWidth(visibleWidth);
        cb(rect.height ? rect : FALLBACK_RECT);
      }),
    rangeExtractor: (range) => {
      const visible = defaultRangeExtractor(range);
      const pinned = [focused, pending.current && indexByKey.get(pending.current.key)];
      for (const i of pinned) if (typeof i === 'number' && !visible.includes(i)) visible.push(i);
      return visible.sort((a, b) => a - b);
    },
  });
  // Mounted rows are remeasured by ResizeObserver; drop offscreen measurements
  // when width or mode changes so the estimated canvas reflects the new layout.
  useLayoutEffect(() => {
    if (width >= 0 && viewMode) virtual.measure();
  }, [viewMode, width, virtual]);

  const rowElement = (i: number) =>
    catalog.current?.querySelector<HTMLElement>(`[data-index="${i}"]`) ?? null;
  useLayoutEffect(() => {
    const skill = scrollBridge?.consumeSkill?.();
    if (!skill) return;
    const index = rows.findIndex(
      (row) => row.kind === 'items' && row.skills.some(({ id }) => id === skill),
    );
    if (index < 0) return;
    pending.current = { skill, index, key: rows[index].key };
    setFocusedKey(rows[index].key);
    // Parent scroll restoration first applies the saved pixels. Focus by id after the
    // measured window settles; the subsequent check below handles shifted row heights.
  }, [rows, scrollBridge]);

  useLayoutEffect(() => {
    const target = pending.current;
    if (!target) return;
    const index =
      indexByKey.get(target.key) ??
      (target.skill
        ? rows.findIndex(
            (row) => row.kind === 'items' && row.skills.some(({ id }) => id === target.skill),
          )
        : target.index);
    if (index < 0 || index >= rows.length) {
      pending.current = null;
      return;
    }
    const row = rowElement(index);
    const viewport = scrollRef.current;
    if (!row || !viewport) {
      virtual.scrollToIndex(index, { align: 'auto' });
      return;
    }
    const bounds = row.getBoundingClientRect();
    const view = viewport.getBoundingClientRect();
    if (bounds.bottom <= view.top || bounds.top >= view.bottom) {
      virtual.scrollToIndex(index, { align: 'auto' });
    }
    const candidates = target.skill
      ? Array.from(row.querySelectorAll<HTMLElement>(SKILL_TITLES))
      : tabStops(row);
    const targetElement = target.skill
      ? candidates.find(
          (el) =>
            el.getAttribute('data-skill-title') === target.skill && !el.matches?.(':disabled'),
        )
      : target.back
        ? candidates.at(-1)
        : candidates[0];
    if (targetElement) {
      pending.current = null;
      targetElement.focus({ preventScroll: true });
    }
  });

  const continueTab = (e: KeyboardEvent<HTMLElement>, index: number) => {
    if (e.key !== 'Tab' || e.altKey || e.ctrlKey || e.metaKey) return;
    const stops = tabStops(e.currentTarget);
    if (e.target !== (e.shiftKey ? stops[0] : stops.at(-1))) return;
    const next = index + (e.shiftKey ? -1 : 1);
    if (next < 0 || next >= rows.length || rowElement(next)) return;
    e.preventDefault();
    pending.current = { index: next, key: rows[next].key, back: e.shiftKey };
    setFocusedKey(rows[next].key);
    virtual.scrollToIndex(next, { align: 'auto' });
  };

  return (
    <div className="px-5" data-skills-grouped={partitions ? true : undefined}>
      <div
        ref={catalog}
        data-library-window="true"
        data-scroll-margin={scrollMargin}
        className="relative [overflow-anchor:none]"
        style={{ height: virtual.getTotalSize() }}
      >
        {virtual.getVirtualItems().map(({ index, key, start }) => {
          const row = rows[index];
          return (
            <div
              key={key}
              ref={virtual.measureElement}
              data-index={index}
              data-window-row={row.kind}
              className="absolute inset-x-0 top-0"
              style={{ transform: `translateY(${start - virtual.options.scrollMargin}px)` }}
              onFocusCapture={() => setFocusedKey(row.key)}
              onBlurCapture={(e) => {
                if (!catalog.current?.contains(e.relatedTarget)) setFocusedKey(undefined);
              }}
              onKeyDownCapture={(e) => continueTab(e, index)}
            >
              {row.kind === 'header' ? (
                <section data-repo-section={row.group?.key ?? 'standalone'}>
                  {row.group ? repoHeader(row.group) : standaloneHeader()}
                </section>
              ) : (
                <div
                  className={row.last ? 'pb-4' : viewMode === 'grid' ? 'pb-4' : 'pb-2'}
                  style={{ paddingTop: row.first && partitions ? 6 : undefined }}
                >
                  <div
                    data-skills-list={viewMode === 'list' || undefined}
                    data-skills-grid={viewMode === 'grid' || undefined}
                    className={viewMode === 'grid' ? 'grid gap-4' : 'grid gap-2.5'}
                    style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
                  >
                    {row.skills.map((skill) => renderSkill(skill, row.inRepoGroup))}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
