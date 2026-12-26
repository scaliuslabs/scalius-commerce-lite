# Build a theme

A Scalius theme runs in every store that installs it, and you will never see most of those stores. A store you have never seen has another name, another logo, other products, maybe none yet, and buyers who read Bangla or English. This page is how to build a theme that works there, not only on the store you built it on.

If an AI agent writes your theme, give it this page and your app's `AGENTS.md` (the scaffold writes one).

[Storefront](storefront.md) is the full reference (every extension point, setting type, embed and budget). This page is the path through it and the rules that keep a theme portable.

## Start

```sh
pnpm plugin create acme.studio --theme --dir ~/code/acme-studio   # from a Scalius checkout
cd ~/code/acme-studio && npm install
npm test                                                          # the theme on three fixture stores
npm run validate                                                  # every store check, portability included
npm run preview                                                   # dist/preview.html: a sample, an empty and another store
```

The starter follows every rule on this page: a template, one section, header, footer and product card skins that draw the store's own identity, an island, a stylesheet, neutral placeholder art and tests. It validates with no warning. Change it from there.

### See it in a shop

`preview` shows your markup, with placeholders where the store draws its own buy form, filters and gallery. To design the real pages, run a store from the checkout (`~/scalius` here; it needs [Node and pnpm](https://github.com/scaliuslabs/scalius-commerce-lite#prerequisites)):

```sh
cd ~/scalius && pnpm install && pnpm dev:setup   # once: the database and an admin, about two minutes
pnpm dev                                         # leave it running
cd ~/code/acme-studio && npx scalius-plugin add --scalius ~/scalius
```

1. Sign in at `http://localhost:4323/admin` as `admin@local.scalius.test`, password `amber-lantern-4821` unless you gave your own.
2. Apps, your theme, Review and activate.
3. Online store, Theme, Templates: choose your theme, Switch, Publish theme. `http://localhost:4322` now shows your header.

While you design, run `add` again after a change and reload the page: markup, styles and islands are there in about ten seconds. A changed template (tokens, blocks, homepage sections) waits on the Theme page as an update to put in the draft and publish, as it will for a merchant.

- **The page is empty below your header.** The new store has no products, and a row without products draws nothing. Add some, with photos in the shapes your buyers will have.
- **A `popular` row stays empty** until the store has sold something: give your template a `newest` row too, so that a new store's home is not bare.
- **`pnpm dev` says there is no mailbox.** Go on: only the emails the store sends are lost.

**Which stores can take your theme:** a store with live installs takes the ZIP on its Apps page. Every other store, small capacity included, takes no upload: whoever operates it runs `add` in its checkout and deploys ([Quick start](../README.md#quick-start)).

## The mental model

A theme is an app. Its manifest declares storefront parts and nothing else; there is no backend unless you add one.

| Part | Declare (`storefront.*`) | What it is |
| --- | --- | --- |
| Template | `templates` | A ready-made look: tokens, blocks, which of your skins draw the header, footer, card, product page and listings, and the homepage sections. The merchant applies it once; from then on every value is theirs to edit. |
| Sections | `sections` | New sections the merchant adds in the theme editor, drawn by your module. |
| Skins | `skins` | Your markup for a core unit (header, footer, product card, product page, listing) or a core section, drawn from that unit's projection. A header and footer with `buyerPages: true` also draw on the account, the receipt and order tracking, inert in a shadow root ([private pages](private-pages.md#your-header-and-footer-on-the-buyers-own-pages)). |
| Islands | `islands` | The only JavaScript a buyer's browser runs: small modules that improve markup that already works. |
| Stylesheet | `stylesheet: true` | One CSS file on the store's tokens. |
| Public files | `public/` | Fonts and images you ship with the theme. |

Your module is compiled once, when you pack, and the same code runs in every store. Each part is a pure function of three inputs: the settings the merchant chose, the data the store hands it (the **projection**: `data` in a skin, resolved settings in a section) and the render context (`context.store`: name, logo, language, locale, currency). Anything you write as a literal (a link, a name, a field key, a picture) is the same in every store. Anything that should differ per store comes from those inputs.

| You need | Read it from | Never |
| --- | --- | --- |
| The store's name and logo | `data.store.name`, `data.store.logo` and `data.store.darkLogo` (header and footer), `data.store.footerLogo`, `context.store.name`, `context.store.logo` and `context.store.darkLogo` (every part) | A wordmark, your app's name, the header's markup |
| The merchant's footer words | `data.store.tagline`, `data.store.about` (blank lines separate its paragraphs), `data.store.copyright ?? data.store.name` after © (footer) | Text settings of your own for them: the words would vanish under your theme |
| Social profiles | `data.store.social` (footer): `url`, `label`, `icon`, `network`, `id`, in the merchant's order | Your own profile URLs, icon uploads or artwork settings |
| Specifications, key specs | `product.specifications` (product page), `card.keySpecs` | Comparing a `label`: ask by `key` |
| The store's product modules (spec table, details tabs, content blocks) in your layout | `<ProductModule name="spec_table" />`, `<ProductModule name="description" />` in a product skin | Moving the store's markup with an island |
| Navigation | `data.menu`, `data.categories` (header), `data.menus` (footer) | A link list of your own |
| Core routes | `data.routes` in the header and footer (`home`, `search`, `cart`, `account`, `orders`, `trackOrder`, `inbox`, `warrantyClaims`; footer `newsletter`) | Page paths such as `/about` or `/account/inbox` |
| Products | A `products` or `product` setting, a section's product source, each card's own `url` | `/products/<slug>` |
| A category or collection a template names | A handle: `/categories/@<handle>`, `{ "kind": "category", "handle": "<handle>" }` | `/categories/<slug>`, `/collections/<id>` |
| Fields on a card | `product.fields` (the fields the merchant chose), your own `<app id>.<key>` fields | `custom.*` |
| Pictures | Image settings the merchant fills, your own neutral placeholders | Third-party art |
| Words | `t(context, { en, … })` in every language you ship, and the SDK formatters | Words in one language only |

## The portability rules

`pnpm plugin validate` checks each rule it can detect and says the exact fix. A `✗` is broken on every store but yours; a `!` depends on the store or on your judgement.

### 1. The store's name and logo come from the projection

Every header and footer skin gets `data.store`: `name`, `logo` (`StorefrontImage | null`), `darkLogo` (the logo for dark pages, or `null`), `logoWidth` and, in the footer, `footerLogo` (the footer logo the merchant set, or `null` without one: it never repeats `logo`, so draw `footerLogo ?? logo`), `phone`, `email`, `address` and `social`. Draw the logo when there is one and the name when there is not. When there is a `darkLogo`, draw both and show it instead of `logo` on screens under `:root[data-color-scheme="dark"]` and under `@media (prefers-color-scheme: dark) { :root[data-color-scheme="system"] … }` (the device's setting before or without JavaScript); load both eagerly. On a footer that is dark in both schemes (as Noor's ink footer is), draw the merchant's `footerLogo` as it is when there is one, else `darkLogo`, else `logo` knocked out in white (it may be dark); a footer that follows the page draws `footerLogo ?? logo` on light pages and `darkLogo` (or that logo knocked out) on dark ones.

Wrong: every store that installs the theme shows your wordmark.

```tsx fragment
const Header = () => <header><a href="/" class="logo">GAMING THEME</a></header>;
```

Right:

```tsx fragment
const Header = ({ data }: HeaderProps) => (
  <header>
    <a href={data.routes.home}>
      {data.store.logo ? <Image image={data.store.logo} alt={data.store.name} loading="eager" /> : data.store.name}
    </a>
  </header>
);
```

Social profiles work the same way. A footer's `data.store.social` is the store's own list from Settings -> Store details, in the order the merchant saved it, and only `https` profiles. Each has a `url`, its `id` (stable across edits and reorders), the merchant's `label` exactly as typed (name the link with it), `icon` (the merchant's image from Files, the one the store's own footer draws, or `null`) and `network` (`facebook`, `youtube`, ... from the host, else a whole word of the label; otherwise the label as a slug, or `link`). `network` is an identifier, not words: when the label is blank (or absent on stores older than these fields, which send only `network` and `url`), name the link with the network's own name for a network you know (`Facebook`) and with your own translated word otherwise, never `link`. Draw the icon when there is one and your own glyph for `network` when there is not; draw no social band for `[]`. Do not ship profile URLs, icon uploads or artwork settings of your own: the merchant edits a profile once and every footer follows on its next render.

```tsx fragment
const NAMES: Record<string, string> = { facebook: "Facebook", instagram: "Instagram", youtube: "YouTube" };
<ul>
  {data.store.social.map((link) => (
    <li><a href={link.url} aria-label={link.label || NAMES[link.network] || t(context, { en: "Social", bn: "সোশ্যাল" })} rel="noopener" target="_blank">
      {link.icon ? <Image image={link.icon} alt="" /> : <MyGlyph network={link.network} />}
    </a></li>
  ))}
</ul>
```

The same holds for shop copy in templates and setting defaults. "How to order on Gaming Theme" tells another store's buyers to order from your app. Write copy any store can keep ("How to order"), or leave the text empty for the merchant. Validate renders your header and footer skins for two probe stores and warns when neither the store's name nor its logo appears, and warns when a template or default says your app's name.

### 2. Link by handle or by source, never by a literal product or page path

A product slug, a category slug and a collection id name records in your store. On another store they are dead links.

Wrong: a template section with your catalogue in it.

```json
{ "label": "Xbox", "link": "/categories/xbox", "artwork": "xbox.webp" }
{ "label": "GTA V", "link": "/products/grand-theft-auto-v-premium-edition", "artwork": "gta-wide" }
```

Right: a handle for a category or collection, and a product source for products.

```json
{ "label": "Xbox", "link": "/categories/@xbox" }
{ "id": "console", "type": "product_grid", "version": 1, "settings": { "title": "Xbox", "source": { "kind": "category", "handle": "xbox" } } }
```

How handles resolve:

- Three forms, anywhere in a template's or page preset's sections: a product source `{ "kind": "category" | "collection", "handle": "<handle>" }`, a string `@category:<handle>` or `@collection:<handle>` in an id list (`categoryIds`, `collectionIds`), and a link `/categories/@<handle>` or `/collections/@<handle>` (with an optional `?query` or `#fragment`).
- Write the product source the same way in a core section's `source` and in your own section's or skin's `products` setting. The store writes what that place takes: `{ "kind": "category", "categoryId": "…" }` in a core section, `"category:<id>"` in a `products` setting.
- When the merchant applies the template, the store replaces each handle with its own record. **A section naming a handle the store lacks is left out**, and the rest of the template applies. The apply answer lists each one in `unresolved` (`{ kind, handle, sectionId }`), in the app API's `theme.apply_template` and in the dashboard's template switch. Keep one category per section where you can, so one missing category costs one section, not a row of tiles.
- Categories and collections have handles here. Brands do not: no product source or section setting names a brand.
- Outside the homepage sections (skin values, blocks) a missing handle makes the whole template unusable on that store. Do not put catalogue links there.
- Setting defaults are never resolved: a default `/categories/@xbox` is a dead link everywhere. Leave link defaults empty.

Products have no handle form. Drive every product row from a source (`newest`, `popular`, `on-sale`, a category or collection by handle, or a `products` setting the merchant fills) and link each card to its own `url`. Never pair bundled artwork with a product path: that pairing only exists in your store. If a row may show artwork, let the merchant pick the image, and never render a link for a slot that matched nothing.

Link only to the routes every store has: `/`, `/search` (with any query), `/cart`, `/account` and its pages, `/categories`, `/collections`, `/blog`, `/track-order`, `/compare`, `/gift-card-balance`, `/newsletter`, and your own `/apps/<your app id>/…` pages. Prefer the `data.routes` values where the projection carries them. A page such as `/about`, `/support` or `/free-games` exists only once a merchant makes it. If your look needs pages, say in your listing which pages to create, and let the merchant add them to the menu.

**Header links.** The header gets the merchant's own menu (`data.menu`, edited under Online store, Navigation). Draw it. Ship any link list setting of your own empty, so a new store shows no dead links.

### 3. Never depend on `custom.*` fields

`custom.<key>` is the merchant's own namespace. An app cannot create it, so no other store has your `custom.platform`. A template whose card fields (`blocks.card.fields`) name one applies without it on a store that lacks it; a card or section that reads one draws nothing there.

How an app creates and owns its fields:

1. Declare them in the manifest. Each is named `<app id>.<key>` in a store:

   ```ts
   customFields: [
     { ownerType: "product", key: "platform", name: "Platform", type: "single_line_text", storefrontVisible: true },
   ],
   ```

2. The merchant approves them when they activate the app.
3. Your code writes values with `ctx.customFields.set("product", productId, { platform: "PC" })`, for example from an admin page where the merchant fills them in, or from an event handler. A store has the field's definition from the first value your app writes. Installing alone creates nothing, so a template naming `acme.studio.platform` applies without it until then.
4. Read values on the storefront from `product.fields["acme.studio.platform"]` on cards and `product.fields` on the product page, and draw nothing when the value is missing.

The simplest portable card shows the fields the merchant chose in the theme editor: draw what `product.fields` holds and name none. Validate warns about every `custom.*` reference in your template, settings and compiled module, and about card fields no store is sure to have.

### 4. Expect an empty store and missing data

A store that just installed your theme may have no products, categories, collections, menu, logo, policies, contact details, reviews or brands. A product may have no photo, no price cut, no rating, no brand, no description and no options.

| In the projection | On a new store |
| --- | --- |
| `data.menu`, `data.categories`, footer `data.menus`, `data.policies`, `data.store.social` | `[]` |
| `data.store.logo`, `darkLogo`, `context.store.logo`, `context.store.darkLogo`, `footerLogo`, `phone`, `email`, `address`, `tagline`, `about`, `copyright`, `data.announcement` | `null` |
| A `products` setting, a section's `products.cards`, a listing's `cards` | `[]` |
| An `image` setting | `null` |
| A card's `image`, `hoverImage`, `compareAt`, `rating` | `null` |
| A product page's `media`, `options`, `specifications`; `brand`, `rating` | `[]`; `null` |
| A card's `keySpecs`; a `<ProductModule>` the product has nothing for | `[]`; nothing renders |

Rules:

- A part with nothing to show returns `null`. A section then disappears, and a skin that draws nothing gives way to the store's own unit. Never draw an empty shell, a heading over nothing, or demo content in its place.
- In the theme editor a section that disappears leaves the merchant nothing to press. There (`context.preview`) say what it waits for; buyers still get nothing:

  ```tsx fragment
  if (settings.products.length === 0) {
    return context.preview ? <p class="studio-row">{t(context, { en: "No products from this source yet.", bn: "এই উৎসে এখনো কোনো পণ্য নেই।" })}</p> : null;
  }
  ```

- Guard every nullable value. A skin that throws is replaced by the store's own unit, and a section that throws draws nothing, on every page that uses it.
- Wrong: `<img src={product.image.url} />` throws for a product without a photo. Right: `{product.image ? <Image image={product.image} /> : <img src={asset(context, "placeholder.svg")} alt="" />}`.

`pnpm plugin preview` renders every part on an empty store, and the starter's tests run on it too.

### 5. Ship only artwork you hold the rights to

A theme is copied to every store that installs it, and each merchant then publishes your images on their own site. Ship only pictures you made, or ones whose licence lets you give them to every store that installs your theme.

- Never bundle game covers or key art, console, publisher or platform logos, film stills, brand logos, celebrity photos, another shop's product photos, or stock photos without a redistribution licence.
- Ship neutral placeholders (your own SVG shapes) and give sections `image` settings, so merchants use their own photos. A unit skin may declare up to 8 top-level image settings at no extra read cost.
- Keep each image under 200 KiB (WebP or AVIF, at most 1600px wide). A public file is at most 512 KiB, and all of them 4 MiB and 40 files.

Validate warns about every bundled image over 200 KiB and every file name that suggests a third-party mark. A name proves nothing either way: the licence is yours to check.

### 6. Real buttons and links, and no-JavaScript fallbacks

- A control that goes somewhere is an `<a href>` with a real destination. A control that acts on the page is a `<button>`. Never an `<a href="#">` that only an island makes work.
- On the product page, buying happens only through the store's `<BuyForm />` (required, exactly one), which keeps price, options and stock current. To offer SKUs your own way (cards, a table), put `chooseVariant(variant)` on a link and `buyVariant(variant, "add" | "buy")` on a button: the store binds them to the form, and a buy button works without JavaScript too. Never script clicks on the form's own buttons or read its markup; read `context.product` instead. Style the form through its [`[data-buy-part]` hooks](storefront.md#styling-the-buy-form).
- The card quick add is the one link that acts: `<a {...quickAdd(product)}>` adds a simple product in place when JavaScript runs and opens the product page when it does not.
- Search is the store's: a `GET` form marked `searchForm(data)` with a field `name={data.searchParam}`, which the store makes its live search, or a link marked `searchOpener()`. No suggestion list of your own. A menu that opens is a `<details>` or a `popover`, which open without JavaScript. Forms post to store paths.
- An island improves markup that already works: Escape to close, a carousel's arrows, a countdown. The page must read and work before the island loads and without it. Never put content buyers or crawlers need inside `<Deferred>`.
- An island never moves or reads the store's markup (the header's logo, the spec table, the details tabs). Place a store module with `<ProductModule name="…" />` and read data from the projection or the context. Pass an island what it needs as `props` (16 KiB of JSON at most), not as hidden elements.

Wrong:

```tsx fragment
<Island name="buy"><a href="#" class="add">Add to cart</a></Island>
```

Right:

```tsx fragment
<BuyForm title={false} />                      // on the product page
<button {...buyVariant(variant, "add")}>Add</button>  // a SKU's own button, run by the form
<a {...quickAdd(product)}>Add to cart</a>       // on a card
```

### 7. Every language, and logical CSS

- Every word your theme writes goes through `t(context, { en: "Sold out", bn: "বিক্রি শেষ" })`. English is required; add each language you translate (`bn`, `pt-BR`, …). A store runs in up to 20 languages, and a language you leave out falls back to English.
- The words of your manifest's `storefront` part take the same form, in place: `name`, `description`, a setting's `label`, `help`, option labels, `itemLabel` and text `default`, and every word of a template or page preset (`title: { en: "New arrivals", bn: "নতুন এসেছে" }`). The theme editor shows them in the staff member's language. Applying your template writes its words in the store's language and keeps the others as the theme's translations; the merchant's own translations stay. A link, an id or a choice is not a word and stays one value.
- Format with the SDK: `formatNumber`, `plural`, `formatMoney`, `formatDate`. Money arrives as `StorefrontMoney` (`{ amountMinor, currency, formatted }`); show `formatted` or `<Price />`, never arithmetic on floats.
- Write sides as logical properties so a right-to-left page mirrors without a second stylesheet: `margin-inline-start` (not `margin-left`), `padding-inline`, `inset-inline-start`, `border-inline-end`, `text-align: start`.
- Style on the store's tokens so the merchant's colours and type still apply (`var(--primary)`). The store writes these on every page and keeps each one for good (`STOREFRONT_HOST_CSS_VARIABLES`, sealed: the list only grows):
  <!-- host-css-variables -->
  `--background`, `--foreground`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--primary`, `--primary-foreground`, `--secondary`, `--secondary-foreground`, `--muted`, `--muted-foreground`, `--accent`, `--accent-foreground`, `--destructive`, `--destructive-foreground`, `--border`, `--input`, `--ring`, `--theme-font-body`, `--theme-font-heading`, `--theme-heading-weight`, `--theme-heading-tracking`, `--theme-heading-leading`, `--theme-heading-transform`, `--theme-text-banner`, `--theme-text-page`, `--theme-text-product`, `--theme-text-section`, `--theme-text-price`, `--theme-text-block`, `--theme-text-body`, `--theme-text-small`, `--theme-text-note`, `--radius`, `--theme-card-radius`, `--theme-sheet-radius`, `--theme-button-radius`, `--theme-control-height`, `--theme-container-width`, `--theme-gutter-phone`, `--theme-gutter-tablet`, `--theme-gutter-desktop`, `--theme-grid-gap-phone`, `--theme-grid-gap-desktop`, `--theme-image-ratio`, `--theme-image-fit`, `--theme-header-background`, `--theme-header-foreground`, `--theme-sale`, `--theme-success`, `--theme-warning`, `--theme-rating`, `--theme-surface-border`, `--theme-surface-shadow`, `--theme-float-shadow`, `--theme-duration-fast`, `--theme-duration-base`, `--theme-duration-slow`, `--theme-ease`
  <!-- /host-css-variables -->
  Take each size, corner, shadow and duration from its role and your parts stand beside the store's own as one design: `font-size: var(--theme-text-page)` on the page's own title and nowhere else, `--theme-text-section` on a section's, `--theme-text-block` on a card's or a form's title in `--theme-font-body` (the heading face is never under 20 px; a heading element has the body face until you give it `--theme-font-heading`); `--radius` on fields, `--theme-card-radius` on cards and photos, `--theme-sheet-radius` on what opens over the page, which alone has `--theme-float-shadow`; `--theme-success` for in stock and paid, `--theme-warning` for take care.
  Any other custom property in the store's own CSS is internal and may change in any release; define your own under your app's prefix.
- The tokens already follow the store's colour scheme: on dark pages they hold the theme's dark colours, on every page, private ones included. Don't ship a second palette or your own light/dark switch. For what tokens can't say (a dark logo, an image swap), select on `:root[data-color-scheme="dark"]`; for a switch, put `colorSchemeToggle()` on a native button.
- `data-color-scheme` on `<html>` holds one of three sealed values. The server writes the theme's choice: `light`, `dark`, or `system` when the merchant picked System. Before the first paint the head script settles `system` to `light` or `dark` (the buyer's own choice from the switch first, else the device), and keeps following the device. With scripts off `system` stays, so a `system` page's dark look needs `@media (prefers-color-scheme: dark) { :root[data-color-scheme="system"] … }`. On the buyer's own pages your header and footer sit in a shadow host that carries the same attribute as `<html>`: select `:host([data-color-scheme="dark"])` there.
- Prefix every class with your app's name (`studio-header`); an `id` must start with it.

## Templates

A template sets tokens, blocks, which skins draw the units (`apps.skins`) and the homepage sections; the merchant's brand, menus, pages and other content stay. Write it for one theme document version (`themeVersion`, 16 today); stores upgrade it from there. [Template reference](theme-template.md) lists every token and block key with its values, the default theme's value and whether it still counts when your own skin draws that part; `defineManifest` types the same keys.

The phone bottom bar is yours too: `blocks.mobileNav` as `{ "variant": "bottom-tabs", "settings": { "tabs": [...], "drawer": "accordion" } }` with 3 to 5 tabs in your order. A tab is a store destination, `{ "kind": "home" }` (also `categories`, `offers`, `search`, `compare`, `cart`, `account`), whose page, words and icon are the store's (the Cart tab shows the store's live count), or a link tab: `{ "kind": "link", "label": "News", "icon": { "source": "store", "name": "news" }, "href": "/blog" }`. A label is at most 24 characters and is translated through the document's `translations` like your other words. The icon is one of the store's (`STOREFRONT_MOBILE_TAB_ICONS`) or a file of your own app, `{ "source": "app", "app": "<your app id>", "file": "icons/support.svg" }`, drawn while your app is active; another app's file is refused (`foreign_asset`). `href` is a path of the store, never another site. A save refuses a repeated tab (`params.reason: "tab_repeated"`) and a link that leaves the store (`"tab_link_external"`). Left out, the bar is the store's: Home, Categories, Offers, Account. The bar never shows where the buyer is paying (the cart, checkout, buy now and the payment page). Its look is one set of tokens for every page that shows it, `privatePages.tokens.tabBar` ([The phone tab bar](private-pages.md#the-phone-tab-bar)); a rule of your stylesheet for the same thing wins on public pages, so write none.

A template designs the cart page, the cart drawer and the payment step under `privatePages`: an arrangement of the store's parts, typed tokens for their look, your words and your icons. No script, markup, stylesheet or section of yours runs on those pages; the store draws them from that data and keeps what a buyer must see ([Design the buyer's private pages](private-pages.md)). An arranged payment step (`privatePages.pages.checkout`) replaces `blocks.checkout`. The receipt and the account take their choices in `blocks`. A page you leave out keeps the merchant's.

**Dark pages.** While `colorScheme` is not `light`, or the switch (`colorSchemeToggle`) is on, `darkColors` is required and held to the same readable-text checks. The switch stands in the header (a header skin gets it in its `header.actions` slot) and remembers each buyer's choice on their device. A template that leaves dark off keeps the merchant's own scheme, dark colours and switch when applied; one that shows dark brings its own.

**`pagePaint`** paints behind every page the store draws, the cart, checkout and account too: `{ kind: "color", color }`, `{ kind: "linear", angle, stops }` (`angle` 0 to 359) or `{ kind: "radial", at, stops }` (`at`: `top`, `center`, `bottom`), with palette names (`"primary"`) as colours and two to four `stops`. Dark pages paint it with the dark colours. The store's text (`foreground`, `muted-foreground`, `primary`, `destructive`) must read on every colour it shows (4.5:1), or the theme is refused. Never paint `body` in your stylesheet.

**What the store refuses is what validate refuses.** The store checks a template by applying it to the default theme and running the save check every theme save and publish runs: readable text in every colour set the template shows (its `colors`, and its `darkColors` and `pagePaint` as you wrote them, never remade), helper text apart from the error colour, the private pages (arrangement, tokens, words, icons) and the homepage sections. A template that fails is not offered in the store's template library, and the app's page says why. `validate` runs the same function and prints each refused value with its place in your manifest, the store's words (what is wrong and what is allowed) and its reason when it has one:

```text
✗ Theme templates: storefront.templates[0] (studio).theme.tokens.colors.destructive: destructive on card has contrast 4.28:1; it needs at least 4.5:1. [contrast]
✗ Theme templates: storefront.templates[0] (studio).theme.privatePages.labels.cart.summaryHeading.en: These words sit among the amounts: no digits or currency signs; the store writes every amount. [label_figures]
```

These colour checks (`contrast`, `semantic_color`, `dark_colors_missing`) run when a theme is written (saved, published, installed, applied, validated), never when a stored one is read: a store whose theme a later, stricter check refuses keeps drawing it as saved, and is told only when it saves again. A template that sets blocks but no tokens is checked against the default colours it keeps (`theme (the default theme's tokens.colors…, which this template keeps)`). A merchant's own blocks can still add a pair your palette fails; set the blocks your palette is made for.

```ts fragment
templates: [{
  id: "studio",
  name: "Studio",
  themeVersion: 16,
  theme: {
    apps: { skins: { header: { app: "acme.studio/header", values: {} }, product_card: { app: "acme.studio/card", values: {} } } },
    sections: [
      { id: "studio-new", type: "app", version: 1, settings: { app: "acme.studio/product_row", values: { products: "newest" } } },
      { id: "studio-xbox", type: "product_grid", version: 1, settings: { title: "Xbox", source: { kind: "category", handle: "xbox" } } },
    ],
  },
}],
```

- Header and footer skin values carry no links of your own; the store's menus fill them.
- Card fields: leave `blocks.card.fields` out, or name only your own declared fields.
- Homepage sections are where handles resolve, and where a missing one costs only its section.
- When a merchant applies the template again, a section whose id they already have keeps their values.

### Shipping an update to your template

Stores that applied your template keep it as theirs, and your next release still reaches them. When a store updates your app, the store compares three things: your template as the release the store applied shipped it, the same template in your new release, and the store's theme now. Every part you changed that the merchant never touched is offered as an improvement; every part you both changed is the merchant's choice ("the theme now suggests X; you have Y"). The merchant puts the result in their draft, previews and publishes; nothing reaches buyers before that, and the draft it replaced stays in the theme's history.

You declare nothing extra. What makes an update land well:

- **Set every value your look needs in the first release.** What you set later for the first time is a value the store already has of its own, so the update asks the merchant instead of improving it.
- **A value you leave out is no opinion.** Drop a skin's or your own section's setting from the template and a merchant who changed it keeps theirs, unasked; one who did not gets the setting's default.
- **Add a language any time.** Give your template's words and your settings' defaults another language, and stores on your theme are offered it in one line ("Noor now speaks Bangla: your own words stay"). It fills only sentences the merchant has not translated.
- **Keep section ids.** Homepage sections match by `id`. Rename one and a store that changed it keeps its copy and gets yours as a new section. `scalius-plugin validate --previous <your last release.zip>` warns when a section id changes or a template disappears.
- **Keep what merchants filled in.** A section, a skin or a setting your release no longer has takes their words, pictures and choices out of sight. The same command names each one: `The footer skin "footer" no longer has "ticket_url", which 3.2.0 had: what merchants filled in there is not shown any more.` Keep it, or tell merchants in your release notes where it went.
- **Change what you mean to change.** Tokens, a block's fields, a section's settings and a private page's tokens merge one value at a time. These are each one value, taken whole and only where the merchant left them as you shipped them: a private page's arrangement; a label, with all its languages; an icon; any list (tabs, product modules, a receipt's cards); and an object whose `variant`, `type`, `kind`, `app`, `layout` or `style` changed (its other fields belong to that choice).
- **Keep the template id.** A store matches your release by `<app id>/<template id>`; a new id is a new template.
- **Ship a template that saves.** The merged theme passes the same save check as any theme; a value the check refuses blocks that update in every store that takes it.

## Test on more than one store

`pnpm plugin preview <app>` renders every part on three fixture stores, one after the other in `dist/preview.html`:

| Store | What it has |
| --- | --- |
| `sample` | Acme Store: clothing, a menu, no logo, prices in BDT. |
| `empty` | New Store: no products, categories, menus, logo, policies or contact details; a bare product where a page needs one. |
| `other` | Harbor & Pine: kitchenware, a logo, a different menu and brand, prices in USD. |

`--store empty` renders one. Look at each: your header must show "New Store" on the empty store and the Harbor & Pine logo on the other, and nothing from your own demo catalogue may appear anywhere.

Render on all three in your own tests too. `fixtureStore(name)` gives each store's context, product cards, images and projections:

```ts fragment
import { FIXTURE_STORES, fixtureStore, renderHeader } from "@scalius/plugin-sdk/storefront/testing";
import type { StorefrontHeaderData } from "@scalius/plugin-sdk/storefront";

describe.each(FIXTURE_STORES)("on the %s store", (name) => {
  const store = fixtureStore(name);
  it("draws the store's own logo or name", () => {
    const data = store.skinData("header") as StorefrontHeaderData;
    const html = renderHeader(storefront, "header", {}, data, { context: store.context() });
    expect(html).toContain(data.store.logo ? data.store.logo.url : data.store.name);
  });
});
```

What `pnpm plugin validate` checks for portability:

| Check | Catches | Level |
| --- | --- | --- |
| Catalogue links | `/products/<slug>`, `/categories/<slug>`, `/collections/<id>` in templates, presets and defaults; a handle where no store resolves it | `✗` |
| Page links, Header links | Paths that are not core routes (`/about`, `/support`), another app's pages | `!` |
| Merchant fields | `custom.*` in templates, settings and the compiled module | `!` |
| Template card fields | Card fields no store is sure to have | `!` |
| Store name and logo | Header and footer skins that draw neither; your app's name as shop copy | `!` |
| Claims to buyers | A filled-in customer quote or star rating in a template, a preset or a default | `✗` |
| Claims to buyers | A number of customers or orders, a founding year or a phone number in their words | `!` |
| Product modules | A module your product skin places and your template's `blocks.product.below` leaves out: nothing draws there until the merchant turns it on | `!` |
| Artwork size, Artwork rights | Images over 200 KiB; file names that suggest a third-party mark | `!` |

## Before you release

- [ ] `npm run validate` shows no `✗`, and every `!` is fixed or a choice you can explain.
- [ ] `npm run preview`: on the empty store the header shows "New Store" and parts with nothing to show draw nothing; on the other store the Harbor & Pine logo, menu and USD prices show; nothing from your own store appears on either.
- [ ] You hold the rights to every image for every store that installs the theme.
- [ ] Every control works with JavaScript turned off.
- [ ] In a fresh local store and in one with a full catalogue: apply the template, publish, then browse the home page, a category, a product, search and the cart on a phone and a computer.
- [ ] Your listing says which pages or categories a merchant can create for the full look.
