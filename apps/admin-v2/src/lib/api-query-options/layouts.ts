import { queryOptions } from "@tanstack/react-query";
import { getApiV1AdminSettingsThemeLayouts, postApiV1AdminSettingsThemeLayoutsAssign } from "@scalius/api-client/sdk";
import { apiData, type ApiBody, type ApiResult } from "../api";
import { queryKeys } from "../query-keys";

export type ThemeLayouts = ApiResult<typeof getApiV1AdminSettingsThemeLayouts>;
/** A layout to choose from, or one things still name though the theme lost it. */
export type ThemeLayout = ThemeLayouts["layouts"][number];

/** Every layout of the live theme and the draft, with who uses it (dashboard.theme.layouts_list). */
export const themeLayoutsQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.settings.themeLayouts(),
    queryFn: () => apiData(getApiV1AdminSettingsThemeLayouts()),
  });

/** The things that name a layout, by what they are; `productCategories`: categories whose products take it. */
export const LAYOUT_USERS = ["products", "productCategories", "categories", "collections", "brands", "pages", "posts"] as const;
export type LayoutUsers = (typeof LAYOUT_USERS)[number];

/** Gives things a layout (dashboard.theme.layout_assign): live at once, since it changes the things and not the theme. */
export const assignThemeLayout = (body: ApiBody<typeof postApiV1AdminSettingsThemeLayoutsAssign>) => apiData(postApiV1AdminSettingsThemeLayoutsAssign({ body }));
