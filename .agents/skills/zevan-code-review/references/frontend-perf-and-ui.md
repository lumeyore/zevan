# Frontend Performance & Desktop UI Craft Checklist

Automated gates enforce `jsEntryKB`/`jsChunkKB`, zero `lucide-react`, sidebar icon pruning, transition conflicts, static caching, `theme-boot.js`, `FlightTextSlot`, and 8-locale/zero-CJK parity. For visual tokens, typography, radii, motion timing, layout geometry, and copy rules, consult `DESIGN.md` as the single source of truth—do not duplicate its specifications here. Focus manual review on:

## 1. Bundle Discipline & Cross-File Icon Parity

- **Lazy-load heavy surfaces**: dynamically import non-initial pages, heavy drawers, debug dialogs, and locale chunks while keeping vendor chunks split (`ui/vite.config.ts`, `ui/src/App.tsx`).
- **New cross-file icon wrappers (`P0`)**: register any new component passing `@phosphor-icons/react` icons or dynamic `weight` across files (beyond `SidebarNavButton`) in `CROSS_FILE_ICON_WEIGHTS` / `scanUsedPhosphorWeights` (`ui/vite.config.ts`) so production builds never prune visible icons.

## 2. Animation Frames, SSE Isolation & Lists

- **Zero-leak rAF loops (`P0`)**: guard every `requestAnimationFrame` loop (`route-topology.tsx`, `project-route-canvas.tsx`, `route-ripples.ts`) against `document.hidden` and zero-size containers, expire finished particles, cancel cleanly, and pause/unmount when hidden or inactive.
- **No in-frame layout thrashing (`P1`)**: never interleave DOM reads (`getBoundingClientRect`, `offsetWidth`) with style writes in rAF/canvas ticks; cache bounds in `ResizeObserver`.
- **Narrow SSE & lightweight polling (`P1`)**: subscribe to high-frequency SSE at the narrowest consumer instead of re-rendering `App.tsx` or refetching full payloads; lightweight widgets (`sidebar-resource-usage.tsx`, popovers) must call `/runtime/memory` rather than full overview queries.
- **Large lists (`P1`)**: keep `React.memo` row props/callbacks stable for >50 items; virtualize unbounded lists with `@tanstack/react-virtual`.

## 3. Desktop UI Craft & `DESIGN.md` Compliance

- **Verify against `DESIGN.md`**: check light/dark token parity, concentric radii, `rem` scaling (`--zv-root-size`), true control dimensions (never `transform: scale()`), reduced-motion and `theme-switching` freeze compliance, no static `will-change` sprawl, and no premature empty-state flashes before initial async data resolves.
- **Destructive safety & copy restraint**: route destructive actions through `ui/src/components/confirm-dialog.tsx`, keep `focus-visible` rings reliable, and place secondary guidance in `ui/src/components/info-tooltip.tsx` instead of verbose page prose or redundant banners.
