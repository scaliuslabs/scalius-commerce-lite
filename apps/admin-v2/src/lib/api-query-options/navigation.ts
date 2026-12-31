import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import {
  getApiV1AdminNavigationMenus,
  getApiV1AdminNavigationMenusByMenuIdItemsByItemId,
  getApiV1AdminNavigationResources,
  type postApiV1AdminNavigationMenusByMenuIdItems,
} from "@scalius/api-client/sdk";
import { apiData, type ApiBody, type ApiResult } from "../api";
import { queryKeys } from "../query-keys";

export type NavigationMenuSummary =
  ApiResult<typeof getApiV1AdminNavigationMenus>["items"][number];
export type NavigationMenuItemRow =
  ApiResult<typeof getApiV1AdminNavigationMenusByMenuIdItemsByItemId>["item"];
/**
 * Contract gap: the placement-settings, menu detail and menu create responses
 * are declared as open records in apps/api/src/routes/admin/navigation.ts.
 * The menu detail returns a `NavigationMenuSummary`; placements look like this.
 */
export interface NavigationPlacementSetting {
  placement: {
    id: string;
    surface: string;
    slot: string;
    position: number;
    menuId: string;
    labelOverride: string | null;
    isEnabled: boolean;
    revision: number;
  };
  menuName: string;
  menuDeletedAt: string | number | null;
  publishedRevision: number | null;
  publicationItemCount: number | null;
}
export type NavigationResourceOption =
  ApiResult<typeof getApiV1AdminNavigationResources>["items"][number];
export type NavigationResourceType = NavigationResourceOption["type"];
/** Of pages, only the blog's posts or only the rest. */
export type NavigationContentType = NonNullable<NonNullable<Parameters<typeof getApiV1AdminNavigationResources>[0]>["query"]>["contentType"];
export type NavigationItemDraft = Omit<
  ApiBody<typeof postApiV1AdminNavigationMenusByMenuIdItems>,
  "expectedRevision" | "parentId"
>;

/** The store's own that shows most of a page of its kind (a full category, a product with photos and options) and that shoppers can open; null when it has none. */
export const firstNavigationResourceQueryOptions = ({ type, contentType }: { type: NavigationResourceType; contentType?: NavigationContentType }) => queryOptions({
  queryKey: [...queryKeys.navigation.resources({ type, contentType, query: "", limit: 1, selectedId: undefined }), "first"] as const,
  queryFn: async () => {
    const { items } = await apiData(getApiV1AdminNavigationResources({ query: { type, contentType, q: "", best: "true" } }));
    return items.find((item) => item.available) ?? null;
  },
});

/** The names of the store's first hundred of a kind. */
export const navigationResourcesListOptions = (type: NavigationResourceType) => queryOptions({
  queryKey: [...queryKeys.navigation.resources({ type, query: "", limit: 100, selectedId: undefined }), "names"] as const,
  queryFn: async () => (await apiData(getApiV1AdminNavigationResources({ query: { type, q: "", limit: 100 } }))).items.map((item) => item.name),
});

export const navigationResourcesQueryOptions = (input: {
  type: NavigationResourceType;
  contentType?: NavigationContentType;
  query?: string;
  limit?: number;
  selectedId?: string;
}) => {
  const query = input.query?.trim() ?? "";
  const limit = input.limit ?? 20;
  const selectedId = input.selectedId?.trim() || undefined;

  return infiniteQueryOptions({
    queryKey: queryKeys.navigation.resources({
      type: input.type,
      contentType: input.contentType,
      query,
      limit,
      selectedId,
    }),
    queryFn: ({ pageParam }) => apiData(getApiV1AdminNavigationResources({
      query: {
        type: input.type,
        contentType: input.contentType,
        q: query,
        limit,
        ...(pageParam ? { cursor: pageParam } : { selectedId }),
      },
    })),
    initialPageParam: "",
    getNextPageParam: (lastPage) => lastPage.nextCursor || undefined,
    // Resource titles and availability can change in another editor tab.
    // Treat cached pages as hints so reopening/focusing the picker revalidates.
    staleTime: 0,
  });
};
