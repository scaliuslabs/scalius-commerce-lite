import { trimTrailingCharacter } from "@scalius/shared/text-scan";
// Where the footer's one "Track your order" link goes: the store's Help
// column when it has one, else the bottom row. A menu that already links
// /track-order keeps its own link and no second one is added.
import type { FooterMenu, FooterMenuLink } from "@/lib/api";
import type { CategoryNavigationNode } from "@/lib/api/storefront";

export const TRACK_ORDER_PATH = "/track-order";

const HELP_MENU_TITLE = /^(?:help|support|customer\s+(?:care|service|support)|সাহায্য|সহায়তা)(?![a-z])/i;

function linksTrackOrder(links: readonly FooterMenuLink[]): boolean {
  return links.some((link) =>
    trimTrailingCharacter((link.href ?? "").split(/[?#]/, 1)[0]!, "/") === TRACK_ORDER_PATH
    || linksTrackOrder(link.subMenu ?? []));
}

export function placeTrackOrderLink<Menu extends { title: string; links: FooterMenuLink[] }>(
  menus: Menu[],
  label: string,
): { menus: Menu[]; inBottomRow: boolean } {
  if (menus.some((menu) => linksTrackOrder(menu.links))) return { menus, inBottomRow: false };
  const help = menus.findIndex((menu) => HELP_MENU_TITLE.test(menu.title.trim()));
  if (help < 0) return { menus, inBottomRow: true };
  return {
    menus: menus.map((menu, index) =>
      index === help ? { ...menu, links: [...menu.links, { title: label, href: TRACK_ORDER_PATH }] } : menu),
    inBottomRow: false,
  };
}

/** Main categories an automatic footer links. */
const AUTOMATIC_FOOTER_CATEGORIES = 8;

/**
 * The footer's menus: the merchant's, or, while he has made none, the
 * store's own: its main categories, then order tracking and its policies.
 */
export function footerMenus(
  menus: readonly FooterMenu[] | null | undefined,
  store: { categories: ReadonlyArray<Pick<CategoryNavigationNode, "parentId" | "name" | "slug" | "canonicalPath">>; policies: ReadonlyArray<{ title: string; path: string }> },
  copy: { categories: string; policies: string; trackOrder: string },
): FooterMenu[] {
  if (menus?.some((menu) => (menu.links ?? []).length > 0)) return [...menus];
  const categories = store.categories.filter((category) => category.parentId === null && category.slug).slice(0, AUTOMATIC_FOOTER_CATEGORIES)
    .map((category) => ({ title: category.name, href: category.canonicalPath || `/categories/${encodeURIComponent(category.slug)}` }));
  const help = [{ title: copy.trackOrder, href: TRACK_ORDER_PATH }, ...store.policies.map((policy) => ({ title: policy.title, href: policy.path }))];
  return [
    ...(categories.length > 0 ? [{ id: "automatic-categories", title: copy.categories, links: categories }] : []),
    // Tracking alone already has its place in the bottom row.
    ...(help.length > 1 ? [{ id: "automatic-help", title: copy.policies, links: help }] : []),
  ];
}
