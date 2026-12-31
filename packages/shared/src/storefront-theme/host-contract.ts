// What a theme may style the store's own markup by: the host CSS variables it
// may read and the hooks the store's markup carries. Sealed in the plugin
// protocol seal (plugins/contract-tables.ts), so a name never leaves and a
// list only grows; host-contract.test.ts proves the host writes each one, and
// the theme docs list them from these constants (themes.md, storefront.md).
// Everything else in the store's markup and CSS (classes, nesting, other
// custom properties) is internal and may change in any release.

/**
 * The custom properties a theme may read (`var(--primary)`): the store's
 * palette and focus ring, and the type, shape, spacing, surface and motion
 * tokens the reference themes read. The store writes every one on every
 * public page from the theme document (`buildStorefrontTokenCss`); on dark
 * pages the colours hold the dark colours.
 */
export const STOREFRONT_HOST_CSS_VARIABLES = [
  // The palette (`STOREFRONT_THEME_COLOR_KEYS`) and the focus ring made from it.
  "--background", "--foreground", "--primary", "--primary-foreground", "--muted", "--muted-foreground",
  "--accent", "--accent-foreground", "--destructive", "--border", "--input", "--ring",
  // Type: the faces, and one size per role (the heading face from `section` up).
  "--theme-font-body", "--theme-font-heading", "--theme-heading-weight", "--theme-heading-tracking",
  "--theme-text-banner", "--theme-text-page", "--theme-text-product", "--theme-text-section",
  "--theme-text-price", "--theme-text-group", "--theme-text-body", "--theme-text-small", "--theme-text-badge",
  // The line height of each role: taller where the page or the element is in Bangla (`lang="bn"`).
  "--theme-line-banner", "--theme-line-page", "--theme-line-product", "--theme-line-section",
  "--theme-line-price", "--theme-line-group", "--theme-line-body", "--theme-line-small", "--theme-line-badge",
  // Shape and size: `--radius` is a control's corner.
  "--radius", "--theme-card-radius", "--theme-sheet-radius", "--theme-button-radius", "--theme-container-width",
  "--theme-gutter-phone", "--theme-gutter-tablet", "--theme-gutter-desktop", "--theme-grid-gap-phone", "--theme-grid-gap-tablet", "--theme-grid-gap-desktop",
  "--theme-grid-row-gap-phone", "--theme-grid-row-gap-tablet", "--theme-grid-row-gap-desktop",
  "--theme-section-gap-phone", "--theme-section-gap-desktop",
  "--theme-image-ratio",
  // Surfaces and the colour roles beyond the palette.
  "--theme-header-background", "--theme-header-foreground", "--theme-sale", "--theme-success", "--theme-warning", "--theme-rating",
  "--card", "--card-line", "--card-photo", "--primary-text", "--theme-card-ground", "--theme-float-shadow",
  // Motion: a press, a colour or a photo, a sheet, and the one curve.
  "--theme-duration-fast", "--theme-duration-base", "--theme-duration-slow", "--theme-ease",
] as const;

/**
 * The hooks the store's own markup carries on public pages, by where they
 * are: each attribute (or, for the phone bar, selector) with the values it
 * takes (none listed: a presence attribute, or a value the store sets per
 * item such as an id or a state). The private pages (cart, drawer, checkout,
 * receipt, account) have their own sealed anatomy (private-anatomy.ts).
 */
export const STOREFRONT_HOST_HOOKS = {
  /** The buy form (storefront.md, "Styling the buy form"). */
  buyForm: {
    "data-buy-part": ["price", "options", "inputs", "purchase-options", "quantity", "actions", "status", "warranty", "stock", "variant-title"],
    "data-buy-field": ["option", "input", "quantity"],
    "data-buy-field-part": ["label", "control", "value", "error", "help", "counter", "surcharge", "decrease", "increase", "name"],
    "data-action": ["add-to-cart", "buy-now"],
    "data-state": ["ready", "busy", "unavailable", "idle", "error"],
    "data-option-availability": ["available", "sold_out", "incompatible"],
    "data-buyer-input": [],
    "data-buyer-input-type": [],
    "data-empty": [],
    "data-stock-tone": [],
    "data-price-current": [],
    "data-price-regular": [],
    "data-price-badge": [],
    // A value drawn as its swatch; its `name` part is for assistive technology until a theme shows it.
    "data-option-swatch": [],
  },
  /** What the buy form promises under its buttons: delivery, payment and return, or how a digital item arrives. */
  productFacts: {
    "data-product-facts": ["delivery", "digital"],
    "data-fact-part": ["icon", "title", "detail"],
  },
  /** Offers placed under the product's own (storefront.md, "Placed offers and kits"). */
  placedOffers: {
    "data-placed-offers": [],
    "data-placed-offer": [],
    "data-availability": [],
    "data-offer-part": ["title", "options", "price", "saving", "actions", "choose"],
    "data-price-current": [],
    "data-price-regular": [],
  },
  /** A kit's contents. */
  kits: {
    "data-kit-contents": [],
    "data-kit-part": ["summary", "items", "item", "title", "options", "quantity", "delivery", "unavailable", "more", "saving"],
    "data-kit-delivery": [],
  },
  /** The root of each part below the product page's fold, reviews and related products included; its value is the part's anchor. */
  productModules: {
    "data-product-module": [],
  },
  /** Related products (the `recommendations` embed). */
  relatedProducts: {
    "data-recs-part": ["root", "title", "list"],
    "data-recs-reason": [],
  },
  /** The filters embed's wrapper and the numbers it carries. */
  catalogFilters: {
    "data-catalog-embed": ["filters"],
    "data-placement": ["sidebar", "bar"],
    "custom-properties": ["--catalog-filter-column", "--catalog-filter-row", "--catalog-filter-label"],
  },
  /** A buy column that stays in view: a skin marks it, the store shifts it (`--sticky-column-shift`). */
  stickyColumn: {
    "data-sticky-column": [],
    "custom-properties": ["--sticky-column-shift"],
  },
  /**
   * The page's colour scheme on the root (`:root[data-color-scheme="dark"]`),
   * and the attributes the SDK's helpers write (`openCart()`, `stickyHeader()`,
   * `colorSchemeToggle()`, `<Island>` …) that the store's scripts act on.
   */
  scripts: {
    // The server writes the theme's scheme (`system` with no script yet or none at all); the head script settles it to `light` or `dark`.
    "data-color-scheme": ["light", "dark", "system"],
    "data-scalius-when": ["signed-in", "signed-out"],
    "data-sticky-header": [],
    "data-menu-drawer": [],
    "data-search-open": [],
    "data-account-link": [],
    "data-color-scheme-toggle": [],
    "data-cart-open": [],
    "data-scalius-cart-count": [],
    "data-card-quick-add": [],
    "data-choose-variant": [],
    "data-buy-variant": [],
    "data-buy-offer": [],
    "data-buy-intent": ["add", "buy"],
    "data-header-search": [],
    "data-island": [],
    "data-hydrate": ["load", "idle", "visible", "interaction"],
    "data-props": [],
  },
  /**
   * The store's phone bar under any header: the bar, each tab, a tab's label,
   * its icon (the store's `svg` or the theme's image) and the cart tab's
   * count, the current tab (`aria-current`), and the bar's height. Its old
   * `#mobile-tab-bar` id and `.mobile-tab` class stay in the markup but are
   * not promised. A page whose own bar stands at the foot marks that bar
   * (`data-foot-bar`): the store's makes way, and what only its tabs led to
   * is in the header.
   */
  phoneBar: {
    "data-foot-bar": [],
    "data-part": ["tab-bar", "tab", "tab-label", "tab-icon", "tab-badge"],
    "aria-current": [],
    "custom-properties": ["--mobile-tabs-height"],
  },
} as const;
