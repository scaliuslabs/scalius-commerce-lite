// Building blocks for storefront components: images with their renditions,
// prices, islands, core behaviours (quick add, the cart drawer, the cart
// count) and editable text. Each is markup only; the storefront's own client
// runtime gives the data attributes their behaviour.

import type {
  StorefrontComponentSlot,
  StorefrontDeferredHydration,
  StorefrontEmbedKind,
  StorefrontFocalPoint,
  StorefrontHeaderData,
  StorefrontIcon,
  StorefrontImage,
  StorefrontIslandHydration,
  StorefrontMoney,
  StorefrontPictureFit,
  StorefrontPlacedOffer,
  StorefrontProductCard,
  StorefrontBuyFormOptionLayout,
  StorefrontBuyFormPart,
  StorefrontProductModuleEmbed,
  StorefrontProductPage,
  StorefrontRenderContext,
} from "@scalius/shared/plugins/storefront-protocol";
import { capPhoneSizesDensity } from "@scalius/shared/responsive-sizes";
import { EMPTY_HTML, escapeHtml, raw, renderChild, type Html, type Renderable } from "./html";
import { t } from "./locale";

type Attributes = Record<string, string | number | boolean | null | undefined>;

function attributes(values: Attributes): string {
  let out = "";
  for (const [name, value] of Object.entries(values)) {
    if (value === null || value === undefined || value === false) continue;
    out += value === true ? ` ${name}` : ` ${name}="${escapeHtml(String(value))}"`;
  }
  return out;
}

function children(content: unknown): string {
  const out: string[] = [];
  renderChild(content, out);
  return out.join("");
}

// ── Images ────────────────────────────────────────────────────────────────

export interface ImageProps {
  image: StorefrontImage | null | undefined;
  /** The `sizes` of its `srcset` (`(min-width: 1024px) 25vw, 50vw`). */
  sizes?: string;
  /** `eager` (and `fetchpriority="high"`) for the page's largest above-the-fold image only. */
  loading?: "lazy" | "eager";
  /**
   * Overrides the fetch priority: `auto` for the rest of an eager first row
   * (only the likely largest photos keep `high`), `low` for small eager
   * images. Default: `high` when eager, none when lazy.
   */
  fetchpriority?: "high" | "auto" | "low";
  class?: string;
  /** Overrides the image's own alt text ("" for a decorative image). */
  alt?: string;
  /**
   * How the merchant laid the picture in this place: `fill` cuts what does not
   * fit the box you give it, `whole` cuts nothing. Default: the image's own
   * (`image.fit`, of a setting with a `frame`), else your stylesheet's.
   */
  fit?: StorefrontPictureFit;
  /** The point that stays in view where the box cuts the picture. Default: the image's own. */
  focalPoint?: StorefrontFocalPoint;
}

/**
 * `sizes` with the store's phone density cap, as the store's own photos have:
 * a DPR 3 phone picks the rendition a DPR 2 one would (about 2x pixels, not
 * 3x), which is barely visible and a third of the bytes. Sizes that already
 * name a resolution are the theme's own choice and stay.
 */
function phoneCappedSizes(sizes: string): string {
  return sizes.includes("resolution") ? sizes : capPhoneSizesDensity(sizes);
}

/** The merchant's fit and point as the photo's own style; nothing where he said neither. */
function laid(fit: StorefrontPictureFit | undefined, point: StorefrontFocalPoint | undefined): string | undefined {
  const rules = [fit && `object-fit:${fit === "whole" ? "contain" : "cover"}`, point && fit !== "whole" && `object-position:${point.x}% ${point.y}%`].filter(Boolean);
  return rules.length > 0 ? rules.join(";") : undefined;
}

/** An `<img>` with the image's renditions and intrinsic size (no layout shift); nothing without an image. DPR 3 phones fetch about 2x pixels (`phoneCappedSizes`). */
export function Image(props: ImageProps): Html {
  const image = props.image;
  if (!image?.url) return EMPTY_HTML;
  const eager = props.loading === "eager";
  return raw(`<img${attributes({
    src: image.url,
    srcset: image.srcset ?? undefined,
    sizes: image.srcset ? phoneCappedSizes(props.sizes ?? "100vw") : undefined,
    width: image.width ?? undefined,
    height: image.height ?? undefined,
    alt: props.alt ?? image.alt,
    loading: eager ? "eager" : "lazy",
    fetchpriority: props.fetchpriority === "auto" ? undefined : props.fetchpriority ?? (eager ? "high" : undefined),
    decoding: eager && props.fetchpriority !== "auto" && props.fetchpriority !== "low" ? "sync" : "async",
    class: props.class,
    style: laid(props.fit ?? image.fit, props.focalPoint ?? image.focalPoint),
  })}>`);
}

// ── Icons ─────────────────────────────────────────────────────────────────

export interface IconProps {
  icon: StorefrontIcon | null | undefined;
  /** Its width and height in px (24). */
  size?: number;
  class?: string;
  /** What it says to a screen reader; without it the icon is decoration beside words that say it. */
  label?: string;
}

/** The icon a merchant chose: one of the store's in your text's colour and the shop's own line weight, or his picture, whole. Nothing for none. */
export function Icon(props: IconProps): Html {
  const { icon, size = 24, label } = props;
  const box = { width: size, height: size, class: props.class };
  if (icon?.image) return raw(`<img${attributes({ src: icon.image.url, srcset: icon.image.srcset ?? undefined, sizes: icon.image.srcset ? `${size}px` : undefined, ...box, alt: label ?? "", loading: "lazy", decoding: "async", style: "object-fit:contain" })}>`);
  if (!icon?.nodes.length) return EMPTY_HTML;
  const lines = icon.nodes.map(([tag, values]) => `<${escapeHtml(tag)}${attributes(values)}></${escapeHtml(tag)}>`).join("");
  return raw(`<svg viewBox="0 0 24 24"${attributes({ ...box, fill: "none", stroke: "currentColor", "stroke-width": 1.6, "stroke-linecap": "round", "stroke-linejoin": "round", "data-icon": true, ...(label ? { role: "img", "aria-label": label } : { "aria-hidden": "true" }) })}>${lines}</svg>`);
}

/** A file the app ships in `public/` (fonts, illustrations), on the store's origin. */
export function asset(context: Pick<StorefrontRenderContext, "assets">, path: string): string {
  return `${context.assets}public/${path.replace(/^\/+/, "")}`;
}

// ── Prices ────────────────────────────────────────────────────────────────

export interface PriceProps {
  price: StorefrontMoney;
  compareAt?: StorefrontMoney | null;
  /** The price varies by option: "From …". */
  from?: boolean;
  context: Pick<StorefrontRenderContext, "store">;
  class?: string;
}

/**
 * The price, and while discounted the struck regular price after it. Screen
 * readers hear "Sale price …, Regular price …". Style it with
 * `[data-price]`, `[data-price-current]` ("From" in it: `[data-price-from]`) and `[data-price-regular]`.
 */
export function Price(props: PriceProps): Html {
  const { price, compareAt, context } = props;
  const discounted = compareAt !== null && compareAt !== undefined && compareAt.amountMinor > price.amountMinor;
  // The word stands in an element of its own (`data-price-from`), so a theme can set it quieter than the amount.
  const words = props.from ? t(context, { en: "From #", bn: "# থেকে" }).split("#") : [];
  const current = props.from
    ? words.map((word) => (word.trim() ? `<span data-price-from>${escapeHtml(word)}</span>` : "")).join(escapeHtml(price.formatted))
    : escapeHtml(price.formatted);
  const label = discounted ? t(context, { en: "Sale price", bn: "বিক্রয় মূল্য" }) : t(context, { en: "Price", bn: "মূল্য" });
  let out = `<span data-price${props.class ? ` class="${escapeHtml(props.class)}"` : ""}${discounted ? " data-discounted" : ""}>`;
  out += `<span class="sr-only">${escapeHtml(label)}</span><span data-price-current>${current}</span>`;
  if (discounted) {
    out += `<span class="sr-only">${escapeHtml(t(context, { en: "Regular price", bn: "নিয়মিত মূল্য" }))}</span>`;
    out += `<s data-price-regular>${escapeHtml(compareAt.formatted)}</s>`;
  }
  return raw(`${out}</span>`);
}

// ── Islands ───────────────────────────────────────────────────────────────

export interface IslandProps {
  /** A declared island (`storefront.islands`), built from `src/islands/<name>.ts`. */
  name: string;
  /**
   * JSON the island's `mount` gets. It is in the page's HTML: at most
   * `STOREFRONT_COMPONENT_LIMITS.islandPropsBytes` (16 KiB) of JSON, else the
   * store leaves it out and the island mounts with none.
   */
  props?: unknown;
  /** When its code loads: `visible` (default), `idle`, `load` or `interaction` (first focus, hover or tap). */
  hydrate?: StorefrontIslandHydration;
  /** The markup shown until (and unless) the island mounts: make it useful without JavaScript. */
  children?: Renderable;
  class?: string;
}

/** Interactive markup: the server renders `children`, the island's client module takes over in the browser. */
export function Island(props: IslandProps): Html {
  const json = props.props === undefined ? undefined : JSON.stringify(props.props);
  return raw(`<scalius-island${attributes({
    "data-island": props.name,
    "data-hydrate": props.hydrate ?? "visible",
    "data-props": json,
    class: props.class,
  })}>${children(props.children)}</scalius-island>`);
}

// ── Deferred markup ───────────────────────────────────────────────────────

export interface DeferredProps {
  /**
   * When the markup enters the page: `visible` (default; as it nears the
   * viewport), `idle`, or `interaction` (the first hover, focus or tap in
   * the element that holds it, such as a tab panel's).
   */
  hydrate?: StorefrontDeferredHydration;
  /**
   * The space it holds until then, a CSS length (`24rem`, `480px`,
   * `calc(…)`): about its height, so nothing moves when it appears.
   */
  minHeight?: string;
  children?: Renderable;
}

const CSS_LENGTH = /^(?:0|\d{1,5}(?:\.\d{1,3})?(?:px|rem|em|vh|svh|dvh|lvh|vw|%)|(?:calc|min|max|clamp|var)\([\w\s.,%+*/()-]{1,120}\))$/;

/**
 * Markup the browser lays out only when its moment comes: a heavy part
 * below the fold (a review wall, a long rail, a map) that should not compete
 * with the page's largest paint. It ships in the page (and its cache); the
 * store moves it in at its moment and mounts the islands inside. Without
 * JavaScript it never appears, so use it for enhancements, never for content
 * crawlers or every buyer must see. Core embeds inside render nothing.
 *
 *   <Deferred minHeight="28rem"><ReviewWall reviews={settings.reviews} /></Deferred>
 */
export function Deferred(props: DeferredProps): Html {
  const minHeight = props.minHeight?.trim();
  if (minHeight !== undefined && !CSS_LENGTH.test(minHeight)) {
    throw new TypeError(`Deferred minHeight must be a CSS length such as "24rem", not ${JSON.stringify(props.minHeight)}.`);
  }
  return raw(`<scalius-deferred${attributes({
    "data-hydrate": props.hydrate ?? "visible",
    style: `display:block${minHeight ? `;min-block-size:${minHeight}` : ""}`,
  })}><template>${children(props.children)}</template></scalius-deferred>`);
}

// ── Signed-in state ───────────────────────────────────────────────────────
//
// One header serves every buyer, so signed-in state is not render data. Mark
// both versions; the store shows the right one in the buyer's browser (the
// signed-out one until it knows, so a guest never sees signed-in UI).

/** Shown only to a signed-in buyer: `<a href={data.routes.account} {...whenSignedIn()}>My account</a>`. */
export function whenSignedIn(): Attributes {
  return { "data-scalius-when": "signed-in" };
}

/** Shown only to a guest: `<a href={data.routes.account} {...whenSignedOut()} {...accountLink()}>Sign in</a>`. */
export function whenSignedOut(): Attributes {
  return { "data-scalius-when": "signed-out" };
}

// ── Core behaviours (no app JavaScript) ───────────────────────────────────

/** Mark the actual sticky header box. The host measures it only while CSS makes it sticky/fixed. */
export function stickyHeader(): Attributes {
  return { "data-sticky-header": "" };
}

/**
 * Mark the header's menu drawer (a `popover` element or a `<dialog>`): the
 * store's phone tab bar (`data.phoneNavigation.tabBar`) opens it from its
 * menu tab, so the drawer stays the header's own.
 */
export function menuDrawer(): Attributes {
  return { "data-menu-drawer": "" };
}

/** Open the host search palette. Supply a native button or an anchor with a search-page fallback. */
export function searchOpener(): Attributes {
  return { "data-search-open": "" };
}

/** Use the host sign-in flow when logged out. Keep the account route as the anchor's href. */
export function accountLink(): Attributes {
  return { "data-account-link": "" };
}

/**
 * The buyer's light or dark switch: a native `<button type="button">` the
 * store flips the colour scheme with and remembers on the buyer's device.
 * It shows only where the theme offers the switch (and JavaScript runs);
 * style its two states on `:root[data-color-scheme="dark"]`. The store keeps
 * it `aria-pressed` while dark colours show: give it one stable name
 * ("Dark colours"), not one that flips.
 */
export function colorSchemeToggle(): Attributes {
  return { "data-color-scheme-toggle": "" };
}

/**
 * Attributes of a card's add link: an `<a>` to the product that adds it to
 * the cart in place and opens the cart (simple products), else opens its page.
 *
 *   <a {...quickAdd(product)}>Add to cart</a>
 */
export function quickAdd(product: Pick<StorefrontProductCard, "url" | "quickAdd">): Attributes {
  return product.quickAdd ? { href: product.url, "data-card-quick-add": "" } : { href: product.url };
}

/** Attributes of a button that opens the cart drawer: `<button type="button" {...openCart()}>`. */
export function openCart(): Attributes {
  return { "data-cart-open": "" };
}

/** A SKU of the product page (`data.product.variants`). */
type ProductPageVariant = Pick<StorefrontProductPage["product"]["variants"][number], "id">;

/**
 * Attributes of a control that chooses one SKU in the store's buy form
 * (product_main skins): every option of it at once, through the form's own
 * selection, so price, stock, buttons, gallery and `context.product` follow.
 * It needs JavaScript. Write it on an `<a>`: the host makes it a link to
 * the product with that SKU (`?variant=`), which the store's script opens
 * on, so a press before the script has bound it still lands on the SKU.
 * Without JavaScript the link only opens the same page, where the buy
 * form's own picker chooses (a `buyVariant` button still buys). The host
 * draws the SKU the page opens on chosen and keeps `data-state`
 * (`selected`, `unselected`), `aria-pressed` (a button) or `aria-current`
 * (a link) and `data-availability` (`available`, `sold-out`) current. Write
 * the sold-out word in the control's own text: assistive technology does
 * not read the attribute.
 *
 *   <a {...chooseVariant(variant)}>{variant.title}</a>
 */
export function chooseVariant(variant: ProductPageVariant): Attributes {
  return { "data-choose-variant": variant.id };
}

/**
 * Attributes of a `<button>` that adds one SKU to the cart (`"add"`) or buys
 * it now (`"buy"`) through the store's buy form (product_main skins): it
 * chooses the SKU, then runs the form's own Add to cart or Buy now, with
 * its checks, buyer inputs, purchase options and quantity; a problem shows
 * in the form, which takes focus. Without JavaScript it is a submit button
 * of the form posting its SKU. The host owns `type`, `disabled`, `hidden`
 * and `aria-busy`: off while the SKU is sold out or the product cannot be
 * bought here, as the form's own buttons (a `"buy"` button then gone), busy
 * while it adds, gone while the buyer edits a cart line. Put it beside the
 * SKU's `chooseVariant` link (both inside a `<div>` card), never inside it:
 * a button inside a link is invalid HTML that keyboard, screen reader and
 * switch users cannot use reliably (the store warns once).
 *
 *   <div class="plan">
 *     <a {...chooseVariant(variant)}>{variant.title}</a>
 *     <button {...buyVariant(variant, "add")}>Add</button>
 *   </div>
 */
export function buyVariant(variant: ProductPageVariant, action: "add" | "buy"): Attributes {
  return { "data-buy-variant": variant.id, "data-buy-intent": action };
}

/**
 * Attributes of a `<button>` that adds another product's SKU placed under
 * this page's offers (`data.product.placedOffers`, a kit or a cross-sold
 * SKU) to the cart (`"add"`) or buys it now (`"buy"`), one unit, at the
 * price and availability the store decides (product_main skins). It is not
 * the buy form's: the page's options, buyer inputs and quantity are the
 * page's own SKU's. Without JavaScript it posts the offer to its product's
 * buy route. The host owns `type`, `form`, `formaction`, `name`, `value`,
 * `disabled` and `aria-busy`: off while the offer cannot be bought, busy
 * while it adds. A button naming an offer the page does not carry stays
 * yours, unbound.
 *
 *   {data.product.placedOffers?.map((offer) => (
 *     <div class="offer">
 *       <a href={offer.url}>{offer.title}</a> <Price price={offer.price} compareAt={offer.compareAt} context={context} />
 *       <button {...buyOffer(offer, "add")}>Add to cart</button>
 *     </div>
 *   ))}
 */
export function buyOffer(offer: Pick<StorefrontPlacedOffer, "variantId">, action: "add" | "buy"): Attributes {
  return { "data-buy-offer": offer.variantId, "data-buy-intent": action };
}

/**
 * Attributes of a header's search `<form>`: the store's one search. It is a
 * real `GET` form to the search page (`data.routes.search`; name its field
 * `data.searchParam`, and a department select `data.searchScopeParam`), so
 * it searches without JavaScript; with it, a press on the field or the
 * first letters typed open the store's live search with them, unless a
 * department is chosen (the form then searches that department). Draw no
 * suggestion list of your own: the live search is the store's.
 *
 *   <form {...searchForm(data)}>
 *     <input type="search" name={data.searchParam} aria-label="Search" />
 *     <button type="submit">Search</button>
 *   </form>
 */
export function searchForm(data: Pick<StorefrontHeaderData, "routes">): Attributes {
  return { role: "search", method: "get", action: data.routes.search, "data-header-search": "" };
}

/** The cart's item count, kept current in the browser (empty while the cart is). */
export function CartCount(props: { class?: string }): Html {
  return raw(`<span data-scalius-cart-count${props.class ? ` class="${escapeHtml(props.class)}"` : ""} aria-live="polite"></span>`);
}

// ── Editable text ─────────────────────────────────────────────────────────

/**
 * Marks the element that shows one text setting, so the theme editor can
 * select it and edit the words in place. Only in the editor's preview: the
 * published page carries no marks.
 *
 *   <h2 {...editable(context, "heading")}>{settings.heading}</h2>
 */
export function editable(context: Pick<StorefrontRenderContext, "preview">, setting: string): Attributes {
  return context.preview ? { "data-theme-field": setting } : {};
}

// ── Core embeds ───────────────────────────────────────────────────────────
//
// `<scalius-embed kind="…">`: a spot where the store renders its own
// interactive piece with its own data, rules, words and scripts. Each target
// allows its own kinds (storefrontEmbedRule); any other renders nothing.

function embed(kind: StorefrontEmbedKind, data: Attributes = {}): Html {
  const prefixed: Attributes = {};
  for (const [name, value] of Object.entries(data)) prefixed[`data-${name}`] = value;
  return raw(`<scalius-embed${attributes({ kind, ...prefixed })}></scalius-embed>`);
}

export interface BuyFormProps {
  /** False leaves out the form's product title (draw your own `<h1>`). */
  title?: boolean;
  /**
   * False leaves out the form's option buttons, when your `chooseVariant` or
   * `buyVariant` controls cover every SKU that can be bought; otherwise the
   * store draws them anyway, so no buyer is stuck. Buyer inputs, purchase
   * options, quantity, messages and the form's own buttons always stay.
   */
  options?: boolean;
  /** How the form draws its option controls (`STOREFRONT_BUY_FORM_OPTION_LAYOUTS`): `buttons` (default), `select` or `swatches`. */
  optionsLayout?: StorefrontBuyFormOptionLayout;
  /**
   * False leaves out the form's own Add to cart and Buy now, when your
   * `buyVariant` buttons cover every SKU that can be bought; otherwise the
   * store draws them anyway, so no buyer is stuck. Quantity, buyer inputs,
   * purchase options and the form's messages stay; Enter in a field still
   * adds the buyer's own choice. The form's buttons then stay hidden, and
   * show only as the edited cart line's one "Update cart".
   */
  actions?: boolean;
  /**
   * False leaves out the quantity stepper: every add is one unit (the buyer
   * changes it in the cart), and a placed `<BuyFormPart name="quantity" />`
   * draws nothing.
   */
  quantity?: boolean;
  /** The Add to cart button's words (60 characters at most); the store's own words in the page's language otherwise. */
  addLabel?: string;
  /** The Buy now button's words (60 characters at most); the store's own words in the page's language otherwise. */
  buyLabel?: string;
}

/**
 * The store's buy form (product_main skins, required, exactly one): price,
 * options, buyer inputs, quantity and the buy buttons, kept current as the
 * buyer chooses. A real form, so it works before hydration. Without it the
 * store draws its own product page instead of the skin. Style its parts
 * through `[data-buy-part]` (`price`, `options`, `inputs`,
 * `purchase-options`, `quantity`, `actions`, `status`, `warranty`, `stock`)
 * and their `data-state`; the names hold, their nesting may change. Place a
 * part apart from it with `<BuyFormPart />`.
 */
export function BuyForm(props: BuyFormProps = {}): Html {
  return embed("buy_form", {
    title: props.title === false ? "false" : undefined,
    options: props.options === false ? "false" : undefined,
    "options-layout": props.optionsLayout,
    actions: props.actions === false ? "false" : undefined,
    quantity: props.quantity === false ? "false" : undefined,
    "add-label": props.addLabel,
    "buy-label": props.buyLabel,
  });
}

export interface BuyFormPartProps {
  /**
   * One of the buy form's parts (`STOREFRONT_BUY_FORM_PARTS`): `price`,
   * `options`, `quantity`, `actions`, `warranty`, `inputs` (the buyer
   * inputs), `purchase_options`, `stock` or `status` (the form's refusals).
   */
  name: StorefrontBuyFormPart;
  /** `options` only: how it draws the option controls (`buttons`, `select`, `swatches`); the form's `optionsLayout` otherwise. */
  layout?: StorefrontBuyFormOptionLayout;
}

/**
 * One of the buy form's parts, placed where you put it instead of in the
 * form (product_main skins, beside `<BuyForm />`, each part once). It is
 * still the form's: the store draws it there with its own markup, words and
 * `[data-buy-part]` hooks, ties its controls to the one form, and keeps it
 * current as the buyer chooses (price, options, stock, the chosen SKU's
 * warranty); nothing moves in the browser, and it works without
 * JavaScript. Without `<BuyForm />` it renders nothing; `options` renders
 * nothing while `options={false}` is honoured, and `actions` stays hidden
 * while `actions={false}` is, showing only as the edited cart line's
 * "Update cart". `status` is where the form says why it refused an add;
 * placed apart, it shows there, and with placed buttons and no placed status
 * the message shows beside the buttons.
 *
 *   <div class="acme-pdp-top"><h1>{product.title}</h1><BuyFormPart name="price" /></div>
 *   <BuyForm title={false} />
 *   <aside><BuyFormPart name="warranty" /></aside>
 */
export function BuyFormPart(props: BuyFormPartProps): Html {
  return embed("buy_form_part", { name: props.name, layout: props.name === "options" ? props.layout : undefined });
}

/** The product's reviews and review form (product_main skins); the store's own module below then stays out. */
export function Reviews(): Html {
  return embed("reviews");
}

/**
 * Related products (product_main skins); the store's own module below then
 * stays out. Style it through `[data-recs-part]` (`root`, `title`, `list`)
 * and `data-recs-reason` on the root; the names hold, their nesting may change.
 */
export function Recommendations(): Html {
  return embed("recommendations");
}

/**
 * The store's product gallery (product_main skins, at most one): the theme's
 * gallery with thumbnails, a swipeable stage and position on phones, zoom,
 * and the chosen variant's own photo, kept in step with the buy form. Its
 * first photo is the page's LCP image (preloaded by the store).
 */
export function Gallery(): Html {
  return embed("gallery");
}

export interface ProductModuleProps {
  /** One of the product page's modules (`STOREFRONT_PRODUCT_MODULE_EMBEDS`, the theme's module ids): `spec_table`, `description`, `content_blocks`, … */
  name: StorefrontProductModuleEmbed;
}

/**
 * One of the store's own product-page modules, in place (product_main
 * skins): the specification table, the details tabs, the content blocks and
 * the rest of `STOREFRONT_PRODUCT_MODULE_EMBEDS`, drawn as the store draws
 * them below the fold (its words, sanitizing and scripts); the store's
 * module below then stays out. The merchant's list decides whether a module
 * draws, the skin decides where: one the merchant's list leaves out, or the
 * product has nothing for, renders nothing; each name renders once.
 * `description` carries the details tabs: do not draw `descriptionHtml` as well.
 *
 *   <aside class="acme-pdp-facts"><ProductModule name="spec_table" /></aside>
 */
export function ProductModule(props: ProductModuleProps): Html {
  return embed("product_module", { name: props.name });
}

/** The listing's filters, a GET form that works without JavaScript (listing_main skins). */
export function Filters(): Html {
  return embed("filters");
}

/** The listing's sort and page-size controls (listing_main skins). */
export function Toolbar(): Html {
  return embed("toolbar");
}

/** The listing's page links (listing_main skins); the store appends them when a skin leaves them out. */
export function Pagination(): Html {
  return embed("pagination");
}

export interface OrderFormProps {
  /** The product to order: a card from a `product` or `products` setting. Nothing renders without one. */
  product: Pick<StorefrontProductCard, "id"> | null | undefined;
  /** The most the quantity picker offers (1 hides it; at most 10). */
  maxQuantity?: number;
  /** The submit button's words (the store's checkout language otherwise). */
  submitLabel?: string;
}

/**
 * The store's own order form, in place (component sections): the
 * single-page order of a landing page. The buyer picks an option and a
 * quantity and fills in name, phone and address here; the store checks it,
 * prices delivery and places the cash-on-delivery order after one
 * confirmation. Style it through `.scalius-order-form` and its parts.
 *
 *   <section id="order"><OrderForm product={settings.product} maxQuantity={5} /></section>
 */
export function OrderForm(props: OrderFormProps): Html {
  const id = props.product?.id ?? "";
  if (!id) return EMPTY_HTML;
  return embed("order_form", { product: id, "max-quantity": props.maxQuantity, "submit-label": props.submitLabel });
}

export interface SlotProps {
  /** One of the unit's component slots (a header skin: `header.actions`; a footer skin: `footer.columns`). */
  name: StorefrontComponentSlot;
}

/**
 * A component slot, in place (header and footer skins): where active apps'
 * components that target it render, as they do in the store's own header
 * and footer. Place each of the unit's slots once; an empty slot renders
 * nothing.
 *
 *   <div class="acme-header-actions"><Slot name="header.actions" />{cart}</div>
 */
export function Slot(props: SlotProps): Html {
  return embed("slot", { name: props.name });
}
