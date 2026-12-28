# Seorak design language

> **Scope:** This document governs Seorak across **both Marketing and Product Dashboard** surfaces (`packages/web/src/marketing/`, `packages/web/src/public/`, and the dashboard under `packages/web/src/`). Root [`DESIGN.md`](../../DESIGN.md) summarizes dashboard token bindings, responsive layout rules, and data-viz contracts directly under this same visual system.

## Iridescent Instrumental Minimalism

**Short name:** Ambient Instrument

Seorak is a companion for understanding agentic development. Its product and marketing surfaces should feel like a precise instrument placed in a calm, living environment. It is neither a generic SaaS dashboard nor a decorative portfolio site.

The visual language combines editorial restraint, technical evidence, and a soft chromatic atmosphere. It should make a developer feel that Seorak has taste without making the product feel vague or magical.

## Design premise

The product turns activity that is normally invisible into a small set of useful stats: state, cost, progress, outcome, and attention. The design should mirror that reduction.

- The background is ambient. It creates mood, depth, and a sense of time passing.
- The interface is instrumental. It names states clearly and gives the user a way to act.
- The product visual is evidentiary. It should make a claim understandable, not merely decorate a section.
- The motion is patient. It suggests a living system without competing with reading or interaction.

The core contrast is **soft environment, hard evidence**.

## What this is not

- Generic glassmorphism with every section inside frosted cards.
- A dark developer tool made light with a gradient background.
- A data visualization gallery full of invented charts and numbers.
- A WebGL demo where visual novelty obscures the product.
- Enterprise productivity software. Seorak is personal and direct, not managerial.

## Color system

### Noveuis Luminous Optical Spectrum

Seorak uses one unified brand color system across Marketing, Developer Docs, and the Product Dashboard. Instead of flat pure-white SaaS boilerplate, muddy dark corporate blues, or jarring two-tone clashes, Seorak pairs a **tactile cool mist-silver Light field (`#eceff4`)** and **tactical obsidian Dark field (`#0a0c10`)** with a **wide coded luminous optical glass spectrum**: single-hue backlit **Glacial Sky optical glass** across both halves of the primary CTA (airy `#a4e6ff` -> `#82d5ff` glass with `#091826` ink in Light; backlit translucent obsidian-sky glass with luminous rim and `#eef9ff` ink in Dark), and four coded backlit mode hues (**Glacial Sky**, **Electric Orchid**, **Botanical Mint**, **Solar Coral**) for Docs section pills and code tabs.

Light mode uses airy sunlit glass with deep midnight/hue-matched ink (`>= 10:1` WCAG AAA). Dark mode never slaps opaque pastel chalk onto `#0a0c10`; every colored CTA and active mode pill switches to **backlit translucent obsidian glass** with a crisp top/perimeter hue rim and high-contrast light ink (`>= 9.6:1` WCAG AAA).

| Role | Token | Light Mode | Dark Mode | Use |
|---|---|---|---|---|
| Canvas ground | `--page-bg` | `#eceff4` | `#0a0c10` | Primary page field (cool mist silver / tactical obsidian) |
| Elevated surface | `--surface-1` | `#f8fafc` | `#12161f` | Elevated porcelain cards, tables, code panels |
| Floating island | `--surface-island` | `rgba(248, 250, 252, 0.78)` | `rgba(18, 22, 31, 0.84)` | Floating Noveuis translucent Docs sidebar rail and open setup frames |
| Recessed surface | `--surface-2` | `#e3e8f0` | `#191f2b` | Code headers, table heads, inline code tokens |
| Primary ink | `--ink` | `#12151c` | `#f1f4f8` | Headlines, body emphasis, primary prose |
| Secondary ink | `--muted` | `#4b5362` | `#9ba5b5` | Body copy, descriptions, resting nav links |
| Tertiary ink | `--soft` | `#5e6778` | `#838e9f` | Mono labels, sidebar group labels, footers, quiet metadata |
| Primary CTA glass | `--mk-cta-*` | Single-hue Sky glass (`#a4e6ff` -> `#72cbff`, `#091826` ink) | Backlit obsidian-sky glass (`#eef9ff` ink, `#b8eeff` arrow) | Unified single-hue primary split CTA (`>= 10:1` AAA) |
| Mode: Guides (Sky) | `--lum-sky` | Airy Sky pill (`#0b1826` ink) | Backlit dark Sky glass (`#eaf8ff` ink) | Active `Guides` pill, sidebar fading stroke, TOC wash, code tab pill |
| Mode: MCP (Orchid) | `--lum-orchid` | Airy Orchid pill (`#1b102e` ink) | Backlit dark Orchid glass (`#f4edff` ink) | Active `MCP` pill, sidebar fading stroke, TOC wash, code tab pill |
| Mode: API (Mint) | `--lum-mint` | Airy Mint pill (`#0a2113` ink) | Backlit dark Mint glass (`#e8fff0` ink) | Active `API` pill, sidebar fading stroke, TOC wash, code tab pill |
| Mode: CLI (Coral) | `--lum-coral` | Airy Coral pill (`#261109` ink) | Backlit dark Coral glass (`#fff0e8` ink) | Active `CLI` pill, sidebar fading stroke, TOC wash, code tab pill |
| Semantic clean | `--success` | `#0f7242` | `#7ef0a6` | Dot-free `clean` / `ready` / `proceed` badges, copy confirmation |
| Semantic caution | `--warn` | `#945106` | `#ffd466` | Dot-free `stale_verification` / `caution` badges |
| Semantic blocked | `--danger` | `#ba3226` | `#ff9c86` | Dot-free `hygiene_warning` / `blocked` / `hold` badges |

### Color and surface discipline

- **Never ship flat white on white:** The `#eceff4` mist field lets `#f8fafc` reading cards and translucent floating islands lift naturally with zero heavy card borders or chunky drop shadows.
- **Single-hue split control, coded section pills, calibrated Dark physics:** Both halves of `PrimarySplitAction` (`Get Started` + `->`) stay strictly in one unified Glacial Sky optical glass family (never two competing hues across the `2px` slit). In Dark mode, both `PrimarySplitAction` and all four Docs mode pills shift to backlit translucent dark glass with luminous specular rims so dark surfaces never suffer chalky opaque pastel stickers.
- **Zero underlined UI chrome:** Never put bottom borders under active tabs (`Guides`, `CLAUDE.md`) or action links (`Read llms.txt`). Use compact backlit luminous pills for active tabs and soft pill washes for hover links.
- **Zero eyebrows above headings, zero boxes inside boxes, zero status dots:** Let Figtree `300` H1s breathe without micro-kickers above them. Render `Set Up with Your Coding Agent` as ONE open translucent directional-stroke frame with bare hairline-separated monospace text inside. Render verification statuses as clean dot-free semantic monospace capsules (`clean`, `stale_verification`, `hygiene_warning`, `unverified`).
- **Keep `#5782f0` (default royal blue), dark corporate steel-blue gradients, two-tone cotton-candy splits, opaque pastel stickers on dark surfaces, thick one-sided curved callout bars, and chunky drop shadows permanently banned.**

### Release and OG brand banner ("Optical Prism Aperture")

Social and release graphics (`packages/web/public/assets/og-image.svg` and `og-image.png`) combine deep tactical obsidian (`#05070c` -> `#111829`) and whisper-fine optical flutes with a luminous wide-spectrum containment aperture sweeping Glacial Sky (`#8ee2ff`), Periwinkle (`#b4c8ff`), Electric Orchid (`#d8bcff`), and Botanical Mint (`#8df5b0`) into an incandescent white rim, framing a calm dark optical eye around the pure `#ffffff` `SeorakMark` and `seorak` wordmark (`Figtree 500`, `>16:1` contrast, zero cards or drop shadows).

## Glass system

Glass is a material for small, floating controls. It should feel refractive and tactile, not opaque or decorative.

| Property | Current direction |
|---|---|
| Form | Squircle, generally 12 to 16px outer radius with concentric inner controls |
| Fill | Airy mist porcelain at 66 to 88% opacity on Light, backlit obsidian glass on Dark |
| Backdrop | 26px blur, 140% saturation |
| Edge | One-pixel specular optical rim (`glass.rim`) |
| Depth | Soft layered elevation shadow, plus restrained inset top specular highlight |
| Active state | Backlit Glacial Sky optical wash (`--lum-sky`), crisp contrast ink, restrained 1px lift |

Use glass for navigation, command controls, tags, menus, segmented choices, and short contextual annotations. Avoid using it for article bodies, full-page containers, dense data tables, or every feature explanation. Once glass becomes the default content surface, the hierarchy collapses.

## Typography and voice

One type system across marketing and product web (and mobile RN where bundled):

| Face | Role | Surfaces |
|---|---|---|
| **Figtree** | Sans and display: headlines, body, UI copy | Web (self-hosted), mobile RN, control plane |
| **IBM Plex Mono** | Commands, values, timestamps, states, chrome labels | Web + mobile RN (Google / Expo) |

Both are OFL-1.1, which is what lets the published dashboard carry them. Tokens (web): `--sans` and `--display` both resolve to Figtree (display is the size/tracking role, not a second face). `--mono` is IBM Plex Mono. Marketing shells use `--marketing-body` / `--marketing-display`, which alias those same tokens.

### Weight and style limits

Loaded Figtree weights: **300 / 400 / 500 / 600** (Light, Regular, Medium, SemiBold). No italic loaded.

- Prefer 400–500 for headlines; 300 for oversized stat numerals; 600 for strong UI emphasis.
- Do not request 200 or 700. Clamp to 300 / 600.
- Do not style product UI in italic. Rare semantic `<em>` in long-form blog prose may synthesize italic; that is prose-only.
- Mono is loaded at 400 and 500 only.

**These four limits are now CHOICES, not licence artefacts.** Under the previous
face they described which files had been bought: Figtree ships 300–900 and true
italics, so keeping the range narrow is a design decision about how much weight
this product's surfaces should carry, and `<em>` synthesises italic because no
italic is loaded rather than because none exists. Widening either is allowed and
costs bytes, not money.

### The tuned display values

`--display-line`, `--display-line-value`, `--display-spacing` and the `0.2em`
trailing clip room are tuned against the FACE, not chosen freely. What each is
worth, how it was measured, and which of them re-derive if the face changes
again: [`docs/reference/font-substitution-result.md`](../../docs/reference/font-substitution-result.md).

### Voice and capitalization

- Headlines are quiet, direct, and weighted toward 300, 400, or 500. They should feel stated, not advertised.
- Body copy should be short, concrete, and able to stand next to a data mark.
- Mono text should represent something specific: a command, timestamp, measurement, state, or boundary.
- Keep labels short. Never use em dashes or middots in prose (middots are reserved strictly for browser tab `documentTitle` / `META`).

#### Capitalization rule (Title Case for UI and Docs Headings, Sentence Case for Prose)

Use consistent **AP / Apple Title Case** across every UI control, button, navigation link, Docs sidebar item, Docs page H1, Docs section H2/H3, callout title, step title, card title, and pager (`Get Started`, `Copy as Markdown`, `CLI Reference`, `Command Overview`, `MCP Server`, `Agent Rules`, `Drop-in Agent Rules and Prompts`, `Verify Run Handoff`, `Swarms and Survival`). Capitalize principal words; keep short articles, conjunctions, and prepositions (`a`, `an`, `and`, `as`, `at`, `by`, `for`, `from`, `in`, `of`, `on`, `or`, `over`, `the`, `to`, `via`, `vs`, `with`) lowercase unless first or last.

Use **Sentence case** strictly for full-sentence body copy, ledes, table descriptions, and the Home hero thesis sentence (`The performance layer for agentic development.`).

Three explicit exceptions apply:

1. **Proper nouns, brands, acronyms, and formal specs:** `Seorak`, `Claude Code`, `Codex`, `Cursor`, `Gemini CLI`, `Antigravity`, `OpenCode`, `MCP`, `HTTP`, `API`, `CLI`, `TLS`, `SQLite`, `OpenAPI`, `Markdown`, `LaunchAgents`, `macOS`, `TypeScript`, `Python`, `JSON`, `OAuth 2.1`, `PKCE`.
2. **Tracked uppercase `IBM Plex Mono` micro-chrome (`0.63rem` to `0.68rem`, `+0.08em` to `+0.10em` tracking):** Sidebar group headings (`GET STARTED`, `CONCEPTS`), table column headers (`STATUS`, `HANDOFF VERDICT`), `ON THIS PAGE`, and Noveuis mono outline action buttons (`COPY SETUP PROMPT`, `ALL NOTES`, `PREV`, `NEXT`). Never place eyebrows above page H1s and never apply `text-transform: uppercase` to Figtree prose or headings.
3. **Verbatim code identifiers and filenames:** `CLAUDE.md`, `AGENTS.md`, `llms.txt`, `seorak verify`, `handoff.verdict`, `testFilesDeleted`.

Native iOS widgets / Live Activities stay on system text styles (Dynamic Type). Terminal uses the host face.

Preferred vocabulary: **stat, trace, state, outcome, surface, derive, ship, survive, stall, notice, attention**.

Say **stat**, never "signal", in anything a visitor or user reads (`npm run copy:check` enforces it on product source).

Avoid: **insight, analytics platform, optimize, supercharge, leverage, productivity management, copilot**.

## Motion

Motion has three levels.

| Level | Duration and purpose | Examples |
|---|---|---|
| Immediate | 150 to 220ms | Hover, focus, button and menu response |
| Structural | 220 to 500ms | Disclosure, panel transition, route-local emphasis |
| Atmospheric | 20 to 60s | Field drift, slow material movement |

Only one animated focal object should compete for attention in a viewport. Pause, simplify, or remove nonessential movement under `prefers-reduced-motion`. Every animated primary visual needs a static fallback that preserves the page's composition.

### Hover and focus language

Every interactive response lives in the Immediate tier (`140ms - 220ms`, `cubic-bezier(0.23, 1, 0.32, 1)`) and obeys one rule: the luminous Glacial Sky optical surface responds while data evidence stays anchored in deep ink. Nothing bounces or scales wildly.

| Role | Elements | Response |
|---|---|---|
| Glass control | nav marks, menu button, segmented pills, range toggles | backlit Glacial Sky optical wash, specular rim, soft elevation, 1px lift (`0ms` snap on high-frequency toggles) |
| Focus-one | charts, treemaps, story pills | hovered item sharpens; siblings dim quietly so evidence isolates |
| Sliding indicator | menus and lists | a single translucent optical wash tracks the active row |
| Primary ink action | primary split controls | one-pixel lift, arrow brightens, arrow marquee-swaps cleanly inside the clip |
| Editorial text | prose, blog, and inline links | faint underline darkens to ink; interactive buttons use pill wash rather than underlines |

The primary action stays clean and recognizable: the arrow advances forward through the button. It must not reach for cursor-following light, magnetic pull, or any effect that reads as a demo trick. Hold the lift and freeze the marquee under `prefers-reduced-motion`.

### Button hierarchy (Noveuis-evolved luminous optical controls)

The site has four distinct control families tuned to compact Noveuis precision proportions against oversized `Figtree 300` display type:

- **Primary split action (`PrimarySplitAction`):** Precision `34px` hero (`30px` scrolled sticky header, `8px` / `7px` radius, `2px` slit, zero outer shadow mud) built as ONE unified single-hue Noveuis backlit Glacial Sky optical glass lens: airy sky glass label (`#a4e6ff` -> `#82d5ff`, `#091826` ink) + one-step deeper sky glass arrow cap (`#92dfff` -> `#72cbff`, `#091826` marquee arrow) on Light; backlit translucent obsidian-sky glass (`#eef9ff` ink, `#b8eeff` marquee arrow, glowing sky rim) on Dark. Use strictly for the single forward activation action: `Get Started`.
- **Outline fading-stroke control (`OutlineActionButton`, `COPY SETUP PROMPT`, `Copy as Markdown`, and Docs pagers):** Noveuis `1px` masked directional fading perimeter stroke (`--mk-stroke-left` / `--mk-stroke-right`), compact `34px` hero / `32px` callout / `28px` utility height over translucent glass wash. Leading edge illuminates in the active bright hue (`--docs-mode-stroke` / `--mk-stroke-hover-left`) on hover.
- **Luminous coded mode and tab pills (Docs header + code panels):** Compact `28px` header pills and `26px` code panel tabs (`Guides` Sky, `MCP` Orchid, `API` Mint, `CLI` Coral) with sunlit top inner bloom and calibrated dark ink (`>10.5:1`), zero underlines.
- **Floating Noveuis island and TOC states:** The Docs sidebar floats as a translucent `16px`-radius frosted glass island (`--surface-island`); active rows carry `--docs-mode-wash` with a Noveuis `1px` directional fading mode perimeter stroke (`--docs-mode-stroke`). Active right-rail TOC links lift into a borderless `--docs-mode-wash` pill (zero vertical grey line).

Do not use the outline action control as the primary CTA. Do not put a top-left Home/back control in the marketing chrome. Use the centered nav, breadcrumbs, or in-content controls for orientation instead.

## Layout and hierarchy

The site uses a floating-control frame around a single dominant thought. On Home, the figure can carry the identity. On What, Why, and How, the paragraph carries the thought until a visual can prove it.

### Shared frame

- Keep the compact navigation at the top center.
- Keep page content out of large opaque containers.
- Let desktop pages use generous negative space, but do not force a visible object where text is clearer.
- On smaller screens, stack the thought, evidence, and action. Do not preserve desktop emptiness at the expense of comprehension.

### Hierarchy rule

Each route gets one dominant thought in its first fold. The proof visual must prove that thought and must not compete with the copy.

```
navigation

page thought + subtitle

proof visual

single action
```

Do not place a centered decoration between unrelated copy blocks. If an object is not evidence, remove it.

## Visual media decision framework

Choose the medium according to the claim being made.

| Medium | Use it when | Do not use it when |
|---|---|---|
| WebGL or shader | The job is atmosphere, material, or an abstract identity gesture | The user needs to understand a product behavior, trust boundary, or number |
| Real product visualization | The page makes a claim about a stat, session, or outcome | The product does not yet support the shown data or interaction |
| Diagram | The page explains a mechanism, path, or trust boundary | A screenshot or data trace would be more direct |
| Product screenshot | The product is visually mature and the exact interface adds proof | It would force a dashboard screenshot into an editorial story |
| Static illustrative system | The concept needs a durable, responsive fallback | A real product trace can prove the claim better |

Never invent performance statistics. Example session data is allowed when it derives from actual product schema and is marked as an example. A diagram should name exactly what is local, what is derived, and what is sent.

## Statement + Proof Visual

What, Why, and How follow the Pricing page rhythm: centered title, short subtitle, then one concrete visual below.

The visual is allowed only when it proves the sentence. No random chart, fake stat strip, decorative icon, glossy device, generic human-machine image, or abstract point-cloud object should carry these pages.

The pages can name built stats: timing, token-derived cost, stalls, commit state, and on-branch line survival. They must also respect the boundary: code and prompts stay local. They should not imply code understanding, prompt analysis, developer scoring, or personalized effectiveness.

Route visuals:

- **What:** events from Claude Code and Codex feed the local collector, fan out into real stat categories, become a Seorak record, and return to the developer.
- **Why:** a plain trend visual shows cost, stalls, and durable changes over time. It has no invented numeric values and no benchmark claim.
- **How:** a local derivation boundary shows machine-local collection, with only derived stats ever crossing it.

## Route Architecture

What, Why, and How are single-viewport statements: each states one verified idea
and then shows one proof visual. Do not add scrolling to them merely to make a
route feel more complete. Add another route only when there is another idea
worth stating.

Home is the exception. It is one pinned scene that plays with the scroll, from
the headline to the footer (`pages/home/mountain/mountainScene.ts`).

### Home: identity and invitation

**Purpose:** Make Seorak memorable before explaining everything.

**Primary visual:** Seoraksan, the mountain Seorak is named for, drawn as points from real elevation data. It is an emotional, identity-level object, not a literal product demonstration. Nothing is drawn on the mountain: no contours, texture, labels, or peak names.

**Sequence:** The headline stands over the ridge. Three glass panels rise with Insight, Intervention, and Introspection already on them. The panels run together into one pane while the points leave the mountain as six ribbons, one for each agent: "Your agents move fast." The pane opens and draws the ribbons straight into tracks: "Seorak makes it readable." Some of the runs blow away and the rest turn sky blue: "And shows you what lasts." Then the points come down as the mountain in the footer, in front of the thin `seorak` wordmark.

**Rules:** Every position comes from scroll and time, so scrolling back plays the scene backwards. Glass always holds words or does something to the points behind it; an empty panel is not decoration. The tracks carry no numbers, labels, or outcomes, because an invented run would read as a real one. Do not add a second scene or a stack of headline-and-picture sections to this page.

**Medium:** Raw WebGL2 with no library, in a lazy chunk. The words are in the startup chunk and the page reads in full without the scene. Reduced motion, missing WebGL2, a software renderer, and a machine that cannot keep up all get the still page: a picture of the mountain, then the same words in order. Between those two, the scene lowers its own detail when frames run long.

**Credit:** The terrain is Copernicus data. Its source and liability notice in the footer is a licence condition and stays wherever the terrain does.

**Mobile treatment:** The same scene with fewer points, stacked panels, and a pane as wide as the screen. The pane does not follow a finger.

### Surfaces: one object, three contexts

**Purpose:** Show that terminal, web, and mobile are equal surfaces of the same record, not three tabs in a feature picker.

**Composition:** Use the home frame: top-center navigation, a persistent point-cloud figure, the selected surface assembled behind it, and a bottom-left lockup. The lockup starts with a lowercase breadcrumb such as `seorak / terminal`, then a role-based headline and one grounded paragraph. The bottom row says `Switch to` and shows only the two sibling surface pills.

**Visual standard:** The background device must be detailed enough to recognize the surface by structure: terminal chrome and rows, browser chrome and panes, phone hardware and Live Activity shape. It may not rely on fake labels, fake metrics, or dashboard text. One stable lavender tell marks the live object.

**Navigation:** Do not show the top-left back button on dedicated surface pages. The breadcrumb handles orientation, and the other-surface pills handle lateral movement.

### Blog: the public record

**Purpose:** Give the written record a calm editorial index, not another marketing proof page.

**Composition:** Use the centered marketing nav only. Do not show the top-left Home/back control on the blog index. The first lockup should be just `Blog` with the current post count as a small superscript. Filters, search, and view controls follow as the evidence/navigation layer.

**Controls:** Category filters use the glass peer-link treatment. The in-row `Read` affordance uses a secondary split-glass shape: label squircle plus icon squircle, not the ink primary CTA. Its icon squircle uses the same clipped two-icon marquee idea as the primary split action, adapted to the arrow direction. The outline action control is reserved for page movement such as `All notes`, `Prev`, and `Next`; it should not be used as a category chip.

**Copy:** Do not add an eyebrow, abstract lede, or explanatory thesis above the posts. The posts themselves carry the argument.

### What: the record

**Purpose:** Make the measured object concrete without fabricating a session dashboard.

**Current composition:** Centered statement, then the ingest-to-stats flow.

**Copy:** Say what Seorak tracks: state, duration, token-derived cost, stalls, commit state, and whether changed lines were still on the branch later.

**Medium:** HTML and CSS. No fake dashboard interaction, no invented metric values.

### Why: the missing context

**Purpose:** State why cost by itself is not enough.

**Current composition:** Centered statement, then a plain trend visual on the default field.

**Copy:** Say why the bill is too thin: the useful part is seeing how cost, stalls, and durable changes move over time.

**Medium:** SVG on the page field. No background card, no benchmark statistic, no simulated product interaction.

### How: the derivation boundary

**Purpose:** State the privacy boundary plainly.

**Current composition:** Centered statement, then a local derivation boundary.

**Copy:** Say how the record exists: a local collector watches tool-exposed events, derives counts and state on the machine, and keeps the record there. On Free, nothing is sent to Seorak. When the developer connects a service for remote access, only derived stats travel to it, never code or prompts.

**Medium:** HTML and CSS. No lock icon, no privacy theater, no simulated controls.

The `npx seorak setup` command stays on Home and in the menu because
it is the product activation path, not a visual requirement for this page.

## Implementation rules

- Build primary product visuals in HTML, SVG, or CSS before considering canvas. They are easier to inspect, make responsive, and support accessibly.
- Use WebGL only for an ambient layer that can fail without hiding information.
- Keep information-bearing visualizations in the DOM. Provide semantic labels and text equivalents for important states.
- Do not make a primary page claim depend on hover, autoplay, or animation completion.
- Mark all illustrative data as an example until it is connected to product data.
- Give the active navigation item a visible active state and `aria-current="page"`.
- Test desktop, small mobile, reduced-motion, and no-WebGL compositions before treating a visual as complete.

## Review checklist

Before adding a section or visual, ask:

1. What exact product claim is this proving?
2. Is this the one primary visual for the fold, or is it competing with one?
3. Would the page still communicate if WebGL and animation did not load?
4. Is the color semantic, atmospheric, or both? If both, split it.
5. Is glass serving interaction, or merely filling space?
6. Is the copy concrete enough to live beside a measurement or diagram?
7. Does the visual respect the product's actual data and privacy boundaries?
