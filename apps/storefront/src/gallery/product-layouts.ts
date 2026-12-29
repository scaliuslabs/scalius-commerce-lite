/**
 * The product page's five layouts with goods that are hard to show
 * (goods.ts), each under a theme that uses it: `layout-<layout>-<good>`, and
 * the same in Bangla (`-bn`), Arabic (`-ar`) or dark colours (`-dark`). Made on
 * request, so a designer can look at any of them.
 */
import { storefrontDarkPalette, storefrontProductLayoutStart, STOREFRONT_PRODUCT_LAYOUT_IDS, type StorefrontProductLayoutId, type StorefrontTemplateId } from "@scalius/shared/storefront-theme";
import type { CombinationRow } from "./covering";
import { templateWithContent, WHOLE_PAGE, type GalleryEntry } from "./entries";
import { goodIndex } from "./goods";

const THEMES: Record<StorefrontProductLayoutId, StorefrontTemplateId> = { facts: "market", quick: "daily", looks: "boutique", stage: "boutique", order: "one-product" };

const GOODS: Record<string, CombinationRow> = {
  /** The ordinary one: two options, a sale, people who judged it. */
  plain: { choices: "2", values: "2", swatch: "colour", photos: "square", price: "sale", reviews: "many", title: "plain", story: "long", words: "plain" },
  /** Colours that each have a photo. */
  colours: { choices: "2", values: "11", photos: "each", price: "sale", reviews: "many", title: "plain", story: "long", swatch: "none", words: "plain" },
  forty: { choices: "2", values: "40", photos: "each", price: "range", reviews: "one", title: "long", story: "table", swatch: "photo", words: "plain", stock: "some-out" },
  letters: { choices: "1", values: "40", photos: "tall", price: "plain", title: "plain", story: "long", swatch: "none", words: "letter", stock: "some-out" },
  /** Nothing to say and no photo. */
  bare: { choices: "0", photos: "none", title: "short", story: "none" },
  few: { choices: "0", photos: "one", title: "short", story: "none" },
  long: { choices: "3", values: "2", photos: "wide", price: "huge", title: "long", story: "table", words: "long", fields: "all" },
  twelve: { choices: "1", values: "2", photos: "twelve", price: "sale", reviews: "one", title: "plain", story: "long", words: "plain", stock: "low" },
  asks: { choices: "0", photos: "two", price: "sale", fields: "text", title: "plain", story: "table" },
  tiers: { choices: "0", photos: "white", kind: "tiers", reviews: "many", title: "plain", story: "long" },
  set: { choices: "0", photos: "square", kind: "set", title: "plain", story: "long" },
  code: { choices: "1", values: "2", photos: "one", kind: "digital", title: "plain", story: "long", price: "range", words: "plain" },
  "gift-card": { choices: "1", values: "2", photos: "one", kind: "gift-card", title: "plain", story: "none", price: "range", words: "plain" },
  monthly: { choices: "1", values: "2", photos: "video", kind: "subscription", title: "plain", story: "long", words: "plain" },
  gone: { choices: "1", values: "11", photos: "square", stock: "out", title: "plain", story: "long", words: "plain" },
};

const ID = new RegExp(`^layout-(${STOREFRONT_PRODUCT_LAYOUT_IDS.join("|")})-(${Object.keys(GOODS).join("|")})(?:-(bn|ar|dark))?$`);
export const PRODUCT_LAYOUT_GOODS = Object.keys(GOODS);

const made = new Map<string, GalleryEntry>();
export function productLayoutEntry(id: string): GalleryEntry | null {
  const [, layout, good, way] = ID.exec(id) ?? [];
  if (!layout || !good) return null;
  if (!made.has(id)) {
    const theme = templateWithContent(THEMES[layout as StorefrontProductLayoutId]);
    theme.blocks.product = { ...theme.blocks.product, ...storefrontProductLayoutStart(layout as StorefrontProductLayoutId), fewFacts: undefined };
    if (way === "dark") theme.tokens = { ...theme.tokens, colorScheme: "dark", darkColors: storefrontDarkPalette(theme.tokens.colors) };
    made.set(id, {
      id, family: "layouts", title: `${layout}: ${good}`, page: "product", focus: WHOLE_PAGE, theme,
      scenario: { menu: "compact", delivering: true, good: goodIndex(GOODS[good]!), ...(way === "bn" || way === "ar" ? { locale: way } : {}) },
    });
  }
  return made.get(id)!;
}
