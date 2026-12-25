// What the cart check's proxy (pages/api/checkout/validate-cart.ts) passes on of a request, beside its lines.
import type { CartValidationOptions } from "@/lib/api/orders";
import { isRecord } from "@/lib/is-record";
import { isMarketSubfolder } from "@scalius/shared/markets";

function optionalString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * A delivery rate is checked with its address; a pickup rate on its own
 * (it needs no address). Without a rate only the items are checked.
 */
export function cartCheckOptions(payload: unknown): CartValidationOptions {
  if (!isRecord(payload)) return {};
  const city = optionalString(payload, "city");
  const zone = optionalString(payload, "zone");
  const shippingMethodId = optionalString(payload, "shippingMethodId");
  const token = optionalString(payload, "shippingRateToken");
  const rateQuote = {
    ...(token && token.length <= 2048 ? { shippingRateToken: token } : {}),
    ...(typeof payload.cod === "boolean" ? { cod: payload.cod } : {}),
  };
  // The page's presence (`en-in`): its market prices the cart before an address.
  const presenceValue = optionalString(payload, "presence");
  const presence = isMarketSubfolder(presenceValue) ? { presence: presenceValue } : {};
  // A cart that ships nothing is priced in its billing country's market.
  const billingCountry = optionalString(payload, "billingCountryCode")?.toUpperCase() ?? "";
  if (/^[A-Z]{2}$/.test(billingCountry)) return { billingCountryCode: billingCountry, ...presence };
  // The country goes along whole, Bangladesh too: left out, the page's market would price the cart instead.
  const country = optionalString(payload, "shippingCountryCode")?.toUpperCase() ?? "";
  const place = /^[A-Z]{2}$/.test(country) ? { shippingCountryCode: country } : {};
  // Another country's rate is checked against its region and postal code, never a Bangladesh City/Thana.
  if (country && country !== "BD") {
    return {
      ...place,
      shippingAdminArea: optionalString(payload, "shippingAdminArea"),
      shippingPostalCode: optionalString(payload, "shippingPostalCode"),
      shippingMethodId,
      ...rateQuote,
      ...presence,
    };
  }
  if (city && zone) {
    return {
      ...place,
      city,
      zone,
      area: optionalString(payload, "area"),
      shippingMethodId,
      ...rateQuote,
      ...presence,
    };
  }
  return shippingMethodId ? { ...place, shippingMethodId, ...rateQuote, ...presence } : { ...place, ...presence };
}
