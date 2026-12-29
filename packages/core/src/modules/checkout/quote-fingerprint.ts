import { bytesToBase64Url } from "@scalius/shared/base64url";
import { AppError } from "@scalius/core/errors";
import type { OrderDue } from "@scalius/shared/checkout-payment";
import type { TaxQuote } from "@scalius/core/modules/tax/browser";
import type { StorefrontOrderShippingMethodSnapshot } from "../orders/browser";

/**
 * Hash only the authoritative buyer-visible facts that define the reviewed
 * checkout total. Presentation labels and internal tax allocation details do
 * not invalidate an otherwise identical quote.
 */
export async function buildStorefrontCheckoutQuoteFingerprint(
  quote: TaxQuote,
  shippingMethod: StorefrontOrderShippingMethodSnapshot | null,
  /**
   * `propertiesHash` per quote line (same order). Lines without buyer inputs
   * ("none") keep the pre-Wave A tuple, so a quote reviewed before the
   * deploy still matches an order without properties.
   */
  linePropertiesHashes: readonly string[] = [],
  attributes: Record<string, string> = {},
  /** What is paid now: a deposit the buyer read is the one they are charged. */
  due: OrderDue | null = null,
  /** What paying keeps the buyer's method for (`checkoutKeepsMethod`): signing in after the quote, or new words of the app, is something the buyer has not read. */
  keeps: { methods: readonly string[]; options: ReadonlyArray<{ id: string; title: string; description: string | null }> } | null = null,
): Promise<string> {
  const identity = {
    ...(keeps ? { keeps: [keeps.methods, keeps.options.map((option) => [option.id, option.title, option.description])] } : {}),
    ...(due?.type === "deposit" ? { due: [due.nowMinor, due.onDeliveryMinor, due.laterMinor] } : {}),
    ...(Object.keys(attributes).length ? { attributes: Object.entries(attributes).sort(([a], [b]) => a.localeCompare(b)) } : {}),
    calculationVersion: quote.calculationVersion,
    settingsVersion: quote.settingsVersion,
    currencyCode: quote.currencyCode,
    decimalPlaces: quote.decimalPlaces,
    destination: quote.destination,
    subtotalMinor: quote.subtotalMinor,
    shippingMinor: quote.shippingMinor,
    discountMinor: quote.discountMinor,
    taxMinor: quote.taxMinor,
    totalMinor: quote.totalMinor,
    ...(quote.charges?.length ? { charges: quote.charges.map((charge) => [charge.appId, charge.key, charge.amountMinor, charge.taxMinor]) } : {}),
    shippingMethod: shippingMethod
      ? [
        shippingMethod.id,
        shippingMethod.name,
        shippingMethod.description,
        shippingMethod.baseAmountMinor,
        shippingMethod.feeWaived,
        // The days, not their dates: a promise the merchant changed is reviewed again, a passed midnight is not.
        ...(shippingMethod.deliveryDays ? [shippingMethod.deliveryDays.from, shippingMethod.deliveryDays.to] : []),
      ]
      : null,
    lines: quote.lines.map((line, index) => {
      const tuple: Array<string | number | null> = [
        line.productId,
        line.variantId,
        line.quantity,
        line.unitPriceMinor,
      ];
      const propertiesHash = linePropertiesHashes[index];
      if (propertiesHash && propertiesHash !== "none") tuple.push(propertiesHash);
      return tuple;
    }),
  };
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(identity)),
  );
  return `taxq_${bytesToBase64Url(new Uint8Array(digest)).slice(0, 22)}`;
}

export class StorefrontCheckoutQuoteConflictError extends AppError {
  constructor() {
    super(
      409,
      "storefront_checkout_quote_conflict",
      "Your order total or checkout terms changed. Review the refreshed total and confirm the order again.",
    );
    this.name = "StorefrontCheckoutQuoteConflictError";
  }
}

export function assertStorefrontCheckoutQuoteFingerprint(
  expectedQuoteFingerprint: string,
  currentQuoteFingerprint: string,
): void {
  if (expectedQuoteFingerprint !== currentQuoteFingerprint) {
    throw new StorefrontCheckoutQuoteConflictError();
  }
}
