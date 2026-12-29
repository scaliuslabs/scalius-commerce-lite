import { queryOptions } from "@tanstack/react-query";
import { getApiV1AdminSettingsThemeLayouts } from "@scalius/api-client/sdk";
import { apiData, type ApiResult } from "../api";
import { queryKeys } from "../query-keys";

type ThemeLayouts = ApiResult<typeof getApiV1AdminSettingsThemeLayouts>;
/** A layout to choose from, or one things still name though the theme lost it. */
export type ThemeLayout = ThemeLayouts["layouts"][number];

/** Every layout of the live theme and the draft, with who uses it (dashboard.theme.layouts_list). */
export const themeLayoutsQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.settings.themeLayouts(),
    queryFn: () => apiData(getApiV1AdminSettingsThemeLayouts()),
  });
