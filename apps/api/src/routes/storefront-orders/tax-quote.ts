import { checkoutAttributesSchema, PLUGIN_EXTENSION_RUN } from "@scalius/shared/plugins";
import { MAX_ORDER_LINES } from "@scalius/shared/order-limits";
import { storefrontUiSlotsOn } from "@scalius/shared/plugins/storefront-protocol";
// Authoritative checkout tax quote.
import { z } from "@hono/zod-openapi";
import { agentContextBillingLocation, AgentStorefrontContextRevisionConflictError, assertContextCartNotOrdered } from "@scalius/core/modules/agent-storefront";
import { contextCartFields, sessionCustomerOf, presentStorefrontBuyerUi, storefrontBuyerUiSchema, type CheckoutHandlerContext, type ContextCheckoutCall } from "./context-checkout";
import { buyerCartLineSchema, validateBuyerCart } from "./buyer-cart";
import { requestAppProviders } from "../../plugins/providers/app-providers";
import { InventoryPool } from "@scalius/database/schema";
import {
    quotedDiscountLineSchema,
    discountCodesSchema,
    discountOfferSchema,
    presentStorefrontDiscountQuote,
    rejectedDiscountCodeSchema,
} from "../../schemas/storefront-discounts";
import { phoneNumberSchema } from "@scalius/shared/customer-utils";
import { getCustomerBySession } from "@scalius/core/modules/customers";
import { billingTaxLocation } from "@scalius/core/modules/orders";
import { billingAddressBodyShape } from "../../schemas/billing-address";
import { checkoutFxSchema } from "../../schemas/markets";
import { fromMinor } from "@scalius/shared/money";
import { withExpectedDelivery } from "@scalius/core/modules/delivery";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { buildStorefrontCheckoutQuoteFingerprint } from "@scalius/core/modules/checkout/browser";
import {
    assertNoCheckoutRuleErrors,
    checkoutLineInputs,
    checkoutKeepsMethod,
    validateCheckoutAttributes,
    presentTransformedCartLines,
    presentedLineTypes,
    ruleErrorsOnBuyerLines,
    assertStorefrontLineFulfilment,
    presentCheckoutRateOptions,
    priceStorefrontCheckoutForMethod,
    pricedPaymentMethod,
    quoteStorefrontGiftCardTender,
    NO_DEFERRED_ELIGIBILITY,
    offeredDeferredMethods,
    resolveAppPaymentMethods,
    orderPaymentFlow,
    orderDue,
    payableDue,
    payableMethods,
    paymentCountryIsStore,
    paymentCountryOf,
    resolveDeferredPaymentEligibility,
    storefrontLinePropertiesHashes,
    validateStorefrontDeliveryPreflight,
    presentQuoteFx,
    presentAddOnTotals,
    buyerUiCartLines,
} from "@scalius/core/modules/checkout";
import { addOnFoldLabel, addOnTotals, lineAddOnsOf } from "@scalius/shared/add-on-folding";
import { listActiveCheckoutRegistrations } from "@scalius/core/modules/plugins";
import { NO_PAYMENT_METHOD } from "@scalius/shared/order-payment-methods";
import { GIFT_CARD_PAYMENT_METHOD } from "@scalius/core/modules/gift-cards";
import { readMasterSecret } from "@scalius/shared/runtime-secrets";
import { workerCacheHint } from "@scalius/shared/worker-cache-hint";
import { requestCourierProviders } from "../../plugins/providers/courier";
import { getCheckoutPaymentRules } from "@scalius/core/modules/payments";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import {
    addOnTotalsSchema,
    allowedPaymentMethodsSchema,
    noPaymentMethodSchema,
    presentNoPaymentMethod,
    deliveryMethodKindSchema,
    fulfillmentTypeSchema,
    cartInputBudget,
    keepsPaymentMethodSchema,
    linePurchaseOptionsSchema,
    orderLinePropertySchema,
} from "../../schemas/order-lines";
import { buildStorefrontTaxAllocationLineId, readStorefrontTaxAuthority } from "@scalius/core/modules/tax";
import { ValidationError } from "../../utils/api-error";
import { getOptionalExecutionContext } from "../../utils/execution-context";
import { enforceCheckoutStepLimit } from "../../utils/checkout-rate-limit";
import { createCheckoutAppFunctions, requestBuyerLanguage } from "../../plugins/checkout-functions";
import { checkoutPaymentMethods } from "../../plugins/providers/payment";
import { getCustomerSessionHashKey } from "../../utils/encryption-key";
import { ok } from "../../utils/api-response";
import { successEnvelope, errorResponses, serviceUnavailableResponse } from "../../schemas/responses";
import {
    giftCardHandlesSchema,
    giftCardIssueSchema,
    giftCardQuoteTenderSchema,
    presentGiftCardTenderQuote,
    storefrontShippingMethodSnapshotSchema,
    getCustomerSessionTokenFromRequest,
} from "./shared";


/** The UI slots the quote answers: checkout's (the cart page and the payment step, which both draw from it). */
const TAX_QUOTE_UI_SLOTS = storefrontUiSlotsOn("checkout");

const taxQuoteItemSchema = buyerCartLineSchema;

const quotedChargeSchema = z.object({
  appId: z.string(),
  key: z.string(),
  title: z.string(),
  amountMinor: z.number().int().positive(),
  amount: z.number(),
  taxMinor: z.number().int().nonnegative(),
});

const taxQuoteResponseSchema = z.object({
  buyerUi: storefrontBuyerUiSchema,
  valid: z.literal(true),
  quoteFingerprint: z.string(),
  displayLabel: z.string(),
  pricesIncludeTax: z.boolean(),
  shippingTaxed: z.boolean(),
  currencyCode: z.string(),
  decimalPlaces: z.number().int(),
  fx: checkoutFxSchema,
  settingsVersion: z.number().int(),
  subtotalMinor: z.number().int(),
  subtotalAmount: z.number(),
  addOns: addOnTotalsSchema,
  shippingMinor: z.number().int(),
  shippingAmount: z.number(),
  discountMinor: z.number().int(),
  discountAmount: z.number(),
  charges: z.array(quotedChargeSchema).openapi({
    description: "Charges installed apps add to the order (a cash on delivery fee, a gift box, a tip), each a row of its own under its title. They are in `totalMinor`; no discount reaches them.",
  }),
  paymentMethodPrices: z.boolean().openapi({
    description: "An installed app prices the order by how the buyer pays: ask for the quote again, with `paymentMethod`, whenever the buyer picks another method, and place the order only at the total last shown. False: the method moves no price.",
  }),
  taxMinor: z.number().int(),
  taxAmount: z.number(),
  totalMinor: z.number().int(),
  totalAmount: z.number(),
  /** The total less the applied gift cards: what cash on delivery or a gateway collects (the total without cards). */
  amountDueMinor: z.number().int(),
  amountDue: z.number(),
  giftCardTenders: z.array(giftCardQuoteTenderSchema).openapi({
    description: "The gift cards that pay part of this order, in the order they were added. A gift card never pays for gift-card lines; tender never changes taxes or discounts.",
  }),
  giftCardIssues: z.array(giftCardIssueSchema).openapi({
    description: "Gift cards that apply nothing, with the reason. An unusable card always reads \"This gift card can't be used.\"",
  }),
  /** Null when the cart has nothing physical (no delivery method, no fee). */
  shippingMethod: storefrontShippingMethodSnapshotSchema.nullable(),
  shippingRateToken: z.string().max(2048).nullable(),
  deliveryMethodKind: deliveryMethodKindSchema.nullable(),
  /** Some line ships: the order needs the delivery address. */
  requiresShipping: z.boolean(),
  /** Pickup location and hours, for a pickup method. */
  pickup: z.object({ address: z.string().nullable(), hours: z.string().nullable() }).nullable(),
  allowedPaymentMethods: allowedPaymentMethodsSchema.openapi({
    description: "Payment methods for the amount due. Exactly [\"gift_card\"] when gift cards cover the whole order, and [\"none\"] when it costs nothing: place it with that method and there is no payment to start; cash on delivery only when something is shipped, collected or performed, and only for a delivery to a country it serves (Bangladesh).",
  }),
  due: z.object({
    type: z.enum(["full", "deposit", "balance"]),
    nowMinor: z.number().int().nonnegative(),
    now: z.number().nonnegative(),
    onDeliveryMinor: z.number().int().nonnegative(),
    onDelivery: z.number().nonnegative(),
    laterMinor: z.number().int().nonnegative(),
    later: z.number().nonnegative(),
  }).openapi({
    description: "What an online payment started now charges, in the quote's currency: the whole order (`full`), a `deposit`, or what gift cards left (`balance`). After the store's advance the rest is `onDelivery`, in cash; after a deposit an app asked for it is `later`: owed on the order and paid online afterwards. The order and its payment ask exactly this.",
  }),
  noPaymentMethod: noPaymentMethodSchema,
  keepsPaymentMethod: keepsPaymentMethodSchema,
  discounts: z.array(quotedDiscountLineSchema).openapi({
    description: "One line per applied discount (automatic and code), with its own amount.",
  }),
  offers: z.array(discountOfferSchema).max(3).openapi({
    description: "Automatic Buy X get Y discounts the buyer has earned but not claimed: the items to get are not in the cart yet.",
  }),
  rejectedCodes: z.array(rejectedDiscountCodeSchema).openapi({
    description: "Submitted codes that do not apply right now, with the reason. They add nothing to the totals.",
  }),
  bundleDiscountMinor: z.number().int().nonnegative().openapi({
    description: "Quantity-bundle savings in `discountMinor`. An order is priced by its promotions or by its bundles, never both: a typed code wins, otherwise whichever saves more (promotions on a tie).",
  }),
  bundleDiscountAmount: z.number().nonnegative(),
  bundles: z.array(z.object({
    productId: z.string(),
    quantity: z.number().int().openapi({ description: "The tier the product's cart quantity reached (\"3 for ...\")." }),
    discountType: z.enum(["percentage", "fixed_price"]),
    label: z.string().nullable(),
  })).openapi({
    description: "The bundle tiers that priced this quote (empty when promotions did).",
  }),
  shippingRates: z.array(z.object({
    id: z.string(),
    name: z.string(),
    kind: deliveryMethodKindSchema,
    amount: z.number(),
    amountMinor: z.number().int().nonnegative(),
  })).nullable().openapi({
    description: "Null when no installed app changed the delivery options (show them as listed). Otherwise exactly the options to show, in this order, with these names and what the buyer pays for each (free-delivery rules applied); options not listed are hidden.",
  }),
  paymentMethods: z.array(z.object({
    id: z.string(),
    name: z.string(),
  })).nullable().openapi({
    description: "Null when no installed app changed the payment methods. Otherwise the methods to show, in this order, with these names; `allowedPaymentMethods` is narrowed the same way. Apps never add or enable a method.",
  }),
  items: z.array(z.object({
    cartKey: z.string().nullable().optional(),
    productId: z.string(),
    variantId: z.string(),
    quantity: z.number().int(),
    unitPrice: z.number(),
    productName: z.string(),
    variantLabel: z.string().nullable(),
    fulfillmentType: fulfillmentTypeSchema,
    properties: z.array(orderLinePropertySchema),
    propertiesPriceMinor: z.number().int(),
    /** Apps' add-ons to each unit (in `unitPrice`), shown as line components; never buyer inputs. */
    adjustments: z.array(orderLinePropertySchema),
    purchaseOptions: linePurchaseOptionsSchema.optional(),
    propertiesHash: z.string(),
    discountMinor: z.number().int().min(0).optional().openapi({
      description: "The line's own share of the order's discounts, as the order will keep it; present only where the quoted line is the buyer's own (not one a store app rewrote). A line it pays in full (a free gift) reads zero with its price struck.",
    }),
  }).openapi("StorefrontQuoteLine")),
});

/**
 * What the context's quote takes besides its state: the buyer's facts so far.
 * The cart, delivery selection, discount codes and presence are the context's.
 */
export const taxQuoteBodySchema = z.object({
  attributes: checkoutAttributesSchema.optional(),
  shippingRateToken: z.string().min(1).max(2048).optional().nullable(),
  cod: z.boolean().optional().openapi({ description: "True when delivery requires cash collection, including the balance after an online deposit." }),
  paymentMethod: z.string().min(1).max(128).optional().nullable().openapi({
    description: "How the buyer means to pay (an id of `allowedPaymentMethods`), once chosen. It moves a price only where the quote answers `paymentMethodPrices: true`.",
  }),
  /**
   * Where a cart with nothing physical is taxed: its billing country,
   * admin area and postal code (a cart that ships is taxed at its
   * shipping address, a pickup cart where it is collected). A buyer agent's
   * context bills such a cart at its delivery country when none is sent.
   */
  billingCountryCode: billingAddressBodyShape.billingCountryCode,
  billingAdminArea: billingAddressBodyShape.billingAdminArea,
  billingPostalCode: billingAddressBodyShape.billingPostalCode,
  customerPhone: phoneNumberSchema.optional().nullable().describe("Accepted, not used: a code limited per customer is judged when the order is placed (`discounts[].perCustomerLimit` says so to a guest). A page opened before an upgrade still sends it."),
  giftCards: giftCardHandlesSchema,
  expectedRevision: z.number().int().min(1).optional().openapi({
    description: "Quote only at this context revision (a 409 `agent_storefront_context_revision_conflict` when the context moved since): the revision the caller just set.",
  }),
}).strict();

export type TaxQuoteBody = z.infer<typeof taxQuoteBodySchema>;

export const storefrontCheckoutQuoteSchema = taxQuoteResponseSchema.extend({
  contextRevision: z.number().int().min(1).openapi({ description: "The context revision this quote priced: submit it as `expectedRevision` with `quoteFingerprint`." }),
}).openapi("StorefrontCheckoutQuote");

/**
 * Where a buyer agent's cart with nothing physical is billed when the agent
 * sends no billing country: its context's delivery country, region and
 * postal code, as the agent set them (null for a browser, which sends its
 * own, or when the agent sent one).
 */
export function contextBillingFallback(call: ContextCheckoutCall, body: { billingCountryCode?: string | null }) {
  if (call.state.owner !== "agent" || body.billingCountryCode) return null;
  return agentContextBillingLocation(call.state.row);
}

export async function quoteContextCheckout(
  c: CheckoutHandlerContext,
  call: ContextCheckoutCall,
  body: TaxQuoteBody,
): Promise<z.infer<typeof storefrontCheckoutQuoteSchema>> {
  const db = c.get("db");
  const { expectedRevision, ...quoted } = body;
  await assertContextCartNotOrdered(db, call.state, expectedRevision);
  if (expectedRevision !== undefined && expectedRevision !== call.state.row.revision) {
    throw new AgentStorefrontContextRevisionConflictError(call.state.row.id, expectedRevision, call.state.row.revision);
  }
  // A quote taxes at the billing location only when nothing ships, so an agent's fallback is safe to quote with always.
  const data = { ...quoted, ...contextBillingFallback(call, quoted), ...contextCartFields(call) };
  if (data.items.length === 0) throw new ValidationError("Add at least one item before checkout.");
  if (call.buyerRequest) await enforceCheckoutStepLimit(c.env, call.buyerRequest, call.state.row.id, "prepare");
  // A signed-in buyer is quoted as the order will be: their per-customer
  // limits and the promotions limited to their customer segments. A missing
  // or stale session quotes as a guest (checkout itself reports it).
  // The apps' checkout functions ride the first read wave (none, no app work),
  // beside the signed-in buyer: their per-customer limits, their segments for
  // segment-limited promotions (automatic ones need no code) and apps' facts.
  const encryptionKey = getCredentialEncryptionKey(c.env as Record<string, unknown>);
  const [currency, paymentRules, registrations, sessionCustomer] = await Promise.all([
    readStoreCurrency(db),
    getCheckoutPaymentRules(db, encryptionKey),
    listActiveCheckoutRegistrations(db),
    sessionCustomerOf(c, call),
  ]);
  const apps = createCheckoutAppFunctions({
    env: c.env,
    // The buyer's language: every app word and function run speaks it.
    language: requestBuyerLanguage(data.presence, c.req.header("x-storefront-language")),
    ctx: getOptionalExecutionContext(c) as ExecutionContext | undefined,
    db,
    registrations,
    buyerRequest: call.buyerRequest,
    // An app refusing every buyer's checkout is counted for the merchant (Home, the app's page).
    countRefusals: true,
  });
  const attributes = validateCheckoutAttributes(apps, data.attributes);
  // App payment methods join only when an app provides payment (then one more read).
  const { providers: paymentProviders, paymentMethods } = await checkoutPaymentMethods(c, registrations, paymentRules.methods, encryptionKey);
  const appContext = {
    attributes,
    channel: call.channel,
    customerId: sessionCustomer?.customerId ?? null,
    destination: data.shippingCountryCode ? { country: data.shippingCountryCode, city: null, zone: null } : null,
    discountCodes: data.discountCodes,
  };
  // The apps' lines and line prices (bundles, B2B contracts), as the order sees them.
  const cartValidation = await validateBuyerCart(db, apps, {
    items: data.items,
    inventoryPool: data.inventoryPool,
    currency,
    // The order's market prices the lines, as the order will (MARKETS-DESIGN D5).
    market: {
      shippingMethodId: data.shippingMethodId,
      placing: true,
      shippingCountryCode: data.shippingCountryCode,
      billingCountryCode: data.billingCountryCode,
      customerId: sessionCustomer?.customerId ?? null,
    },
    appContext,
    salesChannelId: call.salesChannelId,
  });
  // Apps that rewrote the lines (`cart.transform`): issues and the listed
  // lines are the buyer's; tax and discounts are the rewritten lines'.
  const buyerView = cartValidation.transform ? presentTransformedCartLines(cartValidation, cartValidation.transform, data.items) : null;
  if (!cartValidation.valid || (buyerView && !buyerView.cart.valid)) {
    throw new ValidationError("Some items in your cart need attention.", {
      itemIssues: buyerView ? buyerView.cart.issues : cartValidation.issues,
    });
  }
  const delivery = await validateStorefrontDeliveryPreflight(db, {
    shippingCountryCode: data.shippingCountryCode,
    city: data.city,
    zone: data.zone,
    area: data.area,
    shippingAdminArea: data.shippingAdminArea,
    shippingPostalCode: data.shippingPostalCode,
    shippingMethodId: data.shippingMethodId,
    shippingRateToken: data.shippingRateToken,
    cod: data.cod,
  }, cartValidation, {
    couriers: requestCourierProviders(c),
    masterSecret: readMasterSecret(c.env) ?? undefined,
    cache: workerCacheHint(c.env, "courier-rates", 600) ?? undefined,
    credentialEncryptionKey: encryptionKey,
  });
  const lineTypes = assertStorefrontLineFulfilment(cartValidation, delivery);
  const buyerLineTypes = buyerView ? presentedLineTypes(buyerView, lineTypes) : lineTypes;
  const linePropertiesHashes = await storefrontLinePropertiesHashes(cartValidation);
  // Promotions or bundles, then the apps, then tax: the rule the order commits (pricing.ts).
  const cashFits = delivery.fulfilment.allowsCashOnDelivery;
  const quoteCurrencyCode = cartValidation.money?.currencyCode ?? currency.code;
  const countryAtStore = paymentCountryIsStore(delivery.fulfilment);
  const quoteFlow = (storeCountryCode: string | null) => orderPaymentFlow(paymentRules.settings, {
    currencyCode: quoteCurrencyCode, shopCurrencyCode: currency.code,
    paymentCountryCode: paymentCountryOf(delivery.fulfilment, delivery.address?.countryCode, storeCountryCode),
  });
  // An app that prices by the method hears of the advance too (its rest is cash): with a handover at the
  // store that needs the store's country, so the tax authority is read before the price, not after.
  const billing = billingTaxLocation(data);
  const taxAuthority = apps.usesPaymentMethod && countryAtStore ? await readStorefrontTaxAuthority(db, [billing?.countryCode]) : undefined;
  const { pricing, giftCardTender, appDepositMinor } = await priceStorefrontCheckoutForMethod(db, {
    paymentMethod: apps.usesPaymentMethod
      ? pricedPaymentMethod(data.paymentMethod, { flow: quoteFlow(taxAuthority?.originCountry ?? null), currencyCode: quoteCurrencyCode, cashFits }, paymentProviders)
      : null,
    ...(taxAuthority ? { taxAuthority } : {}),
    attributes,
    cartValidation,
    delivery,
    discountCodes: data.discountCodes,
    customerId: sessionCustomer?.customerId ?? null,
    segmentCustomerId: sessionCustomer?.customerId ?? null,
    // The account's tax exemption, read with its session: quoted as the order will be.
    taxExemption: sessionCustomer?.taxExemption ?? null,
    currency: {
      code: currency.code,
      decimalPlaces: currency.decimalPlaces,
      priceIncrementMinor: currency.priceIncrementMinor,
    },
    apps,
    appProviders: requestAppProviders(c),
    channel: call.channel,
    // A cart with nothing physical is taxed at its billing address, as typed so far.
    billing,
    location: {
      countryCode: data.shippingCountryCode,
      city: data.city,
      zone: data.zone,
      area: data.area,
      adminArea: data.shippingAdminArea,
      postalCode: data.shippingPostalCode,
    },
  }, (taxQuote) => quoteStorefrontGiftCardTender(db, {
    // Gift cards pay what is left after discounts and tax, never gift-card lines (§4.3).
    handles: (data.giftCards ?? []).map((card) => card.handle),
    masterSecret: readMasterSecret(c.env),
    taxQuote,
    money: cartValidation.money,
    giftCardLineIds: new Set(cartValidation.items
      .filter((item) => item.isGiftCard)
      .map((item) => buildStorefrontTaxAllocationLineId(item.index, item.variantId))),
  }));
  // Every line's facts, as the cart check gives the cart's slots (no offer prices here).
  const quoteLines = async () => apps.points.has(PLUGIN_EXTENSION_RUN)
    ? await buyerUiCartLines({ apps, result: cartValidation, buyer: buyerView?.cart ?? cartValidation, appCart: pricing.appCart, lineInputs: checkoutLineInputs(apps), offerApps: new Set() })
    : [];
  const buyerUi = async () => await apps.buyerUi?.({ language: c.req.header("x-storefront-language"), locale: c.req.header("x-storefront-locale"), targets: TAX_QUOTE_UI_SLOTS, currency: pricing.taxQuote.currencyCode, cart: pricing.appCart, attributes, lines: await quoteLines(), customer: sessionCustomer?.customerId ? { id: sessionCustomer.customerId } : null }) ?? [];
  const ruleErrors = ruleErrorsOnBuyerLines(pricing.ruleErrors, cartValidation);
  // A refusal carries the apps' blocks: the questions that answer it (a delivery day and window), so a
  // checkout without scripts (quick checkout) can draw them, as the script's checkout draws the cart page's.
  if (ruleErrors.length > 0) assertNoCheckoutRuleErrors(ruleErrors, { buyerUi: await buyerUi() });
  const quote = pricing.taxQuote;
  const discount = pricing.discount;
  const bundleDiscountMinor = pricing.bundleDiscountMinor;
  const coveredByGiftCards = giftCardTender.appliedTotalMinor > 0 && giftCardTender.amountDueMinor === 0;
  // Paying later (an invoice) reaches only a signed-in buyer it names: read
  // only when such a method is enabled and the buyer is signed in.
  // An order that costs nothing asks for no method: it is placed and paid as it commits (`none`).
  const nothingToPay = quote.totalMinor === 0;
  const settled = nothingToPay || coveredByGiftCards;
  const deferred = settled
    ? NO_DEFERRED_ELIGIBILITY
    : await resolveDeferredPaymentEligibility(db, {
      enabledMethods: paymentMethods.enabledMethods,
      netTerms: paymentMethods.netTerms,
      customerId: sessionCustomer?.customerId ?? null,
      providers: paymentProviders,
    });
  // What the order owes now, and which methods can pay exactly that: the order and the payment's
  // start apply the same rule (`payableMethods`), so what is offered here is never refused there.
  // Where the order is handed over: the delivery's country, else the store's (cash on delivery: Bangladesh).
  const paymentCountryCode = paymentCountryOf(delivery.fulfilment, delivery.address?.countryCode, pricing.storeCountryCode);
  const flow = quoteFlow(pricing.storeCountryCode);
  const { prepaid, ...due } = payableDue(
    orderDue({ flow, currencyCode: quote.currencyCode, totalMinor: quote.totalMinor, giftCardMinor: giftCardTender.appliedTotalMinor, cashFits, appDepositMinor }),
    paymentMethods.enabledMethods, { flow, currencyCode: quote.currencyCode, cashFits, paymentCountryCode }, paymentProviders,
  );
  const payable = payableMethods(paymentMethods.enabledMethods, {
    flow,
    currencyCode: quote.currencyCode,
    cashFits,
    paymentCountryCode,
    deferredOffered: offeredDeferredMethods(deferred),
    due: prepaid ? { ...due, prepaid } : due,
  }, paymentProviders);
  // Apps narrow and present the methods checkout allows; gift-card cover is tender, not a method.
  const payment = settled
    ? { methods: [], changed: false }
    : await resolveAppPaymentMethods(apps, pricing.appCart, payable.methods, paymentProviders, deferred.gated);
  // A signed-in browser's payment for a purchase option keeps the method: the order asks the same.
  const keeps = checkoutKeepsMethod({
    apps, items: cartValidation.items, customerId: sessionCustomer?.customerId, channel: call.channel,
    methods: paymentMethods.enabledMethods, providers: paymentProviders,
  });
  const keepers = payment.methods.map((method) => method.methodId).filter((id) => keeps?.methods.includes(id));
  const toAmount = (minor: number) => fromMinor(minor, quote.decimalPlaces);
  // Each priced line's share of the discounts, by its allocation id (what the order line keeps).
  const discountByLine = new Map(quote.lines.map((line) => [line.lineId, line.discountMinor]));
  const lineDiscountMinor = (item: { index: number; variantId: string }) => {
    const discountMinor = discountByLine.get(buildStorefrontTaxAllocationLineId(item.index, item.variantId));
    return typeof discountMinor === "number" ? { discountMinor } : {};
  };
  return {
    contextRevision: call.state.row.revision,
    buyerUi: presentStorefrontBuyerUi(await buyerUi()),
    valid: true as const,
    quoteFingerprint: await buildStorefrontCheckoutQuoteFingerprint(
      quote,
      pricing.shippingMethod,
      linePropertiesHashes,
      attributes,
      due,
      keeps,
    ),
    displayLabel: quote.displayLabel,
    pricesIncludeTax: quote.pricesIncludeTax,
    shippingTaxed: quote.shippingTaxed,
    currencyCode: quote.currencyCode,
    decimalPlaces: quote.decimalPlaces,
    // The rate this quote converts shop amounts at, and how long an order keeps it (MARKETS-DESIGN step 6).
    fx: presentQuoteFx(cartValidation.money),
    settingsVersion: quote.settingsVersion,
    subtotalMinor: quote.subtotalMinor,
    subtotalAmount: toAmount(quote.subtotalMinor),
    // The apps' add-ons as their own rows, from the lines this quote charges (a bundle's once per bundle unit).
    addOns: presentAddOnTotals(addOnTotals(cartValidation.items.map((item) => ({ quantity: item.quantity, addOns: lineAddOnsOf(item.adjustments) })), quote.subtotalMinor, {
      appName: (appId) => registrations.find((entry) => entry.installation.pluginId === appId)?.installation.manifest.name,
      foldLabel: addOnFoldLabel(apps.language),
    }), quote.decimalPlaces),
    shippingMinor: quote.shippingMinor,
    shippingAmount: toAmount(quote.shippingMinor),
    discountMinor: quote.discountMinor,
    discountAmount: toAmount(quote.discountMinor),
    charges: (quote.charges ?? []).map(({ appId, key, title, amountMinor, taxMinor }) => ({ appId, key, title, amountMinor, amount: toAmount(amountMinor), taxMinor })),
    paymentMethodPrices: pricing.usesPaymentMethod,
    taxMinor: quote.taxMinor,
    taxAmount: toAmount(quote.taxMinor),
    totalMinor: quote.totalMinor,
    totalAmount: toAmount(quote.totalMinor),
    ...presentGiftCardTenderQuote(giftCardTender, quote.decimalPlaces),
    shippingMethod: pricing.shippingMethod && withExpectedDelivery(pricing.shippingMethod, { inventoryPool: data.inventoryPool }),
    shippingRateToken: delivery.rateToken ?? null,
    deliveryMethodKind: delivery.kind,
    requiresShipping: delivery.fulfilment.requiresShipping,
    pickup: delivery.pickup,
    allowedPaymentMethods: settled
      ? [nothingToPay ? NO_PAYMENT_METHOD : GIFT_CARD_PAYMENT_METHOD]
      : payment.methods.map((method) => method.methodId),
    due: { ...due, now: toAmount(due.nowMinor), onDelivery: toAmount(due.onDeliveryMinor), later: toAmount(due.laterMinor) },
    noPaymentMethod: settled || payment.methods.length > 0
      ? null
      : presentNoPaymentMethod(payable.none ?? { reason: "store", atLeastMinor: null, atMostMinor: null }, quote.decimalPlaces),
    keepsPaymentMethod: keeps && keepers.length > 0 ? { methods: keepers, options: keeps.options } : null,
    paymentMethods: payment.changed
      ? payment.methods.map((method) => ({ id: method.methodId, name: method.name }))
      : null,
    shippingRates: pricing.shippingRates ? presentCheckoutRateOptions(pricing.shippingRates, quote.decimalPlaces) : null,
    ...presentStorefrontDiscountQuote(discount, quote.decimalPlaces, pricing.appDiscounts),
    bundleDiscountMinor,
    bundleDiscountAmount: toAmount(bundleDiscountMinor),
    bundles: (bundleDiscountMinor > 0 ? cartValidation.bundles ?? [] : []).map((bundle) => ({
      productId: bundle.productId,
      quantity: bundle.quantity,
      discountType: bundle.discountType,
      label: bundle.label,
    })),
    items: (buyerView ? buyerView.cart.items : cartValidation.items).map((item, listed) => {
      const position = buyerView ? buyerView.positions[listed]! : listed;
      return {
      cartKey: item.cartKey ?? null,
      productId: item.productId,
      variantId: item.variantId,
      quantity: item.quantity,
      unitPrice: toAmount(item.unitPriceMinor),
      productName: item.productName,
      variantLabel: item.variantLabel,
      // A kit's line: the strictest of its items' (a key makes it paid online).
      fulfillmentType: buyerLineTypes[listed]!,
      properties: item.properties.map((property) => ({
        ...property,
        price: toAmount(property.priceMinor),
      })),
      propertiesPriceMinor: item.propertiesPriceMinor,
      adjustments: (item.adjustments ?? []).map((adjustment) => ({
        ...adjustment,
        price: toAmount(adjustment.priceMinor),
      })),
      ...(item.purchaseOptions?.length ? { purchaseOptions: item.purchaseOptions } : {}),
      propertiesHash: linePropertiesHashes[position]!,
      // The line's share of the discounts, as the order keeps it (a rewritten line's share is not the buyer's line).
      ...(buyerView ? {} : lineDiscountMinor(cartValidation.items[position]!)),
      };
    }),
  };
}
