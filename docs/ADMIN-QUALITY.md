# Dashboard quality harness

`pnpm quality:admin` opens every screen of the merchant dashboard in headless Chromium (Playwright), at phone, tablet and desktop widths, in English and Bangla, in light and dark, measures each one and writes a report. The storefront has [its own](STOREFRONT-QUALITY.md). The harness starts nothing: it audits a stack that runs already.

## Run it

```sh
pnpm exec playwright install chromium                 # once
pnpm quality:admin                                    # every route and surface, 390/768/1024/1440 px, en and bn
pnpm quality:admin --widths 390,1440 --locales en     # fewer variants
pnpm quality:admin --routes /admin/products*,orders   # routes by glob or by part of the path
pnpm quality:admin --family settings,products         # route families (the first part after /admin)
pnpm quality:admin --family surface                   # only the dialogs, sheets and menus
pnpm quality:admin --themes light                     # without the second look in dark
pnpm quality:admin --no-shots                         # no screenshots (smaller output, faster)
pnpm quality:admin --list                             # print the plan and stop
pnpm quality:admin --base-url http://localhost:4400/admin   # another dashboard (see UI preview below)
```

Other flags: `--out <dir>` (default `.quality/admin`, gitignored) and `--concurrency <n>` (default 3; use 1 for timing numbers you want to compare). It writes `index.html` (the report), `results.json`, `shots/<route>/<width>-<locale>.jpg` (and `-dark.jpg`) and `auth/state.json`, which holds the test admin's session cookies: delete the folder when you have read the report.

It exits 1 when a gating finding is not in `scripts/admin-quality/allowlist.json`.

## What it audits

- **Routes** are read from `apps/admin-v2/src/routeTree.gen.ts`, so a new screen is audited with no list to edit. A route with a parameter opens with the first row the API lists (`params.mjs`); a store with no row of that kind skips it, with the reason. `SKIPPED_ROUTES` in `routes.mjs` names the pages that cannot be opened by address alone (token links, first-run setup, agent approvals, an app's own pages, the scanner, OAuth consent).
- **Surfaces** (dialogs, sheets, menus) are listed in `scripts/admin-quality/surfaces.json`: a route, small named steps (`press`, `click`, `fill`, `wait`) and a `waitFor` selector. `measure` times a step as an interaction, `"modal": true` checks that Tab stays inside, `"locales": ["en"]` marks a selector that uses English text, `"widths"` the widths that have the control.
- **Dark mode:** each page, and each open surface, is judged in light, then turned dark where it stands and judged again for what a theme can change: contrast and shades. `--themes dark` runs every check in dark.
- **Rows:** short data hides a table's faults, so its truncated cells are tried with a long value, and three surfaces open the editors that start empty with rows in them.
- **Sign-in** uses the local test admin's defaults (`LOCAL_ADMIN_EMAIL` and `LOCAL_ADMIN_PASSWORD` override them) through the real endpoint. It never prints or stores the password.

A green run proves less than "every button works". It submits no form, so mutations, validation, dirty and revert, permission variants, conflicts, network failures and recovery are not covered: test those as named journeys ([UI-VERIFICATION.md](UI-VERIFICATION.md)).

## Rules

Each finding has a stable rule id and names the rule of "The polish bar" in `apps/admin-v2/DESIGN.md` that it breaks. A **gating** finding fails the run. An **advisory** one is a number to bring down.

| Rule | What | Polish bar | Gates |
|---|---|---|---|
| `render` | The page shows the error or not-found screen, or the document answers 4xx/5xx | R1 | yes |
| `blank-page` | The page settles with no content in main | L1 | yes |
| `load-stuck` | A skeleton or busy state is still on screen after 15 s | L1 | yes |
| `overflow-page` | The page or the main scroller scrolls sideways, or content is cut off at the edge | N2 | yes |
| `overflow-container` | A card or table is wider than the box that holds it | N2 | yes |
| `table-scroll` | A table scrolls sideways inside its card; a report is the one exception (`allowlist.json`) | N2, T16 | yes |
| `truncation-broken` | Text set to truncate widens its table instead (tried with a long value), or a line clamp draws more lines than it allows | N4, T16 | yes |
| `squeezed-text` | A name is cut after a few letters, or a text stands five lines deep in under 96 px, because its neighbours took the room | N4, T16 | yes |
| `shade-light` | A shade or shadow is lighter than the surface it falls on | K6 | yes |
| `theme-follow` | The page keeps its theme while the device changes to the other | K6 | yes |
| `shade-idle` | A pinned column casts a shade while nothing is hidden under it (a table that scrolls is tried at both ends) | K6 | yes |
| `leaked-value` | A raw translation key, ICU syntax, undefined, NaN, [object Object] or Invalid Date is visible | Y1 | yes |
| `page-error` | An uncaught script error | - | yes |
| `network-5xx` | A request answered 5xx (outside the expected list) | R1 | yes |
| axe rules | axe-core WCAG 2.2 AA; gating for serious and critical, advisory for the rest (rule id is the axe id) | - | yes |
| `clipped-text` | Text is cut off with no ellipsis (scrollWidth above clientWidth under overflow hidden), or a number is wider than its field | N1 | yes |
| `truncated-no-title` | Text is truncated (ellipsis or line clamp) with no title, label or tooltip carrying the full value | T7 | yes |
| `label-truncated` | A button, tab, label or heading is wider than its box | N3 | yes |
| `control-height` | Inputs, selects, comboboxes or buttons in one row or form section differ in height by more than 1 px | C2 | yes |
| `control-size` | A text-like input, a one-row textarea (`rows="1"`) or a combobox is not 36 px tall (44 px below 640 px wide); checkboxes, radios, ranges, file and color inputs, rich editors, listboxes and command palettes are skipped | C1 | yes |
| `touch-target` | A button, link, checkbox, switch, radio or tab is under 24x24 px, or under 44 px tall below 640 px; a link inside a sentence is skipped, a link on a line of its own is not | C6 | yes |
| `multiple-primary` | More than one primary button in the page, or in one open dialog | C3 | yes |
| `dialog-stack` | Two dialogs are open at once | O2 | yes |
| `row-height` | Rows of one index table differ in height by more than 1 px | T3 | yes |
| `numeric-align` | A numeric column is not end-aligned with tabular digits | T5 | yes |
| `unit-in-label` | A label carries its unit in brackets, such as "Price (৳)" | F3 | yes |
| `label-gap` | A label is not 4 px (±1) above its control | S2 | yes |
| `help-gap` | Help or error text is not 4 px (±1) under its control | S3 | yes |
| `focus-return` | Esc closes a surface but focus does not return to its trigger | Q2 | yes |
| `mark-off-line` | A tick box, radio, switch or small button stands more than 4 px off the line of the words beside it | C6, S7 | yes |
| `field-misaligned` | Fields stacked in one form column start more than 1 px apart | S5, S7 | no |
| `dialog-width` | A dialog is not 448 (sheet), 512, 640 or 800 px wide from 640 px | O1 | no |
| `row-link` | No row of a table opens by a real link | T15 | no |
| `wrong-language` | English interface text in the Bangla dashboard (heuristic with an allowlist) | Y5 | no |
| `html-lang` | The html lang or dir does not match the dashboard language | Y5 | no |
| `console-error` | The page logged an error to the console | - | no |
| `network-error` | A request answered 4xx or failed (outside the expected list) | R1 | no |
| `layout-shift` | CLS above 0.1 over the load plus 3 s | L2 | no |
| `load-first-render` | First contentful paint later than 1 s | L1 | no |
| `load-settled` | Content (no skeleton) settled later than 1 s | L1 | no |
| `skeleton-shape` | The skeleton and the final content differ a lot in height | L2 | no |
| `interaction-latency` | A named interaction shows no visual response within 100 ms | M1 | no |
| `focus-visible` | A control looks the same focused and unfocused (WCAG 2.4.7) | Q1 | no |
| `focus-obscured` | A focused control in main sits under the top bar | Q1 | no |
| `focus-trap` | Tab stays on one element, loses focus, or leaves an open dialog | Q1 | no |
| `redirected` | The route ended on another address | - | no |

### Not yet automated

DESIGN.md marks these rules `harness`, but the harness does not check them yet: `S4`, `S6`, `S8`, `S9`, `F8`, `C4`, `T4`, `T6`, `T8`, `T9`, `T10`, `T12`, `T13`, `P2`, `P4`, `E1`, `E2`, `L1` (cold load with a delayed API), `L2` (skeleton CLS with a delayed API), `L3`, `L4`, `R1` (mocked read failure), `R2`, `R3`, `R5`, `R6`, `M1` (delayed mutation), `Q2` (global shortcuts), `W1`, `W2`, `W4`, `N5`, `X1`. Review them by hand.

### What the checks skip

- **Control heights:** icon-only buttons, and controls in tables (the variants grid included), menus, toolbars and navigation.
- **Clipped text:** scroll containers and 2 px of rounding. An ellipsis or line clamp is fine when the full value is in `title`, `aria-label` or a tooltip.
- **Wrong language:** a word in `scripts/admin-quality/language-allowlist.json` (brands and technical terms), with digits, or part of an email, address or path; and table cells, rich content and code, which are data. It is a heuristic: a product name in a heading can be reported. Add only a brand or a technical word to the allowlist.
- `focus-visible` and `control-height` can report a control that is styled on purpose: look at the screenshot first.

`scripts/admin-quality/allowlist.json` accepts gating `findings` (route glob, rule glob, optional widths and locales), expected `network` answers and `console` messages. Every item needs a `reason`.

## UI preview: a worktree dashboard on another port

A git worktree without secrets cannot run the whole stack, but it can run its own dashboard against the main stack's API (port 8787):

```sh
SCALIUS_DEV_ADMIN_PORT=4400 pnpm --filter ./apps/admin-v2 exec vite     # not pnpm dev
pnpm quality:admin --base-url http://localhost:4400/admin --routes /admin/products*
```

### What the preview does

The API trusts one dashboard origin, the one in its Platform settings, so sign-in and every cookie write from port 4400 would answer 403. The Vite dev proxy therefore presents that origin as the `Origin` of the requests it forwards, reading it from `GET /api/v1/platform` before each one (`previewProxyOrigin` in `scripts/dev-ports.mjs`). It rewrites only when both origins are loopback, it exists only in the dev server, and the API still enforces every origin check.

Cookies do not use the port, so `localhost:4323` and `localhost:4400` share one session. Links the API writes into mails still point at the main dashboard port.
