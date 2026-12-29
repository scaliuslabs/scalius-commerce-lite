import { checkoutTrackingSignals } from "@/lib/tracking/checkout-signals";
import { countryName } from "@/lib/country-name";
import { checkoutText } from "@/lib/checkout-text";
import { buyerApiErrorText } from "../buyer-api-errors";
// src/lib/cart/server.ts

import { MAX_LINE_QUANTITY } from "@scalius/shared/order-limits";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import {
  createOrder,
  type CreateOrderPayload,
} from "@/lib/api";
import {
  validateCartItems as validateCartItemsWithApi,
  type CartRuleError,
  type CartValidationIssue,
} from "@/lib/api/orders";
import { CART_RULES_REASON } from "@/lib/checkout/tax-quote-error-contract";
import { validateAndFormatPhone } from "@scalius/shared/customer-utils";
import { CheckoutBuyerMessage, CheckoutCopyError, checkoutFailureText } from "@/lib/checkout/error-messages";
import { checkoutOrderFailureText } from "@/lib/checkout/order-failure-text";
import { isLocationCountry, readForeignAddressFields, shippingCountryOf } from "@/lib/checkout/shipping-country";
import { readDiscountCodes } from "@/lib/checkout/tax-quote-client";
import { BILLING_ADDRESS_FIELDS, checkoutBillingFields } from "@/lib/checkout/billing-address";
import { marketingConsentOrderField } from "@/lib/checkout/marketing-consent";
import { termsAcceptedOrderField } from "@/lib/checkout/terms-text";
import { cashUnpayableNames, whatCanPayText, type PayableGateway } from "@/lib/checkout/what-can-pay";
import { numberLocale } from "@scalius/shared/locale-format";
import { formatList } from "@scalius/shared/locale-words";
import { parseCheckoutAttributes, parseRequestProperties } from "@/lib/checkout/tax-quote-contract";
import { cartLinePurchaseOptionIds } from "./purchase-option";
import {
  checkoutAddressForMode,
  missingCheckoutFields,
  resolveCheckoutDeliveryMode,
} from "@/lib/checkout/delivery-mode";
import {
  cartItemVariantLabel,
  normalizeCartItemOptions,
  type CartItemOption,
} from "./item-options";
import { isRecord } from "@/lib/is-record";
import { pagePhoneCountry } from "@/lib/phone-countries";
import { readPagePhone } from "@/lib/phone-country-policy";

type ProcessOrderOptions = {
  /**
   * The page's checkout language (the store's, with the merchant's wording):
   * every refusal the buyer reads is its copy, never English written here.
   */
  copy: CheckoutLanguageData;
  /** The page's language code, for the country's name in a refusal. */
  languageCode?: string;
  customerSessionToken?: string | null;
  /** The buyer's own request headers: their cookies name the storefront context the order runs on. */
  buyerHeaders?: Headers;
  /** Settings → Checkout: every order asks for a full billing address. */
  requireFullBillingAddress?: boolean;
  /** The store's methods and whether it holds a live gift card (checkout configuration), for what can pay instead of cash. */
  payment?: { gateways: readonly PayableGateway[]; giftCardsLive: boolean };
};

/** `details.reason` of this form's refusal of cash for lines cash can't pay for: the cart page links to the payment step's gift card entry. */
const CASH_UNPAYABLE_REASON = "cash_unpayable";

export function cashUnpayableRefused(result: object): boolean {
  const details = "details" in result ? result.details : undefined;
  return typeof details === "object" && details !== null && "reason" in details && details.reason === CASH_UNPAYABLE_REASON;
}

/**
 * Validates a parsed cart item has the required shape and safe value ranges.
 * Rejects items with missing/malformed fields to prevent price manipulation
 * or injection via crafted form data.
 */
interface ValidatedCartItem {
  cartKey: string;
  id: string;
  slug?: string;
  name: string;
  price: number;
  quantity: number;
  image?: string;
  variantId: string;
  options?: CartItemOption[];
  freeDelivery?: boolean;
  /** Buyer inputs (`{key, value, revision?}`), sent in the body to be validated and priced by the API. */
  properties?: Array<{ key: string; value: string; revision?: string }>;
  /** The apps' purchase options for the line (`<app id>.<key>`, one per app, sorted). */
  purchaseOptions?: string[];
}

/** Whether a line of the posted cart is physical; one whose kind is not said counts as physical (store/cart.ts `cartNeedsDeliveryMethod`). */
const shipsSomething = (raw: unknown): boolean => isRecord(raw)
  && Object.values(raw).some((item) => !isRecord(item) || item.fulfillmentKind === undefined || item.fulfillmentKind === "physical");

function parseCartItems(raw: unknown): ValidatedCartItem[] {
  if (raw === null || typeof raw !== "object") {
    throw new CheckoutCopyError("checkoutDetailsUnreadableText", "Cart data must be a non-null object.");
  }

  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) {
    throw new CheckoutCopyError("cartEmptyErrorText", "Cart is empty.");
  }

  return entries.map(([cartKey, entry], idx) => {
    if (entry === null || typeof entry !== "object") {
      throw new CheckoutCopyError("checkoutDetailsUnreadableText", `Cart item at index ${idx} is not an object.`);
    }

    const item = entry as Record<string, unknown>;

    // Required string fields
    if (typeof item.id !== "string" || item.id.length === 0) {
      throw new CheckoutCopyError("checkoutDetailsUnreadableText", `Cart item at index ${idx} has an invalid or missing id.`);
    }
    if (typeof item.name !== "string" || item.name.length === 0) {
      throw new CheckoutCopyError("checkoutDetailsUnreadableText", `Cart item at index ${idx} has an invalid or missing name.`);
    }
    if (
      typeof item.variantId !== "string" ||
      item.variantId.trim() === "" ||
      item.variantId.trim() === "default"
    ) {
      throw new CheckoutCopyError("checkoutDetailsUnreadableText", `Cart item "${item.name}" has an invalid or missing saved variant.`);
    }

    // Required numeric fields
    if (typeof item.price !== "number" || !Number.isFinite(item.price) || item.price < 0) {
      throw new CheckoutCopyError("checkoutDetailsUnreadableText", `Cart item "${item.name || idx}" has an invalid price.`);
    }
    if (
      typeof item.quantity !== "number" ||
      !Number.isInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > MAX_LINE_QUANTITY
    ) {
      throw new CheckoutCopyError(
        "checkoutDetailsUnreadableText",
        `Cart item "${item.name || idx}" has an invalid quantity. Must be a whole number from 1 to ${MAX_LINE_QUANTITY}.`,
      );
    }

    // Optional string fields — must be strings if present
    const optionalStr = (key: string): string | undefined => {
      if (item[key] === undefined || item[key] === null || item[key] === "") return undefined;
      if (typeof item[key] !== "string") {
        throw new CheckoutCopyError("checkoutDetailsUnreadableText", `Cart item "${item.name}" has an invalid ${key} (expected string).`);
      }
      return item[key] as string;
    };

    let properties: ValidatedCartItem["properties"];
    try {
      properties = parseRequestProperties(
        Array.isArray(item.properties)
          ? item.properties.map((property) =>
              typeof property === "object" && property !== null
                // The revision rides along: a choice the buyer agreed to is taken only with it.
                ? { key: (property as { key?: unknown }).key, value: (property as { value?: unknown }).value, revision: (property as { revision?: unknown }).revision }
                : property)
          : item.properties,
      );
    } catch {
      throw new CheckoutCopyError("checkoutDetailsUnreadableText", `Cart item "${item.name}" has invalid details.`);
    }
    // A cart line keeps `{ id, title }` per app; malformed ones are refused, never bought one-time.
    const purchaseOptions = cartLinePurchaseOptionIds(item);
    if (!purchaseOptions) {
      throw new CheckoutCopyError("checkoutDetailsUnreadableText", `Cart item "${item.name}" has invalid details.`);
    }

    return {
      cartKey,
      id: item.id as string,
      slug: optionalStr("slug"),
      name: item.name as string,
      price: item.price as number,
      quantity: item.quantity as number,
      image: optionalStr("image"),
      variantId: item.variantId.trim(),
      options: normalizeCartItemOptions(item.options),
      freeDelivery: typeof item.freeDelivery === "boolean" ? item.freeDelivery : undefined,
      ...(properties ? { properties } : {}),
      ...(purchaseOptions.length > 0 ? { purchaseOptions } : {}),
    };
  });
}

function displayVariantLabel(item: ValidatedCartItem): string | null {
  return cartItemVariantLabel(item.options);
}

function isCartValidationIssue(value: unknown): value is CartValidationIssue {
  return (
    isRecord(value) &&
    typeof value.index === "number" &&
    typeof value.productId === "string" &&
    typeof value.message === "string"
  );
}

function itemIssuesFromDetails(details: unknown): CartValidationIssue[] | undefined {
  if (!isRecord(details) || !Array.isArray(details.itemIssues)) return undefined;
  const issues = details.itemIssues.filter(isCartValidationIssue);
  return issues.length > 0 ? issues : undefined;
}

function failedOrder(
  message: string,
  itemIssues?: CartValidationIssue[],
  ruleErrors?: CartRuleError[],
) {
  return {
    success: false,
    error: { message },
    ...(itemIssues && itemIssues.length > 0
      ? { details: { itemIssues } }
      : ruleErrors && ruleErrors.length > 0
        // The API's own refusal shape, so the cart says each rule where it belongs.
        ? { details: { reason: CART_RULES_REASON, ruleErrors } }
        : {}),
  };
}

/** Another country's region and postal code as posted, trimmed (empty ones left out). */
function readForeignDestination(formData: FormData): { shippingAdminArea?: string; shippingPostalCode?: string } {
  const text = (name: string) => {
    const value = formData.get(name);
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const shippingAdminArea = text("shippingAdminArea");
  const shippingPostalCode = text("shippingPostalCode");
  return {
    ...(shippingAdminArea ? { shippingAdminArea } : {}),
    ...(shippingPostalCode ? { shippingPostalCode } : {}),
  };
}

/**
 * A cash order refused because the store sells only to signed-in customers
 * and the session ended during the press (another tab signed out): the cart
 * opens sign-in instead of saying an error, and the buyer presses again on it.
 */
export function cashOrderNeedsSignIn(result: object): boolean {
  return "errorCode" in result && result.errorCode === "customer_sign_in_required";
}

export async function processOrder(
  formData: FormData,
  options: ProcessOrderOptions,
) {
  const { copy } = options;
  try {
    const customerName = formData.get("customerName") as string;
    const rawPhone = (formData.get("customerPhone") as string)?.trim();
    // Absent on a store that sells only to Bangladesh (no country field).
    const shippingCountryCode = shippingCountryOf(formData.get("shippingCountryCode"));
    const foreignAddress = !isLocationCountry(shippingCountryCode);
    // The country goes along wherever the form asks for one, Bangladesh too.
    const posted = formData.get("shippingCountryCode") ? { shippingCountryCode } : {};
    // A number without its country code is read in the address country, else the page market's one country.
    const phoneCountry = formData.get("shippingCountryCode") ? shippingCountryCode : pagePhoneCountry();
    let customerPhone: string;
    try {
      customerPhone = validateAndFormatPhone(rawPhone, { country: phoneCountry });
    } catch {
      return {
        success: false,
        error: { message: phoneCountry === "BD" ? copy.phoneInvalidText : copy.phoneIntlInvalidText },
      };
    }
    const customerEmail = (formData.get("customerEmail") as string) || null;
    // The optional WhatsApp number goes with the order as on the payment step.
    const typedWhatsapp = (formData.get("customerWhatsapp") as string | null)?.trim().slice(0, 32) || null;
    const customerWhatsapp = typedWhatsapp && readPagePhone(typedWhatsapp, phoneCountry);
    if (typedWhatsapp && !customerWhatsapp) return { success: false, error: { message: copy.whatsappInvalidText } };
    const shippingAddress = formData.get("shippingAddress") as string;
    const cityId = formData.get("city") as string;
    const zoneId = formData.get("zone") as string;
    const areaId = (formData.get("area") as string) || null;
    const notes = (formData.get("notes") as string) || null;
    const attributes = parseCheckoutAttributes(formData.get("attributes"));
    const cartItemsJson = formData.get("cartItems") as string;
    const shippingLocationId = formData.get("shippingLocation") as string;
    const shippingRateToken = typeof formData.get("shippingRateToken") === "string"
      ? String(formData.get("shippingRateToken"))
      : undefined;
    const discountCodes = readDiscountCodes({ discountCodes: formData.get("discountCodes") });
    const checkoutId = formData.get("checkoutId") as string | null;
    const checkoutRequestId = checkoutId?.trim();
    const expectedQuoteFingerprint = (
      formData.get("expectedQuoteFingerprint") as string | null
    )?.trim();

    if (!checkoutRequestId) {
      throw new CheckoutCopyError("checkoutAttemptExpiredText", "missing checkout id");
    }
    if (!expectedQuoteFingerprint) {
      throw new CheckoutCopyError("totalChangedReviewText", "missing quote fingerprint");
    }

    let cartItems: unknown;
    try {
      cartItems = JSON.parse(cartItemsJson);
    } catch {
      throw new CheckoutCopyError("checkoutDetailsUnreadableText", "cart items are not JSON");
    }
    // Validate cart item shape and value ranges (defense against crafted form data)
    const cartItemsArray = parseCartItems(cartItems);

    // Phone and name are required on every path: this form places cash
    // orders only, and the shared contact rule (orderContactNeeds) always
    // needs a phone for them. The rest depends on the path below.
    if (!customerName || !customerPhone || cartItemsArray.length === 0) {
      throw new CheckoutCopyError("checkoutFieldsMissingText", "name, phone or cart missing");
    }

    // The buyer's Delivery/Pickup choice only decides what is sent: the API
    // resolves the path from the SKUs and the chosen rate's kind.
    const chosenPath = formData.get("deliveryMode") === "pickup" ? "pickup" : "delivery";
    const cartValidation = await validateCartItemsWithApi(
      cartItemsArray.map((item) => ({
        cartKey: item.cartKey,
        productId: item.id,
        variantId: item.variantId,
        quantity: item.quantity,
        price: item.price,
        productName: item.name,
        variantLabel: displayVariantLabel(item),
        ...(item.properties ? { properties: item.properties } : {}),
        ...(item.purchaseOptions ? { purchaseOptions: item.purchaseOptions } : {}),
      })),
      {
        ...(attributes ? { attributes } : {}),
        ...(shippingLocationId ? { shippingMethodId: shippingLocationId } : {}),
        ...(shippingRateToken ? { shippingRateToken } : {}),
        cod: true,
        // Whose prices: the country always, Bangladesh and a cart that ships nothing (its billing country) too.
        ...(chosenPath !== "delivery" ? {}
          : !shipsSomething(cartItems)
            ? formData.get("billingCountryCode") ? { billingCountryCode: String(formData.get("billingCountryCode")) } : {}
            : foreignAddress
              // Its shipping zone matches on the region and postal code (MARKETS-DESIGN step 3b).
              ? { shippingCountryCode, ...readForeignDestination(formData) }
              : { ...posted, ...(cityId && zoneId ? { city: cityId, zone: zoneId, area: areaId } : {}) }),
      },
      options.customerSessionToken,
      options.buyerHeaders,
    );

    if (!cartValidation.success) {
      return failedOrder(
        buyerApiErrorText(cartValidation, { locale: options.languageCode, fallback: copy.cartAvailabilityFailedText }),
        itemIssuesFromDetails(cartValidation.details),
      );
    }
    if (!cartValidation.data.valid) {
      const firstIssue = cartValidation.data.issues[0];
      const ruleErrors = cartValidation.data.ruleErrors ?? [];
      return failedOrder(
        firstIssue ? buyerApiErrorText(firstIssue, { locale: options.languageCode }) : copy.cartRulesBlockedText,
        cartValidation.data.issues,
        ruleErrors,
      );
    }
    const validated = cartValidation.data;
    const delivery = validated.delivery;
    // Nothing physical: no method, no fee, no address. Otherwise the rate's
    // own kind decides between delivery (address required) and pickup.
    const mode = resolveCheckoutDeliveryMode(
      validated.requiresDeliveryMethod !== false,
      delivery?.kind ?? chosenPath,
    );
    const missing = missingCheckoutFields(mode, {
      customerName,
      customerPhone,
      shippingAddress,
      city: cityId,
      zone: zoneId,
      shippingMethod: shippingLocationId,
    }, shippingCountryCode);
    if (missing.length > 0) {
      throw new CheckoutCopyError("checkoutFieldsMissingText", `missing: ${missing.join(", ")}`);
    }
    if (mode !== "none" && !delivery) {
      throw new CheckoutCopyError("checkoutDeliveryChangedText", "no delivery in the validated cart");
    }
    // This form places cash-on-delivery orders only; a cart that can't be
    // paid in cash (nothing handed over in person, or a delivery to a
    // country cash on delivery doesn't serve) is refused before commit.
    // Its quote said there is nothing to pay: no method is asked (the API refuses `none` for an order that costs something).
    const nothingToPay = formData.get("nothingToPay") === "1";
    if (!nothingToPay && Array.isArray(validated.allowedPaymentMethods) && !validated.allowedPaymentMethods.includes("cod")) {
      if (mode === "delivery" && foreignAddress) {
        throw new CheckoutBuyerMessage(checkoutText(copy.cashOnDeliveryCountryUnavailableText, {
          country: countryName(shippingCountryCode, options.languageCode || "en"),
        }));
      }
      // Lines cash can't pay for (a key, a download, a gift card): say what can (the cart's own words).
      const names = cashUnpayableNames(validated.items);
      const words = names.length === 0 ? null : whatCanPayText(copy, {
        items: formatList(names, numberLocale(options.languageCode || "en")),
        gateways: options.payment?.gateways ?? [],
        signedIn: Boolean(options.customerSessionToken),
        giftCardsLive: options.payment?.giftCardsLive === true,
      });
      if (words !== null) return { success: false, error: { message: words }, details: { reason: CASH_UNPAYABLE_REASON } };
      throw new CheckoutCopyError("cashOnDeliveryUnavailableText", "cash on delivery is not allowed for this cart");
    }

    const inputsByCartKey = new Map(cartItemsArray.map((item) => [item.cartKey, item.properties]));
    const processedItems: CreateOrderPayload["items"] = validated.items.map((item) => {
      const properties = item.cartKey ? inputsByCartKey.get(item.cartKey) : undefined;
      // The options the server accepted on the line (it refuses one no app offers).
      const purchaseOptions = (item.purchaseOptions ?? []).map(({ id }) => id);
      return {
        cartKey: item.cartKey,
        productId: item.productId,
        variantId: item.variantId,
        quantity: item.quantity,
        price: item.unitPrice,
        productName: item.productName,
        variantLabel: item.variantLabel,
        ...(properties ? { properties } : {}),
        ...(purchaseOptions.length > 0 ? { purchaseOptions } : {}),
      };
    });
    const address = checkoutAddressForMode(mode, {
      ...posted,
      ...(foreignAddress ? readForeignAddressFields((field) => formData.get(field)) : {}),
      shippingAddress,
      city: cityId,
      zone: zoneId,
      area: areaId,
      cityName: delivery?.cityName,
      zoneName: delivery?.zoneName,
      areaName: delivery?.areaName,
    });
    // Only what checkout asked for (Shopify's rule): "same as shipping", or the billing address.
    const billing = checkoutBillingFields(mode, options.requireFullBillingAddress === true, {
      billingSameAsShipping: formData.get("billingSameAsShipping"),
      billingCountryCode: formData.get("billingCountryCode"),
      ...Object.fromEntries(BILLING_ADDRESS_FIELDS.map((field) => [field, formData.get(field)])),
    });
    const payload: CreateOrderPayload = {
      checkoutRequestId,
      expectedQuoteFingerprint,
      customerName,
      customerPhone,
      customerEmail,
      customerWhatsapp,
      ...address,
      ...billing,
      notes,
      ...(attributes ? { attributes } : {}),
      items: processedItems,
      shippingCharge: mode === "none" ? 0 : delivery?.shippingCharge ?? 0,
      shippingMethodId: mode === "none" ? null : shippingLocationId,
      ...(mode === "delivery" && shippingRateToken ? { shippingRateToken } : {}),
      discountCodes,
      paymentMethod: nothingToPay ? "none" : "cod",
      // Only when the buyer ticked the marketing consent box.
      ...marketingConsentOrderField(formData),
      // The terms box, when the store asks for it (the API refuses an order without it then).
      ...termsAcceptedOrderField(formData),
    };

    // The buyer's consent choice goes with the order here as it does from the cart's checkout.
    const trackingSignals = options.buyerHeaders ? checkoutTrackingSignals({ headers: options.buyerHeaders }) : null;
    const result = await createOrder({ ...payload, trackingSignals }, {
      customerSessionToken: options.customerSessionToken,
      cookieHeader: options.buyerHeaders?.get("cookie") ?? null,
      buyerHeaders: options.buyerHeaders ?? null,
    });

    // The order's own batch deleted this checkout's abandoned snapshot.
    return result.success ? result : {
      ...result,
      error: checkoutOrderFailureText(result.status, "", copy, result.errorCode, result.details, {
        lines: validated.items,
        locale: options.languageCode,
      }),
    };
  } catch (error: unknown) {
    console.error("Order processing failed:", error);
    return {
      success: false,
      // The buyer's words only: a developer's message stays in the log above.
      error: { message: checkoutFailureText(error, copy, "unexpectedErrorText") },
    };
  }
}
