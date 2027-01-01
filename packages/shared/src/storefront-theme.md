# Storefront theme document

One JSON document describes how the storefront looks: the template and style labels, tokens, brand, one variant per block with its settings, the homepage sections, up to 20 landing pages, the layouts of the product, listing, content page and post, the private pages' design and what `/` shows. The dashboard drafts, previews, publishes and restores it, agents and apps write it through the API, and the storefront and the dashboard resolve it against the store with the same function. This file is the contract for contributors and coding agents; app and theme authors read [Build a theme](../../plugin-sdk/docs/themes.md).

Store identity (name, phone, email, address, social profiles) is not in the theme: the business document (Settings > Store details) owns it.

The code is `packages/shared/src/storefront-theme/*.ts`, re-exported as `@scalius/shared/storefront-theme`:

| File | Holds |
| --- | --- |
| `document.ts`, `version.ts` | The schema and `STOREFRONT_THEME_DOCUMENT_VERSION` |
| `upgrade.ts`, `read-repair.ts` | The read entry point, the upgrade chain and what a read repairs |
| `blocks.ts`, `sections.ts`, `apps.ts` | The registries: block variants, core section types (`STOREFRONT_SECTION_TYPES`), app sections and product blocks |
| `tokens.ts`, `contrast.ts` | Tokens, colour keys, palettes and the AA pairs |
| `fit.ts`, `resolve.ts` | `StoreShape` and `resolveStorefrontTheme(document, storeShape)` |
| `templates.ts`, `template-switch.ts`, `template-update.ts` | The built-in looks, a switch, an app template's update |
| `private-*.ts` | The buyer's private pages: parts, arrangement, tokens, the document field and its compile |
| `layout-shape.ts`, `layouts.ts`, `layout-edits.ts`, `layouts-ready.ts`, `layout-choice.ts`, `layout-sketch.ts` | Layouts: what one is and its schema, reading them, the choice and every edit, the ready-made ones, the one rule of which a thing uses, a layout in a few words for its picture |
| `section-lists.ts` | The one walk over every section list of a document |
| `content.ts`, `home-data.ts`, `pages.ts`, `preview.ts`, `compare.ts` | What a template keeps, what a page reads, the preview bodies, the changes stored with a version |

## Rules

### Content, brand and what `/` shows

- **One draft for the look.** A save writes the draft only, a preview renders it, a publish makes all of it live at once, and a version restores all of it. Header and footer menus have their own publish; the theme only chooses where their links come from (`blocks.navigation`).
- **Announcement and footer words.** The announcement is one line above the header: `text` (160 characters) and an optional `link`. Without words there is none. The footer carries `about` (`STOREFRONT_FOOTER_ABOUT_MAX_LENGTH`; plain text, a blank line between paragraphs); who the shop is and how to reach it come from Business settings.
- **Brand.** `logo`, `darkLogo`, `footerLogo` and `favicon` are media ids; `null` shows the store name in text, or the platform tab icon. `darkLogo` replaces the logo on dark pages. `lightLogo` draws the logo itself in white on dark surfaces while there is no `darkLogo`; it is off until chosen, since a logo with a background would turn into a white box. A theme or start that is chosen, and a logo that is uploaded, bring a header the logo is seen on (3:1): the theme's own tone, else the page's, else another; a dark tone the merchant sets himself turns `lightLogo` on when the logo needs it (`logo-on-header.ts`, from the pixels the dashboard reads). A stored theme never changes by itself. `logoWidth` is 80 to 240 px on computers; phones cap it at 160 px.
- **Saves check what the document names.** A save rejects a media id that is not a ready or trashed image in Files, and a product home mode whose product is gone or in trash, each with its document path. A link is a same-store path, a `?query`, a `#fragment` or an https URL. Files refuses to delete an image the published theme or the draft still shows.
- **What `/` shows.** `pages.homeMode` is `sections`, or `product` with a `productId` (`null`: the store's newest product). While that product is public, `/` answers 302 to its page, which keeps its canonical URL and never redirects back. When it stops being public, `/` shows the sections.
- **The template is a label.** Nothing reads `template` or `start` for behaviour: every behaviour is a block variant, a setting or a token, so blocks from any template mix freely. A choice with no renderer is removed.
- **Per-resource layouts.** A product, category, collection, brand, page or post may name a layout of its own, and a category one for the products below it ([Layouts](#layouts)). The store's header, footer, tokens and card stay.
- **Strict writes, tolerant reads.** A write accepts only the current version, known keys and valid settings. A stored read upgrades and repairs ([Compatibility](#compatibility)), and the storefront reads what the API sends the same way, so either Worker may run a release ahead. A document that cannot be read fails closed: the dashboard says so and the storefront renders the default theme.

### Tokens, cards and contrast

- **Tokens are global; blocks choose structure.** A variant never carries its own colour, type size, corner or shadow ([The design system](#the-design-system)).
- **Colour scheme.** `colorScheme` is `light`, `dark` or `system` (the buyer's device), on every page, private ones included. `colorSchemeToggle` adds a switch to the header, kept on the buyer's device. While dark can show, the document must carry `darkColors`, held to the same checks as `colors`; the dashboard makes them once (`storefrontDarkPalette`) and nothing derives them at render. An inline head script settles `<html data-color-scheme>` before the first paint, so the HTML and its caches never vary. Dark colours paint on screens only: a printed page keeps the light ones.
- **Readable text.** Every pair in `STOREFRONT_THEME_TEXT_PAIRS`, plus the `contrastPairs` a chosen variant adds, must reach WCAG AA (4.5:1), or the write is rejected. The header roles follow `headerTone`: `dark` takes the darker of ink and page, `brand` the action colour. `muted-foreground` must also be near-neutral (Lab chroma 25 or less) and at least 40 CIE76 units from `destructive`, so helper text never looks like an error.
- **Cards.** One card per store (`blocks.card`: its shape, words, line, price and button). Its photo frame, corners and ground and how many stand in a row are tokens (`imageRatio`, `photoFit`, `photoGround`, `radius`, `across`, `gap`), its type the system's.
  - `line`, the one line under the name: `none`, `facts` (up to three key facts, the same three on every card of a list), `pack`, `brand`, `colours` or `words` (the first of the description). A product without it has none.
  - `action`: `none` (the card is one link) or `add`, a round button on the photo that puts one into the cart and then holds the number that lies there. Goods that need a choice first open their page.
  - `blocks.card.fields` names up to three storefront-visible product custom fields (`custom.care`, `vendor.app.points`), read with the cards in one statement only when used.
  - One discount mark: the sale badge on the photo (or Sold out), never repeated in the body.
  - Card data joins the page's existing batch, so no page gains a D1 round trip. A card never shows an original upload that has no renditions, nor an empty picture sign: its frame carries the product's name.

### Fit and store shape

A block variant, a product module and a section may declare `requires` (conditions over the `StoreShape`); a block variant then names a `fallback`. A module or section without its data is left out. `resolved.fallbacks` says what changed and which conditions failed, so the dashboard can say why. What follows from the shop's goods and categories (how categories are browsed, which filters show) is no choice and has no condition: the storefront reads it from the goods.

The API reads the shape in one bounded statement in the storefront layout batch (`packages/core/src/modules/storefront/store-shape.ts`). Counts stop at 1,000 rows, and a fact counts only what a buyer can reach: a public product is a row of `product_buyer_state` with `is_public`.

| Fact | Meaning |
|---|---|
| `topCategoryCount` | Published root categories with a public product in their published subtree |
| `categoryDepth` | 1 plus the deepest level where a category with every ancestor published holds a public product (0 to 4) |
| `categoryGroups` | The most second-level categories with two or more published children under one root |
| `brandCount` | Published brands with a public product |
| `hasKeySpecs` | A live `key_spec` attribute has a value on a public product |
| `hasReviews` | Reviews are on and one is published |
| `hasDigitalLines` | A live digital SKU of an active product |
| `hasEmiPlans` | The `emi` settings document is on and has a plan |
| `hasContentBlocks` | A public product has a block the product page renders (`STOREFRONT_RENDERED_CONTENT_BLOCK_TYPES`, outside the description tabs) |

`productCount`, `skuCount`, `hasCollections`, `hasDeliveryMethods` and the header menu counts complete it.

### Navigation

`blocks.header` is one of four arrangements (`inline-nav`, `search-first`, `centered-logo`, `two-rows`) with four choices: `talk`, how a buyer reaches the shop from it (`none`, `ask`: one button, WhatsApp, else a call; `call`: the number), `over` (clear over the first photo of a page that begins with one, solid from the first scroll on), `menu` (how categories open on a computer: `list`, `panel`, `side`) and `phoneMenu` (`words`, `large`, `pictures`). `blocks.mobileNav` is the menu sheet alone (`menu`) or the sheet and a bar of three to five tabs (`bottom-tabs`).

`blocks.navigation.source` says what the menus list: `auto` (the merchant's own links, then the categories that hold goods, each once), `menu` (his header menu alone; while it holds nothing, `auto`) or `none` (the whole shop is one page). How the categories are browsed is no choice: it follows their number and depth (`apps/storefront/src/components/header/header-model.ts`).

### Listing

One listing block serves category, collection, brand and search pages.

- **Layout.** `pictures` (the theme's grid), `rows` (the photo beside the words) or `overview` (a category of categories: its children as pictures, then a row of goods of each). Beside it: `filters` (`left`, `drawer`, `above`), `head` (`words`, `photo`, `half`), `groups`, how subcategories stand (`pills`, `pictures`, `words`) and `more`, how the next products come (`button`, `numbers`, `scroll`). The goods never change any of them.
- **Filters** stand at the `left` of the goods on a computer or in one row `above` them; a phone has one sheet either way. Which filters show, and in which order, follows the goods. A facet has at most `STOREFRONT_FILTER_VALUES_IN_HTML` values in the HTML; "See more" fetches the rest.
- **Small catalogues.** A store, or a listing, with fewer than `STOREFRONT_FILTER_MIN_RESULTS` goods shows no filters. Past that a listing shows them when a facet or the price has two values, or the buyer already refined.
- **What is only read** (the description, the merchant's guide) stands under the goods, and every page of a long listing is a link (`?page=n`) first.

### Product page

`blocks.product` is the page template for every product.

- **Choices.** Each is one row of pictures in the Design tab and free to combine with every other (`product-layouts.ts`): `photos`, `width`, `phonePhotos`, `optionWords`, `optionColours`, `facts`, `details`, `detailsAt`, `buttons`, `buyNow`, `amount`, `sum` and `bar`. One page draws all of them from the same parts ([printed for app authors](../../plugin-sdk/docs/theme-template.md#product-page)). **Nothing depends on the goods:** two options or a hundred look the same (from the fourth row on, "Show all" opens the rest), and a product with too little for a choice simply has a shorter page.
- **Lines under the buttons.** `emi` (only with EMI plans) and `whatsapp` (only with a number).
- **Modules.** `below` lists what stands under the buying part, in order (`STOREFRONT_PRODUCT_MODULES`). Each renders only when this product has its data, from reads the page already makes. All but the shelves are rows of one pattern that open and close. `sections` is the place of the merchant's sections after the product; without it they stand at the page's end. `spec_table` never shows a brand as a row. `reviews` shows nothing before the first review. `recently_viewed` is this browser's own list and shows nothing without JavaScript. The key facts and the warranty belong to the buying part.
- **App blocks.** `blocks.product.apps` lists up to 10 blocks that installed apps draw (`{ id, app, values }`), in the buy box or after the modules, as the app declares.

### Layouts

A layout is what one kind of page looks like: its fixed part and the sections before and after it. The kinds are `STOREFRONT_PAGE_TEMPLATES`.

| Where a layout stands | What it is |
| --- | --- |
| `blocks.<kind>`, `pages.templates.<kind>`, `apps.skins.<unit>` | The kind's default |
| `layouts-ready.ts` | The ready-made ones: data, under one id in every theme, stating only what they change of the default, so they keep the sections around it too. To add one, add an entry |
| `layouts.<id>` | The merchant's own, whole; a ready-made one he changed, under its id; those an app's theme brought, marked `from` until he changes one |
| `removedLayouts.<id>` | Removed while things still named it, and what those use instead. No row is rewritten, so a publish, an undo and a restored version change both together |

- **Which one a thing uses** is decided by one rule (`chooseStorefrontLayout`), asked by the shop, the API and the previews with the document (`resolveStorefrontLayout`) and by the dashboard's forms with the list they read: the thing's own choice; for a product then the nearest category that names one; then the default. Nothing picks one by itself. `"default"` as a choice is the theme's own, whatever a category says. An id nobody holds is passed over.
- **A page draws the document as its layout sees it** (`storefrontThemeWithLayout`: the layout in the default's place), so no renderer, skin, preview or editor panel knows of layouts. `storefrontThemeFromLayoutView` takes an edited view back.
- **The app design** of a layout: `skin` absent is the theme's own, `null` the store's, a value that design with its own settings. A ready-made layout is always the store's, in the theme's colours: an app's design has one arrangement, and the merchant chose another. A layout keeps no design of a theme the store left.
- **Cost.** A named layout is in the theme the page already has; its sections cost one read when it has some. A product's categories are read with the product (`cl:<category id>`).
- **Preview.** Under a live preview, `?_layout=<id>` on any page draws that layout whatever the thing uses; on a buyer's page it says nothing.

### Private pages

A theme designs the buyer's own pages as data: no markup, stylesheet, section or app code runs there. `PRIVATE_PAGES` (`private-anatomy.ts`) registers each page's named host parts; the authors' guide is [Private pages](../../plugin-sdk/docs/private-pages.md).

| Page | What a theme sets |
| --- | --- |
| Cart page, payment step | An arrangement (a frame, a tree of host layouts, parts with their variants, and the apps' targets) and a look (typed tokens) |
| Cart drawer | An arrangement. It opens over public pages: its look is the public stylesheet's, and a token is refused (`unknown_style`) |
| Receipt, account | A look, and a few closed choices in `blocks.receipt` and `blocks.account` |
| Phone tab bar | A look (`privatePages.tokens.tabBar`); its tabs are `blocks.mobileNav` |

- `privatePages` also holds the words for a closed set of host labels, the theme's own files for a closed set of icons, and where the store's light or dark switch and language forms sit (`controls`).
- An arranged payment step replaces `blocks.checkout`, which is otherwise a choice of where the totals sit and whether the payment methods are rows or tiles.
- Every arrangement holds each mandatory part, and every target exactly once. A read of an arrangement checked against an older anatomy fills a newly mandatory part in at its default place.
- A save or publish checks arrangements, tokens (every pair of the colour table, per palette buyers see) and words, refuses a problem with its `reason`, and stores `compiled`: the host's token CSS. A page draws from that with no read of its own. A page with a token entry is in **token mode**, where every colour comes from the checked table.
- An arrangement equal to the default draws the page as without one, apart from the `data-part`, `data-private` and `data-layout` hooks.
- The editor previews the cart itself and the checkout, receipt and account on sample pages (`/theme-preview/sample/<page>`): fixed sample orders, never a buyer's.

#### Register another private page

1. **Declare** a `PrivatePageSpec` in `private-anatomy.ts` (its type documents every field) and add it to `PRIVATE_PAGES`. Its default `layout` is today's page, holding every mandatory part and target exactly once. The document schema and the checks follow from it.
2. **Word** every new label variant and part variant in English and Bangla (`apps/storefront/src/lib/private-pages/labels.ts`).
3. **Draw** it through a layout component like `apps/storefront/src/components/cart/CartPageLayout.astro`: the page hands its parts in as slots, and the component draws `plan.layout`, each part only when the arrangement names it, with the hooks the spec names. Hand the plan (`privatePagePlan`) and the compiled look (`privateStyle`) to the Layout. Every palette class the page draws needs its cell in `PRIVATE_TOKEN_MODE_CLASSES` (`private-tokens.ts`).
4. **Upgrade what it replaces.** Where closed choices drew the page, bump the document version and add the step that turns each choice into the arrangement that draws the same page.
5. **Pin it.** Raise `PRIVATE_ANATOMY_VERSION` when a mandatory part or target changes and `PRIVATE_CHECKER_VERSION` when what the compile writes changes. Run `pnpm generate:sdk`. Add the page and its states to the fixture gallery (`apps/storefront/src/gallery/entries.ts`) and to the authors' guide.
6. **Gate it** in `apps/storefront/test-support/private-pages.properties.browser.mjs`: its mandatory selectors, lead parts and states, and a mutation (`private-pages.mutations.mjs`) that proves each new check.

### Sections, landing pages and apps

- **Registry.** Each `type` is an entry in `STOREFRONT_SECTION_REGISTRY` with its own `version` and strict settings; an app's section has type `app` (`settings.app` is `<plugin id>/<type>`). Sections are optional, repeatable and reorderable, at most 24 a page, with unique ids. A hidden one (`hidden: true`) stays saved and media-validated but makes no public reads; a block item inside a section hides the same way. An app section that is gone or inactive renders nothing.
- **An empty list means automatic, never hidden.** Category tiles without a pick are the main categories; a collections section without a collection that has products shows the newest products; a footer without menus lists the main categories, order tracking and the published policies. Whoever wants none hides the section. A hero is the merchant's own photos: without a slide it shows nothing, but an app's design of it gets the newest products. A section with nothing to show renders nothing, with no placeholder, and `storefrontSectionNeedsContent` flags one whose own settings leave nothing to show.
- **Hero slides.** At most 10, each with a computer image, an optional `phoneImage`, a focal point for each, alt text and an optional link; the button shows only with a link. A slide may name a `product` (at most 10 a page, `STOREFRONT_PAGE_SLIDE_PRODUCTS_LIMIT`): the hero draws its price and fills the slide's blank heading and link, and a price change redraws the page. A product that is not public draws the slide as the merchant made it. `layout` is `strip` (low, inside the page's margins), `cover` (edge to edge) or `beside` (the photo and its words next to each other).
- **Newsletter.** The form asks for the phone always and the email as `optional`, `required` or `hidden`, and works without JavaScript.
- **Specifications.** Labelled `rows`, blank ones omitted. Connect `rows.0.value` to `resource.cf.<namespace>.<key>` to use the current product's custom field.
- **Words around a heading.** `STOREFRONT_SECTION_WORDS` names, per type, `eyebrow`, `text`, `cta` and `heading`. On a product section an absent `cta` is the store's own link ("Shop all") and `null` is none. Small words without a heading are the heading (`storefrontSectionHeaded`).
- **Section style.** Every section, an app's too, takes one optional `style` (`section-style.ts`: colours by role, a picture behind it, width, space, screens), drawn around it by `SectionFrame.astro`.
- **Home data.** `homeSectionRequests(home, homeMode)` derives what the page reads, so callers never name reads. The limits (`home-data.ts`) are 8 product lists of 60, 40 images, 24 category tiles, 8 collections, 4 deal promotions and 24 app sections. A preview reads the draft's sections on a private, never-cached route.
- **Landing pages.** At most 20, at `/pages/<slug>`. A handle is one lowercase segment that is not a reserved route and not `pages`. Each has a `title` (120), a `description` (320) and its own sections. `noIndex` keeps it public with `noindex,follow` and out of the sitemap; `excludeFromSitemap` only leaves it out of the sitemap.
- **Page templates.** `pages.templates` gives the product, listing, content page and post their own sections around a fixed part: with that kind's block (`blocks.product`, `.listing`, `.page`, `.post`) its default layout. The fixed part keeps (`main` is its place), which can move but is never removed. A template costs a read only when it has sections, the theme connects an object source, or an app component on the product page declares object `reads`. Search has none. A private page takes no sections: a save naming `pages.templates.cart` with some is refused (`private_page_template`), and a stored one is dropped when read.
- **App parts.** An app adds component sections, product blocks and **skins**, its markup for a core-owned unit ([Skins](../../plugin-sdk/docs/storefront.md#skins)). `apps.skins` maps `header`, `footer`, `product_card`, `product_main` and `listing_main` to `{ app: "<plugin id>/<skin id>", values }`; a core section placement takes its own `skin`. A skin whose app is gone, inactive, not approved, failing or drawing nothing leaves the unit to core.
- **Dynamic sources** live beside a placement's literal settings as `bindings: { "heading": { "source": "resource.cf.custom.subtitle" } }` (20 per placement). `bindings.ts` owns parsing and safe resolution; a missing source, or a value outside the setting's schema, keeps the literal. One page connects at most four object types, its `objects` sections and the global blocks' sources included; a save refuses more (`binding_object_types`). The writer checks that definitions are live and public before saving or publishing.
- **AI drafts.** A section with `aiDraft: true` came from an AI and nobody opened it yet. It renders like any section; opening it removes the mark, and the publish summary warns about marked ones without blocking.

## Draft, preview, publish and versions

The service is `packages/core/src/modules/settings/site-settings.service.ts`. The rows are `theme_settings` (live), `theme_settings_drafts` (the one shared draft) and `theme_settings_versions` (immutable published versions).

- **Every write is one guarded batch.** Save, page edit, restore, discard and publish each carry the revisions they read; a stale one answers 409. The draft revision only grows.
- **Publish is the one way anything goes live.** One batch writes the live row, a version row and the rebased draft, and prunes history to the newest 20 versions.
- **Restore, discard and a template switch replace the draft only,** and first keep the draft they replace as a restore point (`theme_restore_points`, the newest 10), so each can be undone.
- **Version rows** hold at most 20 typed changes and a note of at most 500 characters. A document is at most 512 KiB.
- **Missing images.** A version that names images deleted from Files since is refused with `theme_version_images_missing`. Restoring it with `withoutMissingImages` leaves out the slides, cards and tiles that showed one and empties single images.
- **Preview.** `POST /api/v1/admin/settings/theme/preview-session` mints a one-time code (5 minutes) for the saved draft or one version. The storefront exchanges it for a token in an HttpOnly cookie (30 minutes) beside its own signature over the token, the store's origin and the expiry: a forged, foreign or expired cookie gets the shared page. Every preview read resolves the draft or version as it is then. Preview needs a valid HTTPS storefront address (Settings > Store details > Web addresses).
- **Permissions.** Reads need `settings.general.view`, writes `settings.general.edit`. Staff with view only open the editor read-only.

## Editor

Online store > Theme shows the current theme with Customize, Preview and Publish, and asks "What do you sell?": each answer is a picture of the merchant's own home page as that start would draw it (`POST /theme-preview/look`), and one is suggested from the names of the store's categories and goods (`start-suggestion.ts`). The editor is at `/admin/online-store/theme/editor`; its code is in `apps/admin-v2/src/components/admin/online-store/theme-editor/`.

- **The canvas is never empty.** Every page is a frame of its own, stacked in one place. The next page is drawn under the shown one and comes up in one frame once its fonts and first photos are there; a few pages stay alive, and the likely ones are drawn ahead (`use-preview.ts`). While the first page is on its way the canvas shows the last picture of it, kept in the browser by the preview itself, or its structure.
- **Layouts.** The editor works on the document as the open layout's pages see it (`pageView`, `editPageView` in `editor-pages.ts`), so no panel knows of layouts. The canvas asks the store for that layout by the address (`storefrontLayoutPreviewPath`).
- **The canvas never moves.** The frame's box depends only on the canvas size, the device, the width and the zoom, never on selecting, hovering, saving or opening a panel. A click selects and never scrolls.
- **Saving.** Edits autosave 800 ms after the last one, against the draft revision. An invalid field holds back only its own part (`saveable-draft.ts`), and the status says what is held. Undo and redo survive autosave. A conflict keeps the edits and names who saved; reload or overwrite.
- **Generated forms.** Settings forms come from the registry's zod schemas (`schema-form/`). A block list is edited as rows of the tree, never inside its section's form. A new setting needs a label in `apps/admin-v2/src/i18n/theme-settings.ts` (English and Bangla) and no form code.
- **Design tab.** One list holds every choice made by pressing a picture: where it stands in the document, its values and its group (`apps/admin-v2/src/components/admin/online-store/theme-looks/design-settings.ts`). The tab, a part pressed in the preview and the check that no two choices look alike read it. A look pressed there (`storefrontThemeInLook`) leaves the homepage's sections in place; on the Themes page it is a template switch. The shop's own six colours each write every token of their role and show the readable-text problems they cause.
- **Languages.** The editor edits the theme's words in the default language. Their translations are written through the API (`draft_save`), and a preview shows the source words.

### Live preview

The editor shows each edit in the frame before it is saved, without a page load:

| Edit | What the frame does |
|---|---|
| A colour or other token | Sets the CSS custom properties, the body's attributes and the grid's rules at once (`paint.ts`, the storefront's own functions), then repaints from `POST /theme-preview/paint` |
| Typing in a text setting | Replaces the text in place, then draws the section again |
| A section's own style | Styles the frame around it at once, then draws the section |
| Move or hide a section | Moves or hides the rendered units in the page at once |
| Any other section setting, or a new section | Draws that section, or the page's regions, from `POST /theme-preview/render` |
| Header, menus, footer, announcement, card settings, logo, a page's fixed part, app designs, translations | Saves at once, then draws the page again under the shown one, at the same place |

- The message contract is `@scalius/shared/theme-editor-bridge`; the storefront side is `apps/storefront/src/lib/theme-preview-bridge.ts`. Both sides check the other's exact origin and window. The page acknowledges every command, and the editor sends an unacknowledged one again, so no edit is lost.
- The preview routes accept a same-origin JSON body only with a valid preview cookie, answer `no-store` and never enter a cache, so the buyer caches never see draft data.
- `pnpm test:editor` tries all of it in a real browser on a slow line: every page, panel and view, how long each change takes, that nothing jumps or is cut off, and that every control has a reason in its list.
- Only a preview page carries the editor marks, the bridge and a `frame-ancestors` that names the dashboard. A buyer's page is byte-identical with or without the editor.

### Draft with AI

The store has no built-in AI and keeps no model key: an installed app provides the AI port (`@scalius/shared/plugins/providers`, kind `ai`) with the store's own key. `POST /theme/ai-draft` sends the section types' settings schemas and checks every returned section against them, so an invalid one never reaches the draft. Accepted sections arrive as unsaved edits marked `aiDraft`. Core calls the port only through `generateStructured` (`packages/core/src/integrations/ai-generate.ts`): one attempt, 30 s, an answer of at most 256 KB, and logs that never hold the prompt or the answer. Without an AI app the dialog says how to get one, or how to connect an agent, which drafts with `draft_sections`.

## API and agents

The routes are in `apps/api/src/routes/admin/settings/site.ts` and `theme-builder.ts` under `/api/v1/admin/settings/theme/` (operation ids `dashboard.theme.*`). Commands answer revision receipts only. Publishing is its own operation and takes the exact saved draft revision; apps never publish. In the OpenAPI contract, write a nullable use of a named schema as `z.union([Named, z.null()])`: `.nullable()` would make the component itself nullable.

## Switching themes

`dashboard.theme.template_switch` (and the app API's `theme.apply_template` for an app's own template) switches the shared draft (`template-switch.ts`). One guarded batch writes the draft, keeps the draft it replaces as a restore point and remembers it as the design of the template it leaves (`theme_template_designs`, the newest 16; not one the merchant made nothing of). The template a document is on is `apps.template`, else `template`.

- **What stays the merchant's:** the brand, the colour scheme (scheme, dark colours, the switch; a template that shows dark colours brings its own), the home mode, landing pages, page templates, his layouts, translations, the announcement and footer words where the new variants carry them, and skins the merchant chose on units the new template does not skin.
- **The homepage is a choice** (`home`): `remembered`, `keep` (the merchant's sections as they stand, in the new look) or `new`. Left out, `storefrontSwitchHomes` decides: the design he made there, else his own homepage once he wrote on it or added to it, else the template's.
- **A remembered design comes back whole** when the store left that template before (and no other `start` is named): its sections, tokens, blocks and skins, with the store's content now. Images deleted from Files since are left out.
- **On the template's homepage content follows its type.** Each of the template's sections pairs with the merchant's section of the same kind (same id first, then page order) and takes the content the merchant filled in (`STOREFRONT_SECTION_CONTENT_KEYS`); what they left empty stays the template's. A section nothing pairs with stays after the template's, hidden and marked `keptFrom`. Not carried: a section of the old template the merchant never changed, one already kept from an earlier switch, and any past the 24-section limit.
- **The same template restyles:** it applies its look again with the merchant's content and keeps their added sections as they are.
- Switching a block variant, and a fit fallback, keeps the settings both variants declare.

## Template updates

An app's new release reaches a store already on one of its templates as a proposal, never silently: a three-way merge of BASE (the template as the release the draft stands on declared it), THEIRS (the same template in the installed release) and MINE (the draft). `template-update.ts` states what is compared and how parts are matched.

- **A leaf the author changed and the merchant did not** is an improvement, taken by default. One both changed, a section the merchant removed that the update edits, or one the update drops that the merchant changed is a conflict: MINE stays unless the merchant takes THEIRS.
- **A document names the release it stands on** (`apps.templateRelease`, a fingerprint of the declaration), so the live theme, a draft, a restore point and a remembered design may each stand on another. The declarations are kept per template and release (`theme_template_releases`), written at an apply, when an update is taken, and before an app update replaces a manifest a theme in use stands on. A document that names none stands on the newest kept; with none kept it is taken to be on the installed release. Comparing with that one makes every difference the merchant's choice.
- **Taking it** (`dashboard.theme.template_update_get` and `_apply`) writes the draft and keeps the draft it replaces as a restore point. The result always saves: `takeStorefrontTemplateUpdate` leaves out the items the save check refuses and names them (`leftOut`). The proposal's digest guards the apply.

## Templates

`templates.ts` holds each theme's data: a combination of tokens and block choices, never a behaviour of its own. Four themes are four shops one tells apart at a glance; a start (`starts.ts`) is a ready look over one of them, and `sells` says for which shop. Their names and words stand there in English and Bangla. Two looks that stand the same are refused (`looks.test.ts`). Each ready palette has light and dark colours, both drawn by hand.

| Theme | The shop | Looks |
|---|---|---|
| `bazaar` (`DEFAULT_STOREFRONT_THEME`) | many products and offers, found by search, facts and price | `bazaar`, `fresh`, `shelf` |
| `studio` | large photos from edge to edge, few words | `studio`, `street`, `atelier` |
| `nest` | warm and calm: home, care, food, gifts | `nest`, `glow`, `pantry` |
| `volt` | dark and clear: tech, sport, games, one strong product | `volt`, `day`, `arcade` |

Two cards must fit a 360 px phone. Templates ship the story, highlights, quotes and FAQ sections empty, so they stay hidden until the merchant fills them in.

## Compatibility

A stored theme is never reset: an older document is upgraded when it is read, and nothing is written on read; the next save stores the current version.

- **Upgrade chain.** `STOREFRONT_THEME_DOCUMENT_UPGRADES[n]` takes a version `n` document to `n + 1`, and each section registry entry has its own `upgrades[n]`. A step is pure JSON in and out (no I/O, no clock) and changes only the parts it finds, because app templates and page presets carry parts of a document. SQL that reads a stored row by JSON path (the brand media in `homepage-sections.ts`, the logo in `store-messages.ts`) sees the stored shape, so a step that moves such a path also teaches those reads both shapes.
- **Repair on read.** After the steps, a value a save would refuse, or a member of a closed list this build does not know, is repaired and listed in `repairs`: a link reads as no link, a tab or a section is left out, an unknown font or variant reads as the default, an unknown key is left out, a missing field reads as its default. So a rollback reads a row a newer build wrote at the same version. The write policy never runs on a read.
- **It saves again.** A document the last release saved reads with no repair and passes the save check whole (`save-after-read.test.ts`): a stricter check comes with an upgrade step that meets it.
- **Unreadable.** A document older than `STOREFRONT_THEME_OLDEST_READABLE_VERSION` or newer than the current one, a step that throws, or a shape the schema rejects: the dashboard opens on the default theme and says why, and the storefront renders the default theme.
- **The gate.** Frozen documents of every readable version (`compat/v<n>/*.json`, never edited once committed) must read through the chain, and together they place every section type and block variant. `compat.snapshot.json` records the document's JSON Schema and the section registry: a change to it is accepted only when it is additive (an optional field, an enum value, a section type). Anything else bumps a version, adds the step and freezes a document of the old version.
- **App templates and page presets** state the document version they were written for (`themeVersion`) and run through the same chain and the strict schema. One that still does not fit stays out of the template library, and the app's page reports it with its first problem.
- **Skin projections.** `storefront-protocol.ts` declares what each core section skin receives, and the host maps a section's settings to it in one place (`coreSectionSkinSettings`, `skins.ts`). A compile-time check fails when they stop matching; that type then gets an explicit adapter, so core's settings evolve while skins keep theirs. A projection only gains optional fields.
- **Translatable text.** The optional `translations` holds rows `{ locale, marketId, fields }` keyed by the source text: a key follows its words through moves, duplicates and template switches, and an edited source shows itself until it is translated again. What is translatable is declared: `STOREFRONT_SECTION_TEXT`, `STOREFRONT_BLOCK_TEXT`, a landing page's title and description, and the `text` and `textarea` settings of app parts. A page's language is folded into the theme statement it already runs, and `translateStorefrontTheme` replaces the words in place, so every renderer and skin gets translated text with no read added. A save refuses a translation that breaks its place's limits.

## Changing the contract

1. **A block variant:** a registry entry (strict settings, defaults, `requires`, `fallback`, `contrastPairs`, `renders`) and a storefront renderer. **A section type:** a registry entry, its data reads in `home-data.ts`, its renderer, its type in `STOREFRONT_SECTION_RENDERERS` and its starting content in `section-samples.ts`.
2. **An incompatible change of a section's settings:** bump that entry's `version` and add its step. An optional field needs neither.
3. **Any other incompatible shape change:** bump `STOREFRONT_THEME_DOCUMENT_VERSION`, add the step and freeze documents of the old version. Never reset stored themes in a migration.
4. Add a label for every new setting in `apps/admin-v2/src/i18n/theme-settings.ts`.
5. Run `pnpm generate:sdk` after any change to the document schema: the API contract embeds it.
6. Release the API and the storefront together. An older storefront cannot read a future document version.

## Palettes and typography

- Each theme has a palette of its own name (`STOREFRONT_THEME_PALETTES`) on a white page: merchants' photos have white grounds, and on any other page each becomes a box. A merchant gives one colour, the logo's, and the whole set is made from it (`storefrontBrandPalette`). Every palette passes every AA pair and the helper-versus-error rule, in light and in the dark colours made from it.
- Four pairs of lettering (`STOREFRONT_TYPE_PAIRING_SPECS`): `plain` (Hind Siliguri), `modern` (Figtree), `book` (Tiro Bangla) and `poster` (Anek Bangla), the last two over Hind Siliguri. All are under the SIL Open Font Licence and served by the storefront (`STOREFRONT_FONTS`, `apps/storefront/src/lib/theme-fonts.ts`; the files and their licences are in `apps/storefront/src/fonts`). A new family needs its file there and in the dashboard's `type-preview-fonts.ts`.
- Each face has a Latin and a Bangla file, read by `unicode-range`, so a page fetches only the script it shows; a face without Bangla of its own is followed by Hind Siliguri's. Measured fallbacks for both scripts keep the swap from moving anything. The Taka sign has a face of its own, under 1 KB, written into the page. Only the heading face's Latin file is preloaded.

## The design system

A theme may change its colours, its pair of lettering, the size and place of its titles, capitals, its corners, its buttons, the room between things, how its products stand and the shape, fit and ground of its photos. Everything below is the same in every shop. The numbers and the classes stand in `apps/storefront/src/styles/theme-foundation.css`; what a theme chooses among (roles, corners, grids, lettering) in `tokens.ts` (`tokens.test.ts` holds the two together). Tailwind's own sizes, line heights, corners, shadows and colours are off there, and a component never writes its own: `design-system.test.ts`.

| Role | Phone / from 1024 | Line, Latin / Bangla | Class | Host variable |
| --- | --- | --- | --- | --- |
| Banner | 32 / 48 (`poster` 36 / 56) | 1.1 / 1.35 | `type-banner` | `--theme-text-banner` |
| Page title | 24 / 32 | 1.2 / 1.4 | `type-page` | `--theme-text-page` |
| Product name; over 60 letters | 20 / 28; 18 / 24 | 1.25 / 1.45 | `type-product`, `type-product-long` | `--theme-text-product` |
| Section title | 20 / 24 | 1.2 / 1.4 | `type-section` | `--theme-text-section` |
| Group title | 16, 600 | 1.35 / 1.5 | `type-group` | `--theme-text-group` |
| The price a buyer decides on | 22, 600 | 1.25 / 1.3 | `type-price` | `--theme-text-price` |
| A page one reads through | 16 / 18 | 1.55 / 1.7 | `type-reading` | |
| Text and every field | 16 | 1.5 / 1.65 | `text-base` | `--theme-text-body` |
| Small; the name on a card | 14 | 1.45 / 1.55; 1.35 / 1.45 | `text-sm`; `type-name` | `--theme-text-small` |
| The badge on a photo, the cart's count | 12 (Bangla 14), 600 | 1.35 | `type-badge` | `--theme-text-badge` |

- **Type.** The page's own title is the largest text on it, the banner apart. The heading face draws the first four roles; a heading element without a role is a group title in the text face. Weights are 400 and 600, and the pair's own for titles. Nothing one must read is under 14 px. No capitals and no spaced letters: Bangla has neither. Latin digits in sums and prices are even (`tabular-nums`); Bangla ones keep their own widths, which differ by a third.
- **Space** is named by what stands on its two sides (`gap-pair`, `mt-group`, `px-page`): `tie` 4 (name to price, a helper line to its field), `pair` 8 (icon to word, label to control), `field` 12, `group` 20 / 24, `title` 12 / 16 (a section's title to its content), `inside` 12 / 16 (a box to what it holds), `section` and `page` (the grid's), `end` 32 / 48. A gap inside a group is at most half the gap around it. Reading text and a form are at most 560 px wide, both from the page's left edge.
- **Controls.** 48 the one main button of a page or sheet (`button-main`), 44 every other (`button-line`, `button-icon`, `field`), 36 with a mouse only (`button-small`, `chip`), 56 a checkout field with its label at the top (`field-form`). Something smaller takes its press on 48 (`press-area`). Every state is the same everywhere (`press`): hover a breath of its own ink, only with a mouse; pressed 98%; focus a 2 px ring; chosen a 2 px ink line inside, never colour alone; busy (`aria-busy`) keeps its width and shows a ring after 300 ms. A control is not greyed out where it can say what is missing.
- **Corners.** One choice (`radius`) gives three: a control (`rounded-control`), a card (`rounded-card`), a sheet, menu or dialog (`rounded-sheet`): `sharp` 0/0/0, `soft` 6/8/12, `round` 10/14/20 with pill buttons (`rounded-button`). A box in a box has the outer corner less the space between them (`rounded-inside`). A photo flush with its card has the card's corner at the top only.
- **Lines and shadows.** Lines are 1 px. A box has a line or a fill, never both (`box-line`, `box-fill`); never a box in a box, never two lines within 16 px. Only what floats over the page has a shadow (`shadow-float`).
- **Colours**, eleven: page `background`, ink `foreground`, soft ink `muted-foreground`, panel `muted`, line `border`, field line `input`, action `primary` with its words, tint `accent` with its words, and `destructive` for errors and a lowered price. Two no merchant sets: `success` (in stock, paid, verified) and `warning`; both read at 4.5:1 on every surface and on their own 10% tint. The action colour fills the main button and nothing else: a chosen option is ink, a link is ink with a line, a normal price is ink.
- **The grid.** `across` (3 to 6 on a computer), `acrossPhone` (1 or 2), `gap` (`touching`, `close`, `wide`) and `room` (the page's margin and what parts two sections). How many really stand across follows the width the grid has itself (`storefrontGridAcross`), so a grid beside filters has fewer, no card is under 130 px, and none shrinks to a third at one step. The page is never wider than 1,440 px, so a wider screen never makes a card smaller. A row that slides takes the same gaps.
- **Photos.** A page has one frame (`imageRatio`; `auto` is the shape most of its photos have). With `photoFit: "whole"` a product is never cut: a photo fills its frame only when its shape is within 8% of it, and lies whole on its ground otherwise; with `"fill"` its edges may be cut, and the setting says so. The ground is the page's own, a soft one or a tint for each product. On dark pages a light photo is dimmed towards its edges, so it is not the brightest thing there. A product without a photo keeps the frame, with the first letter of its name.
- **Motion.** 120 ms for a press, 200 ms for colours, photos and a sheet leaving, 280 ms for a sheet coming, one curve (`--theme-ease`), and none under `prefers-reduced-motion`. Nothing moves by itself; a card neither grows nor lifts under the pointer.
