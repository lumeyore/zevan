# Frontend Performance and Desktop UI Craft Checklist

This document covers Zevan's frontend bundle size, asset pruning, WebView2 lifecycle, animation frames and high-frequency rendering, and desktop UI craft and copy hygiene. Load it when changes touch `ui/` pages, components, styles, animations, locales, build configuration, or embedded static asset serving.

---

## 1. Bundle Size, Asset Pruning, and WebView2 Lifecycle

Focus on `ui/vite.config.ts`, `ui/public/theme-boot.js`, `ui/src/App.tsx`, `ui/src/locales/loader.ts`, and `crates/zevan-core/src/api/mod.rs`:

- **Lazy loading and chunk discipline**:
  - Dynamically import non-initial pages, heavy form drawers, locale chunks, and tool debug dialogs on demand, keeping vendor chunks cleanly split so the entry JS bundle does not bloat as features grow.
  - Check bundle growth against `jsEntryKB` and `jsChunkKB` in `scripts/entropy-baseline.json`; never reintroduce `lucide-react` alongside `@phosphor-icons/react`.
- **Build-time icon pruning allowlist parity**:
  - Audit `CROSS_FILE_ICON_WEIGHTS`, `scanUsedPhosphorWeights`, and `pruneUnusedPhosphorWeights` in `ui/vite.config.ts` so every `@phosphor-icons/react` `weight` used in source—including icon references passed across components—is retained.
  - Treat any functional icon that renders in dev mode but disappears in production builds due to weight pruning as `P0`.
- **Embedded static caching and WebView2 V8 Code Cache**:
  - Audit response headers in `serve_embedded_file` under `crates/zevan-core/src/api/mod.rs` for `ui/dist` assets.
  - Content-hashed JS and CSS assets should retain immutable caching headers such as `Cache-Control: public, max-age=31536000, immutable`, while `index.html` avoids immutable caching so WebView2 V8 Code Cache hits reliably when recreating windows from the tray.
- **Anti-flicker first-paint sync**:
  - Verify the dark class, `<html lang>`, root font size `--zv-root-size`, locale font stack `--zv-font-sans`, and sidebar width `--zv-sidebar-width` written by `ui/public/theme-boot.js` match `ui/src/lib/theme.tsx`, `ui/src/lib/locale-core.ts`, `ui/src/lib/locale-fonts.ts`, `ui/src/index.css`, and initial React render to prevent cold-start flicker or layout jump.

---

## 2. Animation Frames, High-Frequency Events, and List Rendering

Focus on `ui/src/components/route-topology.tsx`, `ui/src/components/project-route-canvas.tsx`, `ui/src/lib/route-ripples.ts`, `ui/src/components/sidebar-resource-usage.tsx`, and list pages:

- **Stop rAF loops in background and prevent queue leaks**:
  - Every `requestAnimationFrame` loop must guard against `document.hidden` and zero-sized containers, expire finished particles, and cancel itself cleanly; never spin indefinitely or accumulate unbounded animation queues in the background.
  - Unmount or pause canvas rendering when the window is hidden or on inactive tabs so invisible canvases consume zero CPU/GPU.
- **No interleaved DOM reads and writes inside frame loops**:
  - Never interleave layout reads (`getBoundingClientRect`, `offsetWidth`) with style writes inside canvas or rAF callbacks.
  - Cache node geometry and container bounds in `ResizeObserver` or layout-change passes so frame ticks perform pure drawing and compositor updates only.
- **Localize high-frequency SSE subscriptions and separate lightweight polling**:
  - Subscribe to high-frequency SSE events at the smallest consuming component; never propagate single tool-call events into root `ui/src/App.tsx` full-tree re-renders or repeated full-payload refetches.
  - High-frequency lightweight polling such as sidebar resource usage or status popovers must call dedicated lightweight endpoints instead of full overview aggregations.
- **Stable list references and virtualization**:
  - For lists that can exceed 50 items (tool lists, call history), verify callbacks and props passed to row items and `React.memo` children keep stable references so minor parent state changes do not re-render entire tables.
  - For unbounded growing lists, verify `@tanstack/react-virtual` virtualization is used.
- **Direct-write canvas slot isolation**:
  - For route node labels using `ui/src/components/flight-text-slot.tsx`, verify frame animations mutate only the `data-flight-live` child node and React render paths never overwrite its text content directly.

---

## 3. Desktop UI Craft, Hit Targets, and Restraint in Copy

Audit only defects verifiable directly from source code—interaction, box model, accessibility, i18n, and copy discipline—avoiding subjective aesthetic debates or formatting nitpicks:

- **No conflicting CSS transitions or abusive hints**:
  - Never stack classes that overwrite `transition-property` on the same element, such as combining `@utility press` from `ui/src/index.css` with Tailwind `transition-colors`.
  - Avoid blanket `transition-all`, and do not scatter `will-change` across large numbers of static elements.
- **No transform-scaled interactive controls**:
  - Never shrink `Switch`, checkboxes, or buttons via `transform: scale()`, which decouples visual bounds from layout boxes, blurs focus rings at low DPI, and misaligns click targets; adjust true dimensions directly in `ui/src/components/desktop-switch.tsx` or the target component.
- **No empty-state flash before initial load and cohesive overlays**:
  - Never render empty-state copy before initial async data resolves, avoiding a flash of empty state before content arrives.
  - Reuse subtle, consistent entry and exit transitions on dialogs, popovers, drawers, and menus instead of jarring 0ms snaps or flashy motion; preserve the `theme-switching` freeze mechanism for theme toggles.
- **Radii, relative typography, focus rings, and destructive confirmations**:
  - Keep desktop small-to-medium radii and concentric nested radii; avoid full-pill `rounded-full` on horizontal buttons, status badges, and tags.
  - Prefer `rem` font sizes scaled by `--zv-root-size` instead of hardcoding large blocks of `px` values that break user typography scaling.
  - Ensure icon buttons have reliable hit targets and clear `focus-visible` keyboard indicators; route destructive deletes, clears, and resets through `ui/src/components/confirm-dialog.tsx` rather than hold-to-confirm gestures.
- **Minimal UI copy, i18n hygiene, and glossary consistency**:
  - Do not clutter pages with paragraphs of explanatory prose, redundant banners, or repeated metadata; place needed explanations inside `ⓘ` tooltips via `ui/src/components/info-tooltip.tsx`.
  - Keep all user-facing strings inside `ui/src/locales/<locale>/` with full 8-locale parity (`ui/src/locales/locales.test.ts`) and zero hardcoded CJK copy or fixed locale tags in production code (`ui/src/locales/no-hardcoded-cjk.test.ts`), avoiding deprecated terminology so status labels and domain concepts remain consistent across the app.

---

## 4. Quick Reference for Common Frontend Performance and UI Defects

Flag these patterns with source evidence and concrete fix suggestions at the default severity below:

| Pattern | Primary Files to Inspect | Default Severity |
|---|---|---|
| Phosphor icon `weight` missing from pruning allowlist, causing missing icons in production builds | `ui/vite.config.ts`, `ui/src/` | `P0` |
| rAF loop missing `document.hidden` or zero-size guard, causing background spin or queue leak | `route-topology.tsx`, `project-route-canvas.tsx`, `route-ripples.ts` | `P0` |
| React render path overwriting `FlightTextSlot`'s `data-flight-live` direct-write child | `flight-text-slot.tsx` and canvas callers | `P0` |
| Bundle exceeding baseline, high-frequency SSE triggering root re-renders, or rAF layout thrashing | `ui/vite.config.ts`, `App.tsx`, canvas and list pages | `P1` |
| Hashed static assets missing immutable caching, or `theme-boot.js` drifting from React first-paint theme, locale, or sidebar width | `crates/zevan-core/src/api/mod.rs`, `theme-boot.js`, `theme.tsx`, `locale-core.ts` | `P1` |
| Conflicting `transition` classes, blanket `transition-all`, or `transform: scale()` controls | `ui/src/index.css`, component classes, `desktop-switch.tsx` | `P1` |
| Pre-load empty-state flash, `rounded-full` horizontal buttons, hardcoded CJK UI strings, or deprecated domain terms | `ui/src/pages/`, `ui/src/components/`, `ui/src/locales/` | `P1` |
