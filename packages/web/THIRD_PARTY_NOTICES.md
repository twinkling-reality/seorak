# Third-party notices (web assets)

Seorak vendors the product typeface and semantic SVGs for dashboard display.
Icons identify detected stack/toolchain values in Compare and related views -
descriptive use, not product endorsement.

## Figtree (product sans and display)

**Source:** [erikdkennedy/figtree](https://github.com/erikdkennedy/figtree) via
`@fontsource/figtree 5.3.0`
**License:** [OFL-1.1](https://openfontlicense.org/), full text at
[`packages/dashboard/LICENSES/OFL-1.1-Figtree.txt`](../dashboard/LICENSES/OFL-1.1-Figtree.txt)
**Vendored:** 2026-08-04 (`figtree-web`)
**Verified against upstream:** 2026-08-04, all four files byte-identical to the
pinned package

**Four `.woff` cuts** under `public/fonts/` at 300 / 400 / 500 / 600, named by
the `@font-face` block in `src/app.css`. That is the whole vendored font set in
this repository.

Re-sync: `node packages/web/scripts/sync-fonts.mjs`

**This is checked, not just recorded.** Every copy is byte-identical to a file
its pinned package ships;
[`docs/reference/vendored-assets.json`](../../docs/reference/vendored-assets.json)
records a digest over the collection and `npm run vendored-assets:check`
recomputes it offline. `packages/dashboard/scripts/build-package.mjs` asserts
the same relation before it will stage any font binary at all, reading the
staged files by magic bytes rather than by extension.

## IBM Plex Mono (values, commands, chrome labels)

**Source:** IBM Corp. via `@fontsource/ibm-plex-mono`
**License:** [OFL-1.1](https://openfontlicense.org/), full text at
[`packages/dashboard/LICENSES/OFL-1.1-IBM-Plex-Mono.txt`](../dashboard/LICENSES/OFL-1.1-IBM-Plex-Mono.txt)

Imported at 400 and 500 by `src/main.tsx`, so the bundler embeds the binaries
under `dist/assets/`. Nothing is vendored for it and there is no copy in this
repository to drift.

## Simple Icons (stack badges)

**Source:** [simple-icons/simple-icons](https://github.com/simple-icons/simple-icons) v15.0.0  
**Collection license:** [CC0-1.0](https://creativecommons.org/publicdomain/zero/1.0/)  
**Vendored:** 2026-07-06 (full registry sync)  
**Verified against upstream:** 2026-08-04, all 72 files byte-identical to v15.0.0

**72 icons** under `public/assets/stack/` - languages (24), frameworks (22),
package managers (14), file categories (7), branch work (5).

Re-sync: `node packages/web/scripts/sync-stack-icons.mjs`

Slug aliases (enum id -> Simple Icons slug) are documented in
`packages/web/scripts/sync-stack-icons.mjs`.

Individual logo trademarks remain with their respective owners. Per-icon
license: [simpleicons.org](https://simpleicons.org).

[`docs/reference/vendored-assets.json`](../../docs/reference/vendored-assets.json)
records a digest over all 72 files and `npm run vendored-assets:check`
recomputes it offline.

## AI coding tools: removed

**There are no vendored AI-tool marks under `public/assets/`, and
`src/lib/toolMeta.ts` renders a colored letter for every tool instead.**

Thirteen unpinned files were audited against upstream on 2026-08-04 and removed
because eight of the thirteen could not be pinned to `simple-icons`. Restoring
any third-party mark requires a collection entry in
[`docs/reference/vendored-assets.json`](../../docs/reference/vendored-assets.json)
with upstream provenance and digest.

## Seorak brand assets

Original Seorak marks are not third-party content and are not covered by the
licences above. Apache-2.0 section 6 grants no trademark rights; see
[TRADEMARK.md](../../TRADEMARK.md), which is a draft.
