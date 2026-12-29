# Design the buyer's private pages

The cart, checkout, payment, receipt and account pages hold a buyer's cart, address, phone number and codes. No theme or app script runs there, and no theme markup or CSS beside the store's parts. You design them with data the store draws:

- you **arrange** the store's parts and the apps' targets, and choose each part's variant;
- you give those parts, and the apps' blocks, their **look through typed tokens** (colours per scheme, sizes, radii, fonts, columns);
- you **choose** the store's words for its actions and amounts, **write** its headings and empty states, and swap its icons;
- you **place** the store's controls: the light or dark switch and the market and language forms;
- where the buyer does not pay, your header and footer may draw, inert, in a shadow root ([below](#your-header-and-footer-on-the-buyers-own-pages)).

The store writes every CSS rule from your values, checks every colour a buyer reads, and keeps what a buyer must see and do.

| Page | You set |
| --- | --- |
| Cart page, payment step | Arrangement, variants, tokens, words, icons; on the cart page also the controls |
| Cart drawer | Arrangement, words, icons. It opens over public pages, so its look comes from your public stylesheet. |
| Receipt, account | Tokens. Their parts keep the store's order; the card order, receipt width and account menu are the closed choices in [themes.md](themes.md#templates). |
| Phone tab bar | Its own [set of tokens](#the-phone-tab-bar) |
| Every other buyer page | Nothing beyond those closed choices ([the list](#the-routes-each-key-reaches)) |

No section of the homepage, a landing page or another template draws on a private page, and `pages.templates` has no cart template (`private_page_template`).

Each page is compiled, served and refused on its own. It takes your theme-wide choices (the page paint, where the controls sit) only when you **name** it: `pages.<page>` holds an arrangement other than the store's, or `tokens.<page>` is set (`{}` is enough). A page you do not name draws as the store does, and so does a page that joins this model in a later release.

## What you set

A template sets them under `privatePages`. The merchant's theme document holds the same object, so a merchant or an agent can edit it too.

| Field | What it is |
| --- | --- |
| `controls` | Where the store's controls sit on the cart page ([the store's controls](#the-stores-controls)) |
| `pages.cart`, `pages.checkout`, `pages.cartDrawer` | An arrangement per page (`checkout` is the payment step). Left out, the store's own. |
| `tokens` | The look, per page and style target: `{ "cart": { "summary": { "background": "card", "radius": 0 } } }` |
| `labels` | The store's word you choose for an action or an amount (`{ "dialog.confirm": "continue-checkout" }`), or your own words per language for a heading or an empty state (`{ "cart.heading": { "en": "Your Cart", "bn": "আপনার কার্ট" } }`) |
| `icons` | Your image for a store icon: `{ "cart.empty": { "app": "acme.studio", "file": "icons/bag.svg" } }`, a file in your `public/`. `app` is the app your template comes from (`foreign_asset` otherwise). |

Applying a template that sets `privatePages` replaces the store's whole object; one that sets none drops any icon of another app.

**When it is checked.** The store checks and compiles all of it when the theme is saved or published, never on a buyer's request, and stores the result in `compiled` (never set it yourself). A refusal names its `reason` ([below](#refusals)). `validate` runs the same checks on every template you ship and prints each with its place and reason, so a template that validates is one the store applies and saves.

**After a store update:**

- With a newer compiler, every private page shows the store's default look, whole, until the next maintenance run compiles the published theme again: about 15 minutes at standard capacity, 17 to 20 at small. The merchant's theme page says so. A draft waits for its save.
- With stricter checks, your look stays until that run. If the new check refuses a page, only that page takes the default look, and the theme page names it, says why and how to fix it (`compiled.refused`). Publishing again is refused only for what the publish changes.

## Not available yet

A theme writes no markup and no CSS on these pages. Refused as `not_available`:

| You set | Instead |
| --- | --- |
| `chrome: "theme"` | Declare `buyerPages: true` on your header and footer skins ([below](#your-header-and-footer-on-the-buyers-own-pages)) |
| `search` (the store's search in your header) | |
| `css`, `assets` | Tokens |
| A `{ "type": "content" }` node (your words or picture) | `labels`, `icons` |
| An arrangement of the receipt, the account or the tab bar | Tokens |

A stored theme that holds one of the first four still reads: the store drops them, and that theme's private pages draw the default look until your next save.

## Arrangements

An arrangement is `{ frame?, layout?, items? }`:

- `frame`: the cart page and the payment step take `standard` or `narrow`; the drawer `standard` (380px) or `wide` (440px).
- `layout`: the page as a tree of nodes. Leave it out to keep the store's layout.
- `items.line`: the layout of one cart line, repeated for every line.

| Node | Shape | Draws |
| --- | --- | --- |
| Layout | `{ "type": "layout", "layout": "stack", "hook": "side", "children": [...] }` | A box the store draws: `data-layout` with your hook on `data-hook`. |
| Part | `{ "type": "part", "part": "summary", "variant": "with-items" }` | One of the store's parts ([anatomy](private-pages-reference.md#anatomy)); `variant` is optional. |
| Target | `{ "type": "target", "target": "cart.page.summary" }` | Where apps draw their blocks. |

| Layout | Draws |
| --- | --- |
| `stack` | One column. |
| `columns` | Side by side where the box it sits in is 48rem wide (never the screen's width), only as many in a row as keep each at least 20rem wide; one column otherwise. |
| `grid` | A grid you shape with its hook's `columns` tokens. |
| `group` | A box with no layout of its own. |
| `fold` | Cart page only, once: on phones its children fold, closed, behind a bar that states the total. It holds only `lines`, `summary`, `discount` and the `cart.page.summary` target. A cart whose lines carry something the buyer must act on (an offer under a line) keeps `lines` outside it. |
| `scroll` | Drawer only, once: the region that scrolls. It holds only `added`, `lines`, `recommendations`, `undo` and `offers`, so the summary and the way to check out stay in view. |

A hook is lowercase words joined by hyphens (`cart-columns`), at most 40 characters. A unit's layouts nest at most 6 deep, hold at most 24 nodes each and 80 in all.

### Variants

| Page | Part | Variants (the first is the default) |
| --- | --- | --- |
| Cart page | `lines` | `heading-inside`: the heading, your intro and the way back to the store inside the lines card. `heading-above`: the same above the card, on what the card stands on (`lines-header`). |
| Cart page | `summary` | `totals`: the money rows. `with-items`: the number of items first, as a row (`data-summary-row="items"`). |
| Cart line | `details` | `lines`: each fact on its own labelled line. `values`: the chosen values only, on one line ("Large / Red"). `chips`: each fact as a chip (`line-chip`). |
| Cart line | `remove` | `icon`: the × button. `words`: the word Remove (সরান in Bangla). Both are 44px to tap. |
| Payment step | `summary` | `open-wide`: folded behind its bar (the total) on phones, open from 64rem. `folded`: behind its bar at every width. |
| Payment step | `payment` | `list`: one row per method, the chosen method's details under it. `tiles`: a grid of tiles, the details under the grid (one method is always a row). |

The drawer's parts have no variants.

### What must stay

Every arrangement holds each **mandatory** part and every target exactly once. You may leave out the **optional** parts.

| Unit | Mandatory | Optional |
| --- | --- | --- |
| Cart page | `notices`, `lines`, `summary`, `details`; targets `cart.page.summary`, `cart.page.below` | `progress`, `discount`, `empty` |
| Cart line | `title`, `details`, `inputs`, `quantity`, `price`, `remove`, `limit`, `issue`, `rule`; target `cart.line.after` | `image` |
| Drawer | `header`, `lines`, `undo`, `summary`, `actions`; target `cart_drawer.footer` | `added`, `recommendations`, `offers` |
| Drawer line | as the cart line | `image` |
| Payment step | `empty` (no checkout to pay for), `heading`, `notices`, `summary` (its target `checkout.summary.after` sits inside it), `gift-card`, `payment`; targets `checkout.payment.after`, `checkout.actions.before` | `progress` |

**Order.** Reading order is your order at every width.

- `notices` come before `details` on the cart, and before `payment` on the payment step (`part_order`).
- Only `progress` and `notices` may come before the first of the cart's lead parts, `lines`, `summary` and `details`, so a buyer's first screen reaches one (`lead_order`).
- What follows `lines` or `summary` shows only once the cart has loaded, because the lines come from the buyer's browser. Put `details` before them to have the form drawn at once.
- A line reads its title first in the markup, then details, price, stepper and actions, whatever you draw before it (CSS `order` keeps your place on screen).

**Fixed by the store:**

- The page keeps one `h1`, the lines' heading.
- `payment` is one part: the methods, the chosen method's details, the provider's own surface, Pay and the terms stay together in the store's order.
- With tokens and no arrangement, the payment step is drawn from the arrangement its `blocks.checkout` chose (`top`: a `narrow` frame and the summary `folded`; `tiles`).
- In the drawer, what comes after the scrolling region is the bottom group: its total, Check out and View cart stay pinned. Where its other parts would leave the lines less than 45% of the sheet, those scroll inside the group.
- A drawer line you do not arrange places its `cart.line.after` block as the cart page's line does: under the whole line where your cart line puts the target after the image's branch in a box that stacks, else in the text column beside the image.

**After a release.** A saved arrangement that lacks a part made mandatory later shows it in its default place, one with a part in a refused order reads with it moved, and an empty layout is dropped. A store update never breaks your page.

Example: the heading above the lines, an Items row in the summary, the summary beside the form, and a line with its price column.

```json
{
  "pages": {
    "cart": {
      "layout": [
        { "type": "part", "part": "notices" },
        { "type": "layout", "layout": "columns", "hook": "cart-columns", "children": [
          { "type": "layout", "layout": "stack", "children": [
            { "type": "part", "part": "lines", "variant": "heading-above" },
            { "type": "part", "part": "summary", "variant": "with-items" },
            { "type": "target", "target": "cart.page.summary" },
            { "type": "target", "target": "cart.page.below" }
          ] },
          { "type": "part", "part": "details" }
        ] }
      ],
      "items": {
        "line": [
          { "type": "layout", "layout": "grid", "hook": "line-grid", "children": [
            { "type": "part", "part": "image" },
            { "type": "layout", "layout": "stack", "children": [
              { "type": "part", "part": "title" }, { "type": "part", "part": "details", "variant": "values" }, { "type": "part", "part": "inputs" }
            ] },
            { "type": "layout", "layout": "stack", "children": [{ "type": "part", "part": "price" }, { "type": "part", "part": "quantity" }, { "type": "part", "part": "remove", "variant": "words" }] }
          ] },
          { "type": "target", "target": "cart.line.after" },
          { "type": "part", "part": "limit" }, { "type": "part", "part": "issue" }, { "type": "part", "part": "rule" }
        ]
      }
    }
  }
}
```

A whole theme's private pages are printed in [the reference](private-pages-reference.md#a-themes-private-pages).

## Tokens

Each page names its **style targets**, the elements of its parts that take a look. You set values; the store writes every CSS rule from them. The [anatomy](private-pages-reference.md#anatomy) lists each target with its selector and the tokens it takes.

**Token mode.** A page with any token is drawn in token mode (`data-private-tokens` on `<html>`), and so is a page you name in a theme with a page paint (`tokens.pagePaint`, [themes](themes.md)): `tokens: { "cart": {} }` draws the cart on your paint. A page in neither case is drawn exactly as the store draws it. The drawer takes no tokens (`unknown_style`).

In token mode every colour a buyer reads comes from one **colour table** the store resolves when you save:

- It has a row for every style target at every place your arrangement puts it, in each palette a buyer can see; for each app node kind and tone at each target, and inside each app box that paints a surface; for the dialogs, filled buttons, fields and labels in every box that holds them, and the store's chrome and controls.
- A row holds a surface (or a gradient's points), the target's own words, its muted, link and error words, its border and focus ring, its hover surface, and for a field its placeholder and error border.
- Each is your token where you set one, else a default that reads on the surface beneath: a dark box gives its untouched children readable words, and Place order takes a fill that shows where the palette's would not.
- The page stands on the theme's page paint unless your `page` tokens give it a surface, so every row on the page is checked along the whole paint.
- The store writes exactly those rows as CSS and checks exactly those rows ([floors](#floors)).

**A colour per scheme.** A colour token takes one colour for both schemes, or `{ "light": <colour>, "dark": <colour> }` with both keys. A colour is a palette role (`card`, `primary`, `muted-foreground`, …) or an opaque lowercase `#rrggbb`. Each palette is checked on its own, and a refusal names the scheme. A scheme your theme never shows is not checked.

| Token | Value | Writes |
| --- | --- | --- |
| `background` | A colour | The row's surface |
| `gradient` | `{ "shape": "linear" \| "radial", "angle"?: 0–360, "from": colour, "to": colour }` (linear defaults to 180; radial is a circle from the top) | The row's surface, checked at every point |
| `text` | A colour | The target's own words (and plain words inside it) |
| `muted`, `link`, `error` | A colour | Its muted, link and error words |
| `border` | A colour | Its border |
| `ring` | A colour | The focus ring of what is inside it; a field's or a button's own |
| `placeholder`, `invalid` | A colour | A field's placeholder and error border |
| `border-width`, `radius` | Whole pixels: 0–4, 0–32 | Those properties. With `border-width: 0` a field or an outlined control must be found by its own fill |
| `border-style` | `solid`, `dashed`, `dotted`, `none` | `border-style`; `none` as `border-width: 0` |
| `shadow` | `none`, `sm`, `md`, `lg` | A fixed `box-shadow` |
| `padding`, `gap` | 0–48 px | Those, at most 4% of the screen's width on a phone. A padding is never under 4px nor under 30% of the radius; it may be 0 on a box nobody sees (the page's own `background`, `border-width: 0`, no radius, shadow or gradient). An app's rows and pieces are at most 24px apart |
| `inset` | 0–32 px | A button's room at its sides; the store keeps its height (44px to tap on a phone) |
| `font` | `body`, `heading` (the theme's typography), `mono` (the system's monospace face) | `font-family` |
| `size` | 12–40 px | `font-size`, at most 7% of the page's width, never under 12px nor under what the target outranks ([floors](#floors)) |
| `leading` | `tight` (1.25), `snug` (1.375), `normal` (1.5), `relaxed` (1.625) | `line-height`, on the words inside too |
| `weight` | `400`, `500`, `600`, `700`, `800` | `font-weight`, on the words inside too |
| `case` | `none`, `uppercase` | `text-transform` |
| `tracking` | `normal`, `wide`, `wider` | `letter-spacing` |
| `align` | `start`, `center`, `end` | `text-align` |
| `clamp` | `none`, `2`, `3` (lines of a title) | A line clamp on the title's link, so its focus ring is never clipped |
| `columns`, `columns-wide` | 1 to 4 tracks: `auto`, `min-content`, `1fr`–`4fr`, or 24–480 px | A layout node's columns, where they fit ([below](#layout-nodes)); `-wide` from 40rem |
| `width`, `height`, `width-wide`, `height-wide` | 40–240 px (at most 30% of its line), 40–320 px | An image's size; `-wide` from 40rem |
| `fit` | `contain`, `cover` | The image's `object-fit` |
| `max-width` | 480–1600 px | The page frame's width |

No value is text CSS reads as code: no `var()`, `calc()`, `url()` or font name.

### Style targets

A target is a **box** (a surface that holds other things), a **field** (its own surface and words; its border and ring read on the box around it), a **control** (a button, a stepper, a toggle: its ring reads on what is around it) or **text** (words on a surface).

| Target | What it is | Kind | Stands on |
| --- | --- | --- | --- |
| `page` | The page itself | box (`background`) | the page paint, when it paints nothing |
| `frame` | The page frame (its width) | box | `page` |
| `action` | Every button or link the store fills with its action colour and gives no target of its own. A filled mark that is no button (an unread dot, a progress bar's done steps) takes its row's `link` colour instead | control (`primary`) | every box of the store's it may stand on; never an app's box, nor a box of words only (`bare`) |
| `input` | Every field on the page and in its dialogs. The phone number with its country code is one box; a file input is an outlined button | field (`background`) | each box that holds fields: the discount part, the details form, a line's inputs, a dialog, the market and language forms, an app's target |
| `field-label` | Every field's label, and a group of fields' legend | text | each box that holds fields |
| `notice` | Each notice | box | where `notices` sits |
| `lines` | The lines card | box (`card`) | where `lines` sits |
| `lines-heading` | The page's `h1` | text | `lines`; with `heading-above`, what the card stands on |
| `lines-intro` | Your `cart.intro` sentence under the heading | text (muted) | as `lines-heading` |
| `cart-empty` | The empty cart's words | text | `lines` |
| `line` | One cart line | box | `lines` |
| `line-image`, `line-title`, `line-details`, `line-price` | A line's image, title (a link), facts and price | text | the line |
| `line-chip` | A fact as a chip (`chips`) | text on a surface of its own | `line-details` |
| `line-quantity`, `line-remove` | A line's stepper and remove | control | the line |
| `fold-toggle` | The phone fold's bar | control (`card`) | where the fold sits |
| `summary` | The summary box | box (`card`) | where `summary` sits |
| `summary-heading` | Your `cart.summaryHeading` at its top | text | `summary` |
| `summary-rows` | Every money row but the total | text (muted, 14px, its amounts 500) | `summary` |
| `summary-total` | The total row: its amount (20px, 600) | text | `summary` |
| `summary-total-label` | The total's label (the total's `size` and `weight` reach it unless you set its own) | text | `summary-total` |
| `summary-add-on` | An add-on row's bar, which opens to the app's lines | control (muted) | `summary-rows` |
| `summary-add-on-detail` | Each of those lines | box | `summary-rows` |
| `details-form` | The details form; it holds the targets `checkout.contact.after` and `checkout.delivery.after` | box (`card`) | where `details` sits |
| `section-heading` | The form's Contact and Delivery headings | text | `details-form` |
| `dock` | The page's last box: Place order, the total, the terms and why Place order may be off. Always on screen: it sits at the bottom edge while its place is not in view, and always paints its own surface. While it sits there, the sentence about the terms waits under the edge (a box to tick shows) | box (`background`) | `page` |
| `submit` | Place order (16px, 600; `action`'s `size` and `weight` reach it unless you set its own) | filled control (`primary`) | `dock` |
| `legal` | The terms sentence or the required tick box (its tick in the row's link colour) | text (muted) | `dock` |
| `dialog` | The store's dialogs: an app's confirmation, sign-in | box (`card`), holds fields | `page` |
| `dialog-title` | A dialog's title | text | `dialog` |
| `dialog-text`, `dialog-agree` | What the buyer agrees to, and the row with its tick box, side by side | box | `dialog` |
| `dialog-back` | Go back: never filled (it takes no `background`) | outlined control | `dialog` |
| `dialog-confirm` | Confirm (14px; `action`'s `size` and `weight` reach it unless you set its own) | filled control (`primary`) | `dialog` |
| `chrome` | The store's checkout header and the controls strip | box (`background`) | `page` |
| `scheme` | The light or dark switch | control | `chrome` |
| `localization` | The market and language forms | box, holds fields | `chrome` |

**The payment step** uses the same names for `page`, `frame`, `action`, `input`, `field-label`, `notice`, `chrome`, `scheme`, `localization`, the summary (`summary`, `summary-heading`, `summary-rows`, `summary-total`, `summary-total-label`, `summary-add-on`, `summary-add-on-detail`) and its phone bar `fold-toggle`. What is left to pay after a gift card or a deposit ranks with the total. Pay is `submit` and the terms beside it `legal`. Its own:

| Target | What it is | Kind | Stands on |
| --- | --- | --- | --- |
| `checkout-empty` | No checkout to pay for: the way back to the store | box (`card`) | where `empty` sits |
| `heading` | The page's `h1` | text | where `heading` sits |
| `gift-card` | The gift card form | box (`card`), holds fields | where `gift-card` sits |
| `payment-method` | One payment method's card | box (`card`) | where `payment` sits |
| `payment-chosen` | The method the buyer chose (drawn over `payment-method`) | box | `payment-method` |
| `payment-details` | The chosen method's details: its notice, the provider's surface, the terms and Pay | box | `payment-chosen`; with `tiles`, where `payment` sits |

The payment provider's own surface (`data-part="gateway"`: its card form, its frame) has no target: it keeps the store's colours, and nothing of yours covers or reorders it. The provider's mark keeps its white badge.

#### Layout nodes

A layout node takes `background`, `gradient`, `border`, `border-width`, `border-style`, `radius`, `shadow`, `padding`, `gap`, `columns` and `columns-wide` through its hook: `"@line-grid": { "columns": [64, "1fr", 88] }`. Its `columns` apply only where its own room fits every track at its floor and the gaps between: 20rem for a track that holds the page's parts; inside a line 4rem, and 5.5rem for a track that may hold the stepper or the price. Elsewhere the store's one column draws. Where the node's box is under 20rem wide (5.5rem inside a line), its padding and border give way first, so on a phone the lines are as wide inside three padded nodes as inside none.

### Apps' blocks

The store draws an app's block from typed nodes ([commerce hooks](commerce-hooks.md#buyer-ui-extensions)). You give it a look by node kind, under `ui.<kind>`, narrowed by tone, app and target: `"ui.stack.warning@acme.protection/cart.line.after": { "background": "#3a2a0a", "text": "#fde68a" }`. A row reads every key that matches it, the most specific last. Every kind and tone has a row at each of the page's targets, whether you name it or not. A key names a target of its own page.

| Kind | Draws |
| --- | --- |
| `ui.banner` | A banner; it holds only its own buttons |
| `ui.stack` | A toned stack: an offer row, a status box |
| `ui.button` | A button or a button-like link. Its tones are `primary`, `secondary` (untoned) and `critical` |
| `ui.badge` | A badge |
| `ui.mark` | A tone's glyph in a circle (the circle is twice its `size`) |
| `ui.text` | Words |
| `ui.heading` | A heading (no tones) |
| `ui.link` | A link, always underlined (no tones). `size` styles one on a line of its own: one inside a sentence keeps the sentence's size |
| `ui.keyvalue` | Label and value rows: the labels are its muted words, the values its text (no tones) |
| `ui.disclosure` | A disclosure the buyer opens (no tones) |
| `ui.row` | A plain stack or columns: only its `gap` |

The other kinds' tones are `neutral`, `info`, `success`, `warning` and `critical`; critical words default to the error colour. The [anatomy](private-pages-reference.md#anatomy) lists each kind's tokens.

- No `ui.button` key, in any tone, is drawn larger or heavier than the store's own action on the page (`prominence`).
- A banner, a toned stack and a disclosure draw their children on their own surface. When you give one a surface, everything it can hold gets a row inside it, checked on that box in each scheme: a link inside an amber offer row is checked on amber, not on the line. A box that paints nothing adds no rows.
- The cart drawer's buttons carry the same `data-tone` for your public stylesheet.

### Floors

The check reads every row of every palette's table:

| What | Must read at | On |
| --- | --- | --- |
| Every word (text, muted, link, error, placeholder) | 4.5:1 | its surface, every point of a gradient, and its hover surface |
| A field's border and error border | 3:1 | the box around the field |
| A main action (Place order, Confirm, Pay): its fill, or a drawn edge | 3:1 | what is around it |
| An outlined control (the stepper, the fold's bar, Go back) and a field: its border, or its own fill where no border is drawn | 3:1 | what is around it |
| Every focus ring | 3:1 | what is around the control or field; a box's rings on the box |
| The total's amount: its size | at least every money row's, add-on line's and its own label's, a line price's and an app's words in the summary | |
| The total's amount: its weight and contrast | at least the strongest of the rows' | the summary |
| The total's label: its size | at least every money row's | |
| Place order: its size and weight | at least the store's other filled buttons' (`action`) | |
| Confirm: its size and weight | at least Go back's | |

- **A drawn edge** is a solid border of at least 2px (`border-width` set, `border-style` unset or `solid`) over a fill that is clearly a colour of its own (CIE76 40 from what is around it): your brand's yellow on a light card with `"border": "#111111", "border-width": 2`. A fill near the dock's colour with an edge looks like Go back and is refused.
- **Unset sizes.** A total left unset beside rows you do size is drawn from the 20px it is checked at (14px on the payment step), not the store's smaller phone size. A narrow summary never shrinks it under the rows.
- **Hover.** Where no hover surface keeps every word readable, or it would be too near the surface to be seen, the box has none and a hovered control in it is underlined instead.
- **Never checked, in any release:** the fill or outline of an ordinary button or an app's button against what is around it (its words must read on its fill), and a control dimmed while it is off.

A refusal names the theme key, the pair and the scheme: `summary-rows: text #eeeeee on #ffffff is 1.16:1 in the light colours, under the 4.5:1 a buyer needs.` A key's bad pair is refused once, however many rows read it.

### Refusals

| Reason | Means |
| --- | --- |
| `not_available` | [Not available yet](#not-available-yet) |
| `missing_part`, `missing_target` | A mandatory part or a target is not in the arrangement. |
| `duplicate_part`, `duplicate_target` | A part or a target appears twice. |
| `unknown_part`, `unknown_target`, `unknown_layout`, `unknown_variant`, `unknown_frame`, `unknown_item` | No such name on that page or unit. |
| `layout_once` | A second `fold` or `scroll`. |
| `layout_holds` | The `fold` or `scroll` holds something it may not. |
| `part_order`, `lead_order` | [What must stay](#what-must-stay): the order. |
| `empty_layout` | A layout holds nothing. |
| `invalid_hook` | A hook that is not lowercase words joined by hyphens, or over 40 characters. |
| `too_deep`, `too_many_nodes` | Over the bounds in [Arrangements](#arrangements). A document nested over 12 deep is refused before it is read (`too_deep`). |
| `unknown_style` | No such style target, node kind, tone or target on the page, no layout node with that hook, or any token on the drawer. |
| `unknown_token` | The target does not take that token. |
| `token_value` | Not a value of the token's type, outside its bounds, or a colour per scheme without both keys. |
| `contrast` | A row reads under its floor in a scheme a buyer sees, or the chosen payment method's edge and dot (its card's `link`) are not clearly apart from an unchosen card's `border`. |
| `prominence` | Something is drawn smaller, lighter or fainter than what it outranks in [Floors](#floors). |
| `no_row` | The page draws a target the colour table has no row for (a store defect; it never draws unchecked). |
| `too_large` | A page's tokens name over 160 style keys or over 4 apps, would make over 6000 rows of its colour table, or its compiled look is over 64 KiB. |
| `unknown_app` | A `ui.*@<app>` token names an app that is not installed. |
| `label_variant` | A label that names an action or an amount set to something other than one of its variants, or a variant where your words go. |
| `label_too_long`, `markup`, `label_figures` | Words over the label's bound, words with HTML, or a figure or amount word where none may stand ([Words and icons](#words-and-icons)). |
| `foreign_asset` | An icon from an app other than your theme's. |

A value that is not of the document's shape is refused by the schema, naming its path. Every reason a theme save can give is one sealed list (`STOREFRONT_THEME_SAVE_REASONS`, `STOREFRONT_THEME_SAVE_REFUSALS`).

## Words and icons

A label that names an action or an amount takes one of the store's **variants**, which the store words in each language it translates (English, Bangla), so "Go back" never confirms and a subtotal never reads as the total. A heading, an intro or an empty state takes **your own words**, per language: plain text; a page shows its language, then English.

| Label | Where | Value |
| --- | --- | --- |
| `cart.continue` | Cart page | `continue-shopping`, `keep-shopping`, `back-to-store` |
| `cart.subtotal` | Cart page | `subtotal`, `items-total` |
| `cart.showSummary`, `cart.hideSummary` | Cart page, phones | `show-summary`, `show-cart`; `hide-summary`, `hide-cart` |
| `dialog.goBack` | The confirmation an app's choice asks for | `go-back`, `cancel` |
| `dialog.confirm` | Same | `confirm`, `continue-checkout`, `agree-and-continue` |
| `drawer.checkout` | Drawer | `checkout`, `proceed-to-checkout` |
| `drawer.viewCart` | Drawer | `view-cart`, `go-to-cart` |
| `drawer.continue` | Drawer | `continue-shopping`, `keep-shopping` |
| `drawer.startShopping` | Drawer, empty | `start-shopping`, `browse-products`, `continue-shopping` |
| `cart.heading` | Cart page, the `h1` | Your words, at most 60, no figure |
| `cart.intro` | Cart page, one sentence under the heading (drawn only when set) | Your words, at most 200, figures allowed |
| `cart.summaryHeading` | Cart page, the summary's `h2` (drawn only when set) | Your words, at most 40, no figure |
| `cart.empty`, `cart.emptyText` | Cart page, empty | Your words, at most 80 (no figure), 200 (figures allowed) |
| `drawer.title`, `drawer.empty` | Drawer | Your words, at most 40, 80, no figure |

"No figure" means no digit or currency sign in any script, and none of the store's amount words or names of money as whole words, in English or Bangla ("Total", "Amount due", "taka", "সর্বমোট", "টাকা"; `PRIVATE_LABEL_AMOUNT_WORDS`). Words that read like an action ("Pay now" as a heading) are not caught: say what the heading is.

Icons: `cart.empty` and `drawer.empty`. An icon names a file your release carries in `public/`; the install refuses a release without it.

## The phone tab bar

The store's phone bar (`blocks.mobileNav` with `bottom-tabs`, [themes.md](themes.md)) is drawn on public pages and on the buyer's receipt and account. `tokens.tabBar` gives it one look on every page. It is checked and refused on its own: the bar then keeps the store's look and your other pages keep theirs. Without tokens the bar is the store's: the page colour at 94% under a blur, 60px, 12px labels in the muted words that wrap to a second line, the current tab in the page's words and 200 heavier.

| Target | Tokens | What it draws |
| --- | --- | --- |
| `bar` | `background`, `border` (its top edge), `height` (56 to 96 px; the page reserves it under its content), `backdrop` (`blur`, the default: the colour at 94% over a blur; or `solid`) | The bar. |
| `label` | `text` (every tab's words and icon), `size` (10 to 16 px), `weight`, `case`, `tracking`, `clamp` (`"2"`, the default: a long label wraps; or `"1"`: one line, a longer label ends in "…") | Each tab's label: 1.25 line height, with 0.15em of room above and below its lines for Bangla's vowel signs. |
| `current` | `text`, `weight`, `background` and `padding` (0 to 16 px) of its icon's chip, `ring` and `ring-width` (0 to 4 px) around that chip | The tab of the page the buyer is on. |
| `icon` | `size` (16 to 32 px), `background` (a chip behind it; none without), `border` and `border-width` (0 to 2 px), `radius`, `padding` (0 to 16 px) | Each tab's icon, in its tab's colour. |
| `badge` | `background`, `text` | The cart's count. |

Every tab shares two rows: the icons' row is as tall as the largest icon box and the labels' as tall as the longest label. So a larger current chip never pushes its label down.

The save checks, in every palette buyers see (`contrast`, or `token_value` for a bar too short):

- a label reads 4.5:1 on the bar, under a blur at its lightest and darkest; an icon 3:1 on its chip or the bar; the count 4.5:1 on its badge, and the badge 3:1 on the bar;
- the current tab is told apart by more than its hue: words 3:1 from the others', a ring of at least 2px that reads 3:1 on the bar, a weight at least 200 heavier, or a drawn chip at least 4px larger than theirs, also drawn;
- the bar is as tall as its largest icon box, 3px, and its label's lines with their room.

On a public page any rule of your own stylesheet outranks these tokens, whatever loads first, `--mobile-tabs-height` on `:root` included. So a theme that styled the bar there drops those rules to take the tokens. On the buyer's own pages your stylesheet never loads.

A bar for a dark store, 80px with two-line capitals and round chips, the current one 4px larger:

```json
{
  "bar": { "background": "background", "border": "border", "height": 80, "backdrop": "blur" },
  "label": { "text": "muted-foreground", "size": 10, "weight": "700", "case": "uppercase", "tracking": "wide", "clamp": "2" },
  "icon": { "size": 20, "padding": 8, "radius": 32, "background": { "light": "#ebebeb", "dark": "#211c31" } },
  "current": { "text": "foreground", "padding": 12, "background": { "light": "#e6e6e6", "dark": "#272436" }, "ring": "#4f5fae", "ring-width": 2 }
}
```

## The receipt and the account

`tokens.receipt` reaches the receipt (`/order-success` and the theme editor's sample receipt); `tokens.account` reaches every page of the account and a guest's warranty claim thread. The colour table and the floors are the cart's.

What is the same thing as on the cart has the cart's name: `page`, `frame`, `action`, `input`, `field-label`, the dialogs, the money rows (`summary`, `summary-heading`, `summary-rows`, `summary-total`, `summary-total-label`, `summary-add-on`, `summary-add-on-detail`) and an order's line (`line`, `line-image`, `line-title`, `line-details`, `line-price`; the receipt's line image takes no `fit`). The store's public header and footer, the tab bar and the controls take the palette, so `chrome`, `scheme` and `localization` are not theirs. No app component, script or stylesheet draws there.

| Page | Target | What it is | Kind |
| --- | --- | --- | --- |
| Receipt | `status`, `status-mark`, `status-title`, `status-message`, `status-steps` | The order's state: its mark, its title (the page's `h1`), its message and next steps | box, text on its own surface, text, text (muted), box |
| Receipt | `status-retry` | The link to the payment page (`/pay`) under the state, drawn whenever the buyer may pay online now. A main action, found by its border at 3:1 on the state's box, or by its fill where you draw no border | control (edge) |
| Receipt | `tracking` | Where the order is (the status view) | box (`background`) |
| Receipt | `order`, `order-facts`, `status-badge` | The order card; its facts (number, date, state, payment); a state's pill among them | box (`background`), text, text on its own surface |
| Receipt | `delivery`, `section-heading`, `delivery-contact` | Where it goes, its heading, the buyer's own name, address and contact | box, text, text |
| Receipt | `lines`, `lines-heading` | What was bought, its heading; each line under it | box, text |
| Both | `conversation`, `message`, `message-own` | An order's conversation, and in the account an inbox or claim thread, with its reply form; the store's messages and the buyer's own. Unset, the store's take a step from the conversation's surface, the buyer's its `link` colour | box (`card`), box, box |
| Both | `rating` | A review's stars: the filled ones its `text`, the empty ones its `muted`, each at 3:1. Unset, the store's amber, moved toward the words until it reads | text (graphic, 3:1) |
| Account | `navigation`, `nav-item`, `nav-current`, `sign-out` | The menu, each page in it, the current page (its marker is its `link` colour), Sign out | box, control (muted), control, control (muted) |
| Account | `nav-badge` | A tab's count (Inbox 2), filled with the menu's `link` colour unless you set its own | text on its own surface |
| Account | `heading-title`, `heading-intro`, `heading-back` | The page's `h1`, its intro, the way back | text, text (muted), control |
| Account | `content` | The page's content, holding the apps' targets. It takes no tokens: what stands in it stands on the page | box (no tokens) |
| Account | `card`, `card-title`, `status-badge` | Every account card (an order, a warranty, a review, a profile section, an edit dialog), its heading, a state's pill in it | box (`card`), text, text on its own surface |
| Account | `submit` | The link to the payment page on an order with money left to pay. A main action, as the payment step's Pay | control (fill) |
| Account | `action-critical` | Every filled button that removes something | control (`destructive`) |
| Account | `delivery-message`, `delivery-reveal` | A line's delivery message and the button that reveals it | box, control |

Two targets draw nothing today: the receipt's `submit` and the account's `payment-choices`. An order is paid on `/pay`, the store's own page. The receipt's recommendations are public product cards on the palette's page, outside token mode.

The apps' blocks take the same `ui.<kind>…` rows, at these pages' targets: `order.confirmation`, `account.order` and `order.line.after` on the receipt; `account.overview`, `account.order`, `account.profile` and `order.line.after` in the account.

### The routes each key reaches

A key reaches exactly these routes, now and later: a route that gains a look of its own gains a new key, so no theme's look moves onto a page it was not written for (`PRIVATE_PAGE_ROUTES`).

```text
cart /cart
cartDrawer (over public pages: no route of its own)
checkout /checkout
receipt /order-success
account /account /account/orders/[id] /account/profile /account/inbox /account/inbox/[id] /account/warranties /account/reviews /account/gift-cards /account/downloads /warranty-claims/[orderId]/[claimId]
tabBar (every page that draws the phone tab bar: no route of its own)
store-look /track-order /checkout/quick /checkout/continue/[continuationId] /agent/continue/[continuationId] /cart/recover/[token] /pay /gift-card-balance /newsletter /newsletter/confirm /newsletter/unsubscribe
no-theme /account/licence-key /account/delivery-message
```

- `store-look`: the palette and the store's own markup. Any may gain a page key of its own later.
- `no-theme`: these show one secret and nothing else, with no palette and no look.

## The add-on row

An app's add-on shows as its own money row (`data-summary-row="add-on"`, one per app and title) on the cart page, the drawer, the payment step, quick checkout, the receipt and the account order. A row whose add-on carries `details` ([line add-ons](commerce-hooks.md#line-add-ons)) opens to them:

- it is the browser's own disclosure (`<details data-part="add-on-details">`), so it opens with no script. Its bar holds the title, a chevron and the amount, and is 44px tall on a phone;
- each line is `data-part="add-on-detail"`, in line order, as plain text: at most 50 a row on the cart, the drawer, the payment step and quick checkout; at most 10 a row and 50 in all on the receipt and the account order, as in the emails and the invoice;
- it starts closed. As the cart changes, a row the buyer opened stays open, and a row that first appears after the buyer adds the add-on opens by itself.

On the cart page and the payment step the bar takes the `summary-add-on` tokens and each line `summary-add-on-detail`; elsewhere the row looks like the money rows around it.

## The store's controls

The light or dark switch (`data-host="scheme"`), when the theme offers it (`tokens.colorSchemeToggle`), and the market and language forms (`data-host="localization"`), when the store sells in several. On the cart page, when you name it, `controls` places them:

| `controls` | Where |
| --- | --- |
| `header` | In the store's checkout header (`data-private="core-header"`). |
| `footer` (unset) | In a strip at the page's end (`data-private="core-footer"`), drawn only when it has a control to show. |
| `none` | Neither. |

A cart page you do not name, or in the store's default look, keeps them in the strip. The payment step draws none. Neither page draws a public header, footer or tab bar. The receipt and the account draw the store's public ones, with these controls in them; where your own header and footer draw, the controls sit in a strip above your footer.

## Your header and footer on the buyer's own pages

Declare `buyerPages: true` on your header and footer skins and they draw on the buyer's pages where nothing is paid: the account (its sign-in view too), the receipt, order tracking, warranty claims, the gift-card balance and the newsletter pages. Never on the cart, checkout, buy now or the payment page (`/pay`). A page shows both of yours or neither: when one cannot draw, the store draws its own. A Super Admin approves it on the consent screen; until then the store's draw.

```ts fragment
skins: [
  { id: "header", target: "header", name: "Header", settings: [...], buyerPages: true },
  { id: "footer", target: "footer", name: "Footer", settings: [...], buyerPages: true },
],
```

### Your markup is rebuilt inert

It is the same skin with the same projection, with `context.page.kind === "buyer"` and `context.page.path` the page's first segment (`/account`, never an order's path). Hide what a buyer does not need there: search, category rows, a mega menu.

| You draw | There |
| --- | --- |
| An island | Not loaded; its markup stays, unwrapped |
| A form, field, select, text area or label, your search form included | Removed. Use `searchOpener()` on a button or link |
| A button | Kept only as `type="button"` with `colorSchemeToggle()`, `openCart()` or `searchOpener()`, or with a `popovertarget` naming one of your popovers |
| `accountLink()`, `whenSignedIn()`, `whenSignedOut()`, `stickyHeader()`, `<CartCount />` | Work. The signed-in version shows from the server's hint on the host (`:host([data-scalius-signed-in])`), without JavaScript too |
| `style` | Only custom properties with plain values (`style={{ "--logo-width": "180px" }}`) |
| A link | Keeps its `href` only to a URL of the store's own projection (`data.routes`, the header's `menu` and `categories`, the footer's `menus`, `store.social`, `policies`), a fragment or one of these store paths: home, products, categories, collections, brands, search, the blog, content pages, `/account`, `/track-order`, `/cart` (so not `/compare` or `/gift-card-balance`). A link setting's value does not leave the store there. A link off the store gets `rel="noopener noreferrer"` |
| An image | Loads from the page's image hosts, never from `/apps/` or `/api/` |
| Your slots | Draw nothing |

**Requests carry no buyer.** A request your CSS or markup makes from a buyer page never reaches your app's backend. On any page an image, stylesheet or font request to `/apps/<your app>/…` carries no signed-in buyer: only a navigation or a script's fetch does.

### Menus are the store's panels

A popover that one of your `type="button"` elements names with `popovertarget` is drawn inside the store's own panel: a side **drawer** when it carries `menuDrawer()` (or `data-panel="drawer"`), else a **menu** under its button. The store draws the box, the backdrop, a title bar with the store's name and "Menu", and the close button.

- Your popover's markup sits inside in its own shadow root with your sheet, without its `popover` attribute: style it as a plain block, because `:popover-open` never matches there.
- Give each popover its own id. Two with one id, or one your button names that the rebuild leaves out, draw the store's own header and footer.
- A button inside with `popovertargetaction="hide"` closes it. So do the close button, Escape and a press beside the panel.
- Without JavaScript the store draws its own "Menu" button above your header for each drawer; a dropdown stays closed. So keep every link a buyer needs in the drawer.
- In-flow dropdowns that hang below the header are clipped: use popovers.

### It draws inside a shadow root

- Your stylesheet applies there and only there, after the store's base (Tailwind's preflight and the page's font and colour). The page's selectors do not reach your markup, and yours do not reach the page. The store's tokens (`--background`, `--primary`, …) inherit in.
- `:root` matches nothing in a shadow root: write `:root, :host { … }` for your variables.
- Style the colour scheme on the host, which carries the page's `data-color-scheme`: `light`, `dark`, `system` until the store's script runs in a store that follows the device, or none in a theme without dark colours. Pair `:host([data-color-scheme="dark"]) .logo-light { display: none }` with the same rule under `@media (prefers-color-scheme: dark)` on `:host([data-color-scheme="system"])`, for a buyer without JavaScript.
- Nothing you draw shows outside your header's or footer's box, a sticky element scrolls with the page, and nothing is ever in the top layer. The header is at most half the screen tall and the footer at most one screen.

### The store writes your stylesheet itself

Buyer pages never load your `styles.css`. `scalius-plugin pack` writes the store's own reading of it beside it, `storefront/buyer-chrome.css`, and an upload is accepted only when that file is exactly what the store writes. So your sheet must be:

| Rule | Detail |
| --- | --- |
| Clean text | UTF-8, no byte-order mark, no `@charset`, no parse error a browser would recover from (a string broken by a line, a malformed `url()`, an unclosed comment, string or brace, a stray backslash) |
| No nesting | No rule or `@media` inside a rule, no `&`, no `:scope` |
| At-rules | Only `@media`, `@supports`, `@layer`, `@container`, `@keyframes` and `@starting-style`. Fonts come from the store's theme fonts |
| `:host` | Only at the start of a selector, alone or with attribute selectors (`:host([data-color-scheme="dark"]) .x`); never `:host(:is(...))`, `:host:has(...)`, `:is(:host)` or `:host-context()` |
| URLs | In `url()` and `image-set()`, only your own public files (`./public/x.svg`) or a fragment (`url(#glow)`); no `var()` inside `image-set()`, and no `attr()` anywhere |

A pack or an upload that breaks a rule is refused; a release without the file draws the store's own chrome on buyer pages. When a store update changes this check, the store checks your release's file again after it deploys. Until then, and if the new check refuses it, buyer pages draw the store's own header and footer, and your app's log says why: pack again with the current SDK and ship a release.

What stays yours to check: that your header and footer read well without their search and dropdowns, at 320px, and that a buyer can reach the account's own menu without scrolling past a tall header.

## The rendered gate

In the Scalius repository, `pnpm test:private-pages` draws the store's cart and payment step in headless Chromium under named and seeded themes, at 320, 390 and 1280 px, light and dark. It fails when a buyer loses a mandatory part, a readable word, a control, the first screen or Place order. `--seeds 30 --from 100` runs longer, `--seed 7` or `--case "B4"` draws one, and `--mutations` proves each check with a known-bad change. It uses a fixture store's data, not yours, so look at your own theme in a preview too.
