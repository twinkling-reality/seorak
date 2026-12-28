---
name: Seorak
description: Unified Ambient Instrument design system across Seorak marketing and product dashboard surfaces.
canonical: packages/web/DESIGN_LANGUAGE.md
colors:
  page-bg-light: "#eceff4"
  surface-1-light: "#f8fafc"
  ink-light: "#12151c"
  muted-light: "#4b5362"
  hairline-light: "rgba(18, 21, 28, 0.09)"
  brand-light: "#8ee2ff"
  brand-ink-light: "#0b1826"
  brand-edge-light: "#d8bcff"
  brand-text-light: "#0f628a"
  page-bg-dark: "#0a0c10"
  surface-1-dark: "#12161f"
  ink-dark: "#f1f4f8"
  muted-dark: "#9ba5b5"
  soft-dark: "#838e9f"
  hairline-dark: "rgba(241, 244, 248, 0.09)"
  brand-dark: "#7edbff"
  brand-ink-dark: "#081420"
  brand-edge-dark: "#cfb0ff"
  brand-text-dark: "#8ce0ff"
  status-clean-light: "#0f7242"
  status-clean-dark: "#7ef0a6"
  status-caution-light: "#945106"
  status-caution-dark: "#ffd466"
  status-blocked-light: "#ba3226"
  status-blocked-dark: "#ff9c86"
typography:
  display-page:
    fontFamily: "Figtree, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "2.8rem"
    fontWeight: 300
    lineHeight: 0.96
    letterSpacing: "-0.08em"
  display-section:
    fontFamily: "Figtree, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "1.875rem"
    fontWeight: 300
    lineHeight: 1.02
    letterSpacing: "-0.06em"
  display-value:
    fontFamily: "Figtree, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "2.4rem"
    fontWeight: 300
    lineHeight: 1.02
    letterSpacing: "-0.055em"
    fontFeature: "tnum"
  body:
    fontFamily: "Figtree, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: "-0.01em"
  mono:
    fontFamily: "IBM Plex Mono, SF Mono, ui-monospace, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: 1.4
    fontFeature: "tnum"
---

# Design System: Seorak (Ambient Instrument)

Seorak uses one unified visual language across Marketing and Product Dashboard surfaces: **Iridescent Instrumental Minimalism ("Ambient Instrument")**, authored in [`packages/web/DESIGN_LANGUAGE.md`](packages/web/DESIGN_LANGUAGE.md).

This file is the dashboard token and implementation reference under that single visual system.

## Core Principles

- **Tactile mist-silver and obsidian field:** Large content surfaces sit on cool mist silver `#eceff4` (Light) or tactical obsidian `#0a0c10` (Dark) so elevated `#f8fafc` / `#12161f` porcelain sheets and translucent floating islands lift naturally with quiet `1px` hairlines (`rgba(18, 21, 28, 0.09)` / `rgba(241, 244, 248, 0.09)`), zero flat white-on-white slabs, and optical text alignment.
- **Refractive glass strictly on floating chrome and rails:** Use `glass.sheet` / `glass.sheetStrong` + `glass.rim` (`13-16px` squircle radius, `blur(22px-26px) saturate(135%)`) for floating sidebar islands, navigation pills, segmented range toggles, search/jump triggers, dropdowns, floating popovers, and modal dialogs. Never wrap dense tables or page bodies in glass.
- **Wide coded luminous spectrum:** Deep ink (`#12151c` / `#f1f4f8`) carries headings, prose, and retrospective visualizations (`--viz-fill: var(--ink)`). Single-hue backlit Glacial Sky optical glass (`#a4e6ff` -> `#72cbff` with `#091826` ink on Light; backlit translucent obsidian-sky glass with `#eef9ff` ink on Dark) anchors primary actions, paired with four section-coded luminous hues (`--lum-sky`, `--lum-orchid`, `--lum-mint`, `--lum-coral`) that similarly shift to backlit translucent dark glass in Dark mode. Zero underlined tabs, zero eyebrows above H1s, and zero decorative status dots.
- **Unified controls & quiet live instrumentation:** All segmented switches and range toggles share one concentric-squircle `SegmentedControl` / `RangePills` geometry (`32px` md / `28px` sm, `11px` / `9px` outer radius, `9px` / `7px` inner backlit Glacial Sky active pill). Range refetches (`7d -> 30d / 90d`) keep prior data visible at calm `0.62` attenuation while sweeping a luminous Glacial Sky hairline along the active pill, never injecting raw `"Updating ..."` text. `LiveFreshness` renders as a dot-free hairline capsule (`Live` | `Updated just now` in tabular IBM Plex Mono), switching to `Reconnecting` on stale polls.
- **Typography & casing:** Figtree (`300 / 400 / 500 / 600`, OFL-1.1 self-hosted) paired with IBM Plex Mono (`400 / 500`, tabular numerals) for stats, timestamps, labels, and commands. Oversized stat numerals use Figtree `300` with tuned `--display-line-value: 1.02` and tight tracking. UI headings, tabs, buttons, KPI labels, and table headers follow AP / Apple Title Case; explanatory prose and hints stay in Sentence case.
- **Project identity:** Real local repo icons served strictly on loopback (`127.0.0.1`, Tier 1, with optional local custom override in Settings -> Projects) layered cleanly over an honest 2-letter typographic monogram fallback derived from the project's actual name (`SE`, `TC`, `PA`) at every size (`xs` through `lg`) inside a single-hue squircle tile from `projectHues()`, never arbitrary made-up symbols.

## Color & Surface Tokens

Source of truth: [`packages/web/src/app.css`](packages/web/src/app.css) and [`packages/web/src/styles/tokens.css`](packages/web/src/styles/tokens.css).

### Light Mode

- **Field (`--page-bg`):** `#eceff4` (cool atmospheric mist silver)
- **Elevated / Recessed surface (`--surface-1` / `--surface-2`):** `#f8fafc` / `#e3e8f0`
- **Floating island (`--surface-island`):** `rgba(248, 250, 252, 0.78)`
- **Ink (`--ink`):** `#12151c`
- **Secondary / Tertiary ink (`--muted`, `--soft`):** `#4b5362` / `#5e6778` (both clear WCAG AA >= 4.9:1 on `#eceff4` and `#f8fafc`)
- **Hairline / Divider (`--hairline`, `--divider`):** `rgba(18, 21, 28, 0.09)`
- **Ghost / Hover (`--ghost`, `--hover-bg`):** `rgba(18, 21, 28, 0.045)` / `rgba(18, 21, 28, 0.048)`
- **Primary Brand & Mode Spectrum:** Glacial Sky (`#8ee2ff` / `#0b1826` ink), Electric Orchid (`#d8bcff` / `#1b102e` ink), Botanical Mint (`#8df5b0` / `#0a2113` ink), Solar Coral (`#ffb594` / `#261109` ink)

### Dark Mode

- **Field (`--page-bg`):** `#0a0c10` (tactical obsidian)
- **Elevated / Recessed surface (`--surface-1` / `--surface-2`):** `#12161f` / `#191f2b`
- **Floating island (`--surface-island`):** `rgba(18, 22, 31, 0.84)`
- **Ink (`--ink`):** `#f1f4f8`
- **Secondary / Tertiary ink (`--muted`, `--soft`):** `#9ba5b5` / `#838e9f` (both clear WCAG AA >= 5.9:1 on `#0a0c10` and `#12161f`)
- **Hairline / Divider (`--hairline`, `--divider`):** `rgba(241, 244, 248, 0.09)`
- **Primary Brand & Mode Spectrum:** Glacial Sky (`#7edbff` / `#081420` ink), Electric Orchid (`#cfb0ff` / `#190e2b` ink), Botanical Mint (`#7ef0a6` / `#081e10` ink), Solar Coral (`#ffa680` / `#240f08` ink)

### Multi-Agent & Data-Viz Hues

- **Single-hue series & heat ramps:** Primary retrospective bars, sparklines, diverging stems, minimaps, and waterfall lanes use single-hue `--viz-series` (`#0ea5e9` / `#38bdf8`) vertical washes and crisp `2px` strokes with zero multi-stop rainbow gradients, zero Gaussian neon blur filters, and zero decorative cap dots. Thermal and cadence visualizations use the cohesive Glacial Sky `--viz-heat-low` through `--viz-heat-peak` optical mineral ramp.
- **Categorical & file layers (`--viz-cat-*` / `--viz-seq-*`):** Validated 6-hue light/dark sets in `styles/tokens.css`, with 45-degree diagonal hatching (`--hatch-free`) strictly for unused headroom (`Free` disk) and idle wait spans. Tooltips across every chart share `glass.sheetStrong` + `glass.rim`.
- **Persistent 6-agent hues (`--agent-*`):** Claude Code (`#d97742` / `#e38c5b`), Codex (`#3b9d73` / `#4cc38e`), Antigravity (`#5b8ce6` / `#78a5f2`), Cursor (`#8f7ae5` / `#a896f2`), Gemini CLI (`#2aa3b8` / `#46bfd4`), OpenCode (`#c96ea8` / `#db88bd`), Unknown (`--soft`).

## Layout & Responsive Breakpoints

- **Sidebar shell & Ask panel:** Floating `16px`-radius translucent `--surface-island` rail (`188px` expanded / `56px` collapsed, `10px` margin, BrandMark header, backlit Glacial Sky active nav rows, refractive glass `Jump` (`Cmd+P`) and `Ask` (`Cmd+K`) triggers, `ProjectSquircle` repo marks). Main content holds a centered `1320px` measure. Opening Ask temporarily folds the sidebar to `56px` so main content breathes cleanly; at `>= 1280px` the main column reserves right padding for the panel, while at `<= 1279px` Ask overlays with a frosted click-away scrim.
- **Responsive thresholds (usable down to half-screen split with zero horizontal overflow):**
  - `>= 1200px`: Full desktop layout, user-controlled sidebar expand/collapse, generous `48px` horizontal content padding.
  - `768px - 1199px`: Auto-collapsed `56px` rail, KPI strip wraps `6 -> 3x2`, two-column detail panes stack cleanly, `24px - 32px` content padding.
  - `< 768px`: Open centered narrow notice on `--page-bg`.

## Product Copy & Safety Contracts

- Enforced by `scripts/check-product-copy.mjs`: zero em dashes (`U+2014`), zero middots (`U+00B7`), and never say `"signal"` in user-facing copy. Prefer `"stat"`, `"reclaimable"`, and `"needs your review"`.
- Footprint cleanup follows ADR 011: `SEORAK_RESOURCES=1` is off by default, passive safe summary sits inline, and any `needs_review` action opens the focus-trapped refractive glass `ReviewConfirmDialog` requiring every reason checkbox ticked before confirmation.
- Motion stays patient (`140ms - 320ms`, `0ms` snap on `Cmd+K` open/close and range toggles) and honors `prefers-reduced-motion`.
