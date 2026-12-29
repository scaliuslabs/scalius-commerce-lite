/** Which of the store's things use each layout of the theme (`GET /admin/settings/theme/layouts`), and giving them one. */
import { queryOptions } from "@tanstack/react-query";
import type { StorefrontPageTemplate } from "@scalius/shared/storefront-theme";
import { apiClient, apiData } from "../api";

/** The things that name a layout, by what they are; `productCategories`: categories whose products take it. */
export const LAYOUT_USERS = ["products", "productCategories", "categories", "collections", "brands", "pages", "posts"] as const;
export type LayoutUsers = (typeof LAYOUT_USERS)[number];
export type LayoutUses = Record<LayoutUsers, number> & { search: boolean | number };

type Envelope<Data> = { 200: { success: boolean; data: Data } };

export const themeLayoutsKey = ["theme-layouts"] as const;
export const themeLayoutsQueryOptions = () => queryOptions({
  queryKey: themeLayoutsKey,
  queryFn: async () => (await apiData(apiClient.get<Envelope<{ layouts: Array<{ id: string; kind: StorefrontPageTemplate; uses: LayoutUses }> }>>({ url: "/api/v1/admin/settings/theme/layouts" }))).layouts,
});

/** How many things name a layout, whatever they are. */
export const layoutUseCount = (uses: LayoutUses | undefined): number =>
  uses ? LAYOUT_USERS.reduce((total, each) => total + uses[each], 0) + Number(uses.search) : 0;

/** Gives things a layout: live at once, since it changes the things and not the theme. */
export const assignThemeLayout = (body: { kind: StorefrontPageTemplate; layout: string | null } & Partial<Record<LayoutUsers, string[]>>) =>
  apiData(apiClient.post<Envelope<{ updated: number }>>({ url: "/api/v1/admin/settings/theme/layouts/assign", body, headers: { "Content-Type": "application/json" } }));
