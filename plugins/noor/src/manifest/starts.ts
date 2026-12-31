// What a merchant starts from: the template (the whole look, applied to a
// store once) and the campaign page. Both hold only what is true of every
// store: no product, category or page of ours, no reviews, no promises.
// Applying one copies these values; the store writes its words in its own
// languages and never touches what the merchant wrote before.
import { privatePages } from "./private";
import { STARTS } from "./words";

/**
 * Light in a niche: a blush page, aubergine ink, one deep button, and every
 * thing in an arch of a colour of its own. The names are large and drawn with
 * a fine pen; nothing else raises its voice.
 */
const tokens = {
  colors: {
    background: "#fbf0ee", foreground: "#35122c",
    primary: "#5b1645", "primary-foreground": "#fff4ec",
    muted: "#f5e0dd", "muted-foreground": "#765069",
    accent: "#f2b544", "accent-foreground": "#35122c",
    destructive: "#b3223a",
    // A field's border is its only edge: it shows (3:1) on the page and on the soft ground, where a divider need not.
    border: "#ebcdcd", input: "#a17a88",
  },
  darkColors: {
    background: "#1b0d17", foreground: "#fbeee9",
    primary: "#f2b544", "primary-foreground": "#2a0f22",
    muted: "#2a1525", "muted-foreground": "#c3a5b8",
    accent: "#5b1645", "accent-foreground": "#ffe9dc",
    destructive: "#ff9aa0",
    border: "#42283a", input: "#8a6a7e",
  },
  typography: "grand", titles: "large", titleSide: "middle", capitals: false,
  radius: "arch", room: "airy",
  buttonShape: "pill", buttonEffect: "slide", secondButton: "soft",
  across: 3, acrossPhone: 1, gap: "close",
  imageRatio: "square", photoFit: "fill", photoGround: "tints",
  headerTone: "light",
  colorScheme: "light", colorSchemeToggle: false,
} as const;

/** The store's own parts, each chosen: the app draws none of them again. */
const blocks = {
  topBar: { variant: "announcement", settings: { text: "", link: null } },
  // Few things that are dear: one asks before one buys.
  header: { variant: "two-rows", settings: { talk: "none", over: false, menu: "panel", phoneMenu: "large" } },
  navigation: { source: "auto" },
  mobileNav: { variant: "menu", settings: {} },
  card: { variant: "standard", settings: { shape: "tile", words: "middle", line: "none", price: "quiet", button: "plus" } },
  listing: { layout: { variant: "pictures", settings: {} }, filters: "drawer", head: "words", groups: "pills", more: "button" },
  product: {
    photos: "right", width: "half", phonePhotos: "peek", optionWords: "pills", optionColours: "photos", facts: "line",
    details: "more", detailsAt: "beside", buttons: "one", buyNow: false, amount: "cart", sum: true, bar: "phone", emi: false, whatsapp: true,
    below: ["description", "spec_table", "content_blocks", "policies", "reviews", "related", "recently_viewed"],
  },
  cart: { after: "drawer" },
  footer: { variant: "large", settings: { tone: "brand", about: "" } },
  checkout: { summary: "side", paymentChoices: "list" },
  receipt: { layout: "split", sections: ["order", "delivery", "items"] },
  account: { navigation: "sidebar" },
} as const;

export const templates = [{
  id: "noor",
  name: STARTS.template,
  description: STARTS.templateDescription,
  sells: [STARTS.sellsHome, STARTS.sellsJewellery],
  pictures: { computer: "assets/theme-computer.webp", phone: "assets/theme-phone.webp" },
  themeVersion: 19,
  theme: {
    tokens,
    blocks,
    privatePages,
    // Each section fills itself from the shop and stands out of the way while it has nothing to show.
    // Section ids stay the same from release to release: a store's update merges by them.
    sections: [
      // One photo with its words under it, until then none.
      { id: "noor-hero", type: "hero", version: 1, settings: { layout: "half", tall: true, words: "start", ground: "brand", slides: [] } },
      // Few things, large.
      { id: "noor-new", type: "product_grid", version: 1, settings: { title: STARTS.newArrivals, source: { kind: "newest" }, columns: 3, rows: 2 } },
      // The rooms or kinds of the shop, until the merchant picks.
      { id: "noor-tiles", type: "category_tiles", version: 1, settings: { style: "tall", title: STARTS.byCategory, categoryIds: [] } },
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
  themeVersion: 19,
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
