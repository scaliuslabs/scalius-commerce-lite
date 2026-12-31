// The storefront components protocol without its schemas (no zod): the
// constants, data shapes and render messages the SDK, the islands and the
// storefront share. Bundled into every app's storefront module and island,
// so it stays small and dependency-free. The rest of the contract (manifest
// schemas, settings resolution) is ./storefront-components.ts.

import type { CustomFieldWireValue } from "../custom-fields";
import type { BuyerEvent, PixelEventName } from "./buyer-events";
import type { LineInputChange } from "./line-input-change";

// ── Protocol ──────────────────────────────────────────────────────────────

/** The render protocol between the storefront and a storefront module. */
export const STOREFRONT_COMPONENT_ABI = 1 as const;

/**
 * Core-owned units an app may redraw: its **skin** of the unit gets the
 * unit's public projection (the data the core renderer uses), and core draws
 * the unit whenever the skin is missing, fails or draws nothing.
 */
export const STOREFRONT_SKIN_UNITS = ["header", "footer", "product_card", "product_main", "listing_main"] as const;
export type StorefrontSkinUnit = (typeof STOREFRONT_SKIN_UNITS)[number];
/** A core section's skin targets `section:<core section type>` (`section:hero`). */
export const STOREFRONT_SECTION_SKIN_PREFIX = "section:";
/** What a skin redraws: a fixed unit, or one core section type. */
export type StorefrontSkinTarget = StorefrontSkinUnit | `section:${string}`;

// ── Slots ─────────────────────────────────────────────────────────────────
//
// A slot is a named place on a store page where apps add their own piece.
// Core units place every slot; a skin of a unit places that unit's slots
// (`<Slot name="…" />`). An app names the slots it fills by `targets`:
//
// - **Component slots** are on public pages. An app component
//   (`storefront.components`, drawn at the edge by the app's storefront
//   module) renders in each slot it targets. The product slots are arranged
//   by the merchant (Online store -> Theme, the product page's app blocks,
//   with their values); every other component slot shows each active app's
//   component with its default values. `page` is an app page that a proxy
//   route answers.
// - **UI slots** are on the buyer's own pages (cart, checkout, the receipt,
//   the account), where no app code runs: a storefront extension answers a
//   `ui` tree (ui.ts, buyer surface) and the store draws it.
//
// A slot nobody fills renders nothing and costs no read.

/** Slots on public pages that app components fill. */
export const STOREFRONT_COMPONENT_SLOTS = [
  // In the header, beside search, account and cart.
  "header.actions",
  // The product's buy box: before the price and options, and after the buttons.
  "product.buy_box.before",
  "product.buy_box.after",
  // After the product page's modules.
  "product.below",
  // Footer columns, after the store's menus.
  "footer.columns",
  // On every product card, whoever draws it (core or another app's card
  // skin): a row of badges over the photo, and a line under the price.
  "product_card.badges",
  "product_card.meta",
  // Over the page, in a box the store draws, sizes and stacks clear of its
  // own bars and of other apps: a button in the corner (a chat), a bar along
  // the edge, a dialog in the middle. A component that draws nothing on a
  // page (`context.page.kind`) has no box there.
  "float.button",
  "float.bar",
  "float.dialog",
] as const;
export type StorefrontComponentSlot = (typeof STOREFRONT_COMPONENT_SLOTS)[number];

/** The component slots the merchant arranges in the theme (the product page's app blocks). */
export const STOREFRONT_PRODUCT_SLOTS = ["product.buy_box.before", "product.buy_box.after", "product.below"] as const satisfies readonly StorefrontComponentSlot[];
export type StorefrontProductSlot = (typeof STOREFRONT_PRODUCT_SLOTS)[number];

/** The component slots on a product card: each card's components get that card (`StorefrontProductCardData`). */
export const STOREFRONT_PRODUCT_CARD_SLOTS = ["product_card.badges", "product_card.meta"] as const satisfies readonly StorefrontComponentSlot[];
export type StorefrontProductCardSlot = (typeof STOREFRONT_PRODUCT_CARD_SLOTS)[number];

/** The component slots over the page (`StorefrontIslandContext.float`): a component has at most one. */
export const STOREFRONT_FLOAT_SLOTS = ["float.button", "float.bar", "float.dialog"] as const satisfies readonly StorefrontComponentSlot[];
export type StorefrontFloatSlot = (typeof STOREFRONT_FLOAT_SLOTS)[number];

/** The product slot a component targets, if any: where its product-page placements render (a component has at most one). */
export function storefrontComponentProductSlot(targets: readonly string[]): StorefrontProductSlot | null {
  return (targets.find((target) => (STOREFRONT_PRODUCT_SLOTS as readonly string[]).includes(target)) as StorefrontProductSlot | undefined) ?? null;
}

/** Where an app component renders: `page` (an app page its proxy route answers), or a component slot. The slots come last: a new one is added at the end. */
export const STOREFRONT_COMPONENT_TARGETS = /* @__PURE__ */ (() => ["page", ...STOREFRONT_COMPONENT_SLOTS] as const)();
export type StorefrontComponentTarget = (typeof STOREFRONT_COMPONENT_TARGETS)[number];

/** Slots on the buyer's own pages that storefront extensions (`storefront.extensions`) fill, with the page group that draws each. */
export const STOREFRONT_UI_SLOT_PAGES = {
  // The cart page (checkout's information step).
  "checkout.contact.after": "checkout",
  "checkout.delivery.after": "checkout",
  "cart.page.summary": "checkout",
  // Below the cart page's lines and summary.
  "cart.page.below": "checkout",
  // The payment step.
  "checkout.payment.after": "checkout",
  "checkout.actions.before": "checkout",
  // Under the payment step's order summary.
  "checkout.summary.after": "checkout",
  // The cart drawer's footer, above its checkout button: on every public
  // page, drawn by the store from the extension's `ui` tree (no app code).
  "cart_drawer.footer": "cart_drawer",
  // Under each cart line, on the cart page and in the drawer (the same
  // block on both): the extension runs once for the whole cart with every
  // line's facts (`input.lines`) and answers a block per line (`output.lines`).
  "cart.line.after": "cart",
  // The thank-you page.
  "order.confirmation": "order",
  // The order status page (signed in, or the receipt's status view).
  "account.order": "order",
  // Under each row of a placed order, on the receipt and the account order:
  // the extension runs once for the whole order with every row's facts
  // (`input.orderLines`) and answers a block per row (`output.lines`).
  "order.line.after": "order",
  "account.overview": "account",
  "account.profile": "account",
} as const;
export type StorefrontUiSlot = keyof typeof STOREFRONT_UI_SLOT_PAGES;
export type StorefrontUiSlotPage = (typeof STOREFRONT_UI_SLOT_PAGES)[StorefrontUiSlot];
export const STOREFRONT_UI_SLOTS = /* @__PURE__ */ Object.keys(STOREFRONT_UI_SLOT_PAGES) as [StorefrontUiSlot, ...StorefrontUiSlot[]];

/**
 * The UI slots drawn under each line: a cart's (`cart.line.after`, one run
 * for the whole cart, `input.lines`) and a placed order's rows
 * (`order.line.after`, one run for the whole order, `input.orderLines`); each
 * block of the answer for one line (`BuyerUiBlock.lineKey`).
 */
export const STOREFRONT_UI_LINE_SLOTS = ["cart.line.after", "order.line.after"] as const satisfies readonly StorefrontUiSlot[];
export function isStorefrontUiLineSlot(slot: string): slot is (typeof STOREFRONT_UI_LINE_SLOTS)[number] {
  return (STOREFRONT_UI_LINE_SLOTS as readonly string[]).includes(slot);
}

/**
 * The UI slots one buyer page group draws (`checkout`: the cart page and the
 * payment step; `cart_drawer`: the cart drawer; `cart`: the cart's lines,
 * on the cart page and in the drawer).
 */
export function storefrontUiSlotsOn(page: StorefrontUiSlotPage): StorefrontUiSlot[] {
  return STOREFRONT_UI_SLOTS.filter((slot) => STOREFRONT_UI_SLOT_PAGES[slot] === page);
}

/**
 * Core embeds: `<scalius-embed kind="…">` in a component's markup, where the
 * store renders its own interactive piece with its own data, rules, words
 * and scripts, so an app composes the store's buy form, filters and paging
 * instead of re-implementing them. The markup around an embed is the app's.
 *
 * - `buy_form`: the product's price, options, buyer inputs, quantity and
 *   buttons (a real form; works before hydration). `data-title="false"`
 *   leaves out its heading when the skin draws the product title itself;
 *   `data-options="false"` leaves out its option buttons when the skin's
 *   own SKU controls (`data-choose-variant`, `data-buy-variant`) cover every
 *   buyable SKU, and only then.
 * - `reviews`, `recommendations`: the product's reviews and related products.
 * - `gallery`: the product's photos and videos as the theme's gallery draws
 *   them (one main image with thumbnails, a swipeable stage on phones,
 *   zoom, and the chosen SKU's photo when a variant is picked).
 * - `filters`, `toolbar` (the order of the list), `pagination`: the listing's.
 * - `order_form`: the single-page order form of a landing page, for a
 *   product the section was given (`data-product`, `data-max-quantity`,
 *   `data-submit-label`).
 * - `slot`: a component slot of the unit (`data-name`, `<Slot name="…" />`),
 *   where active apps' components render (a header skin places
 *   `header.actions`, a footer skin `footer.columns`, a card skin
 *   `product_card.badges` and `product_card.meta`).
 * - `product_module`: one of the product page's own modules (`data-name`,
 *   one of `STOREFRONT_PRODUCT_MODULE_EMBEDS`; `<ProductModule name="…" />`),
 *   drawn in place as the store draws it below the fold; the template's
 *   module then stays out from below.
 */
export const STOREFRONT_EMBED_KINDS = ["buy_form", "reviews", "recommendations", "filters", "toolbar", "pagination", "order_form", "gallery", "slot", "product_module", "buy_form_part"] as const;
export type StorefrontEmbedKind = (typeof STOREFRONT_EMBED_KINDS)[number];
export const STOREFRONT_EMBED_TAG = "scalius-embed";

/**
 * The product page's modules a product_main skin may place
 * (`product_module` embeds), the modules of the theme's product template
 * (Online store -> Theme):
 * - `description`: the description and the merchant's own headings, each a
 *   row that opens. A skin that places it does not draw `descriptionHtml`
 *   itself; it draws even where the template lists no description module.
 * - `spec_table`: the specification table.
 * - `content_blocks`, `compare_similar`, `policies`, `recently_viewed`
 *   (this browser's list: it holds no space until filled).
 *
 * Each renders where the store would draw it below the fold for this
 * product (the template has it and the product has something for it), else
 * nothing. Reviews and related products have their own embeds.
 * Each name is the theme's own module id (`blocks.product.below`). The
 * warranty is the buy form's, never a module: a skin places it apart with
 * a `buy_form_part` embed (`warranty`).
 */
export const STOREFRONT_PRODUCT_MODULE_EMBEDS = [
  "description", "spec_table", "content_blocks", "compare_similar", "policies", "recently_viewed",
] as const;
export type StorefrontProductModuleEmbed = (typeof STOREFRONT_PRODUCT_MODULE_EMBEDS)[number];

/**
 * The buy form's parts a product_main skin may place apart from it
 * (`buy_form_part` embeds), each once, in the skin's own layout:
 * - `price`: the price, the struck regular price and the discount badge.
 * - `options`: the option controls (none when `options={false}` is
 *   honoured), in one of `STOREFRONT_BUY_FORM_OPTION_LAYOUTS`.
 * - `quantity`: the quantity stepper.
 * - `actions`: Add to cart and Buy now (hidden while `actions={false}` is
 *   honoured, shown as the edited cart line's one "Update cart").
 * - `warranty`: the chosen SKU's effective warranty row, its terms in place.
 * - `inputs`: the buyer inputs (engraving, a protection choice), the form
 *   itself with its fields, checks and messages.
 * - `purchase_options`: the apps' ways to buy (a subscription), when any.
 * - `stock`: the chosen SKU's stock line.
 * - `status`: where the form says why it refused an add, announced.
 * - `variant_title`: the chosen SKU's name as the cart line reads it
 *   ("Product, Black / XL"; the product's name until an exact SKU is chosen).
 *
 * A placed part leaves the buy form and draws where the skin places it,
 * still the same form's part: the store renders it there, ties its controls
 * to the form (`form=`) and keeps it current as the buyer chooses; nothing
 * moves in the browser. Without the buy form a part renders nothing.
 * The list only grows, at its end.
 */
export const STOREFRONT_BUY_FORM_PARTS = ["price", "options", "quantity", "actions", "warranty", "inputs", "purchase_options", "stock", "status", "variant_title"] as const;
export type StorefrontBuyFormPart = (typeof STOREFRONT_BUY_FORM_PARTS)[number];

/**
 * How the buy form draws its option controls (`<BuyForm optionsLayout>`,
 * `<BuyFormPart name="options" layout>`): `buttons` (each value a button,
 * the default), `select` (one dropdown per option) or `swatches` (each value
 * its merchant swatch from Products, an image or a colour, and a text button
 * where it has none: never a colour guessed from its name). Every layout chooses through the form, shows sold-out and
 * unavailable values, and falls back to the no-JavaScript picker. The list
 * only grows, at its end.
 */
export const STOREFRONT_BUY_FORM_OPTION_LAYOUTS = ["buttons", "select", "swatches"] as const;
export type StorefrontBuyFormOptionLayout = (typeof STOREFRONT_BUY_FORM_OPTION_LAYOUTS)[number];

/**
 * Deferred markup (`<Deferred>` in the SDK):
 * `<scalius-deferred data-hydrate="idle|visible|interaction"><template>…</template></scalius-deferred>`.
 * The markup ships in the page (and its cache), but the browser neither lays
 * it out nor loads its images until its moment, when the store moves it into
 * the page and mounts its islands, so a heavy part never competes with the
 * page's largest paint. Reserve its height (`minHeight`) so nothing shifts.
 */
export const STOREFRONT_DEFERRED_TAG = "scalius-deferred";
/** When deferred markup enters the page (`load` would defer nothing). */
export const STOREFRONT_DEFERRED_HYDRATION = ["idle", "visible", "interaction"] as const;
export type StorefrontDeferredHydration = (typeof STOREFRONT_DEFERRED_HYDRATION)[number];

/**
 * What one render may embed: each allowed kind with how many render (any
 * beyond render nothing, as does a kind not listed), the kinds it must place
 * (without one, core draws the unit instead), and the kinds the host appends
 * when the markup leaves them out (a listing always pages, so crawlers reach
 * every product). `slots` names the component slots a `slot` embed may be,
 * `productModules` the modules a `product_module` embed may be (each renders
 * once).
 */
export interface StorefrontEmbedRule {
  allowed: Partial<Record<StorefrontEmbedKind, number>>;
  required: readonly StorefrontEmbedKind[];
  appended: readonly StorefrontEmbedKind[];
  slots?: readonly StorefrontComponentSlot[];
  productModules?: readonly StorefrontProductModuleEmbed[];
  /** The buy form's parts a `buy_form_part` embed may be (each renders once). */
  buyFormParts?: readonly StorefrontBuyFormPart[];
}

const NO_EMBEDS: StorefrontEmbedRule = { allowed: {}, required: [], appended: [] };

/** The embed rule of a render: a component section, a skin's target or an app component (which embeds nothing). */
export function storefrontEmbedRule(unit: "section" | "component" | StorefrontSkinTarget): StorefrontEmbedRule {
  switch (unit) {
    case "section":
      return { allowed: { "order_form": 2 }, required: [], appended: [] };
    case "header":
      return { allowed: { slot: 1 }, required: [], appended: [], slots: ["header.actions"] };
    case "footer":
      return { allowed: { slot: 1 }, required: [], appended: [], slots: ["footer.columns"] };
    case "product_card":
      return { allowed: { slot: 2 }, required: [], appended: [], slots: ["product_card.badges", "product_card.meta"] };
    case "product_main":
      return {
        allowed: {
          "buy_form": 1, reviews: 1, recommendations: 1, gallery: 1,
          "product_module": STOREFRONT_PRODUCT_MODULE_EMBEDS.length,
          "buy_form_part": STOREFRONT_BUY_FORM_PARTS.length,
        },
        required: ["buy_form"],
        appended: [],
        productModules: STOREFRONT_PRODUCT_MODULE_EMBEDS,
        buyFormParts: STOREFRONT_BUY_FORM_PARTS,
      };
    case "listing_main":
      return { allowed: { filters: 1, toolbar: 1, pagination: 1 }, required: [], appended: ["pagination"] };
    default:
      return NO_EMBEDS;
  }
}

/** When an island's client module loads. */
export const STOREFRONT_ISLAND_HYDRATION = ["load", "idle", "visible", "interaction"] as const;
export type StorefrontIslandHydration = (typeof STOREFRONT_ISLAND_HYDRATION)[number];

/**
 * The CSS functions a `style` attribute in app markup may call (lower case;
 * CSS function names ignore case): computing, colour and transform ones,
 * never one that loads or reads (`url()`, `image-set()`, `attr()`, `src()`).
 * Inline style is a permanent part of the contract: this list only grows.
 */
export const STOREFRONT_STYLE_FUNCTIONS = [
  "var", "calc", "min", "max", "clamp",
  "rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch", "color-mix",
  "linear-gradient", "radial-gradient", "conic-gradient",
  "repeating-linear-gradient", "repeating-radial-gradient", "repeating-conic-gradient",
  "translate", "translatex", "translatey", "translate3d", "rotate", "scale", "scalex", "scaley",
  "skew", "skewx", "skewy", "matrix", "cubic-bezier", "steps", "minmax", "repeat", "fit-content",
] as const;

/** Budgets the packer and the upload enforce, and the storefront holds a render to. */
export const STOREFRONT_COMPONENT_LIMITS = /* @__PURE__ */ (() => ({
  /** The compiled module (server side; loaded on an isolate's first render). */
  moduleBytes: 512 * 1024,
  /** The one stylesheet. */
  stylesheetBytes: 96 * 1024,
  /** One island's client module. */
  islandBytes: 64 * 1024,
  /** All islands together. */
  islandsBytes: 192 * 1024,
  /** The pixel (`storefront/pixel.js`), inlined into its frame. */
  pixelBytes: 64 * 1024,
  /** One public file (a font, an image). */
  publicFileBytes: 512 * 1024,
  /** All public files together. */
  publicBytes: 4 * 1024 * 1024,
  /** Public files per app. */
  publicFiles: 40,
  /** Markup one render answers. */
  htmlBytes: 256 * 1024,
  /**
   * One island's props (`<Island props>`, the JSON in its `data-props`),
   * counted inside `htmlBytes`. Larger props are left out and the island
   * mounts with none; fetch bigger data from the app's routes (`fetchApp`).
   */
  islandPropsBytes: 16 * 1024,
  /** Element nesting and element count of one render's markup. */
  htmlDepth: 48,
  htmlElements: 6_000,
  /**
   * Items (links and headings) one menu a skin gets carries at most (a
   * header's `menu` and `categories`, each footer menu): the store's header
   * menu (150 items) and its category cut (150) fit whole; a larger tree is
   * cut top levels first, each parent keeping its own link (its page lists
   * the rest), so every level stays reachable and a header that draws its
   * menu on computers and again in a phone drawer renders within
   * `htmlElements`.
   */
  menuItems: 300,
  /** A batch's wall time before the storefront falls back to its own blocks. */
  renderWallMs: 250,
  /** CPU one batch may use in its isolate. */
  renderCpuMs: 50,
  /** Jobs one batch carries (a listing's cards, the chrome, the sections). */
  batchJobs: 120,
  /** `image` settings one unit skin (header, footer, card, product page, listing) declares; they resolve with the layout read. */
  skinImages: 8,
} as const))();

/** Public file types an app may ship (fonts and images). */
export const STOREFRONT_PUBLIC_FILE_TYPES: Readonly<Record<string, string>> = {
  woff2: "font/woff2",
  woff: "font/woff",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
};

/** Where each compiled file sits in a package (and in R2 under the release). */
export const STOREFRONT_PACKAGE_DIR = "storefront";
export const STOREFRONT_MODULE_FILE = "storefront.js";
export const STOREFRONT_STYLESHEET_FILE = "styles.css";
/**
 * A theme whose header or footer draws on buyer pages (`buyerPages`) ships
 * the store's own reading of its stylesheet beside it: `styles.css` parsed,
 * checked and written again in ASCII (buyer-chrome-css.ts
 * `checkedBuyerChromeSheet`), its URLs relative to the release's files. The
 * pack writes it; the upload accepts it only when it is byte for byte what the
 * store writes from `styles.css`. Buyer pages import it from the store's own
 * path (`/_buyer-chrome/...`), never from the app's.
 */
export const STOREFRONT_BUYER_CHROME_FILE = "buyer-chrome.css";
export const storefrontIslandFile = (name: string) => `islands/${name}.js`;
export const storefrontPublicFile = (path: string) => `public/${path}`;

/** A file path inside the storefront part of a package: lower case, no `..`. */
export const STOREFRONT_FILE_PATH = /^(?:storefront\.js|styles\.css|buyer-chrome\.css|pixel\.js|islands\/[a-z][a-z0-9_-]{0,47}\.js|public\/(?:[a-z0-9][a-z0-9_-]{0,63}\/){0,3}[a-z0-9][a-z0-9_.-]{0,99})$/;

/** The content type a storefront file is served with; null for a path that is not one. */
export function storefrontFileContentType(path: string): string | null {
  if (!STOREFRONT_FILE_PATH.test(path) || path.includes("..")) return null;
  if (path.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  const extension = path.slice(path.lastIndexOf(".") + 1);
  return STOREFRONT_PUBLIC_FILE_TYPES[extension] ?? null;
}

/**
 * The digests the packer seals into the plugin bundle (like the listing
 * images'): one line `//# scalius-storefront {"<path>":"<sha256>",…}`. The
 * bundle's SHA-256, which the signature covers, thus pins every storefront
 * file; the upload, the file route and the isolate loader check each one.
 */
export const STOREFRONT_SEAL_PREFIX = "//# scalius-storefront ";

export function sealedStorefrontDigests(code: string): Record<string, string> {
  const start = code.lastIndexOf(STOREFRONT_SEAL_PREFIX);
  if (start < 0) return {};
  const line = code.slice(start + STOREFRONT_SEAL_PREFIX.length).split("\n", 1)[0] ?? "";
  try {
    const parsed = JSON.parse(line) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const digests: Record<string, string> = {};
    for (const [path, digest] of Object.entries(parsed)) {
      if (STOREFRONT_FILE_PATH.test(path) && typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest)) digests[path] = digest;
    }
    return digests;
  } catch {
    return {};
  }
}

// ── Data a component gets ─────────────────────────────────────────────────

/**
 * How a picture lies in the place a merchant put it: it fills its frame and
 * what does not fit is cut, or it is whole in it. The list may grow: treat an
 * unknown value as `fill`.
 */
export const STOREFRONT_PICTURE_FITS = ["fill", "whole"] as const;
export type StorefrontPictureFit = (typeof STOREFRONT_PICTURE_FITS)[number];

/** An image, ready for `<img>`: a URL, an optional `srcset` of renditions, the intrinsic size and alt text. */
export interface StorefrontImage {
  url: string;
  srcset: string | null;
  width: number | null;
  height: number | null;
  alt: string;
  /**
   * How the merchant laid it in this place, for a setting that says how large
   * its picture is drawn (`frame`): filling the frame (what does not fit is
   * cut) or whole in it, and the point to keep in view. The SDK's `Image`
   * follows both. Absent: your component's own way.
   */
  fit?: StorefrontPictureFit;
  focalPoint?: StorefrontFocalPoint;
}

/**
 * An icon the merchant chose, ready to draw with the SDK's `Icon`: one of the
 * store's outlines (`name`, and `nodes`: the SVG elements of a 24 x 24 drawing
 * without a colour of its own) or a picture of his own (`image`: show it whole).
 */
export interface StorefrontIcon {
  name: string | null;
  nodes: Array<[tag: string, attributes: Record<string, string>]>;
  image: StorefrontImage | null;
}

/**
 * An amount of money, as every app boundary carries it: integer minor units
 * of `currency` (ISO 4217), with the store's text for it on this page
 * (`formatted`, the format of the store's own prices).
 */
export interface StorefrontMoney {
  amountMinor: number;
  currency: string;
  formatted: string;
}

/** The kinds of a card's typed facts (`StorefrontProductCard.cardFacts`). The list only grows, at its end: skip a fact of a kind you do not know. */
export const STOREFRONT_CARD_FACT_KINDS = ["pack_size", "condition", "delivery"] as const;
export type StorefrontCardFactKind = (typeof STOREFRONT_CARD_FACT_KINDS)[number];

/** Who honours a warranty (`StorefrontWarranty.provider`). The list only grows, at its end: treat one you do not know as the store's. */
export const STOREFRONT_WARRANTY_PROVIDERS = ["brand", "store"] as const;
export type StorefrontWarrantyProvider = (typeof STOREFRONT_WARRANTY_PROVIDERS)[number];
/**
 * A warranty duration's unit (`StorefrontWarranty.duration.unit`). The list
 * only grows, at its end: show `summary` for one you do not know.
 * `lifetime` has no end date (its `value` is 0).
 */
export const STOREFRONT_WARRANTY_DURATION_UNITS = ["days", "months", "years", "lifetime"] as const;
export type StorefrontWarrantyDurationUnit = (typeof STOREFRONT_WARRANTY_DURATION_UNITS)[number];

/**
 * A warranty policy one or more of a product's SKUs have, as the buy form's
 * warranty row shows it (`StorefrontProductPage.product.warranties`, each
 * policy once; a SKU names its own by `warrantyId`).
 */
export interface StorefrontWarranty {
  /** The policy's id, which a SKU's `warrantyId` names. */
  id: string;
  name: string;
  /** Who honours it: the brand (manufacturer) or the store (`STOREFRONT_WARRANTY_PROVIDERS`). */
  provider: StorefrontWarrantyProvider;
  duration: { value: number; unit: StorefrontWarrantyDurationUnit };
  /** Days in which a faulty item is replaced; null without. */
  replacementDays: number | null;
  /** The merchant's terms (plain text); null without. */
  terms: string | null;
  /** The row's one-line summary in the page's language ("1 year brand warranty · 7-day replacement"). */
  summary: string;
}

/** One product as a card shows it. */
export interface StorefrontProductCard {
  id: string;
  title: string;
  url: string;
  /**
   * What the buyer pays: one SKU's price, the cheapest buyable SKU's when `priceVaries`. Never null: a
   * product whose price a buyer may not see (only after sign-in) is drawn by the store itself, and
   * reaches no skin, section or component.
   */
  price: StorefrontMoney;
  /** That same SKU's regular price while it is discounted, never another SKU's. */
  compareAt: StorefrontMoney | null;
  /** The price varies by option ("From …"). */
  priceVaries: boolean;
  /** That same SKU's whole percent off ("-50%"), rounded down; null without a discount. */
  percentOff: number | null;
  /** The photo. `width` and `height` are a rendition's, in the photo's own proportions; null for a photo of unknown size. */
  image: StorefrontImage | null;
  /** The second photo when the product has one; the component decides whether to show it (on hover, in a gallery). */
  hoverImage: StorefrontImage | null;
  soldOut: boolean;
  rating: { average: number; count: number } | null;
  /** Adds to the cart in place: no options, no buyer input, in stock (`data-scalius-action="add-to-cart"`). */
  quickAdd: boolean;
  /** Has options to choose on its page. */
  needsOptions: boolean;
  /**
   * The card's facts beside its key specs, typed by `kind`
   * (`STOREFRONT_CARD_FACT_KINDS`: `pack_size`, `condition` for a used or
   * refurbished product, `delivery` "Free delivery" or from the cheapest
   * rate), each in the store card's own words, the page's language and its
   * digits, in that order; only those the product has. Treat a kind you do
   * not know as text to show or skip. Absent from older stores.
   */
  cardFacts?: Array<{ kind: StorefrontCardFactKind; text: string }>;
  /**
   * The product's key specs, three at most: `key` the attribute's handle
   * (`StorefrontSpecification.key`), `value` as stored (a number in canonical
   * form, ASCII digits and a "." decimal, with its unit), `unit` a number
   * attribute's unit, else null. Absent from older stores. Related and
   * suggested products carry key specs, pack size, delivery and `fields` only
   * while the theme's card shows a facts line or a skin draws the card.
   */
  keySpecs?: Array<{ key?: string; label: string; value: string; unit: string | null }>;
  /**
   * The colours the product comes in: the colour option's values that have a
   * swatch colour (`#rrggbb`, the merchant's own from Products, never one
   * guessed from the name), five at most, and how many colours more there
   * are. Null without any. Absent from older stores.
   */
  swatches?: { values: Array<{ label: string; swatch: string }>; more: number } | null;
  /** Requested storefront-visible custom fields, keyed by namespace.key (money as `StorefrontMoney`). */
  fields: Record<string, CustomFieldWireValue | StorefrontMoney | StorefrontMoney[]>;
}

/** A navigation entry: a title, a store path or https link, and its children (three levels at most). */
export interface StorefrontMenuItem {
  title: string;
  url: string;
  children: StorefrontMenuItem[];
  /** The linked category's photo, when the item links a category that has one (a mega menu's tiles). */
  image?: StorefrontImage | null;
}

export interface StorefrontStoreInfo {
  name: string;
  /** The store's own home URL (`/` on the storefront origin). */
  url: string;
  logo: StorefrontImage | null;
  /**
   * The logo for dark pages: show it instead of `logo` while the store paints
   * its dark colours, on screens, under exactly these two selectors:
   * `:root[data-color-scheme="dark"]` (the dark scheme, the buyer's switch,
   * or the device once the store's script ran) and
   * `@media (prefers-color-scheme: dark) { :root[data-color-scheme="system"] }`
   * (the device's setting before or without JavaScript). Draw both images
   * and let CSS pick; load both eagerly. Null or absent: `logo` everywhere.
   */
  darkLogo?: StorefrontImage | null;
  /** The logo width on computers, in CSS pixels. */
  logoWidth: number;
}

/**
 * The store's own pages a header or footer links to, as root paths (the
 * store keeps every link on the page's market path). Put them in links and
 * forms; never write a path.
 * - `orders`: the signed-in buyer's order history; `trackOrder`: the guest
 *   order lookup.
 * - `inbox`: the buyer's messages with the store (a support link); a guest
 *   signs in first.
 * - `warrantyClaims`: the buyer's warranties, where a claim starts (a
 *   guest signs in first).
 * Older stores send only `home`, `search`, `cart` and `account`.
 */
export interface StorefrontRoutes {
  home: string;
  search: string;
  cart: string;
  account: string;
  orders?: string;
  trackOrder?: string;
  inbox?: string;
  warrantyClaims?: string;
}

/** What a header skin gets: the store, its header menu and the core routes. */
export interface StorefrontHeaderData {
  store: StorefrontStoreInfo;
  /** The header menu: three levels and `STOREFRONT_COMPONENT_LIMITS.menuItems` items at most. */
  menu: StorefrontMenuItem[];
  /** The top categories with their children, for a category menu (within the same bounds). */
  categories: StorefrontMenuItem[];
  /** `icon`: the one the merchant put before the words, null without one. Absent from older stores. */
  announcement: { text: string; url: string | null; icon?: StorefrontIcon | null } | null;
  /** The sign of the cart the merchant chose (a bag, a cart, a basket), the one the phone's bar has. Absent from older stores. */
  cartIcon?: StorefrontIcon;
  /** The store's own pages: put them in links and forms, never hard-code a path. */
  routes: StorefrontRoutes;
  /** The search form's query parameter. */
  searchParam: string;
  /**
   * Search within a category: the search form may also send
   * `searchScopeParam` (`category`) with one of these values (a category
   * handle; empty for the whole store), and the store answers from that
   * category's listing. The store's top published categories (40 at
   * most), in order. Absent from older stores.
   */
  searchScopes?: Array<{ title: string; value: string }>;
  searchScopeParam?: "category";
  /**
   * The page's market (Settings -> Markets): its country, currency and
   * language. `selection` is the country form (POST to `action` with
   * `country_code` and `return_to`), present only while the store sells at
   * more than one URL; send `returnTo` as it is, it says which language the
   * buyer reads. `languages` is the language form (POST to `action` with
   * `locale_code`, `country_code` = `country` and `return_to`), each language
   * named in itself, null while the page's market is read in one. Signed-in state is not data: one header serves every
   * buyer, so mark parts with the SDK's `whenSignedIn()` / `whenSignedOut()`
   * and the store shows the right ones in the buyer's browser. Absent from
   * older stores.
   */
  market?: {
    country: string | null;
    currency: string;
    language: string;
    selection: {
      action: string;
      returnTo: string;
      countries: Array<{ code: string; name: string; currency: string }>;
    } | null;
    /** Absent from older stores. */
    languages?: {
      action: string;
      returnTo: string;
      country: string;
      options: Array<{ locale: string; name: string; selected: boolean }>;
    } | null;
  };
  /**
   * The theme's phone navigation (Online store -> Theme): the menu drawer as
   * an accordion or one level at a time (`drill`), and whether the store
   * draws its bottom tab bar under this header on phones. The bar's menu tab
   * opens the element marked with `menuDrawer()` (a `popover` or a dialog).
   * The menu list may grow: treat an unknown value as `accordion`. Absent
   * from older stores.
   */
  phoneNavigation?: { menu: "accordion" | "drill"; tabBar: boolean };
  /**
   * The first selected homepage render unit, only when desktop and phone
   * agree: a core section or an app's. The kinds may grow: treat a lead of a
   * kind you do not know as none (`null`).
   */
  page?: {
    lead:
      | {
          kind: "core";
          type: string;
          /** The header's own app skin of that core section (same-plugin only): its skin id and resolved values. */
          skin?: { id: string; settings: StorefrontResolvedSettings };
        }
      | {
          kind: "app";
          pluginId: string;
          type: string;
          instanceId: string;
          /** Same-plugin settings only; media resolved, product lists empty. */
          settings?: StorefrontResolvedSettings;
        }
      | null;
  };
}

export interface StorefrontFooterData {
  store: StorefrontStoreInfo & {
    /**
     * The footer logo the merchant set (Theme settings, Logo), or `null`
     * without one: it is never the header's `logo` standing in, so draw
     * `footerLogo ?? logo` and compare nothing.
     */
    footerLogo: StorefrontImage | null;
    phone: string | null;
    email: string | null;
    address: string | null;
    /**
     * The merchant's footer words (the theme editor, Footer), in the page's
     * language: a line under the logo, a plain text about the store whose
     * paragraphs blank lines separate, and the name after ©
     * (`copyright ?? name`). Null where the merchant wrote none: draw
     * nothing. Absent from older stores.
     */
    tagline?: string | null;
    about?: string | null;
    copyright?: string | null;
    /**
     * The store's social profiles (Settings -> Store details), in the order
     * the merchant saved them; `[]` without any (draw no social band). Only
     * https profiles reach a skin. `network` is a lowercase identifier for
     * choosing your own glyph: from the host (`facebook`, `instagram`, ...),
     * else a whole word of the label, else the label's slug, else `link`.
     * It is not words: name a link without a label in the page's language.
     */
    social: Array<{
      network: string;
      url: string;
      /** The profile's id in Store details: stable across edits and reorders. Absent from older stores. */
      id?: string;
      /** The merchant's label, exactly as saved ("" without one): the link's accessible name. Absent from older stores. */
      label?: string;
      /**
       * The merchant's icon from Files, the image the store's own footer draws
       * (its 160px rendition, no `srcset`; `alt` is the label). Null without
       * one: draw your own glyph for `network`. Absent from older stores.
       */
      icon?: StorefrontImage | null;
    }>;
  };
  /** The footer menus, each a titled column. */
  menus: Array<{ title: string; items: StorefrontMenuItem[] }>;
  policies: Array<{ title: string; url: string }>;
  /** The store's newsletter sign-up endpoint is on (POST the form to `routes.newsletter`). */
  newsletter: boolean;
  /** The store's own pages, as the header gets them, and the newsletter sign-up endpoint. */
  routes: StorefrontRoutes & { newsletter: string };
  year: number;
}

/** What a product_card skin gets: the card, its place in its list, and whether it shows before the first scroll. */
export interface StorefrontProductCardData {
  product: StorefrontProductCard;
  position: number;
  aboveFold: boolean;
}

/** Storefront-visible custom fields, by `<namespace>.<key>` (JSON per type; money as `StorefrontMoney`). */
export type StorefrontFieldValues = Record<string, unknown>;

/** A page link: its title and store path. */
export interface StorefrontLink {
  title: string;
  url: string;
}

/** EMI: the store's lowest monthly instalment for a product (informational; the plan is chosen at checkout). */
export interface StorefrontInstallments {
  provider: string;
  months: number;
  monthly: StorefrontMoney;
}

/** A buyer's availability band: never a quantity. The list may grow: treat an unknown value as `untracked`: show no stock word. */
export type StorefrontAvailability = "untracked" | "out_of_stock" | "low_stock" | "in_stock";

/** What a product's media item is (`StorefrontProductMedia.kind`). The list only grows, at its end: treat one you do not know as a photo. */
export const STOREFRONT_PRODUCT_MEDIA_KINDS = ["image", "video"] as const;
export type StorefrontProductMediaKind = (typeof STOREFRONT_PRODUCT_MEDIA_KINDS)[number];

/**
 * One item of a product's gallery: a photo, or a video's poster with the
 * video (`kind: "video"`, `video.url` a file of the store to put in a
 * `<video>`). Draw the poster wherever a photo goes; play the video only
 * on the buyer's press. Absent `kind` (older stores): a photo.
 */
export interface StorefrontProductMedia extends StorefrontImage {
  kind?: StorefrontProductMediaKind;
  /** The video file and its length; null for a photo. */
  video?: { url: string; durationMs: number | null } | null;
}

/** The items a placed offer's kit lists on its host page, at most (its own page lists them all). */
export const STOREFRONT_PLACED_KIT_ITEMS_MAX = 6;

/**
 * How a kit's item reaches the buyer (`StorefrontKitComponent.delivery`),
 * from its own fulfilment setting: shipped or picked up, performed, a
 * licence key, or a file. A theme writes the words. The list only grows, at
 * its end: say nothing for a kind you do not know.
 */
export const STOREFRONT_KIT_DELIVERY_KINDS = ["physical", "service", "digital_key", "digital_file"] as const;
export type StorefrontKitDelivery = (typeof STOREFRONT_KIT_DELIVERY_KINDS)[number];

/** One included item of a kit, in the page's language and currency. */
export interface StorefrontKitComponent {
  productId: string;
  variantId: string;
  /** Its product's name. */
  title: string;
  /** Its product's page; null when that page is not public (link nothing then). */
  url: string | null;
  image: StorefrontImage | null;
  /** Its chosen option values (platform, format), in option order. */
  options: Array<{ name: string; value: string }>;
  /** How many of it one kit holds. */
  quantity: number;
  delivery: StorefrontKitDelivery;
  /** One unit's price. */
  price: StorefrontMoney;
}

/**
 * A SKU made of other SKUs: checkout sells it as one line and fulfils its
 * items. `price` is what one kit costs, `compareAt` its items at their
 * current prices; `availability` comes from its items (the scarcest one).
 */
export interface StorefrontKit {
  /**
   * Its items a buyer may read, in the merchant's order: never one whose
   * product is a draft, archived or deleted (`unavailableItems` counts them;
   * the kit is out of stock then). A placed offer's kit lists its first
   * `STOREFRONT_PLACED_KIT_ITEMS_MAX`; its own page lists all, at most 20.
   */
  components: StorefrontKitComponent[];
  /** How many items it holds, whatever `components` lists: link the kit's page for the rest. */
  componentCount: number;
  /** Items withheld from `components` because they are not for sale. */
  unavailableItems: number;
  price: StorefrontMoney;
  compareAt: StorefrontMoney;
  saving: StorefrontMoney;
  /** The saving in whole percent of `compareAt` (0 when none). */
  savingPercent: number;
  availability: StorefrontAvailability;
}

/**
 * A SKU of another product the merchant placed under this page's own
 * offers (a kit, a cross-sold SKU), in their order, at most 20. One that
 * cannot be bought now (out of stock, a draft, unpublished) is left out.
 * Buy it with `buyOffer(offer, "add" | "buy")` on a `<button>`.
 */
export interface StorefrontPlacedOffer {
  productId: string;
  variantId: string;
  /** Its product's name. */
  title: string;
  /** Its product's page. */
  url: string;
  sku: string | null;
  /** Its option values, in option order (`[]` for a product without options). */
  options: Array<{ name: string; value: string }>;
  image: StorefrontImage | null;
  price: StorefrontMoney;
  /** Its regular price while it is on sale, else a kit's items at their current prices; null otherwise. */
  compareAt: StorefrontMoney | null;
  /**
   * Its buy action works here, judged as on its own page: in stock, payable,
   * and brought to this page's buyers when it is a physical one. One cash can't pay for (a key, a download, a gift card, or a
   * kit holding one) is off only where nothing else can pay: the store lists
   * no way to pay but cash and holds no live gift card. Any other method, or
   * a live gift card, keeps it on, and checkout says what pays.
   * `availability` is its stock band.
   */
  available: boolean;
  /**
   * Its product asks the buyer for inputs (an engraving) before buying: link
   * its page (`url`, "Choose options") instead of a buy button. A
   * `buyOffer` button on it opens that page.
   */
  needsChoices: boolean;
  availability: StorefrontAvailability;
  /** Its contents when it is a kit; null otherwise. */
  kit: StorefrontKit | null;
  /**
   * The offered SKU's storefront-visible custom fields by `<namespace>.<key>`,
   * as a variant's `fields` holds the page's own SKUs' (a chip from a flag).
   * Absent from older stores.
   */
  fields?: StorefrontFieldValues;
}

/**
 * What a product_main skin and a product block get: the product as the core
 * product page shows it, priced in the page's market. Availability is a
 * band, never a quantity. The buy form (`<scalius-embed kind="buy_form">`)
 * is the only way to buy: it keeps price and stock current as the buyer
 * chooses options.
 */
export interface StorefrontProductPage {
  product: {
    id: string;
    title: string;
    url: string;
    brand: StorefrontLink | null;
    /** The merchant's description, sanitized by the store; "" without one. */
    descriptionHtml: string;
    /**
     * The merchant's other details tabs (Products, Details), in order, each
     * its title and its sanitized HTML; `[]` without any. Draw them in your
     * own tab set (beside the description and `<Reviews />`), or place
     * `<ProductModule name="description" />`, which draws them: not both.
     * Absent from older stores.
     */
    tabs?: Array<{ title: string; html: string }>;
    /**
     * The gallery, in its order, 20 at most: photos, and each video as its
     * poster (`kind: "video"` with the video file). Absent posters leave a
     * video out.
     */
    media: StorefrontProductMedia[];
    /** The price the page opens on (the lowest when options are priced differently). */
    price: StorefrontMoney;
    compareAt: StorefrontMoney | null;
    priceVaries: boolean;
    availability: StorefrontAvailability;
    rating: { average: number; count: number } | null;
    /**
     * The merchant's option axes, in order, with their values. `swatch` is the value's swatch colour (`#rrggbb`) from Products, null
     * without one; `swatchImage` its swatch image from Files, null without
     * one (absent from older stores). Draw the image, else the colour, else
     * the label: never guess a colour from the label's words.
     */
    options: Array<{ name: string; values: Array<{ label: string; swatch: string | null; swatchImage?: StorefrontImage | null }> }>;
    /** The SKU code of a product without options (its one SKU); null otherwise or without one. Absent from older stores. */
    sku?: string | null;
    /** Instalments (EMI) available for this product; null when none applies. Absent from older stores. */
    installments?: StorefrontInstallments | null;
    /** The buyer's SKUs (all of them, up to the catalog's 150; sold-out ones `available: false`), each with its value of every option, in option order. */
    variants: Array<{
      id: string;
      /** The merchant's SKU code (a "Product code"); null without one. Absent from older stores. */
      sku?: string | null;
      title: string;
      options: string[];
      price: StorefrontMoney;
      compareAt: StorefrontMoney | null;
      /**
       * What one unit costs from more units of this SKU on, as the cart
       * charges it: each quantity where the price changes, fewest first ("from
       * 10: ৳380 each"). `[]` when the quantity changes nothing. A signed-in
       * buyer's own prices are never here: this page is shared. Absent from
       * older stores.
       */
      quantityPrices?: Array<{ minQuantity: number; price: StorefrontMoney }>;
      available: boolean;
      image: StorefrontImage | null;
      /**
       * The id of the SKU's effective warranty in `warranties` (the
       * product's, its own), or null for none, as the buy form's warranty
       * row shows it for this SKU. To show the chosen SKU's as the buyer
       * chooses, place `<BuyFormPart name="warranty" />`. Absent from older stores.
       */
      warrantyId?: string | null;
      /**
       * The SKU's storefront-visible custom fields by `<namespace>.<key>`, as
       * `product.fields` holds the product's: an app's own per-SKU flag
       * (`<app id>.eligible`) or value. Absent from older stores.
       */
      fields?: StorefrontFieldValues;
      /**
       * The SKU's contents when it is a kit (its items, its price against
       * them, its band); null for an ordinary SKU. Absent from older stores.
       */
      kit?: StorefrontKit | null;
    }>;
    /**
     * Other products' SKUs the merchant placed under this page's own
     * offers, in order (`[]` without any). Absent from older stores.
     */
    placedOffers?: StorefrontPlacedOffer[];
    /**
     * How a parcel reaches this page's buyers: the store's delivery options
     * for their market with what each costs this product and when it arrives.
     * `[]` when nothing of the product is delivered. Absent from older stores.
     */
    delivery?: StorefrontDeliveryOption[];
    fields: StorefrontFieldValues;
    /**
     * Each warranty policy the SKUs have, once however many SKUs share it
     * (the SKUs name theirs by `warrantyId`); `[]` without any. Absent from
     * older stores.
     */
    warranties?: StorefrontWarranty[];
    /** Home first, the product last. */
    breadcrumbs: StorefrontLink[];
    /**
     * What the buyer types or picks before buying (engraving, gift wrap), in
     * the buy form's order: an island reads the answers with
     * `context.product.state().inputs[key]`. Absent from older stores.
     */
    buyerInputs?: StorefrontBuyerInput[];
    /**
     * The product's specifications, the rows of the store's specification
     * table in its order (the merchant's attribute groups, then rows).
     * `keySpec` marks the rows the store shows as key specs (highlights,
     * cards, compare). Plain text. Absent from older stores.
     */
    specifications?: StorefrontSpecification[];
  };
}

/** One way a product is delivered (`StorefrontProductPage.product.delivery`). */
export interface StorefrontDeliveryOption {
  id: string;
  /** The merchant's name for it ("Inside Dhaka"). */
  name: string;
  /** What it costs this product, worded ("৳60", "free"); null when only the checkout knows. */
  price: string | null;
  /**
   * The days it arrives for an order placed today, in the store's calendar
   * (`YYYY-MM-DD`), and their words in the page's language ("2 to 4
   * January"). Always say the late day too, never `from` alone. Null: the
   * merchant promises none, so say none.
   */
  arrives: { from: string; by: string; text: string } | null;
}

/** One row of a product's specifications (`StorefrontProductPage.product.specifications`). */
export interface StorefrontSpecification {
  /**
   * The attribute's handle ("author"): the same in every language, and kept
   * when the merchant renames the attribute. Ask for the attribute you know by
   * it and never require it: another shop has none, or gave it another handle.
   * Absent from older stores.
   */
  key?: string;
  /** The attribute group; null outside one. */
  group: string | null;
  label: string;
  /**
   * The value as stored: a number in canonical form with its unit ("15.6
   * inch", ASCII digits and a "." decimal; the store's table writes the
   * number in the page's digits).
   */
  value: string;
  /** A number attribute's unit ("inch"); null otherwise. */
  unit: string | null;
  keySpec: boolean;
}

/** One buyer input of the buy form. */
export interface StorefrontBuyerInput {
  key: string;
  /**
   * `file`: an app's upload input (its answer is upload ids the buy form's
   * own control makes). `date`: a day (`2027-01-05`), with one of the store's
   * times where it offers any (`2027-01-05T14:30`, `2027-01-05T10:00-12:00`).
   * The list may grow: leave an input of a type you do
   * not know to the buy form's `inputs` part.
   */
  type: "text" | "textarea" | "select" | "checkbox" | "date" | "file";
  label: string;
  required: boolean;
  /** text and textarea; null without a limit. */
  maxLength: number | null;
  /** select choices; empty otherwise. */
  options: Array<{ value: string; label: string }>;
}

/**
 * Why the buy form refused the buyer's last add or Buy now
 * (`StorefrontProductState.error`), as the form says so:
 *
 * - `option_required`: an option is not chosen yet; the form asks for it
 *   under that option, until the buyer chooses it.
 * - `input_invalid`: a buyer input is missing or too long; the form says so
 *   under the field, until the buyer fixes the last one.
 * - `unavailable`: the chosen SKU is sold out, or no SKU has that choice.
 * - `quantity_limit`: the quantity is more than one cart line may hold.
 * - `failed`: anything else (the cart could not be saved, the store refused
 *   the line); the buyer can try again.
 *
 * The last three go as soon as the buyer changes the SKU, quantity, an
 * answer or the purchase option. Codes are only ever added, at the end of
 * the list, never renamed or removed: treat a code you do not know as
 * `failed`.
 */
// Written out as its type too, so the sealed declaration is this list (a code
// is added at its end) and emitting it infers nothing.
export const STOREFRONT_PRODUCT_ERRORS: readonly ["option_required", "input_invalid", "unavailable", "quantity_limit", "failed"] =
  ["option_required", "input_invalid", "unavailable", "quantity_limit", "failed"];
export type StorefrontProductError = (typeof STOREFRONT_PRODUCT_ERRORS)[number];

/** The buy form as the buyer has it now (`context.product`). */
export interface StorefrontProductState {
  /** The chosen SKU; null until the buyer has chosen every option. */
  variantId: string | null;
  quantity: number;
  /** Buyer input answers by key (`buyerInputs`); a checkbox is "true" when ticked. */
  inputs: Record<string, string>;
  /** Every purchase option the buyer chose, one per app, sorted by id; empty for a one-time purchase. Absent from older stores. */
  purchaseOptions?: string[];
  /** The chosen SKU can be bought now (chosen, in stock, and the store sells it); false until one is chosen. Absent from older stores. */
  available?: boolean;
  /** An add or Buy now is in flight; the form takes no other until it ends. Absent from older stores. */
  busy?: boolean;
  /** Why the form refused the last add or Buy now, while it still says so (`StorefrontProductError`: treat an unknown code as `failed`); null otherwise. Absent from older stores. */
  error?: StorefrontProductError | null;
}

/** What a listing_main skin gets: the listing as the core listing page shows it (this page of it). */
export interface StorefrontListingPage {
  /** What the listing lists. The list may grow: treat an unknown value as `collection`. */
  kind: "category" | "collection" | "brand" | "search";
  title: string;
  /** The merchant's description on the first page, sanitized by the store; null otherwise. */
  descriptionHtml: string | null;
  /** The listing's banner image, when the theme shows one. */
  image: StorefrontImage | null;
  cards: StorefrontProductCard[];
  /** Products in the whole listing (a lower bound when `totalIsCapped`). */
  total: number;
  totalIsCapped: boolean;
  page: number;
  pageCount: number;
  /** Home and the published ancestors (empty on search). */
  breadcrumbs: StorefrontLink[];
  fields: StorefrontFieldValues;
  /** A category's published child categories, in order (empty on other listings). Absent from older stores. */
  children?: Array<StorefrontLink & { image: StorefrontImage | null }>;
  /**
   * How the merchant placed the listing's filters (the theme's listing
   * filters, or this listing's own template), which the `filters` embed
   * draws: `sidebar` (a column beside the results) or `bar` (a row of
   * dropdowns over a full-width grid). Lay the page out around it; a skin
   * never chooses another. The list may grow: treat an unknown value as
   * `sidebar`. Absent when the listing shows no filters (too few products, or
   * the theme hides them), and from older stores.
   */
  filters?: { placement: "sidebar" | "bar" };
}

/** A category, collection or brand as a tile shows it. */
export interface StorefrontTile {
  id: string;
  title: string;
  url: string;
  image: StorefrontImage | null;
  /** A collection's own products (collections sections only); empty otherwise. */
  cards: StorefrontProductCard[];
}

/** A product source as a section shows it: its title, its listing ("View all"; null without one) and its first cards. */
export interface StorefrontProductList {
  title: string;
  url: string | null;
  cards: StorefrontProductCard[];
}

// ── Core section projections ──────────────────────────────────────────────
//
// What a core section's skin gets as `data.settings`: a projection of the
// section the merchant filled in, declared here and versioned on its own, so
// core can change how it stores a section while skins keep reading this. The
// host maps core's settings to these in one place; a projection only gains
// optional fields within its version. Hidden blocks are left out.

/** Where a photo's subject is, in percent of its width (`x`) and height (`y`). */
export interface StorefrontFocalPoint {
  x: number;
  y: number;
}

/** A delivery-facts strip's facts, as the store words them. */
export interface StorefrontDeliveryFacts {
  kind: "delivery-facts";
  /** `icon`: the store's for this fact, or the merchant's choice; null where he wants none. Absent from older stores. */
  items: Array<{ title: string; detail: string; icon?: StorefrontIcon | null }>;
}

/** One public field of an object a section shows, formatted once by the store. */
export interface StorefrontObjectFieldView {
  key: string;
  name: string;
  /** The field's value in parts, in order. The kinds may grow: skip a part of a kind you do not know. */
  parts: Array<
    | { kind: "text"; text: string }
    | { kind: "link"; href: string; label: string; external: boolean }
    | { kind: "color"; value: string }
    | { kind: "image"; asset: { id: string; url: string; alt: string; width: number | null; height: number | null } }
  >;
  list: boolean;
}

/** A running promotion's end (ISO 8601); null once it ended or when it is unknown. */
export interface StorefrontPromotionEnd {
  endsAt: string;
}

/**
 * The words around a section's heading, the same on every type that has them:
 * a few small ones above it, a sentence under it and one button. Absent while
 * the merchant left them empty. Draw them, and the theme editor offers them
 * under your design; it offers none a design does not draw. `cta` null: the
 * merchant wants no link; absent on a section of products: draw its list's
 * own (`products.url`).
 */
export interface StorefrontSectionWords {
  eyebrow?: string;
  text?: string;
  cta?: { label: string; href: string } | null;
}

export interface StorefrontHeroSkinSettings {
  /** A low strip inside the page's margins, a photo from edge to edge, or one beside its words. The list may grow: treat an unknown value as `strip`. */
  layout: "cover" | "inset" | "half" | "trio" | "strip";
    /** Most of the window's height, or two thirds of it. */
    tall: boolean;
    /** Where the words stand; treat an unknown value as `start`. */
    words: "start" | "middle";
    /** The colour beside the photo of a `half`; treat an unknown value as `soft`. */
    ground: "soft" | "accent" | "brand" | "dark";
  slides: Array<{
    image: StorefrontImage | null;
    phoneImage?: StorefrontImage | null;
    focalPoint: StorefrontFocalPoint;
    phoneFocalPoint?: StorefrontFocalPoint;
    /** The merchant's own choice (`whole`: nothing is cut). Absent: whole for a slide without words (its words are in the picture), else as your design needs. */
    fit?: StorefrontPictureFit;
    phoneFit?: StorefrontPictureFit;
    alt: string;
    eyebrow?: string;
    heading?: string;
    text?: string;
    buttonLabel?: string;
    link: string | null;
    /** The product the slide shows (title, photo, price and old price, availability); null when it is not public. */
    product?: StorefrontProductCard | null;
  }>;
}

export interface StorefrontUspStripSkinSettings {
  eyebrow?: string; text?: string;
  heading?: string;
  /** The list may grow: treat an unknown value as `icons`. */
  style: "icons" | "line";
  source: StorefrontDeliveryFacts | { kind: "custom"; items: Array<{ title: string; detail: string; icon?: StorefrontIcon | null }> };
}

export interface StorefrontCategoryTilesSkinSettings {
  eyebrow?: string; text?: string; cta?: { label: string; href: string } | null;
  /** The list may grow: treat an unknown value as `round`. */
  style: "round" | "tiles" | "tall" | "wide";
  title: string;
  categories: StorefrontTile[];
  /** Whether the categories' pictures fill their frames or show whole. Absent: your design's own way. */
  photos?: StorefrontPictureFit;
}

export interface StorefrontCollectionsSkinSettings {
  /** The list may grow: treat an unknown value as `large`. */
  carousel: "large" | "compact";
  /** Each collection with its own products (`cards`); none until the merchant picks them (see `data.cards`). */
  collections: StorefrontTile[];
  title?: string;
}

export interface StorefrontProductRailSkinSettings {
  eyebrow?: string; text?: string; cta?: { label: string; href: string } | null;
  title: string;
  products: StorefrontProductList;
  limit: number;
}

export interface StorefrontProductGridSkinSettings {
  eyebrow?: string; text?: string; cta?: { label: string; href: string } | null;
  title: string;
  products: StorefrontProductList;
  columns: number;
  rows: number;
}

export interface StorefrontDealBlockSkinSettings {
  eyebrow?: string; text?: string; cta?: { label: string; href: string } | null;
  title: string;
  products: StorefrontProductList;
  promotion?: StorefrontPromotionEnd | null;
}

export interface StorefrontProductTabsSkinSettings {
  eyebrow?: string; text?: string; cta?: { label: string; href: string } | null;
  title: string;
  tabs: Array<{ label: string; products: StorefrontProductList }>;
  limit: number;
}

export interface StorefrontShopBySkinSettings {
  eyebrow?: string; text?: string; cta?: { label: string; href: string } | null;
  title: string;
  cards: Array<{ image: StorefrontImage | null; title: string; subtitle?: string; href: string; fit?: StorefrontPictureFit; focalPoint?: StorefrontFocalPoint }>;
}

export interface StorefrontBannerMosaicSkinSettings {
  eyebrow?: string; text?: string; cta?: { label: string; href: string } | null;
  heading?: string;
  tiles: Array<{ image: StorefrontImage | null; alt: string; href: string | null; fit?: StorefrontPictureFit; focalPoint?: StorefrontFocalPoint }>;
}

export interface StorefrontLookbookSkinSettings {
  /** How the merchant laid the picture in its place: pass both to the SDK's `Image`. Absent: your design's own way. */
  fit?: StorefrontPictureFit;
  focalPoint?: StorefrontFocalPoint;
  eyebrow?: string; text?: string; cta?: { label: string; href: string } | null;
  title: string;
  image: StorefrontImage | null;
  products: StorefrontProductList;
  /** The list may grow: treat an unknown value as `tall`. */
  photo: "tall" | "square";
}

export interface StorefrontBannerSkinSettings {
  /** How the merchant laid the picture in its place: pass both to the SDK's `Image`. Absent: your design's own way. */
  fit?: StorefrontPictureFit;
  focalPoint?: StorefrontFocalPoint;
  eyebrow?: string;
  /** The list may grow: treat an unknown value as `full`. */
  layout: "full" | "two-up" | "four-up";
  heading: string;
  text: string;
  image: StorefrontImage | null;
  cta: { label: string; href: string } | null;
  /** Where the whole banner leads when it has no button (its words and button are drawn in the picture). */
  link?: string | null;
}

export interface StorefrontBrandWallSkinSettings {
  eyebrow?: string; text?: string; cta?: { label: string; href: string } | null;
  title: string;
  /** The list may grow: treat an unknown value as `rail`. */
  style: "grid" | "rail";
}

/**
 * The layouts may grow: draw an unknown layout as `rich-text` from its
 * `heading` and `body`, or nothing without them. `imageSide` may grow too:
 * treat an unknown value as `start`.
 */
export type StorefrontEditorialSkinSettings =
  | { layout: "rich-text"; heading: string; body: string; eyebrow?: string; cta?: { label: string; href: string } | null }
  | { layout: "image-with-text"; heading: string; body: string; image: StorefrontImage | null; imageSide: "start" | "end"; eyebrow?: string; cta?: { label: string; href: string } | null; fit?: StorefrontPictureFit; focalPoint?: StorefrontFocalPoint }
  | { layout: "multicolumn"; heading: string; columns: Array<{ title: string; text: string; icon?: StorefrontIcon | null }>; eyebrow?: string; cta?: { label: string; href: string } | null }
  | { layout: "testimonial"; quotes: Array<{ quote: string; author: string }> };

export interface StorefrontFaqSkinSettings {
  eyebrow?: string; text?: string; cta?: { label: string; href: string } | null;
  heading: string;
  items: Array<{ question: string; answer: string }>;
}

export interface StorefrontSpecificationsSkinSettings {
  eyebrow?: string; text?: string;
  heading: string;
  /** The connected custom field's object fields, when the section names one (they replace `rows`). */
  objectFields?: StorefrontObjectFieldView[];
  rows: Array<{ label: string; value: string }>;
}

export interface StorefrontUtilityCardsSkinSettings {
  eyebrow?: string; text?: string;
  heading?: string;
  cards: Array<{ title: string; text: string; href: string; icon?: StorefrontIcon | null }>;
}

export interface StorefrontSeoTextSkinSettings {
  eyebrow?: string; cta?: { label: string; href: string } | null;
  heading: string;
  body: string;
}

export interface StorefrontNewsletterSkinSettings {
  /** How the merchant laid the picture in its place: pass both to the SDK's `Image`. Absent: your design's own way. */
  fit?: StorefrontPictureFit;
  focalPoint?: StorefrontFocalPoint;
  eyebrow?: string;
  heading: string;
  text: string;
  image?: StorefrontImage | null;
  /** The list may grow: treat an unknown value as `optional`. */
  email?: "optional" | "required" | "hidden";
  whatsapp?: boolean;
  buttonLabel?: string;
}

/** Each skinnable core section type's projection (`data.settings` of a `section:<type>` skin). */
export interface StorefrontSectionSkinSettings {
  hero: StorefrontHeroSkinSettings;
  "usp_strip": StorefrontUspStripSkinSettings;
  "category_tiles": StorefrontCategoryTilesSkinSettings;
  collections: StorefrontCollectionsSkinSettings;
  "product_rail": StorefrontProductRailSkinSettings;
  "product_grid": StorefrontProductGridSkinSettings;
  "deal_block": StorefrontDealBlockSkinSettings;
  "product_tabs": StorefrontProductTabsSkinSettings;
  lookbook: StorefrontLookbookSkinSettings;
  banner: StorefrontBannerSkinSettings;
  "shop_by": StorefrontShopBySkinSettings;
  "banner_mosaic": StorefrontBannerMosaicSkinSettings;
  "brand_wall": StorefrontBrandWallSkinSettings;
  editorial: StorefrontEditorialSkinSettings;
  faq: StorefrontFaqSkinSettings;
  specifications: StorefrontSpecificationsSkinSettings;
  "utility_cards": StorefrontUtilityCardsSkinSettings;
  "seo_text": StorefrontSeoTextSkinSettings;
  newsletter: StorefrontNewsletterSkinSettings;
}
/** A core section type a skin may draw (`section:<type>`). */
export type StorefrontSkinnableSection = keyof StorefrontSectionSkinSettings;

/**
 * The projection version of each skinnable core section type, as
 * `StorefrontSectionSkinData.version` carries it. A projection only gains
 * optional fields within its version.
 */
export const STOREFRONT_SECTION_SKIN_PROJECTIONS = {
  hero: 1,
  "usp_strip": 1,
  "category_tiles": 1,
  collections: 1,
  "product_rail": 1,
  "product_grid": 1,
  "deal_block": 1,
  "product_tabs": 1,
  lookbook: 1,
  banner: 1,
  "shop_by": 1,
  "banner_mosaic": 1,
  "brand_wall": 1,
  editorial: 1,
  faq: 1,
  specifications: 1,
  "utility_cards": 1,
  "seo_text": 1,
  newsletter: 1,
} as const satisfies Record<StorefrontSkinnableSection, number>;

/**
 * What a core section's skin (`section:<type>`) gets: the section's
 * projection (`StorefrontSectionSkinSettings[type]`, at the projection
 * `version`) and the store data it shows beyond its settings.
 */
export interface StorefrontSectionSkinData<Settings = Record<string, unknown>> {
  type: string;
  /** The projection's version (`STOREFRONT_SECTION_SKIN_PROJECTIONS[type]`), not core's section version. */
  version: number;
  settings: Settings;
  /** Store data the section shows beyond its settings: a brand wall's brands. */
  tiles: StorefrontTile[];
  /** A collections section's newest products when no collection has any; an endless grid's first page; the newest three of a hero without a slide. */
  cards: StorefrontProductCard[];
  /**
   * The section holds the first photos buyers see before scrolling (the
   * homepage's lead section): load its first row of photos eagerly, as the
   * core section does. Absent or false everywhere else.
   */
  aboveFold?: boolean;
}

/** A section's settings as its component gets them: every image, product source, link and list resolved. */
export type StorefrontResolvedSettings = Record<string, StorefrontResolvedValue>;
export type StorefrontResolvedValue =
  | string
  | number
  | boolean
  | string[]
  | StorefrontImage
  | StorefrontIcon
  | StorefrontProductCard
  | StorefrontProductCard[]
  | Array<Record<string, string | number | boolean | StorefrontImage | StorefrontIcon | null>>
  | null;

/** The page around a render. */
export interface StorefrontRenderContext {
  store: {
    name: string;
    /** The page market's currency (ISO 4217). */
    currency: string;
    /**
     * The store's own currency (ISO 4217): the one an app's settings amounts
     * are in (a price table). `currency` unless the page's market sells in
     * another. Absent from older stores.
     */
    storeCurrency?: string;
    /** The page's language and the store's country (BCP 47: `en-US`, `bn-BD`); format with the SDK's `formatNumber`, `plural`, `formatDate`. */
    locale: string;
    /** The page's language (BCP 47: `en`, `bn`, `pt-BR`); pick words with the SDK's `t`. */
    language: string;
    /** The store's IANA time zone (Settings -> Store details), for dates a merchant typed. */
    timeZone: string;
    /**
     * The store's logo (Online store -> Theme), the one its header draws; null
     * without one. Every unit gets it, so a card or product skin can show the
     * store's mark without reading another unit's markup. Absent from older stores.
     */
    logo?: StorefrontImage | null;
    /**
     * The logo for dark pages, beside `logo`, swapped by the same two selectors
     * as the header data's `darkLogo`; null without one. Absent from older stores.
     */
    darkLogo?: StorefrontImage | null;
  };
  /**
   * The page's kind and path. The kinds may grow: treat an unknown value as
   * `other`. `buyer`: one of the buyer's own pages (the account, the
   * receipt, order tracking, warranty claims, the gift-card balance, the
   * newsletter pages), where only a header or footer skin with `buyerPages:
   * true` draws, rebuilt inert inside a shadow root (packages/plugin-sdk/docs/private-pages.md):
   * hide what a buyer does not need there (search, category rows). Its `path`
   * is then the page's first segment only (`/account`), never an order's or a
   * claim's own path.
   */
  page: { kind: "home" | "landing" | "product" | "listing" | "search" | "cart" | "page" | "buyer" | "other"; path: string };
  /** The app's file base URL (`/_x/<plugin id>/<release>/`): its public files are under `public/`. */
  assets: string;
  /** The theme editor's preview: components may mark editable text (`editable()`). */
  preview: boolean;
  /**
   * The app's own: its settings it declares `public` (manifest `settings[].public`),
   * defaults filled and translatable text in the page's language: a plan's
   * price, a policy link. Never a secret. Absent from older stores.
   */
  app?: { settings: Record<string, string | number | boolean | string[] | null> };
}

interface SkinJobBase {
  id: string;
  kind: "skin";
  /** The manifest skin id. */
  component: string;
  /** The merchant's values for the skin: no products; a unit skin's `image` settings as `StorefrontImage | null`. */
  settings: StorefrontResolvedSettings;
}

/** One skin call, by the target the skin declared. The targets may grow: draw nothing for a target you do not know. */
export type StorefrontSkinJob =
  | (SkinJobBase & { target: "header"; data: StorefrontHeaderData })
  | (SkinJobBase & { target: "footer"; data: StorefrontFooterData })
  | (SkinJobBase & { target: "product_card"; data: StorefrontProductCardData })
  | (SkinJobBase & { target: "product_main"; data: StorefrontProductPage })
  | (SkinJobBase & { target: "listing_main"; data: StorefrontListingPage })
  | (SkinJobBase & {
    target: `section:${string}`;
    /** The theme's id of the section placement. */
    instanceId: string;
    data: StorefrontSectionSkinData;
  });

export type StorefrontRenderJob =
  | {
    id: string;
    kind: "section";
    /** Published records from the section's declared public object reads (money fields as `StorefrontMoney`). */
    objects?: Record<string, { records: Array<{ id: string; handle: string | null; data: Record<string, unknown> }>; fields: Record<string, string> }>;
    /** The manifest section type. */
    type: string;
    /** The theme's id of this placement. */
    instanceId: string;
    settings: StorefrontResolvedSettings;
  }
  | StorefrontSkinJob
  | StorefrontComponentJob;

interface ComponentJobBase {
  id: string;
  kind: "component";
  /** The manifest component type (`storefront.components`). */
  type: string;
  /** The merchant's values for its placement (product slots), else its defaults; no images or products. */
  settings: StorefrontResolvedSettings;
}

/** An app component, at one of its targets. */
export type StorefrontComponentJob =
  | (ComponentJobBase & {
    target: StorefrontProductSlot;
    /** The theme's id of this placement (the product page's app blocks). */
    instanceId: string;
    data: StorefrontProductPage;
    /**
     * Published records from the component's declared public object reads
     * (`storefront.components[].reads`), for the product shown: a read bound
     * to `{ key: "product" }` holds that product's records (money
     * fields as `StorefrontMoney`). A type that is not public is absent.
     */
    objects?: Record<string, { records: Array<{ id: string; handle: string | null; data: Record<string, unknown> }>; fields: Record<string, string> }>;
  })
  | (ComponentJobBase & {
    target: StorefrontProductCardSlot;
    /** The card it draws on (the projection a product_card skin gets). */
    data: StorefrontProductCardData;
  })
  | (ComponentJobBase & { target: Exclude<StorefrontComponentSlot, StorefrontProductSlot | StorefrontProductCardSlot> })
  | (ComponentJobBase & {
    target: "page";
    /** What the app's proxy route answered as the page's `props` (JSON; escaped like any other text). */
    props: Record<string, unknown>;
  });

export interface StorefrontRenderBatch {
  abi: typeof STOREFRONT_COMPONENT_ABI;
  context: StorefrontRenderContext;
  jobs: StorefrontRenderJob[];
}

export type StorefrontRenderResult = { id: string; html: string } | { id: string; error: string };

export interface StorefrontRenderReply {
  abi: typeof STOREFRONT_COMPONENT_ABI;
  results: StorefrontRenderResult[];
}

/** What a storefront module exports by default (`defineStorefront`). */
export interface StorefrontModule {
  abi: typeof STOREFRONT_COMPONENT_ABI;
  render(batch: StorefrontRenderBatch): StorefrontRenderReply;
}

// ── Islands (in the buyer's browser) ──────────────────────────────────────

/** What an island's `mount` gets besides its element and props. */
/** The most product suggestions one `searchSuggestions` call answers. */
export const STOREFRONT_SEARCH_SUGGESTIONS_MAX = 7;

/** One product the store's search suggests for a typed query (`StorefrontIslandContext.searchSuggestions`). */
export interface StorefrontSearchSuggestion {
  productId: string;
  title: string;
  /** The product's page on this presence. */
  url: string;
  image: StorefrontImage | null;
  /** What the buyer pays (the lowest when `priceVaries`). */
  price: StorefrontMoney;
  /** The regular price while discounted. */
  compareAt: StorefrontMoney | null;
  /** The price varies by option ("From …"). */
  priceVaries: boolean;
  /** Something of it can be bought now. */
  available: boolean;
}

/**
 * One cart line as an island reads it (`StorefrontIslandContext.cart`): the
 * line, and of the apps' parts only the calling app's own.
 */
export interface StorefrontCartLine {
  /** The line's key in the cart: what `setLineInput` names in `lineKeys`. */
  lineKey: string;
  productId: string;
  variantId: string;
  title: string;
  quantity: number;
  /** One unit as the buyer pays it (its add-ons included). */
  unitPrice: StorefrontMoney;
  /** This app's line inputs that apply to the line (`checkout.lineInputs` keys, without the app id), answered or not. */
  inputs: string[];
  /** This app's answers on the line, by key (without the app id). */
  answers: Record<string, string>;
  /**
   * This app's inputs on the line that need a decision before checkout
   * (`decision`) and have no answer (keys without the app id). Absent from
   * older stores.
   */
  undecided?: string[];
  /**
   * This app's add-ons on the line, as the cart's last check priced them
   * ("Protection ৳350"), in the one add-on shape (`LineAddOn`, money as
   * `StorefrontMoney`): `total`, what it adds to the line in all, exactly;
   * `amount`, what each unit (`per: "unit"`) or each bundle unit
   * (`per: "bundle"`: a kit or an app's bundle sold as one line, whose
   * quantity is its bundle units) pays, or null when no one amount is exact;
   * `units`, how many of those the line holds (`total = amount × units`). A
   * free extra is 0. `per` may grow: show `total` for a `per` you do not know.
   */
  addOns: Array<{ title: string; total: StorefrontMoney; amount: StorefrontMoney | null; per: "unit" | "bundle"; units: number | null }>;
}

/**
 * What `setLineInput` did: `changed` lines (0 when every line already had the
 * answer), or why nothing changed: the buyer went back from the confirmation
 * (`cancelled`), the key is not one of this app's inputs (`unknown_input`),
 * a named line does not take it (`not_applicable`), the store refused the
 * answer as given and the cart was left as it was (`refused`, with the
 * check's `code`: `properties_invalid`, `properties_required` or
 * `confirmation_required`), or the cart could not be checked or saved
 * (`failed`). On success the changed lines carry the store's price and add-ons.
 * The reasons may grow: treat an unknown reason as `failed`.
 */
export type StorefrontLineInputResult =
  | { ok: true; changed: number }
  | { ok: false; reason: "cancelled" | "unknown_input" | "not_applicable" | "failed" }
  | { ok: false; reason: "refused"; code: string };

/**
 * What `decide` did: `changed` lines (0: nothing was undecided), or why
 * nothing changed: the buyer went back from the agreement (`cancelled`), one
 * of the app's inputs needs a decision but names no `proceedWith` choice, so
 * the buyer chooses it on the line (`undecided`), or the cart could not be
 * checked or saved (`failed`). The reasons may grow: treat an unknown reason
 * as `failed`.
 */
export type StorefrontDecideResult =
  | { ok: true; changed: number }
  | { ok: false; reason: "cancelled" | "undecided" | "failed" };

/** What `onCart` tells a listener (see there). */
export interface StorefrontCartSummary {
  count: number;
  subtotal: StorefrontMoney;
}

export interface StorefrontIslandContext {
  pluginId: string;
  /** The app's file base URL (its public files are under `public/`). */
  assets: string;
  /** The page's language (BCP 47). */
  language: string;
  currency: string;
  /** Formats an amount (integer minor units of its currency) as the store does. */
  formatMoney(money: { amountMinor: number; currency: string }): string;
  /** Opens the cart drawer. */
  openCart(): void;
  /**
   * Adds a simple product to the cart from its URL and opens the cart, as a
   * card's quick add does. False when the product needs its page (options,
   * buyer input, sold out): navigate there.
   */
  quickAdd(productUrl: string): Promise<boolean>;
  /**
   * Adds a SKU to the cart and opens the cart: a product without buyer
   * inputs of its own, one-time or under one of this app's own purchase
   * options (`<app id>.<key>`), which the app prices at checkout. `inputs`
   * are this app's own line inputs by key (manifest `checkout.lineInputs`,
   * without the app id): the line carries them as `<app id>.<key>` and
   * checkout checks them like the buy form's. False when it can't be added
   * here (sold out, the product's own buyer inputs, another app's option or
   * input, a value its input refuses): navigate to its page. Absent from
   * older stores.
   */
  addLine?(line: { variantId: string; quantity?: number; purchaseOption?: string; inputs?: Record<string, string> }): Promise<boolean>;
  /**
   * Calls the cart's listener now and on every change; returns the
   * unsubscribe. `count` is the units in the cart; `subtotal` is its lines
   * at the unit prices the store last priced them at (each line's add-ons
   * included, as the cart shows them) times their quantities, summed in
   * integer minor units: before discounts, delivery and tax, so it is the
   * cart's figure before checkout, never the amount to pay.
   */
  onCart(listener: (cart: StorefrontCartSummary) => void): () => void;
  /**
   * The cart's lines and this app's line inputs on them, read and changed
   * through the store (never its markup). `lines()` checks the cart with the
   * store and answers each line with this app's applicable inputs, answers
   * and add-ons. `setLineInput` sets one of this app's inputs (`key`, without
   * the app id; `value` null clears it) on the named lines, or, without
   * `lineKeys`, on every line it applies to (null: every line that has an
   * answer): one cart change, checked once, the host's own action. A choice
   * that needs confirmation is asked once, in the host's dialog. Absent from
   * older stores.
   */
  cart?: {
    lines(): Promise<StorefrontCartLine[]>;
    setLineInput(change: LineInputChange): Promise<StorefrontLineInputResult>;
    /**
     * What Place order does for this app's inputs that need a decision: asks
     * the buyer once, in the host's dialog, to agree to each input's
     * `proceedWith` choice (naming the items), then sets it on every
     * undecided line in one cart change, checked once. Call it before your
     * own "Proceed to checkout". Absent from older stores.
     */
    decide?(): Promise<StorefrontDecideResult>;
  };
  /** Calls the app's public routes through the storefront proxy (`/apps/<plugin id>/<path>`). */
  fetchApp(path: string, init?: RequestInit): Promise<Response>;
  /** Whether the buyer is signed in: the store's hint for showing UI (its account pages stay server-authoritative). */
  signedIn(): boolean;
  /**
   * The store's own product suggestions for what a buyer typed, as its
   * search palette gets them: the same public, cached search (one request
   * per query, shared with the palette; the page remembers answers), priced
   * in the page's market and currency, at most `limit` (1 to
   * STOREFRONT_SEARCH_SUGGESTIONS_MAX, default 5). A query too short to
   * search (one Latin letter) answers `[]` and asks nothing; one Bangla or
   * Han or Hangul grapheme that is a word searches. Rejects when the search
   * fails; `signal` stops waiting. Debounce keystrokes as the palette does
   * (about 150ms). Absent from older stores.
   */
  searchSuggestions?(query: string, options?: { limit?: number; signal?: AbortSignal }): Promise<StorefrontSearchSuggestion[]>;
  /**
   * On a product page: the store's buy form, read through the store (never
   * its markup). `onChange` calls the listener when the variant, quantity,
   * an answer, the purchase option or the form's `available`, `busy` or
   * `error` changes, after the store has applied that change (the form and
   * gallery show it), so `state()` then equals the listener's state; it
   * returns the unsubscribe. Absent on other pages.
   */
  product?: {
    state(): StorefrontProductState;
    onChange(listener: (state: StorefrontProductState) => void): () => void;
  };
  /**
   * The buyer event bus (buyer-events.ts): the events the store emits on
   * this page, and this app's own. Absent from older stores.
   */
  events?: StorefrontIslandEvents;
  /**
   * The visitor id: stable for this browser, kept only while the buyer's
   * consent allows analytics (null otherwise, and the id is forgotten when
   * it is withdrawn). The same id a pixel's events carry, so an experiment
   * an island shows (`experimentVariant`) is the one a pixel attributes.
   * Absent from older stores.
   */
  visitorId?(): string | null;
  /** The box of a component in a floating slot (`float.*`). Absent in every other slot. */
  float?: StorefrontFloatBox;
}

/**
 * The store's box around a floating component. A `float.button` starts
 * closed, as large as a button, and grows to a panel while it is open; a
 * `float.dialog` starts closed and unseen; a `float.bar` starts open.
 */
export interface StorefrontFloatBox {
  /** Opens it. False, and nothing changes, while something else is open or once this visit has had its dialog. */
  open(): boolean;
  /** Closes it. The buyer can always do the same, with the store's own button or Escape. */
  close(): void;
  /** Calls the listener now and whenever it opens or closes, whoever did it; returns the unsubscribe. */
  onChange(listener: (open: boolean) => void): () => void;
}

/** An island's view of the buyer event bus (`StorefrontIslandContext.events`). */
export interface StorefrontIslandEvents {
  /**
   * Calls `listener` for each event of `name` from now on (`replay`: the
   * page's earlier ones first); returns the unsubscribe, which the store
   * also calls when the island unmounts. Islands never get contact fields;
   * `app_event` is this app's own only.
   */
  on<N extends PixelEventName>(name: N, listener: (event: BuyerEvent<N>) => void, options?: { replay?: boolean }): () => void;
  /**
   * Publishes this app's own event (`app_event`, `name` in snake_case, a JSON
   * `payload` of at most 4 KiB) to its islands and its pixel; false when
   * refused (a bad name, a payload too big or not JSON).
   */
  publish(name: string, payload?: unknown): boolean;
}

/** An island's client module (`defineIsland`): mounts on its element, may return a cleanup. */
export interface StorefrontIslandModule<Props = unknown> {
  abi: typeof STOREFRONT_COMPONENT_ABI;
  mount(element: HTMLElement, props: Props, context: StorefrontIslandContext): void | (() => void);
}

/** The path prefix of app storefront files on the store's origin. */
export const STOREFRONT_EXTENSION_PREFIX = "/_x/";

/** `/_x/<plugin id>/<release>/`: where an app's storefront files are served on the store's origin (immutable). */
export function storefrontExtensionBase(pluginId: string, release: string): string {
  return `${STOREFRONT_EXTENSION_PREFIX}${pluginId}/${release}/`;
}

/** The plugin id, release and file path a `/_x/…` path names; null for anything else. */
export function parseStorefrontExtensionPath(pathname: string): { pluginId: string; release: string; path: string } | null {
  const match = /^\/_x\/([a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*)\/([0-9a-f]{64})\/(.+)$/.exec(pathname);
  if (!match || !(STOREFRONT_FILE_PATH.test(match[3]!) || PAYMENT_MARK_PATH.test(match[3]!))) return null;
  return { pluginId: match[1]!, release: match[2]!, path: match[3]! };
}

/**
 * A payment provider's mark beside its app's storefront files: `mark/<provider id>.svg` or `.png`. Never a file an
 * app ships by that name: the store reads the provider's `icon` for it.
 */
export const PAYMENT_MARK_PATH = /^mark\/([a-z][a-z0-9_-]{0,47})\.(svg|png)$/;

/** Where the store's own origin serves a payment provider's mark; null when it declares none. */
export function paymentMarkUrl(pluginId: string, release: string, provider: { id: string; icon?: string }): string | null {
  return provider.icon ? `/_x/${pluginId}/${release}/mark/${provider.id}.${provider.icon.slice(provider.icon.lastIndexOf(".") + 1)}` : null;
}

/** The isolate id of one app release's storefront module. */
export function storefrontIsolateId(pluginId: string, release: string): string {
  return `storefront:${pluginId}:${release}`;
}
