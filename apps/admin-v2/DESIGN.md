# Dashboard design system

Binding rules for every contributor to `apps/admin-v2`. The established visual language draws from Polaris and Kumo; these are references, not the quality ceiling. The primitives are shadcn/ui on Radix (`src/components/ui/`). Token values, the type scale and motion are in `src/styles/global.css`, and copy is in `src/i18n/`. `pnpm --filter ./apps/admin-v2 lint` enforces part of this document as errors (see [Lint](#lint)). Rules without a "(lint)" mark are review rules: follow them anyway. [The polish bar](#the-polish-bar) gives every rule an ID and a check: `lint`, `harness` (`pnpm quality:admin`) or `review`.

## Design decisions

Research the strongest current interfaces for the particular task, including specialist products; do not default to familiar incumbents. Judge their actual interactions against task completion, information density, fidelity, recovery from errors, keyboard access and mobile use. Choose the strongest patterns, improve their weaknesses, and implement them with the dashboard's existing visual language.

Use live products or public demos where available, supported by current official documentation. Record the comparison, the chosen approach and measurable acceptance checks in the task's evidence. Keep researched capabilities, design judgment and verified behavior distinct: a feature list or screenshot alone does not establish superiority. For Files, evaluate modern asset viewers and organization tools, not only commerce dashboards.

Keep the decision beside the owning feature: alternatives, source links, why the chosen pattern fits, its tradeoff, and the improvement to prove. Reuse a still-applicable decision instead of restarting research for each small fix. Validate the result in the real flow on desktop and phone, in English and Bangla, including changed, reverted, loading and failed states. A screenshot or a model's approval alone does not establish that a flow works.

## Tokens

Use the Tailwind names. Values for both themes are in `global.css`.

Dark mode is only the token file. Never write `dark:` (lint). Never use palette colours such as `bg-red-500` (lint, `no-raw-colors`).

| Role | Classes |
| --- | --- |
| Surfaces | `bg-background` page grey · `bg-card` card · `bg-muted` subdued (table header, row hover) · `bg-popover` · `bg-accent` hover and selected · `bg-secondary` neutral fill (`hover:bg-secondary-hover`) |
| Text | `text-foreground` · `text-muted-foreground` subdued · `text-link` · `text-primary-foreground` on `bg-primary` · `text-destructive` readable red text |
| Lines, focus | `border-border` (the default `border`) · `border-input` field edge · `ring-ring` focus ring (2px, 1px offset) · `bg-overlay` backdrop |
| Actions | `bg-primary` / `hover:bg-primary-hover` · `bg-destructive` / `hover:bg-destructive-hover` (the button fill) |
| Tones: `success` `warning` `caution` `critical` `info` | `bg-{tone}` fill with `text-{tone}-foreground` · `bg-{tone}-surface` tint with `text-{tone}` · `border-{tone}`. Every pair passes WCAG AA in both themes. |
| Shell | `bg-sidebar` (the near-black frame, both themes) with `text-sidebar-foreground`, `text-sidebar-muted-foreground`, `hover:bg-sidebar-hover` and `bg-sidebar-accent` (current-page pill) · `bg-topbar` with `text-topbar-foreground` and the `-subdued` (search pill), `-hover`, `-primary` (theme editor Save) and `-progress` (loading bar) variants · `bg-save-bar` (the contextual save bar: white on the frame, on dark pages a raised grey with a light Save) with `text-save-bar-foreground`, `bg-save-bar-secondary` (Discard), `bg-save-bar-primary` (Save) and `ring-save-bar-ring` · `bg-store-badge` (store avatar) |
| Charts | `bg-chart-1` to `bg-chart-5` |
| Elevation | `shadow-card` · `shadow-button` (outline buttons) · `shadow-button-primary` · `shadow-button-critical` · `shadow-popover` · `shadow-modal` · pressed: `shadow-pressed`, `shadow-pressed-strong`. The card, button, popover and modal shadows draw their own 1px ring edge. |
| Radius | `rounded-md` 6px (menu items) · `rounded-lg` 8px (controls, badges, navigation rows) · `rounded-xl` 12px (cards, popovers, menus, alerts) · `rounded-2xl` 16px (dialogs) |
| Spacing | Tailwind 4px scale. Cards `p-4`. Page stacks `gap-4`. Table cells `px-3 py-1.5`; list tables (`DataTable`) `px-1.5 py-1.5`, `pl-3`/`pr-3` at the table's edges. Page content width by page kind (`Page`, S8), padding `px-3 sm:px-4 md:px-6`. |

## Type

Font: Inter at weights 450 (normal), 550 (`font-medium`) and 650 (`font-semibold`). A metric-matched Arial fallback prevents layout shift while Inter loads. Use only the classes below. Never use Tailwind's default sizes, `text-xs` to `text-9xl` (lint).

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
- Wrap SKUs, order IDs, phone numbers and tracking codes in `<code>` inside a sentence (`code`, `kbd` and `samp` render at 0.9em). A standalone mono value, such as a SKU column, uses `font-mono` at body size.
- Format money with `useCurrency().fmt()`: store currency symbol first, digits grouped as the store's country groups them (lakhs in Bangladesh). Use `tabular-nums` outside tables.
- Format numbers and dates with `formatNumber` and `formatDateTime` from `~/i18n` (`@scalius/shared/locale-format`: Intl for the dashboard language in the store's country, store time), lists with `formatList(items, getLocale())` (`@scalius/shared/locale-words`), and weights with `formatWeight` (`product-form/variants/weight-format.ts`). Never call `Intl` formatters or `toLocaleString` yourself (`scripts/check-source-policies.mjs`).
- Write counts with the plural syntax in the catalog: `{count, plural, one {# variant} other {# variants}}` (CLDR rules for the dashboard language; `=0 {…}` for an exact number). Never write "1 variants". Bangla needs no branches. Pass the number itself (`t("key", { count })`), never `formatNumber(count)`: `t()` formats it and picks the plural word from it (`scripts/check-source-policies.mjs`). `src/i18n/placeholders.test.ts` formats every catalog string in both languages and fails on a leftover `{`, `}` or `#`, and on a `t("key")` that needs variables and gets none.
- Write when something happened as `ListDate` does ("Just now", "41 min ago", "Today at 3:42 PM", "Oct 3 at 3:42 PM", "Oct 3, 2025"). Write a date field with `DateInput`, its month as a word ("Oct 7, 2026"), and a date with a time with `DateTimeInput` (or `StoreInstantInput`, for a form that keeps the instant): what is typed is the store's time, never the laptop's (`lib/store-wall-time.ts`). Never a numeric date ("07/10/2026"), and never `<input type="date">` or `"datetime-local"` (lint).
- Write a stored phone number with `formatPhoneForDisplay(phone, getStoreRegion())` (`@scalius/shared/phone-input`): the store country's national format ("01712-345678" in Bangladesh), another country's with its code set apart.
- Order and payment status words are the storefront's (`status-vocabulary.test.ts` checks them). An unpaid cash-on-delivery order is "Due on delivery".
- The dashboard language belongs to the staff member, not the browser: a choice in the store menu or the search palette is saved to their account (`lib/account-language.ts`, `GET`/`PUT /admin/auth/language`), and every browser paints in its own last language, then takes the account's.
- Bangla (`<html lang="bn">`, set before paint) switches the same classes to the Bangla sizes and loads Noto Sans Bengali. Controls size to their line, so vowel signs never clip, and buttons grow instead of truncating. Truncate only with CSS (`truncate`, `line-clamp-*`), never by slicing strings. Keep Latin digits in inputs, SKUs, phones and IDs.

### Bangla words

One word per thing, in everything a merchant or a buyer reads (`src/i18n/vocabulary.test.ts` refuses the others; words people type into a search may be any of them).

| Thing | Word | Not | Why |
| --- | --- | --- | --- |
| Product | পণ্য | প্রোডাক্ট | WooCommerce in Bangla, Rokomari's menu and Daraz Bangladesh's buttons say it |
| Customer, buyer | কাস্টমার | ক্রেতা, গ্রাহক | Two words read as two kinds of people; this is the menu's own and the one most texts had. WooCommerce says গ্রাহক, so this is our choice, not the common one. The storefront says it too |
| Confirm | নিশ্চিত | কনফার্ম | Most texts had it; no outside source found |
| Description | বিবরণ | বর্ণনা | WooCommerce uses both, this one more often |
| Title of a page | শিরোনাম | টাইটেল | WooCommerce. A product or collection has a নাম |
| Publish | প্রকাশ | পাবলিশ | WordPress |
| Pending | অপেক্ষমাণ | পেন্ডিং | WooCommerce's stock messages |
| Active | সক্রিয় | অ্যাক্টিভ | Most texts had it |
| Unfinished checkout | অসমাপ্ত চেকআউট | অসম্পূর্ণ চেকআউট | The buyer stopped; অসম্পূর্ণ is for missing details |
| Colour | রং (রঙের, রঙে) | রঙ | Most texts had it |

## Rules

1. Content text is 14px (15px in Bangla). Only headings are larger. (lint)
2. Use sentence case. Never `uppercase`. (lint)
3. Never change the font's tracking: no `tracking-*`. (lint)
4. Never use `font-bold`, `font-extrabold` or `font-black`. (lint)
5. Put related text closer together than the content it belongs to: title and description `gap-1`, section and section `gap-4`.
6. Make vertical padding around text smaller than horizontal: `px-3 py-2`, `px-2 py-0.5`.
7. Make hover colour changes instant. Never `transition`, `transition-colors` or `transition-all`. Animate only transform, opacity or a size: `transition-transform`, `transition-opacity`, `transition-[width]`. (lint)
8. Never put a border and a drop shadow together. Use a shadow token, which carries its own ring. (lint)
9. Use concentric radii when two edges are 8px apart or less: outer radius = inner radius + padding. A menu is `rounded-xl` with `p-1.5`, so its items are `rounded-md`.
10. Align icons with the first text line. In multi-line rows, wrap the icon or checkbox in `flex h-lh items-center`. `Alert` does this for you.
11. Give sticky bars a `border-b` or `border-t`. (lint)
12. Keep collapsing content at its size: `Accordion` animates the container height and keeps padding inside.
13. Never put a Card inside a Card. Use sections (`border-t`), a Table or a list inside one card. (lint)
14. Keep dialogs, sheets, alert dialogs, popovers and menus mounted. Drive them with `open` and `onOpenChange`. Never write `{open && <Dialog />}`. (lint for Dialog, AlertDialog and Sheet)

## States

| State | Rule |
| --- | --- |
| Hover | Instant fill: `hover:bg-accent`, `hover:bg-*-hover`. Fields use `hover:border-muted-foreground`. |
| Pressed | Inset shadow (`active:shadow-pressed`, `active:shadow-pressed-strong`) or a darker fill. |
| Focus-visible | 2px `ring-ring`. |
| Disabled | `opacity-50` with no pointer events. Fields use `bg-muted` and `opacity-60`. |
| Loading | `<Button loading>` (`AlertDialogAction loading` in a confirmation) swaps the label for a spinner, keeps its width and the focus, and ignores presses. Never `disabled` for a button's own running action: the browser takes the focus away, and a dialog it opens has nowhere to return to. |
| Selected | `aria-pressed` on toggle buttons. `data-state=active` on tabs (neutral fill). `data-state=selected` on table rows (`bg-accent`). `aria-current=page` on navigation rows (pill). |
| Invalid | `aria-invalid` gives a field a critical border and tint. |

## Which primitive

| Need | Use |
| --- | --- |
| Action | `Button`. Variants: `default` primary, `outline` secondary, `secondary` neutral, `ghost` tertiary and icon, `link` plain, `destructive` critical. Sizes (touch/`sm` up with a mouse): `default` 44/36px, `sm` 44/32 (phones and touch screens get the 44px touch height, C6), `lg` 44, `icon` 44/36, `icon-sm` 44/28. |
| Section | `Card` with `CardHeader`, `CardTitle`, `CardDescription`, `CardContent`, `CardFooter`. |
| Status | `Badge`. Use `default` (strong) only for counts, and the tone variants per the status table below. |
| Page message | `Alert`, with a tone variant. |
| List | `Table` inside a `Card`, with `Tabs` above. Right-align numeric columns (`data-numeric`). |
| Fields | `Field` (label, control, help or error) around `Input`, `Textarea`, `SearchableSelect`, `DateInput`, `NumberInput`, `MoneyInput`, `PercentInput`, `CostInput`; `ChoiceField` for one `Checkbox`, `Switch` or radio; `FieldSet` over a group; `ReadOnlyValue` for a value that cannot change here. See [Fields](#fields). |
| Small edit or confirmation | `Dialog`: a bottom sheet on phones, centred from `sm`. |
| Destructive or irreversible confirmation | `AlertDialog`: no outside-click dismiss. The title names the object: "Delete 'Cotton panjabi'?". |
| In-context preview | `Sheet`. |
| Menu, hint | `DropdownMenu`, `Tooltip`. |
| Loading | `Skeleton`. Mirror the real layout and keep the real titles. A part whose code loads lazily waits in `LazyPart` (`fallback` is its skeleton), never a bare `Suspense` with a skeleton: L3 then covers its code and its data as one wait. |
| Feedback | `toast` from `~/lib/toast`: noun plus past verb, three words or fewer. A toast with an action gets `duration: 10000`. An error that blocks work is a banner, not a toast. |

### Tables

Code: `components/admin/data-table/` (the index-table kit). A list screen is `ResourceListPage` (header, view tabs, toolbar, rows, pager, bulk bar, confirmations, the first-run card) over a list API; a list inside a page or with its own frame composes the same parts: `DataTable` (the rows), `DataTableToolbar` (search, `filters` in the "Filters" panel with `FilterControl` fields, `filterCount`, `onClearFilters`, `extra`), `IndexBulkBar` (`bulkBar`), `DataTableSortMenu` (`sortMenu`, for fields that are not columns) and `useStaticTable` (a short list the API returns whole, `paginate={false}`). Empty and failed rows are `FilteredEmptyState` and `ErrorState` from `components/admin/states/`.

- One toolbar on every list (T2): search (300ms, on the server), "Filters" (count, a panel of labelled fields, "Clear filters"), the sort menu, the columns menu. Saved views are the tabs above it.
- One row height per density: `density="default"` (52px: a two-line title or a thumbnail) or `"compact"` (40px). `TableRow` sets the height from the language's line height, so Bangla rows are taller and still equal (T3).
- One pager, `DataTablePagination` (`IndexPager` for a list outside a table): the range ("51–100 of 1,000+", or "51–100" when the API does not count), the page size (20, 50, 100; kept per list in this browser through `createListSearchValidator({ list })` and `readSavedPageSize`), Previous and Next, left out when everything fits on one page. Numbered pages, API cursors (`cursorPaging`) and client cursor history (gift cards, reviews, stock history) all use it.
- Loading: the first load draws the page size of skeleton rows (at most 100) in the real columns at the row height, invisible for the first 300ms and then shown for at least 300ms (`useShownAfter`). A refetch keeps the rows and runs a 2px line along their top (`DataTableRefetchBar`); nothing dims. Switching to a view whose rows mean something else (Trash, Archived: `useServerTable` `rowScope`) loads like a first load, so no row shows, or offers, the other view's actions.
- Selection (T10, T11): the checkbox column, Shift+click for a range, then `IndexBulkBar` takes the toolbar's place, sticks under the top bar and sets `--index-sticky-top` so the header sticks under it. With a whole page ticked, a list whose bulk actions accept it (`matchingBulk`, `lifecycle.runMatching`) offers "Select all N matching": the actions then send the list's filter, never ids (`lib/bulk-selection.ts`): the API walks the matching rows in id order, one slice of at most 90 per request (`matching: { filter, cursor }` → `matching: { processed, skipped, next }`, `schemas/bulk-matching.ts`), and the bulk bar shows the running count with Stop. Orders, products, customers and pages do this today. An action that takes ticked rows only (printing, an app's action) stays in the menu, greyed, with one line that says so (`BulkMenuItem`); none vanishes. On a phone the bar is fixed at the bottom of the screen, in two lines, and the toolbar stays; cards have no header to tick, so the bar offers "Select all 50 on this page" (`IndexBulkBar`, for every list).
- The header row is sticky by itself, under the top bar. When the columns are wider than the card, the table scrolls both ways inside a viewport-high box and the header sticks there.
- Any wrapper between a table and the page uses `overflow-clip`, never `overflow-hidden` or `overflow-auto`. Otherwise sticky stops working.
- List tables (`DataTable`) copy Polaris IndexTable's density: 6px each side of a cell, 12px at the table's edges, 6px row padding, a subdued header (`INDEX_CELL`).
- Every cell is at most two lines (a title over a muted line), so rows never change height with their data. Free text truncates at `meta.maxWidth` with the whole value in `title`. An empty cell reads "—". A phone card has no headings, so it writes the column's name before a number ("Used 3"), unless the cell names it itself (`meta.named`: "12 products"). A start-aligned column after a number starts 32px after the numbers (`data-after-numeric`, T6).
- A column's `meta.minWidth` is its widest content in the dashboard's language plus padding (`localeWidth({ en, bn })`). Too narrow a table steps the lowest `meta.priority` aside first; the title column, money columns (`meta.money`, which is also numeric) and `meta.keep` columns (the orders list's Date) never go. `meta.combines` names a stand-in column that takes the place of two columns that no longer fit side by side (Payment over Fulfillment). `list-layout.test.tsx` measures every list's widest content with the fonts' real glyph widths at 1024, 1280, 1440 and 1920px.
- Apps' columns are data-backed (`dataColumns`): the list asks for them in its one read (`useAppListColumns`, at most 5, sent only when an active app has one) and shows them with a low priority, titled in the dashboard's language; their priority stays below every list's working set. Money arrives in major units, converted from the minor units the app stored (the stable resource API itself stays in minor units); a yes/no value is a Yes or No badge. A filterable column adds one "App filter" field (`AppListFilter`, lazy; `appFilter` in the URL) to the list's filters.
- Created and updated dates use `ListDate` (or `createDateColumn`): store time, "Just now", "41 min ago", "Today at 3:42 PM", "Yesterday at …", the weekday within a week, "Oct 3 at …", and "Oct 3, 2025" for another year, the full date and time on hover.

### Overlays

- Overlays never cover the top bar and never run off screen. Popovers, menus and tooltips default to `OVERLAY_COLLISION_PADDING` (`components/ui/overlay.ts`: 64px top, 12px elsewhere).
- A popover with actions uses `flex max-h-(--radix-popover-content-available-height) flex-col overflow-hidden p-0`. Its body scrolls (`min-h-0 flex-1 overflow-y-auto`) and its actions sit in a bordered footer that does not scroll.
- Back (the browser's, Android's gesture) closes the open `Dialog`, `Sheet`, search palette or navigation drawer as Escape would, and the page stays (`components/ui/back-closes.ts`: one history entry while any is open, never left behind; a page opened from inside one replaces it). An `AlertDialog` is a decision and keeps Back for the page.
- Keep at most two buttons in a `DialogFooter`, `AlertDialogFooter` or `SheetFooter`.
- A centred `Dialog` or `AlertDialog` keeps its top edge while open (`useModalTopAnchor` in `components/ui/dialog.tsx`): it opens centred on its first content, then grows and shrinks downward and never re-centres, so a filtered list, a chip row or an error line cannot move its buttons. Never hand-position a dialog, and never put a `top-*`, `translate-y-*` or viewport `max-h` class on `DialogContent`. A list inside a dialog that filters keeps a box of fixed height (`h-64`), so filtering changes its rows, not its size.
- When a popover cannot fit beside its trigger (phones, short windows), open a Dialog instead (`DateRangePickerWithPresets`).

### Choosing one option

- Use `SearchableSelect` for fixed and data-backed lists. Pass `options` for a loaded list, or `load` and `queryKey` for a large list (it searches on the server, debounced, and pages). The search never goes in the page URL. A fixed list shows its search box only from 8 options (`SEARCH_MIN_OPTIONS`); a status or yes/no list is read, not searched.
- Use `LocationPicker` (`components/admin/location/`) wherever the dashboard picks a delivery address: City, then Thana, then Area, each filtered by the level above.
- Never use `NativeSelect`, Radix Select or a raw `<select>` (lint).

### Fields

Code: `components/ui/field.tsx` (F1). The reference is the expanded variant row.

- `Field` draws the label (`field-label`), the control (`field-control`), then the help (`field-help`) or, while the value is wrong, the error (`field-error`) in its place, 4px apart (S2, S3). It gives the control its `id`, `aria-describedby` and `aria-invalid`: `Input`, `Textarea`, `NumberInput`, `MoneyInput`, `SearchableSelect` and `DateInput` read them (`useFieldControl`), and whatever the control sets itself wins. One control per field; a second control inside it passes its own `id`. `optional` adds "(optional)"; required fields carry no mark (F7). `hideLabel` keeps the label for screen readers only. `labelAction` puts a `FieldAction` ("Generate code", "Done") at the end of the label line. With react-hook-form: `<FormField render={({ field, fieldState }) => <Field label=… error={fieldState.error?.message}><Input {...field} /></Field>} />`.
- `FieldGroup` stacks fields 16px apart (`inset`: 12px inside an `Inset`). `FieldRow` puts fields side by side on one grid of equal columns (2, or `columns={3}`), tops aligned (`inset`: 12px inside an `Inset`); two columns go to one when the row itself is narrower than 448px (a phone, a side column), three columns below 640px.
- `ChoiceField` is one checkbox, switch or radio with its label after it and help under the label (F2); `controlAt="end"` puts a switch for a setting that applies at once at the end of the row.
- `FieldSet` labels a group that is not one input (a picker with buttons, a radio list).
- `ReadOnlyValue` shows a value as text under its label, "—" when empty (R5); `besideControls` puts it on the line of the inputs next to it.
- `Inset` is the quiet box for detail that belongs to one row (K3).
- Money: `MoneyInput` always shows the currency symbol inside the field before the amount ("৳ 720"), the store's own symbol for its currency; `CostInput` is a unit cost in the store currency that keeps paisa. Percentages use `PercentInput` ("%" after the number); other units pass `suffix` ("days", the weight unit). Never put a unit in the label (F3).

### Page patterns

- `PageHeader` (`components/admin/resource/PageHeader.tsx`, slot `page-header`) holds an optional back link, a `text-heading-lg` title (`page-title`) that wraps and never truncates, `status` badges and the `presence` slot on the title line, one `meta` line under it, then (`page-actions`) secondary `actions` (two buttons at most, the rest in a "More actions" menu) and the one `primaryAction` last. The presence slot is a 28px box on the 36px title line and renders nothing when empty, so people arriving never move the page. Phones reserve no box (a long title fills the line, and a reserved box would wrap onto a line of its own).
- `Page width="index|detail|form|settings|task"` (`resource/Page.tsx`) sets the page column (S8): lists `max-w-7xl`, a record's detail or form page `max-w-5xl`, settings `max-w-3xl`, one-card tasks `max-w-2xl`.
- A settings page is one column of cards (`SettingsPage`), with no in-page navigation. A page whose parts serve different jobs (Integrations, Notifications) is split, as Shopify's Notifications is: the page lists its parts as rows with their state (`SettingsSubPages`), and each part is its own page at `?part=` on the page's route (`SettingsPage subPage`, `SETTINGS_SUB_PAGES`) with a back link and its own save bar; a search parameter, not new routes, so the first download every page pays for stays the same. Every card on a settings page has an `id` in `SETTINGS_CARDS`, so search, app links and links written before a split land on it (`settings-sub-pages.test.tsx`; decision in `audit/settings-ux/NAVIGATION-DECISION.md`).
- An empty state is one card with a short title ("No orders match these filters"), one sentence and one primary action. Filtered empties offer "Clear filters".
- Help text is `text-body text-muted-foreground`. Error text is `text-body text-destructive`.

### Navigation shell

Code: `components/admin/layout/`.

- A near-black frame (`bg-sidebar`) holds the navigation and a 56px top bar. From `md`, the page sits on a rounded canvas inset 8px from the frame. From 1100px (`nav:`, `NAV_PANEL_QUERY` in `nav-button.ts`), the navigation is a 240px panel that `Cmd+B` or `Ctrl+B` collapses to a 56px icon rail (saved per browser, read before the first render). The panel and the drawer show the Scalius wordmark, the rail the mark alone (`brand.tsx`; the frame is near-black in both themes, so one white-letter file serves both). On the rail and on the panel, a section with sub-pages opens a flyout beside the navigation (`NavFlyouts.tsx`, loaded with it): Shopify's dark list of the section and its sub-pages, every row a link and the current page on the pill. On the panel the open section shows its sub-pages inline instead, so any other section's page is one click away and its row still opens its own page. A flyout opens the moment the pointer comes to rest on the row (`hover-intent.ts`: no fixed delay, and a sweep down the list opens nothing) or on keyboard focus, then follows the pointer along the list, survives a diagonal path into it, takes Tab or the arrow keys and returns to its row on Escape; touch never opens one, and the phone drawer has none. Icon-only controls keep the tooltip. The rail's Inbox carries an unread dot (the panel badge's count, in its name and tooltip too), and so does the Menu button below 1100px. Narrower windows (phones, tablets, a 1024px laptop) get a drawer behind a Menu button, as Shopify does: one scrolling list of every section with its sub-pages already open (no accordions), opened with the current page in the middle of the list, closed by any link, by Back (the browser's or Android's gesture) and when the window grows past 1100px (narrowing again never reopens it). Settings stays under the list, a rule between them. So a 1024px laptop gives lists the full width. "Sales channels ›" opens the sales channels settings (a plain label for staff who can't open them). Every control in the frame is 44px on phones and touch screens, compact only with a mouse (`md:pointer-fine:` in `nav-button.ts`).
- The top bar holds one search pill (`Cmd+K` cap), help, notifications and the store menu. Below `md` Help moves into the store menu (Discord, GitHub issues, and keyboard shortcuts on a device with a mouse). The store menu paints with the name and host this browser last showed until their reads answer (`useShownStoreIdentity`); from `xl` the name has a fixed 96px slot, so its arrival on a first visit never moves the bell, Help or the pill. On phones and touch screens the search palette has a Cancel button, as iOS search does. While a form is dirty, the contextual save bar takes over the whole top bar (`SaveBar` portals into `#admin-top-bar`): a light bar with the message at the start, Discard, then Save; a screen reader hears it appear (a `role=status` line); it shakes when leaving is blocked.
- Navigation rows use `NAV_ROW` (`nav-button.ts`). The current page (`aria-current=page`) sits on the `bg-sidebar-accent` pill in semibold.
- Declare every keyboard shortcut once in `shortcuts.ts` (`SHORTCUTS`, `matchesShortcut`). The `?` dialog lists that table.
- The panel animates only after a change, never on load: the navigation takes its new width at once and the page column lays out once in its new place; only the canvas' start edge then travels from where it was (200ms: a clip that opens when the canvas grows, a shadow of its own shape that retracts when it shrinks), so the store menu, the bell and every end-aligned control stay still in every frame, and the search pill slides by a transform. Meanwhile a new panel or flyout slides in 8px from the rail's side (180ms, mirrored in right-to-left). Sub-pages appear by opacity and transform only. Reduced motion turns all of it off. The page-loading bar (`AdminNavigationProgress`) appears after 180ms.

### Theme document fields

Use `MediaField` (Files picker) and `LinkField` (made canonical when the field is left) from `components/admin/online-store/schema-form/resource-fields.tsx`. Never hand-write a section or block settings form: `SchemaSettingsForm` draws it from the registry's zod schemas, and `labels.test.ts` fails on a setting without an English and a Bangla label in `i18n/theme-settings.ts`. Ordered picks inside a section move with up and down buttons. Sections and product page modules also reorder by drag handle or by keyboard (Space, arrows, Space).

Preview updates must converge to the latest draft and match a fresh render, including empty sections, grouped banners and phone order. Failed renders retain the canvas with Retry; historical previews never receive working-draft edits. Verify these transitions through the actual editor as well as the bridge tests.

## Status to badge variant

Code: `components/admin/orderview/status-badges.ts` (`statusBadgeVariant(status, kind)`) and `components/admin/resource/StatusBadge.tsx` (`RESOURCE_STATUS_VARIANT`). A status not listed is `secondary` (neutral). The badge always carries the word. Colour is never the only signal.

| Kind | `success` | `info` | `warning` | `attention` | `destructive` |
| --- | --- | --- | --- | --- | --- |
| Order | delivered | processing, confirmed, shipped | returned | pending | none |
| Payment | none | none | unpaid, partial | none | failed |
| Fulfillment | none | none | partial | pending | none |
| Returns, cash collection, requests, messages | received, collected, sent, delivered | approved, in_transit | partial | requested, submitted, under_review, pending | failed, dead_lettered, rejected |
| Record (products, categories, brands, collections, pages, posts, discounts) | active | scheduled | none | draft | expired, error |

Record states `archived`, `hidden` and `inactive` are `secondary`. A cancelled, refunded, returned or incomplete order shows only its status badge (`orderStatusBadge`).

## Read-only mode

Staff who can view a page but not edit it (polish bar R5) see one consistent page:

1. `ReadOnlyNotice` (`components/admin/states`) once, under the page header: an info banner, "You can view this page but not change it", and who grants edit access (the store owner's name from `/rbac/my-permissions`, else "the store owner").
2. Values are text, never disabled inputs: replace each editable `Field` with `ReadOnlyValue` (the value, "—" when empty, codes in mono, money and dates formatted) in the field's place with its label. Rich text renders as content. A disabled control is for a choice that is unavailable now, not for missing permission.
3. Nothing that writes is drawn: no save bar (an editor registers no save entry), no create, delete, upload, reorder or status controls, no primary action in the header, and "More actions" keeps only reading actions (view, print, copy link). Navigation, search, filters and exports that only read stay.
4. One switch per page: the page reads its edit permission once (`useHasPermission(...)`) and passes `readOnly` down; components never check permissions for their own copy of the rule.

The harness checks it with a view-only session: `[data-slot=read-only-notice]` is present and no enabled control would send a mutating request.

## Right to left

Write sides as the reading direction sees them, so a right-to-left language mirrors the page:

- Use logical utilities: `ms-`/`me-`, `ps-`/`pe-`, `inset-s-`/`inset-e-`, `border-s`/`border-e`, `rounded-s-`/`rounded-e-`, `text-start`/`text-end` (lint: `scripts/check-source-policies.mjs`). Keep a physical side only for centring with a translate or a position measured in pixels from the left; add it to `PHYSICAL_UTILITY_ALLOW` with that reason, or pair it with `rtl:`.
- Write CSS with logical properties (`inset-inline-start`, `margin-inline-end`, `border-inline-start`).
- Arrows and chevrons that point along the line (lucide `chevron-*`, `arrow-*`) mirror by themselves (`global.css`); a rotated disclosure chevron keeps its turn.
- `<html dir>` follows the language (`applyDocumentLocale`). Tests use the pseudo-locale `RTL_PSEUDO_LOCALE` (`ar-XB`); the catalogs stay English and Bangla.

## Checklist for every screen

- Check light and dark, including badge contrast. Cause no layout shift from data or fonts.
- Keep focus visible and never hidden under a sticky bar. `Esc` closes overlays.
- Make touch targets at least 24px, and rows and buttons at least 40px.
- Use `loading` on async actions, so a double submit is impossible.
- Check the Bangla render: no clipped marks, buttons grow.

## The polish bar

The measurable bar for every screen, at any data size: 0 rows or 1,000,000. Each rule has an ID (cite it in reviews and audits) and one check:

- `lint`: ESLint, `scripts/check-source-policies.mjs` or a catalog test fails the build.
- `harness`: `pnpm quality:admin` measures it in a real browser (390, 768, 1024, 1440 px; en and bn; light and dark). The check after `→` is the definition the harness implements. `±1` means one CSS pixel.
- `review`: a person checks it against this text and the reference.

Where a `lint` or `harness` check does not exist yet (`docs/ADMIN-QUALITY.md`, "Not yet automated"), review the rule by hand. A screen passes the bar when it has zero `harness` failures at every width and language.

Reference: the expanded variant row (product page, Variants): labels above fields, one control height, help under its field, an aligned two-column grid on a quiet inset card, the SKU as a mono subtitle, numbers in fixed-width fields.

Harness hooks. Shared components carry these `data-slot` names; the harness selects by them: `page-header`, `page-title` (the `h1`), `page-actions`, `card`, `inset`, `field`, `field-label`, `field-control`, `field-help`, `field-error`, `index-table`, `bulk-bar`, `pagination`, `empty-state`, `error-state`, `skeleton`, `presence`, `offline-banner`, `read-only-notice`, plus the existing `topbar`, `dialog-content`, `dialog-footer`, `sheet-footer`, `alert`, `[data-save-bar]` and `#admin-main-scroll`. A screen that hand-builds one of these parts fails the harness, because the part has no slot.

### Spacing and alignment

| ID | Rule | Check |
| --- | --- | --- |
| S1 | Use the 4px scale only: 0, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48. | lint (`no-arbitrary-values`) |
| S2 | Label to control: 4px (`gap-1`). | harness → for each `label[for]` above its control: `control.top − label.bottom` = 4 ±1 |
| S3 | Control to help or error: 4px. Error replaces help; it never stacks under it. | harness → `[data-slot=field-help],[data-slot=field-error]`: `top − control.bottom` = 4 ±1; never both visible in one field |
| S4 | Field to field in a card: 16px vertical (`gap-4`). In an inset card: 12px (`gap-3`). | harness → vertical gap between sibling `[data-slot=field]` = 16 ±1 (12 ±1 inside `[data-slot=inset]`) |
| S5 | Fields side by side share one grid: equal columns, 16px gap (12px inset), tops aligned. Never mix a ½ and a ⅓ column in one card section. | harness → sibling fields in a row: equal width ±1 and equal `top` ±1 |
| S6 | Card padding 16px (`p-4`); card to card 16px; page side padding 12/16/24px (`px-3 sm:px-4 md:px-6`). | harness → `[data-slot=card]` padding-inline 16; sibling cards 16 apart |
| S7 | Inside one card, every section and row starts at the same inline edge as the card title. | harness → `left` of the first text in each row of a card = card title `left` ±1 |
| S8 | Page widths by page type: index `max-w-7xl`; detail and form `max-w-5xl` (⅔ + ⅓ from 1024px); settings `max-w-3xl`; one-card task `max-w-2xl`. | harness → `main > *` width; the `Page` component holds the widths |
| S9 | Help text aligns to the field's start edge, never centred or end-aligned. | harness → `field-help` `text-align` = start |

### Field

| ID | Rule | Check |
| --- | --- | --- |
| F1 | One `Field` primitive (`components/ui/field.tsx`): label, control, help, error. Never write a local `Field`, a label stack with `space-y-*`, or a bare `<Label>` beside a control. | lint (`fieldRules` in `eslint.config.js`) → no `*Field` function outside `components/ui` that renders a `Label` with a text control; no `Label` directly inside a `space-y-*` parent; no `Label` followed by a sibling text control |
| F2 | The label is above the control, sentence case, 1–3 words, `text-body font-medium`. A single checkbox or switch puts its label after the control on the same line. | review |
| F3 | Units and currency are a prefix or suffix inside the control (`৳`, `g`, `%`), never in the label ("Price (৳)"). | harness → no visible `label` text matches `/\(.{1,3}\)$/` |
| F4 | Money, quantities, weights and percentages use `MoneyInput`/`NumberInput` (`NumberTextInput` when the form keeps text): one reader that knows the store's decimal mark, tabular digits, a fixed width (`w-40`, `w-32` for quantities) in dense rows, full column width in forms. No `type="number"`, no removing of commas. | lint |
| F5 | Codes (SKU, barcode, order number, tracking) are `font-mono` in fields and subtitles, never bold. | review |
| F6 | Placeholder shows an example, never the label or an instruction. | review |
| F7 | Optional fields say "(optional)" in the label; required fields have no star. | review |
| F8 | Validate on blur, then on every change while the field is invalid; on a failed submit focus the first invalid field. | harness → submit an empty required form: `document.activeElement` is the first `[aria-invalid=true]` |
| F9 | A yes/no that saves with the form is a `Checkbox`; a setting that applies at once is a `Switch`. Never both styles for the same kind of choice in one card. | review |

### Controls and buttons

| ID | Rule | Check |
| --- | --- | --- |
| C1 | One control height: 36px from 640px with a mouse or trackpad, 44px below 640px and on touch screens, for inputs, selects, date fields and buttons beside them. Bangla keeps the height; the line grows inside it. | harness → visible `input,textarea[rows="1"],button[role=combobox]` heights ∈ {36} (≥640) or {44} (<640) |
| C2 | Controls in one row have one height. `size="sm"` (32px) only in table cells, card headers and menus with no field beside them. | harness → elements of one flex row whose boxes overlap vertically by >50%: max height − min height ≤ 1 |
| C3 | One primary button per view: the page, each open dialog, each sheet. When the save bar shows, the page has no other primary. | harness → visible `.shadow-button-primary` outside overlays ≤ 1; in each `[role=dialog]` ≤ 1 |
| C4 | Order: secondary actions, then the primary at the end. More than two secondary actions go into "More actions". | harness → `[data-slot=page-actions]`: ≤ 3 visible buttons; primary is last |
| C5 | Never a disabled primary as the only cue. Disabled buttons say why (tooltip or help line). | review |
| C6 | Touch targets: ≥24×24px everywhere, ≥44px tall below 640px and on any touch screen (a tablet is wide): a 44px target turns compact only with a fine pointer, `sm:pointer-fine:h-9`, never `sm:h-9` (lint). A caller resizing a primitive writes the same modifiers (`<Button size="icon" className="sm:pointer-fine:h-8">`) so the class merge drops the primitive's size; a plain `sm:h-8` or `@[38rem]:w-26` loses to it on CSS order (`size-override-policy.test.tsx`). A 16px checkbox gets a 24px (44px on phones) hit area. A link on a line of its own uses `standaloneLinkClassName` (or `standaloneLinkTarget` to keep its own colour, both in `components/ui/link.ts`); a link inside a sentence stays inline. | harness → `button,a[href],[role=checkbox],[role=switch],[role=radio],[role=tab]`: hit box ≥ 24×24; ≥ 44 tall under 640 (a link on a line of its own included) |
| C7 | Icon-only buttons have an accessible name and a tooltip. | lint (`buttonRules`: a `Button` with an icon size needs `aria-label`) · harness → every visible `button` has text, `aria-label` or `aria-labelledby` |
| C8 | Links are `text-link`. Underline only on hover, except inside running text. | review |

### Card and form section

| ID | Rule | Check |
| --- | --- | --- |
| K1 | A card has a title (`text-heading-sm`) and, at most, one sentence of description. Its one action sits in the title row (`CardHeading`). | review |
| K2 | Sections inside a card are separated by `border-t` and 16px, never by nested cards. | lint (rule 13) |
| K3 | A quiet inset (`Inset`: `rounded-lg border bg-muted/30 p-3`, no shadow; the reference row's light fill with an edge) holds detail that belongs to one row (expanded variant, address, line item). | review |
| K4 | A collapsible card shows its state in one line when closed ("Not a gift card", "2 bundles"). | review |
| K5 | Never place text directly on the page background, except the page title and the empty first-run card. | review |

### Index table

| ID | Rule | Check |
| --- | --- | --- |
| T1 | Every list uses the index-table kit (`DataTable` + `ResourceListPage`, DESIGN.md Tables): never a hand-built `<Table>` for a list of records. | lint → `components/ui/table` imported only by the data-table kit and the line editors and read-only summaries on `TABLE_OWNERS` (eslint.config.js) |
| T2 | Anatomy, top to bottom: page header, view tabs, toolbar (search, filters, sort, columns), rows, pagination. One toolbar layout for every list: search, a "Filters" button, a sort menu, a columns menu. | review |
| T3 | Row height: 52px for rows with a two-line title or a thumbnail, 40px for single-line lists; every row on a page has the same height. | harness → `tbody tr` heights: max − min ≤ 1 |
| T4 | Cells align to the row's vertical centre, including the title cell. | harness → each `td` content box centre = row centre ±2 |
| T5 | Numbers, money and counts align end and use tabular digits; their heading aligns end too. | harness → `td[data-numeric],th[data-numeric]` `text-align: end`, `font-variant-numeric` includes `tabular-nums` |
| T6 | An end-aligned column is followed by ≥24px before a start-aligned column. Put numeric columns at the end of the row where possible. | harness → numeric cell content right edge to next cell content left edge ≥ 24 |
| T7 | Free text truncates at the column's max width with the whole value in a tooltip or `title`. Names may take two lines. Codes never wrap. | harness → every element with `text-overflow: ellipsis` or `-webkit-line-clamp` and overflow has `title` or `aria-describedby` |
| T8 | Column widths follow content: an ID column is as wide as its widest ID, never wider than the name column. | harness → `th` width of an ID/date column ≤ width of the primary column |
| T9 | Sticky header under the top bar; on horizontal scroll the checkbox and title columns stick. | harness → scroll `#admin-main-scroll` 600px: first `thead th` `top` = topbar bottom ±1 |
| T10 | Selection: a checkbox column; Shift+click selects a range. With rows selected, the bulk bar replaces the toolbar in place and stays in view (sticky) while the list scrolls; on a phone it is fixed at the bottom, with "Select all N on this page". | harness → select a row, scroll to the end: `[data-slot=bulk-bar]` is inside the viewport |
| T11 | "Select all N" selects the whole filtered set by query, not by gathering rows: the bulk action sends the list's filter and the API walks the matches in slices of at most 90. The label reads "All 52,341 matching selected", or "All 1,000+ matching selected" past the count cap. | review (`lib/bulk-selection.ts`, `schemas/bulk-matching.ts`) |
| T12 | Default page size 50; the choice is kept per list. One pagination component (`pagination` slot): range label, then Previous/Next. Hide Previous/Next when there is one page. | harness → `[data-slot=pagination]` buttons absent when total ≤ page size |
| T13 | Counts above 1,000 that the API caps read "1,000+"; an exact count is shown only when the API counts it. Never a client-side count of a partial page. | harness → mocked capped total: range label ends with "+" |
| T14 | Phones (<640px container) show cards: title, then one secondary line, then status; the row menu stays. The name keeps priority over the phone number. | review |
| T15 | Rows open by a real link (`<a href>`), so Cmd-click and middle-click open a new tab. | harness → each row has an `a[href]` to its detail page |

### Detail and form page

| ID | Rule | Check |
| --- | --- | --- |
| P1 | Header: back link, title (wraps, never truncates), status badges, one meta line ("Placed Oct 8 at 3:42 PM · Online store"), then secondary actions, "More actions", previous/next. | review |
| P2 | Two columns from 1024px: main ⅔ (the record's content), side ⅓ (status, organization, notes). On phones the side column's status card comes first, the rest after. | harness → at 1440: side column width / main width = 0.5 ±0.05 |
| P3 | One composer per purpose: a record has one place to write a team note. | review |
| P4 | Save is only in the contextual save bar (and Cmd/Ctrl+S). No second Save at the page bottom. | harness → no visible `main button` named Save while `[data-save-bar]` exists |
| P5 | A create page shows its create action (save bar or a footer primary) before the first edit. | review |
| P6 | A section on a save bar page that acts with its own button (a password change, two-step setup) carries `OWN_SAVE_ATTRIBUTE` (`data-own-save`) on its root: the bar's "To save, fix N problems" never lists, counts or focuses its fields. | test → `ProfileHeader.test.tsx` |
| P7 | An existing record is dirty only while its editable values differ from the current saved baseline, by one rule: `useFormDirty(form)` for a react-hook-form editor, `sameFormValue(draft, saved)` (`lib/form-values.ts`) for a state draft; never a `JSON.stringify` compare (`scripts/check-source-policies.mjs`). Editing and restoring those values removes Save/Discard and the leave warning. Normalize display/storage representations at their owning field boundary; ordered content and real dependent changes remain meaningful. A pending save must preserve edits made after submission. | review + focused interaction tests → edit, revert, discard, acknowledged save and edit during save |

### Overlays and feedback

| ID | Rule | Check |
| --- | --- | --- |
| O1 | Dialog: title (names the object), one sentence, body, footer with ≤2 buttons, primary last. Widths: 512px default, 640px for forms, 800px for pickers. | lint (footer ≤2: existing review) · harness → `[data-slot=dialog-content]` width ∈ {512, 640, 800} from 640px |
| O2 | A dialog holds at most 5 fields; more is a page or a sheet. Never a dialog over a dialog. | harness → never two `[role=dialog][data-state=open]` |
| O3 | Destructive confirmation: `AlertDialog`, title "Delete 'Cotton panjabi'?" with the name in quotes, the consequence in one sentence, the destructive button names the action. | review |
| O4 | Sheet: right side, 448px, header, scrolling body, bordered footer. For previews and side tasks that keep the list visible. | review |
| O5 | Toast: noun + past verb, ≤3 words, bottom centre, 4s; 10s with an action. Never for errors that block work (banner) or for validation (field). | lint → catalog test: `toast.*` keys ≤ 3 words |
| O6 | Status badge: always a word, a tone from the status table, never colour alone. | lint (existing) |

### States

Code: `components/admin/states/`. Never hand-build one of these views.

| Situation | Component |
| --- | --- |
| Nothing made yet (E1) | `EmptyState` (icon, action title, one sentence, `action`, `secondaryAction`, help link; one card, or `card={false}` inside one) |
| No match for filters or search (E2) | `FilteredEmptyState` (`title`, `onClearFilters`), where the rows go |
| A card with nothing yet (E3) | `SectionEmpty`, one muted line |
| A failed read (R1, R3) | `ErrorState`: `layout="page"` (the page title stays as h1, Retry is the primary), `"card"` (inside the table or card), and `InlineError` for one card of several (one line and Retry; it downloads nothing more). `what="orders"` reads "Couldn't load orders". The reason comes from the error: offline, unreachable, server down, updated (Reload), fault (Copy details). |
| A part whose file did not load | Write `lazy` from `~/lib/lazy` (lint refuses React's): its place shows `InlineError` with Try again. A window takes `open` and `onOpenChange` (their type is checked) and then shows a small window instead; a menu keeps its button. `lazyQuiet` only for what nobody waits for. |
| A record that is gone (R2) | `RecordNotFound`: names the record and links to its list, both from the route path (`record-resource.ts`) |
| No page, no access (R4) | `PageNotFound`, `NoPermissionState` (`area`, `ownerName`) |
| View-only (R5) | `ReadOnlyNotice` (see Read-only mode) |
| Offline (R6) | `OfflineBanner`, drawn by the shell; `useOnlineStatus()` |
| Loading (L1, L2) | `PageSkeleton` (`detail`, `settings`, `index`, `page`) |

Route boundaries come from the router defaults (`lib/route-error.tsx`): a failed loader renders `ErrorState`, a 404 `RecordNotFound`, a 403 `NoPermissionState`; a loader slower than 300 ms (`ROUTE_PENDING_MS`) renders the page's `PageSkeleton` for at least 300 ms. Pages opened most from links (order, product, customer) get their card layout from `PAGE_SHAPES` there; never put a `pendingComponent` in a route file, because the router plugin splits it into a chunk that a cold or offline load must download first. The failed-read view ships with the router; the not-found and no-access views load after the first page. Offline, a page whose code is already in the tab opens with its cached data; any other page waits and opens on reconnect (the banner says so), and failed reads run again. Saves are never queued.

| ID | Rule | Check |
| --- | --- | --- |
| E1 | First-run empty (nothing created yet): one card, icon, an action title ("Add your first product"), one sentence, one primary action, a help link. No table headers, tabs, search or totals around it. | harness → mocked empty list: no `thead`, `[role=tablist]`, search input or second primary in `main` |
| E2 | Filtered empty: inside the table, "No orders match these filters", one sentence, "Clear filters". | harness → search a nonsense term: `[data-slot=empty-state]` contains a "Clear filters" button |
| E3 | Section empty (a card with nothing yet): one muted line, no icon, no illustration. | review |
| L1 | Cold load (a deep link): the shell, the page title and a skeleton paint within 300ms of the app's first render, before data arrives. Never a blank page with a spinner. | harness → API delayed 3s: within 1s of navigation `[data-slot=topbar]` and `h1` are visible |
| L2 | Skeleton shape equals content: the real page title, card titles and table headings; rows to the page size or the viewport; no layout shift on arrival. | harness → API delayed 2s: CLS of `main` from skeleton to data ≤ 0.02 |
| L3 | Show a skeleton or spinner only after 300ms; keep it at least 300ms once shown. | harness → API delayed 200ms: no `.animate-pulse` or `.animate-spin` ever visible |
| L4 | Refetch keeps the old rows readable: no dimming overlay; a 2px progress line or the button's own spinner. | harness → during a refetch, `main` has no element with `bg-background/50` covering rows |
| R1 | One `ErrorState` for a failed read: the page title stays, what failed ("Couldn't load orders"), why when known, Retry, and where to go. Never "Nothing changed" for a read. | harness → main read returns 500: `[data-slot=error-state]` contains `h1` text, a Retry button; topbar and navigation stay |
| R2 | Not found names the record and links to its list: "This gift card doesn't exist or was deleted" + "Back to gift cards". | harness → `/admin/<resource>/missing-id`: `[data-slot=error-state] a[href$=<list route>]` |
| R3 | Partial data: when one read of several fails, the others render; the failed card shows a one-line error with Retry. | harness → fail one secondary read: other cards still render |
| R4 | No permission for the page: a page that names the area and the person to ask (the store owner's name). | review |
| R5 | View-only permission on a page: one `ReadOnlyNotice` banner at the top; values show as plain text, not disabled inputs; no create, delete or save controls. | harness → view-only session: no enabled control that would send a mutating request; `[data-slot=read-only-notice]` present |
| R6 | Offline: a banner under the top bar within 2s ("You're offline. Your changes stay here until you reconnect."); saves wait, never fail silently; reads retry on reconnect. | harness → `context.setOffline(true)`: `[data-slot=offline-banner]` visible within 2s |

### Copy

| ID | Rule | Check |
| --- | --- | --- |
| Y1 | Plain words, newcomer-first, sentence case, no jargon (no cron strings, raw IDs, HTTP codes, "Nothing changed"). | review · lint → catalog test bans `cron`, `HTTP`, `null`, `undefined`, `Error:` |
| Y2 | Buttons: verb + noun ("Add product"), no articles, no "Please", no "!". | lint → catalog test: button keys match `^[A-Z][a-z]+( [^ ]+){0,3}$` and have no `!` |
| Y3 | Titles of empty states are actions; error titles say what failed in ≤6 words. | review |
| Y4 | Use "…" (one character) for loading and for menu items that open a dialog. | lint → catalog test bans `...` |
| Y5 | Every visible word comes from the catalogs in both languages; app, theme and seed defaults that show in the dashboard are translated too. | harness → bn: visible text matching `/\b[A-Za-z]{4,}( [a-z]{3,})+/` outside data cells and the allowlist = 0 |

### Motion and latency

| ID | Rule | Check |
| --- | --- | --- |
| M1 | Every press shows a visual response within 100ms (pressed state, spinner in the button, optimistic change). | harness → click a primary action with the API delayed 2s: within 100ms the button has `aria-busy` or the target changed |
| M2 | Optimistic updates for reversible single-record changes (status, tag, assign, toggle); roll back with an error toast on failure. | review |
| M3 | Hover is instant; animate only transform, opacity or size; ≤200ms; reduced motion turns it off. | lint (existing rule 7) |
| M4 | Mutations under 500ms show no toast-level spinner; longer work (export, import, bulk on >90 rows) runs as a job with progress and a done toast. | review |

### Keyboard and focus

| ID | Rule | Check |
| --- | --- | --- |
| Q1 | Every action reachable by Tab, in reading order; the focus ring is 2px `ring-ring` and never hidden under the top bar or save bar. | harness → Tab through `main`: each focused element's top ≥ topbar bottom and its outline is visible |
| Q2 | `Esc` closes the top overlay and returns focus to its trigger. | harness → open each dialog, press Esc: `document.activeElement` is the trigger |
| Q3 | Shortcuts come from `shortcuts.ts`: `Cmd/Ctrl+K` search, `/` list search, `Cmd/Ctrl+S` save, `Cmd/Ctrl+Enter` send or submit, `?` the list. Index lists add `J`/`K` to move and `X` to select (Linear). | review |
| Q4 | Menus, listboxes and tabs move with arrow keys; Home/End jump. | review (Radix) |

### Collaboration

Presence must be impossible to miss, as in Figma, Google Docs and Linear.

How to use it (`lib/realtime/store.tsx`): pass `<PresenceSlot presenceKey revision dirty changedFields onLoadLatest />` as `PageHeader`'s `presence` and mark the editor root with `data-presence-root={key}`. The slot reserves a 96×28 box at once and loads the rest after the first render (`EditorPresenceView`: avatars, focus reporting, and the banner, field rings and save notice, which float and take no space), so no route pays for it up front. `FormContainer`, `SettingsPage`, the product editor, the theme editor and order detail already do. A field's key is its control's form `name`, else the nearest `data-field`: give custom controls (selects, comboboxes) a `data-field` on their field wrapper. Lists: `useListPresence("order")` (`lib/realtime/list-presence.ts`) once per list and `RowPresence` in the row's title cell. Colours: `--presence-1` … `--presence-6`, set per person as `--presence` (`presenceVar` in `presence-style.ts`) and painted with `bg-(--presence)`, `ring-(--presence)`, `text-(--presence-foreground)`.

| ID | Rule | Check |
| --- | --- | --- |
| W1 | Avatars of everyone on the record sit in the page header beside the title: 28px circles, a stable colour per person, initials, the name on hover and focus, at most 3 then "+N". The space is reserved, so arriving people never move the page. | harness → inject presence: `[data-slot=page-header] [data-slot=presence]` holds ≥1 avatar with an accessible name; `main` CLS = 0 |
| W2 | When someone else is editing the same record (unsaved changes or a field focused), a one-line banner names them and the record. Only an editor with an adopted merge path promises automatic merging; other editors advise reviewing the saved version. Viewers report viewing, never editing immutable controls. It floats at the bottom of the view (never moves the fields), is dismissible, and comes back when someone new starts editing. | harness → inject presence with `editing`: `[data-slot=presence-banner]` visible; `main` CLS = 0 |
| W3 | A field another person has focused shows a 2px ring in their colour and their first name on a tag at its top end. | review (the hub's `focus` message: field key only, rate-limited) |
| W4 | When someone else saves: a dirty draft whose changed fields differ is merged at once, "Rahim saved Price and Stock: merged into your draft"; a clean editor reads "Rahim saved: reload to see the changes" with "Reload"; fields both changed read "…which you changed too" with "Load latest", and the save's clash opens the merge choice dialog. Field names link to the fields. | harness → inject `saved`: `[data-slot=alert]` with "Reload" |
| W5 | Lists show presence: a small avatar and "Rahim is viewing" on a row someone has open (`RowPresence`; orders and products). | review |
| W6 | Presence appears on every editor and on order and conversation pages, not only on forms. | review |

### Bangla and long text

| ID | Rule | Check |
| --- | --- | --- |
| N1 | No clipped text: no fixed height on an element that holds text; Bangla vowel signs never cut. | harness → bn: every visible text element with `overflow: hidden` has `scrollHeight ≤ clientHeight + 1` |
| N2 | No horizontal page scroll at any width ≥ 360px. | harness → `document.scrollingElement` and `#admin-main-scroll`: `scrollWidth ≤ clientWidth` |
| N3 | Buttons, tabs, labels and headings never truncate; they wrap or grow. Placeholders fit their field in both languages. | harness → no `button,label,[role=tab],h1,h2,h3` with `scrollWidth > clientWidth`; input placeholder width ≤ input content width |
| N4 | Long names: two lines then an ellipsis in lists, wrap in titles; long codes and URLs break anywhere (`overflow-wrap: anywhere`). | review |
| N5 | A filter row that does not fit wraps under the search; on phones filters fold into one "Filters" button. | harness → 390px: the toolbar is ≤ 2 rows tall (≤ 96px) |
| N6 | Copy fits Bangla: budget 30% more width than English for buttons and tabs. | review |

### Large stores

Every list and picker must work at 100,000 rows.

| ID | Rule | Check |
| --- | --- | --- |
| X1 | Server paging for every list: ≤100 rows in the DOM per table; no request for "all" records. | lint → no query option with `limit` ≥ 500 outside the allowlist · harness → `tbody tr` ≤ 100 |
| X2 | Search, filter and sort run on the server, debounced 300ms, with the previous rows kept while it loads. | review |
| X3 | Pickers (products, customers, collections, categories, countries, places) search on the server and page (`SearchableSelect` `load`). A picker never downloads its whole list. | review |
| X4 | A list inside one record (variants, line items, menu items, zone areas) shows the first 50 and searches or pages beyond; >100 rows render virtualized. | review |
| X5 | Counts that the API caps show "1,000+"; totals and sums come from the API, never from a page. | harness (T13) |
| X6 | Bulk actions on a filtered set run on the server by filter with progress, never as client loops over rows: the dashboard repeats one bounded request per slice (`runMatching`) and shows the count done, with Stop. | review |
| X7 | Exports and imports run in the background with a progress row and a notice when done. | review |
| X8 | The theme editor, navigation editor and category tree stay usable with 5,000 products, 500 categories and 200 menu items: lazy children, search, no full-tree render. | review |

## Lint

`eslint.config.js` applies these rules as `error` to `src/**/*.tsx`, including `src/components/ui/**`. Test files are excluded.

`@shadcn/lint` (behavior is defined by the plugin):

| Rule | Approved exception |
| --- | --- |
| `no-restyle` | Pass layout classes (margin, size, position, z-index, grid templates, icon alignment) to primitives. Titles (`CardTitle`, `DialogTitle`, `SheetTitle`, `AlertDialogTitle`) also take a type-scale class. `Card`, `CardContent`, `CardHeader`, `CardFooter`, `DialogContent`, `SheetContent`, `PopoverContent`, `TableCell`, `TableHead` and `TabsContent` also take spacing. |
| `no-raw-colors` | None. |
| `no-arbitrary-values` | Layout values and `transition-[property]`. |
| `no-inline-styles` | Runtime values only as custom properties: `style={{ "--swatch": merchantColour }}` with `bg-(--swatch)`. |
| `no-unknown-classes` | `rich-content` and `ProseMirror` (stylesheet classes). |
| `require-static-classes` | None. |

`no-restricted-syntax` checks class strings in `className`, `cn`, `cva`, `clsx`, `cx` and `...ClassName` constants. It enforces every rule marked (lint) above, `dark:` variants, `NativeSelect` and the raw `<select>`. Outside `components/ui` it also enforces F1 (`fieldRules`) and C7 (`buttonRules`). `no-restricted-imports` (all of `src/**/*.{ts,tsx}`) rejects `@radix-ui/react-select`, `components/ui/select` and `native-select`, and `toast` from `sonner` (import it from `~/lib/toast`; `src/lib/toast.ts` is the one exception).

For any other exception, write `// eslint-disable-next-line <rule> -- reason`.

## Raw color to token

Use this map when you convert pasted code. Delete every `dark:` class, `tracking-*`, `uppercase`, `transition-colors` and `transition-all`.

- Hue: emerald and green are `success`. Amber and orange are `warning`. Yellow is `caution`. Red and rose are `critical` (`destructive` on buttons). Sky, blue, indigo, cyan, teal, violet and purple are `info`.
- Shade: a `-50`/`-100` background is `bg-{tone}-surface`, a `-200`/`-300` border is `border-{tone}`, a `-500`/`-600` background is `bg-{tone}` with `text-{tone}-foreground`, and `-600` to `-800` text is `text-{tone}`.
- Grey (gray, zinc, slate, neutral): a `-50`/`-100` background is `bg-muted`, `-200` is `bg-secondary` or `border-border`, `-400` to `-600` text is `text-muted-foreground`, `-700` to `-900` text is `text-foreground` and a `-800` to `-950` background is `bg-topbar` or `bg-card`.
- `bg-white` is `bg-card`. `bg-black/50` to `bg-black/80` is `bg-overlay`. `text-white` on a fill is `text-{tone}-foreground`.
- Size and weight: `text-xs` is `text-caption` (badges, column headings, shortcuts only), else `text-body`. `text-sm` and `text-[8px]` to `text-[13px]` are `text-body`. `text-base` is `text-body-lg` or `text-heading-md`. `text-lg` and `text-xl` are `text-heading-lg`. `text-2xl` and larger are `text-heading-xl`. `font-bold` is `font-semibold`.
