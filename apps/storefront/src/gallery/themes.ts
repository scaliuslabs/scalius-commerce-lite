/**
 * Every built-in theme as a shop that has just chosen it, on the pages a
 * buyer goes through: what the judge's numbers (compactness, rhythm) and
 * Lighthouse are read from. The same goods and the same cart in each, so a
 * number says something about the theme alone.
 */
import { STOREFRONT_TEMPLATE_IDS } from "@scalius/shared/storefront-theme";
import type { CombinationRow } from "./covering";
import { baseTheme, templateWithContent, WHOLE_PAGE, type GalleryEntry, type GalleryPage } from "./entries";
import { goodIndex } from "./goods";
import { noorTheme } from "./noor";

/** Goods a page is measured with: eleven colours each with its photo, two questions, and one thing to buy with a name to write on it. */
const MEASURED: Record<string, CombinationRow> = {
  colours: { choices: "1", values: "11", photos: "each", price: "sale", reviews: "many", title: "plain", story: "long", swatch: "none", words: "plain" },
  options: { choices: "2", values: "11", swatch: "colour", photos: "square", reviews: "many", title: "long", story: "long", words: "plain" },
  question: { choices: "0", fields: "text", photos: "two", price: "sale", title: "plain", story: "table" },
};
const PAGES: Record<string, { page: GalleryPage; scenario?: GalleryEntry["scenario"] }> = {
  home: { page: "home" },
  listing: { page: "category" },
  ...Object.fromEntries(Object.entries(MEASURED).map(([name, row]) => [`product-${name}`, { page: "product" as const, scenario: { good: goodIndex(row) } }])),
  cart: { page: "cart", scenario: { cart: "three", delivering: true } },
  checkout: { page: "paying-checkout", scenario: { paying: "advance", delivering: true } },
};

const THEMES = [...STOREFRONT_TEMPLATE_IDS, "noor"] as const;
/** `theme-<theme>-<page>` for each. */
export const THEME_ENTRY_IDS = THEMES.flatMap((theme) => Object.keys(PAGES).map((page) => ({ id: `theme-${theme}-${page}`, theme: theme as string, page })));

const made = new Map<string, GalleryEntry>();
export function themeEntry(id: string): GalleryEntry | null {
  const known = THEME_ENTRY_IDS.find((entry) => entry.id === id);
  if (!known) return null;
  if (!made.has(id)) {
    const { page, scenario } = PAGES[known.page]!;
    const noor = known.theme === "noor";
    made.set(id, {
      id, family: "themes", title: `${known.theme}, ${known.page}`, page, focus: WHOLE_PAGE,
      theme: noor ? noorTheme(baseTheme()) : templateWithContent(known.theme as (typeof STOREFRONT_TEMPLATE_IDS)[number]),
      scenario: { menu: "compact", ...(noor ? { noor: "active" as const } : {}), ...scenario },
    });
  }
  return made.get(id)!;
}
