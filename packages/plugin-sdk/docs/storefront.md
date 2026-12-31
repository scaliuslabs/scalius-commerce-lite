# Storefront

An app can redesign a store without a fork: new sections, components in slots and app pages, skins of the header, footer, product card, product page, listings and core sections, a single-page order form, and templates that apply a whole look. The merchant activates the app, picks its template in the theme editor and edits every part like the built-in ones.

This page is the reference. Building a theme? Start with [Build a theme](themes.md), the path through this page and the rules that make a theme work on any store. The manifest and lifecycle are in [Apps](apps.md), Buyer UI in [Commerce hooks](commerce-hooks.md#buyer-ui-extensions), the cart, checkout and account in [Private pages](private-pages.md). The reference theme is [`noor`](https://github.com/scaliuslabs/scalius-commerce-lite/tree/mono-repo/plugins/noor).

You import `@scalius/plugin-sdk/storefront` (components, their props and the data they draw), `@scalius/plugin-sdk/island`, `@scalius/plugin-sdk/pixel` and `@scalius/plugin-sdk/storefront/testing`.

## The model

Your storefront module is compiled once, when you pack the app, and the same code runs in every store.

- **Server components.** JSX (or `html` templates) that build HTML strings. A component is a pure function of its input: the resolved settings, the data the page already read, and the render context. No network, storage, bindings or clock: a countdown takes its end time from data and counts down in an island.
- **Islands.** The only app JavaScript a buyer's browser runs. An island mounts on server-rendered markup at its moment. The page works before and without it.
- **One stylesheet.** Linked only on pages that show your components. Style through the store's tokens ([the list](themes.md#7-every-language-and-logical-css)), so the merchant's colours and type still apply.
- **Public files.** Fonts and images, immutable, served from the store's own origin under `/_x/<app id>/<release>/`.

The store runs your module in one of two loaders, with the same input and output:

- **Bundled** (every host): compiled into the storefront Worker and shipped by the store's next deploy.
- **Isolate** (live installs): an uploaded or registry app runs in a Dynamic Worker with no network and a 50 ms CPU limit per batch.

Set `"jsxImportSource": "@scalius/plugin-sdk/storefront"` in your `tsconfig.json` (the scaffold does).

## Extension points

| Point | Declare (`storefront.*`) | Implement (`defineStorefront`) | Limit |
| --- | --- | --- | --- |
| Section | `sections: [{ type, name, settings, reads? }]` | `sections[type]` | 32 |
| Component (slots and app pages) | `components: [{ type, name, targets, settings, reads? }]` | `components[type]` | 16 |
| Skin of a unit or a core section | `skins: [{ id, target, name, settings }]` | `skins[id]` | 30 |
| Template | `templates: [{ id, name, themeVersion, theme }]` | | 5 |
| Page preset | `pagePresets: [{ id, name, themeVersion, sections }]` | | 8 |
| Island | `islands: [{ name }]` | `src/islands/<name>.ts` with `defineIsland` | 10 |
| Stylesheet | `stylesheet: true` | `src/storefront.css` | 1 |
| Browser hosts for islands | `connect: ["api.example.com"]` | | 10 |
| Scripts | `scripts: [{ src, placement, pages }]` | | 5 |
| Head tags | `head: true` | | |
| Proxy pages | `proxy: true` | public routes answering `{ page }` | |

Sections and components have no render route: they run at the edge with data the page batch already supplied. No route returns HTML. A proxy page (`/apps/<id>/*`) answers `{ page: { title, component, props } }` and the store draws your `page` component from `props`.

**Scripts** load over https, non-blocking, on `all`, `home`, `product` or `listing` pages only. Their hosts join the storefront CSP. **Head tags** add up to 10 meta tags and 3 JSON-LD blocks (16 KiB each) to public pages; the page keeps its own `robots`, `description`, `og:` and `twitter:` tags.

A **template** holds theme values (`tokens`, `blocks`, `apps`, `privatePages` and homepage `sections`, at most 64 KiB) that the theme library applies, keeping the merchant's content: [Templates](themes.md#templates). A **page preset** is a ready-made landing page (1 to 24 sections, 64 KiB) the editor offers beside a blank page; it fills `product` settings with a product the merchant picks. Both must state the theme document version they were written against (`themeVersion`), and the store upgrades them from there. One that still does not fit is left out and named, with the reason, on the app's page.

## Slots

A slot is a named place where apps add their piece.

**Component slots** are on public pages:

| Slot | Where | What the component gets |
| --- | --- | --- |
| `header.actions` | The header, beside search, account and cart | settings, context |
| `footer.columns` | Footer columns, after the store's menus | settings, context |
| `product.buy_box.before` | The buy box, before price and options | the product page (`data`), `instanceId` |
| `product.buy_box.after` | The buy box, after the buttons | the product page, `instanceId` |
| `product.below` | After the product page's modules | the product page, `instanceId` |
| `product_card.badges` | Every product card, over the photo | the card (`data`) |
| `product_card.meta` | Every product card, under the price | the card (`data`) |
| `float.button`, `float.bar`, `float.dialog` | Over the page, in a box the store draws ([Floating components](#floating-components)) | settings, context |
| `page` | An app page the proxy answers | `props` |

- The merchant places components in the product slots, in the theme's product page (at most 10 on one product page), with their own values. A component has at most one product slot among its targets.
- Every other slot draws every active app's component that targets it, with default values. Card slots render on every card, one another app's skin draws included.
- A skin of a unit places that unit's slots: `<Slot name="header.actions" />`, `<Slot name="footer.columns" />`, `<Slot name="product_card.badges" />`, `<Slot name="product_card.meta" />`.
- `footer.columns` also carries the store's country and language forms, and `header.actions` the merchant's light or dark switch when the theme offers one. A skin that places no such slot gets them right after it. When your header, footer or an app in their slots draws its own `colorSchemeToggle()` button, the store's yields to it.
- An empty slot renders nothing and costs no read.

### Floating components

A chat button, a bar along the edge or a dialog stands over the page in a box the store draws, sizes and stacks above its own bars, so you never work out a distance or a `z-index`. Name one of `float.button`, `float.bar` and `float.dialog` among the component's `targets` and draw what goes inside. Draw nothing on a page (`context.page.kind`) that should not have it, and there is no box.

| Slot | The box at rest | Opened |
| --- | --- | --- |
| `float.button` | As wide as what you draw, at most 14rem by 3.5rem. On a phone the buttons share one row equally; on a computer they stand on each other in the corner. At most three show, by app id. | A panel of at most 24rem by 36rem (a phone: the row's width), the only thing there |
| `float.bar` | Open as the page arrives, one line of at most 4rem. On a phone it has the row to itself. One shows. | |
| `float.dialog` | Closed and unseen | In the middle, over the dimmed page, with the store's close button. One in a visit over all apps. It takes no press for its first half second, and closes when the store opens the cart, the search or the sign-in. |

Nothing you position leaves the box: a `position: fixed; inset: 0` inside it fills the box. While the cookie question is up, or the page's own buy button passes underneath, the boxes stand aside.

On a phone your button's share can be as narrow as 100px, and a container query cannot measure it (the box takes its width from its content). Let the words give way and keep the icon; a screen reader still reads the whole name:

```css
.acme-chat { display: flex; align-items: center; gap: 0.5rem; min-block-size: 3rem; padding-inline: 0.875rem; }
.acme-chat-icon { flex: none; }
.acme-chat-words { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
```

The box works without JavaScript: draw a link to a chat service, and it is one. An island in it gets `context.float`:

- `open()` turns the button's box into a panel, shows the dialog, or brings back a bar you closed. When it answers false nothing changed: let the link do its work.
  - A panel opens only by the buyer's own press inside your box, within five seconds of it and before they press elsewhere, so you may load something first. Never on arrival or from a timer.
  - A dialog may open by itself, but only once the buyer has pressed something on the page or had it for ten seconds, and not while a press is under way.
  - It is also false when something else is open, when this visit has had its dialog, or when the buyer closed the bar.
- `close()` closes it. The buyer can always do the same, with the store's button or Escape, and what they closed stays closed: a panel until their next press in your box, a bar for the visit.
- `onChange(listener)` calls you now and whenever it opens or closes, whoever did it: show the button or the panel there.

```ts fragment
// src/islands/contact.ts
import { defineIsland } from "@scalius/plugin-sdk/island";

export default defineIsland((element, _props, context) => {
  const link = element.querySelector<HTMLAnchorElement>(".acme-chat")!;
  const panel = element.querySelector<HTMLElement>(".acme-chat-panel")!;
  link.addEventListener("click", (event) => { if (context.float?.open()) event.preventDefault(); });
  return context.float?.onChange((open) => { link.hidden = open; panel.hidden = !open; });
});
```

The store moves the focus into the panel and back to the button, and names the panel after the button's words and the dialog after its heading. The [`chat` example](../examples/chat/src/storefront.tsx) has the whole of it. In a test, mount the island with `mountIsland(contact, html, { float: { slot: "float.button" } })` (`page.float.isOpen()`, `page.float.close()` as the buyer does it; `busy: true` for an `open()` that is refused).

A script from another service loads once the visitor's cookie choice allows what it is for:

```ts fragment
storefront: {
  scripts: [{ src: "https://cdn.example.com/chat.js", consent: "necessary" }],
}
```

`consent` is `analytics`, `marketing` (also when you leave it out) or `necessary`. A script that waits is not on the page: no request, nothing runs, and "Reject all" keeps it so. `necessary` loads with the page. It is for what the visitor sees and uses, such as a chat, and never for a script that follows them or remembers them for somebody else; the merchant reads on the approval screen that it does not ask.

The cart, checkout, the receipt and the account have no floating components. A script you load from another service (`storefront.scripts`) draws where it likes, and the store cannot keep it clear of anything. `pnpm plugin validate` warns about `position: fixed` in the stylesheet of an app without a skin.

### UI slots

On the buyer's own pages (cart, checkout, receipt, account, order tracking, the payment page, warranty claims, the gift-card balance) no app HTML or JavaScript runs. A storefront extension (`storefront.extensions`) answers a `ui` tree there, and core draws it. A Super Admin approves each of them by itself: an update that moves a block to another slot shows it in neither until then.

| Page | UI slots |
| --- | --- |
| Cart page (checkout's first step) | `checkout.contact.after`, `checkout.delivery.after`, `cart.page.summary` (a phone may open with it folded away: put what a buyer must see in `checkout.delivery.after`), `cart.page.below` |
| Payment step | `checkout.payment.after`, `checkout.actions.before`, `checkout.summary.after` |
| Cart drawer (every page) | `cart_drawer.footer` |
| Under each cart line (cart page and drawer) | `cart.line.after`: one run for the whole cart (`input.lines`), a block per line (`perLine`) |
| Under each row of a placed order (receipt and account order) | `order.line.after`: one run for the whole order (`input.orderLines`), a block per row (`perOrderLine`) |
| Thank-you and order status | `order.confirmation`, `account.order` |
| Account | `account.overview`, `account.profile` |

An order or account slot can ask the buyer something. Declare `fields` on the extension (the same shape as `checkout.attributes`; no file field yet), draw each with `ui.field(key)`, and the block's `ui.route` button sends them all by key. The store keeps none of it. A button for a route with `needs: "order"` names the order the page shows by itself ([A page or form for one order](apps.md#routes)). Words in other languages go in `translations.<tag>.storefront.fields`.

```ts fragment
storefront: { proxy: true, extensions: [{ target: "account.order", fields: [{ key: "reason", label: "Why?", type: "text", required: true }] }] },
// extensions["account.order"]:
ui: ui.view([ui.field("reason"), ui.button("Ask for a return", ui.route("return"))]),
```

## Components

A component renders at each of its `targets`. Its props depend on the target, so narrow them with `switch (props.target)`:

```tsx fragment
import { defineStorefront, type ComponentProps } from "@scalius/plugin-sdk/storefront";

function Points(props: ComponentProps<{ label: string }>) {
  switch (props.target) {
    case "product.buy_box.after":
      return <p class="acme-points">{props.settings.label}: {props.data.product.title}</p>;
    case "product_card.meta":
      return <span class="acme-points">{props.settings.label}</span>;
    case "page":
      return <section class="acme-points-page">{String(props.props.balance ?? 0)}</section>;
    default:
      return null;
  }
}

export default defineStorefront({ components: { points: Points } });
```

Or let the SDK type the props: `componentFor(targets, render)` types `render`'s props by those targets and throws for any other, so `pnpm plugin validate` catches a manifest that names a target your code does not handle:

```tsx fragment
import { componentFor, defineStorefront } from "@scalius/plugin-sdk/storefront";

const Points = componentFor(["product.buy_box.after", "product_card.meta"], (props) =>
  props.target === "product_card.meta"
    ? <span class="acme-points">{props.data.product.title}</span>
    : <p class="acme-points">Earn points on {props.data.product.title}</p>);

export default defineStorefront({ components: { points: Points } });
```

The per-target prop types are `ProductSlotComponentProps`, `ProductCardSlotComponentProps`, `LayoutSlotComponentProps` (the header and footer slots) and `PageComponentProps`; `ComponentPropsFor<Target>` maps a target to its props. Type a component's settings from your manifest with `StorefrontSettingsOf<typeof manifest, "component", "points">` (a type of `@scalius/plugin-sdk`, not of `/storefront`).

A component's settings name no images or products. One whose only target is a product slot may declare object `reads` bound to the product shown ([Bindings and Objects](#bindings-and-objects)). Any other component reads nothing of its own.

## Skins

A skin is app markup for a core-owned unit. It gets the unit's public projection, the same data the core renderer draws from. Core draws the unit itself whenever the skin is missing, its app is inactive, or it draws nothing, fails, is late or misses a required embed.

| Target | `data` | Core embeds it may place | Fallback |
| --- | --- | --- | --- |
| `header`, `footer` | `StorefrontHeaderData`, `StorefrontFooterData` | its slots | empty: core |
| `product_card` | `StorefrontProductCardData` (`{ product, position, aboveFold }`) | its two slots | empty: core |
| `product_main` | `StorefrontProductPage` | `buy_form` (required, exactly one), `gallery`, `reviews`, `recommendations`, `product_module` (each module once), `buy_form_part` (each part once) | no buy form: core |
| `listing_main` | `StorefrontListingPage` | `filters`, `toolbar`, `pagination` (only an omitted `pagination` is appended; place the others yourself) | empty: core |
| `section:<type>` | `StorefrontSectionSkinData<StorefrontSectionSkinSettings[type]>` | none | empty: the core section |

A header or footer skin may declare `buyerPages: true` to draw on the buyer's own pages where nothing is paid, rebuilt inert inside a shadow root ([private pages](private-pages.md#your-header-and-footer-on-the-buyers-own-pages)). JSON-LD stays core's on product and listing pages: the host strips yours from `product_main`, `listing_main` and product-slot components.

### The product page

`product_main` draws the breadcrumbs, gallery and buy box, and owns the description (`descriptionHtml`).

- `<BuyForm />` is the store's real buy form: price, options, buyer inputs, quantity, buttons, delivery facts, the offers placed under the product's own and the buy-box app components, kept current as the buyer chooses. To offer the SKUs your own way, see [Your own SKU controls](#your-own-sku-controls).
- `<Gallery />` is the theme's gallery (thumbnails and zoom on computers, a swipeable photo on phones, the chosen SKU's photo), its first photo preloaded. Prefer it to drawing `product.media` yourself.
- Reviews and related products a skin places replace the template's modules of the same.
- A buy column that should stay in view beside the gallery marks itself `data-sticky-column` and writes its top as `calc(<offset> + var(--sticky-column-shift, 0px))`.

`<ProductModule name="spec_table" />` draws one of the theme's product modules where the skin puts it, with the store's own renderer, words and scripts, and leaves it out from below. The skin decides where; the merchant's list decides whether. A module renders once, and only when `blocks.product.below` (which your template sets first) names it and the product has something for it. So list every module your skin places: `validate` names the ones your template leaves out. The names are `STOREFRONT_PRODUCT_MODULE_EMBEDS`:

| Name | Draws | Renders when |
| --- | --- | --- |
| `description` | The description, its key features first, and the merchant's own headings each as a row. Draw `descriptionHtml` yourself or place this module, never both; without it the store draws the other headings below. | The product has any of them, even where the theme's template lists no description module |
| `spec_table` | The specification table | The product has specifications |
| `content_blocks`, `compare_similar`, `policies` | The content blocks, compare with similar items, the store's policies | The product or store has them |
| `recently_viewed` | This browser's recently viewed products | The template lists it; it holds no space until the browser fills it, so place it below the fold |

The warranty is the buy form's, never a module: place it apart with `<BuyFormPart name="warranty" />`. A placed module keeps its heading and leaves its frame to you: `[data-product-module]` is the root of each part, reviews and related products included (`.acme-more [data-product-module] { padding-block: 2rem; }`). A part with nothing to show is not in the page.

What `data.product` carries beside the usual fields:

| Field | What it is |
| --- | --- |
| `tabs` | The merchant's other details tabs, each `{ title, html }`, sanitized. Draw them in your own tab set, or place the `description` module, never both |
| `sku`, `variants[].sku` | A product without options has `sku` |
| `variants` | Every SKU, up to the catalog's 150 |
| Option values | `swatch` (`#rrggbb`) and `swatchImage` as the merchant set them in Products; null without one, never a colour guessed from the value's name |
| `installments` | `{ provider, months, monthly }`, the cheapest EMI plan, or null |
| `specifications` | The specification table's rows in order, `{ key, group, label, value, unit, keySpec }`, plain text |
| `media[].kind` | `image`, or `video` with `video.url` and `video.durationMs`: the item itself is the poster, so play the file only on the buyer's press |
| `warranties`, `variants[].warrantyId` | Each warranty policy once, `{ id, name, provider, duration, replacementDays, terms, summary }`; `summary` is the buy form's one line in the page's language. `null` for a SKU without one |
| `fields`, `variants[].fields` | Storefront-visible custom fields by `<namespace>.<key>`. A SKU's own value goes over its product's |
| `placedOffers`, `variants[].kit` | [Placed offers and kits](#placed-offers-and-kits) |

A specification's `key` is the attribute's handle (`author`), the same on every page in every language and kept when the attribute is renamed; `label` is the word to show. Ask for the attribute you know by its `key`, and never require it. `value` is canonical text (ASCII digits, a "." decimal) that already carries its unit ("15.6 inch"), so never append `unit` again. The store's own table writes a number in the page's digits ("১৫.৬ inch" on a Bangla page).

### Listings

`listing_main` draws the listing between the collection template's sections. Page links are numbered links on every listing, so crawlers reach every product. A category listing carries `children` (published child categories with photos).

**Filter placement is the merchant's.** `data.filters.placement` (`sidebar` or `bar`) says where `<Filters />` draws the form: lay the page out around it, a column beside the results or a full-width row above them. A skin cannot pick another placement. `data.filters` is absent when the listing shows no filters, and `<Filters />` then draws nothing, so leave no column for it.

- Style the wrapper with `[data-catalog-embed="filters"][data-placement="sidebar"]` and `[data-catalog-embed="filters"][data-placement="bar"]`. A skin that puts `<Filters />` in a fixed-width column needs a `[data-placement="bar"]` rule that lets it run across the results.
- The wrapper carries the style's numbers as `--catalog-filter-column` (a sidebar's width), `--catalog-filter-row` (a row's height) and `--catalog-filter-label` (the label size). The bar carries none.
- Below 64rem either is one "Filter" button that opens the store's own sheet, so the products start on the first screen. Without JavaScript the filters stand open above the products.

### Cards

- `keySpecs` are `{ key, label, value, unit }`, the same rows as a specification's. `cardFacts` are the card's other facts, each `{ kind, text }` in the store's own words (`STOREFRONT_CARD_FACT_KINDS`: `pack_size`, `condition` for a used or refurbished product, `delivery`).
- `swatches` is `{ values: [{ label, swatch }], more }`: at most five of the colour option's values with the colour the merchant set, and how many more there are; null without any. Name them for assistive technology (`role="img"` and a label).
- `image.width` and `image.height` are the photo's own proportions (null when unknown), so a card can fill its frame with a photo close to the frame's shape and show a panorama whole.
- A card is the same in a listing, a section, a collection and beside a product. Related and suggested products carry `keySpecs`, `cardFacts` and `fields` only while the published theme's card shows a facts line (or names a field) or a skin draws the card, since every such read costs the shop.

### Core sections

Each skinnable section type has its own sealed projection (`StorefrontSectionSkinSettings`, `StorefrontHeroSkinSettings`, …). Core's stored settings never reach a skin, and a projection only gains optional fields: when core changes a section, the host adapts it so your input stays the same. `recently_viewed`, `endless_grid` and `objects` have no skin.

- Images arrive as `StorefrontImage | null`, product sources as `products` (`{ title, url, cards }`), categories and collections as tiles, a promotion as `{ endsAt } | null`. A hero slide's named product is `slides[].product` (its card; `null` while the product is not public, absent when the slide names none).
- `aboveFold` is true for the homepage's lead section: load its first row of photos eagerly.
- A section the merchant has not filled still reaches its skin. A hero without a slide has the store's newest three products as `data.cards`: open the page without a photo. Category tiles nobody picked are the store's own top categories; a category without a photo has one of its products'.
- **The words around a heading** are the same on every section type that has them (`StorefrontSectionWords`): `eyebrow` (a few small words above it), `text` (a sentence under it) and `cta` (`{ label, href }`), each absent while the merchant left it empty. Draw them in one component of yours and use it in every section design. An `eyebrow` with no heading is the section's heading: draw it as the `h2`. On a section of products `cta` absent means the list's own link (`products.url`), and `cta: null` means no link.
- The build renders each design with every word filled and writes the ones it finds into the packed manifest (`skins[].draws`; a word drawn under only one choice of your settings counts), so the theme editor offers a merchant only the words your design draws.

### The header, routes and context

- **Menu.** Items in three levels, at most `STOREFRONT_COMPONENT_LIMITS.menuItems`, with their category's photo. The store's header menu and category cut fit whole; a larger tree is cut top levels first, and a parent's page lists the rest.
- **`routes`** (`StorefrontRoutes`), the same in a header and a footer: `home`, `search`, `cart`, `account`, `orders` (the signed-in buyer's), `trackOrder` (the guest lookup), `inbox` (the buyer's messages with the store: a support link) and `warrantyClaims`; the footer also `newsletter`. Every one is a page of every store: link them, never write a path. A link to a search elsewhere is `/search?q=` and the encoded words.
- **`searchScopes`** (the top published categories) with `searchScopeParam`: a form sending `category=<value>` to `routes.search` searches that category, without JavaScript too.
- **`market`**: country, currency, language, the country form's `selection`, and `languages`, the language form's choices while the page's market is read in two or more (a form posting `locale_code`, `country_code` and `return_to` to its `action`, without JavaScript too).
- **`phoneNavigation`**: `menu` (`accordion` or `drill`) and `tabBar` (the store draws its bottom bar under your header).
- **`page.lead`**, on the homepage, is the first section when desktop and phone order agree. A header that overlays an empty or failed lead must restore solid styling when it sees `data-scalius-lead-empty`.
- Signed-in state is not data, since one header serves every buyer: mark the two versions with `whenSignedIn()` and `whenSignedOut()` and the store shows the right one before first paint.
- **Every part's context** carries `context.store.logo` (`StorefrontImage | null`) and `context.store.darkLogo`, its version for dark pages.
- **Your app's settings.** `context.app.settings` holds the settings your manifest marks `public` ([Apps](apps.md#settings-your-storefront-parts-read)), defaults filled and translatable text in the page's language. `context.store.storeCurrency` is the currency their amounts are in (`currency` is the page's market's); `currencyDecimalPlaces(code)` turns an amount typed in major units into minor units. They cost no read, and the page redraws when the merchant edits a setting. `fixtureAppContext(manifest, values)` builds it in tests.

### Header behaviour

- Put `stickyHeader()` on the box with `position: sticky` or `fixed`. The host publishes its stuck height as `--header-height`. Use `--scalius-z-header` for its layer and `--scalius-z-content-bar` for subordinate sticky content.
- `menuDrawer()` marks the header's menu drawer (a `popover` or `<dialog>`); the store's phone tab bar opens it.
- **Search is the store's.** Put `searchForm(data)` on a `<form>` holding a field named `data.searchParam` (and, for a department search, a select named `data.searchScopeParam` with `data.searchScopes`): a real `GET` form to `routes.search` whose first typed letters open the store's live search (a chosen department submits the form instead). Or put `searchOpener()` on a link to `routes.search`. Draw no suggestion list of your own in the header.
- `accountLink()` opts your account control into the host's sign-in. Use native buttons or links with real destinations.
- `colorSchemeToggle()` makes a native `<button type="button">` the buyer's light or dark switch. It shows only when the theme offers the switch and JavaScript runs. The host flips `<html data-color-scheme>`, remembers the choice on the buyer's device and keeps the button `aria-pressed` while dark colours show, so give it one stable name ("Dark colours"), not one that flips.
- **Menus.** A `button[data-disclosure="popup"][aria-controls]` inside `[data-disclosure-item]` shows and hides its `hidden` panel (click, Enter, Escape, a press outside, hover intent). A `ul[data-nav-overflow]` row whose items carry `data-nav-index` gets arrow keys, and what does not fit moves into its `[data-nav-more-list]`, where a moved item's panel shows in place. `<html data-nav-disclosure>` appears once this runs.

## Settings

Sections, components and skins use the app settings types (`text`, `textarea`, `number`, `boolean`, `select`, `url`, `color`) and six more, up to 40 settings each:

| Type | Stored | The component gets |
| --- | --- | --- |
| `image` (`frame`) | a media id | `StorefrontImage` (`url`, `width`, `height`, `alt`, `srcset`; with `frame` also `fit` and `focalPoint`) or `null` |
| `icon` (`default`: an icon's name) | the name of one of the store's icons, or a media id | `StorefrontIcon` (`name`, `nodes`, `image`) for the SDK's `Icon`, or `null` where the merchant wants none |
| `products` (`limit` up to 36) | a source: `newest`, `on-sale`, `popular`, `collection:<id>` or `category:<id>` | up to `limit` `StorefrontProductCard`s, priced in the buyer's market |
| `product` | a product id | one card or `null` |
| `link` | a page of this store (`/collections/new`, `/apps/<id>/…`; never `/api`, a `/_` or `/~` path or a backslash) or an `https://` URL | the string; a value or default an older release took that this rule refuses reads as none (a list item keeps its other fields) |
| `list` (`fields` up to 12, `max` up to 24, `itemLabel`) | items of the fields above (no products, no lists) | items with their images resolved |

- Values resolve against the schema as it is now: a removed setting drops, a new one takes its default, a deleted image or product resolves to `null`.
- **Say how large a picture is drawn**: `frame: { computer: { width: 640, height: 800 }, phone: { width: 390, height: 488 } }`, in px on a window 1440 and 390 wide. The editor then shows the merchant his picture in that frame, the size that suits it, and what is cut off, and lets him fill the frame or show the picture whole and move it to what matters. Draw it with the SDK's `Image` in a box of that shape: it takes `object-fit` and `object-position` from the image. Without `frame` the merchant only chooses the picture. An `image` with a `frame` has a key of at most 44 characters.
- **An `icon`** is drawn in your own text colour, and in the line weight the merchant chose for the whole shop (`--theme-icon-line`). A picture of his own is offered where images resolve: a section's settings and a unit skin's top level.
- A `popular` list continues on the search page in its own order: link its "View all" to `/search?sortBy=popular` (best selling first, then newest).
- Skins and components cannot use `products` or `product`. A unit skin (header, footer, card, product page, listing) may declare up to 8 top-level `image` settings, which resolve with the layout read at no extra cost. Section skins, components and images inside a skin's `list` ship their images in your public files.
- The page reads every image, product list and picked product its sections name in one batch, within the homepage limits (40 images, 8 product lists).

## Bindings and Objects

A section, component placement or skin may store `bindings` beside its literal settings: each setting path maps to `{ source }`, for example `heading: { source: "resource.title" }` or `subtitle: { source: "object.custom.testimonials.featured.quote" }`. A source is the resource's title, description, image or URL, a `resource.cf.<namespace>.<key>` custom field, a published object field or an object list. The literal value is the fallback when a source is missing or incompatible, and unused sources add no reads.

A section, or a component whose one target is a product slot, may declare `reads: [{ object, where?, limit }]` (at most 4; `limit` up to 24; up to four indexed filters). The published records arrive as `objects["<app id>.<type>"].records` in the props; a read never returns private records or another app's private types. A filter's value is one of:

- a literal, or one of the section's settings (`{ setting: "<key>" }`);
- a key of the page: `{ key: "product" }`, `{ key: "product.brandId" }` or `{ key: "product.categoryId" }` (the product's own category; a parent is not matched) where the page shows a product; a section may also use `collection`, `category`, `brand` or `page` on such a page.

The buyer's keys (`customer`, `order`) do not exist here, since every buyer sees the same public page ([Keys](commerce-hooks.md#keys)).

Records per product (reviews, questions, size charts) are a type whose index leads with the product field, read with the product shown:

```ts fragment
objects: {
  questions: {
    name: "Questions", storefront: true, indexes: ["product"],
    fields: [{ key: "product", name: "Product", type: "product_reference", required: true }, { key: "question", name: "Question", type: "single_line_text" }],
  },
},
storefront: {
  components: [{
    type: "questions", name: "Questions", targets: ["product.below"],
    reads: [{ object: "questions", where: { product: { key: "product" } }, limit: 10 }],
  }],
},
```

- A filter must lead one of the type's indexes (`pnpm plugin validate` names the missing index).
- Records appear once published (`status: "published"`). They come by `position`, which `objects.upsert` can set and the dashboard's form does not, then by a random id: sort them in your component.
- A key that names nothing (the homepage under a product key, a product without a brand) gives no records, never every record.
- Two reads of one type give one list, in the order you declare them: the brand's size charts, then the category's.
- Freshness is per product: publishing one product's answer refreshes that product's page only. A read without a text filter (an id) depends on every record of its type.
- A variant cannot be bound: the product page renders every variant at once and the buyer picks one in the browser. Filter by the product and choose by a `variant` field in your component.

## A storefront module

```tsx fragment
// src/storefront.tsx
import {
  BuyForm, defineStorefront, editable, Image, Island, Price, quickAdd, raw, Reviews, Slot,
  type ProductCardProps, type ProductMainProps, type SectionProps, type StorefrontProductCard,
} from "@scalius/plugin-sdk/storefront";

function Featured({ settings, context }: SectionProps<{ heading: string; products: StorefrontProductCard[] }>) {
  return (
    <section class="acme-featured">
      <h2 {...editable(context, "heading")}>{settings.heading}</h2>
      <Island name="carousel" props={{ step: 1 }}>
        <ul>{settings.products.map((product, index) => (
          <li>
            <Image image={product.image} sizes="(min-width: 64rem) 25vw, 50vw" loading={index < 2 ? "eager" : "lazy"} />
            <a href={product.url}>{product.title}</a>
            <Price price={product.price} compareAt={product.compareAt} context={context} />
            <a {...quickAdd(product)}>Add to cart</a>
          </li>
        ))}</ul>
      </Island>
    </section>
  );
}

function Card({ data }: ProductCardProps) {
  return (
    <article class="acme-card">
      <Slot name="product_card.badges" />
      <Image image={data.product.image} loading={data.aboveFold ? "eager" : "lazy"} />
      <a href={data.product.url}>{data.product.title}</a>
      <Slot name="product_card.meta" />
    </article>
  );
}

function ProductMain({ data }: ProductMainProps) {
  const { product } = data;
  return (
    <article class="acme-pdp">
      <h1>{product.title}</h1>
      <BuyForm title={false} />
      <div class="acme-pdp-story">{raw(product.descriptionHtml)}</div>
      <Reviews />
    </article>
  );
}

export default defineStorefront({
  sections: { featured: Featured },
  skins: { acme_card: Card, acme_pdp: ProductMain },
});
```

The keys of `sections`, `components` and `skins` match the manifest's section types, component types and skin ids.

### Primitives

- `Icon`: the icon of an `icon` setting, of a section's point, card or column (`icon`), a delivery fact or `cartIcon`: `<Icon icon={item.icon} size={20} />`. Decorative unless you give it a `label`. Nothing for `null`.
- `Image`: a responsive `<img>` with `srcset` and intrinsic size (no layout shift). Lazy unless `loading="eager"`, which also sets `fetchpriority="high"`; pass `fetchpriority="auto"` for the rest of an eager first row.
- `Price`: the market's formatted price with an accessible compare-at (`from` for "From …", the word in `[data-price-from]`). Every product you are handed has a price. A card's `price`, `compareAt` and `percentOff` are one SKU's: with `priceVaries`, the cheapest buyable SKU's price beside its own old price and saving, or no old price when that SKU has none. It holds hidden words for screen readers, placed absolutely: a row of cards that scrolls sideways needs `position: relative`, or they widen the page.
- `Island`: interactive markup (`hydrate`: `visible` (default), `idle`, `load`, `interaction`). `Deferred`: markup laid out only at its moment. `Slot`: a unit's component slot, in place.
- `quickAdd(product)`, `openCart()`, `CartCount`: the store's cart behaviour with no app JavaScript. `quickAdd` goes on a card's link: it adds a simple product in place when JavaScript runs and opens the product page when it does not.
- `chooseVariant`, `buyVariant`, `buyOffer`: your own SKU controls on the product page ([below](#your-own-sku-controls)).
- `whenSignedIn()`, `whenSignedOut()`, `searchForm(data)`, `searchOpener()`, `accountLink()`, `colorSchemeToggle()`, `menuDrawer()`, `stickyHeader()`: [header behaviour](#header-behaviour).
- `editable(context, key)`: marks the element that shows a text setting, so the editor edits it in place. The published page has no marks.
- `asset(context, "fonts/display.woff2")`: the URL of a file in your package's `public/` folder. The helper adds `public/` itself.
- `t(context, { en, bn, … })`: words in the page's language, else English. Key them by a store's two-letter language codes (`pt`, not `pt-BR`): a page's language names no region.
- `formatNumber(context, 27.5, { maximumFractionDigits: 1 })`, `plural(context, count, { en: { one: "# review", other: "# reviews" } })`, `formatMoney(context, money)`, `formatDate`, `storeTime`: numbers, plurals, money and dates as the store writes them. `context.store` carries the page's `language`, `locale`, `currency` and `timeZone`.
- `BuyForm`, `Gallery`, `Reviews`, `Recommendations`, `ProductModule`, `Filters`, `Toolbar`, `Pagination`, `OrderForm`: [core embeds](#core-embeds).

JSX escapes every string. `raw(...)` passes HTML through; the output check still runs. Event handler attributes and functions as attributes are refused at render time. Money on the storefront is `StorefrontMoney`: `{ amountMinor, currency, formatted }`.

### Deferred markup

`<Deferred minHeight="28rem">…</Deferred>` ships the markup in the page and its cache, but the browser neither lays it out nor loads its images until its moment: `visible` (within 600px of the viewport, the default), `idle`, or `interaction` (the first hover, focus or tap in its container). The store then moves it into the page and mounts the islands inside.

- Use it for heavy parts below the fold (a review wall, a long rail, a map) and set `minHeight` (a CSS length) to about their height so nothing shifts.
- Without JavaScript it never appears, and crawlers read it poorly. Never put content crawlers or every buyer must see in it.
- Core embeds and JSON-LD inside it render nothing. Deferreds may nest.

### Islands

```ts fragment
// src/islands/carousel.ts
import { defineIsland } from "@scalius/plugin-sdk/island";

export default defineIsland<{ step: number }>((element, props, context) => {
  const list = element.querySelector("ul")!;
  const next = () => list.scrollBy({ left: list.clientWidth * props.step, behavior: "smooth" });
  element.querySelector("[data-next]")?.addEventListener("click", next);
  return () => element.querySelector("[data-next]")?.removeEventListener("click", next);
});
```

An island's module loads from the store's origin only when its moment comes, once per page however often it appears. Return a cleanup for your listeners, timers and observers: the host cancels pending hydration on removal and mounts again when the element reconnects.

- **Props** are at most 16 KiB of JSON (`STOREFRONT_COMPONENT_LIMITS.islandPropsBytes`). Larger props are left out and the island mounts with `props` undefined; `storefrontShown`, `checkSkinHtml` and `pnpm plugin validate` name it. Load more with `fetchApp`, never by hiding data in extra markup.
- **Words come with the markup.** An island changes state, not language. Put a word that appears only after a click into a `data-` attribute or a hidden element, written with `t` in the component: `t` itself, imported into an island, brings the currency and number code to every phone.
- **Keep links out of props.** The store checks every link in your markup and keeps it on the page's market path (`/en-in/…`); a URL in props reaches the island unchecked and unrewritten. Put links in the markup the island enhances, or pass handles.
- **Remembering a choice** on the buyer's device (inches or centimetres): `localStorage` under your app's id, inside a `try`. Keep only what the buyer chose; an id that follows them is `context.visitorId()`, which waits for their consent.

What `context` carries:

| Member | What it does |
| --- | --- |
| `assets`, `language`, `currency`, `formatMoney`, `signedIn()` | Your file base, the store's language and currency, and whether the buyer is signed in |
| `fetchApp(path)` | Reaches your public routes through the storefront proxy (same origin, no CSP host needed) |
| `openCart`, `quickAdd(url)`, `addLine(…)`, `onCart(listener)` | The cart (below) |
| `product` | On a product page, `state()` and `onChange(listener)` (below) |
| `searchSuggestions(query, { limit?, signal? })` | The store's own product suggestions (below) |
| `events.on(name, listener, { replay? })` | Hears the page's [buyer events](#buyer-events) and returns the unsubscribe. `replay: true` first hands you the page's earlier events. Contact fields read `null`, and you hear only your own app's `app_event`s |
| `events.publish(name, payload?)` | Emits your app's own `app_event`: a snake_case name and at most 4 KiB of JSON, heard by your islands and your pixel only; `false` when refused or after removal |
| `visitorId()` | A random id kept in this browser, only while the buyer allows analytics, for [experiments](#experiments); `null` otherwise |
| `float` | In a floating component ([above](#floating-components)) |

**The cart.** `addLine({ variantId, quantity?, purchaseOption?, inputs? })` adds a SKU without buyer inputs of its own, one-time or under one of your own purchase options, with your own line inputs (`checkout.lineInputs`) by key in `inputs`. It answers `false` for a key you don't declare or don't show on that product, or a value your input refuses. Leave a `file` input out of `inputs`: only the store's own upload control makes its value. `onCart` hears `{ count, subtotal }`: the units in the cart, and its lines at the unit prices the store last priced them at (add-ons included) times their quantities, before discounts, delivery and tax, never the amount to pay.

**The product.** The state is `{ variantId, quantity, inputs, purchaseOptions, available, busy, error }`:

- `inputs` holds the product's answers and every app's line inputs (`<app id>.<key>`); `purchaseOptions` the options the buyer chose, one per app (test for yours with `includes`); `available` means the chosen SKU can be bought now; `busy` that an add or Buy now is running.
- `error` is why the form refused the last one (`STOREFRONT_PRODUCT_ERRORS`: `option_required`, `input_invalid`, `unavailable`, `quantity_limit`, `failed`), or null. `option_required` and `input_invalid` go when the buyer gives the option or fixes the field, the others as soon as the buyer changes anything.
- A listener runs after the store has applied the change. Between a click and that moment, `state()` still returns what the page shows.
- An island reads the choice and cannot change it. `chooseVariant` and `buyVariant` work in a `product_main` skin only; from a section or a component, link to the SKU (`${product.url}?variant=${variant.id}`). Never press the form's own elements.

**Suggestions** are for an island elsewhere on a page (a quick finder in a section), never the header's search. The answer is `StorefrontSearchSuggestion[]` (`productId`, `title`, `url`, `image`, `price`, `compareAt`, `priceVaries`, `available`), at most `limit` (1 to `STOREFRONT_SEARCH_SUGGESTIONS_MAX`, 7; default 5), from the same cached request the store's search palette makes. A query too short to search (one Latin letter) answers `[]`; one Bangla, Han or Hangul grapheme that is a word searches. It rejects when the search fails. Debounce keystrokes (about 150ms).

## Buyer events

One sealed catalog of what the buyer does (`BUYER_EVENT_NAMES` in `@scalius/plugin-sdk/pixel`), emitted once where it happens, on every page the store draws:

| Event | When | `data` |
| --- | --- | --- |
| `page_viewed` | every page, once | `{}` |
| `product_viewed` | a product page | `{ merchandise, category }` |
| `collection_viewed` | a category, brand or collection page | `{ collection: { kind, id, title }, products }` |
| `search_submitted` | a search results page, once per query in a session | `{ query, results }` |
| `product_added_to_cart` | any add: the buy form, a card, an island, buy now | `{ line }` (`quantity`: the units added) |
| `product_removed_from_cart` | the buyer lowers or removes a line | `{ line }` (`quantity`: the units removed) |
| `cart_viewed` | the cart page | `{ lines, total }` |
| `checkout_started` | the checkout begins (lines and a phone, or buy now) | `{ checkout }` |
| `checkout_contact_submitted` | the checkout form is submitted | `{ checkout, contact: { email, phone } }` |
| `checkout_address_submitted` | the same, when something ships to an address | `{ checkout, address }` |
| `checkout_shipping_submitted` | the same, when a delivery or pickup option is chosen | `{ checkout, shipping: { kind, methodId, title, cost } }` |
| `checkout_payment_submitted` | payment is submitted, once per attempt and method | `{ checkout, payment: { method } }` |
| `checkout_completed` | the receipt, once per order | `{ checkout, order: { id } }` |
| `app_event` | your island publishes | `{ app, name, payload }` |

Each event is `{ id, name, timestamp, data }`; `merchandise` is `{ productId, variantId, title, price }`, a line `{ merchandise, quantity }`, `checkout` `{ id, lines, itemCount, total }`. Names and fields are only added within an API version.

- **Money** is `{ amountMinor, currency }` and may be `null`: a product shown without a price, a cart or checkout before its first quote (`total`), a delivery not yet priced (`shipping.cost`).
- **Contact fields** (`email`, `phone`, and the address's `name`, `line1`, `line2`) reach a pixel only with the matching protected scope (`read_customer_emails`, `read_customer_phones`, `read_customer_names`, `read_customer_addresses`), and an island never; otherwise they read `null`. The region (locality, admin area, postal code, country) is not protected.
- No event carries a line's buyer inputs, a note, a gift message or a tender.

## Pixels

A pixel is your code that hears buyer events on every page, the cart, checkout and the receipt included, to send them to your service. Declare it and write `src/pixel.ts`:

```ts fragment
// src/index.ts (manifest)
storefront: {
  pixel: { consent: "marketing", events: ["product_added_to_cart", "checkout_completed"], settings: ["account_id"] },
  connect: ["collect.example.com"],
},

// src/pixel.ts
import { definePixel } from "@scalius/plugin-sdk/pixel";

export default definePixel((pixel) => {
  pixel.on("checkout_completed", (event) => {
    navigator.sendBeacon("https://collect.example.com/e", JSON.stringify({
      account: pixel.settings.account_id,
      order: event.data.order.id,
      total: event.data.checkout.total,
      visitor: event.context.visitorId,
    }));
  });
});
```

- `consent` is the cookie choice the pixel needs: `analytics` or `marketing`. Before the buyer allows it the pixel does not exist on the page: no frame, no request, nothing queued. Once allowed, it starts and hears the page's events from the start (`page_viewed` first); withdrawn, it is removed. A store with a pixel app shows the consent banner.
- `events` lists what it hears (all, `app_event` included, when absent); `pixel.on("*", listener)` hears every one of those. `settings` names app settings it gets as `pixel.settings`: never a secret (refused), since they reach every buyer's browser.
- Each event carries `context`: `page` (`url` as origin, path and campaign parameters only, `path`, `title`, `referrer`), `language`, `currency` and `visitorId` (`null` without analytics consent). `pixel.consent` is `{ analytics, marketing, saleOfData }` as the page held it when the pixel started.
- It runs in a hidden sandboxed frame of its own (an opaque origin), without the page, the store's cookies or storage, or the buyer's session. It reaches only your `storefront.connect` hosts, with `fetch`, `navigator.sendBeacon` (which outlives a page that is navigating away) or an image. Bundle what you need: the frame loads no other script.
- `pnpm plugin pack` builds one classic script, at most 64 KiB, sealed with the release. A pixel declared without `src/pixel.ts`, or `src/pixel.ts` without the declaration or without `export default definePixel(…)`, fails pack. A Super Admin approves it with the app's storefront grant.
- Test it with `createPixelTestHarness(app, pixel, { settings?, consent?, visitorId? })` from `@scalius/plugin-sdk/testing`: it applies the consent, declared settings and events and your scopes, and records each `sendBeacon`, `fetch` and image request in `requests` (`blocked: true` for a host outside `storefront.connect`). `fixtures.buyerEvent(name, data?)` builds any buyer event; `data` merges into the defaults, so `fixtures.buyerEvent("checkout_started", { checkout: { total: null } })` is a checkout before its quote. The [`pixel` example](../examples/pixel/src/pixel.ts) is a complete one.

  ```ts
  const harness = createPixelTestHarness(app, pixel, { settings: { account_id: "acc_1" } });
  harness.emit(fixtures.buyerEvent("checkout_completed"));
  expect(harness.requests).toMatchObject([{ via: "beacon", url: "https://collect.example.com/e", blocked: false }]);
  ```

## Experiments

A/B tests run in the browser, so every buyer gets the same cached page: the page carries the control, and an island swaps in the visitor's variant.

```ts fragment
import { defineIsland, experimentVariant } from "@scalius/plugin-sdk/island";

export default defineIsland((element, _props, context) => {
  const variant = experimentVariant(context.visitorId?.() ?? null, "delivery_note", ["control", "urgency"]);
  if (variant === "urgency") element.querySelector(".note")!.textContent = "Order in the next hour for delivery tomorrow";
  context.events?.publish("experiment_viewed", { experiment: "delivery_note", variant });
});
```

- `experimentVariant(visitorId, experiment, variants)` is deterministic: the same three give the same answer in the island and in your pixel (exported by `@scalius/plugin-sdk/pixel` too), so the pixel attributes each `checkout_completed` to the variant the buyer saw. `variants` lists names (equal weights) or maps names to positive weights, `{ control: 9, test: 1 }`.
- Without analytics consent there is no visitor id, every buyer sees the first variant (the control) and nothing is recorded. Keep the control in your markup so nothing shifts while the island loads.
- The server never sees the visitor id: no per-visitor page variants, no cache split.

## Core embeds

`<scalius-embed kind="…">` hands a spot in your markup back to the store, which renders its own interactive piece there with its own data, rules, words and scripts. The SDK components write the tags. Each render allows its own kinds and counts; any other embed renders nothing.

- Place embeds and slots outside your own `<a>`, `<button>` and `<form>`: one inside them renders nothing. A card skin that wraps the whole card in a link loses `product_card.badges` and `product_card.meta`; put the link on the title or image instead. `checkSkinHtml`, `pnpm plugin validate` and `pack` report it.
- An embed adds no box of its own: in a grid or a flex row wrap each in an element of yours, or its inner parts become the items.
- `StorefrontEmbedKind`, `StorefrontProductModuleEmbed` and the product error codes are unions read from lists that grow. Never switch over one exhaustively (a `Record<StorefrontEmbedKind, …>` or a `never` check stops compiling when the list grows).

| Kind (SDK) | Where | Renders |
| --- | --- | --- |
| `buy_form` (`<BuyForm title={false} options={false} actions={false} quantity={false} addLabel="…" buyLabel="…" />`) | `product_main` (required, one) | The real buy form |
| `buy_form_part` (`<BuyFormPart name="…" layout="…" />`) | `product_main` (each part once) | One of the buy form's parts, drawn where you place it |
| `gallery` (`<Gallery />`) | `product_main` (one) | The theme's gallery, in step with the chosen variant |
| `reviews`, `recommendations` | `product_main` | The product's reviews and related products. Related products take your column (no band or page gutters of their own) and lay the store's cards out at the merchant's grid density; style them by `[data-recs-part]`: `root`, `title`, `list`, and `data-recs-reason` on the root |
| `product_module` (`<ProductModule name="…" />`) | `product_main` (each name once) | One of the template's product modules, left out from below |
| `filters`, `toolbar`, `pagination` | `listing_main` | The filter form, the order of the list, page links. The toolbar is one control that shows at every width: it is the buyer's only way to sort |
| `order_form` (`<OrderForm product={…} />`) | sections (up to two each) | The single-page order form |
| `slot` (`<Slot name="…" />`) | header, footer and card skins | A component slot |

### Your own SKU controls

A product page skin can offer the SKUs its own way (denomination cards, a comparison table, a row per capacity). The store's buy form still does the buying.

```tsx fragment
{data.product.variants.map((variant) => (
  <li>
    <div class="acme-plan">
      <a {...chooseVariant(variant)}>
        {variant.title} <Price price={variant.price} context={context} />
        {!variant.available && <span> · {settings.soldOutLabel}</span>}
      </a>
      <button {...buyVariant(variant, "add")}>Add to cart</button>
      <button {...buyVariant(variant, "buy")}>Buy now</button>
    </div>
  </li>
))}
<BuyForm title={false} options={false} />
```

A card that chooses and buys is a `<div>` holding the choice link and the buy buttons side by side. Never put a buy button inside the choice link: keyboard, screen reader and switch users cannot reliably reach either control. Write the sold-out word inside each choice control's own text, from one of your text settings: `data-availability` styles it, but assistive technology does not read attributes.

- `chooseVariant(variant)` goes on an `<a>` and chooses that whole SKU (every option axis at once) through the form, so price, stock, buttons, gallery and `context.product` follow. The link opens the product with that SKU (`?variant=`), so a press before the script has bound it still lands there. Without JavaScript the form's own picker chooses.
- `buyVariant(variant, "add" | "buy")` goes on a `<button>`. It chooses the SKU, then runs the form's own Add to cart or Buy now with the form's checks, buyer inputs, purchase options, quantity and one-at-a-time guard. A problem shows inside the form, which takes focus. Without JavaScript the button submits the form with its own SKU.
- The host binds these attributes after it checks your markup, in `product_main` skins only; you never write `form=` or a handler. It owns these attributes on your controls:
  - `data-availability` (`available`, `sold-out`) on both.
  - On a choice: `data-state` (`selected`, `unselected`), plus `aria-current` on a link or `aria-pressed` on a button. The SKU the page opens on is drawn chosen before the first paint.
  - On a buy button: `type`, `disabled`, `hidden` and `aria-busy`. It is off while its SKU is sold out or the product cannot be bought here (a `"buy"` button is then gone), busy while it adds, and hidden while the buyer edits a cart line.
- Enter in a buyer input or the quantity always adds the buyer's own choice, never one of your buy buttons' SKUs.

What `<BuyForm />` itself takes:

| Prop | Effect |
| --- | --- |
| `title={false}` | Leaves out the product's name |
| `options={false}` | Leaves out the option buttons, only when your controls cover every SKU that can be bought; otherwise the store draws them. The no-JavaScript picker always stays |
| `actions={false}` | Hides Add to cart and Buy now, only when your `buyVariant` buttons (choice links do not count), outside `<Deferred>`, buy every SKU that can be bought. The hidden row comes back as the edited cart line's one "Update cart", and your buy buttons hide then |
| `quantity={false}` | Leaves the stepper out, a placed one too: each add is one unit |
| `optionsLayout` | `swatches` (the default: the merchant's image or colour, a text button for a value without one), `buttons` (words only) or `select` (a dropdown per option, sold-out said in its text). They need no `chooseVariant` controls |
| `addLabel`, `buyLabel` | Your words on the buttons and the store's buy bar, 60 characters at most. Pass them from a text setting so the merchant words them |

Buyer inputs, purchase options and messages always stay.

### Placed offers and kits

A merchant can place other products' SKUs under a product's own offers (a kit, a cross-sold SKU). `data.product.placedOffers` lists them in order, at most 20, each a `StorefrontPlacedOffer`: `productId`, `variantId`, `title`, `url`, `sku`, `options`, `image`, `price`, `compareAt`, `available`, `availability`, `needsChoices`, `kit` and `fields`. One that cannot be bought now (a draft, out of stock) is left out. `compareAt` is its regular price while it is on sale, else a kit's items at their prices, else null. `available` is false for one cash can't pay for (a key, a download, a kit holding one) on a store that takes only cash and holds no live gift card: draw its button off.

A kit (`StorefrontKit`, also `variants[].kit` of the page's own SKUs) has `components` (each `title`, `url` or null when its page is not public, `image`, `options`, `quantity`, `delivery` and one unit's `price`), `componentCount`, `unavailableItems`, `price`, `compareAt`, `saving`, `savingPercent` and `availability`.

`variants[].quantityPrices` is what one unit costs from more units of that SKU on, each `{ minQuantity, price }` where the price changes, as the cart charges it ("From 10: ৳380 each"); `[]` when the quantity changes nothing. It holds what everybody in the market pays: a signed-in buyer's own prices are never in a shared page. `product.delivery` lists the market's delivery options, each `id`, `name`, `price` (worded, or null until checkout knows it) and `arrives`: `{ from, by, text }` for an order placed today, or null when the merchant promises no day. Say `text`, which always names the late day too.

- `components` never names an item whose product is a draft, archived or deleted: `unavailableItems` counts them ("1 item is unavailable").
- On a placed offer it lists the first `STOREFRONT_PLACED_KIT_ITEMS_MAX` (6) items: when `componentCount` is more, link `offer.url` for the full list.
- `delivery` is a kind (`STOREFRONT_KIT_DELIVERY_KINDS`: `physical`, `service`, `digital_key`, `digital_file`): write the words yourself.

```tsx fragment
{data.product.placedOffers?.map((offer) => (
  <div class="acme-offer">
    <a href={offer.url}>{offer.title}</a>
    <Price price={offer.price} compareAt={offer.compareAt} context={context} />
    {offer.kit && (
      <details>
        <summary>{t(context, { en: "What's included", bn: "যা যা থাকছে" })}</summary>
        <ul>{offer.kit.components.map((item) => <li>{item.title} × {item.quantity}</li>)}</ul>
      </details>
    )}
    <button {...buyOffer(offer, "add")}>{t(context, { en: "Add to cart", bn: "কার্টে যোগ করুন" })}</button>
    <button {...buyOffer(offer, "buy")}>{t(context, { en: "Buy now", bn: "এখনই কিনুন" })}</button>
  </div>
))}
```

- `needsChoices`: the offer's product asks the buyer for inputs (an engraving) first. Draw a link to `offer.url` ("Choose options") instead of buy buttons; a `buyOffer` button on it opens that page with its SKU chosen.
- `buyOffer(offer, "add" | "buy")` goes on a `<button>`. It adds one unit of the offer's own SKU; it never takes the page's options, buyer inputs or quantity. Without JavaScript it posts the offer to its product's buy route. The host owns `type`, `form`, `formaction`, `name`, `value`, `disabled` and `aria-busy`; a button naming an offer the page does not carry stays unbound.
- The store's buy form draws the placed offers itself (an offer row with the contents in a `<details>`), unless your bound `buyOffer` buttons, outside `<Deferred>`, buy every one. Style its rows through `[data-placed-offers]`, each `[data-placed-offer]` (with `data-availability`) and its `[data-offer-part]` (`title`, `options`, `price` with `[data-price-current]` and `[data-price-regular]`, `saving`, `actions`, `choose`), and a kit's contents through `[data-kit-contents]` and its `[data-kit-part]` (`summary`, `items`, `item` with `data-kit-delivery`, `title`, `options`, `quantity`, `delivery`, `unavailable`, `more`, `saving`).
- A card whose product's SKU is a kit shows the kit's price and band; it does not say "bundle" or the saving (that would cost a read on every card).

### Placing the buy form's parts

`<BuyFormPart name="…" />` draws one of the buy form's parts where your layout needs it instead of inside the form, each once, beside `<BuyForm />` (`STOREFRONT_BUY_FORM_PARTS`):

| Part | Draws |
| --- | --- |
| `price` | The price, struck regular price and discount badge |
| `options` | The option controls; `layout` (`buttons`, `select`, `swatches`) overrides the form's `optionsLayout` |
| `quantity` | The quantity stepper |
| `actions` | Add to cart and Buy now (hidden under an honoured `actions={false}`, shown as "Update cart") |
| `warranty` | The chosen SKU's warranty row, its terms in place |
| `inputs` | The form itself with its buyer inputs (a protection choice, an engraving), their checks and messages |
| `purchase_options` | The apps' ways to buy (a subscription); nothing when there are none |
| `stock` | The chosen SKU's stock line |
| `status` | Where the form says why it refused an add, announced |
| `variant_title` | The chosen SKU's name as the cart line reads it ("Linen shirt, Sand / L"; the product's name until one is chosen). Only drawn where you place it |

The part stays the form's: the store draws it with its own markup, words and `data-buy-part`, ties its fields and buttons to the one form, and keeps it current as the buyer chooses, with and without JavaScript. A part placed twice, or without `<BuyForm />`, renders nothing; `options` renders nothing while `options={false}` is honoured. When you place `actions` but not `status`, a refused add shows its message right above the placed buttons.

```tsx fragment
<header class="acme-pdp-head">
  <h1>{product.title}</h1>
  <BuyFormPart name="price" />
</header>
<BuyForm title={false} />
<aside class="acme-pdp-trust"><BuyFormPart name="warranty" /></aside>
```

### Styling the buy form

Style the form through these hooks and states only. Their names are permanent; the nesting between them and the classes inside are not.

| Part (`data-buy-part`) | Inside it | States |
| --- | --- | --- |
| `price` | `[data-price-current]`, `[data-price-regular]` (the struck price), `[data-price-badge]` (the discount) | |
| `options` | each option `[data-buy-field="option"]` with its `label`, its `control` (the values' row, or the select), each `value`, and an `error` | a value: `aria-pressed="true"` when chosen, `data-option-availability` (`available`, `sold_out`, `incompatible`), `data-option-swatch` while it is drawn as its swatch (its `name` is there for assistive technology; show it to write the colour beside the swatch) |
| `inputs` | each buyer input `[data-buy-field="input"]` (`data-buyer-input` holds its key, `data-buyer-input-type` its type) with its `label`, `control`, `help`, `error`, `counter` and `surcharge` | a control: `aria-invalid="true"`. The form with no buyer input: `data-empty` |
| `purchase-options` | | |
| `quantity` | `[data-buy-field="quantity"]` with its `label`, `control`, `decrease`, `increase` and `help` | |
| `actions` | `[data-action="add-to-cart"]`, `[data-action="buy-now"]` | `data-state`: `ready`, `busy`, `unavailable` |
| `status` | the form's message when it refuses an add | `data-state`: `idle`, `error` |
| `warranty` | | |
| `stock` | | `data-stock-tone` |
| `variant-title` | | |

A field's pieces are `[data-buy-field-part="…"]` with the names above. What the form promises under its buttons (delivery, payment and return: `[data-product-facts="delivery"]`, or how a digital item arrives: `"digital"`) is a list of facts, each with its `[data-fact-part]`: `icon`, `title`, `detail`. The SDK's `<Price>` writes `[data-price]` (with `data-discounted` while the compare-at is higher), `[data-price-current]` and `[data-price-regular]`, so one rule styles a card's price and the form's.

### Styling the store's phone bar

Under any header that leaves the phone navigation to the store, the store draws its bottom bar. Its look is a set of tokens ([The phone tab bar](private-pages.md#the-phone-tab-bar)). Your stylesheet may use these hooks only: the bar `[data-part="tab-bar"]`, each tab `[data-part="tab"]`, a tab's label `[data-part="tab-label"]` and icon `[data-part="tab-icon"]`, the cart tab's count `[data-part="tab-badge"]` (empty when the cart is), the current tab `[data-part="tab"][aria-current]`, and the bar's height `--mobile-tabs-height` (read it to keep your own fixed content above the bar).

Two bars never share the foot of a phone. When a page of yours has its own bar there, as one that takes the order does, mark that bar `data-foot-bar`: the store's bar makes way on that page, and the header shows the cart and the account its tabs led to.

### Hooks that hold

The store keeps a sealed list of hooks (`STOREFRONT_HOST_HOOKS`) that only grows. It holds those named above for the buy form, placed offers and kits, product modules, related products, the filters wrapper, the sticky buy column and the phone bar, and the attributes the SDK's helpers write and the store's scripts act on:

- `data-scalius-when` (`signed-in`, `signed-out`), `data-sticky-header`, `data-menu-drawer`, `data-search-open`, `data-account-link`, `data-color-scheme-toggle`, `data-cart-open`, `data-scalius-cart-count`, `data-card-quick-add`, `data-choose-variant`, `data-buy-variant`, `data-buy-offer` with `data-buy-intent` (`add`, `buy`), `data-header-search`;
- an island's `data-island`, `data-hydrate` (`load`, `idle`, `visible`, `interaction`) and `data-props`;
- `data-color-scheme` on the root (`light`, `dark`, `system`): how to select dark pages is in [Build a theme](themes.md#7-every-language-and-logical-css).

### The single-page order

`<OrderForm product={settings.product} maxQuantity={5} />` places the store's own order form in your markup: option picker, quantity, name, phone, address. The buyer orders without leaving the page.

- Only a product the section's own settings gave it orders.
- With scripts it shows the delivery charge and total of the chosen place, and one press orders at that total; `submitLabel` words that button. Without scripts, or when the store has something more to ask (terms to accept, an app's question, pickup), the press opens the store's review page first.
- It places a cash-on-delivery order through the store's own checkout: stock, prices, the delivery quote and checkout functions are the store's.
- It renders only for products a form can order (active, in stock, no customization, not a gift card). When the store cannot take the order there, buyers get a link to the product page and the editor's preview says why.
- Restyle it through `.scalius-order-form` and its parts; `--of-radius`, `--of-line` and `--of-focus` change the basics. Its words take the colour of the ground you place it on; its fields keep the page's.

## Value lists you read

Every list of values a skin or a component reads may gain members in any release ([the rule](commerce-hooks.md#value-lists-you-read-are-open)): draw a value you do not know by its list's fallback, never fail on it. The lists you write or declare (slots, skin units, embeds, buy form parts, hydration) are closed: the platform refuses a value outside them, and they only widen.

| List | What it is | A value you do not know |
| --- | --- | --- |
| `STOREFRONT_CARD_FACT_KINDS` | A card's typed facts | skip a fact of a kind you do not know |
| `STOREFRONT_WARRANTY_PROVIDERS` | Who honours a warranty | treat one you do not know as the store's |
| `STOREFRONT_WARRANTY_DURATION_UNITS` | A warranty duration's unit | show `summary` for one you do not know |
| `STOREFRONT_PICTURE_FITS` | How a merchant laid a picture in its place (`fit`, `phoneFit`, `photos`) | treat an unknown value as `fill` |
| `STOREFRONT_PRODUCT_MEDIA_KINDS` | A gallery item's kind | treat one you do not know as a photo |
| `STOREFRONT_KIT_DELIVERY_KINDS` | How a kit's item reaches the buyer | say nothing for a kind you do not know |
| `STOREFRONT_PRODUCT_ERRORS` | Why the buy form refused an add | treat a code you do not know as `failed` |
| `StorefrontAvailability` | A buyer's availability band | treat an unknown value as `untracked`: show no stock word |
| `StorefrontHeaderData.phoneNavigation.menu` | The phone menu | treat an unknown value as `accordion` |
| `StorefrontHeaderData.page.lead.kind` | The homepage's lead unit | treat a lead of a kind you do not know as none (`null`) |
| `StorefrontBuyerInput.type` | A buyer input's control | leave an input of a type you do not know to the buy form's `inputs` part |
| `StorefrontListingPage.kind` | What a listing lists | treat an unknown value as `collection` |
| `StorefrontListingPage.filters.placement` | Where a listing's filters sit | treat an unknown value as `sidebar` |
| `StorefrontHeroSkinSettings.layout` | The hero's layout | treat an unknown value as `strip` |
| `StorefrontHeroSkinSettings.words` | Where the hero's words stand | treat an unknown value as `start` |
| `StorefrontHeroSkinSettings.ground` | The colour beside a `half` hero's photo | treat an unknown value as `soft` |
| `StorefrontUspStripSkinSettings.style` | The strip's style | treat an unknown value as `icons` |
| `StorefrontCategoryTilesSkinSettings.style` | The tiles' style | treat an unknown value as `round` |
| `StorefrontCollectionsSkinSettings.carousel` | The collections' carousel | treat an unknown value as `large` |
| `StorefrontLookbookSkinSettings.photo` | The lookbook's photo | treat an unknown value as `tall` |
| `StorefrontBannerSkinSettings.layout` | The banner's layout | treat an unknown value as `full` |
| `StorefrontBrandWallSkinSettings.style` | The brand wall's style | treat an unknown value as `rail` |
| `StorefrontEditorialSkinSettings.layout` | The editorial section's layout | draw an unknown layout as `rich-text` from its `heading` and `body`, or nothing without them |
| `StorefrontEditorialSkinSettings.imageSide` | Where its image sits | treat an unknown value as `start` |
| `StorefrontNewsletterSkinSettings.email` | Whether it asks for an email | treat an unknown value as `optional` |
| `StorefrontObjectFieldView.parts.kind` | A shown object field's part | skip a part of a kind you do not know |
| `StorefrontRenderContext.page.kind` | The page around a render | treat an unknown value as `other` |
| `StorefrontSkinJob.target` | What a skin call draws | draw nothing for a target you do not know |
| `StorefrontLineInputResult.reason` | Why `setLineInput` changed nothing | treat an unknown reason as `failed` |
| `StorefrontDecideResult.reason` | Why `decide` changed nothing | treat an unknown reason as `failed` |
| `StorefrontCartLine.addOns.per` | What an add-on is counted in | show `total` for a `per` you do not know |

## Build, test, preview

The commands from an empty folder to a shop are in [Build a theme](themes.md#start) (leave out `--theme` for an app that is not a theme).

### Test helpers

`@scalius/plugin-sdk/storefront/testing` renders through the same batch protocol the store uses, and holds the output to the same rules:

- `renderSection(module, type, settings?, options?)`: a section's HTML. A part that declares `reads` gets its records as `options.objects`: `fixtureObjects(manifest, { questions: [{ question: "Is it cotton?" }] })` makes them, and refuses a type or field the manifest does not have.
- `renderComponent(module, type, target, settings?, options?)`: a component's HTML at one target. In a product slot it draws over the fixture product page (or `options.data`); on `page` it takes `options.props`.
- `renderSkin(module, id, target, settings?, data?, options?)`: a skin's HTML over its target's fixture projection (or yours). It throws on every problem `checkSkinHtml` names, and on invalid header markup.
- `renderHeader`, `renderFooter`, `renderProductCard`: `renderSkin` for those units, merging your partial data over the fixture. `renderHeader` also checks duplicate ids, form targets, unsafe action links, sticky markers and island names; pass `{ islands: ["menu"] }` to check names against your manifest. `assertHeaderContract(html, { islands })` runs the same checks on your own markup.
- `mountIsland(island, html, { product?, fetchApp?, context? })`: runs an island on rendered markup, with the props the server wrote into it. It answers `{ element, choose, unmount }`: `choose({ variantId })` is the buyer changing the buy form; `unmount()` runs the cleanup. It needs a document: `npm install --save-dev happy-dom`, and `// @vitest-environment happy-dom` as the test file's first line.
- `checkSkinHtml(target, html)`: the problems the store would find in a skin's markup: a missing required embed (it then draws the core unit instead), an embed the target does not allow, and an island whose props are over 16 KiB.
- `storefrontShown(html, appId)`: what the store shows of your markup after its output check, and how many elements and attributes it `dropped`. Assert `dropped` is 0. `oversizedProps`, present only then, names the islands whose props are over 16 KiB.
- Fixtures: `fixtureContext`, `fixtureProductCard`, `fixtureProductPage`, `fixtureListingPage`, `fixtureHeaderData`, `fixtureFooterData`, `fixtureSkinData(target)`, `fixtureSectionSkinData(type)` and `fixtureSearchSuggestions(store, query)`. A section's comes filled in as a merchant fills it; pass an empty list (`fixtureSectionSkinData("hero", { slides: [] })`) to test a skin with nothing to show. `fixtureProductCard()` and `fixtureProductPage()` stay bare; the sample store's carry key specs, specifications and swatches. Fixtures gain optional fields as the store does, so compare with `toMatchObject` rather than exact equality.
- `fixtureStore(name)` for each of `FIXTURE_STORES` (`sample`, `empty`, `other`) gives that store's `context()`, `productCards()`, `image()`, `productPage()` and `skinData(target)`, the data the preview renders with. Loop your tests over all three ([Build a theme](themes.md#test-on-more-than-one-store)).

These are author checks, not proof of visual correctness. Exercise the composed page in a local store too.

### Preview

`pnpm plugin preview <app> [--store sample|empty|other] [--out <html>] [--fixture <json>]` packs the app and writes a static preview through the real output check, on the three fixture stores by default. `pnpm plugin dev <app>` watches, repacks and refreshes it. A view that renders nothing says so, per store. The app's `preview.json` (or the file `--fixture` names) fills what defaults leave out, keyed by view: `section:<type>`, `component:<type>`, `skin:<id>`.

```json
{
  "product": { "fields": { "engraving": true } },
  "settings": { "component:points": { "label": "Points" } },
  "objects": { "component:questions": { "questions": [{ "product": "p1", "question": "Is it cotton?" }] } }
}
```

`product` is merged over the fixture product page. `objects` lists the records a part `reads`, by type, each as its fields. The preview draws English and runs no island: another language and an island's work are for your tests (`context.store.language`, `mountIsland`). Core embeds appear as placeholders.

### The packer

`pnpm plugin pack`:

1. Compiles `src/storefront.tsx` into one minified ES module and checks that its sections, components and skins match the manifest.
2. Renders every section, component (at each target) and skin once with fixtures, so a module that throws, or a skin that breaks its target's embed rule, fails the pack, not the store.
3. Compiles each island and checks it default-exports `defineIsland(...)`.
4. Copies the stylesheet (rewriting `url(../public/...)`) and the public files, checking their types by their bytes.
5. Checks the budgets and seals every file's SHA-256 into the bundle, which the release signature covers; install refuses a package whose files do not match.

## Budgets

`STOREFRONT_COMPONENT_LIMITS` (from `@scalius/plugin-sdk/storefront`) carries these numbers, so a test or an island can check against the store's own.

| Limit | Value |
| --- | --- |
| Compiled module | 512 KiB |
| Stylesheet | 96 KiB |
| One island / all islands | 64 KiB / 192 KiB |
| Public files | 512 KiB each, 4 MiB and 40 files in all (woff2, woff, svg, png, jpg, jpeg, webp, avif) |
| Markup per render | 256 KiB, nesting depth 48, 6,000 elements |
| One island's props | 16 KiB of JSON, inside the markup's 256 KiB; any other attribute 2,000 characters |
| Items in one menu a skin gets | 300 (links and headings; a larger tree is cut top levels first, every level kept) |
| Jobs per batch | 120 |
| Batch CPU (isolate) | 50 ms |
| Batch wall time | 250 ms, then the core units render |
| App sections on one page | 24 |
| App components on one product page | 10 |
| Image settings per unit skin | 8 |
| Proxy page props | 64 KiB |

## Performance

- **One call per app per page.** Every part an app draws on a page joins one batch. A `product_main` or `listing_main` skin is drawn first, so those pages make one more batch to the app.
- **Memo.** Each isolate keeps rendered output keyed by your release, the job and its context, so a popular page's cards and chrome render once per isolate, not per request.
- **Bounded reads.** Skins and components draw from data the page already has. Section data joins the page's existing batch. The product template and a product component's object reads are one more read, only on a store that uses them.
- **Cache.** Release files are immutable for a year; an update is a new URL.
- **Fallback.** One failed job fails only itself. A module that cannot load, throws or answers after the 250 ms wall falls back for its whole batch, and that page is never stored in the cache.

## Security

- Drawing on the storefront is its own grant, and every browser host your islands reach is listed. A Super Admin approves both. An update that asks for more waits for approval.
- The render input supplies settings, public page data and context, never buyer sessions or secrets.
- **Output passes the store's allowlist.**

  | Kept | Dropped |
  | --- | --- |
  | Content, list, table and form elements, `h1`, `video`, an SVG drawing subset, islands, deferred markup, core embeds | `<script>`, `<style>`, `<iframe>`, `<noscript>`, `<template>` (except as deferred content), `<math>`, SVG animation and `foreignObject` |
  | Classes, `hidden`, `data-*` and `aria-*`; an `id` that starts with your app's name (`noor-…` for `scalius.noor`) | Event handlers, host `data-sx-*` attributes |
  | Forms that post to a store path; URLs that are a store path, `http(s)`, `mailto`, `tel` or a fragment | Every other URL |
  | schema.org JSON-LD | JSON-LD on `noindex` pages |
  | `style` attributes with the functions below, without escapes or comments | A `style` with any other function (`url()`, `image-set()`) |

  A `style` may call `var`, `calc`, `min`, `max`, `clamp`; the colours `rgb`, `rgba`, `hsl`, `hsla`, `hwb`, `lab`, `lch`, `oklab`, `oklch`, `color-mix`; the gradients `linear-`, `radial-` and `conic-gradient` and their `repeating-` forms; the transforms `translate`, `translateX`, `translateY`, `translate3d`, `rotate`, `scale`, `scaleX`, `scaleY`, `skew`, `skewX`, `skewY`, `matrix`; and `cubic-bezier`, `steps`, `minmax`, `repeat`, `fit-content`. The list only grows.
- **No app code on a buyer's own page.** App components, islands, stylesheets and browser hosts never reach the cart, checkout, receipt, account, payment page, order tracking, warranty claims or gift-card balance, and nothing but the theme editor frames them. The one exception runs no code: a header or footer skin with `buyerPages: true` is inert markup in a shadow root, styled by the store's checked copy of its stylesheet, on the pages where nothing is paid ([private pages](private-pages.md#your-header-and-footer-on-the-buyers-own-pages)). A pixel runs there in its own sandboxed frame.
- **Approved islands and scripts are trusted same-origin JavaScript.** On a public page they can read the DOM, embedded forms included, and make any request the browser allows with the buyer's cookies, their JSON routes under `/api` too, as the store's own scripts do. Activation approval, CSP and server authorization are the boundaries; HTML sanitizing does not sandbox an island. Request only the scopes you need, and approve apps accordingly.
- CSP `script-src` gains nothing from islands. Browser hosts join `connect-src` and `img-src` only, on pages whose theme uses the app.
- The app proxy forwards the signed-in buyer only with a navigation or a script's fetch: an image, stylesheet or font request carries no session on any page, and none from a buyer's own page reaches the app at all.
- SVG files are served with a sandboxing CSP and `nosniff`.

## Stored themes and versioning

- A theme stores skins under `apps.skins` (`header`, `footer`, `product_card`, `product_main`, `listing_main`) and a core section's own `skin`, named `<app id>/<id>`. Stored themes are never reset: a shape change ships an upgrade step, so a template written for an older theme version keeps working.
- The component protocol and the data shapes only gain optional fields ([What we promise](promise.md#versions)).
- A theme publishes with parts of an app that is off, or that its update dropped: the store shows its own design there, or nothing where a section stood, keeps the merchant's words, and lists the parts on the Theme page.
- Your next release reaches a store already on your template as a proposal the merchant reviews ([Shipping an update to your template](themes.md#shipping-an-update-to-your-template)).
