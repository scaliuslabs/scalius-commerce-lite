// Plugin functions (packages/plugin-sdk/docs/apps.md): synchronous decision points in
// checkout (Shopify Functions). Buyer UI is not a function: an app declares it
// as storefront extensions (manifest `storefront.extensions`, one per UI slot)
// and the host renders it through the same pipeline (PLUGIN_EXTENSION_SCHEMAS). A function is pure: it receives the input
// below plus its plugin's settings, does no I/O, and returns an output the
// platform validates and applies. Inputs carry ids, quantities, money in
// integer minor units and customer segments; contact details only in
// cart.validate's `contact`, each field null unless the app holds its
// protected-data scope (protected-data.ts). A
// function that throws, times out or returns an invalid output is skipped
// (`fail open`) and the incident is logged for the merchant; no plugin can
// take checkout down. At points in PLUGIN_BLOCKING_FUNCTION_POINTS an app may
// declare `onError: "block"` instead (fail closed).
//
// The order a checkout asks them in: cart.transform (the lines), then
// cart.line_prices (their unit prices), then cart.validate,
// checkout.discounts and checkout.shipping_rates together, then
// checkout.charges (once the goods, discounts and delivery are known) and
// checkout.payment_methods. A reaction after the order commits is an event
// handler (`ctx.orders.hold`, `ctx.orders.assessRisk`), not a function.
// Part of the versioned plugin API.

import { z } from "zod";
import { buyerUiOutputSchema, checkoutAttributesSchema } from "./buyer-ui";
import { FUNCTION_READ_AS_PATTERN, functionReadsSchema } from "./function-reads";
import { STOREFRONT_UI_SLOTS } from "./storefront-protocol";
import { MAX_ORDER_LINES } from "../order-limits";
import { APP_SCOPED_KEY_MAX_LENGTH, APP_SCOPED_KEY_PATTERN } from "./ids";
import { LINE_INPUTS_MAX } from "./buyer-ui";
import { CUSTOMIZATION_LIMITS, LINE_PROPERTY_INPUT_LIMITS, LINE_PURCHASE_OPTIONS_MAX } from "../line-properties";
import type { PluginFunctionPoint } from "./manifest";
import { PLUGIN_CUSTOMER_ROLE_PATTERN, PLUGIN_CUSTOMER_ROLE_REF_PATTERN, PLUGIN_CUSTOMER_ROLES_MAX } from "./customer-roles";
import { PROTECTED_FIELD_KEYWORD, protectedPathsOf, type ProtectedCustomerData, type ProtectedPath } from "./protected-data";
import { ORDER_CHANNELS } from "../order-channel";
import { LINE_ADD_ONS_MAX } from "../line-identity";
import { ADD_ON_DETAILS_MAX } from "../add-on-totals";
import { appTextSchema } from "./app-text";
import { lineAddOnSchema } from "./line-add-on";
import { adjustFunctionWords } from "./function-words";
import { ORDER_PAYMENT_KINDS } from "../order-payment-methods";
import { ONLINE_STORE_CHANNEL_ID, SALES_CHANNEL_ID_MAX_LENGTH, SALES_CHANNEL_ID_PATTERN } from "../sales-channels";

const id = z.string().min(1).max(128);
const minor = z.number().int().safe();
const nonNegativeMinor = minor.min(0);
const code = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/);
/** App text the store draws, cleaned at the boundary (app-text.ts): an app's titles, names and messages. */
const message = appTextSchema(200);
const label = appTextSchema(80);
/** The store's own text handed TO an app (its rate and method names): as the store holds it, never cleaned. */
const storeLabel = z.string().trim().min(1).max(80);
/**
 * An add-on's detail lines (`cart.line_prices` `details`): plain text, one
 * fact a line ("#1 · ৳350", "Covers accidental damage"), at most
 * ADD_ON_DETAILS_MAX. They ride the add-on to the order line, and the money
 * summary's row for the add-on opens to them (every line's, in order).
 */
/**
 * An add-on's title or detail line: app text drawn among the store's money
 * rows. One that reads as the store's amount word is drawn as the store's
 * neutral word instead (`adjustFunctionWords`), never refusing the answer.
 */
const addOnLabel = label;
const addOnDetails = z.array(addOnLabel).max(ADD_ON_DETAILS_MAX).optional();

/** Add-ons one line carries: the one bound the cart, the page and checkout share (`LINE_ADD_ONS_MAX`). */
const LINE_ADJUSTMENTS_ON_LINE_MAX = LINE_ADD_ONS_MAX;

export { LINE_ADD_ON_PER, lineAddOnSchema, type LineAddOn } from "./line-add-on";

/** One cart line as functions see it. */
export const functionCartLineSchema = z.object({
  lineId: id,
  productId: id,
  variantId: id,
  sku: z.string().max(128).nullable(),
  title: z.string().max(300),
  quantity: z.number().int().min(1),
  unitPriceMinor: nonNegativeMinor,
  /** After the platform's own discounts, before plugin discounts. */
  lineTotalMinor: nonNegativeMinor,
  categoryIds: z.array(id).max(20),
  collectionIds: z.array(id).max(50),
  brandId: id.nullable(),
  /**
   * Buyer inputs captured on the line, by key: the merchant's own (engraving
   * text, a gift note) and this app's line inputs (`checkout.lineInputs`)
   * under `<app id>.<key>`, each exactly as the order line will freeze it
   * (up to 1,000 characters). Another app's line inputs are never shown.
   */
  properties: z.record(z.string().max(APP_SCOPED_KEY_MAX_LENGTH), z.string().max(LINE_PROPERTY_INPUT_LIMITS.valueLength)),
  /**
   * For this app's answered inputs whose words the merchant writes (a
   * `labelSetting`, `helpSetting` or choice `labelSetting`), by the same key
   * as `properties`: `current`, the revision of the words checkout shows now
   * (in the buyer's language), and `answered`, the revision the buyer
   * answered (null when the answer named none: an older cart, an order form).
   * They differ when the merchant changed the words after the buyer answered:
   * refuse the line in `cart.validate` to ask again (a decline of an
   * agreement that has since changed). The order line freezes both. The
   * host always sends it (empty without such inputs).
   */
  inputRevisions: z.record(z.string().max(APP_SCOPED_KEY_MAX_LENGTH), z.object({
    answered: z.string().max(64).nullable(),
    current: z.string().max(64),
  }).strict()).optional(),
  /**
   * The bundle the line belongs to (`cart.transform`): an expanded bundle's
   * components (`kind: "expand"`), merged lines (`"merge"`) or a store kit
   * (`"kit"`, below), null for a
   * plain line. An expanded bundle's buyer inputs are the bundle's: every
   * component carries them in `properties`, and `anchor` marks the one
   * component the order freezes them (and the bundle's add-on) on, so a rule
   * that counts or requires an answer once per bundle reads only the anchor
   * (a merged bundle's anchor is its first line). Eligibility for an app
   * input on an expanded bundle follows the bundle SKU's own flags, never a
   * component's. The host always sends it; optional so a cart an app's
   * tests build by hand still reads.
   */
  bundle: z.object({
    id,
    title: z.string().max(300),
    kind: z.enum(["expand", "merge", "kit"]),
    anchor: z.boolean(),
    /**
     * What the buyer chose, sold as these lines: the SKU, product and SKU
     * code of an expanded bundle or a store kit; null on a merged bundle,
     * whose lines are what the buyer chose. A per-line read holds the
     * parent's records beside the lines' own, so a price or a flag kept on
     * the bundle SKU is `reads.<as>[bundle.parent.variantId]`. To the
     * functions that read what the buyer chose and pays (`cart.validate`,
     * `checkout.discounts`, `cart.line_prices`, payment methods, the cart's
     * per-line slot and offers) a kit is one line (its `lineId` the buyer's
     * kit line, its SKU the parent's, `anchor: true`); shipping rates see its
     * item lines, each naming it.
     */
    parent: z.object({ variantId: id, productId: id, sku: z.string().max(200).nullable() }).strict().nullable(),
    /**
     * The bundle units bought (an expanded bundle's or a kit's: the buyer's
     * quantity of it; a kit's one line has `quantity` = `units`), and how many
     * units of this line each holds (`quantity = units × perUnit`; a kit's one
     * line 1). Null on a merged bundle, whose lines keep their own
     * quantities. The host always sends them.
     */
    units: z.number().int().min(1).nullable().optional(),
    perUnit: z.number().int().min(1).nullable().optional(),
  }).strict().nullable().optional(),
  /**
   * The step an add-on answered on this line is charged in (minor units of
   * `currency`): the market's increment (`cart.priceIncrementMinor`) on a
   * plain or merged line; on a bundle's line (an expanded bundle's component,
   * a kit's one line) the increment times the units the bundle's anchor holds
   * per bundle unit, since the anchor charges the fee over them. Checkout
   * rounds every add-on once, half-up, to it: answer multiples of it to be
   * charged exactly (a share is rounded to it too). On a kit's one line it is
   * read from the kit's split before your own price for the kit: if that price
   * makes one of its items split into lines differently (its share starts or
   * stops dividing), the anchor's units per kit, and so the final step, can
   * differ, and checkout rounds once to the final step (the app's log says
   * so). The host always sends it;
   * optional only so a cart an app's tests build by hand still reads.
   */
  addOnStepMinor: nonNegativeMinor.min(1).optional(),
  /**
   * The SKU is a physical good (not digital, a service or a gift card),
   * whatever delivery the buyer picks: a pickup line still requires shipping
   * in this sense (Shopify's `requiresShipping`).
   */
  requiresShipping: z.boolean().default(true),
  /** The SKU's weight in grams, or null when the merchant has not set one. */
  weightGrams: z.number().finite().min(0).nullable().default(null),
  /**
   * The product's shipping profile (`shp_default` unless the merchant put it
   * in another): delivery prices each profile's lines with its own rates.
   */
  shippingProfileId: id.default("shp_default"),
  /**
   * The purchase options the buyer chose for the line (`<app id>.<key>`,
   * active apps' manifest `checkout.purchaseOptions`), sorted by id, at most
   * one per app: a subscription and another app's protection plan side by
   * side. Empty for a one-time purchase. Buyer checkout requires each owning
   * app's answer for the line from `cart.line_prices` (a price or an
   * add-on); `checkout.discounts` and `cart.validate` handle discounts and
   * eligibility. Staff orders keep staff-set prices. The same SKU with other
   * options is another line.
   */
  purchaseOptions: z.array(z.string().max(APP_SCOPED_KEY_MAX_LENGTH).regex(APP_SCOPED_KEY_PATTERN)).max(LINE_PURCHASE_OPTIONS_MAX).default([]),
  /**
   * The apps' add-ons on the line (`cart.line_prices` `addOns`, each with
   * the app that added it), in `unitPriceMinor` and `lineTotalMinor`, once
   * checkout has priced them: what a storefront extension draws as
   * "Protection ৳350" (an app reads its own by `appId`). A bundle's add-on is
   * on its anchor (a store kit's one line, an expanded bundle's anchor
   * component) with `per: "bundle"`. Like the price, every app sees them.
   * Empty before pricing (in `cart.line_prices` and `cart.transform`
   * themselves) and on a line without one.
   */
  addOns: z.array(lineAddOnSchema).max(LINE_ADJUSTMENTS_ON_LINE_MAX).default([]),
}).strict();

/** Who places the order (`orders.channel`, `@scalius/shared/order-channel`). */
export const FUNCTION_CART_CHANNELS = ORDER_CHANNELS;

export const functionCartSchema = z.object({
  /** The currency the buyer pays in (the market's): every `*Minor` amount here is in it. */
  currency: z.string().length(3),
  decimalPlaces: z.number().int().min(0).max(4),
  /**
   * The market's price increment, in minor units of `currency` (100 at
   * whole taka with two decimal places, 1 at every cent): what prices and
   * add-ons round to. The host always sends it; optional only so a cart an
   * app's tests build by hand still reads.
   */
  priceIncrementMinor: nonNegativeMinor.min(1).optional(),
  /**
   * The store's own currency, the one your settings' amounts are in. It is
   * `currency` unless the market sells in another; answer a price or an
   * add-on (`cart.line_prices`) with `currency: "store"` and core converts it
   * as it does a product price.
   */
  storeCurrency: z.object({ code: z.string().length(3), decimalPlaces: z.number().int().min(0).max(4) }).strict(),
  channel: z.enum(FUNCTION_CART_CHANNELS),
  /**
   * The sales channel the order sells from (`orders.sales_channel_id`,
   * MARKETS-DESIGN D6): the online store for the storefront, the agents
   * channel for a buyer agent, the channel staff or an app chose for a manual
   * order (else the online store).
   */
  salesChannelId: z.string().max(SALES_CHANNEL_ID_MAX_LENGTH).regex(SALES_CHANNEL_ID_PATTERN).default(ONLINE_STORE_CHANNEL_ID),
  lines: z.array(functionCartLineSchema).max(250),
  subtotalMinor: nonNegativeMinor,
  /** The buyer's segment facts when signed in; null for guests. */
  customer: z.object({
    id,
    /** The customer's tags (Customers → Tags), sorted; at most 50. */
    tags: z.array(z.string().max(64)).max(50),
    /**
     * The customer segments that price this cart for the buyer, sorted, at
     * most 50: the segments of the market's live segment price lists on the
     * cart's SKUs that the buyer is in (`resolvePrice()`'s segment source).
     * Not every segment the buyer is in: membership is evaluated only where
     * a segment prices the cart. Empty when none applies.
     */
    segmentIds: z.array(id).max(50).default([]),
    /** The customer's placed orders (cancelled ones included, never an unfinished checkout), as segments count them. */
    orderCount: z.number().int().min(0),
    /**
     * What the customer paid, net of refunds and of money banks took back in
     * disputes, in the store's currency (`storeCurrency`): the spend segments
     * and the dashboard show.
     */
    totalSpentMinor: nonNegativeMinor,
    /**
     * The roles this app granted the customer (`ctx.customers.roles`), sorted
     * by role: each app sees only its own. Empty when it granted none.
     */
    roles: z.array(z.object({
      role: z.string().regex(PLUGIN_CUSTOMER_ROLE_PATTERN),
      ref: z.string().regex(PLUGIN_CUSTOMER_ROLE_REF_PATTERN).nullable(),
    }).strict()).max(PLUGIN_CUSTOMER_ROLES_MAX).default([]),
  }).strict().nullable(),
  /** Region only, for rules like "Dhaka only". */
  destination: z.object({
    country: z.string().length(2),
    city: z.string().max(120).nullable(),
    zone: z.string().max(120).nullable(),
  }).strict().nullable(),
  discountCodes: z.array(z.string().max(64)).max(10),
  /**
   * Checkout's market, selected before transforms from the initial cart and
   * delivery choice: shipping country for delivery, billing country for
   * non-shipping lines, backup for pickup. Every later hook and the order
   * retain it even if a transform changes fulfilment. `country` is the ISO
   * country that chose it, or null for pickup or an addressless preview;
   * a preview may use its URL market presence before a country is known.
   */
  market: z.object({
    id,
    country: z.string().length(2).nullable(),
  }).strict(),
  /**
   * Validated checkout attributes the buyer entered, by `<app id>.<key>`:
   * only the receiving app's own (the host drops every other app's answers
   * before a function or extension runs).
   */
  attributes: checkoutAttributesSchema,
  /**
   * How the buyer pays, for a `checkout.discounts` or `checkout.charges`
   * function that declares `uses: ["paymentMethod"]`: the method's id, its
   * kind, and whether cash is collected when the order is handed over (cash
   * on delivery, or an advance whose rest is cash: ask this for a cash fee,
   * never the id). Null while the buyer has not chosen; a function
   * without that `uses` is not given it. Checkout prices the order again when the
   * buyer changes it, and the order is placed only at the total last shown.    */
  paymentMethod: z.object({
    id,
    kind: z.enum(ORDER_PAYMENT_KINDS),
    cashOnDelivery: z.boolean(),
  }).strict().nullable().optional(),
  /**
   * Set on `cart.validate` when staff or an app adds items to a placed order:
   * `lines` are only the units that join it, and this is the order they join,
   * with what its items cost before. A rule about a whole order (at least so
   * much, one delivery slot) was kept when it was placed: leave it out here.
   */
  addedTo: z.object({
    orderId: id,
    itemsMinor: nonNegativeMinor,
  }).strict().optional(),
}).strict();
export type FunctionCart = z.infer<typeof functionCartSchema>;
export type FunctionCartLine = z.infer<typeof functionCartLineSchema>;
export type FunctionLineOffer = z.infer<typeof functionLineOfferSchema>;
export type FunctionLinePriceFacts = z.infer<typeof functionLinePriceFactsSchema>;

// ── cart.validate ─────────────────────────────────────────────────────────

/** Records one answer commits at most. */
export const FUNCTION_COMMITS_MAX = 10;
/**
 * New versions of records a function read (`as`: an object read by key),
 * committed with the order in its own batch, each at the revision the
 * function saw, or as a record that must not exist yet; a concurrent change
 * aborts the order (`app_offer_changed`) instead. A read that answers a
 * record for each of several keys (per line, per typed code) needs `key`:
 * which of them. A commit naming anything else invalidates the whole answer.
 */
const functionCommitSchema = z.array(z.object({
  as: z.string().regex(FUNCTION_READ_AS_PATTERN),
  key: z.string().min(1).max(128).optional(),
  record: z.record(z.string(), z.unknown()),
}).strict()).max(FUNCTION_COMMITS_MAX).optional();

export const cartValidateOutputSchema = z.object({
  /** Any error blocks checkout and is shown to the buyer (on its line when `lineId` is set). */
  errors: z.array(z.object({ code, message, lineId: id.optional() }).strict()).max(20),
  /**
   * Holds (a delivery slot's taken count, a seat, a per-buyer limit): the
   * records this answer reserves, committed with the order whenever the
   * order is placed (every app's, `PLUGIN_FUNCTION_COMPOSITION` "all"), never
   * when it is not. The last unit raced by two checkouts goes to one: the
   * other's order is refused and the next quote reads the record as it now
   * is. A quote or a cart check commits nothing.
   */
  commit: functionCommitSchema,
}).strict();

/** Marks a field as protected customer data (protected-data.ts): null unless the app holds the category's scope. */
function pii<T extends z.ZodType>(category: ProtectedCustomerData, schema: T): T {
  return schema.meta({ [PROTECTED_FIELD_KEYWORD]: category }) as T;
}

/**
 * The buyer's contact as the order will keep it (cart.validate only), for a
 * fraud or eligibility check: each field null unless the app holds its
 * protected-data scope (`read_customer_names`, `_emails`, `_phones`,
 * `_addresses`). `address` is the street; the region is `cart.destination`.
 * Null where checkout has no contact yet (the cart page, a quote) and on
 * staff orders.
 */
export const functionContactSchema = z.object({
  name: pii("name", z.string().max(200).nullable()),
  email: pii("email", z.string().max(320).nullable()),
  phone: pii("phone", z.string().max(40).nullable()),
  address: pii("address", z.object({
    line1: z.string().max(500).nullable(),
    line2: z.string().max(500).nullable(),
    dependentLocality: z.string().max(200).nullable(),
  }).strict().nullable()),
}).strict();
export type FunctionContact = z.infer<typeof functionContactSchema>;

// ── Declared reads ────────────────────────────────────────────────────────

/**
 * The function's declared reads (`reads` in the manifest, function-reads.ts),
 * resolved by the host: by `as`, `{ revision, data } | null` for a
 * single-key read, `Record<key, { revision, data }>` for a keyed read (per line, per typed code).
 * Empty when the function declares none.
 */
const reads = functionReadsSchema.default({});
/**
 * The run's clock (`functionClock`): the minute it started, ISO 8601 UTC.
 * The host always sends it; a function reads the time only from here, so
 * the same input gives the same answer.
 */
const now = z.iso.datetime().optional();
/**
 * The buyer's language (a BCP 47 tag, `bn`): the language of the storefront
 * presence the order or quote comes from, else the store's default, as the
 * buyer's emails speak it. Answer an add-on's title or an error's message in
 * it (`t(input, { en, bn })`). The host always sends it.
 */
const language = z.string().min(2).max(35).regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/).optional();

// ── checkout.discounts ────────────────────────────────────────────────────

/**
 * A discount's class, from its target (Shopify's discount classes): `lines`
 * is a product discount, `order` an order discount, `shipping` a shipping
 * discount.
 */
export const FUNCTION_DISCOUNT_CLASSES = ["product", "order", "shipping"] as const;
export type FunctionDiscountClass = (typeof FUNCTION_DISCOUNT_CLASSES)[number];

export function functionDiscountClass(targetKind: "lines" | "order" | "shipping"): FunctionDiscountClass {
  return targetKind === "lines" ? "product" : targetKind;
}

const COMBINES_WITH_MISSING = "Say what the discount stacks with: `combinesWith: { product, order, shipping }`, each true or false. Leaving one out meant true before 2.0.0.";
const stacks = z.boolean({ error: COMBINES_WITH_MISSING });

export const checkoutDiscountsOutputSchema = z.object({
  discounts: z.array(z.object({
    title: label,
    /** A code this discount answers to, when it is code-driven. */
    code: z.string().max(64).optional(),
    target: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("order") }).strict(),
      z.object({ kind: z.literal("lines"), lineIds: z.array(id).min(1).max(250) }).strict(),
      z.object({ kind: z.literal("shipping") }).strict(),
    ]),
    value: z.discriminatedUnion("type", [
      z.object({ type: z.literal("percentage"), percent: z.number().gt(0).max(100) }).strict(),
      z.object({ type: z.literal("fixed_amount"), amountMinor: minor.positive() }).strict(),
    ]),
    /** Caps the discount's total. */
    maxAmountMinor: minor.positive().optional(),
    /**
     * The classes this discount stacks with, each said: leaving one out must
     * never give more away. Two discounts both apply only when each
     * combines with the other's class; the platform's own discounts combine
     * with everything, but an app discount that does not combine with their
     * class is skipped when they discounted that class. A skipped discount
     * claims no code and spends no `commit`. The same shape as a store
     * discount's `combinesWith` (`discounts.create`).
     */
    combinesWith: z.object({ product: stacks, order: stacks, shipping: stacks }, { error: COMBINES_WITH_MISSING }).strict(),
  }).strict()).max(10),
  /**
   * Codes the buyer typed that this app gave out for a discount of the store:
   * the discount applies as if the code were its own, with its rules, dates,
   * limits, use count and what it combines with, and the order keeps the
   * code. The store's own code wins over a claim, and the first app over a
   * later one. An app that must hold a code to one use commits its record.
   */
  claims: z.array(z.object({
    code: z.string().min(1).max(64),
    /** The store discount (`discounts.list`): one that applies with a code. */
    discountId: id,
  }).strict()).max(10).optional(),
  /**
   * New versions of records this function read (`as`: an object read by key,
   * with `key` for a read of several), committed with the order (same batch,
   * each at the revision the function saw) only when one of these discounts
   * or claims applies, and a record of a typed code (`key: "discountCode"`)
   * only when that code's does; a concurrent change aborts the order instead.
   * A read whose key resolved to no id (a guest's `customer` read, an empty
   * attribute or hop) cannot be committed.
   */
  commit: functionCommitSchema,
}).strict();

// ── checkout.charges ──────────────────────────────────────────────────────

/** Charges one app adds to an order at most. */
export const FUNCTION_CHARGES_MAX = 5;
/** The largest charge, in minor units. */
export const FUNCTION_CHARGE_MAX_MINOR = 1_000_000_000_000;
const CHARGE_TAXABLE_MISSING = "Say whether the charge is taxed: `taxable: true` (as delivery is: a cash fee, a gift box) or `taxable: false` (a tip, a donation).";

/**
 * Charges of the order itself, beside its goods and its delivery: a cash on
 * delivery fee, a gift box, a tip. Each is a row of its own under its title
 * at checkout, on the receipt, the invoice, the e-mails and in the reports.
 * Every app's charges apply. No discount reaches a charge, and a charge never
 * takes money off (that is `checkout.discounts`).
 */
export const checkoutChargesOutputSchema = z.object({
  charges: z.array(z.object({
    /** Your name for it, once in an answer: what a refund and the order's `charges` name it by. */
    key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "A charge's key is lower-case letters, digits and _, such as cod_fee."),
    /** What the buyer reads on its row, in their language. */
    title: label,
    /** Rounded half up to the market's price increment. 0 adds no row. */
    amountMinor: nonNegativeMinor.max(FUNCTION_CHARGE_MAX_MINOR),
    /** `store`: the amount is in the store's own currency and is converted once, at the order's rate. */
    currency: z.enum(["cart", "store"]).optional(),
    /** Whether it is taxed, as delivery is (its rate, its place, and only where delivery is taxed). */
    taxable: z.boolean({ error: CHARGE_TAXABLE_MISSING }),
  }).strict()).max(FUNCTION_CHARGES_MAX)
    .refine((charges) => new Set(charges.map((charge) => charge.key)).size === charges.length, "Each charge has its own key."),
}).strict();

// ── checkout.deposit ──────────────────────────────────────────────────────

/**
 * What the buyer pays now, when that is not all of it: a booking's deposit, a
 * rental's first part. `null`, or an answer of the whole total or more: all of
 * it now. The rest is owed on the order and paid later (its pay link, a kept
 * card, or recorded); it is never cash a courier collects.
 */
export const checkoutDepositOutputSchema = z.object({
  deposit: z.union([
    z.object({
      amountMinor: z.number().int().positive().max(FUNCTION_CHARGE_MAX_MINOR),
      /** `store`: the amount is in the store's own currency and is converted once, at the order's rate. */
      currency: z.enum(["cart", "store"]).optional(),
    }).strict(),
    /** A share of `totalMinor`, with at most two decimals. */
    z.object({ percent: z.number().positive().max(100).refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, "At most two decimals.") }).strict(),
  ]).nullable(),
}).strict();

// ── checkout.shipping_rates ───────────────────────────────────────────────

export const functionShippingRateSchema = z.object({
  rateId: id,
  name: storeLabel,
  amountMinor: nonNegativeMinor,
  kind: z.enum(["delivery", "pickup"]),
}).strict();

export const checkoutShippingRatesOutputSchema = z.object({
  operations: z.array(z.discriminatedUnion("op", [
    z.object({ op: z.literal("hide"), rateId: id }).strict(),
    z.object({ op: z.literal("rename"), rateId: id, name: label }).strict(),
    /**
     * Sets a rate's fee before the store's free-over waivers. With
     * `profileId`, only that shipping profile's share of the rate (its
     * lines carry `shippingProfileId`); without, the whole rate. A share the
     * store waived stays free, and a free-delivery profile's lines always
     * ship free.
     */
    z.object({ op: z.literal("price"), rateId: id, amountMinor: nonNegativeMinor, profileId: id.optional() }).strict(),
    z.object({ op: z.literal("reorder"), rateIds: z.array(id).min(1).max(50) }).strict(),
  ])).max(50),
}).strict();

// ── checkout.payment_methods ──────────────────────────────────────────────

export const checkoutPaymentMethodsOutputSchema = z.object({
  operations: z.array(z.discriminatedUnion("op", [
    z.object({ op: z.literal("hide"), methodId: id }).strict(),
    /**
     * Offer a `gated` method to this buyer: the built-in invoice (net terms)
     * when the merchant lets apps decide who pays later, or the app's own
     * deferred (pay later) method, which is never offered without its app's
     * allow. Any other method is skipped; a hide wins over an allow.
     */
    z.object({ op: z.literal("allow"), methodId: id }).strict(),
    z.object({ op: z.literal("rename"), methodId: id, name: label }).strict(),
    z.object({ op: z.literal("reorder"), methodIds: z.array(id).min(1).max(20) }).strict(),
  ])).max(40),
}).strict();

// ── cart.transform ────────────────────────────────────────────────────────

/** The most component SKUs one expanded line becomes. */
export const CART_TRANSFORM_COMPONENTS_MAX = 20;

/**
 * Shopify's cartTransform: what the cart's lines are, never what they cost.
 *
 * - `expand`: the line (a bundle SKU) is sold as these component SKUs, each
 *   `quantity` per unit of the line. The components are the order's lines:
 *   stock, tax and fulfilment follow them. Each is priced like any SKU (an
 *   app sets bundle prices with `cart.line_prices` or a discount).
 * - `merge`: the lines are one bundle on the order (shown under `title`);
 *   prices and stock are unchanged.
 *
 * A line is in at most one operation; a later one naming it is skipped.
 */
export const cartTransformOutputSchema = z.object({
  operations: z.array(z.discriminatedUnion("op", [
    z.object({
      op: z.literal("expand"),
      lineId: id,
      /** The bundle's name on the order (default: the line's title). */
      title: label.optional(),
      components: z.array(z.object({
        variantId: id,
        quantity: z.number().int().min(1).max(100),
      }).strict()).min(1).max(CART_TRANSFORM_COMPONENTS_MAX),
    }).strict(),
    z.object({
      op: z.literal("merge"),
      lineIds: z.array(id).min(2).max(50),
      title: label,
    }).strict(),
  ])).max(50),
}).strict();

// ── cart.line_prices ──────────────────────────────────────────────────────

/** Where a line's unit price came from (`resolvePrice()`). */
export const FUNCTION_PRICE_SOURCES = ["sale", "segment", "market", "fx", "base", "override"] as const;

/**
 * Per line: where its price came from and the bundle it belongs to (an
 * expanded line's components, merged lines); an expanded bundle's `units`
 * is the buyer's quantity of it, so a component holds `quantity / units`
 * per bundle unit. A one-time line takes an app price only when
 * it is priced at `sale`, `fx` or `base`: override, segment and market lists stay
 * authoritative. A line bought with purchase options takes a price only from
 * an app whose option it carries, which outranks every list (`resolvePrice()`).
 */
export const functionLinePriceFactsSchema = z.object({
  lineId: id,
  source: z.enum(FUNCTION_PRICE_SOURCES),
  /**
   * The item's unit price (price and buyer-input surcharges, before add-ons)
   * in the store's own currency (`cart.storeCurrency`), beside the line's
   * `unitPriceMinor` in the cart's: the amount checkout's one conversion
   * turns into the line's price. Price a rule written in the store's currency
   * (a tier table in BDT) from it and answer `currency: "store"`: core
   * converts once, at the checkout's locked rate. For a `fx` or `base` line
   * it is the catalogue price; for a list priced in the store's currency, the
   * list's price; a list in the market's own currency has no store amount,
   * so it is the SKU's catalogue price. Absent where checkout has none.
   */
  storeUnitPrice: z.object({ amountMinor: nonNegativeMinor, currency: z.string().length(3) }).strict().optional(),
  bundle: z.object({ id, title: z.string().max(300), units: z.number().int().positive().optional() }).strict().nullable(),
}).strict();

/** App add-ons one line takes, from every app together; later ones are skipped and logged. */
export const LINE_ADJUSTMENTS_PER_LINE_MAX = LINE_ADJUSTMENTS_ON_LINE_MAX;
/** The largest add-on to one unit, in minor units. */
export const LINE_ADJUSTMENT_MAX_MINOR = 1_000_000_000_000;

/** Which currency an answered amount is in: `cart` (the default, `cart.currency`) or `store` (`cart.storeCurrency`). */
export const FUNCTION_AMOUNT_CURRENCIES = ["cart", "store"] as const;
/** Absent: `cart`. */
const amountCurrency = z.enum(FUNCTION_AMOUNT_CURRENCIES).optional();
/** The largest share of a line an add-on takes, in percent. */
export const LINE_ADJUSTMENT_PERCENT_MAX = 1_000;
/** A share with at most two decimals (`12.5` is 12.5%). */
const percentOfUnit = z.number().finite().positive().max(LINE_ADJUSTMENT_PERCENT_MAX)
  .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, "At most two decimals.");

/**
 * `prices`: unit prices in minor units, before buyer-input surcharges (they
 * are added on top), for one-time lines priced at `sale`, `fx` or `base` and
 * for lines bought with the app's own purchase option (above every list).
 * Several apps: the first in priority order that prices a one-time line wins,
 * and the merchant sees a notice naming the app whose price was not used. A
 * sale only lowers that offer. An unnamed one-time line keeps its price. A
 * purchase-option line takes a price only from an app whose option it
 * carries, and each of those apps must answer it with a price or an add-on,
 * else checkout refuses; two of them pricing one line refuse too
 * (`purchase_options_conflict`): one line has one price.
 *
 * `addOns`: add-ons to each unit of a line (an engraving's letters, a
 * gift wrap, a protection plan), applied after the whole price precedence,
 * so sale, segment, app and price-list lines take them too. An add-on is a
 * fixed `amountMinor` or a `percent` of the line's unit price as checkout
 * prices it (after every price, before add-ons and discounts; currency-free,
 * so one share prices every market). Every app's add-ons apply, in priority
 * order, at most LINE_ADJUSTMENTS_PER_LINE_MAX per line, never on gift cards
 * (skipped and logged): an add-on the line cannot take refuses checkout
 * (`add_on_unavailable`), so a buyer never gets what it pays for unpaid. An
 * add-on on any component of an expanded bundle is the bundle's: one fee
 * per bundle unit (a `percent` of the bundle unit's price, every
 * component's unit price times what it holds per bundle unit), charged on
 * the component that holds the fewest per unit; the same app's add-on of
 * the same title on another component counts once, never per component.
 * Merged lines keep their own add-ons. The
 * buyer sees each as a line component ("Add-on: <title>") in the cart,
 * checkout, receipt and emails; tax, discounts, totals and refunds include it
 * as part of the unit price. An add-on may carry `details`: up to
 * ADD_ON_DETAILS_MAX short text lines (no HTML) frozen with it on the order
 * line; the summary row of its app and title opens to them.
 *
 * Amounts are in the cart's currency unless the answer says
 * `currency: "store"`: then core converts them with the catalogue's own
 * conversion at the checkout's one locked rate, the market's price
 * adjustment included (`storeAmountMinor`). A price then rounds and ends
 * exactly as a product price does (৳1,200 in a USD market at 0.0082, +10%,
 * ending .99 is $10.99, as the product is). An add-on rounds half-up to the
 * market's increment without the market's rounding step or ending, which
 * make the item's price point (a ৳50 wrap there is $0.45, not $0.99).
 *
 * Every add-on is rounded once, half-up, to its line's step
 * (`FunctionCartLine.addOnStepMinor`): the market's increment on a plain or
 * merged line, the increment times the anchor's units per bundle unit on a
 * bundle's line, so every unit of the anchor pays the same exact amount
 * (৳351 over a pair of teas at whole taka is ৳352, ৳176 a tea; ৳50.50 on a
 * plain line is ৳51). It moves at most half a step either way, never refused
 * for not dividing, except that a positive amount never becomes free: one
 * below half a step charges one step. An amount that is a multiple of the
 * step is charged exactly; one that is not is charged as rounded, and the
 * app's log says so. A fixed 0 is a free extra, frozen on the order line
 * like any add-on, so an app decides what to deliver from the order line,
 * never from its current settings.
 */
/** Offers one offer run prices at most (a cart line's choices a per-line slot shows). */
export const LINE_OFFERS_MAX = 250;
/**
 * A choice the buyer could make on a real cart line (an offer a per-line
 * slot shows: "Add Lifetime plan for ৳350"): the line it would change
 * (`lineId`, a line of `cart.lines`; a bundle's, its anchor component) and
 * the app's own input (`key`, `<app id>.<key>`) set to `value`. The cart
 * itself is as it is: answer each offer's add-on in `offers` as you would
 * answer that line once the buyer chose it. Only your own inputs' offers
 * reach you; a quote never carries any.
 */
export const functionLineOfferSchema = z.object({
  offerId: id,
  lineId: id,
  key: z.string().max(APP_SCOPED_KEY_MAX_LENGTH).regex(APP_SCOPED_KEY_PATTERN),
  value: z.string().max(LINE_PROPERTY_INPUT_LIMITS.valueLength),
}).strict();

export const cartLinePricesOutputSchema = z.object({
  prices: z.array(z.object({
    lineId: id,
    unitPriceMinor: minor.positive(),
    currency: amountCurrency,
  }).strict()).max(250).default([]),
  addOns: z.array(z.union([
    z.object({
      lineId: id,
      /**
       * Added to each unit of the line. 0 records a free extra on the line
       * (the buyer sees "Add-on: <title>" with no price), so the order line
       * says what was sold even when it cost nothing.
       */
      amountMinor: minor.nonnegative().max(LINE_ADJUSTMENT_MAX_MINOR),
      currency: amountCurrency,
      /** What the buyer sees on the line ("Engraving, 6 letters"). */
      title: addOnLabel,
      details: addOnDetails,
    }).strict(),
    z.object({
      lineId: id,
      /** Added to each unit: this share of the unit price checkout charges for the item. */
      percent: percentOfUnit,
      title: addOnLabel,
      details: addOnDetails,
    }).strict(),
  ])).max(250).default([]),
  /**
   * The add-on each offer (`input.offers`) would bring, as an adjustment of
   * its line once the buyer chose it: a fixed amount (per unit; a bundle's
   * per bundle unit) or a share of the item. Read only for a per-line slot's
   * offer prices; never charged. An offer left out shows no price.
   */
  offers: z.array(z.union([
    z.object({ offerId: id, amountMinor: minor.nonnegative().max(LINE_ADJUSTMENT_MAX_MINOR), currency: amountCurrency, title: addOnLabel }).strict(),
    z.object({ offerId: id, percent: percentOfUnit, title: addOnLabel }).strict(),
  ])).max(LINE_OFFERS_MAX).optional(),
}).strict();

// ── Composition ───────────────────────────────────────────────────────────

/**
 * How the answers of several apps at one point combine. Apps run and merge
 * in the merchant's order (Apps → Checkout order; with none set, manifest
 * `priority`, then app id), whatever order their answers arrive in:
 *
 * - `first`: the first app that decides an item wins it (a line's bundle at
 *   cart.transform, a line's price at cart.line_prices); a later app's
 *   decision for the same item is skipped and logged. Line add-ons are not
 *   decisions: every app's apply, in order.
 * - `all`: every app's answer applies: any rule error blocks checkout and
 *   every app's `commit` holds what it reserved.
 * - `stack`: in order, each discount from what the ones before it left; a
 *   discount that does not combine with one already applied is skipped.
 * - `sequence`: operations apply in order, a later one over an earlier (a
 *   rename, a price, a reorder); a hide always wins.
 * - `largest`: the largest answer applies, whatever the order: it meets
 *   every app's.
 */
export const PLUGIN_FUNCTION_COMPOSITION = {
  "cart.transform": "first",
  "cart.line_prices": "first",
  "cart.validate": "all",
  "checkout.discounts": "stack",
  "checkout.shipping_rates": "sequence",
  "checkout.payment_methods": "sequence",
  "checkout.charges": "all",
  "checkout.deposit": "largest",
} as const satisfies Record<PluginFunctionPoint, "first" | "all" | "stack" | "sequence" | "largest">;
export type PluginFunctionComposition = (typeof PLUGIN_FUNCTION_COMPOSITION)[PluginFunctionPoint];

// ── Registry ──────────────────────────────────────────────────────────────

/**
 * One cart line as the cart's UI slots read it (`input.lines`): the buyer's
 * line (an expanded bundle is one line), and of the apps' inputs only the
 * extension's own app's. Money is in the cart's currency (`cart.currency`).
 * The host builds it within these bounds; a line the app's own facts cannot
 * fit leaves out that app's blocks alone (logged), never another app's.
 */
export const buyerUiLineSchema = z.object({
  /** The line's key in the buyer's cart: what a `set_line_input` button names in `lineKeys`. */
  lineKey: z.string().min(1).max(256),
  productId: id,
  variantId: id,
  title: z.string().max(300),
  quantity: z.number().int().min(1),
  /** One unit as the buyer pays it, every add-on included. */
  unitPriceMinor: nonNegativeMinor,
  /** A bundle the store sells as one line (`cart.transform` expands it): its add-ons are once per bundle unit. */
  bundle: z.boolean(),
  /**
   * Every app's add-ons on the line, with the app that added it ("Protection
   * ৳350"): a bundle's once per bundle unit (`per: "bundle"`, the line's
   * quantity its bundle units).
   */
  addOns: z.array(lineAddOnSchema).max(LINE_ADJUSTMENTS_ON_LINE_MAX),
  /**
   * The app's own line inputs (`checkout.lineInputs`, keys without the app
   * id), every one it declares: whether the line takes it (`eligible`, the
   * rule checkout applies), the line's answer (null: none), whether checkout
   * needs an answer on this line before a buyer's order (`decision`), and
   * what each choice would add to one unit (`offers`: a select's choices
   * that need no confirmation, a checkbox's `"true"`), priced by the app's
   * own `cart.line_prices` as checkout would charge it, so a row can say
   * "Add for ৳350" before the buyer adds it. A choice the app prices at
   * nothing has `addOnMinor` 0; one it does not answer is left out. The
   * price is the app's answer for this line with the choice set, the rest of
   * the cart as it is: an app whose price depends on other lines sees them.
   * Offers are given only on the per-line slot (`cart.line.after`).
   */
  inputs: z.array(z.object({
    key: z.string().max(APP_SCOPED_KEY_MAX_LENGTH),
    eligible: z.boolean(),
    value: z.string().max(LINE_PROPERTY_INPUT_LIMITS.valueLength).nullable(),
    decision: z.boolean(),
    offers: z.array(z.object({ value: z.string().max(64), addOnMinor: nonNegativeMinor }).strict()).max(CUSTOMIZATION_LIMITS.selectOptions),
  }).strict()).max(LINE_INPUTS_MAX),
}).strict();
/** Every cart line's facts, as one app's run reads them (`input.lines`): at most an order's lines. */
export const buyerUiLinesSchema = z.array(buyerUiLineSchema).max(MAX_ORDER_LINES);
export type BuyerUiLine = z.infer<typeof buyerUiLineSchema>;

/**
 * One row of a placed order as the order's UI slots read it
 * (`input.orderLines`): the buyer's row (a kit's item charged as two lines is
 * one row), from what the order froze, never from live settings. Money is in
 * the order's currency (`currency`). Of the apps' line answers, only the
 * extension's own app's reach it (keys without the app id), as on a cart line.
 */
export const buyerUiOrderLineSchema = z.object({
  /** The row's key (its first order line): what an answer's `lines[].lineKey` names. */
  lineKey: id,
  /** The real order lines the row shows: returns, keys and warranties name these. */
  lineIds: z.array(id).min(1).max(2),
  productId: id,
  variantId: id,
  title: z.string().max(300),
  quantity: z.number().int().min(1),
  /** The row's units at their unit prices, every add-on included, before discounts. */
  unitsTotalMinor: nonNegativeMinor,
  /** The kit or app bundle the row was bought in (a kit's items share its `id`); null for a plain line. */
  bundle: z.object({
    id,
    title: z.string().max(300),
    kind: z.enum(["expand", "merge", "kit"]),
    /** The SKU and product the buyer chose, sold as its rows (a kit, an expanded bundle); null for a merged bundle and one ordered before checkout recorded it. */
    parent: z.object({ variantId: id, productId: id }).strict().nullable(),
    anchor: z.boolean(),
    units: z.number().int().min(1).nullable(),
    perUnit: z.number().int().min(1).nullable(),
  }).strict().nullable(),
  /**
   * Every app's add-ons the row was charged ("Protection ৳350"), from its
   * real lines (a bundle's on its anchor row, `per: "bundle"`). At most a line's.
   */
  addOns: z.array(lineAddOnSchema).max(LINE_ADJUSTMENTS_ON_LINE_MAX),
  /** The app's own line answers frozen on the row (keys without the app id): what the buyer chose for it. */
  inputs: z.array(z.object({
    key: z.string().max(APP_SCOPED_KEY_MAX_LENGTH),
    value: z.string().max(LINE_PROPERTY_INPUT_LIMITS.valueLength),
  }).strict()).max(LINE_INPUTS_MAX),
}).strict();
/** The most bytes one app's rows of an order are, its own answers included. */
export const BUYER_UI_ORDER_LINES_MAX_BYTES = 128 * 1024;
/**
 * The rows of an order that fit one app's bound, in order (`dropped`: how
 * many past it): the host hands an app the rows that fit and logs the rest,
 * so the app still draws under those, never under none.
 */
export function fitBuyerUiOrderLines<T>(rows: readonly T[]): { rows: T[]; dropped: number } {
  const encoder = new TextEncoder();
  let bytes = 2;
  const kept: T[] = [];
  for (const row of rows) {
    bytes += encoder.encode(JSON.stringify(row)).byteLength + (kept.length > 0 ? 1 : 0);
    if (bytes > BUYER_UI_ORDER_LINES_MAX_BYTES) break;
    kept.push(row);
  }
  return { rows: kept, dropped: rows.length - kept.length };
}
/** Every row of an order, as one app's run reads them: at most an order's lines and `BUYER_UI_ORDER_LINES_MAX_BYTES`. */
export const buyerUiOrderLinesSchema = z.array(buyerUiOrderLineSchema).max(MAX_ORDER_LINES)
  .refine((rows) => new TextEncoder().encode(JSON.stringify(rows)).byteLength <= BUYER_UI_ORDER_LINES_MAX_BYTES, `An order's rows are at most ${BUYER_UI_ORDER_LINES_MAX_BYTES / 1024} KiB for one app.`);
export type BuyerUiOrderLine = z.infer<typeof buyerUiOrderLineSchema>;

export const buyerUiInputSchema = z.object({
  target: z.enum(STOREFRONT_UI_SLOTS), language: z.string().min(1).max(35), locale: z.string().min(1).max(35), currency: z.string().length(3),
  cart: functionCartSchema.nullable(), attributes: checkoutAttributesSchema,
  /**
   * Every cart line's facts (`BuyerUiLine`) on the cart's own slots (the
   * cart page's, the payment step's and the drawer's): a summary says which
   * lines take the app's input and offers "Add to all" or "Remove", and a
   * per-line slot (`cart.line.after`, with offer prices) answers a block for
   * each line in one run (`output.lines`; the SDK's `perLine`). Absent elsewhere.
   */
  lines: buyerUiLinesSchema.optional(),
  /**
   * Every row's facts (`BuyerUiOrderLine`) on the order's slots (the
   * thank-you page, the receipt and the account order): a per-line slot
   * (`order.line.after`) answers a block for each row in one run
   * (`output.lines`, by `lineKey`; the SDK's `perOrderLine`). Absent elsewhere.
   */
  orderLines: buyerUiOrderLinesSchema.optional(),
  order: z.object({ orderId: id, status: z.string().max(64), paymentStatus: z.string().max(64), lines: z.array(z.object({ productId: id, variantId: id, quantity: z.number().int().min(1) }).strict()).max(250) }).strict().nullable(),
  customer: z.object({ id }).strict().nullable(), reads, now,
}).strict();
export type BuyerUiInput = z.infer<typeof buyerUiInputSchema>;

export const PLUGIN_FUNCTION_SCHEMAS = {
  "cart.transform": {
    input: z.object({ cart: functionCartSchema, reads, now, language }).strict(),
    output: cartTransformOutputSchema,
  },
  "cart.line_prices": {
    input: z.object({
      cart: functionCartSchema,
      lines: z.array(functionLinePriceFactsSchema).max(250),
      /** Choices to price on the cart as it is (a per-line slot's offers); absent in a quote. */
      offers: z.array(functionLineOfferSchema).max(LINE_OFFERS_MAX).optional(),
      reads, now, language,
    }).strict(),
    output: cartLinePricesOutputSchema,
  },
  "cart.validate": {
    input: z.object({ cart: functionCartSchema, contact: functionContactSchema.nullable().default(null), reads, now, language }).strict(),
    output: cartValidateOutputSchema,
  },
  "checkout.discounts": {
    input: z.object({ cart: functionCartSchema, reads, now, language }).strict(),
    output: checkoutDiscountsOutputSchema,
  },
  "checkout.shipping_rates": {
    input: z.object({ cart: functionCartSchema, rates: z.array(functionShippingRateSchema).max(50), reads, now, language }).strict(),
    output: checkoutShippingRatesOutputSchema,
  },
  "checkout.payment_methods": {
    input: z.object({
      cart: functionCartSchema,
      methods: z.array(z.object({
        methodId: id,
        name: storeLabel,
        /** Offered only if an app answers `{ op: "allow" }` (the invoice, when the merchant lets apps decide). */
        gated: z.literal(true).optional(),
      }).strict()).max(20),
      reads, now, language,
    }).strict(),
    output: checkoutPaymentMethodsOutputSchema,
  },
  "checkout.charges": {
    input: z.object({
      cart: functionCartSchema,
      /** What every discount takes off the goods and the delivery together. */
      discountMinor: nonNegativeMinor,
      /** The delivery charge, before discounts. */
      shippingMinor: nonNegativeMinor,
      /** The goods and the delivery after every discount: a share ("2% for a card") is of this. */
      dueMinor: nonNegativeMinor,
      reads, now, language,
    }).strict(),
    output: checkoutChargesOutputSchema,
  },
  "checkout.deposit": {
    input: z.object({
      cart: functionCartSchema,
      /** What the order comes to: goods, delivery, charges and tax, after every discount. A share is of this. */
      totalMinor: nonNegativeMinor,
      reads, now, language,
    }).strict(),
    output: checkoutDepositOutputSchema,
  },
} as const satisfies Record<PluginFunctionPoint, { input: z.ZodType; output: z.ZodType }>;

/**
 * A storefront extension's render (manifest `storefront.extensions`): the
 * input for one UI slot of the buyer's own pages (cart, checkout, the
 * receipt, account) and the `ui` tree it answers, or null to show nothing.
 */
export const PLUGIN_EXTENSION_SCHEMAS = { input: buyerUiInputSchema, output: buyerUiOutputSchema } as const;

/**
 * The host's run name for extension renders. The host runs them through the
 * function pipeline (declared reads, limits, incident logs) under this
 * name; it is not a function point and no manifest names it.
 */
export const PLUGIN_EXTENSION_RUN = "buyer.ui";
/** What the host runs through the function pipeline: every function point and the extension render. */
export type PluginRunPoint = PluginFunctionPoint | typeof PLUGIN_EXTENSION_RUN;
const PLUGIN_RUN_SCHEMAS = { ...PLUGIN_FUNCTION_SCHEMAS, [PLUGIN_EXTENSION_RUN]: PLUGIN_EXTENSION_SCHEMAS } as const satisfies Record<PluginRunPoint, { input: z.ZodType; output: z.ZodType }>;

/** A run's log source as the merchant reads it: `function:<point>`, or `extension:<target>` for a render. */
export function pluginRunSource(point: PluginRunPoint, input: unknown): string {
  if (point !== PLUGIN_EXTENSION_RUN) return `function:${point}`;
  const target = typeof input === "object" && input !== null ? (input as { target?: unknown }).target : undefined;
  return `extension:${typeof target === "string" ? target : "unknown"}`;
}

/** The input and output schemas of a run: a function point's, or the extension render's. */
export function pluginRunSchemas<P extends PluginRunPoint>(point: P): (typeof PLUGIN_RUN_SCHEMAS)[P] {
  return PLUGIN_RUN_SCHEMAS[point];
}

/** What a function (or the extension render) receives (defaults applied). */
export type PluginFunctionInput<P extends PluginRunPoint> = z.infer<(typeof PLUGIN_RUN_SCHEMAS)[P]["input"]>;
/** An input as a caller may write it (defaults left out): what the test harness takes. */
export type PluginFunctionInputDraft<P extends PluginRunPoint> = z.input<(typeof PLUGIN_RUN_SCHEMAS)[P]["input"]>;
/**
 * What a function or a storefront extension receives when it runs: its
 * point's input with `now` (the run's clock) and `language` (the buyer's)
 * always set, since the host fills both before every run. The schemas keep
 * them optional only for the host's own draft, before it fills them.
 */
export type PluginFunctionRunInput<P extends PluginRunPoint> = Omit<PluginFunctionInput<P>, "now" | "language"> & { now: string; language: string };
/** An answer as the platform reads it (defaults applied). */
export type PluginFunctionOutput<P extends PluginRunPoint> = z.infer<(typeof PLUGIN_RUN_SCHEMAS)[P]["output"]>;
/** An answer as a function writes it (defaults may be left out). */
export type PluginFunctionAnswer<P extends PluginRunPoint> = z.input<(typeof PLUGIN_RUN_SCHEMAS)[P]["output"]>;

let protectedInputPaths: ReadonlyMap<PluginRunPoint, readonly ProtectedPath[]> | null = null;

/**
 * The protected fields of a run's input (only cart.validate's `contact`
 * has any), derived once from the schemas' `x-scalius-protected` marks.
 */
export function functionInputProtectedPaths(point: PluginRunPoint): readonly ProtectedPath[] {
  protectedInputPaths ??= new Map((Object.keys(PLUGIN_RUN_SCHEMAS) as PluginRunPoint[])
    .map((name) => [name, protectedPathsOf(z.toJSONSchema(PLUGIN_RUN_SCHEMAS[name].input as z.ZodType, { io: "input" }))]));
  return protectedInputPaths.get(point) ?? [];
}

/** The refusal code of an answer that fails its point's schema; the host skips the app (or blocks, `onError`). */
export const PLUGIN_FUNCTION_INVALID_OUTPUT = "function_invalid_output";

/**
 * A function's answer checked the way the host checks it: the parsed output,
 * or `function_invalid_output` with the first issue's path. A label that passes
 * for the store's word gives way alone (a row's title to the store's neutral
 * word, a rename skipped) and is named in `notices` (the app's log), the rest
 * of the answer standing (`adjustFunctionWords`). The host and the SDK test
 * harness both use this, so a test sees what production does.
 */
export function checkPluginFunctionOutput<P extends PluginRunPoint>(
  point: P,
  value: unknown,
  options: { language?: string | null } = {},
): { ok: true; value: PluginFunctionOutput<P>; notices?: string[] } | { ok: false; code: typeof PLUGIN_FUNCTION_INVALID_OUTPUT; reason: string | null; message: string } {
  const parsed = PLUGIN_RUN_SCHEMAS[point].output.safeParse(value);
  if (parsed.success) {
    const adjusted = adjustFunctionWords(point, parsed.data, options.language ?? null);
    return { ok: true, value: adjusted.value as PluginFunctionOutput<P>, ...(adjusted.notices.length > 0 ? { notices: adjusted.notices } : {}) };
  }
  const issue = parsed.error.issues[0];
  // A refusal that names its reason (`params.reason`) carries it, machine-readable, beside the message.
  const reason = (issue as { params?: { reason?: unknown } } | undefined)?.params?.reason;
  return {
    ok: false,
    code: PLUGIN_FUNCTION_INVALID_OUTPUT,
    reason: typeof reason === "string" ? reason : null,
    message: `Invalid ${point === PLUGIN_EXTENSION_RUN ? "extension" : point} output${issue ? ` at ${issue.path.join(".") || "(root)"}: ${issue.message}` : ""}${typeof reason === "string" ? ` (${reason})` : ""}.`,
  };
}
