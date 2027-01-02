# Dashboard design system

Binding rules for every contributor to `apps/admin-v2`. The primitives are shadcn/ui on Radix (`src/components/ui/`); the visual language draws from Polaris. Token values, the type scale and motion are in `src/styles/global.css`, copy in `src/i18n/`. Lint enforces the rules marked (lint). The others are review rules: follow them anyway. [The polish bar](#the-polish-bar) gives every measurable rule an ID and a check.

## Design decisions

Before you design a flow, study how the strongest current products do that task, specialist tools included, and judge their real interactions: task completion, information density, error recovery, keyboard access, phone use. Take the strongest pattern, fix its weakness, and build it in this visual language. Keep the decision beside the owning feature: the alternatives with links, why this one fits, its tradeoff, and what to prove. Reuse a decision that still applies.

Validate in the real flow, on desktop and phone, in light and dark, in English and Bangla, in changed, reverted, loading and failed states. A screenshot alone does not show that a flow works.

## Tokens

Use the Tailwind names. Dark mode is only the token file: never write `dark:` (lint), and never a palette colour such as `bg-red-500` (lint).

| Role | Classes |
| --- | --- |
| Surfaces | `bg-background` page grey · `bg-card` · `bg-muted` subdued (table header, row hover) · `bg-popover` · `bg-accent` hover and selected · `bg-secondary` neutral fill (`hover:bg-secondary-hover`) |
| Text | `text-foreground` · `text-muted-foreground` subdued · `text-link` · `text-primary-foreground` on `bg-primary` · `text-destructive` readable red text |
| Lines, focus | `border-border` (the default `border`) · `border-input` field edge · `ring-ring` focus ring (2px, 1px offset) · `bg-overlay` backdrop |
| Actions | `bg-primary` / `hover:bg-primary-hover` · `bg-destructive` / `hover:bg-destructive-hover` (the button fill) |
| Tones: `success` `warning` `caution` `critical` `info` | `bg-{tone}` fill with `text-{tone}-foreground` · `bg-{tone}-surface` tint with `text-{tone}` · `border-{tone}`. Every pair passes WCAG AA in both themes. |
| Shell | `bg-sidebar`, `bg-topbar`, `bg-save-bar` and `bg-store-badge`, each with its own text, hover and accent variants (`global.css`) |
| Charts | `bg-chart-1` to `bg-chart-5` |
| Elevation | `--shade` (what passes under a pinned column) · `shadow-card` · `shadow-button` (outline buttons) · `shadow-button-primary` · `shadow-button-critical` · `shadow-popover` · `shadow-modal` · pressed: `shadow-pressed`, `shadow-pressed-strong`. All but the pressed ones draw their own 1px edge. |
| Radius | `rounded-md` 6px (menu items) · `rounded-lg` 8px (controls, badges, navigation rows) · `rounded-xl` 12px (cards, popovers, menus, alerts) · `rounded-2xl` 16px (dialogs) |
| Spacing | Tailwind 4px scale. Cards `p-4`. Page stacks `gap-4`. Table cells `px-3 py-1.5`; list tables and `<Table compact>` `px-1.5 py-1.5`, `pl-3`/`pr-3` at the table's edges. |

## Type

Font: Inter at weights 450 (normal), 550 (`font-medium`) and 650 (`font-semibold`), with a metric-matched fallback. Use only the classes below, never Tailwind's default sizes (lint).

| Class | English | Bangla | Use |
| --- | --- | --- | --- |
| `text-caption` | 12/16 | 13/20 | Badges, table column headings, keyboard shortcuts, calendar weekdays only |
| `text-nav` | 13/20 | 14/20 | Navigation labels only |
| `text-body` | 14/20 | 15/24 | All other content: body, buttons, data, controls, tooltips, menus, help, errors |
| `text-body-lg` | 16/24 | 16/26 | Fields below 640px (iOS zooms into smaller inputs). Fields are `text-body` from `sm`. |
| `text-heading-sm` | 14/20 | 15/24 | Card titles |
| `text-heading-md` | 16/24 | 16/26 | Dialog, sheet and alert dialog titles |
| `text-heading-lg` | 20/28 | 20/32 | Page titles |
| `text-heading-xl` | 24/32 | 24/36 | Metric values only |

- All headings are semibold. Inline emphasis is `font-medium`.
- Wrap SKUs, order IDs, phone numbers and tracking codes in `<code>` inside a sentence. A standalone mono value, such as a SKU column, uses `font-mono` at body size.
- **Money:** `useCurrency().fmt()` for the store's own amounts. An order or a checkout keeps its own currency: order screens format with `~/hooks/use-order-currency` (lint). Use `tabular-nums` outside tables.
- **Numbers, dates, lists, weights, phones:** `formatNumber` and `formatDateTime` (`~/i18n`), `formatList` (`@scalius/shared/locale-words`), `formatWeight`, `formatPhoneForDisplay(phone, getStoreRegion())`. Never call `Intl` formatters or `toLocaleString` (lint).
- **Counts** use the plural syntax in the catalogue: `{count, plural, one {# variant} other {# variants}}`. Pass the number itself, never `formatNumber(count)` (lint). Bangla needs no branches.
- **When something happened** reads as `ListDate` writes it ("41 min ago", "Today at 3:42 PM", "Wed at 3:42 PM", "Oct 3, 2025"). A date field is `DateInput`, its month a word; a date with a time is `DateTimeInput` or `StoreInstantInput`. What is typed is the store's time, never the laptop's (lint). Never a numeric date ("07/10/2026").
- Order and payment status words are the storefront's. An unpaid cash-on-delivery order is "Due on delivery".
- The dashboard language belongs to the staff member: it is saved to their account.
- Bangla switches the same classes to the Bangla sizes. Controls size to their line, so vowel signs never clip, and buttons grow instead of truncating. Truncate only with CSS, never by slicing strings. Keep Latin digits in inputs, SKUs, phones and IDs.

### Bangla words

One word per thing, in everything a merchant or a buyer reads (a test refuses the others; words people type into a search may be any of them).

| Thing | Word | Not | Why |
| --- | --- | --- | --- |
| Product | পণ্য | প্রোডাক্ট | WooCommerce in Bangla, Rokomari and Daraz Bangladesh say it |
| Customer, buyer | কাস্টমার | ক্রেতা, গ্রাহক | Two words read as two kinds of people. WooCommerce says গ্রাহক, so this is our choice |
| Confirm | নিশ্চিত | কনফার্ম | Our choice |
| Description | বিবরণ | বর্ণনা | WooCommerce uses both, this one more often |
| Title of a page | শিরোনাম | টাইটেল | WooCommerce. A product or collection has a নাম |
| Publish | প্রকাশ | পাবলিশ | WordPress |
| Pending | অপেক্ষমাণ | পেন্ডিং | WooCommerce's stock messages |
| Active | সক্রিয় | অ্যাক্টিভ | Our choice |
| Unfinished checkout | অসমাপ্ত চেকআউট | অসম্পূর্ণ চেকআউট | The buyer stopped; অসম্পূর্ণ is for missing details |
| Colour | রং (রঙের, রঙে) | রঙ | Our choice |

## Rules

1. Sentence case, never `uppercase`; no `tracking-*`; no `font-bold` or heavier. (lint)
2. Hover colour changes are instant. Animate only transform, opacity or a size: `transition-transform`, `transition-opacity`, `transition-[width]`. (lint)
3. Never a border and a drop shadow together. A shadow token carries its own edge. (lint)
4. Never a Card inside a Card: use sections (`border-t`), a table or a list inside one card. (lint)
5. Sticky bars have a `border-b` or `border-t`. (lint)
6. Keep dialogs, sheets, alert dialogs, popovers and menus mounted and drive them with `open`. Never `{open && <Dialog />}`. (lint for Dialog, AlertDialog and Sheet)
7. Put related text closer together than the content it belongs to: title and description `gap-1`, section and section `gap-4`. Make vertical padding around text smaller than horizontal.
8. Use concentric radii when two edges are 8px apart or less: outer radius = inner radius + padding.
9. Align icons with the first text line: in multi-line rows wrap the icon or checkbox in `flex h-lh items-center`.
10. Write widths as `w-full max-w-*`, never `container`. (lint)

| State | Rule |
| --- | --- |
| Hover | Instant fill: `hover:bg-accent`, `hover:bg-*-hover`. Fields use `hover:border-muted-foreground`. |
| Pressed | `active:shadow-pressed`, `active:shadow-pressed-strong` or a darker fill |
| Focus-visible | 2px `ring-ring` |
| Disabled | `opacity-50` with no pointer events. Fields use `bg-muted` and `opacity-60`. |
| Loading | `<Button loading>` (`AlertDialogAction loading`) keeps the width and the focus and ignores presses, so a double submit is impossible. Never `disabled` for a button's own running action: the browser takes the focus away. |
| Selected | `aria-pressed` on toggle buttons, `data-state=active` on tabs, `data-state=selected` on table rows, `aria-current=page` on navigation rows |
| Invalid | `aria-invalid` gives a field a critical border and tint |

## Which primitive

| Need | Use |
| --- | --- |
| Action | `Button`. Variants: `default` primary, `outline` secondary, `secondary` neutral, `ghost` tertiary and icon, `link` plain, without a box, so its words line up with the card's edge at either side (never a negative margin), `destructive` critical. Sizes (touch / from `sm` with a mouse): `default` 44/36px, `sm` 44/32, `lg` 44, `words` the default's height that grows by a line for a label with somebody's name in it, `icon` 44/36, `icon-sm` 44/28, `icon-line` the same at the end of a line of words (a card's "…"): it lies over the lines around it, its icon on the edge of the text. |
| Section | `Card` with `CardHeader`, `CardTitle`, `CardDescription`, `CardContent`, `CardFooter`. A section with one line to say is a `CardRow` (title, muted note, action; a body only when it has one), never a card with room to spare. A page's short optional sections share one card in `CardRows`. |
| Status | `Badge`: `default` (strong) only for counts, the tone variants per the status table below |
| Page message | `Alert`, with a tone variant |
| Fields | [Fields](#fields) |
| Choosing one of 2 to 4 short options that need no help | `Segmented`: one line while the choices fit, else a line each. Choices with their own help are a `RadioGroup` |
| Choosing one option | `SearchableSelect`: `options` for a loaded list, or `load` and `queryKey` for a large one (searches on the server and pages). Its search never goes in the page URL. Never `NativeSelect`, Radix Select or a raw `<select>` (lint). A delivery address uses `LocationPicker`. |
| A list of short values (tags, addresses, e-mails, codes) | `TagField` (`tag-field.tsx`), with `TagRules` for what parts and checks an entry; chips of values picked elsewhere are `TagList`. Never a row per value, a comma-separated input or a one-per-line box. A value that carries its own state or actions is a row |
| Small edit or confirmation | `Dialog`: a bottom sheet on phones, centred from `sm` |
| Destructive or irreversible confirmation | `AlertDialog`: no outside-click dismiss |
| In-context preview | `Sheet` |
| Menu, hint | `DropdownMenu`, `Tooltip` |
| Loading | `Skeleton`, mirroring the real layout with the real titles. A part whose code loads lazily waits in `LazyPart`, never a bare `Suspense` with a skeleton. |
| Feedback | `toast` from `~/lib/toast` (lint) |

### Tables

Code: `components/admin/data-table/` (the index-table kit). A list screen is `ResourceListPage` over a list API. A list inside a page composes the same parts: `DataTable`, `DataTableToolbar`, `IndexBulkBar`, `DataTableSortMenu` and `useStaticTable` (a short list the API returns whole). The kit handles the pager, skeletons, refetch line, sticky header and phone cards. What a screen decides:

- **Row height:** leave `density` out and the table picks it: 40px, or 52px when a cell has two lines or a picture (`row-density.ts`); a list may name it. Every cell is at most two lines, so rows never change height with their data. An empty cell reads "—". A title link over a second line is `ResourceRowLink lines={1}`: its press area reaches over the line around it, so the row stays 52px on touch too.
- **Columns:** `meta.minWidth` is the widest content in the dashboard's language plus padding (`localeWidth({ en, bn })`). Too narrow a table drops the lowest `meta.priority` first; the title, money (`meta.money`) and `meta.keep` columns never go. Before one a merchant works by has to go, two columns that say one thing become the two lines of one cell (`meta.combines`, folded in the order given): an order's date goes under its number, its fulfilment under its status, its payment under its total. So an order's row says who, when, how much, how it is paid and how far along it is at every width; where even that does not fit, `cardLayoutBelow` makes it a card.
- **Phone toolbar:** search, "Filters" and sort share one row. The buttons are icons and the search placeholder is one word, its full hint staying the field's name. Cards show the same fields whatever the columns, so they offer no columns menu.
- **Row actions:** the row (its name) is the link to the record; its other actions are in the row's menu (`DataTableRowActions`), reordering and deleting included. An editor's list of picks keeps up, down and remove on the row, and on a phone puts them in the row's menu: three buttons would leave the name a few letters. A control stays on the row only for what staff press all day: an order's status and courier check, a SKU's available count, the selection box.
- **Trees** (categories, menu items, the places of a delivery zone) are drawn with the navigation's line: `treeLines` works out from the rows on show which lines pass each one, `TreeNode` draws them. Rows stay one line; a row's path is written out only where its parent is not on show, and on phone cards.
- **Phone cards** (`DataTable`'s own; a list with its own card keeps the same order): the title with the whole width between the checkbox and the row menu, then one line of facts under it, the status first. Two facts beside the status are enough (`meta.mobile: "secondary"`): a product card says its stock and price, not its category and channels. A card has no headings, so it writes the column's name before a number ("Used 3"), unless the cell names it itself (`meta.named`).
- **View switches:** a view whose rows mean something else (Trash, Archived) sets `useServerTable`'s `rowScope`, so it loads like a first load and no row offers the other view's actions.
- **A few orders inside another page** (Home, a customer) are `OrderRow` (`components/admin/shared/`): on a phone the total stands beside the name and the status beside the date, so the name stays whole. A name the page is about is left out. An order's phone card says what is to collect only where that is not its whole total.
- **Bulk actions:** a list whose actions accept it (`matchingBulk`, `lifecycle.runMatching`) offers "Select all N matching" and sends the list's filter, never ids (T11). An action that takes ticked rows only stays in the menu, greyed, with one line that says so (`BulkMenuItem`).
- **Apps' columns** are data-backed (`useAppListColumns`, at most 5, sent only when an active app has one) and have a priority below every list's working set.
- **The lines of one record** (a purchase order, a transfer, a receipt, a price list) are a `LineTable` (`components/admin/shared/LineTable.tsx`): columns with their widths, and the same line stacked for a card too narrow for them. `LineName` draws the product. A grid with rows of its own kinds (the bulk editor) asks `useFitsGrid`.
- **Sideways scrolling** is for a report, whose columns are its data. The name column stays pinned (`data-pin="primary"`), shaded on the side where columns are hidden. Anything else that scrolls is a finding.
- Any wrapper between a table and the page uses `overflow-clip`, never `overflow-hidden` or `overflow-auto`: otherwise sticky stops working.

### Overlays

- Overlays never cover the top bar and never run off screen (`OVERLAY_COLLISION_PADDING` in `components/ui/overlay.ts`). When a popover cannot fit beside its trigger, open a Dialog instead (`DateRangePickerWithPresets`).
- A popover with actions uses `flex max-h-(--radix-popover-content-available-height) flex-col overflow-hidden p-0`: its body scrolls and its actions sit in a bordered footer that does not.
- Back closes the open `Dialog`, `Sheet`, search palette or navigation drawer as Escape would, and the page stays. An `AlertDialog` is a decision and keeps Back for the page.
- A centred dialog keeps its top edge while open and grows downward, so its buttons never move under the pointer. Never hand-position a dialog: no `top-*`, `translate-y-*` or viewport `max-h` class on `DialogContent`. A list inside a dialog that filters keeps a box of fixed height (`h-64`).

### Fields

Code: `components/ui/field.tsx`. The reference is the expanded variant row on the product page.

- `Field` draws the label, the control, then the help or, while the value is wrong, the error in its place. It gives the control its `id`, `aria-describedby` and `aria-invalid`. One control per field; a second control inside it passes its own `id`. `optional` adds "(optional)"; `hideLabel` keeps the label for screen readers; `labelAction` puts a `FieldAction` ("Generate code") at the end of the label line. With react-hook-form: `<FormField render={({ field, fieldState }) => <Field label=… error={fieldState.error?.message}><Input {...field} /></Field>} />`.
- `FieldGroup` stacks fields. `FieldRow` puts them side by side on one grid (2, or `columns={3}`) that folds by itself. Both take `inset` inside an `Inset`, the quiet box for detail that belongs to one row (K3).
- `ChoiceField` is one checkbox, switch or radio with its label after it; `controlAt="end"` puts a switch for a setting that applies at once at the end of the row. `FieldSet` labels a group that is not one input. `ReadOnlyValue` shows a value that cannot change here.
- A field that opens a list looks like any other field whatever its list draws (`selectTriggerClassName` in `components/ui/input.tsx`), never an outline button.
- `MoneyInput` shows the currency symbol inside the field, `CostInput` a unit cost that keeps paisa, `PercentInput` a "%"; other units pass `suffix`.

### Page patterns

- `PageHeader` holds an optional back link, a title that wraps and never truncates, status badges and the `presence` slot on the title line, one `meta` line, then secondary `actions` (two at most, the rest in "More actions") and the one `primaryAction` last. A list passes what creates a record as `primaryAction`: on a phone, secondary actions that would push it off the title's line fold into "More actions", so the header stays one row.
- `Page width="index|detail|form|settings|task"` sets the page column (S8).
- A settings page is one column of cards (`SettingsPage`) with no in-page navigation. A page whose parts serve different jobs (Integrations, Notifications) lists its parts as rows with their state (`SettingsSubPages`), and each part is its own page at `?part=` with a back link and its own save bar; a search parameter, not new routes, so the first download every page pays for stays the same. Every card has an `id` in `SETTINGS_CARDS`, so search and links land on it.
- A badge is a word or two. A sentence (what a payment method charges) is part of the row's muted line, which wraps: a `SettingsRow`'s state takes two lines before it is cut.
- Help text is `text-body text-muted-foreground`. Error text is `text-body text-destructive`.

### Navigation shell

Code: `components/admin/layout/`. A near-black frame holds the navigation and a 56px top bar, and the page sits on a rounded canvas inside it. From 984px (`nav:`) the navigation is a 216px panel that collapses to an icon rail; from 824px (`rail:`) only the rail has room and its Menu button opens the panel over the page; narrower windows get the drawer alone. 216px cuts no label in either language, so a longer one is reworded, not the panel widened. On the rail and the panel a section with sub-pages opens a flyout; touch and the drawer never do.

- Navigation rows use `NAV_ROW` (`nav-button.ts`). Every control in the frame is 44px on phones and touch screens, compact only with a mouse (`md:pointer-fine:`).
- While a form is dirty, the contextual save bar takes over the whole top bar: message, Discard, Save.
- Declare every keyboard shortcut once in `shortcuts.ts`. The `?` dialog lists that table.
- Nothing in the shell animates on load, and nothing moves the top bar's end-aligned controls.

### Theme document fields

Use `MediaField` and `LinkField` from `components/admin/online-store/schema-form/resource-fields.tsx`. Never hand-write a section or block settings form: `SchemaSettingsForm` draws it from the registry's schemas, and every setting needs an English and a Bangla label in `i18n/theme-settings.ts`. Ordered picks inside a section move with up and down buttons; sections and product page modules also by drag handle or keyboard.

A preview update must match a fresh render of the latest draft, empty sections, grouped banners and phone order included. A failed render keeps the canvas with Retry; a historical preview never receives working-draft edits. Verify these through the actual editor.

## Status to badge variant

Code: `components/admin/orderview/status-badges.ts` and `components/admin/resource/StatusBadge.tsx`. A status not listed is `secondary` (neutral). The badge always carries the word: colour is never the only signal.

| Kind | `success` | `info` | `warning` | `attention` | `destructive` |
| --- | --- | --- | --- | --- | --- |
| Order | delivered | processing, confirmed, shipped | returned | pending | none |
| Payment | none | none | unpaid, partial, a dispute open or partly lost | none | failed, lost to a dispute |
| Fulfillment | none | none | partial | pending | none |
| Returns, cash collection, requests, messages | received, collected, sent, delivered | approved, in_transit | partial | requested, submitted, under_review, pending | failed, dead_lettered, rejected |
| Record (products, categories, brands, collections, pages, posts, discounts) | active | scheduled | none | draft | expired, error |

A cancelled, refunded, returned or incomplete order that took no money shows only its status badge: nothing is due on it. One that took money keeps its payment badge.

## Read-only mode

Staff who can view a page but not edit it (R5):

1. `ReadOnlyNotice` once, under the page header: "You can view this page but not change it", and who grants edit access.
2. Values are text, never disabled inputs: `ReadOnlyValue` in the field's place with its label. A disabled control is for a choice that is unavailable now, not for missing permission.
3. Nothing that writes is drawn: no save bar, no create, delete, upload, reorder or status controls, no primary action, and "More actions" keeps only reading actions. Navigation, search, filters and exports that only read stay.
4. The page reads its edit permission once (`useHasPermission(...)`) and passes `readOnly` down.
5. Another record's name on a page (an order's product and customer) is a `RecordLink`: a link for whoever may open that record, plain text for whoever would only read "You don't have access" there.

## Right to left

- Use logical utilities: `ms-`/`me-`, `ps-`/`pe-`, `inset-s-`/`inset-e-`, `border-s`/`border-e`, `rounded-s-`/`rounded-e-`, `text-start`/`text-end` (lint), and logical properties in CSS. Keep a physical side only for centring with a translate or a position measured in pixels from the left: add it to `PHYSICAL_UTILITY_ALLOW` with that reason, or pair it with `rtl:`.
- Arrows and chevrons that point along the line mirror by themselves; a rotated disclosure chevron keeps its turn.
- Test with the pseudo-locale `RTL_PSEUDO_LOCALE` (`ar-XB`).

## The polish bar

The bar for every screen, at any data size: 0 rows or 1,000,000. Cite the IDs in reviews. Each rule has one check:

- `lint`: ESLint, `scripts/check-source-policies.mjs` or a catalogue test.
- `harness`: `pnpm quality:admin` measures it in a real browser ([docs/ADMIN-QUALITY.md](../../docs/ADMIN-QUALITY.md) lists the checks, and those not automated yet: review them by hand). Text after `→` defines the check where the rule does not. A screen passes with zero failures at every width and language.
- `review`: a person checks it.

The harness selects by the `data-slot` names the shared components carry (`page-header`, `page-title`, `page-actions`, `card`, `inset`, `field`, `field-label`, `field-control`, `field-help`, `field-error`, `index-table`, `bulk-bar`, `pagination`, `empty-state`, `error-state`, `skeleton`, `presence`, `offline-banner`, `read-only-notice`), so a hand-built part fails.

### Spacing and alignment

| ID | Rule | Check |
| --- | --- | --- |
| S1 | Use the 4px scale only: 0, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48. | lint |
| S2 | Label to control: 4px (`gap-1`). | harness |
| S3 | Control to help or error: 4px. Error replaces help; it never stacks under it. | harness |
| S4 | Field to field in a card: 16px (`gap-4`). In an inset card: 12px (`gap-3`). | harness → vertical gap between sibling `field` slots |
| S5 | Fields side by side share one grid: equal columns, 16px gap (12px inset), tops aligned. Never mix a ½ and a ⅓ column in one card section. | harness → equal width and `top` ±1 |
| S6 | Card padding 16px; card to card 16px; page side padding 12/16/24px (`px-3 sm:px-4 lg:px-6`). | harness |
| S7 | Inside one card, every section and row starts at the same inline edge as the card title. | harness → `left` of the first text in each row ±1 |
| S8 | Page widths: index `max-w-7xl`; detail and form `max-w-5xl` (⅔ + ⅓ from 1024px); settings `max-w-3xl`; one-card task `max-w-2xl`. | harness |
| S9 | Help text aligns to the field's start edge. | harness |

### Field

| ID | Rule | Check |
| --- | --- | --- |
| F1 | One `Field` primitive. Never a local `Field`, a label stack with `space-y-*`, or a bare `<Label>` beside a control. | lint |
| F2 | The label is above the control, sentence case, 1–3 words, `text-body font-medium`. A single checkbox or switch puts its label after the control on the same line. | review |
| F3 | Units and currency are a prefix or suffix inside the control (`৳`, `g`, `%`), never in the label. | harness |
| F4 | A typed number has one reader, which knows the store's decimal mark: `MoneyInput`, `NumberInput`, `PercentInput` (`NumberTextInput` when the form keeps text). Fixed width (`w-40`, `w-32` for quantities) in dense rows, full column width in forms, except a value short by nature (a code, one of a few choices, a scan), whose field is `short` (288px). No `type="number"`, no removing of commas. Left with letters in it, a number field marks itself at once; the words come with Save. | lint |
| F5 | Codes (SKU, barcode, order number, tracking) are `font-mono` in fields and subtitles, never bold. | review |
| F6 | Placeholder shows an example, never the label or an instruction. | review |
| F7 | Optional fields say "(optional)" in the label; required fields have no star. | review |
| F8 | Validate on blur, then on every change while the field is invalid; on a failed submit focus the first invalid field. | harness → submit an empty required form: `document.activeElement` is the first `[aria-invalid=true]` |
| F9 | A yes/no that saves with the form is a `Checkbox`; a setting that applies at once is a `Switch`. Never both for the same kind of choice in one card. | review |

### Controls and buttons

| ID | Rule | Check |
| --- | --- | --- |
| C1 | One control height: 36px from 640px with a mouse or trackpad, 44px below 640px and on touch screens. Bangla keeps the height; the line grows inside it. | harness |
| C2 | Controls in one row have one height. `size="sm"` (32px) only in table cells, card headers and menus with no field beside them. | harness |
| C3 | One primary button per view: the page, each open dialog, each sheet. When the save bar shows, the page has no other primary. | harness |
| C4 | Order: secondary actions, then the primary at the end. More than two secondary actions go into "More actions". | harness → `page-actions`: at most 3 visible buttons, primary last |
| C5 | Never a disabled primary as the only cue. Disabled buttons say why (tooltip or help line). | review |
| C6 | Touch targets: at least 24×24px everywhere, at least 44px tall below 640px and on any touch screen (a tablet is wide): a 44px target turns compact only with a fine pointer, `sm:pointer-fine:h-9`, never `sm:h-9` (lint). Resize a primitive with the same modifiers, or the class loses on CSS order. A 16px checkbox gets a larger hit area, hung outside it by its own margins: it stands on the line of its words (`mark-off-line`), beside words of several lines with `firstLine`, never by a margin of the caller's. A link on a line of its own uses `standaloneLinkClassName` (`components/ui/link.ts`); a link inside a sentence stays inline. | harness |
| C7 | Icon-only buttons have an accessible name and a tooltip. | lint, harness |
| C8 | Links are `text-link`. Underline only on hover, except inside running text. | review |

### Card and form section

| ID | Rule | Check |
| --- | --- | --- |
| K1 | A card has a title (`text-heading-sm`) and at most one sentence of description. Its one action sits in the title row, at the card's end edge and level with the title, everywhere (`CardHeading`, `CardRow`); only actions too wide to share the line wrap under it. Rows and fields wider than a card column keep an action beside what it belongs to. | review |
| K2 | Sections inside a card are separated by `border-t` and 16px, never by nested cards. | lint |
| K3 | A quiet inset (`Inset`: light fill, an edge, no shadow) holds detail that belongs to one row (expanded variant, address, line item). | review |
| K4 | A collapsible card (`CollapsibleCard`) is one row when closed: its title, then its state ("Not a gift card", "2 bundles"), or what it is for where there is no state yet. Its `summary` is text, not blocks, short enough for one line of a phone. | review |
| K5 | Never place text directly on the page background, except the page title with its one sentence (`PageHeader`'s `meta`) and the empty first-run card. | lint (a `<p>` beside the header) + review |
| K6 | A shade darkens what it falls on, in light and in dark: `--shade` and the shadow tokens, never a text colour. It is drawn only while something is hidden under it (`useHiddenEdges`). | lint, harness |

### Index table

| ID | Rule | Check |
| --- | --- | --- |
| T1 | Every list of records uses the index-table kit, never a hand-built `<Table>`. Line editors and read-only summaries inside one record are on `TABLE_OWNERS` (`eslint.config.js`). | lint |
| T2 | Anatomy, top to bottom: page header, view tabs, toolbar (search, "Filters", sort menu, columns menu), rows, pagination. One toolbar layout for every list. | review |
| T3 | Row height: 52px with a two-line title or a thumbnail, 40px for single-line lists; every row on a page has the same height. | harness |
| T4 | Cells align to the row's vertical centre, including the title cell. | harness → content box centre ±2 |
| T5 | Numbers, money and counts align end and use tabular digits (`data-numeric`); their heading aligns end too. | harness |
| T6 | An end-aligned column is followed by at least 24px before a start-aligned column. Put numeric columns at the end of the row where possible. | harness |
| T7 | Free text truncates at the column's max width with the whole value in a tooltip or `title`. Names may take two lines. Codes never wrap. | harness |
| T8 | Column widths follow content: an ID column is as wide as its widest ID, never wider than the name column. | harness |
| T9 | Sticky header under the top bar; on horizontal scroll the checkbox and title columns stick. | harness → scroll 600px: the header's `top` = top bar's bottom ±1 |
| T10 | Selection: a checkbox column; Shift+click selects a range. With rows selected, the bulk bar replaces the toolbar and stays in view while the list scrolls; on a phone it is fixed at the bottom, with "Select all N on this page". | harness → select a row, scroll to the end: `bulk-bar` is in the viewport |
| T11 | "Select all N" selects the whole filtered set by query: the bulk action sends the list's filter and the API walks the matches in slices of at most 90 (`lib/bulk-selection.ts`). The label reads "All 52,341 matching selected", or "All 1,000+ matching selected" past the count cap. | review |
| T12 | Default page size 50 (20, 50, 100), kept per list. One pagination component: range label, then Previous/Next, hidden when there is one page. | harness → no `pagination` buttons when total ≤ page size |
| T13 | Counts above 1,000 that the API caps read "1,000+". Never a client-side count of a partial page. | harness → mocked capped total: the range label ends with "+" |
| T14 | Phones (<640px container) show cards: the title, then one line with the status and the facts; the row menu stays. Nothing shares the title's line but the checkbox and the menu, so names are whole: a card grows by a line for a long one. A phone number that does not fit beside the name takes a line of its own, never a cut: it is what staff call. | harness |
| T15 | Rows open by a real link (`<a href>`), so Cmd-click and middle-click open a new tab. | harness |
| T16 | The lines of one record (`LineTable`) never scroll sideways. The name column gives way first: name two lines, option one, code two (its end tells variants apart), whole value in `title`. Where the columns don't fit the card, each line is a stacked row; the card's width decides, never the window's. A column of fields starts where its fields start, heading included. Rows are as tall as their product. | harness |

### Detail and form page

| ID | Rule | Check |
| --- | --- | --- |
| P1 | Header: back link, title, status badges, one meta line ("Placed Oct 8 at 3:42 PM · Online store"), then secondary actions, "More actions", previous/next. | review |
| P2 | Two columns from 1024px: main ⅔ (the record's content), side ⅓ (status, organization, notes). Below 1024px the side column's status card comes first, the rest after the main cards (`SideColumn`). | harness → at 1440: side / main width = 0.5 ±0.05 |
| P3 | One composer per purpose: a record has one place to write a team note. | review |
| P4 | Save is only in the contextual save bar (and Cmd/Ctrl+S). No second Save at the page bottom. | harness → no visible `main` button named Save while `[data-save-bar]` exists |
| P5 | A create page shows its create action (save bar or a footer primary) before the first edit. | review |
| P6 | A section that acts with its own button (a password change, two-step setup) carries `data-own-save` (`OWN_SAVE_ATTRIBUTE`) on its root, so the bar's "To save, fix N problems" never counts or focuses its fields. | test |
| P7 | A record is dirty only while its editable values differ from the saved baseline, by one rule: `useFormDirty(form)`, or `sameFormValue(draft, saved)` for a state draft; never a `JSON.stringify` compare (lint). Editing and restoring removes Save, Discard and the leave warning. A pending save keeps edits made after submission. | review: edit, revert, discard, save, edit during save |

### Overlays and feedback

| ID | Rule | Check |
| --- | --- | --- |
| O1 | Dialog: a title that names the object, one sentence, body, footer with at most 2 buttons (an alert dialog's and a sheet's too), primary last. Widths from 640px: 512px default, 640px for forms, 800px for pickers. | harness |
| O2 | A dialog holds at most 5 fields; more is a page or a sheet. Never a dialog over a dialog. | harness |
| O3 | Destructive confirmation: `AlertDialog`, title "Delete 'Cotton panjabi'?" with the name in quotes, the consequence in one sentence, the destructive button names the action. | review |
| O4 | Sheet: right side, 448px, header, scrolling body, bordered footer. For previews and side tasks that keep the list visible. | review |
| O5 | Toast: noun + past verb, at most 3 words, bottom centre, 4s; 10s with an action. Never for errors that block work (banner) or for validation (field). | lint |
| O6 | Status badge: always a word, a tone from the status table. | lint |
| O7 | Red is for what somebody can or must mend. A normal state that sounds like a failure (a buyer without an email, a message the order overtook) is said in muted text, once. | review |

### States

Code: `components/admin/states/`. Never hand-build one of these views.

| Situation | Component |
| --- | --- |
| Nothing made yet (E1) | `EmptyState` (`card={false}` inside a card) |
| No match for filters or search (E2) | `FilteredEmptyState`, where the rows go |
| A card with nothing yet (E3) | `SectionEmpty` |
| A failed read (R1, R3) | `ErrorState` with `layout="page"` or `"card"`, and `InlineError` for one card of several. `what="orders"` reads "Couldn't load orders"; the reason comes from the error. |
| A part whose file did not load | `lazy` from `~/lib/lazy` (lint refuses React's): its place shows `InlineError` with Try again. A window takes `open` and `onOpenChange` and shows a small window instead. `lazyQuiet` only for what nobody waits for. |
| A record that is gone (R2) | `RecordNotFound` |
| No page, no access (R4) | `PageNotFound`, `NoPermissionState` |
| View-only (R5) | `ReadOnlyNotice` ([Read-only mode](#read-only-mode)) |
| Offline (R6) | `OfflineBanner`, drawn by the shell; `useOnlineStatus()` |
| Loading (L1, L2) | `PageSkeleton` (`detail`, `settings`, `index`, `page`) |

Route boundaries come from the router defaults (`lib/route-error.tsx`): a failed, missing or forbidden read and a slow loader show the right view by themselves. Never put a `pendingComponent` in a route file: the router plugin splits it into a chunk that a cold or offline load must download first. Pages opened most from links get their card layout from `PAGE_SHAPES` there. Saves are never queued while offline.

| ID | Rule | Check |
| --- | --- | --- |
| E1 | First-run empty: one card, icon, an action title ("Add your first product"), one sentence, one primary action, a help link. No table headers, tabs, search or totals around it. | harness → mocked empty list |
| E2 | Filtered empty: inside the table, "No orders match these filters", one sentence, "Clear filters". | harness → search a nonsense term |
| E3 | Section empty: one muted line beside the title (`CardRow`'s `note`), no icon, no illustration; the card's action stays in that row. | review |
| L1 | Cold load (a deep link): the shell, the page title and a skeleton paint within 300ms of the app's first render, before data arrives. Never a blank page with a spinner. | harness → API delayed 3s: within 1s of navigation the top bar and `h1` are visible |
| L2 | Skeleton shape equals content: the real page title, card titles and table headings; rows to the page size or the viewport; no layout shift on arrival. | harness → API delayed 2s: CLS of `main` at most 0.02 |
| L3 | Show a skeleton or spinner only after 300ms; keep it at least 300ms once shown. | harness → API delayed 200ms: none ever visible |
| L4 | Refetch keeps the old rows readable: no dimming overlay; a 2px progress line or the button's own spinner. | harness |
| R1 | One `ErrorState` for a failed read: the page title stays, what failed, why when known, Retry, and where to go. Never "Nothing changed" for a read. | harness → main read returns 500: title, Retry, top bar and navigation stay |
| R2 | Not found names the record and links to its list: "This gift card doesn't exist or was deleted" + "Back to gift cards". | harness → `/admin/<resource>/missing-id` |
| R3 | When one read of several fails, the others render; the failed card shows a one-line error with Retry. | harness → fail one secondary read |
| R4 | No permission for the page: a page that names the area and the person to ask (the store owner's name). | review |
| R5 | View-only permission: one banner at the top, values as text, no create, delete or save controls. | harness → view-only session: no enabled control that would send a mutating request |
| R6 | Offline: a banner under the top bar within 2s ("You're offline. Your changes stay here until you reconnect."); saves wait, never fail silently; reads retry on reconnect. | harness → `context.setOffline(true)` |

### Copy

| ID | Rule | Check |
| --- | --- | --- |
| Y1 | Plain words, newcomer-first, sentence case, no jargon (no cron strings, raw IDs, HTTP codes, "Nothing changed"). | review, lint |
| Y2 | Buttons: verb + noun ("Add product"), at most four words, no articles, no "Please", no "!". | lint |
| Y3 | Titles of empty states are actions; error titles say what failed in at most 6 words. | review |
| Y4 | Use "…" (one character) for loading and for menu items that open a dialog. | lint |
| Y5 | Every visible word comes from the catalogues in both languages; app, theme and seed defaults that show in the dashboard are translated too. | harness |

### Motion and latency

| ID | Rule | Check |
| --- | --- | --- |
| M1 | Every press shows a visual response within 100ms (pressed state, spinner in the button, optimistic change). | harness → a primary action with the API delayed 2s |
| M2 | Optimistic updates for reversible single-record changes (status, tag, assign, toggle); roll back with an error toast on failure. | review |
| M3 | Hover is instant; animate only transform, opacity or size; at most 200ms; reduced motion turns it off. | lint |
| M4 | Mutations under 500ms show no toast-level spinner; longer work (export, import, bulk on >90 rows) runs as a job with progress and a done toast. | review |

### Keyboard and focus

| ID | Rule | Check |
| --- | --- | --- |
| Q1 | Every action reachable by Tab, in reading order; the focus ring is 2px `ring-ring` and never hidden under the top bar or save bar. | harness |
| Q2 | `Esc` closes the top overlay and returns focus to its trigger. | harness |
| Q3 | Shortcuts come from `shortcuts.ts`: `Cmd/Ctrl+K` search, `/` list search, `Cmd/Ctrl+S` save, `Cmd/Ctrl+Enter` send or submit, `?` the list, `J`/`K` the previous and next order or product. | review |
| Q4 | Menus, listboxes and tabs move with arrow keys; Home/End jump. | review (Radix) |

### Collaboration

Presence must be impossible to miss, as in Figma, Google Docs and Linear. To add it: pass `<PresenceSlot presenceKey revision dirty changedFields onLoadLatest />` as `PageHeader`'s `presence`, and mark the editor root with `data-presence-root={key}`. A field's key is its control's form `name`, else the nearest `data-field`: give custom controls one on their field wrapper. Lists call `useListPresence("order")` once and draw `RowPresence` in the title cell. Colours come from `presenceVar` (`bg-(--presence)`).

| ID | Rule | Check |
| --- | --- | --- |
| W1 | Avatars of everyone on the record sit beside the page title: 28px circles, a stable colour per person, initials, the name on hover and focus, at most 3 then "+N". The space is reserved, so arriving people never move the page (phones reserve none). | harness → inject presence: an avatar with an accessible name; CLS of `main` = 0 |
| W2 | When someone else is editing the same record, a one-line banner names them and the record. Only an editor with an adopted merge path promises automatic merging; others advise reviewing the saved version. It floats at the bottom of the view, is dismissible, and comes back when someone new starts editing. | harness → inject `editing`: the banner is visible; CLS of `main` = 0 |
| W3 | A field another person has focused shows a 2px ring in their colour and their first name on a tag at its top end. | review |
| W4 | When someone else saves: a dirty draft whose changed fields differ is merged at once, "Rahim saved Price and Stock: merged into your draft"; a clean editor reads "Rahim saved: reload to see the changes" with "Reload"; fields both changed read "…which you changed too" with "Load latest", and the save's clash opens the merge choice dialog. Field names link to the fields. | harness → inject `saved` |
| W5 | Lists show a small avatar and "Rahim is viewing" on a row someone has open (orders and products). | review |
| W6 | Presence appears on every editor and on order and conversation pages, not only on forms. | review |

### Bangla and long text

| ID | Rule | Check |
| --- | --- | --- |
| N1 | No clipped text: no fixed height on an element that holds text; Bangla vowel signs never cut. | harness |
| N2 | No horizontal page scroll at any width from 360px. | harness |
| N3 | Buttons, tabs, labels and headings never truncate; they wrap or grow. Placeholders fit their field in both languages. | harness |
| N4 | Long names: two lines then an ellipsis in lists, wrap in titles; long codes and URLs break anywhere (`overflow-wrap: anywhere`). | review |
| N5 | A filter row that does not fit wraps under the search; on phones filters fold into one "Filters" button. | harness → 390px: the toolbar is at most 2 rows tall (96px) |
| N6 | Copy fits Bangla: budget 30% more width than English for buttons and tabs. | review |

### Large stores

Every list and picker must work at 100,000 rows.

| ID | Rule | Check |
| --- | --- | --- |
| X1 | Server paging for every list: at most 100 rows in the DOM per table; no request for "all" records (no `limit` of 500 or more outside the allowlist). | lint, harness |
| X2 | Search, filter and sort run on the server, debounced 300ms, with the previous rows kept while it loads. | review |
| X3 | Pickers (products, customers, collections, categories, countries, places) search on the server and page. A picker never downloads its whole list. | review |
| X4 | A list inside one record (variants, line items, menu items, zone areas) shows the first 50 and searches or pages beyond; more than 100 rows render virtualized. | review |
| X5 | Totals and sums come from the API, never from a page. | harness (T13) |
| X6 | Bulk actions on a filtered set run on the server by filter: the dashboard repeats one bounded request per slice (`runMatching`) and shows the count done, with Stop. Never a client loop over rows. | review |
| X7 | Exports and imports run in the background with a progress row and a notice when done. | review |
| X8 | The theme editor, navigation editor and category tree stay usable with 5,000 products, 500 categories and 200 menu items: lazy children, search, no full-tree render. | review |

## Lint

`eslint.config.js` applies the rules marked (lint) as errors to the class strings and elements of `src/**`, `src/components/ui/**` included; its messages say what to write instead. The `@shadcn/lint` rules and their approved exceptions:

| Rule | Approved exception |
| --- | --- |
| `no-restyle` | Pass layout classes (margin, size, position, z-index, grid templates, icon alignment) to primitives. Titles (`CardTitle`, `DialogTitle`, `SheetTitle`, `AlertDialogTitle`) also take a type-scale class. `Card`, `CardContent`, `CardHeader`, `CardFooter`, `DialogContent`, `SheetContent`, `PopoverContent`, `TableCell`, `TableHead` and `TabsContent` also take spacing. |
| `no-raw-colors` | None. |
| `no-arbitrary-values` | Layout values and `transition-[property]`. |
| `no-inline-styles` | Runtime values only as custom properties: `style={{ "--swatch": merchantColour }}` with `bg-(--swatch)`. |
| `no-unknown-classes` | `rich-content` and `ProseMirror` (stylesheet classes). |
| `require-static-classes` | None. |

For any other exception, write `// eslint-disable-next-line <rule> -- reason`.

Pasted code: emerald and green become `success`, amber and orange `warning`, yellow `caution`, red and rose `critical` (`destructive` on buttons), blues and violets `info`. A `-50`/`-100` background is `bg-{tone}-surface`, a `-500`/`-600` one `bg-{tone}` with `text-{tone}-foreground`, and `-600` to `-800` text is `text-{tone}`. Grey text is `text-muted-foreground` or `text-foreground`.
