// What a merchant starts from: the template (the whole look, applied to a
// store once) and the campaign page. Both hold only what is true of every
// store: no product, category or page of ours, no reviews, no promises.
// Applying one copies these values; the store writes its words in its own
// languages and never touches what the merchant wrote before.
import { privatePages } from "./private";
import { STARTS } from "./words";

/**
 * Daylight: a white page, a pale green-grey ground for photos and bands, ink,
 * and one jade for the next step. The colour on the page is what the shop sells.
 */
const tokens = {
  colors: {
    background: "#ffffff", foreground: "#18201c",
    card: "#ffffff", "card-foreground": "#18201c",
    popover: "#ffffff", "popover-foreground": "#18201c",
    primary: "#17493a", "primary-foreground": "#ffffff",
    secondary: "#f1f4f1", "secondary-foreground": "#18201c",
    muted: "#f1f4f1", "muted-foreground": "#59635d",
    accent: "#e3ede6", "accent-foreground": "#17493a",
    destructive: "#b3261e", "destructive-foreground": "#ffffff",
    // A field's border is its only edge: it shows (3:1) on the page and on the soft ground, where a divider need not.
    border: "#dde3dd", input: "#7f8a83",
  },
  // One hand for English and Bangla: Tiro Bangla for headings, Hind Siliguri for text and prices.
  typography: "bilingual",
  typeScale: "display",
  headingCase: "sentence",
  density: "airy",
  radius: "subtle",
  buttonShape: "radius",
  surface: "flat",
  // One frame for every product photo on a page, the shape most of them have; the merchant may choose one for good. No photo is cut.
  imageRatio: "auto",
  imageFit: "contain",
  headerTone: "light",
  container: "1360",
  // The merchant's own dark colours and switch stay: applying a light look never takes them away.
  colorScheme: "light",
  darkColors: null,
  colorSchemeToggle: false,
} as const;

/**
 * The store's own parts, each chosen: what Noor's skins leave to the store
 * (filters, gallery, buy form), and the header, footer and cards the store
 * draws where no skin may (the cart, the checkout, the payment page).
 */
const blocks = {
  topBar: { variant: "announcement", settings: { text: "", link: null } },
  header: { variant: "inline-nav", settings: { search: "icon", rowTone: "page", cartTotal: false } },
  navigation: { source: "menu", maxTopItems: 7, linkBudget: 150 },
  desktopNav: { variant: "mega-panel", settings: { promoImages: false } },
  mobileNav: { variant: "accordion-drawer", settings: {} },
  card: { variant: "standard", settings: { facts: "swatches", action: "quick-add", hoverImage: true } },
  listing: {
    layout: { variant: "grid", settings: {} },
    searchLayout: "same",
    descriptionPlacement: "above",
    filters: {
      style: "bar-dropdowns", openByDefault: false, order: ["category", "price", "availability", "brand", "rating", "other"],
      column: 262, rowPitch: 36, label: 16, searchPlacement: "same", ruled: false,
    },
    toolbar: ["breadcrumb", "result-count", "sort", "applied-chips"],
    phoneLayout: "grid",
    paging: "numbered",
    surface: "page",
    band: "standard",
    phoneBar: "standard",
    links: "chips",
    phoneBanner: false,
    maxColumns: 4,
  },
  product: {
    gallery: { variant: "stacked", settings: {} },
    buyBox: { variant: "classic", settings: { cta: "stack", features: false, details: "below", emi: false, whatsapp: false } },
    // The description and the details stand folded in the buy column (components/product.tsx).
    below: ["about_bullets", "content_blocks", "reviews", "related", "recently_viewed"],
    sticky: { phoneTop: "none", phoneBottom: "buy-bar", desktop: "none" },
  },
  footer: { variant: "columns", settings: { tone: "muted", tagline: "", about: "", copyright: "" } },
  checkout: { summary: "side", paymentChoices: "list" },
  receipt: { layout: "split", sections: ["order", "delivery", "items"] },
  account: { navigation: "sidebar" },
} as const;

export const templates = [{
  id: "noor",
  name: STARTS.template,
  description: STARTS.templateDescription,
  themeVersion: 16,
  theme: {
    tokens,
    blocks,
    privatePages,
    apps: {
      skins: {
        header: { app: "scalius.noor/noor_header", values: {} },
        footer: { app: "scalius.noor/noor_footer", values: {} },
        product_card: { app: "scalius.noor/noor_card", values: {} },
        product_main: { app: "scalius.noor/noor_product", values: {} },
      },
    },
    // Each section fills itself from the shop and stands out of the way while it has nothing to show.
    // Section ids stay the same from release to release: a store's update merges by them.
    sections: [
      // The shop's name beside its newest products, until the merchant adds a photo.
      {
        id: "noor-hero", type: "hero", version: 1,
        settings: { layout: "split", slides: [] },
        skin: { app: "scalius.noor/noor_hero", values: {} },
      },
      // The shop's own top categories, until the merchant picks.
      {
        id: "noor-tiles", type: "category_tiles", version: 1,
        settings: { style: "photo", title: STARTS.byCategory, categoryIds: [], cta: { label: STARTS.seeAll, href: "/categories" } },
        skin: { app: "scalius.noor/noor_tiles_categories", values: {} },
      },
      {
        id: "noor-new", type: "product_grid", version: 1,
        settings: { title: STARTS.newArrivals, source: { kind: "newest" }, columns: 4, rows: 2 },
        skin: { app: "scalius.noor/noor_products_grid", values: {} },
      },
      // The best seller, once something is sold, or the product the merchant picks.
      { id: "noor-feature", type: "app", version: 1, settings: { app: "scalius.noor/featured_product", values: {} } },
      {
        id: "noor-sale", type: "product_rail", version: 1,
        settings: { title: STARTS.onSale, source: { kind: "on-sale" }, limit: 12 },
        skin: { app: "scalius.noor/noor_products_rail", values: {} },
      },
      // Delivery, payment and returns as the store's settings have them now.
      {
        id: "noor-facts", type: "usp_strip", version: 1,
        settings: { style: "icons", source: { kind: "delivery-facts" } },
        skin: { app: "scalius.noor/noor_promises", values: {} },
      },
      {
        id: "noor-best", type: "product_rail", version: 1,
        settings: { title: STARTS.popular, source: { kind: "popular" }, limit: 12 },
        skin: { app: "scalius.noor/noor_products_rail", values: {} },
      },
      // No sign-up section: the footer carries the sign-up band on every page.
    ],
  },
}] as const;

export const pagePresets = [{
  id: "product_campaign",
  name: STARTS.campaign,
  description: STARTS.campaignDescription,
  themeVersion: 16,
  sections: [
    { id: "lp-hero", type: "app", version: 1, settings: { app: "scalius.noor/landing_hero", values: {} } },
    // Shown once the merchant adds selling points.
    { id: "lp-features", type: "app", version: 1, settings: { app: "scalius.noor/landing_features", values: {} } },
    {
      id: "lp-steps", type: "app", version: 1,
      settings: {
        app: "scalius.noor/landing_features",
        values: {
          heading: STARTS.howToOrder,
          style: "steps",
          items: [
            { title: STARTS.stepOptions, text: STARTS.stepOptionsText },
            { title: STARTS.stepDetails, text: STARTS.stepDetailsText },
            { title: STARTS.stepConfirm, text: STARTS.stepConfirmText },
          ],
          tone: "soft",
        },
      },
    },
    { id: "lp-order", type: "app", version: 1, settings: { app: "scalius.noor/landing_order", values: {} } },
  ],
}] as const;
