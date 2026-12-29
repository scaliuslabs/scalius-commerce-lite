import { readDeliveryPromise, type DeliveryPromise } from "@scalius/shared/delivery-promise";
import {
  isDeliveryMethodKind,
  isFulfillmentType,
  type DeliveryMethodKind,
  type FulfillmentType,
} from "@scalius/shared/fulfilment";
import { isMarketSubfolder } from "@scalius/shared/markets";
import type { OrderDue } from "@scalius/shared/checkout-payment";
import type { KeepsPaymentMethod } from "./keeps-method";
import { readNoPaymentMethod, type NoMethodFacts } from "./no-payment-method";
import { parseCheckoutAttributeValues } from "@/lib/buyer-ui/checkout-attributes";
import { ADD_ON_ROWS_MAX, ADD_ON_TITLE_MAX, readAddOnDetails, type AddOnTotalRow, type AddOnTotals } from "@scalius/shared/add-on-totals";
import { LINE_ADD_ONS_MAX } from "@scalius/shared/line-identity";
import { LINE_PROPERTY_INPUT_LIMITS, linePropertyInputOf, normalizeLinePurchaseOptions, type LinePropertyInput } from "@scalius/shared/line-identity";
import { APP_SCOPED_KEY_MAX_LENGTH, isAppScopedKey } from "@scalius/shared/plugins/ids";
import { normalizeCartLinePurchaseOptions, type CartLinePurchaseOption } from "../cart/purchase-option";
import { GIFT_CARD_HANDLE_PATTERN, MAX_GIFT_CARDS_PER_ORDER } from "./gift-card-storage";
import { MAX_CODE_LENGTH, MAX_DISCOUNT_CODES, MAX_ID_LENGTH, MAX_NAME_LENGTH, MAX_SHIPPING_METHOD_NAME_LENGTH, TAX_QUOTE_MAX_ITEMS, assertAmountMatchesMinor, bundleDiscountLine, displayLines, displayText, fail, nonNegativeAmount, nonNegativeSafeInteger, parseDiscountFacts, parseQuotedShippingRate, positiveQuantity, requiredString, withoutLaterShippingRates, type CheckoutDiscountFacts, type CheckoutDiscountLine, type QuotedShippingRate } from "./quote-facts";
import { isRecord } from "@/lib/is-record";

export {
  TaxQuoteContractError,
  discountLineKey,
  parseDiscountFacts,
} from "./quote-facts";
export type {
  CheckoutDiscountFacts,
  CheckoutDiscountOffer,
  QuotedShippingRate,
} from "./quote-facts";

export const TAX_QUOTE_MAX_REQUEST_BYTES = 256 * 1024;
export const TAX_QUOTE_MAX_RESPONSE_BYTES = 256 * 1024;

const MAX_CART_KEY_LENGTH = 256;
const MAX_LABEL_LENGTH = 200;
const MAX_LOCATION_LENGTH = 180;
const MAX_DISPLAY_LABEL_LENGTH = 80;
const MAX_SHIPPING_METHOD_DESCRIPTION_LENGTH = 255;
/** Bounds for the options and methods a store app leaves on a quote. */
const MAX_QUOTED_SHIPPING_RATES = 100;
const MAX_QUOTED_PAYMENT_METHODS = 32;
const MAX_PAYMENT_METHOD_ID_LENGTH = 64;
const MAX_PAYMENT_METHOD_NAME_LENGTH = 100;
const FINGERPRINT_PATTERN = /^taxq_[A-Za-z0-9_-]{22}$/;
const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;

type TaxQuoteInventoryPool = "regular" | "preorder" | "backorder";

interface TaxQuoteRequestItem {
  cartKey?: string;
  productId: string;
  variantId: string;
  quantity: number;
  productName?: string;
  variantLabel?: string;
  /** Buyer inputs (body only, never a URL). */
  properties?: Array<{ key: string; value: string }>;
  /** The apps' purchase options for the line (`<app id>.<key>`, one per app, sorted); absent: one-time. */
  purchaseOptions?: string[];
}

export interface TaxQuoteRequest {
  /** The page's presence (`bn`, `en-in`; none at the root): the context keeps it, so the order's market and messages follow it. */
  presence?: string;
  attributes?: Record<string, string>;
  items: TaxQuoteRequestItem[];
  inventoryPool?: TaxQuoteInventoryPool;
  /** Delivery only; pickup and carts with nothing physical send no address. */
  city?: string;
  zone?: string;
  area?: string;
  /**
   * Delivery outside Bangladesh: the country and, when known, its admin
   * area and postal code (its shipping zone matches on them). A Bangladesh
   * address sends none of them, as before.
   */
  shippingCountryCode?: string;
  shippingAdminArea?: string;
  shippingPostalCode?: string;
  /**
   * A cart with nothing physical: its billing country and, when given, its
   * region and postal code (it is taxed there).
   */
  billingCountryCode?: string;
  billingAdminArea?: string;
  billingPostalCode?: string;
  /** A delivery or pickup rate; absent when nothing is physical. */
  shippingMethodId?: string;
  shippingRateToken?: string;
  cod?: boolean;
  /** How the buyer pays, once chosen: it moves the total where `paymentMethodPrices` says so. */
  paymentMethod?: string;
  discountCodes: string[];
  /** Applied gift cards by apply handle (never a code); absent without cards. */
  giftCards?: Array<{ handle: string }>;
}

/** A buyer input as the order will keep it. */
interface TaxQuoteItemProperty {
  key: string;
  label: string;
  value: string;
  displayValue: string;
  priceMinor: number;
  /** The app the entry belongs to (its input or add-on). */
  appId?: string;
  /** A choice its app draws itself: printed only where the line holds no add-on of that app (`printedLineAnswers`). */
  appDrawnChoice?: true;
}

/** An entry's app and app-drawn mark, display only: a malformed one is dropped, never the line. */
function entryApp(entry: Record<string, unknown>): Pick<TaxQuoteItemProperty, "appId" | "appDrawnChoice"> {
  return {
    ...(typeof entry.appId === "string" && entry.appId.length > 0 && entry.appId.length <= APP_SCOPED_KEY_MAX_LENGTH ? { appId: entry.appId } : {}),
    ...(entry.appDrawnChoice === true ? { appDrawnChoice: true as const } : {}),
  };
}

interface TaxQuoteItem {
  cartKey: string;
  productId: string;
  variantId: string;
  quantity: number;
  /** One unit including the surcharges of its buyer inputs. */
  unitPrice: number;
  productName: string;
  variantLabel: string | null;
  fulfillmentType: FulfillmentType | null;
  properties: TaxQuoteItemProperty[];
  propertiesPriceMinor: number;
  /** Apps' add-ons to each unit, in `unitPrice` ("Add-on: …"); never buyer inputs. */
  adjustments?: TaxQuoteItemProperty[];
  /** The apps' purchase options the line is bought with (a subscription, a protection plan), sorted by id; absent: one-time. */
  purchaseOptions?: CartLinePurchaseOption[];
  propertiesHash: string | null;
  /** The line's share of the discounts in minor units, where the quote names it; a line it pays in full reads free. */
  discountMinor?: number;
}

interface TaxQuotePickup {
  address: string | null;
  hours: string | null;
}

interface TaxQuoteShippingMethod {
  id: string;
  name: string;
  description: string | null;
  /** The delivery days an order placed now is promised. */
  expectedDelivery?: DeliveryPromise | null;
  baseAmountMinor: number;
  feeWaived: boolean;
}



/** A payment method as a store app left it on this quote: shown in this order, with this name. */
interface QuotedPaymentMethod {
  id: string;
  name: string;
}


/** What one applied gift card pays on this quote. */
interface TaxQuoteGiftCardTender {
  handle: string;
  last4: string;
  applied: number;
  appliedMinor: number;
  /** The card's balance as the quote read it. */
  balance: number;
  balanceMinor: number;
}

/** A card the quote could not use (`handle` null for a problem with the cards as a whole). */
interface TaxQuoteGiftCardIssue {
  handle: string | null;
  code: string;
  message: string;
}

/** The gift-card tender on a quote; present whenever the API reports it. */
interface CheckoutGiftCardQuoteFacts {
  giftCardTenders?: TaxQuoteGiftCardTender[];
  giftCardIssues?: TaxQuoteGiftCardIssue[];
  /** Total minus gift cards: what cash on delivery or a gateway collects. */
  amountDue?: number;
  amountDueMinor?: number;
}

export interface CheckoutTaxQuote extends CheckoutDiscountFacts, CheckoutGiftCardQuoteFacts {
  /**
   * The store apps' blocks as the API sent them (objects, at most 40), not yet
   * checked: whatever draws them checks each one (`renderBuyerUi`, loaded only
   * when there is one; the quick checkout parses them on the server), so the
   * block schema and zod stay off the cart page's first paint.
   */
  buyerUi?: UncheckedBuyerUi;
  valid: true;
  quoteFingerprint: string;
  /** The storefront context revision this quote priced: the order is placed at it (`expectedRevision`). */
  contextRevision?: number;
  displayLabel: string;
  pricesIncludeTax: boolean;
  shippingTaxed: boolean;
  currencyCode: string;
  decimalPlaces: number;
  settingsVersion: number;
  subtotalMinor: number;
  subtotalAmount: number;
  /** The apps' add-ons as their own summary rows (`addOnRowsOver` gives the items' subtotal they leave): absent, none. */
  addOns?: AddOnTotalRow[];
  shippingMinor: number;
  shippingAmount: number;
  discountMinor: number;
  discountAmount: number;
  /** The charges store apps add (a cash fee, a gift box), each its own row, in the total; absent, none. */
  charges?: Array<{ title: string; amountMinor: number }>;
  /** The methods this payment would keep for later charges, and what for: said beside the pay button. Absent: none. */
  keepsPaymentMethod?: KeepsPaymentMethod;
  /** A store app prices the order by the payment method: the page asks for the quote again with each one chosen. */
  paymentMethodPrices?: true;
  taxMinor: number;
  taxAmount: number;
  totalMinor: number;
  totalAmount: number;
  /** Null when the cart has nothing physical (no delivery method, no fee). */
  shippingMethod: TaxQuoteShippingMethod | null;
  shippingRateToken?: string | null;
  deliveryMethodKind: DeliveryMethodKind | null;
  /** Some line ships: the order needs the delivery address. */
  requiresShipping: boolean;
  /** Where and when to collect, for a pickup method. */
  pickup: TaxQuotePickup | null;
  /** Payment methods this cart may use (no cash on delivery when nothing is handed over). */
  allowedPaymentMethods: string[];
  /** What a payment started now charges, and what is left for the delivery (in cash); the page only draws it. */
  due: OrderDue & { now: number; onDelivery: number; later: number };
  /** Why no method can pay this order; null when one can. */
  noPaymentMethod: NoMethodFacts | null;
  /**
   * The delivery options to show, when a store app changed them (absent when
   * none did: the options stay as read from the store).
   */
  shippingRates?: QuotedShippingRate[] | null;
  /** The payment methods to show, when a store app changed them (absent when none did). */
  paymentMethods?: QuotedPaymentMethod[] | null;
  items: TaxQuoteItem[];
}


function optionalString(value: unknown, maxLength: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return requiredString(value, maxLength);
}

function nullableDescription(value: unknown, maxLength: number): string | null {
  if (value === null) return null;
  if (typeof value !== "string") fail();
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > maxLength) fail();
  for (const character of normalized) {
    const code = character.charCodeAt(0);
    if ((code <= 31 && code !== 9 && code !== 10 && code !== 13) || code === 127) {
      fail();
    }
  }
  return normalized;
}


const PROPERTY_KEY_PATTERN = /^[a-z0-9_]{1,40}$/;

/** Buyer inputs as the API accepts them: at most 10, text keys and values, bounded. */
export function parseRequestProperties(value: unknown): LinePropertyInput[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > LINE_PROPERTY_INPUT_LIMITS.entries) fail();
  const properties = value.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.key !== "string" ||
      !(PROPERTY_KEY_PATTERN.test(entry.key) || isAppScopedKey(entry.key)) ||
      typeof entry.value !== "string" ||
      entry.value.length > LINE_PROPERTY_INPUT_LIMITS.valueLength
    ) {
      fail();
    }
    // An answer's revision rides along (a confirmed choice needs it); a malformed one is dropped.
    return linePropertyInputOf(entry as { key: string; value: string; revision?: unknown });
  });
  return properties.length > 0 ? properties : undefined;
}

/**
 * A line's purchase options as the API accepts them (`<app id>.<key>`, at
 * most one per app), sorted; absent, null or empty: one-time (undefined).
 */
export function parseRequestPurchaseOptions(value: unknown): string[] | undefined {
  const normalized = normalizeLinePurchaseOptions(value);
  if (!normalized.ok) fail();
  return normalized.options.length > 0 ? normalized.options : undefined;
}

function parseRequestItem(value: unknown): TaxQuoteRequestItem {
  if (!isRecord(value)) fail();
  const cartKey = optionalString(value.cartKey, MAX_CART_KEY_LENGTH);
  const productName = value.productName == null ? "" : displayText(value.productName, MAX_NAME_LENGTH);
  const variantLabel = value.variantLabel == null ? "" : displayText(value.variantLabel, MAX_LABEL_LENGTH);
  const variantId = requiredString(value.variantId, MAX_ID_LENGTH);
  if (variantId === "default") fail();
  const properties = parseRequestProperties(value.properties);
  // The single `purchaseOption` of a page from the build before a line carried one per app: refused, never quoted one-time.
  if (value.purchaseOption !== undefined && value.purchaseOption !== null) fail();
  const purchaseOptions = parseRequestPurchaseOptions(value.purchaseOptions);

  return {
    ...(cartKey ? { cartKey } : {}),
    productId: requiredString(value.productId, MAX_ID_LENGTH),
    variantId,
    quantity: positiveQuantity(value.quantity),
    ...(productName ? { productName } : {}),
    ...(variantLabel ? { variantLabel } : {}),
    ...(properties ? { properties } : {}),
    ...(purchaseOptions ? { purchaseOptions } : {}),
  };
}

/** Buyer fields travel only in bodies; form handoffs serialize the same bounded map. */
export function parseCheckoutAttributes(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { fail(); }
  }
  // The schema's own checks without zod (checkout-attributes.test.ts holds them equal): this module runs on the cart page.
  const parsed = parseCheckoutAttributeValues(value);
  if (parsed === null) fail();
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

export function normalizeTaxQuoteRequest(value: unknown): TaxQuoteRequest {
  if (!isRecord(value) || !Array.isArray(value.items)) fail();
  if (value.items.length === 0 || value.items.length > TAX_QUOTE_MAX_ITEMS) fail();

  const inventoryPool = value.inventoryPool;
  if (
    inventoryPool !== undefined &&
    inventoryPool !== "regular" &&
    inventoryPool !== "preorder" &&
    inventoryPool !== "backorder"
  ) {
    fail();
  }

  const city = optionalString(value.city, MAX_LOCATION_LENGTH);
  const zone = optionalString(value.zone, MAX_LOCATION_LENGTH);
  // A Bangladesh delivery quote names both; pickup and service quotes name neither.
  if (Boolean(city) !== Boolean(zone)) fail();
  const area = city ? optionalString(value.area, MAX_LOCATION_LENGTH) : undefined;
  const shippingMethodId = optionalString(value.shippingMethodId, MAX_ID_LENGTH);
  const shippingRateToken = optionalString(value.shippingRateToken, 2048);
  if (value.cod !== undefined && typeof value.cod !== "boolean") fail();
  if (city && !shippingMethodId) fail();
  const paymentMethod = optionalString(value.paymentMethod, MAX_PAYMENT_METHOD_ID_LENGTH);
  // Another country's delivery: its country, admin area and postal code, never Bangladesh's ids.
  const country = optionalString(value.shippingCountryCode, 2)?.toUpperCase();
  if (country !== undefined && !/^[A-Z]{2}$/.test(country)) fail();
  const foreign = country !== undefined && country !== "BD";
  if (foreign && city) fail();
  const shippingAdminArea = foreign ? optionalString(value.shippingAdminArea, 120) : undefined;
  const shippingPostalCode = foreign ? optionalString(value.shippingPostalCode, 20) : undefined;
  // A cart with nothing physical: its billing location (never with a delivery).
  const billingCountry = optionalString(value.billingCountryCode, 2)?.toUpperCase();
  if (billingCountry !== undefined && (!/^[A-Z]{2}$/.test(billingCountry) || city || shippingMethodId)) fail();
  const billingAdminArea = billingCountry ? optionalString(value.billingAdminArea, 120) : undefined;
  const billingPostalCode = billingCountry ? optionalString(value.billingPostalCode, 20) : undefined;
  const codes = value.discountCodes ?? [];
  if (!Array.isArray(codes) || codes.length > MAX_DISCOUNT_CODES) fail();
  const discountCodes = codes.map((code) => requiredString(code, MAX_CODE_LENGTH).toUpperCase());
  const giftCards = parseRequestGiftCards(value.giftCards);
  const attributes = parseCheckoutAttributes(value.attributes);

  return {
    ...(isMarketSubfolder(value.presence) ? { presence: value.presence } : {}),
    items: value.items.map(parseRequestItem),
    ...(inventoryPool ? { inventoryPool } : {}),
    ...(city && zone ? { city, zone } : {}),
    ...(area ? { area } : {}),
    ...(country && !billingCountry ? { shippingCountryCode: country } : {}),
    ...(shippingAdminArea ? { shippingAdminArea } : {}),
    ...(shippingPostalCode ? { shippingPostalCode } : {}),
    ...(billingCountry ? { billingCountryCode: billingCountry } : {}),
    ...(billingAdminArea ? { billingAdminArea } : {}),
    ...(billingPostalCode ? { billingPostalCode } : {}),
    ...(shippingMethodId ? { shippingMethodId } : {}),
    ...(shippingRateToken ? { shippingRateToken } : {}),
    ...(value.cod === undefined ? {} : { cod: value.cod as boolean }),
    ...(paymentMethod ? { paymentMethod } : {}),
    discountCodes: [...new Set(discountCodes)],
    ...(giftCards ? { giftCards } : {}),
    ...(attributes ? { attributes } : {}),
  };
}

/** `giftCards: [{handle}]`, at most five distinct handles; undefined when none. */
function parseRequestGiftCards(value: unknown): Array<{ handle: string }> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > MAX_GIFT_CARDS_PER_ORDER) fail();
  const handles = value.map((entry) => {
    if (!isRecord(entry) || typeof entry.handle !== "string" || !GIFT_CARD_HANDLE_PATTERN.test(entry.handle)) fail();
    return entry.handle;
  });
  if (new Set(handles).size !== handles.length) fail();
  return handles.length > 0 ? handles.map((handle) => ({ handle })) : undefined;
}

/** The apps' add-ons of a quote line (at most `LINE_ADD_ONS_MAX`, the bound the server keeps; display only). */
function parseQuoteAdjustments(value: unknown): TaxQuoteItemProperty[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > LINE_ADD_ONS_MAX) fail();
  return value.map((entry) => {
    if (!isRecord(entry)) fail();
    return {
      key: requiredString(entry.key, 40),
      label: displayText(entry.label, 120),
      value: requiredString(entry.value, 120),
      displayValue: displayText(entry.displayValue, 120),
      priceMinor: nonNegativeSafeInteger(entry.priceMinor),
      ...entryApp(entry),
    };
  });
}

function adjustmentsOf(value: unknown): { adjustments?: TaxQuoteItemProperty[] } {
  const adjustments = parseQuoteAdjustments(value);
  return adjustments.length > 0 ? { adjustments } : {};
}

function purchaseOptionsOf(value: unknown): { purchaseOptions?: CartLinePurchaseOption[] } {
  const options = normalizeCartLinePurchaseOptions(value);
  if (options === null) fail();
  return options.length > 0 ? { purchaseOptions: options } : {};
}

function parseQuoteItem(value: unknown): TaxQuoteItem {
  if (!isRecord(value)) fail();
  const variantId = requiredString(value.variantId, MAX_ID_LENGTH);
  if (variantId === "default") fail();

  const properties = value.properties === undefined ? [] : value.properties;
  if (!Array.isArray(properties) || properties.length > LINE_PROPERTY_INPUT_LIMITS.entries) fail();

  return {
    cartKey: requiredString(value.cartKey, MAX_CART_KEY_LENGTH),
    productId: requiredString(value.productId, MAX_ID_LENGTH),
    variantId,
    quantity: positiveQuantity(value.quantity),
    unitPrice: nonNegativeAmount(value.unitPrice),
    productName: displayText(value.productName, MAX_NAME_LENGTH),
    variantLabel: value.variantLabel === null ? null : displayText(value.variantLabel, MAX_LABEL_LENGTH),
    fulfillmentType: isFulfillmentType(value.fulfillmentType) ? value.fulfillmentType : null,
    properties: properties.map((property) => {
      if (!isRecord(property)) fail();
      return {
        key: requiredString(property.key, APP_SCOPED_KEY_MAX_LENGTH),
        label: displayText(property.label, 120),
        value: nullableDescription(property.value, LINE_PROPERTY_INPUT_LIMITS.valueLength) ?? fail(),
        displayValue: nullableDescription(property.displayValue, LINE_PROPERTY_INPUT_LIMITS.valueLength) ?? fail(),
        priceMinor: nonNegativeSafeInteger(property.priceMinor),
        ...entryApp(property),
      };
    }),
    propertiesPriceMinor: value.propertiesPriceMinor === undefined
      ? 0
      : nonNegativeSafeInteger(value.propertiesPriceMinor),
    ...adjustmentsOf(value.adjustments),
    ...purchaseOptionsOf(value.purchaseOptions),
    propertiesHash: typeof value.propertiesHash === "string" ? value.propertiesHash : null,
    ...(value.discountMinor === undefined ? {} : { discountMinor: nonNegativeSafeInteger(value.discountMinor) }),
  };
}


/** App blocks a quote carries, checked by whatever draws them. */
type UncheckedBuyerUi = readonly Record<string, unknown>[];

const MAX_QUOTE_BUYER_UI_BLOCKS = 40;

/** A list of at most 40 plain objects, or undefined: the shape the renderer and the quick checkout parse further. */
function uncheckedBuyerUi(value: unknown): UncheckedBuyerUi | undefined {
  if (!Array.isArray(value) || value.length > MAX_QUOTE_BUYER_UI_BLOCKS) return undefined;
  return value.every((block) => isRecord(block)) ? value as Record<string, unknown>[] : undefined;
}

export function parseTaxQuoteEnvelope(value: unknown): CheckoutTaxQuote {
  if (!isRecord(value) || value.success !== true || !isRecord(value.data)) fail();
  const data = value.data;
  if (data.valid !== true) fail();

  const quoteFingerprint = requiredString(
    data.quoteFingerprint,
    27,
  );
  if (!FINGERPRINT_PATTERN.test(quoteFingerprint)) fail();

  const displayLabel = displayText(data.displayLabel, MAX_DISPLAY_LABEL_LENGTH);
  const currencyCode = requiredString(data.currencyCode, 3);
  if (!CURRENCY_CODE_PATTERN.test(currencyCode)) fail();
  if (
    typeof data.pricesIncludeTax !== "boolean" ||
    typeof data.shippingTaxed !== "boolean"
  ) {
    fail();
  }

  const decimalPlaces = nonNegativeSafeInteger(data.decimalPlaces);
  if (decimalPlaces > 3) fail();
  const settingsVersion = nonNegativeSafeInteger(data.settingsVersion);

  const subtotalMinor = nonNegativeSafeInteger(data.subtotalMinor);
  const subtotalAmount = nonNegativeAmount(data.subtotalAmount);
  const shippingMinor = nonNegativeSafeInteger(data.shippingMinor);
  const shippingAmount = nonNegativeAmount(data.shippingAmount);
  const discountMinor = nonNegativeSafeInteger(data.discountMinor);
  const discountAmount = nonNegativeAmount(data.discountAmount);
  const taxMinor = nonNegativeSafeInteger(data.taxMinor);
  const taxAmount = nonNegativeAmount(data.taxAmount);
  const totalMinor = nonNegativeSafeInteger(data.totalMinor);
  const totalAmount = nonNegativeAmount(data.totalAmount);

  // Null when nothing in the cart is physical: no method and no fee.
  let shippingMethod: TaxQuoteShippingMethod | null = null;
  if (data.shippingMethod !== null) {
    if (!isRecord(data.shippingMethod)) fail();
    if (typeof data.shippingMethod.feeWaived !== "boolean") fail();
    shippingMethod = {
      id: requiredString(data.shippingMethod.id, MAX_ID_LENGTH),
      name: displayText(
        data.shippingMethod.name,
        MAX_SHIPPING_METHOD_NAME_LENGTH,
      ),
      description: data.shippingMethod.description === null
        ? null
        : displayLines(data.shippingMethod.description, MAX_SHIPPING_METHOD_DESCRIPTION_LENGTH),
      ...(isRecord(data.shippingMethod.expectedDelivery) ? {
        expectedDelivery: readDeliveryPromise([data.shippingMethod.expectedDelivery.from, data.shippingMethod.expectedDelivery.by].filter(Boolean).join("/")),
      } : {}),
      baseAmountMinor: nonNegativeSafeInteger(
        data.shippingMethod.baseAmountMinor,
      ),
      feeWaived: data.shippingMethod.feeWaived,
    };
  }
  const deliveryMethodKind = data.deliveryMethodKind === undefined || data.deliveryMethodKind === null
    ? null
    : isDeliveryMethodKind(data.deliveryMethodKind) ? data.deliveryMethodKind : fail();
  const requiresShipping = data.requiresShipping === undefined
    ? deliveryMethodKind === "delivery"
    : typeof data.requiresShipping === "boolean" ? data.requiresShipping : fail();
  let pickup: TaxQuotePickup | null = null;
  if (data.pickup !== undefined && data.pickup !== null) {
    if (!isRecord(data.pickup)) fail();
    pickup = {
      address: data.pickup.address === null ? null : nullableDescription(data.pickup.address, 500),
      hours: data.pickup.hours === null ? null : nullableDescription(data.pickup.hours, 200),
    };
  }
  // Required: payment eligibility fails closed.
  if (!Array.isArray(data.allowedPaymentMethods) || data.allowedPaymentMethods.length > 32) fail();
  const allowedPaymentMethods = data.allowedPaymentMethods.map((method) => requiredString(method, 64));
  const due = parseDue(data.due, decimalPlaces);

  assertAmountMatchesMinor(subtotalAmount, subtotalMinor, decimalPlaces);
  assertAmountMatchesMinor(shippingAmount, shippingMinor, decimalPlaces);
  assertAmountMatchesMinor(discountAmount, discountMinor, decimalPlaces);
  assertAmountMatchesMinor(taxAmount, taxMinor, decimalPlaces);
  assertAmountMatchesMinor(totalAmount, totalMinor, decimalPlaces);

  const charges = parseQuotedCharges(data.charges);
  const expectedTotalMinor =
    subtotalMinor +
    shippingMinor -
    discountMinor +
    charges.reduce((sum, charge) => sum + charge.amountMinor, 0) +
    (data.pricesIncludeTax ? 0 : taxMinor);
  if (!Number.isSafeInteger(expectedTotalMinor) || expectedTotalMinor !== totalMinor) fail();
  if (!shippingMethod || shippingMethod.feeWaived) {
    if (shippingMinor !== 0) fail();
  } else if (shippingMethod.baseAmountMinor !== shippingMinor) {
    fail();
  }

  const shippingRates = parseQuotedShippingRates(data.shippingRates, decimalPlaces);
  const paymentMethods = parseQuotedPaymentMethods(data.paymentMethods);

  const discountFacts = parseDiscountFacts(data);
  // Quantity-bundle savings are part of `discountMinor` but are not a
  // promotion line; without their own line the summary would not add up.
  const bundleLine = parseBundleDiscountLine(data, decimalPlaces);
  if (bundleLine) discountFacts.discounts = [...discountFacts.discounts, bundleLine];
  const giftCardFacts = parseGiftCardQuoteFacts(data, totalMinor, decimalPlaces);
  if (due.nowMinor + due.onDeliveryMinor + due.laterMinor !== (giftCardFacts.amountDueMinor ?? totalMinor)) fail();

  if (!Array.isArray(data.items) || data.items.length === 0) fail();
  if (data.items.length > TAX_QUOTE_MAX_ITEMS) fail();
  const items = data.items.map(parseQuoteItem);
  const seenCartKeys = new Set<string>();
  const itemSubtotalMinor = items.reduce((sum, item) => {
    if (seenCartKeys.has(item.cartKey)) fail();
    seenCartKeys.add(item.cartKey);
    const unitPriceMinor = Math.round(item.unitPrice * (10 ** decimalPlaces));
    const lineSubtotalMinor = unitPriceMinor * item.quantity;
    if (!Number.isSafeInteger(lineSubtotalMinor)) fail();
    return sum + lineSubtotalMinor;
  }, 0);
  if (itemSubtotalMinor !== subtotalMinor) fail();
  const addOns = parseAddOnTotals(data.addOns, subtotalMinor).rows;
  const buyerUi = uncheckedBuyerUi(data.buyerUi);

  const contextRevision = typeof data.contextRevision === "number" && Number.isSafeInteger(data.contextRevision) && data.contextRevision >= 1
    ? data.contextRevision
    : undefined;
  return {
    valid: true,
    quoteFingerprint,
    ...(contextRevision !== undefined ? { contextRevision } : {}),
    ...(buyerUi ? { buyerUi } : {}),
    displayLabel,
    pricesIncludeTax: data.pricesIncludeTax,
    shippingTaxed: data.shippingTaxed,
    currencyCode,
    decimalPlaces,
    settingsVersion,
    subtotalMinor,
    subtotalAmount,
    ...(addOns.length > 0 ? { addOns } : {}),
    shippingMinor,
    shippingAmount,
    discountMinor,
    discountAmount,
    ...(charges.length > 0 ? { charges } : {}),
    ...(data.paymentMethodPrices === true ? { paymentMethodPrices: true as const } : {}),
    ...(data.keepsPaymentMethod ? { keepsPaymentMethod: data.keepsPaymentMethod as KeepsPaymentMethod } : {}),
    taxMinor,
    taxAmount,
    totalMinor,
    totalAmount,
    shippingMethod,
    ...(data.shippingRateToken == null ? {} : { shippingRateToken: requiredString(data.shippingRateToken, 2048) }),
    deliveryMethodKind,
    requiresShipping,
    pickup,
    allowedPaymentMethods,
    due,
    noPaymentMethod: readNoPaymentMethod(data.noPaymentMethod),
    // Only when an app changed them: a quote without apps is exactly the old one.
    ...(shippingRates ? { shippingRates } : {}),
    ...(paymentMethods ? { paymentMethods } : {}),
    ...discountFacts,
    ...giftCardFacts,
    items,
  };
}


const MAX_QUOTED_CHARGES = 100;
/** The charges store apps add, each a title and an amount in the total: a malformed one refuses the quote, whose total it is part of. */
function parseQuotedCharges(value: unknown): Array<{ title: string; amountMinor: number }> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_QUOTED_CHARGES) fail();
  return value.map((charge) => {
    if (!isRecord(charge)) fail();
    return { title: displayText(charge.title, MAX_NAME_LENGTH), amountMinor: nonNegativeSafeInteger(charge.amountMinor) };
  });
}

function parseDue(value: unknown, decimalPlaces: number): CheckoutTaxQuote["due"] {
  if (!isRecord(value) || (value.type !== "full" && value.type !== "deposit" && value.type !== "balance")) fail();
  const nowMinor = nonNegativeSafeInteger(value.nowMinor);
  const now = nonNegativeAmount(value.now);
  const onDeliveryMinor = nonNegativeSafeInteger(value.onDeliveryMinor);
  const onDelivery = nonNegativeAmount(value.onDelivery);
  assertAmountMatchesMinor(now, nowMinor, decimalPlaces);
  assertAmountMatchesMinor(onDelivery, onDeliveryMinor, decimalPlaces);
  // What stays owed after an app's deposit; an API before it sends none.
  const laterMinor = value.laterMinor === undefined ? 0 : nonNegativeSafeInteger(value.laterMinor);
  const later = value.later === undefined ? 0 : nonNegativeAmount(value.later);
  assertAmountMatchesMinor(later, laterMinor, decimalPlaces);
  if (value.type !== "deposit" && (onDeliveryMinor !== 0 || laterMinor !== 0)) fail();
  return { type: value.type, nowMinor, now, onDeliveryMinor, onDelivery, laterMinor, later };
}

/**
 * The delivery options a store app left on the quote, or null when no app
 * changed them. Any malformed entry refuses the whole quote.
 */
function parseQuotedShippingRates(
  value: unknown,
  decimalPlaces: number,
): QuotedShippingRate[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > MAX_QUOTED_SHIPPING_RATES) fail();
  const rates = withoutLaterShippingRates(value).map((rate) => parseQuotedShippingRate(rate, decimalPlaces));
  if (new Set(rates.map(({ id }) => id)).size !== rates.length) fail();
  return rates;
}

/** The payment methods a store app left on the quote, or null when no app changed them. */
function parseQuotedPaymentMethods(value: unknown): QuotedPaymentMethod[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > MAX_QUOTED_PAYMENT_METHODS) fail();
  const methods = value.map((method): QuotedPaymentMethod => {
    if (!isRecord(method)) fail();
    return {
      id: requiredString(method.id, MAX_PAYMENT_METHOD_ID_LENGTH),
      name: displayText(method.name, MAX_PAYMENT_METHOD_NAME_LENGTH),
    };
  });
  if (new Set(methods.map(({ id }) => id)).size !== methods.length) fail();
  return methods;
}

const MAX_GIFT_CARD_ISSUES = 10;

/**
 * The gift-card tender, when the API reports it (an API without gift cards
 * sends none and the quote is exactly the old one). Applied amounts plus the
 * amount due must add up to the total, or the quote is refused.
 */
function parseGiftCardQuoteFacts(
  data: Record<string, unknown>,
  totalMinor: number,
  decimalPlaces: number,
): CheckoutGiftCardQuoteFacts {
  const { giftCardTenders, giftCardIssues, amountDue, amountDueMinor } = data;
  if (
    giftCardTenders === undefined &&
    giftCardIssues === undefined &&
    amountDue === undefined &&
    amountDueMinor === undefined
  ) {
    return {};
  }
  const tenders = giftCardTenders ?? [];
  const issues = giftCardIssues ?? [];
  if (!Array.isArray(tenders) || tenders.length > MAX_GIFT_CARDS_PER_ORDER) fail();
  if (!Array.isArray(issues) || issues.length > MAX_GIFT_CARD_ISSUES) fail();

  const parsedTenders = tenders.map((tender): TaxQuoteGiftCardTender => {
    if (!isRecord(tender)) fail();
    const handle = requiredString(tender.handle, 200);
    if (!GIFT_CARD_HANDLE_PATTERN.test(handle)) fail();
    const last4 = requiredString(tender.last4, 4);
    if (!/^[0-9A-Z]{4}$/.test(last4)) fail();
    const appliedMinor = nonNegativeSafeInteger(tender.appliedMinor);
    const applied = nonNegativeAmount(tender.applied);
    const balanceMinor = nonNegativeSafeInteger(tender.balanceMinor);
    const balance = nonNegativeAmount(tender.balance);
    assertAmountMatchesMinor(applied, appliedMinor, decimalPlaces);
    assertAmountMatchesMinor(balance, balanceMinor, decimalPlaces);
    if (appliedMinor === 0) fail();
    return { handle, last4, applied, appliedMinor, balance, balanceMinor };
  });
  if (new Set(parsedTenders.map(({ handle }) => handle)).size !== parsedTenders.length) fail();

  const parsedIssues = issues.map((issue): TaxQuoteGiftCardIssue => {
    if (!isRecord(issue)) fail();
    return {
      handle: issue.handle === null || issue.handle === undefined
        ? null
        : requiredString(issue.handle, 200),
      code: requiredString(issue.code, 64),
      message: displayText(issue.message, 300),
    };
  });

  const dueMinor = amountDueMinor === undefined
    ? totalMinor
    : nonNegativeSafeInteger(amountDueMinor);
  const due = amountDue === undefined
    ? dueMinor / 10 ** decimalPlaces
    : nonNegativeAmount(amountDue);
  assertAmountMatchesMinor(due, dueMinor, decimalPlaces);
  const appliedTotalMinor = parsedTenders.reduce((sum, tender) => sum + tender.appliedMinor, 0);
  if (appliedTotalMinor + dueMinor !== totalMinor) fail();

  return {
    giftCardTenders: parsedTenders,
    giftCardIssues: parsedIssues,
    amountDue: due,
    amountDueMinor: dueMinor,
  };
}

/** What is left to pay after gift cards: the total when the quote carries no tender. */
export function quoteAmountDue(
  quote: Pick<CheckoutTaxQuote, "totalAmount" | "totalMinor" | "amountDue" | "amountDueMinor">,
): { amountDue: number; amountDueMinor: number } {
  return typeof quote.amountDueMinor === "number" && typeof quote.amountDue === "number"
    ? { amountDue: quote.amountDue, amountDueMinor: quote.amountDueMinor }
    : { amountDue: quote.totalAmount, amountDueMinor: quote.totalMinor };
}


/**
 * The quote's quantity-bundle saving as one discount line named by its tier
 * labels ("Discount · Pair"), or null when no bundle applies (or the API
 * predates bundles).
 */
function parseBundleDiscountLine(
  data: Record<string, unknown>,
  decimalPlaces: number,
): CheckoutDiscountLine | null {
  if (data.bundleDiscountMinor === undefined || data.bundleDiscountMinor === null) return null;
  const minor = nonNegativeSafeInteger(data.bundleDiscountMinor);
  const amount = nonNegativeAmount(data.bundleDiscountAmount);
  assertAmountMatchesMinor(amount, minor, decimalPlaces);
  if (minor === 0) return null;
  return bundleDiscountLine(data.bundles, amount);
}

/**
 * The apps' add-on rows of a quote: absent (an older API) is none; rows that
 * do not add up to the subtotal with the items' own refuse the quote, so the
 * summary never shows rows that disagree with the total.
 */
function parseAddOnTotals(value: unknown, subtotalMinor: number): AddOnTotals {
  if (value === undefined || value === null) return { itemsSubtotalMinor: subtotalMinor, rows: [] };
  // A parsed quote carries the rows alone. The storefront's own endpoint answers a parsed quote and
  // the browser reads it with this same parser, so the row list is read as well as the API's object:
  // a quote always parses again from its own parse.
  const listed = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.rows) ? value.rows : fail();
  if (listed.length > ADD_ON_ROWS_MAX) fail();
  const rows = listed.map((row) => {
    if (!isRecord(row)) fail();
    const appId = row.appId === null ? null : requiredString(row.appId, MAX_ID_LENGTH);
    // The app's detail lines the row opens to, in order: absent is none.
    const details = readAddOnDetails(row.details) ?? fail();
    return { appId, title: displayText(row.title, ADD_ON_TITLE_MAX), amountMinor: nonNegativeSafeInteger(row.amountMinor), ...(details.length > 0 ? { details } : {}) };
  });
  const rowsMinor = rows.reduce((sum, row) => sum + row.amountMinor, 0);
  if (!Number.isSafeInteger(rowsMinor) || rowsMinor > subtotalMinor) fail();
  const itemsSubtotalMinor = Array.isArray(value) ? subtotalMinor - rowsMinor : nonNegativeSafeInteger((value as Record<string, unknown>).itemsSubtotalMinor);
  if (itemsSubtotalMinor + rowsMinor !== subtotalMinor) fail();
  return { itemsSubtotalMinor, rows };
}
