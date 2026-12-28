# Storefront quality harness

It renders the storefront's registered variants and measures them in a browser. It has two parts:

- **The section gallery** (`apps/storefront/src/gallery/`, served by `apps/storefront/scripts/gallery-server.mjs`) renders the real storefront pages through Vite over a fixture store and a fixture API. It needs no API, database or secret.
- **The audit** (`scripts/storefront-quality.mjs`) opens each gallery entry in headless Chromium at 390, 768, 1280 and 1440 px, runs the checks, takes screenshots and writes a report.

It does not cover every installed app or a whole buyer journey. For composed pages, transitions and what you may claim from a run, see [UI verification](UI-VERIFICATION.md). For production timing, use `pnpm perf:storefront`: the gallery renders in Vite dev mode.

## Run it

```sh
pnpm exec playwright install chromium         # once
pnpm quality:storefront                       # start the fixture gallery, audit every entry
pnpm quality:storefront --family section:hero # only some families (prefix match)
pnpm quality:storefront --only listing,token  # only entries whose id contains one of these
pnpm quality:storefront --widths 390,1280     # other widths
pnpm gallery:storefront                       # only the gallery: http://127.0.0.1:4799/__gallery/
pnpm quality:storefront --base-url http://127.0.0.1:4799                    # audit a gallery that runs already
pnpm quality:storefront --base-url http://localhost:4322 --paths /,/cart    # audit real pages of a running `pnpm dev`
```

A full run is about 390 entries and takes more than 10 minutes with 4 pages at a time (`--concurrency`).

Output goes to `.quality/storefront/` (gitignored): `index.html` (findings beside screenshots), `results.json`, `shots/<entry>/<width>.jpg` and, with a baseline, `diffs/`.

For a visual diff, run once with `--update-baseline`: it keeps the screenshots in `.quality/storefront-baseline/` (or `--baseline <dir>`), unless a gating check failed. Later runs report `visual-diff` when more than 0.5% of the pixels change.

## What it checks

Each check looks only at the entry's region: a section, the header, the footer, the main content or the whole page. These findings gate (exit code 1):

| Rule | What | Can be allowlisted |
|---|---|---|
| axe rules, `serious` and `critical` | WCAG 2.0 to 2.2, A and AA | yes |
| `overflow` | An element in the region makes the page scroll sideways | yes |
| `print-layout` | A printed receipt's cards leave the print grid | yes |
| `render` | The page answers 4xx or 5xx | no |
| `interaction` | A required action failed or did not reach its declared result | no |
| `focus-missing` | The region is not on the page: the variant rendered nothing | no |

These are reported only: `overflow-outside-focus`, `keyboard-unreachable` (also: a pointer cursor on something that is not a control), `focus-visible`, `layout-shift` (CLS above 0.1), `img-dimensions`, `color-contrast-review` (text over a photo or gradient that axe cannot measure: check it by eye), `contrast-dark-preference`, `lang`, `dir`, `lang-of-parts`, `console-error` and `visual-diff`.

To accept a gating finding, add it to `scripts/storefront-quality/allowlist.json` with a reason: `{ "entry": "<id or glob>", "rule": "<rule>", "widths": [390], "reason": "..." }`. Fix the component instead where you can; the list is empty today.

A required interaction is recorded as `passed`, `failed`, `not-run` or `not-applicable` (excluded by its `maxWidth`). A click needs an `expectVisible` selector; a selection or typed text must persist. A failed action stops that width: the harness keeps a failure screenshot and does not measure the wrong state. An empty entry selection fails.

## What it cannot show

- Storage is cleared at every navigation, motion is reduced, only Chromium runs, and screenshots are taken at the top of the page. So it says nothing about sticky positions after a scroll, session recovery, normal motion or other browsers.
- Settings vary one at a time, not in pairs.
- `integration:noor` loads a real packed app (its module, stylesheet and islands) through the production host. It covers product tabs, listing, cart, landing checkout and headers, not scroll, anchor, focus or recovery journeys.

## How to add a section

Entries come from the theme registry and its Zod schemas: every enum value, boolean and literal of a section's or block's settings is an entry, with no change to the gallery.

1. Add the type to `packages/shared/src/storefront-theme/sections.ts` and its renderer.
2. Add realistic content in `apps/storefront/src/gallery/section-content.ts`: what a merchant fills in, with Bangla text, and one item without a photo where it applies. Put the options of a discriminated union (for example product sources) in `alternatives`.
3. If the section reads new data, answer that read in `apps/storefront/src/gallery/api.ts`. The gallery index lists each entry's `unanswered` reads.
4. Run `pnpm quality:storefront --family section:<type>`.

No route may import `src/gallery/`. `pnpm check:dist-secrets` fails when the built storefront names the gallery; deploys run it, so run it yourself after a standalone `astro build`.

## Accessibility rules for components

The tokens are in `apps/storefront/src/styles/theme-foundation.css`. Components read them and never set their own numbers.

- **Focus ring:** `--focus-ring-width`, `--focus-ring-offset`, `--focus-ring-color` (WCAG 2.4.7). A component draws its own ring only where the shared one cannot show (inside a scroll list, on a coloured surface), and on the control itself, never on a child.
- **Minimum target:** `--target-min` (24px, WCAG 2.5.8) for buttons, summaries, selects and text fields. A list of links sets `min-block-size: var(--target-min)` on its links. A check box is 14px, so its row pitch is its clear space: listing `rowPitch` is at least 24.
- **Names hold the visible text** (WCAG 2.5.3). No `aria-label` on a control that shows words, and no `aria-hidden` on those words. Where a style shows only the icon, keep the words visually hidden. Text on a primary tint uses `text-primary-ink`, not `text-primary`.
- **Lists of results do not use `content-visibility`.** The stand-in size shifts the page when the real one arrives, and the stand-in boxes overlap the controls below.
