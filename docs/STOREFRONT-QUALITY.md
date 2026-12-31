# Storefront quality harness

It renders the storefront's registered variants, and combinations of their settings, and measures and uses them in a browser. Its parts:

- **The section gallery** (`apps/storefront/src/gallery/`, served by `apps/storefront/scripts/gallery-server.mjs`) renders the real storefront pages through Vite over a fixture store and a fixture API. It needs no API, database or secret.
- **The audit** (`scripts/storefront-quality.mjs`) opens each gallery entry in headless Chromium at 390, 768, 1280 and 1440 px, runs the checks, takes screenshots and writes a report.
- **The combinations** (`--pairs`, `scripts/storefront-quality/pairs.mjs`) open pages that together hold every pair of settings that can share a screen, and judge them as a designer would ([below](#combinations-and-the-design-rules)).
- **The pictures** (`--pictures`, `apps/storefront/src/gallery/pictures.ts`) put every kind of picture merchants have into every place for one, in every look ([below](#pictures-and-icons)).
- **The buyer** (`--press`, `press.mjs`) uses the shop: every control pressed and the screen watched frame by frame ([below](#the-shop-used-like-a-buyer)).
- **Numbers and speed** (`--numbers`, `--speed`): how compact each built-in theme is, the rhythm of its spaces, and Lighthouse ([below](#numbers-and-speed)).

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

```sh
pnpm quality:storefront --pairs quick                     # 260 pages, 90% of all pairs
pnpm quality:storefront --pairs deep                      # every pair (about 1,000 pages), then every setting alone
pnpm quality:storefront --pairs quick --only singles      # only the last: which settings say nothing
pnpm quality:storefront --pairs quick --only look=noor,page=product   # pages with these settings; or numbers: --only 12,40
pnpm quality:storefront --pictures                        # every place for a picture or an icon: 370 pages
pnpm quality:storefront --press quick                     # the shop used like a buyer: 136 pages
pnpm quality:storefront --press deep                      # every page of the goods and the pairs
pnpm quality:storefront --press quick --only page=cart    # or --only goods-1-7
pnpm quality:storefront --numbers                         # compactness and rhythm of each built-in theme
pnpm build && pnpm quality:storefront --speed             # Lighthouse on each built-in theme (--only noor)
pnpm build && pnpm quality:storefront --sheets            # every page of the built shop links the styles of what it draws
pnpm quality:storefront --known-cases                     # every rule on pages it must and must not report
```

`--seed` gives another set of pages with the same pairs, `--pages` and `--servers` how many work at once (by default as the machine has processors).

The judges draw a page in the fonts a buyer's device has, for all Arabic and for Bangla until the web letters arrive: how far a page moves, and where a line breaks, depends on them. macOS has its own. A bare Linux draws Bangla in FreeSans and Arabic in DejaVu Sans, which no buyer has, so there the first run unpacks Android's (Noto Sans Bengali, Arabic and Symbols) from the system's package source into `node_modules/.cache/device-fonts` (`browserOptions`, `gallery.mjs`; nothing is installed). Without `apt-get` it says so and uses the machine's own.

A full run of the entries is about 390 and takes more than 10 minutes with 4 pages at a time (`--concurrency`).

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

## Combinations and the design rules

A theme's own cart, checkout, receipt and account are drawn as a save leaves them, compiled (`entryTheme`): without that the judged checkout is one no shop has. `apps/storefront/src/gallery/combinations.ts` holds the factors: the page, the theme (the store's own or Noor), every closed token and block setting (read from their schemas, so a new option joins by itself), the merchant's colours (every palette, and eight brand colours from neon to pale through `storefrontBrandPalette`), light and dark, English, Bangla and Arabic, seven widths from 320 to 1440, content at its worst (one, none, a very long name, eight-figure prices, photos of odd shapes, sold out) and the page's state. A factor counts only where it is on screen. The rows are a covering array: every pair of values that can share a screen is on one page. The risky triples of [UI verification](UI-VERIFICATION.md) and every kind of page come first; the same seed gives the same rows.

A state is reached as a buyer reaches it (`states.mjs`): scrolled past the first screen, at the end, the menu, search, cart drawer or filters open, everything the page can open one after another (`opened`: each is judged while it stands open, because a page at rest says nothing of what a theme's colours do to a list over it), options chosen, added to the cart, the form sent empty, prices still loading, back from another page, on paper, in a browser that runs no script, and the keyboard's way through every control. Phones are opened as touch devices.

`design-rules.mjs` measures the page, `pixel-rules.mjs` compares words and icons with the pixels really behind them:

| Rule | Fails when |
|---|---|
| `photo-truth` | A photo does not have the colours of its own file (`photo-truth.mjs` draws the file to the same size and compares), or its studio's white stands as a box on the ground |
| `picture-frame` | (`--pictures`) A picture's drawn frame is over 2% off the one `storefrontPicturePlace` says, or it is cut where it should show whole |
| `overlap`, `stray-mark` | Words or controls lie over each other; a badge or dot is not on what it marks |
| `cut-text`, `squeezed-text`, `lines-touch`, `tight-line`, `long-lines` | Letters are cut; about one word a line, or a word broken inside; lines touch each other or a border (under 4 px); over 95 letters a line |
| `small-target` | A press area under 48 x 48 px on a phone; a plain link needs 44 px of height or no other link within a thumb |
| `uneven-row`, `uneven-baseline`, `uneven-edge`, `sliver` | Controls in a row differ in height; words side by side stand apart by 1.5 to 9 px; an edge is 2 to 9 px off the parts around it; a strip under 24 px between two bands of one ground |
| `off-scale`, `too-many-styles` | A text size outside the theme's scale; more than 7 sizes or 4 weights on one screen |
| `contrast`, `focus-ring` | Words under 4.5:1 (large ones, icons and the edge of an empty field under 3:1); a focus ring missing, under 3:1 or cut off |
| `two-next-steps`, `next-step-hidden` | Two filled main buttons on one screen; a product's price and buy button, or the button of a page's opening, not on the first phone screen |
| `layout-shift`, `covered` | The page moves by more than 0.05 while it loads, or by over 1 px in itself while the buyer scrolls; a bar covers what has the focus or what a link on the page leads to |
| `buried` | Words lie under another part of the page (a press area that reaches past its control hides nothing) |
| `adrift` | What opens over a phone's page ends above the foot of the screen, the page in sight under it |
| `on-the-thing` | Words without a ground of their own lie on a product photographed on white |
| `sticks-out` | A part of a grid is over 2 px wider than the grid it stands in, and nothing scrolls there |
| `run-together` | The names of two links on one line stand nearer than a space's width |
| `whose` | A product without a box ends under 16 px above the next row's photo |
| `no-air` | The page's last row ends under 16 px above a footer with a ground of its own |
| `corners`, `hole`, `cut-photo`, `stretched-photo` | A corner that does not fit the one around it; 140 px (a computer: 200) of nothing; a product's own photo cut or stretched |
| `paper` | A printed page shows a control, or lacks its heading (what a screen needs is not asked of paper) |
| `silent-setting` | A choice in the settings leaves every page as it was, at 360 and 1280 px. `SEEN_IN_TIME` in `pairs.mjs` names what a still page cannot show |

The report (`pairs.html`, `findings.txt`, `pairs.json`) groups findings by rule and by the line of code they come from, names the settings every failing page shares, and outlines each cause. `sheets/causes-*.jpg` and `sheets/<page>-<theme>-*.jpg` are contact sheets: look at them too, since a page may pass every rule and still be dull.

To add a rule, write a bad and a good page for it in `known-cases.mjs` first. When a rule reports a page a good designer would let go, add that page as a good one and correct the rule.

## Pictures and icons

The customizer shows a merchant his picture in the frame it will have, and the size to make it in. Both come from `storefrontPicturePlace` (`packages/shared/src/storefront-theme/pictures.ts`), so the shop's styles and that function must agree. `--pictures` holds them together: banners with words to their very edge (wide, square, tall), a stamp of 240 px, a logo without a ground, a head at the top, a thing on white, each filled and whole, in every section that takes a picture, in every look, light and dark, English and Bangla, with every icon choice. On each page it compares the frames, then judges the page by the design rules above. Same options as `--pairs`.

A picture marks its frame with `data-picture` (the setting's path), in development only.

## Difficult goods

`gallery/goods.ts` makes products that differ in every way a merchant's do: photos (square, 9:16, 21:9, cut out, white on white, dark, tiny, 1, 2, 12, none, with a video, one for each value), 0 to 3 options of 2, 11 or 40 values, their names (a letter, 60 letters, Bangla, one unbroken word) and swatches, stock, price, questions, kind (tiers, a set, digital, a gift card, a subscription), description, reviews and title. Each is a factor; the covering array (`covering.ts`) holds every pair of them in 83 goods, and every pair of a good and a setting that shows or sells it in 142 pages (`goods-<seed>-<row>`). A good is a number, so a page can sell any of them (`good-<n>`). The store has no date question (a text field asks for one) and no preorder, so neither has a page.

## The shop, used like a buyer

`--press` opens the goods and the pairs on a phone (touch) or a computer and uses each page as a buyer would: choose, look at the photos, how many, answer the questions, put it in the cart, then the rest (`buyer.mjs`). Every kind of control is pressed, typed into, swiped or reached by Tab, once, twice fast and back again, from different places of the scroll; dialogs are used, left by Tab and closed by Escape; the page is reloaded, left and come back to. On a computer the pointer also rests on the ends of strips, cards, photos and menus. The parts that sell are used on every page; a header or footer on a few of each theme and kind of device.

`press-page.mjs` watches: every frame from just before a press until the page is quiet, it reads the words, states, colours and boxes of what is on the screen. What moves by itself (a slideshow, a countdown) is known beforehand and left out. The rules, the costliest for a buyer first:

| Rule | Fails when |
|---|---|
| `pays-under-finger` | Within 600 ms of a press, a control that pays, orders or deletes stands where the finger is, though another was pressed |
| `dead-press`, `slow-answer`, `slow-done` | Nothing visible changes; the first change comes after 100 ms; what was asked is there after 400 ms |
| `page-scrolled`, `control-moved`, `page-shifts`, `late-shift`, `comes-uninvited` | The page or the pressed control moves over 4 px, what stands around a choice over 2 px, anything 500 ms later, or without a press. Asked to: a link inside the page, a refused form's first field, "Choose options", the next field |
| `buy-out-of-reach`, `button-changes`, `counted-twice`, `sold-out-silent` | No buy button on the screen beside a product; it changes its box with the choice; two quick presses make two lines; a sold-out choice is not told in words |
| `contradiction`, `said-twice`, `two-bars` | The bar, the badge, the photo, the price or the stock line says what another place denies; the bar repeats what stands in view; two bars lie over the foot |
| `not-chosen`, `forgotten` | A choice does not show as chosen; it, the price, the cart, the goods of a list or the place on the page is lost after reload, back or forward |
| `refusal-unclear`, `missing-not-marked`, `answer-hidden` | A refused press does not lead the keyboard to what is missing, marks a part of it, or says it off the screen or under a bar |
| `opens-out-of-sight` | What a press opens (drawer, sheet, menu, search, sign-in) does not stand in the window within 500 ms, or the page goes dim and nothing stands there |
| `control-covered`, `focus-astray`, `escape-ignored`, `outside-ignored` | Something lies over a control; the keyboard is behind a dialog, under a bar or not returned; Escape or a press beside it closes nothing |
| `photo-blinks`, `content-blinks`, `motion-despite` | A photo or the words go before the next ones are there; something still moves for over 120 ms with less motion asked for |
| `swipe-ignored`, `rest-moves-badly`, `rest-only`, `menu-hasty`, `strip-misleads`, `zoom-uninvited` | A swipe moves nothing; what a resting pointer moves jumps, runs on or ignores reduced motion; what it shows has no other way; the menu does not wait 300 ms to open and 500 to close; the thumbnails or the zoom follow a pointer that only passes |
| `no-name`, `field-zooms`, `small-text`, `script-error` | A control has no name; a phone field is under 16 px; words to be read are under 14 (12 on a photo's badge and the cart's count); a press ends in an error |

What was settled for the shop's own pages is judged too, as the page stands: `row-ends-flush`, `reading-size`, `stars-without-number`, `best-case-day` (product); `facts-differ`, `chips-name-filters`, `filters-order`, `card-forgets`, `search-no-button` (lists); `cart-form-place`, `dead-minus`, `field-size`, `label-moves`, `payment-first` (cart and checkout). `PRESS_RULES` holds each rule's sentence, `press-cases.mjs` a wrong and a right page for it. Two marks are read from the page: a card's facts are `data-card-facts` with `data-fact="<key>"` on each, the parts below the buying part `<details data-product-part>`.

Each cause is then done again on a quieter machine and filmed (`films/`: before, the first answer, the worst moment, the end, with the control outlined). A time that was only the busy machine's is dropped; what does not happen again is listed apart. The report is `pressed.html`, `pressed.txt` and `pressed.json`.

The gallery serves Vite's modules one by one, so a first press that loads its code is slower here than in a build; the report says when the second press is quick.

## Numbers and speed

All limits stand in `limits.mjs`.

- `--numbers` draws every look the store offers, read from its own list, on its home, listing, search, three products, cart and payment step at 390 x 844 and 1440 x 900: px down to the photo, the price, the first choice and the end of the buy buttons, products on the first two screens, what is missing on the first screen as a phone's browser leaves it (390 x 664 and 360 x 640), and every space between neighbours. The page is cut as the eye cuts it: into rows, each row into columns, each column into rows. It lists the spaces off the steps, labels nearer to what is above them than to their control, and questions that stick together.
- `--speed` runs Lighthouse (phone and computer, median of three) on the built Worker in the platform's runtime, with the gallery's fixtures as its API and photos of a photo's weight. It reports the four scores and what costs points. Lighthouse is a dev dependency of the repository only.
- `--sheets` asks the built Worker for every look's pages and the ones none of them has (an empty search, an address that is gone, the lists of lists, forms), and names each class a page draws that some sheet of the build styles and none of this page does. A build moves the styles of the header, footer, sections and cards into sheets of their own, so such a part is bare in the finished shop only: `pnpm dev` and the tests keep every style.

## What it cannot show

- `--press` does not judge taste, a real phone's keyboard and browser bars, Safari or a slow line. An order is never placed.

- Elsewhere than in `--press` motion is reduced; only Chromium runs. The entries clear storage at every navigation and are drawn at the top of the page; scrolling and session recovery belong to the combinations' states.
- Pairs, not triples: a fault that needs three settings at once shows only by luck or as a named risky row.
- `paying:*` draws the real payment step, payment page, receipt and account order of an order paid in parts or by a kept card (`gallery/paying.ts`), with an empty frame where the card provider's own form stands.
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
