---
version: "0.2.3"
name: "Zevan Desktop & Embedded Web UI"
description: "Precision-cool, restrained desktop MCP gateway interface built on an Inset Floating Canvas with full light/dark parity."
mode: "verified"
omitted: []
colors:
  light:
    frame: "#ebecee"
    background: "#ffffff"
    card: "#ffffff"
    card_subtle: "#f6f7f8"
    surface_hover: "#f0f1f4"
    popover: "#ffffff"
    foreground: "#111214"
    ink_2: "#3f444e"
    ink_3: "#5c6270"
    primary: "#18181b"
    primary_foreground: "#ffffff"
    secondary: "#eef0f3"
    status: "#10b981"
    status_soft: "rgba(16, 185, 129, 0.12)"
    status_ink: "#047857"
    warning: "#d97706"
    offline: "#ea580c"
    destructive: "#dc2626"
    border: "rgba(17, 18, 20, 0.09)"
    border_strong: "rgba(17, 18, 20, 0.16)"
  dark:
    frame: "#0c0d10"
    background: "#141519"
    card: "#141519"
    card_subtle: "#1b1d23"
    surface_hover: "#23262f"
    popover: "#1b1d23"
    foreground: "#f3f4f6"
    ink_2: "#b4bac6"
    ink_3: "#8f97a8"
    primary: "#f4f4f5"
    primary_foreground: "#0c0d10"
    secondary: "rgba(255, 255, 255, 0.075)"
    status: "#34d399"
    status_soft: "rgba(52, 211, 153, 0.14)"
    status_ink: "#6ee7b7"
    warning: "#fbbf24"
    offline: "#f97316"
    destructive: "#ef4444"
    border: "rgba(255, 255, 255, 0.085)"
    border_strong: "rgba(255, 255, 255, 0.15)"
typography:
  sans_latin: '"Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif'
  sans_cjk: "Locale-native OS stacks via ui/src/lib/locale-fonts.ts (offline; zero external font requests)"
  mono: '"JetBrains Mono", "Cascadia Mono", ui-monospace, SFMono-Regular, Consolas, monospace'
  base_body: "14px (0.8125rem at --zv-root-size: 17.2308px; user-scalable 12px–20px)"
  numeric: "tabular-nums on all metrics, counts, durations, timestamps, memory, and token figures"
  opentype: 'font-feature-settings: "cv02", "cv03", "cv04", "cv11"'
rounded:
  sm: "4px"
  md: "6px"
  lg: "8px"
  container: "10px (cards, popovers, dialogs, toasts)"
  drawer: "12px"
  canvas: "14px (rounded-l-[14px] main surface)"
  full: "Strictly reserved for true geometric circles (status dots, color swatches, router center node, switch thumbs)"
chrome:
  window: "1260x820 initial, 920x600 min, decorations: false, shadow: true"
  sidebar_width: "244px expanded / 56px collapsed (--zv-sidebar-width)"
  header_height: "2.75rem (~44px base, --zv-header-height, data-tauri-drag-region)"
  hairline: "1px var(--border) / var(--border-strong)"
motion:
  reduced_motion: 'Root <MotionConfig reducedMotion="user"> + CSS @media (prefers-reduced-motion: reduce)'
  properties: ["transform", "opacity"]
  durations: "65ms–200ms standard UI (110ms press, 120ms/80ms tooltips, 150ms/110ms popovers & dialogs, 160ms sidebar); 240ms/170ms side drawers"
  easings: "--ease-out cubic-bezier(0.23,1,0.32,1); --ease-drawer cubic-bezier(0.32,0.72,0,1)"
---

# DESIGN.md — Zevan Visual & Interaction Design System

Single living specification for Zevan's desktop app and embedded `/ui/` console. All CSS tokens live in `ui/src/index.css`; update this file alongside any design-rule change so documentation never drifts from code.

## 1. Overall Design & Global Rules

**Visual Anchor**: Precision-cool, monochrome-first local developer tool on an Inset Floating Canvas — matte neutral outer frame (`--frame`), elevated rounded main canvas (`--card`), `1px` hairlines instead of nested boxes, crisp semantic status dots, and zero decorative noise.

### Conflict Priority Order

When requirements compete, resolve strictly in this order:

1. **Factual state accuracy & action reachability** — reflect local gateway truth; never fabricate or obscure runtime status, scopes, or counts.
2. **Accessibility, legibility & light/dark contrast** — maintain WCAG-safe ink contrast (`--foreground` / `--ink-2` / `--ink-3`), keyboard focus rings, and full dual-theme parity.
3. **Spatial hierarchy, overflow safety & incremental consistency** — never break unrelated regions or clip popovers/labels across 8 languages.
4. **Brand visual discipline** — honor desktop radii, `1px` hairlines, monochrome restraint, and typography boundaries.
5. **Micro-motion polish** — smooth, responsive transitions that degrade cleanly under reduced motion.

### Core Hard Constraints

- **Incremental change discipline**: Unless explicitly asked for a redesign, preserve established page skeletons, component chrome, and unrelated regions.
- **Strict desktop radii (no pill capsules)**: Buttons (`8px`, `xs` `7px`), badges (`6px`), segmented controls (`6px–8px`), filter chips (`6px`), popovers/dialogs/cards/toasts (`10px`), and drawers (`12px`) MUST use restrained radii (`5px–12px`), never `rounded-full`. Reserve `rounded-full` solely for geometric circles (status dots, color swatches, concentric router center node, switch thumbs).
- **Modal confirmation only**: All destructive or high-risk actions (delete service/project/token, rotate token, clear logs, discard unsaved settings, install update) MUST use a standard button + `ConfirmDialog` (`ui/src/components/confirm-dialog.tsx`); never use hold-to-confirm controls.
- **Hairlines over nested boxes**: Prefer `1px` dividers (`border-border`, `divide-y`) and whitespace over card-inside-card stacks. Avoid large colored row fills and routine `"Read-only"` badges.
- **Typography & monospace boundary**: Use offline locale-aware native sans-serif stacks (`ui/src/lib/locale-fonts.ts`) with optional local system font override (`12px–20px`, default `14px`). Apply `tabular-nums` to all numeric values. Restrict `font-mono` strictly to URLs, file paths/commands, tokens, IDs, and JSON/code snippets — never headings, prose, nav items, or general counts.
- **Color-tag picker contract (`ui/src/components/route-color-picker.tsx`, `ui/src/lib/palette.ts`)**: Unified `12 preset families × 4 shades` (48 swatches; red excluded in favor of neutral gray, default `#3226B5`, no random-color button). Custom-color trigger renders a solid fill + centered check + tiny corner rainbow ring when active, opens a theme-adaptive 2D popover (`bg-popover`), and pairs with a `6px`-radius live `RouteColorPreviewTag`.
- **Units & formatting (`ui/src/lib/format.ts`)**: Memory ALWAYS displays in `MB` (`0 MB`, `< 1 MB`, `2095 MB`) via `formatMemoryBytes` — never auto-convert to `GB`. Token estimates ALWAYS retain the `k` unit (`~0k`, `~0.42k`, `~383k`) via `formatTokensK` — never omit `k` and never spell out `"tokens"`.
- **Zero decorative distractions**: No UI sound effects, ambient background particles, or decorative gradients/gradient text. Dark-mode checked switches tone down to `#a1a1aa` (`ui/src/index.css`) to avoid glare.

## 2. Spatial Hierarchy & Page-by-Page Architecture

### Window Shell & Layers (Back to Front)

1. **Frameless Tauri 2 window** (`apps/zevan-desktop/src/main.rs`): `decorations(false)`, `shadow(true)`, `1260×820` initial (`920×600` min), full-bleed `bg-frame`. `WindowControls` (`ui/src/components/window-controls.tsx`) render ONLY in Tauri desktop runtime and auto-hide in pure browser `/ui/` access.
2. **Borderless left sidebar** (`ui/src/App.tsx`, `244px` expanded / `56px` collapsed):
   - **Top (`SidebarBrandHeader`)**: Borderless `40px` single row `[32px D1 Brand Badge] Zevan` + clickable `● Running` (`Connecting…`) badge (hover shows full gateway URL, click copies). No persistent endpoint box below the logo, no header popover, and no project list in sidebar navigation.
   - **Search**: `Quick Jump` trigger (`Ctrl K` / `⌘K`) opening lazy `AppCommandPalette` (also provides `Copy gateway URL`).
   - **Middle nav (`SidebarNavButton`)**: 2 flat groups (`Workspace`: `Overview`, `MCP Services`, `Projects`; `Access & Logs`: `Client Access`, `Import Config`, `Call Logs`) with shared-layout active pill (`layoutId="zevan-nav-active"`, `SPRING_LAYOUT`).
   - **Footer**: Single-row `SidebarResourceUsage` total memory button (including Zevan core process, in `MB`) opening a portal popover **strictly locked to sidebar width when expanded (never overflowing into the main canvas; `248px` when collapsed)**, followed by a single-row footer bar hosting the 7th core page (`Settings`), version badge (`v…` with optional amber update dot), browser-only Admin Token trigger, and 3-state theme cycle button (`System / Light / Dark`).
3. **Inset floating main canvas**: `rounded-l-[14px] border-l border-border bg-card` with integrated `2.75rem` (`--zv-header-height`) `data-tauri-drag-region` top bar (sidebar toggle, page title, desktop `WindowControls`), scrollable content pane (edge-to-edge on `MCP Services` and `Project Detail`), and non-scrolling `#zevan-main-overlay-root` portal layer for right drawers (`AppDrawer`), modal dialogs (`DialogContent`), popovers, and bottom-right `AnimatedToastStack` (`z-[200]`).

### Page-by-Page Boundaries (v0.2.3 Single-Track Architecture)

- **Overview (`ui/src/pages/overview-page.tsx`)**: Centered 0-service onboarding empty state; compact summary strip with neutral Context Usage token trigger + Global/Project breakdown popover (zero internal tier jargon), enabled/tool counts, copyable gateway URL, and actionable offline alert naming exact services (omit `0 tools / ~0k` noise); **collapsible `RouteTopology`** (`ui/src/components/route-topology.tsx` — global services pinned on top, collapsible per-project groups below, shared services shown inside each active project group, **zero** on-demand tool discovery badges or simulation modals on Overview); 2-column Bento below (`Managed Services` & `Connected Clients` / `Projects`). Both `Managed Services` rows and the Context Usage breakdown popover place project tags on Line 2 as compact `5px`-radius tag chips (`ProjectTagChips`, aligned flush-left with the leading icon/status indicator rather than indented under the title text) to avoid status-dot collision.
- **MCP Services (`ui/src/pages/upstreams-page.tsx`, `ui/src/components/upstream-sidebar-list.tsx`)**: Full-bleed Master-Detail split (`17rem` left pane without a bottom status footer, `1px` right divider, single right scroll); fixed 3-tab scope filter (`All / Global / Project`) for 8-language single-row fit. `Project` tab reveals a **multi-select chip bar** (`All Projects` / project names / `Unbound`) with **no route color dots, no `✓` checkmarks, and no solid black fill** — unselected chips use recessed neutral fill (`#F1F2F5` / `#191B21`; dashed border for `Unbound`), selected chips use elevated surface (`#FFFFFF` / `#1F222B`) + crisp `1.5px` border (`#27272A` / `#D4D4D8`) + subtle shadow — above collapsible dot-free group headers. Sidebar service rows bound to selected projects render a Line-2 `ProjectTagChips` strip (up to 2 `5px`-radius bordered chips + `+N` overflow tooltip) aligned flush-left with the leading service icon box; Global and Unbound rows omit it. Right detail panel uses a fixed 2-tier header — **Row 1** holds identity, unified status badge, and primary action buttons that never wrap; **Row 2** serves as a dedicated metadata strip hosting `ProjectScopePopover` (`Unbound / Global / Selected Projects`, sharing `ProjectScopeEditor` with `UpstreamSheet` to render a bordered vertical scrollable multi-select checkbox list with route color dots and compact search when `> 4` projects under `Selected Projects`), `UpstreamVisibilityPopover` (`All Clients` / `Selected Clients` rendering icons only, no text chips), and transport/context badges — above a compact `UpstreamEndpointRuntimeBar` and 3 underline detail tabs (`Tools` via `UpstreamToolsPanel` with token estimate, 7-day calls, inline `ToolOverrideDialog` + `ToolPlaygroundDialog`, and no failure filter; `Instances` via `UpstreamInstancesList`; `Logs` via `ServiceLogsPanel`). Unified Add/Edit right drawer (`UpstreamSheet`) prompts icon choice via `UpstreamIconPicker` before default fallback and avoids stacking excess segmented controls.
- **Projects (`ui/src/pages/projects-page.tsx`, `ui/src/components/project-detail-section.tsx`)**: 2-column card grid; `AddProjectDialog` places Root Directory on row 1 to auto-fill Project ID and Display Name. Detail view uses a clean unified header (route color dot, name, optional monospace ID badge, note, copyable root path — no redundant status badges or raw hex codes) + 3 tabs (`Services / Live Routing / Available Tools`). `ProjectServicesTab` shows one unified associated-services list with shared-service dots, `ProjectServicesPickerDialog` to associate existing services, and `Remove from Project` guarded by `ConfirmDialog` (preserving the underlying service and warning when removing its last project moves it to `Unbound`); `ProjectToolsTab` mirrors MCP Services customization and playground testing.
- **Settings (`ui/src/pages/settings-page.tsx`, `ui/src/components/settings-runtime-card.tsx`)**: Single `max-w-[780px]` column of `SettingsCard` sections: **Core Runtime** exposing strictly **5 controls** (Listen Address, Log Retention, Record Call Payloads, Prefix Cache Protection, and default-off **On-Demand Tool Loading** switch with `InfoTooltip` and conditional `PinToolsTrigger` when enabled; keep legacy tuning fields backend-only), **Desktop & Startup**, **Backup & Migration**, **Appearance** (`SettingsAppearanceCard`), and **About & Updates**, plus a sticky bottom save bar when Core Runtime is dirty.
- **Client Access (`ui/src/pages/tokens-page.tsx`)**: One-click client config write + diff preview, entry token CRUD (`ConfirmDialog` on rotate/delete), compact per-client clickable route color dots (`InlineColorBadgePicker`, no text pill wrapper), and `ClientSnapshotsDialog` rollback (without header count badges).
- **Import Config (`ui/src/pages/import-page.tsx`)**: Read-only local client config scanner, redacted side-by-side `ImportDiffPanel`, per-row scope target, and non-destructive batch import.
- **Call Logs (`ui/src/pages/calls-page.tsx`)**: Multi-facet `MultiFilterCombobox` filter bar, paginated audit table with built-in gateway badges, right-side `AppDrawer` (`CallAuditInspector`) with redacted payloads + replay, and `ConfirmDialog` log clearing (with opt-in 30-day usage stats reset checkbox).
- **Pinned Frequent Tools (`ui/src/components/pin-tools-dialog.tsx`, `ui/src/components/pin-tool-controls.tsx`)**: Lazy-loaded `PinToolsDialog` (opened from Settings Core Runtime and Project Available Tools) renders a 3-cell hairline live bill grid (`30d Call Coverage`, `Initial visible tools`, `Initial Context Est.` using `formatTokensK` without the word `"tokens"`) over a scrollable checklist with `5px` upstream chips and footer replace/clear actions. Individual tool rows on `MCP Services` and `ProjectToolsTab` pair a subtle `5px` `Pinned` badge with a compact `26×26` `6px`-radius pin toggle button (`PushPin`).

## 3. Reusable Components, Status Vocabulary & Motion

### Canonical Service Status Matrix (`ui/src/lib/upstream-health.ts`, `ui/src/locales/en/common.ts`)

All service indicators map through the 5-state health model (`running`, `ready`, `unprobed`, `offline`, `disabled`) into 6 steady-state labels plus ellipsis-terminated transients:

| Label | Dot Style (`size-[6px] rounded-full`) | Meaning |
| --- | --- | --- |
| `Running` | Solid emerald (`bg-emerald-500`) | Active local/managed process holding RAM |
| `Sleeping` | Hollow emerald ring (`border-[1.8px] border-emerald-500 bg-card`) | Local/managed process released (`0 MB`), auto-wakes on call |
| `Ready` | Hollow emerald ring (`border-[1.8px] border-emerald-500 bg-card`) | Remote unmanaged HTTP/SSE service reachable or cached |
| `Unconnected` | Solid neutral gray (`bg-zinc-400/75 dark:bg-zinc-500`) | Not probed yet (`unprobed`) |
| `Offline` | Solid warm orange-red (`bg-[#ea580c] dark:bg-orange-500`) | Real fault or dropped connection (`failed` / `exited`) |
| `Disabled` | Muted light gray (`bg-zinc-300 dark:bg-zinc-600`) | Manually disabled; tools hidden from clients |
| `Starting…` / `Sleeping…` / `Stopping…` | Pulsing amber (`bg-amber-500 animate-pulse`) or ring | Transient lifecycle state; always ends with `…` |

### Unified Tooltip, Icon & Motion Primitives

- **Unified tooltip (`InfoTooltip`)**: Every explanatory hint MUST reuse `ui/src/components/info-tooltip.tsx` (`Info` / `ⓘ` icon from `@phosphor-icons/react`) + `TooltipSurface` (`rounded-[7px]`, `bg-popover`, `120ms` enter / `80ms` exit), supporting both hover reveal and click-to-pin (`Escape` or outside click to dismiss). Never use `?` icons or ad-hoc tooltip wrappers.
- **Icon library**: Use `@phosphor-icons/react` exclusively. `lucide-react` is prohibited (`lucideImports = 0` enforced by `scripts/entropy-check.mjs`).
- **Motion discipline**: Wrap app root in `<MotionConfig reducedMotion="user">` (`ui/src/App.tsx`). Animate only `transform` and `opacity`; keep transitions snappy with zero ghosting (`65ms` tab enter, `75ms` page enter, `110ms` `.press` `scale(0.97)`, `150ms/110ms` popovers & dialogs, `160ms` sidebar width, `240ms/170ms` `AppDrawer` with `EASE_DRAWER`). Theme switching uses View Transitions API circular clip reveal (`420ms`) while freezing per-element transitions via `html.theme-switching`, bypassed automatically under reduced motion.
- **Reuse existing motion primitives (`ui/src/components/motion/`)**: `animated-toast-stack.tsx` (`10px` radius, bottom-right), `button/stateful.tsx`, `command-palette.tsx`, `context-menu.tsx`, `copy-button.tsx`, `drawer.tsx`, `select.tsx`, `shared-layout-bg.tsx`, `switch.tsx`, `tabs.tsx`, `text-morph.tsx`, `tooltip.tsx`, `tooltip-surface.tsx`.

## 4. Brand Icon, Client Icons, Copy & i18n

- **Brand mark (`D1 Refracting Prism`, `ui/src/components/zevan-glyph.tsx`, `ui/scripts/gen-icons.mjs`)**: Canonical `viewBox="0 0 64 64"`, safe area `13..51`, 3 paths (`stem`, `upperWing`, `lowerCorner`) split by a 45° diagonal seam.
  - **App icon, favicon (`ui/public/favicon.svg`) & light sidebar badge (`32px`, `rounded-[8px]`)**: Vertical dark porcelain plate `#27292e → #111214`, `14.5/64` (~22.7%) outer corner ratio, subtle white inner rim highlight, `#ffffff` main facets + `#d4d6dc` lower-right facet (`<= 32px` raster assets including `apps/zevan-desktop/icons/tray.png` render all facets crisp `#ffffff`).
  - **Dark sidebar badge (`variant="adaptive"`)**: Crisp `#ffffff` plate + `#111214` facets.
  - **16px monochrome / inline mark (`variant="monochrome"`)**: Pure high-contrast `currentColor` silhouette (`#ffffff` on dark / `#111214` on light), no plate or gradient.
- **Client icons (`ui/src/components/client-icon.tsx`)**: Always reuse `ClientIcon` / `ClientAvatar` from the bundled curated registry (falling back to 2-letter `buildNodeMonogram`). Never hand-sketch approximate vendor logos.
- **Copy restraint & local-gateway neutrality**: Keep UI text terse; tuck necessary context into `InfoTooltip` rather than banners or walls of helper prose. Use local-gateway terminology exclusively (never cloud-ops phrasing like `"online"`, `"production"`, or `"deployed"` for services). Keep placeholders and tooltips neutral and generic without leaking private workflows.
- **8-language i18n parity (`ui/src/locales/`)**: Zero hardcoded UI strings or CJK literals in `ui/src/`. Every user-facing key MUST ship across all 8 locales (`en`, `zh-CN`, `zh-TW`, `ja`, `ko`, `de`, `fr`, `es`) and pass `locales.test.ts` + `no-hardcoded-cjk.test.ts`.

## 5. Verification, Do's & Don'ts & Quick Reference

### Layered Verification Workflow

1. **Source of truth**: Update `DESIGN.md` before or alongside any visual/interaction rule change.
2. **Static & i18n gates**: `pnpm --dir ui run typecheck`, `pnpm --dir ui run lint`, `pnpm --dir ui test` (including `locales.test.ts` and `no-hardcoded-cjk.test.ts`).
3. **Build, budget & visual bounds**: `pnpm --dir ui run build`, `node scripts/preflight-scan.mjs --all`, and `node scripts/entropy-check.mjs --require-dist` (keep `jsEntryKB <= 352` per `scripts/entropy-baseline.json`, `lucideImports = 0`, zero brand icon drift). Verify both Light & Dark themes, sidebar memory popover width containment, and reduced-motion responsiveness.

### Do's & Don'ts Banlist

- **DO** reuse CSS tokens from `ui/src/index.css`, `ConfirmDialog`, `InfoTooltip`, `AppDrawer`, `RouteColorPicker`, `formatMemoryBytes`, and `formatTokensK`.
- **DO NOT** use `rounded-full` on buttons, badges, chips, cards, popovers, or toasts.
- **DO NOT** introduce hold-to-confirm buttons (`HoldActionButton`), `?` tooltip icons, `lucide-react` imports, sound effects, or decorative gradients/gradient text.
- **DO NOT** add route color dots, `✓` checkmarks, or solid black fills to project filter chips, or on-demand tool discovery badges/modals to Overview.
- **DO NOT** convert memory to `GB`, spell out `"tokens"`, omit `k` on token counts, stack nested card-in-card boxes, hardcode UI/CJK strings, or refactor unrelated UI regions.

---

> **Agent Quick-Reference Card**
> - **Surfaces**: Inset Floating Canvas (`--frame` `#ebecee`/`#0c0d10` → `--card` `#ffffff`/`#141519`, `rounded-l-[14px]`, `1px` `--border`, `244px`/`56px` sidebar, `2.75rem` drag header); sidebar memory popover strictly locked within sidebar width.
> - **Type / Radii / Motion**: Offline native locale sans (`14px` base, `tabular-nums`, `font-mono` for code/URLs/IDs only); radii `5px–12px` (`rounded-full` circles only); `transform`/`opacity` `65ms–200ms` under `<MotionConfig reducedMotion="user">`.
> - **Redlines**: `ConfirmDialog` only, `InfoTooltip` (`ⓘ`) only, `@phosphor-icons/react` only, `MB` memory / `~…k` tokens, 8-locale i18n parity, dotless/checkless neutral project chips, zero unrequested edits, `jsEntryKB <= 352` (source of truth: `scripts/entropy-baseline.json`).
