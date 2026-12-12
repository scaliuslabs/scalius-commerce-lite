// src/lib/api/shipping.ts

import { getConfiguredSdkClient } from "./transport";
import type { LocationData, ShippingMethod } from "./types";
import { coalesceRead } from "@/lib/api/transport";
import { unwrapData } from "./unwrap";
import {
  getApiV1LocationsCities,
  getApiV1LocationsZones,
  getApiV1LocationsAreas,
  getApiV1ShippingMethods,
} from "@scalius/api-client/sdk";

/**
 * Fetches a list of all active cities for shipping.
 * Coalesced per request; the API caches it, validated by its dependencies.
 * @returns A promise resolving to an array of city LocationData objects or null on failure.
 */
export async function getCities(): Promise<LocationData[] | null> {
  return coalesceRead(
    "global_shipping_cities",
    async () => {
      try {
        const { data } = await getApiV1LocationsCities({
          client: getConfiguredSdkClient(),
        });
        return unwrapData<LocationData[]>(data);
      } catch (error: unknown) {
        console.error("Error fetching cities:", error);
        return null;
      }
    },
  );
}

/**
 * Fetches a list of all active zones for a given city.
 * Coalesced per request; the API caches it, validated by its dependencies.
 * @param cityId The ID of the parent city.
 * @returns A promise resolving to an array of zone LocationData objects or null on failure.
 */
export async function getZones(cityId: string): Promise<LocationData[] | null> {
  if (!cityId) {
    console.error("getZones: cityId is required.");
    return null;
  }

  return coalesceRead(
    `shipping_zones_${cityId}`,
    async () => {
      try {
        const { data } = await getApiV1LocationsZones({
          client: getConfiguredSdkClient(),
          query: { cityId },
        });
        return unwrapData<LocationData[]>(data);
      } catch (error: unknown) {
        console.error(`Error fetching zones for city "${cityId}":`, error);
        return null;
      }
    },
  );
}

/**
 * Fetches a list of all active areas for a given zone.
 * Coalesced per request; the API caches it, validated by its dependencies.
 * @param zoneId The ID of the parent zone.
 * @returns A promise resolving to an array of area LocationData objects or null on failure.
 */
export async function getAreas(zoneId: string): Promise<LocationData[] | null> {
  if (!zoneId) {
    console.error("getAreas: zoneId is required.");
    return null;
  }

  return coalesceRead(
    `shipping_areas_${zoneId}`,
    async () => {
      try {
        const { data } = await getApiV1LocationsAreas({
          client: getConfiguredSdkClient(),
          query: { zoneId },
        });
        return unwrapData<LocationData[]>(data);
      } catch (error: unknown) {
        console.error(`Error fetching areas for zone "${zoneId}":`, error);
        return null;
      }
    },
  );
}

/**
 * Fetches all active shipping methods available for the store.
 * Coalesced per request; the API caches it, validated by its dependencies.
 * @returns A promise resolving to an array of ShippingMethod objects or null on failure.
 */
export async function getShippingMethods(): Promise<ShippingMethod[] | null> {
  return coalesceRead(
    "global_shipping_methods",
    async () => {
      try {
        const { data } = await getApiV1ShippingMethods({
          client: getConfiguredSdkClient(),
        });
        return unwrapData<{ shippingMethods: ShippingMethod[] }>(data)?.shippingMethods ?? null;
      } catch (error: unknown) {
        console.error("Error fetching shipping methods:", error);
        return null;
      }
    },
  );
}
