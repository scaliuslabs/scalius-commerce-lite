import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useWatch } from "react-hook-form";
import { postApiV1AdminResourcesOrdersQuote } from "@scalius/api-client/sdk";
import { MAX_LINE_QUANTITY } from "@scalius/shared/order-limits";
import { addressCountry } from "@scalius/shared/place-fields";
import { useDebounce } from "~/hooks/use-debounce";
import { apiData } from "~/lib/api";
import { sameFormValue } from "~/lib/form-values";
import { queryKeys } from "~/lib/query-keys";
import { useOrderForm } from "./OrderFormContext";
import { isPhysicalLine } from "./order-line-properties";

/** The quote takes a street line; no delivery price depends on it, so it never waits for one to be typed. */
const ANY_STREET = "Not entered yet";

/**
 * What the store asks for each delivery method for a new order's items at its
 * address, in minor units by method id: the price checkout shows a buyer,
 * free delivery (over an amount, or of a product) and weight rates included.
 * Null while unknown: no full address or items yet, still asking, or an order
 * the store refuses to price.
 */
function useStoreDeliveryPrices(): ReadonlyMap<string, number> | null {
  const { form } = useOrderForm();
  const [items, city, zone, area, country, adminArea, postalCode, paymentMethod, attributes] = useWatch({
    control: form.control,
    name: ["items", "city", "zone", "area", "shippingCountryCode", "shippingAdminArea", "shippingPostalCode", "paymentMethod", "attributes"],
  });
  const body = useMemo(() => {
    const countryCode = addressCountry(country);
    const answered = Object.fromEntries(Object.entries(attributes ?? {}).filter(([, value]) => value?.trim()));
    const lines = (items ?? []).flatMap(({ productId, variantId, quantity, properties }) =>
      variantId && quantity >= 1 && quantity <= MAX_LINE_QUANTITY ? [{ productId, variantId, quantity, ...(properties?.length ? { properties } : {}) }] : []);
    if (lines.length === 0 || lines.length !== items.length || !items.some(isPhysicalLine)) return null;
    if (countryCode === "BD" && !(city && zone)) return null;
    return {
      items: lines,
      shippingAddress: {
        countryCode, line1: ANY_STREET, adminArea: adminArea || null, postalCode: postalCode || null,
        ...(countryCode === "BD" ? { placeIds: { city, zone, area: area || null } } : {}),
      },
      shippingMinor: "store" as const,
      // Paid already: like an invoice, it need not be a cash amount and may hold downloads.
      ...(paymentMethod === undefined || paymentMethod === "cod" ? {} : { paymentMethod: "net_terms" as const }),
      ...(Object.keys(answered).length > 0 ? { attributes: answered } : {}),
    };
  }, [items, city, zone, area, country, adminArea, postalCode, paymentMethod, attributes]);
  const asked = useDebounce(body, 350);
  const current = sameFormValue(body, asked);
  const { data } = useQuery({
    queryKey: [...queryKeys.orders.manualQuote({ ...asked }), "delivery"],
    queryFn: async () => (await apiData(postApiV1AdminResourcesOrdersQuote({ body: asked! }))).quote.deliveryOptions,
    enabled: asked !== null && current,
    retry: false,
    staleTime: 0,
  });
  return useMemo(() => current && asked && data
    ? new Map(data.map((option) => [option.shippingMethodId, option.amountMinor])) : null, [current, asked, data]);
}

/** Loaded for a new order only: an edited one keeps the charge it was placed with. Draws nothing. */
export default function StoreDeliveryPrices({ onChange }: { onChange: (prices: ReadonlyMap<string, number> | null) => void }) {
  const prices = useStoreDeliveryPrices();
  useEffect(() => onChange(prices), [prices, onChange]);
  return null;
}
