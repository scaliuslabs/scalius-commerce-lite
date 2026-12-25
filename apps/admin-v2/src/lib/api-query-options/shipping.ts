// Shipping zones and profiles (Settings → Shipping): their own small module, so
// the order form and the product and discount editors load nothing else.
import { getApiV1AdminResourcesShippingProfiles, getApiV1AdminSettingsShippingMethods } from "@scalius/api-client/sdk";
import { apiData, type ApiResult } from "~/lib/api";
import { queryKeys } from "~/lib/query-keys";

/** Every zone with its rates, and local pickup; amounts are minor units of its `currency`, the store's. */
export type DeliveryZones = ApiResult<typeof getApiV1AdminSettingsShippingMethods>;
export type ShippingZone = DeliveryZones["pickup"];
export type ShippingRate = ShippingZone["rates"][number];
export type ShippingProfile = ApiResult<typeof getApiV1AdminResourcesShippingProfiles>["shippingProfiles"][number];
export type ShippingProfileRate = ShippingProfile["rates"][number];

/** Whoever may take or edit an order may read them. */
export const deliveryZonesQuery = {
  queryKey: queryKeys.settings.shippingMethods(),
  queryFn: () => apiData(getApiV1AdminSettingsShippingMethods()),
};

export const shippingProfilesQuery = {
  queryKey: queryKeys.settings.shippingProfiles(),
  queryFn: async () => (await apiData(getApiV1AdminResourcesShippingProfiles())).shippingProfiles,
};
