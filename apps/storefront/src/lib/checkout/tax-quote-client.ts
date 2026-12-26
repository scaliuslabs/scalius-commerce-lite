import { linePropertyInputOf, type LinePropertyInput } from "@scalius/shared/line-identity";
import { fetchWithTransientRetry } from "../transient-fetch";
import { TAX_QUOTE_TIMEOUT_MS } from "./check-budgets";
import { buyerUiLocaleHeaders } from "../buyer-ui/locale";
import { billingQuoteFields } from "./billing-address";
import {
  normalizeTaxQuoteRequest,
  parseTaxQuoteEnvelope,
  TaxQuoteContractError,
  type CheckoutTaxQuote,
  type QuotedShippingRate,
  type TaxQuoteRequest,
} from "./tax-quote-contract";
import { cartItemVariantLabel } from "../cart/item-options";
import { purchaseOptionsField } from "../cart/purchase-option";
import { currentPresence } from "../presence-url";
import { isCheckoutDeliveryMode } from "./delivery-mode";
import { giftCardRequestFields } from "./gift-card-storage";
import type { CartRuleError, CartValidationIssue } from "../api/orders";
import {
  cartRuleRefusal,
  cartRuleRefusalBuyerUi,
  isDeliveryRateUnavailable,
  parseTaxQuoteCartIssues,
  refusedDeliveryRates,
  refusedForItems,
  unavailableDeliveryLocation,
  type DeliveryLocationLevel,
  type ItemsDeliveryRefusal,
} from "./tax-quote-error-contract";

const TAX_QUOTE_ENDPOINT = "/api/checkout/tax-quote";

type CheckoutCartLine = {
  id?: unknown;
  variantId?: unknown;
  quantity?: unknown;
  name?: unknown;
  options?: unknown;
  properties?: unknown;
  purchaseOptions?: unknown;
};

/** A cart line's buyer inputs as the order routes take them (`{key, value}` and an answer's `revision`). */
export function cartLineInputs(properties: unknown): LinePropertyInput[] | undefined {
  if (!Array.isArray(properties)) return undefined;
  const inputs = properties.flatMap((property) =>
    typeof property === "object" && property !== null &&
      typeof (property as { key?: unknown }).key === "string" &&
      typeof (property as { value?: unknown }).value === "string"
      ? [linePropertyInputOf(property as { key: string; value: string; revision?: unknown })]
      : []);
  return inputs.length > 0 ? inputs : undefined;
}

export class TaxQuoteUnavailableError extends Error {
  constructor() {
    super(
      "We could not verify the current taxes and order total. Please return to your cart and try again.",
    );
    this.name = "TaxQuoteUnavailableError";
  }
}

export class TaxQuoteCartChangedError extends Error {
  constructor(public readonly issues: CartValidationIssue[]) {
    super(
      issues.length === 1
        ? "One cart item changed before payment."
        : `${issues.length} cart items changed before payment.`,
    );
    this.name = "TaxQuoteCartChangedError";
  }
}

/** A store app's rule blocks the order; its messages say why (shown as text). */
export class TaxQuoteCartRulesError extends Error {
  constructor(
    public readonly ruleErrors: CartRuleError[],
    /** The apps' blocks that answer the refusal (unchecked), for a checkout that draws them itself. */
    public readonly buyerUi: unknown[] = [],
  ) {
    super("This order can't be placed yet.");
    this.name = "TaxQuoteCartRulesError";
  }
}

/**
 * The chosen delivery rate no longer serves the address: re-read the rates.
 * When a store app hid it, `shippingRates` are the options still offered.
 */
export class TaxQuoteDeliveryRateError extends Error {
  constructor(
    public readonly shippingRates: QuotedShippingRate[] | null = null,
    /** These items can't take the option (its weight or value limit): it returns when the cart changes. */
    public readonly forItems: ItemsDeliveryRefusal | null = null,
  ) {
    super("The chosen delivery option isn't available for this address.");
    this.name = "TaxQuoteDeliveryRateError";
  }
}

/** The chosen city, thana or area is gone: clear it and ask the buyer again. */
export class TaxQuoteDeliveryLocationError extends Error {
  constructor(public readonly field: DeliveryLocationLevel) {
    super("The chosen delivery area is no longer available.");
    this.name = "TaxQuoteDeliveryLocationError";
  }
}

function readCartItems(value: unknown): Record<string, CheckoutCartLine> {
  if (typeof value !== "string") throw new TaxQuoteUnavailableError();
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new TaxQuoteUnavailableError();
    }
    return parsed as Record<string, CheckoutCartLine>;
  } catch {
    throw new TaxQuoteUnavailableError();
  }
}

function cleanOptionalText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 ? " " : character;
  }).join("").trim();
  return normalized ? normalized.slice(0, maxLength) : undefined;
}

/**
 * The applied discount codes: the cart and checkout transfer carry them as a
 * JSON array string (`discountCodes`); the quote re-checks every one.
 */
export function readDiscountCodes(data: Record<string, unknown>): string[] {
  let value = data.discountCodes;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  return Array.isArray(value)
    ? value.flatMap((code) => {
        const clean = cleanOptionalText(code, 50);
        return clean ? [clean.toUpperCase()] : [];
      })
    : [];
}

function variantLabel(item: CheckoutCartLine): string | undefined {
  return cartItemVariantLabel(item.options) ?? undefined;
}

export function buildTaxQuoteRequest(
  data: Record<string, unknown>,
): TaxQuoteRequest {
  const cartItems = readCartItems(data.cartItems);
  const items = Object.entries(cartItems).map(([cartKey, item]) => ({
    cartKey,
    productId: item.id,
    variantId: item.variantId,
    quantity: item.quantity,
    productName: cleanOptionalText(item.name, 200),
    variantLabel: variantLabel(item),
    properties: cartLineInputs(item.properties),
    ...purchaseOptionsField(item),
  }));
  // The address goes only with a delivery quote: pickup and carts with
  // nothing physical are quoted without one (store-wide tax only).
  const mode = isCheckoutDeliveryMode(data.deliveryMode) ? data.deliveryMode : "delivery";

  try {
    return normalizeTaxQuoteRequest({
      presence: currentPresence(),
      items,
      attributes: data.attributes,
      inventoryPool: data.inventoryPool,
      ...(mode === "delivery" ? { city: data.city, zone: data.zone, area: data.area } : {}),
      // Another country's delivery: its shipping zone matches on these (a Bangladesh address sends none).
      ...(mode === "delivery" && typeof data.shippingCountryCode === "string" ? { shippingCountryCode: data.shippingCountryCode } : {}),
      ...(mode === "delivery" && typeof data.shippingCountryCode === "string" && data.shippingCountryCode.trim().toUpperCase() !== "BD"
        ? {
          shippingAdminArea: data.shippingAdminArea,
          shippingPostalCode: data.shippingPostalCode,
        }
        : {}),
      ...(mode === "none" ? {} : {
        shippingMethodId: data.shippingMethodId,
        shippingRateToken: data.shippingRateToken,
        ...(typeof data.cod === "boolean" ? { cod: data.cod } : {}),
      }),
      // Nothing physical: taxed at the billing country, region and postal code.
      ...billingQuoteFields(mode, data),
      // How the buyer pays, as this page last priced it (a store app may price by it).
      paymentMethod: data.quotedPaymentMethod,
      discountCodes: readDiscountCodes(data),
      // Apply handles only (never a code); no cards sends the old request.
      ...giftCardRequestFields(data.giftCards),
    });
  } catch {
    throw new TaxQuoteUnavailableError();
  }
}


/** The quote request, repeated after a failure in transit (no connection, a timeout, a 5xx or a 429). */
async function postTaxQuote(
  request: TaxQuoteRequest,
  fetcher: typeof fetch,
  delays: readonly number[],
  signal?: AbortSignal,
): Promise<Response> {
  return fetchWithTransientRetry(
    fetcher,
    TAX_QUOTE_ENDPOINT,
    {
      method: "POST",
      headers: {
        ...await buyerUiLocaleHeaders(),
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(request),
      cache: "no-store",
      credentials: "same-origin",
    },
    delays,
    { timeoutMs: TAX_QUOTE_TIMEOUT_MS, ...(signal ? { signal } : {}) },
  );
}

export async function fetchAuthoritativeTaxQuote(
  data: Record<string, unknown>,
  fetcher: typeof fetch = fetch,
  /** Waits between repeats of a quote that failed in transit; none by default (the caller owns the recovery). */
  delays: readonly number[] = [],
  /** Ends the request (and its repeats) when its cart is no longer the one shown. */
  signal?: AbortSignal,
): Promise<CheckoutTaxQuote> {
  const request = buildTaxQuoteRequest(data);

  try {
    const response = await postTaxQuote(request, fetcher, delays, signal);
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const issues = parseTaxQuoteCartIssues(payload);
      if (issues.length > 0) throw new TaxQuoteCartChangedError(issues);
      const ruleErrors = cartRuleRefusal(payload);
      if (ruleErrors) throw new TaxQuoteCartRulesError(ruleErrors, cartRuleRefusalBuyerUi(payload));
      if (isDeliveryRateUnavailable(payload)) {
        throw new TaxQuoteDeliveryRateError(refusedDeliveryRates(payload), refusedForItems(payload));
      }
      const locationGone = unavailableDeliveryLocation(payload);
      if (locationGone) throw new TaxQuoteDeliveryLocationError(locationGone);
      throw new TaxQuoteUnavailableError();
    }
    const quote = parseTaxQuoteEnvelope(await response.json());
    // The quote prices the rate asked for, or no rate at all when nothing in
    // the cart is physical (the API does not use a rate then).
    if (quote.shippingMethod && quote.shippingMethod.id !== request.shippingMethodId) {
      throw new TaxQuoteUnavailableError();
    }
    if (quote.items.length !== request.items.length) {
      throw new TaxQuoteUnavailableError();
    }
    const requestItemsByCartKey = new Map(
      request.items.map((item) => [item.cartKey, item]),
    );
    for (const item of quote.items) {
      const submitted = requestItemsByCartKey.get(item.cartKey);
      if (
        !submitted ||
        submitted.productId !== item.productId ||
        submitted.variantId !== item.variantId ||
        submitted.quantity !== item.quantity
      ) {
        throw new TaxQuoteUnavailableError();
      }
    }
    // A tender may only name a card this request sent.
    const sentHandles = new Set(request.giftCards?.map(({ handle }) => handle));
    if (quote.giftCardTenders?.some(({ handle }) => !sentHandles.has(handle))) {
      throw new TaxQuoteUnavailableError();
    }
    return quote;
  } catch (error) {
    if (error instanceof TaxQuoteCartChangedError) throw error;
    if (error instanceof TaxQuoteCartRulesError) throw error;
    if (error instanceof TaxQuoteDeliveryRateError) throw error;
    if (error instanceof TaxQuoteDeliveryLocationError) throw error;
    if (error instanceof TaxQuoteUnavailableError) throw error;
    if (error instanceof TaxQuoteContractError) throw new TaxQuoteUnavailableError();
    throw new TaxQuoteUnavailableError();
  }
}
