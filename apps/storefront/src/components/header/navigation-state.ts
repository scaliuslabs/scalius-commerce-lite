import { trimTrailingCharacter } from "@scalius/shared/text-scan";
import type { NavigationItem } from "@/lib/api";

/**
 * Where the current page sits in the header menu: `page` when the item links
 * this page, `section` when one of its descendants does. Drives
 * `aria-current` (pills, sidebar, menus) and which sidebar/drawer levels
 * render expanded.
 */
export type NavigationCurrent = "page" | "section" | null;

/** The same-origin pathname a menu link points at, without a trailing slash. */
export function navigationPathname(href: string | undefined, page: URL): string | null {
  const value = href?.trim();
  if (!value || value.startsWith("#")) return null;
  let url: URL;
  try {
    url = new URL(value, page);
  } catch {
    return null;
  }
  if (url.origin !== page.origin) return null;
  return url.pathname.length > 1 ? trimTrailingCharacter(url.pathname, "/") : url.pathname;
}

/** A link with a query of its own ("Offers": what is on sale) is the page only while the address carries it. */
function hasQueryOf(href: string | undefined, page: URL): boolean {
  const own = new URLSearchParams(href?.split("#")[0]!.split("?")[1] ?? "");
  const there = new Map([...page.searchParams].map(([key, value]) => [key.toLowerCase(), value]));
  return [...own].every(([key, value]) => there.get(key.toLowerCase()) === value);
}

export function navigationCurrent(item: NavigationItem, page: URL): NavigationCurrent {
  const here = page.pathname.length > 1 ? trimTrailingCharacter(page.pathname, "/") : page.pathname;
  if (navigationPathname(item.href, page) === here && hasQueryOf(item.href, page)) return "page";
  return item.subMenu?.some((child) => navigationCurrent(child, page) !== null) ? "section" : null;
}

/** `aria-current` for a link: the page itself, or the section it is in. */
export function ariaCurrent(current: NavigationCurrent): "page" | "true" | undefined {
  return current === "page" ? "page" : current === "section" ? "true" : undefined;
}

export function navigationChildren(item: NavigationItem): NavigationItem[] {
  return Array.isArray(item.subMenu) ? item.subMenu.filter((child) => child?.title) : [];
}

/** Link attributes shared by every menu link. */
export function navigationLinkAttributes(item: NavigationItem) {
  return item.openInNewTab ? { target: "_blank", rel: "noopener noreferrer" } : {};
}
