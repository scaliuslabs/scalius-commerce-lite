import { useQuery } from "@tanstack/react-query";
import { addressCountry } from "@scalius/shared/place-fields";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { fromMinor } from "@scalius/shared/money";
import { resolveDestinationZoneId } from "@scalius/core/modules/delivery/browser";
import { deliveryZonesQuery, type DeliveryZones, type ShippingZone } from "~/lib/api-query-options/shipping";

type DeliveryAddress = {
  /** Absent or BD: Bangladesh, by its City/Thana/Area. */
  countryCode?: string | null;
  city: string;
  zone: string;
  area: string | null;
  adminArea?: string | null;
  postalCode?: string | null;
};

/**
 * The delivery methods checkout offers for an address: the rates of the
 * shipping zone it belongs to (the most specific match: Bangladesh area,
 * thana or city, then postal prefix, admin area, country; checkout's own
 * rule), plus local pickup. Without a destination, every rate.
 */
export function deliveryRatesForAddress(data: DeliveryZones | undefined, address: DeliveryAddress) {
  if (!data) return [];
  // "Zone · Rate", unless the rate is named after its zone ("Inside Dhaka" in "Inside Dhaka").
  const priced = (zone: ShippingZone) =>
    zone.rates.map((rate) => ({ ...rate, fee: fromMinor(rate.feeMinor, getDecimalPlaces(zone.currency)) }));
  const named = (zone: ShippingZone) =>
    priced(zone).map((rate) => ({
      ...rate,
      name: rate.name.trim().toLowerCase() === zone.name.trim().toLowerCase() ? rate.name : `${zone.name} · ${rate.name}`,
    }));
  const pickup = priced(data.pickup);
  const active = (rate: (typeof pickup)[number]) => rate.isActive;
  const country = addressCountry(address.countryCode);
  if (country === "BD" && !address.city) return [...data.zones.flatMap(named), ...pickup].filter(active);
  const zoneId = resolveDestinationZoneId(
    { countryCode: country, city: address.city, zone: address.zone, area: address.area, adminArea: address.adminArea, postalCode: address.postalCode },
    {
      locations: data.zones.flatMap((zone) => zone.places.map((place) => ({ id: place.id, deliveryZoneId: zone.id }))),
      regions: data.zones.flatMap((zone) => zone.regions.map((region) => ({ ...region, zoneId: zone.id }))),
    },
  );
  const zone = data.zones.find((candidate) => candidate.id === zoneId);
  return [...(zone ? named(zone) : []), ...pickup].filter(active);
}

/**
 * The store's delivery zones for the delivery method picker, from the same
 * cache entry as Settings → Shipping.
 */
export const useDeliveryZones = () => useQuery({ ...deliveryZonesQuery, staleTime: 5 * 60 * 1000, retry: false }).data;
