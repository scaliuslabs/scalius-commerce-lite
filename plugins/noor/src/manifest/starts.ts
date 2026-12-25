// What a merchant starts from: the template (the whole look, applied to a
// store once) and the campaign page. Both hold only what is true of every
// store: no product, category or page of ours, no reviews, no promises.
// Applying one copies these values; the store writes its words in its own
// languages and never touches what the merchant wrote before.
import { DEFAULTS, STARTS } from "./words";

/** Warm paper, ink, a deep jade for actions, an editorial serif, quiet corners. */
const tokens = {
  colors: {
    background: "#f7f3ec", foreground: "#1a1714",
    card: "#ffffff", "card-foreground": "#1a1714",
    popover: "#ffffff", "popover-foreground": "#1a1714",
    primary: "#1f3d33", "primary-foreground": "#f7f3ec",
    secondary: "#efe8dc", "secondary-foreground": "#1a1714",
    muted: "#efe8dc", "muted-foreground": "#625a50",
    accent: "#e8d9bf", "accent-foreground": "#3b2c16",
    destructive: "#b42318", "destructive-foreground": "#ffffff",
    // A field's border is its only edge: it shows (3:1) on the page and the card, where a divider need not.
    border: "#e3dbce", input: "#90877b",
  },
  typography: "editorial",
  typeScale: "display",
  headingCase: "sentence",
  density: "comfortable",
  radius: "subtle",
  buttonShape: "radius",
  surface: "flat",
  imageRatio: "portrait",
  imageFit: "contain",
  headerTone: "light",
  container: "1360",
  // The merchant's own dark colours and switch stay: applying a light look never takes them away.
  colorScheme: "light",
  darkColors: null,
  colorSchemeToggle: false,
} as const;

export const templates = [{
  id: "noor",
  name: STARTS.template,
  description: STARTS.templateDescription,
  themeVersion: 16,
  theme: {
    tokens,
    blocks: { navigation: { source: "menu", maxTopItems: 7, linkBudget: 150 } },
    apps: {
      skins: {
        header: { app: "scalius.noor/noor_header", values: {} },
        footer: { app: "scalius.noor/noor_footer", values: {} },
        product_card: { app: "scalius.noor/noor_card", values: {} },
        product_main: { app: "scalius.noor/noor_product", values: {} },
      },
    },
    // Section ids stay the same from release to release: a store's update merges by them.
    sections: [
      // Shown once the merchant adds a slide with a photo.
      {
        id: "noor-hero", type: "hero", version: 1,
        settings: { layout: "full-bleed", slides: [] },
        skin: { app: "scalius.noor/noor_hero", values: { height: "l", scrim: "soft" } },
      },
      {
        id: "noor-new", type: "product_tabs", version: 1,
        settings: {
          title: STARTS.newArrivals,
          tabs: [{ label: STARTS.newIn, source: { kind: "newest" } }, { label: STARTS.onSale, source: { kind: "on-sale" } }],
          limit: 8,
        },
        skin: { app: "scalius.noor/noor_products_tabs", values: {} },
      },
      {
        id: "noor-tiles", type: "category_tiles", version: 1,
        settings: { style: "photo", title: STARTS.byCategory, categoryIds: [] },
        skin: { app: "scalius.noor/noor_tiles_categories", values: {} },
      },
      { id: "noor-feature", type: "app", version: 1, settings: { app: "scalius.noor/featured_product", values: { eyebrow: DEFAULTS.featured } } },
      {
        id: "noor-best", type: "product_rail", version: 1,
        settings: { title: STARTS.popular, source: { kind: "popular" }, limit: 12 },
        skin: { app: "scalius.noor/noor_products_rail", values: { link_label: STARTS.shopAll } },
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
