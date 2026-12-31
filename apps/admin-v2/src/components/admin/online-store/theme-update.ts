/**
 * An app's new release of the theme the draft stands on, as the themes page
 * offers it (`GET /theme/template-update`): all of it, for what he takes is
 * only what he could see; and the places its changes sit in.
 */
import { queryOptions } from "@tanstack/react-query";
import { getApiV1AdminSettingsThemeTemplateUpdate } from "@scalius/api-client/sdk";
import type { StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { apiData, type ApiResult } from "~/lib/api";
import type { ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";

export type ThemeUpdate = NonNullable<ApiResult<typeof getApiV1AdminSettingsThemeTemplateUpdate>["update"]>;
export type ThemeUpdateItem = ThemeUpdate["items"][number];
export type ThemeUpdateLeftOut = ThemeUpdate["leftOut"];

/** The places of a theme as a merchant tells them apart, in the order he meets them. */
export const UPDATE_PLACES = ["colors", "header", "cards", "home", "listing", "product", "checkout", "footer", "other", "words"] as const;
export type UpdatePlaceId = (typeof UPDATE_PLACES)[number];

const PLACE: Record<string, UpdatePlaceId> = {
  topBar: "header", header: "header", navigation: "header", mobileNav: "header", card: "cards", listing: "listing", product: "product",
  cart: "checkout", checkout: "checkout", receipt: "checkout", account: "checkout", footer: "footer",
  product_card: "cards", product_main: "product", listing_main: "listing", collection: "listing",
};

/** The place an item changes. */
export function updatePlaceOf({ area, path, mine, theirs }: Pick<ThemeUpdateItem, "area" | "path" | "mine" | "theirs">): UpdatePlaceId {
  if (area === "tokens") return "colors";
  if (area === "home" || area === "words") return area;
  if (area === "privatePages") return "checkout";
  return PLACE[area === "layouts" ? ((theirs ?? mine) as { kind: string }).kind : path[1]!] ?? "other";
}

/** The update for the draft, null when there is none; `compare` sets the installed release against the draft as it is. Asked only on an app's theme. */
export const themeUpdateQueryOptions = ({ revision, theme }: ThemeWorkspaceDocument["draft"], compare = false) => queryOptions({
  queryKey: ["theme-template-update", compare, revision] as const,
  queryFn: async (): Promise<ThemeUpdate | null> => {
    const query = compare ? { compare: "true" as const } : {};
    const first = (await apiData(getApiV1AdminSettingsThemeTemplateUpdate({ query }))).update;
    if (!first) return null;
    const items = [...first.items];
    for (let more = first.moreItems; more > 0;) {
      const page = (await apiData(getApiV1AdminSettingsThemeTemplateUpdate({ query: { ...query, offset: items.length } }))).update;
      if (!page || page.digest !== first.digest || page.items.length === 0) throw new Error("The theme update changed while it loaded.");
      items.push(...page.items);
      more = page.moreItems;
    }
    return { ...first, items, moreItems: 0 };
  },
  enabled: (theme as StorefrontThemeDocument).apps?.template !== undefined,
});
