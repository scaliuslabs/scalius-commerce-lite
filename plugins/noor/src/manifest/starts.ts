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
    primary: "#17493a", "primary-foreground": "#ffffff",
    muted: "#f1f4f1", "muted-foreground": "#59635d",
    accent: "#e3ede6", "accent-foreground": "#17493a",
    destructive: "#b3261e",
    // A field's border is its only edge: it shows (3:1) on the page and on the soft ground, where a divider need not.
    border: "#dde3dd", input: "#7f8a83",
  },
  // One hand for English and Bangla: Tiro Bangla for headings, Hind Siliguri for text and prices.
  typography: "book",
  radius: "sharp",
  // Few, dear things: large photos, whole, with room around them.
  grid: "gallery",
  cardSize: "normal",
  // One frame for every product photo on a page, the shape most of them have; the merchant may choose one for good.
  imageRatio: "auto",
  headerTone: "light",
  // The merchant's own dark colours and switch stay: applying a light look never takes them away.
  colorScheme: "light",
  darkColors: null,
  colorSchemeToggle: false,
} as const;

/** The store's own parts, each chosen: the app draws none of them again. */
const blocks = {
  topBar: { variant: "announcement", settings: { text: "", link: null } },
  // Few things that are dear: one asks before one buys.
  header: { variant: "inline-nav", settings: { talk: "ask" } },
  navigation: { source: "auto" },
  mobileNav: { variant: "menu", settings: {} },
  // The measure or the material under the name; nothing is added from a list.
  card: { variant: "standard", settings: { line: "facts", action: "none" } },
  listing: { layout: { variant: "pictures", settings: {} }, filters: "above" },
  product: {
    layout: "stage", quantity: false, secondButton: false, emi: false, whatsapp: true,
    below: ["description", "spec_table", "content_blocks", "policies", "reviews", "related", "recently_viewed"],
  },
  footer: { variant: "columns", settings: { tone: "light", about: "" } },
  checkout: { summary: "side", paymentChoices: "list" },
  receipt: { layout: "split", sections: ["order", "delivery", "items"] },
  account: { navigation: "sidebar" },
} as const;

export const templates = [{
  id: "noor",
  name: STARTS.template,
  description: STARTS.templateDescription,
  sells: [STARTS.sellsHome, STARTS.sellsJewellery],
  themeVersion: 18,
  theme: {
    tokens,
    blocks,
    privatePages,
    // Each section fills itself from the shop and stands out of the way while it has nothing to show.
    // Section ids stay the same from release to release: a store's update merges by them.
    sections: [
      // One photo with its words under it, until then none.
      { id: "noor-hero", type: "hero", version: 1, settings: { layout: "beside", slides: [] } },
      // Few things, large.
      { id: "noor-new", type: "product_grid", version: 1, settings: { title: STARTS.newArrivals, source: { kind: "newest" }, columns: 3, rows: 2 } },
      // The rooms or kinds of the shop, until the merchant picks.
      { id: "noor-tiles", type: "category_tiles", version: 1, settings: { style: "wide", title: STARTS.byCategory, categoryIds: [] } },
      // The best seller, once something is sold, or the product the merchant picks.
      { id: "noor-feature", type: "app", version: 1, settings: { app: "scalius.noor/featured_product", values: {} } },
      { id: "noor-sale", type: "product_rail", version: 1, settings: { title: STARTS.onSale, source: { kind: "on-sale" }, limit: 12 } },
      // How it is made, in the merchant's words, with the numbers and reasons this app adds.
      {
        id: "noor-story", type: "editorial", version: 1,
        settings: { layout: "image-with-text", heading: "", body: "", mediaId: null, imageSide: "end" },
        skin: { app: "scalius.noor/noor_story", values: {} },
      },
      // Delivery, payment and returns as the store's settings have them now.
      { id: "noor-facts", type: "usp_strip", version: 1, settings: { style: "icons", source: { kind: "delivery-facts" } } },
      { id: "noor-signup", type: "newsletter", version: 1, settings: { heading: "", text: "", email: "optional", whatsapp: false, buttonLabel: "" } },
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
