# Storefront

An app can redesign a store without a fork: new sections, components in slots and app pages, skins of the header, footer, product card, product page, listings and any core section, a single-page order landing, and ready-made templates that apply a whole look in one click. The merchant activates the app, picks its template in the theme editor and edits every part like the built-in ones.

This page is the storefront reference. Building a theme? Read [Build a theme](themes.md) first: it is the path through this page and the rules that make a theme work on any store, not only yours. [Apps](apps.md) covers the manifest and lifecycle; Buyer UI on private pages (cart, checkout, account) is in [Commerce hooks](commerce-hooks.md#buyer-ui-extensions). The reference theme is [`noor`](https://github.com/scaliuslabs/scalius-commerce-lite/tree/mono-repo/plugins/noor) in the Scalius repository.

The SDK entries are `@scalius/plugin-sdk/storefront` (components, their props and the data shapes they draw), `@scalius/plugin-sdk/storefront/testing`, `@scalius/plugin-sdk/island` and `@scalius/plugin-sdk/pixel` (buyer events); the manifest's storefront declarations are checked by `parsePluginManifest` in `@scalius/plugin-sdk/manifest`.

## The model

Your storefront module is compiled once, when you pack the app. It is not rebuilt per store.

- **Server components.** JSX (or `html` templates) that build HTML strings. A component is a pure function of its input: the resolved settings, the data the page already read, and the render context. No network, no storage, no bindings, no clock: time-bound markup (a countdown) takes its end time from data and counts down in an island.
- **Islands.** The only app JavaScript a buyer's browser runs. An island mounts on server-rendered markup at its moment (visible, idle, load or first interaction). The page works before and without it.
- **One stylesheet.** Linked only on pages that show your components. Style through the store's tokens (`--primary`, `--border`, `--radius`; [the whole list](themes.md#7-every-language-and-logical-css)) so the merchant's colours and type still apply.
- **Public files.** Fonts and images, immutable, served from the store's own origin under `/_x/<app id>/<release>/`.

The store runs your module in one of two loaders, with the same input and output:

- **Bundled** (every host): compiled into the storefront Worker and shipped by the store's next deploy.
- **Isolate** (live installs): an uploaded or registry app runs in a Dynamic Worker with no network at all and a 50 ms CPU limit per batch. Upload, activate, done.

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

A **template** holds theme values (`tokens`, `blocks`, `apps` and homepage `sections`, at most 64 KiB) that the theme library applies, keeping the merchant's content. A block it names may leave required nested fields out: they take the default theme's, and the block is checked like any other. An optional field it leaves out stays out (the style's own value applies), and a block naming another `variant` than the default's takes nothing from the default below it. A **page preset** is a ready-made landing page (1 to 24 sections, 64 KiB): when the merchant makes a new landing page, the editor offers a blank page or the active apps' presets, and fills `product` settings with a product the merchant picks. Both state the theme document version they were written against (`themeVersion`, required; this release writes `16`, but a template written for 12 says 12 and the store upgrades it); a manifest without it is refused. The store upgrades them through its upgrade chain before listing; one that still does not fit is left out and named, with the reason, on the app's page.

A template's product card fields (`blocks.card.fields`) are store data: a store applies the template keeping only the ones that are storefront-visible product fields there, and tells the merchant which it left out. `custom.<key>` is the merchant's namespace, which an app cannot create; your own `<app id>.<key>` field exists in a store once your app writes a value. `pnpm plugin validate` warns about each card field no store is sure to have.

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

- The product slots are placed by the merchant in the theme's product page (at most 10 app components on one product page), with their own values. A component has at most one product slot among its targets.
- Every other slot draws every active app's component that targets it, with default values.
- Card slots render on every card, whoever draws it: core or another app's card skin. So your badge appears on cards another app's skin draws, from the card's own projection.
- Core's header, footer, product page and card place their slots. A skin of a unit places that unit's slots with `<Slot name="header.actions" />`, `<Slot name="footer.columns" />`, `<Slot name="product_card.badges" />` and `<Slot name="product_card.meta" />`. A footer's `footer.columns` also carries the store's country and language forms; a footer skin that places no slot gets them right after it. A header's `header.actions` also carries the merchant's light or dark switch when the theme offers one, so a header skin never drops it; a header skin that places no slot gets it right after it. If your header or footer skin (or an app in their slots) draws its own `colorSchemeToggle()` button, the store's yields to it: a page never shows two.
- An empty slot renders nothing and costs no read.

### Floating components

A chat button, a bar along the edge or a dialog stands over the page in a box the store draws. The store sizes the box and stacks it above its own bars, so it never covers the buy button, the store's bars or another app's box, and you never work out a distance or a `z-index`. Name one of `float.button`, `float.bar` and `float.dialog` among the component's `targets` and draw what goes inside; draw nothing on a page (`context.page.kind`) that should not have it, and there is no box.

| Slot | The box at rest | Opened |
| --- | --- | --- |
| `float.button` | As wide as what you draw, at most 14rem by 3.5rem. On a phone the buttons stand in one row, each at most an equal share of it; on a computer they stand on each other in the corner. At most three show, by app id. | A panel of at most 24rem by 36rem (a phone: the row's width), the only thing there |
| `float.bar` | Open as the page arrives, one line of at most 4rem. On a phone it has the row to itself. One shows. | |
| `float.dialog` | Closed and unseen | In the middle, over the dimmed page, with the store's close button. One in a visit over all apps, and `open()` answers false until the buyer has pressed something on the page or has had it for ten seconds, and while a press is under way: call it after something they do, or later. For its first half second it takes no press: a finger already on its way was not meant for it. It closes when the store opens the cart, the search or the sign-in. |

Nothing you position leaves the box: a `position: fixed; inset: 0` inside it fills the box. While the cookie question is up, or the page's own buy button passes underneath, the boxes stand aside.

On a phone your button's share can be as narrow as 100px. Let the words give way and keep the icon; a screen reader still reads the whole name:

```css
.acme-chat { display: flex; align-items: center; gap: 0.5rem; min-block-size: 3rem; padding-inline: 0.875rem; }
.acme-chat-icon { flex: none; }
.acme-chat-words { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
```

(A container query cannot do it here: the box takes its width from what is in it, and a box that asks for its own width in a query has none of its content's.)

The box works without JavaScript: draw a link to a chat service, and it is one. An island in it gets `context.float`:

- `open()` turns the button's box into a panel, shows the dialog, or brings back a bar you closed. A panel opens only by the buyer's own press inside your box (within five seconds of it, so you may load something first, and only until they press elsewhere), never on arrival or from a timer; to speak first, use `float.dialog`. `open()` answers false, and nothing changes, without that press, when something else is open, when this visit has had its dialog, or when the buyer closed the bar; let the link do its work then.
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

The store moves the focus into the panel and back to the button, and names the panel after the button's words and the dialog after its heading. The boxes appear and grow without animation. The [`chat` example](../examples/chat/src/storefront.tsx) has the whole of it, and its test mounts the island with `mountIsland(contact, html, { float: { slot: "float.button" } })` (`page.float.isOpen()`, `page.float.close()` as the buyer does it; `busy: true` for an `open()` that is refused).

The cart, checkout, the receipt and the account have no floating components: no app code runs there. A script you load from another service (`storefront.scripts`) draws where it likes, and the store cannot keep it clear of anything. `pnpm plugin validate` warns about `position: fixed` in the stylesheet of an app without a skin.

**UI slots** are on the buyer's own pages (cart, checkout, receipt, account, order tracking, the payment page, warranty claims, the gift-card balance), filled by storefront extensions (`storefront.extensions`) with a `ui` tree that core draws. A Super Admin approves each of them by itself: an update that moves a block to another slot shows it in neither until then. No app HTML or JavaScript runs there. A theme designs the cart page, the drawer and the payment step, and styles the receipt and the account, from data the store draws: [private pages](private-pages.md).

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

Or let the SDK type the props by the targets you list. `componentFor(targets, render)` types `render`'s props by those targets and throws for any other target, so `pnpm plugin validate`'s smoke render catches a manifest that names a target your code does not handle:

```tsx fragment
import { componentFor, defineStorefront } from "@scalius/plugin-sdk/storefront";

const Points = componentFor(["product.buy_box.after", "product_card.meta"], (props) =>
  props.target === "product_card.meta"
    ? <span class="acme-points">{props.data.product.title}</span>
    : <p class="acme-points">Earn points on {props.data.product.title}</p>);

export default defineStorefront({ components: { points: Points } });
```

The per-target prop types are `ProductSlotComponentProps`, `ProductCardSlotComponentProps`, `LayoutSlotComponentProps` (the header and footer slots) and `PageComponentProps`; `ComponentPropsFor<Target>` maps a target to its props. Type a component's settings from your manifest with `StorefrontSettingsOf<typeof manifest, "component", "points">` (a type of `@scalius/plugin-sdk`, not of `/storefront`).

A component's settings name no images or products. A component whose one target is a product slot (`product.buy_box.before`, `product.buy_box.after`, `product.below`) may declare object `reads` bound to the product shown; see [Bindings and Objects](#bindings-and-objects). Any other component reads nothing of its own.

## Skins

A skin is app markup for a core-owned unit. It gets the unit's public projection, the same data the core renderer draws from. Core draws the unit itself whenever the skin is missing, its app is inactive, or it draws nothing, fails, is late or misses a required embed. A theme never breaks.

| Target | `data` | Core embeds it may place | Fallback |
| --- | --- | --- | --- |
| `header`, `footer` | `StorefrontHeaderData`, `StorefrontFooterData` | its slots | empty: core |

A header or footer skin may declare `buyerPages: true` to draw on the buyer's own pages where nothing is paid, rebuilt inert inside a shadow root ([private pages](private-pages.md#your-header-and-footer-on-the-buyers-own-pages)).
| `product_card` | `StorefrontProductCardData` (`{ product, position, aboveFold }`) | its two slots | empty: core |
| `product_main` | `StorefrontProductPage` | `buy_form` (required, exactly one), `gallery`, `reviews`, `recommendations`, `product_module` (each module once), `buy_form_part` (each part once) | no buy form: core |
| `listing_main` | `StorefrontListingPage` | `filters`, `toolbar`, `pagination` (only an omitted `pagination` is appended; place `filters` and `toolbar` yourself) | empty: core |
| `section:<type>` | `StorefrontSectionSkinData<StorefrontSectionSkinSettings[type]>` | none | empty: the core section |

- **`product_main`** draws the product page's breadcrumbs, gallery and buy box. `<BuyForm />` is the store's real buy form: price, options, buyer inputs, quantity, buttons, delivery facts, the offers placed under the product's own and the buy-box app components, kept current as the buyer chooses. `<Gallery />` is the theme's gallery (thumbnails and zoom on computers, a swipeable photo on phones, the chosen SKU's photo); its first photo is preloaded. Prefer it to drawing `product.media` yourself. To offer the SKUs your own way, see [Your own SKU controls](#your-own-sku-controls). The skin owns the description (`descriptionHtml`). Reviews and related products a skin places replace the template's modules of the same.
- **Product modules in a skin.** `<ProductModule name="spec_table" />` draws one of the theme template's product modules where the skin puts it, with the store's own renderer, words and scripts, and leaves it out from below. The merchant's list decides whether a module draws, the skin decides where: each renders once, and only when that list (`blocks.product.below`, which your template sets first and the merchant switches in the theme editor) names it and the product has something for it. Never move the store's markup with an island. The names (`STOREFRONT_PRODUCT_MODULE_EMBEDS`, exported by the SDK) are the theme's own module ids, as `blocks.product.below` lists them. List every module your skin places; `validate` names the ones your template leaves out:

  | Name | Draws | Renders when |
  | --- | --- | --- |
  | `description` | The store's details tabs: the description, the merchant's extra tabs and the key features (when the buy form does not list them). A skin that places it does not draw `descriptionHtml` itself; one that draws `descriptionHtml` places no `description`, and the store draws the other tabs below. | The product has any of them, even where the theme's template lists no description module |
  | `spec_table` | The specification table | The product has specifications |
  | `key_attributes` | The key-spec highlights | The table has more rows than key specs |
  | `about_bullets` | "About this item": the key features | The theme's buy box does not list the features (`<BuyForm />` does then) |
  | `content_blocks`, `compare_similar`, `policies` | The content blocks, compare with similar items, the store's policies | The product or store has them |
  | `recently_viewed` | This browser's recently viewed products | The template lists it; it holds no space until the browser fills it, so place it below the fold |

  Reviews and related products have their own embeds. The warranty is the buy form's, never a module: place it apart with `<BuyFormPart name="warranty" />`. A placed module keeps its heading and leaves its frame to you: `[data-product-module]` is the root of each part, reviews and related products included (`.acme-more [data-product-module] { padding-block: 2rem; border-block-start: 1px solid var(--border); }`). A part with nothing to show is not in the page.
- A buy column that should stay in view beside the gallery marks itself `data-sticky-column` and writes its top as `calc(<offset> + var(--sticky-column-shift, 0px))`.
- **`listing_main`** draws the listing between the collection template's sections. Page links are numbered links on every listing, so crawlers reach every product.
- **Filter placement is the merchant's.** `data.filters.placement` (`sidebar` or `bar`) says where `<Filters />` draws the form, so the skin lays the page out around it (a column beside the results, or a full-width row above them). `data.filters` is absent when the listing shows no filters (too few products to narrow, or the theme hides them): `<Filters />` then draws nothing, so leave no column for it. `<Filters />` draws the form in the placement the listing resolves (the theme's filter style, or the category's own): a sidebar (`sidebar-dense`, `sidebar-comfortable`) or a bar of dropdowns (`bar-dropdowns`). A skin cannot pick another one. A `drawer` style draws as a sidebar in the embed, since an embed cannot host the drawer's dialog. Below 64rem the form stays in the page: a sidebar stays a column, and a bar is one sideways-scrolling row of closed dropdowns (about 52px tall), each opening as a modal sheet over the page (focus in and kept there, the page inert, Escape and focus return, as the store's own filter sheet) with its "Show N products" button, so products start on the first screen; a skin needs no hook to compact it. Without JavaScript a bar shows all its groups in that row.
  - Style the wrapper with `[data-catalog-embed="filters"][data-placement="sidebar"]` and `[data-catalog-embed="filters"][data-placement="bar"]`. A bar spans its row: a skin that puts `<Filters />` in a fixed-width column needs a `[data-placement="bar"]` rule that lets it run across the results.
  - The wrapper carries the style's measured numbers as `--catalog-filter-column` (a sidebar's width), `--catalog-filter-row` (a row's height) and `--catalog-filter-label` (the label size). Read or override them; a missing property means the theme's density token applies.
- **Sections the merchant has not filled.** A hero without a slide still reaches its skin, with the store's newest three products as `data.cards`: open the page without a photo. Category tiles nobody picked arrive as the store's own top categories; a category without a photo has one of its products'.
- **Core sections.** Each skinnable section type has its own sealed projection (`StorefrontSectionSkinSettings`, `StorefrontHeroSkinSettings`, …) with its own version. Core's stored settings never reach a skin. Images arrive as `StorefrontImage | null`, product sources as `products` (`{ title, url, cards }`), categories and collections as tiles, a promotion as `{ endsAt } | null`, a hero slide's named product as `slides[].product` (its card: title, photo, price and old price, availability; `null` while the product is not public, absent when the slide names none). A projection only gains optional fields; when core changes a section, the host adapts it so your input stays the same. `aboveFold` is true for the homepage's lead section: load its first row of photos eagerly. `recently_viewed`, `endless_grid` and `objects` have no skin.
- **The words around a section's heading** are the same on every section type that has them (`StorefrontSectionWords`): `eyebrow` (a few small words above it), `text` (a sentence under it) and `cta` (one link, `{ label, href }`). Each is absent while the merchant left it empty. Draw them in one component of yours and use it in every section design. An `eyebrow` with no heading is the section's heading: draw it as the `h2`. On a section of products `cta` absent means the list's own link (`products.url`), and `cta: null` means the merchant wants no link. The build renders each design with every word filled and writes the ones it finds into the packed manifest (`skins[].draws`; a word drawn under only one choice of your settings counts). You declare nothing, and the theme editor offers a merchant only the words your design draws. What he wrote stays saved while he uses a design that does not draw it.
- **The header** gets menu items (three levels, at most `STOREFRONT_COMPONENT_LIMITS.menuItems`: the store's header menu and category cut fit whole, a larger tree is cut top levels first and a parent's page lists the rest) with their category's photo, `routes` (below), `searchScopes` (the top published categories) with `searchScopeParam` (a form sending `category=<value>` to `routes.search` searches that category, no JavaScript needed), `market` (country, currency, language, the country form's `selection`, and `languages`, the language form's choices while the page's market is read in two or more: a form posting `locale_code`, `country_code` and `return_to` to its `action`, no JavaScript needed), and the theme's phone navigation (`phoneNavigation.menu`: `accordion` or `drill`; `tabBar`: the store draws its bottom bar, with the tabs the theme document chose, under your header). Signed-in state is not data, since one header serves every buyer: mark the two versions with `whenSignedIn()` and `whenSignedOut()` and the store shows the right one before first paint. On the homepage the header also gets `data.page.lead`, the first section when desktop and phone order agree.
- **Routes.** A header and a footer get the same `routes` (`StorefrontRoutes`): `home`, `search`, `cart`, `account`, `orders` (the signed-in buyer's orders), `trackOrder` (the guest order lookup), `inbox` (the buyer's messages with the store: a support link) and `warrantyClaims` (the buyer's warranties, where a claim starts); the footer also `newsletter`. Every one is a page of every store. Link them; never write a path.
- **A link to a search** outside the header (a product's brand, a writer) is `/search?q=` and the encoded words: a page of every store.
- **The product page** carries `tabs` (the merchant's other details tabs, each `{ title, html }`, sanitized: draw them in your own tab set beside the description and `<Reviews />`, or place `<ProductModule name="description" />`, which draws them, never both), `sku` (a product without options), each variant's `sku`, each option value's swatch as the merchant set it in Products (`swatch`, a `#rrggbb` colour, and `swatchImage`, an image from Files; null without one, and never a colour guessed from the value's name), `installments` (`{ provider, months, monthly }`, the cheapest EMI plan) or null, and `specifications`: the specification table's rows in its order (`{ key, group, label, value, unit, keySpec }`, plain text), each gallery item's `kind` (`image`, or `video` with its file in `video.url` and `video.durationMs`; the item itself is the poster: play the file only on the buyer's press), each kit SKU's contents (`variants[].kit`) and the offers placed under the product's own (`placedOffers`, see [Placed offers and kits](#placed-offers-and-kits)). `value` is the stored text, canonical data (ASCII digits, a "." decimal): a number already carries its unit ("15.6 inch"), and `unit` names that unit ("inch"; null for other attributes), so never append it again. The store's own table writes a number in the page's digits ("১৫.৬ inch" on a Bangla page). A category listing carries `children` (published child categories with photos).
- **A specification's `key`** is the attribute's handle (`author`), as the merchant sees it in Attributes: the same on every page in every language, and kept when the attribute is renamed; `label` is the word to show. Ask for the attribute you know by its `key`, and never require it: another shop has none, or gave it another handle.
- **A card** carries `keySpecs` (`{ key, label, value, unit }`, the same shape; write a number in the page's digits, the rows stay canonical) and `cardFacts`, its other facts typed by `kind` (`STOREFRONT_CARD_FACT_KINDS`: `pack_size`, `condition` for a used or refurbished product, `delivery`), each `{ kind, text }` in the store card's own words. Treat a kind you do not know as text. A card is the same in a listing, a section, a collection and beside a product; related and suggested products carry these, and the card's `fields`, only while the published theme's card shows a facts line (or names a field) or a skin draws the card, since every such read costs the shop.
- **A card's colours and photo.** `swatches` is `{ values: [{ label, swatch }], more }`: the colour option's values with the swatch colour the merchant set in Products (`#rrggbb`), five at most, and how many more colours there are; null without any. Name them for assistive technology (`role="img"` and a label). `image.width` and `image.height` are the photo's own proportions (null when unknown), so a card can fill its frame with a photo close to the frame's shape and show a panorama whole.
- **Each SKU's warranty.** `product.warranties` lists each warranty policy the SKUs have, once however many SKUs share it: `{ id, name, provider, duration, replacementDays, terms, summary }`, `summary` being the buy form's one line in the page's language. Each SKU names its own by `variants[].warrantyId` (`null` for none). `provider` (`STOREFRONT_WARRANTY_PROVIDERS`) and `duration.unit` (`STOREFRONT_WARRANTY_DURATION_UNITS`) are lists that grow at their end: show `summary` for a value you do not know. To show the chosen SKU's as the buyer chooses, place `<BuyFormPart name="warranty" />`; it opens its terms in place.
- **Every unit's context** carries `context.store.logo` (`StorefrontImage | null`), the logo the store's header draws, and `context.store.darkLogo`, its version for dark pages (swap them as the header data's `darkLogo` says).
- **Each SKU's fields.** `product.variants[].fields` holds a SKU's storefront-visible custom fields by `<namespace>.<key>`, as `product.fields` holds the product's: read your own per-SKU flag (`<app id>.eligible`) there, a SKU's own value over its product's, as checkout decides a gated line input.
- **Your app's settings.** `context.app.settings` holds the settings your manifest marks `public` ([Apps](apps.md#settings-your-storefront-parts-read)), defaults filled and translatable text in the page's language, and never another app's. `context.store.storeCurrency` is the store's own currency, the one those amounts are in (`currency` unless the page's market sells in another); `currencyDecimalPlaces(code)` turns an amount typed in major units into minor units. Both ride data the page already reads, so a part that shows "Protection from ৳350" costs no read and redraws when the merchant edits the setting. `fixtureAppContext(manifest, values)` builds it in tests.
- JSON-LD stays core's on product and listing pages: the host strips app JSON-LD from `product_main`, `listing_main` and product-slot components.

### Header behaviour

- Put `stickyHeader()` on the box with `position: sticky` or `fixed`. The host publishes its stuck height as `--header-height`. Use `--scalius-z-header` for its layer and `--scalius-z-content-bar` for subordinate sticky content.
- `menuDrawer()` marks the header's menu drawer (a `popover` or `<dialog>`); the store's phone tab bar opens it.
- **Search: one way, the store's.** Put `searchForm(data)` on a `<form>` holding a field named `data.searchParam` (and, for a department search, a select named `data.searchScopeParam` with `data.searchScopes`): a real `GET` form to `routes.search` that searches without JavaScript, whose first typed letters open the store's live search with them (a chosen department submits the form instead). Or put `searchOpener()` on a link to `routes.search` (an icon): it opens the live search. Draw no suggestion list of your own in the header.
- `accountLink()` opts your account control into the host's sign-in. Use native buttons or links with real destinations.
- `colorSchemeToggle()` makes a native `<button type="button">` the buyer's light or dark switch. It shows only when the theme offers the switch and JavaScript runs; the host flips `<html data-color-scheme>`, remembers the choice on the buyer's device and keeps the button `aria-pressed` while dark colours show, so give it one stable name ("Dark colours"), not one that flips.
- Under a header skin the store installs its menu disclosure behaviour: a `button[data-disclosure="popup"][aria-controls]` inside `[data-disclosure-item]` shows and hides its `hidden` panel (click, Enter, Escape, a press outside, hover intent), and a `ul[data-nav-overflow]` row whose items carry `data-nav-index` gets arrow keys, and what does not fit it moves into its `[data-nav-more-list]`, where a moved item's panel shows in place. `<html data-nav-disclosure>` appears once it runs.
- A header that overlays an empty or failed lead must restore solid styling when it sees `data-scalius-lead-empty`.

## Settings

Sections, components and skins use the app settings types (`text`, `textarea`, `number`, `boolean`, `select`, `url`, `color`) and five more, up to 40 settings each:

| Type | Stored | The component gets |
| --- | --- | --- |
| `image` | a media id | `StorefrontImage` (`url`, `width`, `height`, `alt`, `srcset`) or `null` |
| `products` (`limit` up to 36) | a source: `newest`, `on-sale`, `popular`, `collection:<id>` or `category:<id>` | up to `limit` `StorefrontProductCard`s, priced in the buyer's market |
| `product` | a product id | one card or `null` |
| `link` | a page of this store (`/collections/new`, `/apps/<id>/…`; never `/api`, a `/_` or `/~` path or a backslash) or an `https://` URL | the string; a value or default an older release took that this rule refuses reads as none (a list item keeps its other fields) |
| `list` (`fields` up to 12, `max` up to 24, `itemLabel`) | items of the fields above (no products, no lists) | items with their images resolved |

- Values resolve against the schema as it is now: a removed setting drops, a new one takes its default, a deleted image or product resolves to `null`.
- A `popular` list continues on the search page in its own order: link its "View all" to `/search?sortBy=popular` (best selling first, then newest).
- Skins and components cannot use `products` or `product`. A unit skin (header, footer, card, product page, listing) may declare up to 8 top-level `image` settings, which resolve with the layout read at no extra cost. Section skins, components and images inside a skin's `list` ship their images in your public files.
- The page reads every image, product list and picked product its sections name in one batch, within the homepage limits (40 images, 8 product lists).

## Bindings and Objects

A section, component placement or skin may store `bindings` beside its literal settings: each setting path maps to `{ source }`, for example `heading: { source: "resource.title" }` or `subtitle: { source: "object.custom.testimonials.featured.quote" }`.

- Sources cover the resource's title, description, image and URL, `resource.cf.<namespace>.<key>` custom fields, a published object field, or an object list.
- The literal value is the fallback when a source is missing or incompatible.
- Unused sources add no reads.

A section, or a component whose one target is a product slot, may declare `reads: [{ object, where?, limit }]` (at most 4; `limit` up to 24; up to four indexed filters). A filter's value is a literal, one of the section's settings (`{ setting: "<key>" }`) or a key of the page: `{ key: "product" }`, `{ key: "product.brandId" }` or `{ key: "product.categoryId" }` (the product's own category; a parent is not matched) where the page shows a product; a section may also use `collection`, `category`, `brand` or `page` on such a page. The keys of the buyer (`customer`, `order`) do not exist here, since every buyer sees the same public page ([Keys](commerce-hooks.md#keys)). The host checks the type, its visibility and the indexed filter, and passes the published records as `objects` in the props (`objects["<app id>.<type>"].records`). A read never returns private records or another app's private types.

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

- A filter must lead one of the type's indexes (`pnpm plugin validate` names the missing index). Records appear once published (`status: "published"`). They come by `position`, which `objects.upsert` can set and the dashboard's form does not, then by a random id: sort them in your component, by a field of yours or by the product's own options.
- A key that names nothing (the homepage under a product key, a product without a brand) gives no records, never every record.
- Two reads of one type give one list, in the order you declare them: the brand's size charts, then the category's.
- The product page reads them with its template part, after the page's first batch: one more read only on a store that places such a component; a store that does not pays nothing.
- Freshness is per product: a read filtered by a text value (an id) depends on that value's records and the type's own definition, so publishing one product's answer refreshes that product's page only. A read without a text filter depends on every record of its type.
- A variant cannot be bound: the product page renders every variant at once and the buyer picks one in the browser, so filter by the product and choose by a `variant` field in your component.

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

- `Image`: a responsive `<img>` with `srcset` and intrinsic size (no layout shift). Lazy unless `loading="eager"`, which also sets `fetchpriority="high"`; pass `fetchpriority="auto"` for the rest of an eager first row.
- `Price`: the market's formatted price with an accessible compare-at (`from` for "From …"). Every product you are handed has a price: one whose price a buyer may not see is drawn by the store itself and never reaches your code. A card's `price`, `compareAt` and `percentOff` are one SKU's: with `priceVaries`, the cheapest buyable SKU's price beside its own old price and saving ("From ৳650 ~~৳1,300~~ -50%"), or no old price when that SKU has none. It holds hidden words for screen readers, placed absolutely: a row of cards that scrolls sideways needs `position: relative`, or they widen the page.
- `Island`: interactive markup (`hydrate`: `visible` (default), `idle`, `load`, `interaction`). Its `props` are JSON in the page, at most 16 KiB (`islandPropsBytes`).
- `Deferred`: markup laid out only at its moment (below).
- `Slot`: a unit's component slot, in place.
- `whenSignedIn()`, `whenSignedOut()`: the two versions of a signed-in part.
- `quickAdd(product)`, `openCart()`, `CartCount`: the store's cart behaviour with no app JavaScript.
- `chooseVariant(variant)`, `buyVariant(variant, "add" | "buy")`: your own SKU controls on the product page, run by the store's buy form (below). `buyOffer(offer, "add" | "buy")`: a placed offer's button (below).
- `searchForm(data)`, `searchOpener()`, `accountLink()`, `colorSchemeToggle()`, `menuDrawer()`, `stickyHeader()`: header behaviour (above).
- `editable(context, key)`: marks the element that shows a text setting, so the editor edits it in place. Preview only; the published page has no marks.
- `asset(context, "fonts/display.woff2")`: the URL of a file in your package's `public/` folder. The helper adds `public/` itself, so pass the path inside it.
- `t(context, { en, bn, … })`: words in the page's language (the exact BCP 47 tag, then its language, then English).
- `formatNumber(context, 27.5, { maximumFractionDigits: 1 })`, `plural(context, count, { en: { one: "# review", other: "# reviews" } })`, `formatMoney(context, money)`, `formatDate`, `storeTime`: numbers, plurals, money and dates as the store writes them. `context.store` carries the page's `language`, `locale`, `currency` and `timeZone`, and the store's `logo`.
- `BuyForm`, `Gallery`, `Reviews`, `Recommendations`, `ProductModule`, `Filters`, `Toolbar`, `Pagination`, `OrderForm`: core embeds (below).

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

- An island's module loads from the store's origin only when its moment comes, once per page however often it appears.
- `context` carries your file base (`assets`), the store's `language` and `currency`, `formatMoney`, `signedIn()`, the cart (`openCart`, `quickAdd(url)`, `addLine({ variantId, quantity?, purchaseOption?, inputs? })` for a SKU without buyer inputs of its own, one-time or under one of your own purchase options, with your own line inputs (`checkout.lineInputs`) by key in `inputs` (the line carries them as `<app id>.<key>`; a key you don't declare, or don't show on that product, or a value your input refuses makes it answer `false`; a `file` input's value is upload ids, which only the store's own upload control on the buy form and at checkout makes, so leave it out of `inputs`), and `onCart(listener)`, which hears `{ count, subtotal }`: the units in the cart, and its lines at the unit prices the store last priced them at (add-ons included) times their quantities, summed in integer minor units as `StorefrontMoney`, before discounts, delivery and tax, never the amount to pay), and `fetchApp(path)`, which reaches your public routes through the storefront proxy (same origin, no CSP host needed).
- An island's `props` are at most 16 KiB of JSON (`STOREFRONT_COMPONENT_LIMITS.islandPropsBytes`). Larger props are left out and the island mounts with `props` undefined; `storefrontShown`, `checkSkinHtml` and `pnpm plugin validate` name it. Load more with `fetchApp`, never by hiding data in extra markup.
- Words come with the markup from the server: an island changes state, not language. Put a word that appears only after a click into a `data-` attribute or a hidden element, written with `t` in the component. `t` itself, imported into an island, brings the currency and number code to every phone.
- Keep links out of an island's `props`. The store checks every link in your markup and keeps it on the page's market path (`/en-in/…`); a URL in props reaches the island unchecked and unrewritten. Put links in the markup the island enhances (an `<a>` it reads) or pass handles. `pnpm plugin validate` warns ("Island props") when a part's default render passes one.
- On a product page, `context.product` gives `state()` and `onChange(listener)`, with or without buyer inputs. The state is `{ variantId, quantity, inputs, purchaseOptions, available, busy, error }`: `inputs` holds the product's answers and every app's line inputs (`<app id>.<key>`), `purchaseOptions` the options the buyer chose (one per app, sorted by id; test for yours with `includes`), `available` means the chosen SKU can be bought now, `busy` that an add or Buy now is running, and `error` why the form refused the last one (`StorefrontProductError`, one of `STOREFRONT_PRODUCT_ERRORS`: `option_required`, `input_invalid`, `unavailable`, `quantity_limit`, `failed`; null otherwise). The list only grows, at its end: treat a code you don't know as `failed`. `option_required` and `input_invalid` go when the buyer gives the option or fixes the field; the others go as soon as the buyer changes the SKU, quantity, an answer or the purchase option. A listener runs after the store has applied the change: the form, its SKU field and the gallery already show it, and `state()` equals the listener's state. Between a click and that moment, `state()` still returns what the page shows. An island reads the choice and cannot change it. `chooseVariant` and `buyVariant` choose and buy in a product_main skin only; from a section or a component, link to the SKU (`${product.url}?variant=${variant.id}`), which opens the page with it chosen. Never press the form's own elements.
- Product suggestions: `context.searchSuggestions(query, { limit?, signal? })` asks the store's own search for product suggestions, as its search palette does, instead of reading a listing page's markup (which another listing skin changes). It is for an island elsewhere on a page (a quick finder in a section), never the header's search: that is the store's live search (`searchForm`, `searchOpener`). It answers `StorefrontSearchSuggestion[]` (`productId`, `title`, `url` on this presence, `image` as `StorefrontImage` or `null`, `price` and `compareAt` as `StorefrontMoney` in the page's market and currency, `priceVaries`, `available`), at most `limit` (1 to `STOREFRONT_SEARCH_SUGGESTIONS_MAX`, 7; default 5), from the same public, cached request the palette makes (one per query, shared with it; the page remembers answers, so a repeated query asks nothing). A query too short to search (one Latin letter) answers `[]` and asks nothing; one Bangla, Han or Hangul grapheme that is a word searches. It rejects when the search fails, and `signal` stops waiting. Debounce keystrokes as the palette does (about 150ms). It is absent from older stores: check `context.searchSuggestions` before you call it. In tests, `fixtureSearchSuggestions(store, query, options?)` (from `@scalius/plugin-sdk/storefront/testing`) gives what each fixture store answers.
- Buyer events: `context.events.on(name, listener, { replay? })` hears what the buyer does on the page ([Buyer events](#buyer-events)), the same events the store's own tags and app pixels hear, and returns the unsubscribe (the host also ends it when the island is removed). `replay: true` first hands you the page's earlier events (`page_viewed` first). Islands never get contact fields (they read `null`) and hear only their own app's `app_event`s. `context.events.publish(name, payload?)` emits your app's own event (`app_event`, `{ app, name, payload }`): a snake_case name and at most 4 KiB of JSON, heard by your islands and your pixel only; it answers `false` when refused or after removal.
- `context.visitorId()` is the store's visitor id for [experiments](#experiments): a random id kept in this browser, only while the buyer allows analytics; `null` otherwise.
- To remember a choice on the buyer's device (inches or centimetres), keep it in `localStorage` under your app's id, inside a `try`: a browser may refuse. Keep only what the buyer chose; an id that follows them is `context.visitorId()`, which waits for their consent.
- Return a cleanup for your listeners, timers and observers. The host cancels pending hydration on removal and mounts again when the element reconnects.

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

Each event is `{ id, name, timestamp, data }`. Money is `{ amountMinor, currency }`; `merchandise` is `{ productId, variantId, title, price }`; a line is `{ merchandise, quantity }`; `checkout` is `{ id, lines, itemCount, total }`. No event carries a line's buyer inputs, a note, a gift message or a tender. Contact fields (email, phone, the address's `name`, `line1`, `line2`) reach a pixel only with the matching protected customer data scope (`read_customer_emails`, `read_customer_phones`, `read_customer_names`, `read_customer_addresses`), and an island never; otherwise they read `null`. The region (locality, admin area, postal code, country) is not protected. Names and fields are only added within an API version.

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

- `consent` is the buyer's cookie choice the pixel needs: `analytics` or `marketing`. Before the buyer allows it the pixel does not exist on the page: no frame, no request, nothing queued. Once allowed, it starts and hears the page's events from the start (`page_viewed` first); withdrawn, it is removed. A store with a pixel app shows the consent banner.
- `events` lists what it hears (all, `app_event` included, when absent); `pixel.on("*", listener)` hears every one of those. `settings` names app settings whose merchant values it gets as `pixel.settings`: never a secret (refused), since they reach every buyer's browser.
- Each event carries `context`: `page` (`url` as origin, path and campaign parameters only, `path`, `title`, `referrer`), `language`, `currency` and `visitorId` (`null` without analytics consent). `pixel.consent` is `{ analytics, marketing, saleOfData }` as the page held it when the pixel started.
- The pixel runs in a hidden sandboxed frame of its own (an opaque origin): it has no access to the page, the store's cookies or storage, or the buyer's session. It reaches only your `storefront.connect` hosts, with `fetch`, `navigator.sendBeacon` or an image; `sendBeacon` outlives a page that is navigating away. Bundle what you need: the frame loads no other script.
- `pnpm plugin pack` builds `src/pixel.ts` into `storefront/pixel.js`: one classic script, at most 64 KiB (`STOREFRONT_COMPONENT_LIMITS.pixelBytes`), sealed with the release. A pixel declared without `src/pixel.ts`, or `src/pixel.ts` without the declaration or without `export default definePixel(…)`, fails pack. Running a pixel is part of the app's storefront grant: a Super Admin approves it.
- Money in an event is `{ amountMinor, currency }` and may be `null`: a product shown without a price (`merchandise.price`), a cart or checkout before its first quote (`total`), a delivery not yet priced (`shipping.cost`). Handle `null` before you read `amountMinor`.
- Contact fields (`contact.email`, `contact.phone`, `address.name`, `address.line1`, `address.line2`) read `null` unless your app holds the matching `read_customer_*` scope.
- Test a pixel with `createPixelTestHarness(app, pixel, { settings?, consent?, visitorId? })` from `@scalius/plugin-sdk/testing`: it starts the pixel only when the consent allows its category, hands it only the settings and events the manifest names, projects contact fields by your scopes, and records each `sendBeacon`, `fetch` and image request in `requests` (`blocked: true` for a host outside `storefront.connect`). `fixtures.buyerEvent(name, data?)` builds any buyer event; `data` merges into the defaults, so `fixtures.buyerEvent("checkout_started", { checkout: { total: null } })` is a checkout before its quote.

  ```ts
  const harness = createPixelTestHarness(app, pixel, { settings: { account_id: "acc_1" } });
  harness.emit(fixtures.buyerEvent("checkout_completed"));
  expect(harness.requests).toMatchObject([{ via: "beacon", url: "https://collect.example.com/e", blocked: false }]);
  ```
- A store without pixel apps loads nothing for them. The [`pixel` example](../examples/pixel) is a complete pixel with its tests.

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

- `experimentVariant(visitorId, experiment, variants)` is deterministic: the same visitor, experiment and variants give the same answer in the island and in your pixel (exported by `@scalius/plugin-sdk/pixel` too), so the pixel attributes each `checkout_completed` (whose `context.visitorId` it gets) to the variant the buyer saw. `variants` lists names (equal weights) or maps names to positive weights, `{ control: 9, test: 1 }`.
- Without analytics consent there is no visitor id, every buyer sees the first variant (the control) and nothing is recorded. Keep the control in your markup so nothing shifts while the island loads.
- The server never sees the visitor id: no per-visitor page variants, no cache split.

## Core embeds

`<scalius-embed kind="…">` hands a spot in your markup back to the store, which renders its own interactive piece there with its own data, rules, words and scripts. The SDK components write the tags. Each render allows its own kinds and counts; any other embed renders nothing.

Place embeds and slots outside your own `<a>`, `<button>` and `<form>`: one inside them renders nothing, because the store's piece holds its own links, buttons and form. A card skin that wraps the whole card in a link loses `product_card.badges` and `product_card.meta`; put the link on the title or image instead. `checkSkinHtml`, `pnpm plugin validate` and `pack` report it. An embed adds no box of its own: in a grid or a flex row wrap each in an element of yours, or its inner parts become the items.

The store adds kinds, module names and error codes over time: `StorefrontEmbedKind`, `StorefrontProductModuleEmbed` and the product error codes are unions read from lists that only grow. Never switch over one exhaustively (a `Record<StorefrontEmbedKind, …>` or a `never` check stops compiling when the list grows); handle the values you know and ignore the rest.

| Kind (SDK) | Where | Renders |
| --- | --- | --- |
| `buy_form` (`<BuyForm title={false} options={false} actions={false} quantity={false} addLabel="…" buyLabel="…" />`) | `product_main` (required, one) | The real buy form |
| `buy_form_part` (`<BuyFormPart name="…" layout="…" />`) | `product_main` (each part once) | One of the buy form's parts, drawn where you place it |
| `gallery` (`<Gallery />`) | `product_main` (one) | The theme's gallery, in step with the chosen variant |
| `reviews`, `recommendations` | `product_main` | The product's reviews and related products. Related products take your column (no band or page gutters of their own) and lay the store's cards out at the merchant's grid density; style them by `[data-recs-part]`: `root`, `title`, `list`, and `data-recs-reason` on the root |
| `product_module` (`<ProductModule name="…" />`) | `product_main` (each name once) | One of the template's product modules, left out from below |
| `filters`, `toolbar`, `pagination` | `listing_main` | The filter form, sort and page size, page links. The toolbar shows at every width and wraps on phones: it is the buyer's only sort |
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

A card that chooses and buys is a `<div>` holding the choice link and the buy buttons side by side. Never put a buy button inside the choice link: a button inside a link is invalid HTML, and keyboard, screen reader and switch users cannot reliably reach either control. The store still binds such markup (the nearest bound control wins a press) but warns once in the log. Write the sold-out word inside each choice control's own text, as above (from one of your text settings, so the store owner words it in their language): `data-availability` styles it, but assistive technology does not read attributes.

- `chooseVariant(variant)` chooses that whole SKU (every option axis at once) through the form, so price, stock, buttons, gallery and `context.product` follow. It needs JavaScript. Put it on an `<a>`: the host makes it a link to the product with that SKU (`?variant=`), which the store's script opens on, so a press before the script has bound the click still lands on the SKU. Without JavaScript the link only opens the same page, where the form's own picker chooses; your buy buttons still buy.
- `buyVariant(variant, "add" | "buy")` goes on a `<button>`. It chooses the SKU, then, once the page shows it, runs the form's own Add to cart or Buy now. Put it beside the SKU's choice link, never inside it. That run uses the form's checks, buyer inputs, purchase options, quantity and one-at-a-time guard. A problem shows inside the form, which takes focus. Without JavaScript the button submits the form with its own SKU.
- The host binds these attributes after it checks your markup; you never write `form=` or a handler. It does so in product_main skins only; elsewhere they do nothing.
- The host owns these attributes on your controls:
  - `data-availability` (`available`, `sold-out`) on both.
  - On a choice: `data-state` (`selected`, `unselected`), plus `aria-current` on a link or `aria-pressed` on a button. The SKU the page opens on (or a `?variant=` link names) is drawn chosen before the first paint; a link that also carries `buyVariant` only chooses. Controls inside `<Deferred>` take the form's state when they enter the page.
  - On a buy button: `type`, `disabled`, `hidden` and `aria-busy`. It is off while its SKU is sold out or the product cannot be bought here, as the form's own buttons are (a `"buy"` button is then gone), busy while it adds, and hidden while the buyer edits a cart line (the form's "Update cart" replaces that line).
- `<BuyForm options={false} />` leaves out the form's option buttons only when your controls cover every SKU that can be bought. Otherwise the store draws them, so no buyer is stuck. Buyer inputs, purchase options, quantity and messages always stay. So does the no-JavaScript picker.
- `<BuyForm actions={false} />` hides the form's own Add to cart and Buy now only when your `buyVariant` buttons (choice links do not count) buy every SKU that can be bought, outside `<Deferred>`. Otherwise the store draws them. The hidden row stays (where the form or an `actions` part has it) and comes back as the edited cart line's one "Update cart" (your buy buttons hide then).
- Enter in a buyer input or the quantity always adds the buyer's own choice, never one of your buy buttons' SKUs, wherever your buttons and the form's are: the store puts a hidden default submit ahead of your markup whenever you bind a buy button.
- `optionsLayout` (`STOREFRONT_BUY_FORM_OPTION_LAYOUTS`) draws the form's option controls as `swatches` (the default: each value's swatch the merchant set in Products, its image or else its colour, with the chosen name written beside the option, and a text button for a value without one; never a colour guessed from the value's name), `buttons` (words only) or `select` (one dropdown per option, sold-out and unavailable values said in their text). Each chooses through the form, so you need no `chooseVariant` controls for these layouts; without JavaScript the form's own picker shows instead.
- `addLabel` and `buyLabel` give the form's buttons your words (60 characters at most, cut between characters as a reader sees them, never inside an emoji or a vowel sign; trimmed), the store's buy bar too; without them the store's own words in the page's language stay. Pass them from a text setting so the merchant words them in their language.
- `<BuyForm quantity={false} />` leaves the quantity stepper out, a placed one too: each add is one unit, and the buyer changes it in the cart.
- `data.product.variants` lists every SKU, up to the catalog's 150.

### Placed offers and kits

A merchant can place other products' SKUs under a product's own offers (a kit, a cross-sold SKU). `data.product.placedOffers` lists them in order, at most 20, each a `StorefrontPlacedOffer`: `productId`, `variantId`, `title`, `url`, `sku`, `options`, `image`, `price`, `compareAt` (a kit's items at their prices, or a plain SKU's regular price while it is on sale; null otherwise), `available`, `availability`, `needsChoices` and `kit`. One that cannot be bought now (out of stock, a draft) is left out. `available` is false while it is out of stock, and for one cash can't pay for (a key, a download, a kit holding one) on a store that takes only cash and holds no live gift card: draw its button off. A SKU of the page's own that is a kit has `variants[].kit`.

A kit (`StorefrontKit`) has `components` (each `title`, `url` or null when its page is not public, `image`, `options`, `quantity`, `delivery` and one unit's `price`), `componentCount`, `unavailableItems`, `price`, `compareAt`, `saving`, `savingPercent` and `availability`. `components` never names an item whose product is a draft, archived or deleted (`unavailableItems` counts them; say "1 item is unavailable"). On a placed offer it lists the kit's first `STOREFRONT_PLACED_KIT_ITEMS_MAX` (6) items: when `componentCount` is more, link `offer.url` for the full list, which the kit's own page carries. `delivery` is a kind (`STOREFRONT_KIT_DELIVERY_KINDS`: `physical`, `service`, `digital_key`, `digital_file`): write the words yourself, and say nothing for a kind you do not know.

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
- `buyOffer(offer, "add" | "buy")` goes on a `<button>`. It adds one unit of the offer's own SKU, at the price and availability the store decides; it never takes the page's options, buyer inputs or quantity. Without JavaScript it posts the offer to its product's buy route. The host owns `type`, `form`, `formaction`, `name`, `value`, `disabled` and `aria-busy`; a button naming an offer the page does not carry stays yours, unbound.
- The store's buy form draws the placed offers itself (an offer row with the contents in a `<details>`), unless your bound `buyOffer` buttons, outside `<Deferred>`, buy every one. Style its rows through `[data-placed-offers]`, each `[data-placed-offer]` (with `data-availability`) and its `[data-offer-part]` (`title`, `options`, `price` with `[data-price-current]` and `[data-price-regular]`, `saving`, `actions`, `choose`), and a kit's contents through `[data-kit-contents]` and its `[data-kit-part]` (`summary`, `items`, `item` with `data-kit-delivery`, `title`, `options`, `quantity`, `delivery`, `unavailable`, `more`, `saving`). The names hold; their nesting may change.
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

The part stays the form's: the store draws it with its own markup, words and `data-buy-part`, ties its fields and buttons to the one form (`form=`), and keeps it current as the buyer chooses (price, option states, stock, the chosen SKU's warranty and photo), with and without JavaScript. Nothing moves in the browser, so there is never a second form or a copied button. The form leaves a placed part out. A part placed twice, or without `<BuyForm />`, renders nothing; `options` renders nothing while `options={false}` is honoured. A refused add says why in `status`; when you place `actions` but not `status`, the message shows right above the placed buttons instead (announced either way).

```tsx fragment
<header class="acme-pdp-head">
  <h1>{product.title}</h1>
  <BuyFormPart name="price" />
</header>
<BuyForm title={false} />
<aside class="acme-pdp-trust"><BuyFormPart name="warranty" /></aside>
```

### Styling the buy form

The form has a public anatomy: style it through these hooks and states only. A test pins them, so their names are permanent; the nesting between them and the classes inside are not, so never depend on those.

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

What the form promises under its buttons (delivery, payment and return: `[data-product-facts="delivery"]`, or how a digital item arrives: `"digital"`) is a list of facts, each with its `[data-fact-part]`: `icon`, `title`, `detail`.

A field's pieces are `[data-buy-field-part="…"]` with the names above. The SDK's `<Price>` writes `[data-price]` (with `data-discounted` while the compare-at is higher), `[data-price-current]` and `[data-price-regular]`, so one rule styles a card's price and the form's.

### Styling the store's phone bar

Under any header that leaves the phone navigation to the store, the store draws its bottom bar (the tabs the theme document chose). Style it through these hooks only: the bar `[data-part="tab-bar"]`, each tab `[data-part="tab"]`, a tab's label `[data-part="tab-label"]` and icon `[data-part="tab-icon"]` (the store's `svg`, or the image your link tab names), the cart tab's count `[data-part="tab-badge"]` (empty when the cart is), the current tab `[data-part="tab"][aria-current]`, and the bar's height `--mobile-tabs-height` (read it to keep your own fixed content above the bar). The names hold; their nesting and anything else inside the bar do not. The bar's older `#mobile-tab-bar` id and `.mobile-tab` class are still in the markup, but they are not promised: move to the hooks above.

The SDK's helpers write the attributes the store's scripts act on, and those names hold too: `data-scalius-when` (`signed-in`, `signed-out`), `data-sticky-header`, `data-menu-drawer`, `data-search-open`, `data-account-link`, `data-color-scheme-toggle`, `data-cart-open`, `data-scalius-cart-count`, `data-card-quick-add`, `data-choose-variant`, `data-buy-variant`, `data-buy-offer` with `data-buy-intent` (`add`, `buy`), `data-header-search`, and an island's `data-island`, `data-hydrate` (`load`, `idle`, `visible`, `interaction`) and `data-props`. The page's scheme is `data-color-scheme` on the root: the server writes the theme's choice (`light`, `dark`, or `system` when the theme follows the device), and a head script settles `system` to `light` or `dark` before the first paint. With scripts off a `system` page keeps `system`, and its dark colours still apply through `prefers-color-scheme`. Select dark pages with `:root[data-color-scheme="dark"]`, and add `@media (prefers-color-scheme: dark) { :root[data-color-scheme="system"] … }` if you style dark without scripts.

Every hook on this page that holds is in the store's sealed list `STOREFRONT_HOST_HOOKS`, by where it is: the buy form, placed offers, kits, related products, the filters wrapper, the sticky buy column, the helpers' attributes and the phone bar. The list only grows.

### The single-page order

`<OrderForm product={settings.product} maxQuantity={5} />` places the store's own order form in your markup: option picker, quantity, name, phone, address. The buyer orders without leaving the page.

- Only a product the section's own settings gave it orders.
- With scripts it shows the delivery charge and total of the chosen place, and one press orders at that total; `submitLabel` words that button. Without scripts, or when the store has something more to ask (terms to accept, a consent box, an app's question, pickup), the press opens the store's review page first.
- It posts to the store's cash-on-delivery pipeline: stock, prices, the delivery quote, checkout functions and the order commit are the store's.
- It renders only for products a form can order (active, in stock, no customization, not a gift card). When the store cannot take the order there, buyers get a link to the product page and the editor's preview says why.
- Restyle it through `.scalius-order-form` and its parts; `--of-radius`, `--of-line` and `--of-focus` change the basics. Its words take the colour of the ground you place it on; its fields keep the page's.

## Value lists you read

Every list of values a skin or a component reads may gain members in any release ([the rule](commerce-hooks.md#value-lists-you-read-are-open)): draw a value you do not know by its list's fallback, never fail on it. The lists you write or declare (slots, skin units, embeds, buy form parts, hydration) are closed: the platform refuses a value outside them, and they only widen.

| List | What it is | A value you do not know |
| --- | --- | --- |
| `STOREFRONT_CARD_FACT_KINDS` | A card's typed facts | skip a fact of a kind you do not know |
| `STOREFRONT_WARRANTY_PROVIDERS` | Who honours a warranty | treat one you do not know as the store's |
| `STOREFRONT_WARRANTY_DURATION_UNITS` | A warranty duration's unit | show `summary` for one you do not know |
| `STOREFRONT_PRODUCT_MEDIA_KINDS` | A gallery item's kind | treat one you do not know as a photo |
| `STOREFRONT_KIT_DELIVERY_KINDS` | How a kit's item reaches the buyer | say nothing for a kind you do not know |
| `STOREFRONT_PRODUCT_ERRORS` | Why the buy form refused an add | treat a code you do not know as `failed` |
| `StorefrontAvailability` | A buyer's availability band | treat an unknown value as `untracked`: show no stock word |
| `StorefrontHeaderData.phoneNavigation.menu` | The phone menu drawer | treat an unknown value as `accordion` |
| `StorefrontHeaderData.page.lead.kind` | The homepage's lead unit | treat a lead of a kind you do not know as none (`null`) |
| `StorefrontBuyerInput.type` | A buyer input's control | leave an input of a type you do not know to the buy form's `inputs` part |
| `StorefrontListingPage.kind` | What a listing lists | treat an unknown value as `collection` |
| `StorefrontListingPage.filters.placement` | Where a listing's filters sit | treat an unknown value as `sidebar` |
| `StorefrontHeroSkinSettings.layout` | The hero's layout | treat an unknown value as `full-bleed` |
| `StorefrontHeroSkinSettings.phoneHeight` | The hero's phone height | treat an unknown value as `screen` |
| `StorefrontUspStripSkinSettings.style` | The strip's style | treat an unknown value as `icons` |
| `StorefrontCategoryTilesSkinSettings.style` | The tiles' style | treat an unknown value as `photo` |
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

The commands from an empty folder to a shop: [Build a theme](themes.md#start) (leave out `--theme` for an app that is not a theme).

### Test helpers

`@scalius/plugin-sdk/storefront/testing` renders through the same batch protocol the store uses, and holds the output to the same rules:

- `renderSection(module, type, settings?, options?)`: a section's HTML. A part that declares `reads` gets its records as `options.objects`: `fixtureObjects(manifest, { questions: [{ question: "Is it cotton?" }] })` makes them as the store hands them over, and refuses a type or field the manifest does not have.
- `renderComponent(module, type, target, settings?, options?)`: a component's HTML at one target. In a product slot it draws over the fixture product page (or `options.data`); on `page` it takes `options.props`. It throws when the component places an embed a component may not place.
- `renderSkin(module, id, target, settings?, data?, options?)`: a skin's HTML over its target's fixture projection (or yours). It throws on every problem `checkSkinHtml` names, and on invalid header markup.
- `mountIsland(island, html, { product?, fetchApp?, context? })`: runs an island on the markup `renderComponent` or `renderSection` gave, with the props the server wrote into it. It answers `{ element, choose, unmount }`: `choose({ variantId })` is the buyer changing the buy form, as `context.product.onChange` hears it; `unmount()` runs the island's cleanup. It needs a document: `npm install --save-dev happy-dom`, and `// @vitest-environment happy-dom` as the test file's first line.
- `renderHeader`, `renderFooter`, `renderProductCard`: `renderSkin` for those units, merging your partial data over the fixture. `renderHeader` also checks duplicate ids, form targets, unsafe action links, sticky markers and island names; pass `{ islands: ["menu"] }` to check names against your manifest.
- `assertHeaderContract(html, { islands })`: the same header checks on your own markup.
- `checkSkinHtml(target, html)`: the problems the store would find in a skin's markup: a missing required embed (it then draws the core unit instead), an embed the target does not allow (it renders nothing), and an island whose props are over 16 KiB (it mounts with none).
- `storefrontShown(html, appId)`: what the store shows of your markup after its output check, and how many elements and attributes it `dropped`. Assert `dropped` is 0. `oversizedProps`, present only then, names the islands whose props are over 16 KiB.
- Fixtures: `fixtureContext`, `fixtureProductCard`, `fixtureProductPage`, `fixtureListingPage`, `fixtureHeaderData`, `fixtureFooterData`, `fixtureSkinData(target)`, `fixtureSectionSkinData(type)` and `fixtureSearchSuggestions(store, query)` (what an island's `context.searchSuggestions` answers in a fixture store). `fixtureSectionSkinData` returns a complete projection matching the sealed `StorefrontSectionSkinSettings[type]` for that section type, filled in as a merchant fills it (a hero's slides, category tiles, banner tiles, questions, words), so a correctly typed section skin passes `validate` and has something to draw; pass an empty list (`fixtureSectionSkinData("hero", { slides: [] })`) to test a skin with nothing to show. The sample and other fixture stores carry such sections; the empty store's are as a merchant adds them, with nothing filled in. `fixtureProductCard()` and `fixtureProductPage()` stay bare (no key specs or specifications); the sample fixture store carries them (`fixtureStore("sample").productPage().product.specifications`, its card's `keySpecs` and `facts`), as the other store does. Optional fields can be added to fixtures as the store gains them, so compare fixture output with `toMatchObject` rather than exact equality.
- Fixture stores: `fixtureStore(name)` for each of `FIXTURE_STORES` (`sample`, `empty`, `other`) gives that store's `context()`, `productCards()`, `image()`, `productPage()` and `skinData(target)`, the data `pnpm plugin preview` renders with. Loop your skin and section tests over all three ([Build a theme](themes.md#test-on-more-than-one-store)).
- Fixture changes, newest first. A snapshot of fixture output moves with these; update it once and check the diff is only this.
  - December 2026 (plugin API 2026-10): the sample store's cards have `swatches` (White, Indigo and one more).
  - December 2026 (plugin API 2026-10): every fixture footer has the merchant's words, `store.tagline`, `store.about` and `store.copyright` (all three on the sample store, a tagline on the other, `null` on the empty one).
  - November 2026 (plugin API 2026-10, wave 3): every fixture product page has `tabs` (the bare page and the sample store's: one "Care" tab; the empty and other stores' none) and `placedOffers` (`[]`; the sample store's shirt has one, a "Summer set" kit of the shirt and a scarf at ৳1,600 instead of ৳2,000), and its media items have `kind` and `video` (the other store's skillet has a video as its second item); every fixture header and footer has the full `routes` (`orders`, `trackOrder`, `inbox`, `warrantyClaims`; the footer's `search`, `cart`, `account` too).
  - November 2026 (plugin API 2026-10): `fixtureSearchSuggestions(store, query, options?)` is new: what `context.searchSuggestions` answers in a fixture store, its product cards whose title holds the query, typed as `StorefrontSearchSuggestion` (the empty store's always `[]`). No existing fixture changed.
  - November 2026 (plugin API 2026-10, before release): `data.store.footerLogo` is the footer logo the merchant set, or `null`; it no longer repeats `logo` when there is none. The fixtures' footer logos were already `null`; a footer skin draws `footerLogo ?? logo` and needs no URL comparison.
  - November 2026 (plugin API 2026-10): every fixture product page's option values have `swatchImage` (`null`, as no fixture value has a swatch image).
  - November 2026 (plugin API 2026-10): every fixture card has `cardFacts` (`[]` on the bare card; the sample store's cards `[{ kind: "delivery", text: "Free delivery" }]`); every fixture product page has `warranties` and each SKU `warrantyId` (`[]` and `null` on the bare product page and the empty store; the sample store's in-stock size names a store warranty, the other store's sizes one brand warranty); fixture listings have `filters` (`{ placement: "sidebar" }`; the other store's `bar`; the empty store's none, as it shows no filters).
  - November 2026 (plugin API 2026-10): `fixtureFooterData()`, the sample store's footer, has two social profiles instead of one: `Facebook` (`facebook`, no icon), then `Our video channel` (`youtube`, with an `icon`), each with `id`, `label` and `icon`. The other store's Instagram profile gained `id`, `label: "Instagram"` and `icon: null`. The empty store still has none.

These are author checks, not proof of visual correctness. Exercise the composed page in a local store too.

### Preview

`pnpm plugin preview <app> [--store sample|empty|other] [--out <html>] [--fixture <json>]` packs the app and writes a static preview with SDK fixtures and the real output check, on three fixture stores by default: a sample shop, an empty new store (no products, categories, menus, logo, policies or contact details) and another shop with its own name, logo, catalogue, brand and currency. `--store` renders one. `pnpm plugin dev <app>` watches, repacks and refreshes it. A view that renders nothing says so, per store. The app's `preview.json` (or the file `--fixture` names) fills what defaults leave out, keyed by view: `section:<type>`, `component:<type>`, `skin:<id>`.

```json
{
  "product": { "fields": { "engraving": true } },
  "settings": { "component:points": { "label": "Points" } },
  "objects": { "component:questions": { "questions": [{ "product": "p1", "question": "Is it cotton?" }] } }
}
```

`product` is merged over the fixture product page. `objects` lists the records a part `reads`, by type, each as its fields. It draws English and runs no island: another language and an island's work are for your tests (`context.store.language`, `mountIsland`). Core embeds appear as placeholders. Your public files (`asset()`) show from the packed files beside the preview.

### The packer

`pnpm plugin pack`:

1. Compiles `src/storefront.tsx` into one minified ES module and checks that its sections, components and skins match the manifest.
2. Renders every section, component (at each target) and skin once with fixture settings and its target's fixture projection, so a module that throws, or a skin that breaks its target's embed rule, fails the pack, not the store.
3. Compiles each island for browsers and checks it default-exports `defineIsland(...)`.
4. Copies the stylesheet (rewriting `url(../public/...)`) and the public files, checking their types by their bytes.
5. Checks the budgets and seals every file's SHA-256 into the bundle. The release signature covers the bundle, so it pins every storefront file; install refuses a package whose files do not match.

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

Noor, a full theme, packs to a 78 KB module, 7 KB of islands and a 68 KB stylesheet (23, 4 and 12 KB compressed).

## Performance

- **One call per app per page.** Every part an app draws on a page (header, footer, every card in a listing, every section) joins one batch. A `product_main` or `listing_main` skin is drawn first, so those pages make one more batch to the app.
- **Memo.** Each isolate keeps rendered output keyed by your release, the job and its context, so a popular page's cards and chrome render once per isolate, not per request.
- **Bounded reads.** Skins and components draw from data the page already has. Section data joins the page's existing batch; a product component's object reads come with the product template's part.
- **Cache.** Rendered pages use the store's dependency-validated page cache. Release files are immutable for a year; an update is a new URL.
- **Fallback.** One failed job fails only itself. A module that cannot load, throws or answers after the 250 ms wall falls back for its whole batch, and that page is never stored in the cache.

## Security

- Drawing on the storefront is its own grant, and every browser host your islands reach is listed. A Super Admin approves both. An update that asks for more waits for approval.
- The render input supplies settings, public page data and context, never buyer sessions or secrets.
- Output passes the store's allowlist. It keeps content, list, table and form elements, `h1`, `video`, an SVG drawing subset, islands, deferred markup and core embeds; classes, `hidden`, `data-*` and `aria-*` attributes; `id`s that start with your app's name (`noor-…` for `scalius.noor`); `style` attributes whose only functions are `var`, `calc`, `min`, `max`, `clamp`, the colour functions (`rgb`, `rgba`, `hsl`, `hsla`, `hwb`, `lab`, `lch`, `oklab`, `oklch`, `color-mix`), the gradients (`linear-`, `radial-` and `conic-gradient` and their `repeating-` forms), the transforms (`translate`, `translateX`, `translateY`, `translate3d`, `rotate`, `scale`, `scaleX`, `scaleY`, `skew`, `skewX`, `skewY`, `matrix`), `cubic-bezier`, `steps`, `minmax`, `repeat` and `fit-content` (`STOREFRONT_STYLE_FUNCTIONS`: a permanent part of the contract, so the list only grows; never a loading function such as `url()` or `image-set()`), without escapes or comments; forms that post to a store path; and schema.org JSON-LD (dropped on `noindex` pages). It drops `<script>`, `<style>` (CSS belongs in the stylesheet), `<iframe>`, `<noscript>`, `<template>` (except as deferred content), `<math>`, SVG animation and `foreignObject`, event handlers, host `data-sx-*` attributes, and every URL that is not a store path, `http(s)`, `mailto`, `tel` or a fragment.
- App components, islands, stylesheets in the page's head and browser hosts never reach a buyer's own page: cart, checkout, the receipt, account, the payment page, order tracking, warranty claims and the gift-card balance. Core chrome renders there, and nothing frames those pages (the cart and checkout, which the theme editor previews, excepted). The one exception runs no code: a header or footer skin with `buyerPages: true`, approved by a Super Admin, draws on the pages where nothing is paid as inert markup (no island, form or field; links only to the store's pages and its own projection's URLs) inside a shadow root in a clipping frame of the store's, styled by the store's own reading of its stylesheet (`storefront/buyer-chrome.css`, written by the pack, checked at upload, served from the store's own path), its popovers drawn as the store's panels ([private pages](private-pages.md#your-header-and-footer-on-the-buyers-own-pages)).
- The app proxy forwards the signed-in buyer only with a navigation or a script's fetch: an image, stylesheet or font request (`Sec-Fetch-Dest`) carries no session on any page, and none from a buyer's own page reaches the app at all.
- Island code is served from the store's origin; CSP `script-src` gains nothing. Browser hosts join `connect-src` and `img-src` only, on pages whose theme uses the app.
- Approved islands are trusted same-origin JavaScript: they can read the page's DOM, including embedded forms, and make requests the browser allows. Activation approval, CSP and server authorization are the boundaries; HTML sanitizing does not sandbox an island.
- Approved apps are trusted same-origin JavaScript. Keeping app code off a buyer's pages does not stop an app script on a public page reading buyer data through same-origin requests (the buyer's JSON routes under `/api`, a fetch of a page, a popup) with the buyer's cookies, as the store's own scripts do. Real containment needs apps on a separate origin; until then, request only the scopes you need and approve apps accordingly.
- Pixels are the one piece of app code on a buyer's own pages, and never as code of the page: each runs in a `sandbox="allow-scripts"` frame with an opaque origin, under its own policy (its two scripts by hash, only your hosts), and hears only the projected buyer events the page sends it, after the buyer's consent. The page's policy gains no host for it, and `storefront/pixel.js` is never served as a file of the store's origin.
- SVG files are served with a sandboxing CSP and `nosniff`.

## Stored themes and versioning

- A theme stores skins under `apps.skins` (`header`, `footer`, `product_card`, `product_main`, `listing_main`) and a core section's own `skin`. Your parts are named `<app id>/<id>`. Stored themes are never reset: a shape change ships an upgrade step, so a template written for an older theme version keeps working.
- Core section types, skin units, `section:<type>` targets and embed kinds are snake_case (theme document v12).
- The component ABI (`STOREFRONT_COMPONENT_ABI`) and the data shapes are part of the contract. They only gain optional fields. A break would come only with a new contract version, and the host would keep drawing bundles packed for the old one for as long as that version is supported ([What we promise](promise.md#versions)).
- A theme publishes with parts of an app that is off, or that its update dropped: the store shows its own design there, or nothing where a section stood, keeps the merchant's words, and lists the parts on the Theme page.
- A store keeps the release of your template it applied, so your next release reaches it as a proposal the merchant reviews: what they never changed takes your new values, what they changed stays theirs unless they choose yours ([Shipping an update to your template](themes.md#shipping-an-update-to-your-template)).
