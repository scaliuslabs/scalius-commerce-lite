/**
 * What the header shows: the names of what the shop sells, a name with
 * categories in it opening them the theme's way (`list`, `panel`), or "All
 * categories" first and every one behind it (`side`). A row of names holds
 * so many: from the thirteenth category on "All categories" stands first in
 * every theme, or some could not be reached.
 */
import type { StorefrontNavigationSource, StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import type { NavigationItem } from "@/lib/api";
import { surfaceIsDark } from "../footer/footer-model";
import { HEADER_LINK_BUDGET, pruneNavigation, sourceNavigation, type CategoryTreeNode } from "./nav-tree";
import { PHONE_OFFERS_HREF } from "./phone-navigation";

/** More categories than this stand behind one "All categories" too. */
const NAMES_MAX = 12;

export interface HeaderMenu {
  /** Everything the menu lists, in its order: offers, the categories, then the merchant's own links. */
  offers: NavigationItem | null;
  categories: NavigationItem[];
  links: NavigationItem[];
  /** The names in a computer's row, and whether "All categories" stands before them. */
  names: NavigationItem[];
  all: boolean;
  /** Every category has a picture: the phone's rows show them. */
  pictures: boolean;
}

const isOffers = (item: NavigationItem) => item.href?.toLowerCase() === PHONE_OFFERS_HREF.toLowerCase();
const isCategory = (item: NavigationItem) => Boolean(item.href?.startsWith("/categories/")) || (!item.href && Boolean(item.subMenu?.length));

export function headerMenu(source: StorefrontNavigationSource, menu: readonly NavigationItem[], categoryNodes: readonly CategoryTreeNode[], side = false): HeaderMenu {
  // One link stands for a parent and one for "All of it" in its own level.
  const tree = pruneNavigation(sourceNavigation(source, menu, categoryNodes), HEADER_LINK_BUDGET, { allLinks: true });
  const offers = tree.find(isOffers) ?? null;
  const categories = tree.filter(isCategory);
  const links = tree.filter((item) => item !== offers && !isCategory(item));
  const all = categories.length > NAMES_MAX || (side && categories.length > 1);
  // Behind "All categories" a name is a link alone: what is in it stands in the one panel.
  const names = all ? [...(offers ? [offers] : []), ...links, ...categories].map(({ subMenu: _in, ...item }) => item) : tree;
  return { offers, categories, links, names, all, pictures: categories.length > 1 && categories.every((item) => item.imageUrl) };
}

/** What stands for a category without a photo among some that have one: its first letter, never an empty box. */
export function categoryInitial(name: string): string {
  return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(name.trim())][0]?.segment.toLocaleUpperCase() ?? "";
}

/** The class that draws the logo in one light colour where it stands on a dark surface ("" for never). */
export function lightLogoClass(theme: Pick<StorefrontThemeDocument, "tokens" | "brand">, surface: "header" | "background"): "" | "logo-light" | "dark:logo-light" {
  const { tokens, brand } = theme;
  if (!brand.lightLogo || brand.darkLogo) return "";
  return surfaceIsDark(tokens.colors, tokens.headerTone, surface) ? "logo-light" : "dark:logo-light";
}
