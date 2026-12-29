/**
 * Every built-in theme as a shop that has just chosen it, on the pages a
 * buyer goes through: what the judge's numbers (compactness, rhythm) and
 * Lighthouse are read from. The same goods and the same cart in each, so a
 * number says something about the theme alone.
 */
import { homeSectionRequests, STOREFRONT_TEMPLATES, storefrontTemplateTheme } from "@scalius/shared/storefront-theme";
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
  search: { page: "search" },
  ...Object.fromEntries(Object.entries(MEASURED).map(([name, row]) => [`product-${name}`, { page: "product" as const, scenario: { good: goodIndex(row) } }])),
  cart: { page: "cart", scenario: { cart: "three" } },
  checkout: { page: "paying-checkout", scenario: { paying: "advance" } },
};

/** Every look the store offers, read from its own list, and the built-in theme that is an app. `theme`: whose limits it is judged by. */
const LOOKS = [
  ...STOREFRONT_TEMPLATES.map(({ id, style }) => ({ look: STOREFRONT_TEMPLATES.filter((other) => other.id === id).length > 1 ? `${id}-${style}` : id, theme: id as string, make: () => templateWithContent(id, style) })),
  { look: "noor", theme: "noor", make: () => noorTheme(baseTheme()) },
];
/** `theme-<look>-<page>` for each. */
export const THEME_ENTRIES = LOOKS.flatMap(({ look, theme }) => Object.keys(PAGES).map((page) => ({ id: `theme-${look}-${page}`, look, theme, page })));

/** Each look as a shop has it the moment it is chosen, with none of the gallery's content, and what its home asks the store for. */
export const lookDocuments = () => LOOKS.map(({ look, theme }) => {
  const own = STOREFRONT_TEMPLATES.find(({ id, style }) => id === theme && look.endsWith(style)) ?? STOREFRONT_TEMPLATES.find(({ id }) => id === theme);
  const document = own ? storefrontTemplateTheme(own.id, own.style) : noorTheme(storefrontTemplateTheme(STOREFRONT_TEMPLATES[0]!.id));
  return { look, theme, document, requests: homeSectionRequests(document.pages.home) };
});

const made = new Map<string, GalleryEntry>();
export function themeEntry(id: string): GalleryEntry | null {
  const known = THEME_ENTRIES.find((entry) => entry.id === id);
  if (!known) return null;
  if (!made.has(id)) {
    const { page, scenario } = PAGES[known.page]!;
    const noor = known.theme === "noor";
    made.set(id, {
      id, family: "themes", title: `${known.look}, ${known.page}`, page, focus: WHOLE_PAGE,
      theme: LOOKS.find(({ look }) => look === known.look)!.make(),
      scenario: { menu: "compact", delivering: true, ...(noor ? { noor: "active" as const } : {}), ...scenario },
    });
  }
  return made.get(id)!;
}
