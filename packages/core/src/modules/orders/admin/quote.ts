// Manual order quotes: SKU resolution, inventory facts and money for staff-created orders.
import { deliveryDaysOf, type DeliveryDays } from "@scalius/shared/delivery-promise";
import { currentStoreTimeZone } from "../../../utils/store-time-zone";
import { type BuyerLineWords, buyerLineTitle } from "../../order-kernel";
import { cartProductTranslationsSql, cartVariantOptionsSql, orderBuyerRead, translateCartRows, type CartBuyerRead } from "../../products";
import type { AppProviders } from "../../../integrations/provider-port";
import type { Database } from "@scalius/database/client";
import { customers, products, productVariants, shippingMethods } from "@scalius/database/schema";
import { onStoreIncrementMinor, orderPricePolicy, storeCurrencyCodeSql } from "../../settings";
import { readStoreCurrency, storeCurrencyFromSql, storePriceIncrementSql } from "../../markets";
import { and, sql, eq, inArray, isNull } from "drizzle-orm";
import {
    isAutoFulfillmentType,
    isFulfillmentKind,
    paymentMethodFits,
    resolveCheckoutFulfilment,
    type DeliveryMethodKind,
    type FulfillmentKind,
    type FulfillmentType,
} from "@scalius/shared/fulfilment";
import { orderPaymentKind } from "@scalius/shared/order-payment-methods";
import {
    linePurchaseOptionProperty,
    normalizeLinePurchaseOptions,
    parseStoredCustomizationSchema,
    resolveLineProperties,
    serializeOrderLineProperties,
    withAppLineInputs,
    appLineInputApplies,
    parseAppLineInputFlags,
    LINE_BUNDLE_PROPERTY_KEY,
    lineBundleProperty,
    readOrderLineProperties,
    type AppLineInputs,
    type OrderLineBundle,
} from "@scalius/shared/line-properties";
import { discountedPriceMinor, isIncrementMultipleMinor, priceIncrementMessage } from "@scalius/shared/money";
import { isLineAmountInRange } from "@scalius/shared/order-limits";
import { MAX_ORDER_LINE_ITEMS, type ManualOrderPricingInput, type QuoteManualOrderInput } from "../validation";
import {
    checkoutListPricesSql,
    checkoutMarketCountry,
    marketPricingMatrixSql,
    parseMarketListPrices,
    resolveCheckoutPriceScope,
    resolveCheckoutSkuPrice,
    type CheckoutMarketSignals,
} from "../../price-lists";
import { ValidationError } from "@scalius/core/errors";
import { usesDeliveryHierarchy } from "@scalius/shared/address";
import { addressRulesFor } from "@scalius/shared/address-metadata";
import { DELIVERY_HIERARCHY_COUNTRY, normalizeMarketCountry } from "@scalius/shared/markets";
import {
    BUILT_IN_PAYMENT_PROVIDERS,
    CASH_ON_DELIVERY_AMOUNT_REASON,
    COD_PAYMENT_METHOD,
    createOrderCurrencySnapshot,
    type OrderCurrencySnapshot,
} from "../../payments";
import { buildStorefrontTaxAllocationLineId, calculateStorefrontTaxQuote, taxAddressSource } from "../../tax";
import { billingTaxLocation } from "../billing-address";
import { type TaxQuote, type TaxQuoteCustomer } from "../../tax/browser";
import {
  kitComponentsSql,
  kitPrice,
  loadProductMediaProjections,
  parseKitComponents,
  resolveSkuImageRepresentation,
  type KitComponentRef,
} from "../../products";
import { DELIVERY_RATE_UNAVAILABLE_REASON, resolveActiveDeliveryLocationNames, type CalculatedRateOptions } from "../../delivery";
import { storeDeliveryOptions } from "./store-delivery";
import type {
    AppliedAppDiscount,
    AppliedOrderCharge,
    AppObjectCommit,
    CheckoutRateOption,
    ManualOrderAppFunctions,
    ManualOrderAppInput,
    ManualOrderAppOutcome,
} from "@scalius/shared/checkout-app-facts";
import { manualOrderAppLines } from "./app-lines";
import { appFlagsSql } from "../../../utils/app-flags";

/**
 * `kitLine`: a kit's item, whose issues speak for the kit's line (its index, SKU and product) and name the item.
 * `row`: the request's line this item came from, once kits are split into their items (`expandAdminOrderKits`):
 * every line and problem the quote reports names it, never a position in the split list.
 */
type AdminOrderSkuItem = { productId: string; variantId: string | null; quantity?: number; kitLine?: AdminOrderKitLine; row?: number };
/** The request's line an item came from (its own position before kits are split). */
const requestRow = (item: object, index: number) => {
    const { row, kitLine } = item as { row?: number; kitLine?: AdminOrderKitLine };
    return kitLine?.index ?? row ?? index;
};
interface AdminOrderKitLine { index: number; productId: string; variantId: string }
type AdminOrderItemWithInventory<T extends AdminOrderSkuItem> = T & {
    variantId: string;
    inventoryTracked: boolean;
    /** Units on every shelf less those held, as the read found them. */
    freeUnits: number;
    productName: string;
    variantLabel: string | null;
    productImageMediaId: string | null;
    taxClassId: string | null;
    catalogUnitPriceMinor: number;
    fulfillmentKind: FulfillmentKind;
    isGiftCard: boolean;
    /** Raw `products.customization_schema`, resolved per line by the quote. */
    customizationSchema: string | null;
    /** The product's and the SKU's app flags (`appFlagsSql`): which app line inputs the line takes. */
    appFlags: { product: string | null; variant: string | null };
    /** A kit SKU's components (`kitComponentsSql`): a staff order sells it as them (`expandAdminOrderKits`). */
    kitComponents: KitComponentRef[] | null;
    /** A kit's component line: its kit's membership, frozen on the order line, and the title its buyer reads. */
    bundle?: OrderLineBundle;
    kitBuyerTitle?: string | null;
    /** Its names as the order's buyer reads them (an amended order placed in another language). */
    words?: BuyerLineWords;
};
type AdminOrderSkuIssueCode =
    | "sku_required"
    | "variant_unavailable"
    | "variant_mismatch"
    | "product_unavailable"
    | "properties_required"
    | "properties_invalid"
    /** A choice that needs the buyer's agreement was sent without the agreement's current revision. */
    | "confirmation_required"
    /** A chosen date can't be had now: too soon, a closed weekday, a time not offered. */
    | "date_unavailable"
    | "fulfilment_unavailable"
    /** More units than the store has free. */
    | "quantity_unavailable"
    /** The line's purchase option is not offered by any active app. */
    | "purchase_option_unavailable";

/** The delivery method a manual order uses, as snapshotted on the order. */
export interface ManualOrderDeliveryMethod {
    id: string;
    name: string;
    description: string | null;
    deliveryDays: DeliveryDays | null;
    feeMinor: number;
    kind: DeliveryMethodKind;
    pickupAddress: string | null;
    pickupHours: string | null;
    /** The courier that prices it and its service, when one does. */
    rateSource?: string | null;
    rateService?: string | null;
}

/** A line the amendment keeps: its agreed price and frozen buyer inputs. */
export interface RetainedManualOrderLine {
    variantId: string | null;
    /** The kept line's quantity: a kit's lines are amended together (`assertKitsAmendedWhole`). */
    quantity?: number;
    unitPriceMinor: number;
    fulfillmentType?: string | null;
    properties?: string | null;
    propertiesPriceMinor?: number | null;
    baseUnitPriceMinor?: number | null;
}

interface ManualOrderMoneyItem {
    productId: string;
    variantId: string | null;
    quantity: number;
    unitPriceMinor: number;
    /** Gift-card lines take no share of the order discount (Wave B §4.2). */
    isGiftCard?: boolean;
}

/**
 * The tax-quote lines of a manual order. Gift-card lines agree with
 * storefront checkout: tax-exempt at sale and outside the order discount.
 */
export function manualOrderTaxLines(
    items: ReadonlyArray<ManualOrderMoneyItem & { variantId: string; taxClassId: string | null }>,
    allocationLineIds: readonly string[],
) {
    return items.map((item, index) => ({
        lineId: allocationLineIds[index]!,
        productId: item.productId,
        variantId: item.variantId,
        unitPriceMinor: item.unitPriceMinor,
        quantity: item.quantity,
        taxClassId: item.taxClassId,
        ...(item.isGiftCard ? { taxExempt: true, discountExempt: true } : {}),
    }));
}

/** Order totals in integer minor units: total = subtotal + shipping − discount. */
export function calculateManualOrderMoney(
    items: ManualOrderMoneyItem[],
    shippingMinor: number,
    discountMinor: number,
    currency: OrderCurrencySnapshot,
) {
    const subtotalAmountMinor = items.reduce(
        (sum, item) => sum + item.unitPriceMinor * item.quantity,
        0,
    );
    // A discount never reduces what gift cards cost (they are money, not merchandise).
    const discountableMinor = items.reduce(
        (sum, item) => sum + (item.isGiftCard ? 0 : item.unitPriceMinor * item.quantity),
        0,
    );
    if (discountMinor > discountableMinor) {
        throw new ValidationError(
            "Discount amount cannot exceed the manual order subtotal.",
            {
                reason: "MANUAL_ORDER_DISCOUNT_EXCEEDS_SUBTOTAL",
                maximumDiscountAmountMinor: discountableMinor,
                currencyCode: currency.code,
                decimalPlaces: currency.decimalPlaces,
            },
        );
    }
    return {
        subtotalAmountMinor,
        shippingAmountMinor: shippingMinor,
        discountAmountMinor: discountMinor,
        totalAmountMinor: subtotalAmountMinor + shippingMinor - discountMinor,
    };
}

/** A manual order's money as staff review it, in integer minor units of `currencyCode`. */
export interface ManualOrderQuote {
    currencyCode: string;
    decimalPlaces: number;
    subtotalMinor: number;
    shippingMinor: number;
    discountMinor: number;
    taxMinor: number;
    totalMinor: number;
    taxLabel: string;
    pricesIncludeTax: boolean;
    taxEnabled: boolean;
    settingsVersion: number;
    lines: Array<{
        index: number;
        productId: string;
        variantId: string;
        quantity: number;
        unitPriceMinor: number;
        lineSubtotalMinor: number;
    }>;
    /**
     * Installed apps' discounts (checkout functions), after the staff
     * discount; `discountMinor` includes them. `amountMinor` is off the
     * items, `shippingMinor` off delivery.
     */
    appDiscounts: Array<{
        appId: string;
        appName: string;
        title: string;
        amountMinor: number;
        shippingMinor: number;
    }>;
    /** Installed apps' charges (a cash fee, a gift box), each in `totalMinor` and a row of its own; no discount reaches them. */
    charges: Array<{
        appId: string;
        key: string;
        title: string;
        amountMinor: number;
        taxMinor: number;
    }>;
}

interface PreparedManualOrderLine extends AdminOrderItemWithInventory<ManualOrderMoneyItem> {
    fulfillmentType: FulfillmentType;
    /** Serialized snapshot for `order_items.properties`; null without inputs. */
    properties: string | null;
    propertiesPriceMinor: number;
    baseUnitPriceMinor: number;
}

export interface PreparedManualOrderQuote {
    /** The order's currency at the price increment staff amounts are entered in. */
    currency: OrderCurrencySnapshot & { priceIncrementMinor: number };
    locationNames: {
        cityName: string | null;
        zoneName: string | null;
        areaName: string | null;
    };
    /** The shipping country; null when nothing ships. */
    shippingCountryCode: string | null;
    /** Bangladesh's City/Thana/Area destination, stored and taxed; null when nothing ships or outside Bangladesh. */
    address: { city: string; zone: string; area: string | null } | null;
    trackedItems: PreparedManualOrderLine[];
    /** The order's lines as asked for, aligned with `trackedItems`: a kit's line is its items (`expandAdminOrderKits`). */
    inputItems: QuoteManualOrderInput["items"];
    allocationLineIds: string[];
    taxQuote: TaxQuote;
    quote: ManualOrderQuote;
    requiresShipping: boolean;
    deliveryMethodKind: DeliveryMethodKind | null;
    /** The chosen method as the order keeps it (an app may have renamed or priced it). */
    deliveryMethod: ManualOrderDeliveryMethod | null;
    /** The store's own price of delivery waived its fee (a free-over amount); null for a typed charge. */
    deliveryWaived: boolean | null;
    /**
     * The options the store offers for the address, each at its price, when
     * the store was asked for one and none is chosen yet: the totals then
     * leave delivery out. Null otherwise.
     */
    deliveryOptions: readonly CheckoutRateOption[] | null;
    /** The staff discount in minor units (before the apps'). */
    manualDiscountMinor: number;
    /** App discounts the order carries (after the staff discount). */
    appDiscounts: AppliedAppDiscount[];
    /** The apps' holds and discount writes the order commits (empty without any). */
    appObjectCommits: AppObjectCommit[];
}

export interface ManualOrderQuoteOptions {
    /** A past order's own moment; now for any other. */
    placedAt?: Date;
    /** An amendment: the charges the order was placed with (`order_charges`), at their amounts; their tax follows today's rates as every line's does. */
    retainedCharges?: readonly AppliedOrderCharge[];
    /**
     * An amendment keeps the order's delivery method: its kind decides the
     * type of new physical lines. `undefined` means "use shippingMethodId".
     */
    fixedDeliveryMethodKind?: DeliveryMethodKind | null;
    /**
     * The apps' checkout functions, channel "admin", injected by the API
     * (checkout's `createManualOrderAppFunctions`). Amendments pass none: an
     * order an app discounted is not amendable.
     */
    apps?: ManualOrderAppFunctions;
    /** The courier apps that price an option themselves, for the store's own price (`shippingMinor: "store"`). */
    calculatedRates?: CalculatedRateOptions;
    /** The request's app providers: an app tax provider is asked through them (none: it fails closed). */
    appProviders?: AppProviders;
    /** Who places the order and the sales channel it sells from, as the create resolved them (apps see both). */
    channel?: "admin" | "app" | "pos";
    salesChannelId?: string | null;
    /** The presence an amended order was placed on: its lines keep the names its buyer reads there. */
    presence?: string | null;
    /**
     * The buyer as tax sees them (an amendment keeps the exemption the order
     * was priced with). `undefined`: read from `data.customerId` (a
     * tax-exempt customer's order pays no tax); none: a guest.
     */
    taxCustomer?: TaxQuoteCustomer | null;
    /**
     * A quote refuses more units than are free, as the create will: nobody is
     * asked for an order that cannot be placed. The create's own reservation
     * decides; an amendment's units include those its order holds.
     */
    refusesShortStock?: boolean;
}

/** The customer an order is filed under, as tax sees them (one read, only for a named customer). */
async function readManualOrderTaxCustomer(db: Database, customerId: string | null | undefined): Promise<TaxQuoteCustomer | null> {
    if (!customerId) return null;
    const row = await db.select({ id: customers.id, taxExempt: customers.taxExempt, taxExemptionId: customers.taxExemptionId })
        .from(customers).where(and(eq(customers.id, customerId), isNull(customers.deletedAt))).get();
    if (!row) return null;
    return { id: row.id, exemption: row.taxExempt ? { exemptionId: row.taxExemptionId ?? null } : null };
}

/** No app work: the staff discount and charge stand as entered. */
function withoutApps(input: ManualOrderAppInput): ManualOrderAppOutcome {
    return {
        shippingMinor: input.shippingMinor,
        deliveryMethod: input.deliveryMethod,
        ...(input.storeRates ? { storeRates: input.storeRates } : {}),
        appDiscounts: [],
        discountAllocation: undefined,
    };
}

/** A price or an option the store does not have for this order, with those it has. */
function deliveryOptionRefused(options: readonly CheckoutRateOption[]): ValidationError {
    return new ValidationError(
        options.length > 0
            ? "The store does not offer that delivery option for this address and these items. Choose one of details.deliveryOptions."
            : "The store does not deliver these items to this address. Offer pickup, or another address.",
        { reason: DELIVERY_RATE_UNAVAILABLE_REASON, deliveryOptions: presentDeliveryOptions(options) },
    );
}

/** The options as an app reads them, in minor units of the store currency. */
export const presentDeliveryOptions = (options: readonly CheckoutRateOption[]) =>
    options.map(({ rateId, name, kind, amountMinor }) => ({ shippingMethodId: rateId, name, kind, amountMinor }));

async function loadManualOrderDeliveryMethod(
    db: Database,
    shippingMethodId: string | null | undefined,
): Promise<ManualOrderDeliveryMethod | null> {
    if (!shippingMethodId) return null;
    const row = await db.select({
        id: shippingMethods.id,
        name: shippingMethods.name,
        description: shippingMethods.description,
        feeMinor: shippingMethods.feeMinor,
        kind: shippingMethods.kind,
        pickupAddress: shippingMethods.pickupAddress,
        pickupHours: shippingMethods.pickupHours,
        deliveryDaysFrom: shippingMethods.deliveryDaysFrom,
        deliveryDaysTo: shippingMethods.deliveryDaysTo,
        rateSource: shippingMethods.rateSource,
        rateService: shippingMethods.rateService,
    }).from(shippingMethods).where(and(
        eq(shippingMethods.id, shippingMethodId),
        isNull(shippingMethods.deletedAt),
    )).get();
    if (!row) throw new ValidationError("That delivery method no longer exists. Choose another.");
    const { deliveryDaysFrom, deliveryDaysTo, ...method } = row;
    return {
        ...method,
        deliveryDays: deliveryDaysOf(deliveryDaysFrom, deliveryDaysTo),
        kind: row.kind === "pickup" ? "pickup" : "delivery",
        pickupAddress: row.pickupAddress?.trim() || null,
        pickupHours: row.pickupHours?.trim() || null,
    };
}

function resolveManualOrderLineProperties(
    items: ReadonlyArray<AdminOrderItemWithInventory<ManualOrderMoneyItem & { properties?: unknown; orderItemId?: string | null; purchaseOptions?: readonly string[] | null }>>,
    retainedLines: ReadonlyMap<string, RetainedManualOrderLine> | undefined,
    /** An order in a market's own currency (MARKETS-DESIGN step 6): only its own lines, at their prices. */
    foreignCurrency: string | null = null,
    /** The purchase options the active apps offer, id → title (none without apps: a line naming one is refused). */
    purchaseOptions: ReadonlyMap<string, string> = new Map(),
    /** The active apps' line inputs, resolved after the product's own (none without apps: a line naming one is refused). */
    lineInputs: readonly AppLineInputs[] = [],
    /** When the order was placed: a past order's dates are judged by its own day. */
    placedAt: Date = new Date(),
) {
    const issues: AdminOrderSkuIssue[] = [];
    const lines = items.map((item, index) => {
        const retained = item.orderItemId ? retainedLines?.get(item.orderItemId) : undefined;
        if (foreignCurrency && !(retained && retained.variantId === item.variantId)) {
            // Catalogue prices are the shop currency's; the order's locked rate
            // prices only what the buyer agreed to.
            addAdminOrderSkuIssue(issues, item, index, "product_unavailable",
                `This order is in ${foreignCurrency}. Its items keep their prices; add other items in a new order.`);
            return null;
        }
        if (retained && retained.variantId === item.variantId) {
            // A kept line keeps the price and buyer inputs the customer agreed to.
            const propertiesPriceMinor = retained.propertiesPriceMinor ?? 0;
            return {
                unitPriceMinor: retained.unitPriceMinor,
                baseUnitPriceMinor: retained.baseUnitPriceMinor ?? retained.unitPriceMinor - propertiesPriceMinor,
                propertiesPriceMinor,
                properties: retained.properties ?? null,
            };
        }
        const schema = parseStoredCustomizationSchema(item.customizationSchema);
        if (!schema.ok) {
            addAdminOrderSkuIssue(issues, item, index, "product_unavailable",
                "This product's buyer inputs are misconfigured. Fix them on the product first.");
            return null;
        }
        // A gift card takes no app inputs (money); any other line the active apps' after the product's own.
        // An app's input shown on some products or SKUs only where it applies, as checkout decides.
        const resolved = resolveLineProperties(item.isGiftCard ? schema.schema : withAppLineInputs(schema.schema, lineInputs, (appId, input) => appLineInputApplies(appId, input, {
            product: parseAppLineInputFlags(item.appFlags.product),
            variant: parseAppLineInputFlags(item.appFlags.variant),
        })), item.properties, { now: placedAt, timeZone: currentStoreTimeZone() });
        if (!resolved.ok) {
            addAdminOrderSkuIssue(issues, item, index, resolved.code, resolved.code === "properties_required"
                ? "Fill in the buyer inputs this product requires."
                : resolved.code === "confirmation_required"
                    ? "Read the agreement for this choice to the buyer and tick that they agree."
                    : resolved.code === "date_unavailable" ? `This date can't be had: ${resolved.reason}.`
                    : "Check the buyer inputs for this item.");
            return null;
        }
        // Apps' purchase options (a subscription, a protection plan; one per app):
        // frozen after the buyer inputs; the apps price them.
        const requestedOptions = normalizeLinePurchaseOptions(item.purchaseOptions ?? []);
        if (!requestedOptions.ok) {
            addAdminOrderSkuIssue(issues, item, index, "purchase_option_unavailable", requestedOptions.reason === "same_app"
                ? "An item can carry one purchase option of each app. Keep one of them."
                : "Check the purchase options of this item.");
            return null;
        }
        const chosenOptions = requestedOptions.options.map((id) => ({ id, title: purchaseOptions.get(id) }));
        if (chosenOptions.some((option) => option.title === undefined)) {
            addAdminOrderSkuIssue(issues, item, index, "purchase_option_unavailable",
                "No installed app offers this purchase option any more. Remove it from the item.");
            return null;
        }
        return {
            unitPriceMinor: item.catalogUnitPriceMinor + resolved.propertiesPriceMinor,
            baseUnitPriceMinor: item.catalogUnitPriceMinor,
            propertiesPriceMinor: resolved.propertiesPriceMinor,
            properties: serializeOrderLineProperties([
                ...resolved.properties,
                ...chosenOptions.map((option) => linePurchaseOptionProperty(option.id, option.title!)),
            ]),
        };
    });
    if (issues.length > 0) throwAdminOrderSkuIssues(issues);
    return lines.map((line) => line!);
}

function projectManualOrderQuote(
    taxQuote: TaxQuote,
    trackedItems: PreparedManualOrderQuote["trackedItems"],
    appDiscounts: readonly AppliedAppDiscount[] = [],
): ManualOrderQuote {
    return {
        currencyCode: taxQuote.currencyCode,
        decimalPlaces: taxQuote.decimalPlaces,
        subtotalMinor: taxQuote.subtotalMinor,
        shippingMinor: taxQuote.shippingMinor,
        discountMinor: taxQuote.discountMinor,
        taxMinor: taxQuote.taxMinor,
        totalMinor: taxQuote.totalMinor,
        taxLabel: taxQuote.displayLabel,
        pricesIncludeTax: taxQuote.pricesIncludeTax,
        taxEnabled: taxQuote.enabled,
        settingsVersion: taxQuote.settingsVersion,
        // Each line names the request's line it came from: a kit's items all name the kit's line.
        lines: trackedItems.map((item, index) => ({
            index: requestRow(item, index),
            productId: item.productId,
            variantId: item.variantId,
            quantity: item.quantity,
            unitPriceMinor: item.unitPriceMinor,
            lineSubtotalMinor: taxQuote.lines[index]?.grossAmountMinor ?? 0,
        })),
        appDiscounts: appDiscounts.map((discount) => ({
            appId: discount.pluginId,
            appName: discount.appName,
            title: discount.title,
            amountMinor: discount.amountMinor,
            shippingMinor: discount.shippingAmountMinor,
        })),
        charges: quotedCharges(taxQuote),
    };
}

/** The apps' charges of a priced staff order, as its quote and its result show them. */
export const quotedCharges = (taxQuote: Pick<TaxQuote, "charges">): ManualOrderQuote["charges"] =>
    (taxQuote.charges ?? []).map(({ appId, key, title, amountMinor, taxMinor }) => ({ appId, key, title, amountMinor, taxMinor }));

export async function prepareManualOrderQuote(
    db: Database,
    data: ManualOrderPricingInput,
    currencyOverride?: OrderCurrencySnapshot,
    retainedLines?: ReadonlyMap<string, RetainedManualOrderLine>,
    options: ManualOrderQuoteOptions = {},
): Promise<PreparedManualOrderQuote> {
    // Amounts staff enter are on the store's price increment (a BDT store's
    // default: whole taka); an amended order keeps its own currency.
    const store = await readStoreCurrency(db);
    const currency = orderPricePolicy(currencyOverride ?? createOrderCurrencySnapshot(store.code), store);
    // Keep location validation first so a stale/cross-parent destination fails
    // before catalog or tax reads do unnecessary work. A pickup or
    // service-only order sends no address and skips it.
    // Outside Bangladesh there are no City/Thana ids: only store-wide tax
    // applies and the staff-entered charge is the delivery fee.
    const submittedCountry = data.shippingCountryCode?.trim()
        ? normalizeMarketCountry(data.shippingCountryCode)
        : DELIVERY_HIERARCHY_COUNTRY;
    if (!submittedCountry || !addressRulesFor(submittedCountry)) {
        throw new ValidationError("We can't take addresses in that country.", { reason: "address_invalid", issues: [{ field: "countryCode", code: "unknown_country", path: ["shippingAddress", "countryCode"], message: "We can't take addresses in that country." }] });
    }
    const inDeliveryHierarchy = usesDeliveryHierarchy(submittedCountry);
    const submittedCity = inDeliveryHierarchy ? data.city?.trim() : undefined;
    const submittedZone = inDeliveryHierarchy ? data.zone?.trim() : undefined;
    const submittedAddress = submittedCity && submittedZone
        ? { city: submittedCity, zone: submittedZone, area: data.area?.trim() || null }
        : null;
    const submittedLocationNames = submittedAddress
        ? await resolveActiveDeliveryLocationNames(db, submittedAddress)
        : null;
    const deliveryMethod = options.fixedDeliveryMethodKind === undefined
        ? await loadManualOrderDeliveryMethod(db, data.shippingMethodId)
        : null;

    // One delivery method per order (Wave A §2.7). A staff order with a
    // physical line and no method picked ships to the address, as before.
    const chosenKind: DeliveryMethodKind | null = options.fixedDeliveryMethodKind !== undefined
        ? options.fixedDeliveryMethodKind
        : deliveryMethod?.kind ?? "delivery";
    // The order's market prices its lines (MARKETS-DESIGN D5), as the order
    // records it: the shipping country when a physical line ships (a pickup
    // ships nothing), else the billed country. Segment lists need the buyer,
    // whom a staff quote does not know yet: left for later.
    const marketSignals: CheckoutMarketSignals = {
        shippingCountryCode: chosenKind === "pickup" ? null : submittedCountry,
        billingCountryCode: data.billingCountryCode ?? null,
        // A pickup ships nothing: the backup market, as the order is placed in.
        pickup: chosenKind === "pickup",
    };
    // A kit already on the order changes as a whole (an amendment), never one item of it.
    if (retainedLines) assertKitsAmendedWhole(data.items, retainedLines);
    const buyerRead = orderBuyerRead(options.presence);
    // A kit is sold as its items, here as at checkout.
    const { items: inputItems, resolved: resolvedItems } = await expandAdminOrderKits(
        db, data.items, await resolveAdminOrderItemInventory(db, data.items, marketSignals, buyerRead), marketSignals, currency.priceIncrementMinor, retainedLines, buyerRead,
    );
    // The country of that market, for the apps' hooks: priced, hooked and placed in one market.
    const marketCountry = normalizeMarketCountry(checkoutMarketCountry(
        resolvedItems.map((item) => ({ productId: item.productId, variantId: item.variantId })),
        resolvedItems.map((item) => ({ id: item.productId, isGiftCard: item.isGiftCard })),
        resolvedItems.map((item) => ({ id: item.variantId, fulfillmentKind: item.fulfillmentKind })),
        { ...marketSignals, placing: true },
    ));
    const plan = resolveCheckoutFulfilment(resolvedItems.map((item) => ({
        fulfillmentKind: item.fulfillmentKind,
        isGiftCard: item.isGiftCard,
    })), chosenKind);
    if (!plan.ok) {
        throw new ValidationError(plan.issue === "delivery_method_required"
            ? "This order has no delivery method, so it can't take items that ship. Create a new order for them."
            : "Add at least one sellable item.");
    }
    // Downloads and gift cards are handed over once the order is paid
    // (automatic fulfilment of a settled order). An invoice, or an order paid
    // as it is placed, gets paid before that; cash on delivery is
    // collected at a door they never reach: the one line rule
    // (`allowsCashOnDelivery`) refuses cash, and names each such line.
    // Staff orders take the platform's own methods (cash, invoice, recorded payment): their kind is their id's.
    const cashRefused = !paymentMethodFits(orderPaymentKind(data.paymentMethod ?? COD_PAYMENT_METHOD), plan.allowsCashOnDelivery);
    const unavailable: AdminOrderSkuIssue[] = [];
    plan.lineTypes.forEach((type, index) => {
        if (cashRefused && isAutoFulfillmentType(type)) {
            addAdminOrderSkuIssue(unavailable, resolvedItems[index]!, index, "fulfilment_unavailable",
                type === "gift_card"
                    ? "A gift card is sent once it's paid, so it can't be cash on delivery. Choose Mark as paid or Invoice."
                    : "A download is sent once it's paid, so it can't be cash on delivery. Choose Mark as paid or Invoice.");
        }
    });
    if (unavailable.length > 0) throwAdminOrderSkuIssues(unavailable);

    let address: PreparedManualOrderQuote["address"] = null;
    let locationNames: PreparedManualOrderQuote["locationNames"] = { cityName: null, zoneName: null, areaName: null };
    if (plan.requiresShipping && inDeliveryHierarchy) {
        if (!submittedAddress || !submittedLocationNames) {
            throw new ValidationError("Choose the delivery city and thana, or a pickup method.");
        }
        address = submittedAddress;
        locationNames = submittedLocationNames;
    }
    const shippingCountryCode = plan.requiresShipping ? submittedCountry : null;

    const lineProperties = resolveManualOrderLineProperties(
        resolvedItems.map((item, index) => {
            const submitted = inputItems[index] as { orderItemId?: string | null; unitPriceMinor?: number; purchaseOptions?: readonly string[] | null } | undefined;
            const override = submitted?.unitPriceMinor;
            if (override !== undefined && !isIncrementMultipleMinor(override, currency.priceIncrementMinor)) {
                throw new ValidationError(priceIncrementMessage(currency.code, currency.priceIncrementMinor), {
                    issues: [{ index: requestRow(item, index), field: "unitPriceMinor", code: "price_increment", path: ["items", requestRow(item, index), "unitPriceMinor"], message: priceIncrementMessage(currency.code, currency.priceIncrementMinor) }],
                });
            }
            return {
                ...item,
                orderItemId: submitted?.orderItemId ?? null,
                purchaseOptions: submitted?.purchaseOptions ?? null,
                // A price set by hand replaces the catalogue price (resolvePrice) for this line.
                catalogUnitPriceMinor: override ?? item.catalogUnitPriceMinor,
                unitPriceMinor: override ?? item.catalogUnitPriceMinor,
            };
        }),
        retainedLines,
        currency.code !== store.code ? currency.code : null,
        options.apps?.purchaseOptions,
        options.apps?.lineInputs,
        options.placedAt,
    );
    const trackedItems: PreparedManualOrderLine[] = resolvedItems.map((item, index) => ({
        ...item,
        ...lineProperties[index]!,
        // A kit's item names its kit on the order line, as checkout freezes it.
        ...(item.bundle ? { properties: serializeOrderLineProperties([...readOrderLineProperties(lineProperties[index]!.properties), lineBundleProperty(item.bundle)]) } : {}),
        fulfillmentType: plan.lineTypes[index]!,
    }));
    if (options.refusesShortStock) {
        const asked = new Map<string, number>();
        for (const item of trackedItems) asked.set(item.variantId, (asked.get(item.variantId) ?? 0) + item.quantity);
        const short: AdminOrderSkuIssue[] = [];
        trackedItems.forEach((item, index) => {
            if (item.inventoryTracked && asked.get(item.variantId)! > item.freeUnits) {
                addAdminOrderSkuIssue(short, item, index, "quantity_unavailable", item.freeUnits > 0 ? `Only ${item.freeUnits} available.` : "Out of stock.");
            }
        });
        if (short.length > 0) throwAdminOrderSkuIssues(short);
    }
    const outOfRange = trackedItems.findIndex((item) => !isLineAmountInRange(item.unitPriceMinor, item.quantity));
    if (outOfRange >= 0) {
        throw new ValidationError("That line comes to more than one order can hold. Lower its quantity.", {
            issues: [{ index: requestRow(trackedItems[outOfRange]!, outOfRange), code: "quantity_unavailable", path: ["items", requestRow(trackedItems[outOfRange]!, outOfRange), "quantity"], message: "That line comes to more than one order can hold. Lower its quantity." }],
        });
    }
    // The store's own price of delivery: its options at the address, the chosen one's or none yet.
    const storeRates = data.shippingMinor === "store" && plan.deliveryMethodKind ? await storeDeliveryOptions(db, {
        destination: shippingCountryCode ? {
            countryCode: shippingCountryCode, ...(address ?? {}), adminArea: data.shippingAdminArea ?? null, postalCode: data.shippingPostalCode ?? null,
        } : null,
        cityName: locationNames.cityName,
        lines: trackedItems.map((item) => ({ ...item, physical: item.fulfillmentKind === "physical" && !item.isGiftCard })),
        currency: { code: currency.code, decimalPlaces: currency.decimalPlaces, priceIncrementMinor: currency.priceIncrementMinor },
        cod: (data.paymentMethod ?? COD_PAYMENT_METHOD) === COD_PAYMENT_METHOD,
    }, options.calculatedRates) : undefined;
    const storeRate = deliveryMethod && storeRates?.find((rate) => rate.rateId === deliveryMethod.id);
    if (storeRates && deliveryMethod && !storeRate) throw deliveryOptionRefused(storeRates);
    const money = calculateManualOrderMoney(
        trackedItems,
        data.shippingMinor === "store" ? storeRate?.amountMinor ?? 0 : onStoreIncrementMinor(data.shippingMinor, currency),
        onStoreIncrementMinor(data.discountMinor ?? 0, currency),
        currency,
    );
    const allocationLineIds = trackedItems.map((item, index) =>
        buildStorefrontTaxAllocationLineId(index, item.variantId),
    );
    // The staff discount, then the apps (injected `apps`), then tax. No app: no read, no call.
    const appInput: ManualOrderAppInput = {
        ...(options.channel ? { channel: options.channel } : {}),
        ...(options.salesChannelId ? { salesChannelId: options.salesChannelId } : {}),
        currency: { code: currency.code, decimalPlaces: currency.decimalPlaces, priceIncrementMinor: currency.priceIncrementMinor },
        lines: manualOrderAppLines(trackedItems, allocationLineIds),
        manualDiscountMinor: money.discountAmountMinor,
        shippingMinor: money.shippingAmountMinor,
        // A method picked for an order with nothing physical is not used.
        deliveryMethod: deliveryMethod && plan.deliveryMethodKind ? { ...deliveryMethod, ...(storeRate ? { feeMinor: storeRate.baseAmountMinor } : {}) } : null,
        ...(storeRates ? { storeRates } : {}),
        requiresShipping: plan.requiresShipping,
        shippingCountryCode,
        marketCountry,
        address,
        shippingAdminArea: data.shippingAdminArea ?? null,
        shippingPostalCode: data.shippingPostalCode ?? null,
        locationNames,
        paymentMethod: data.paymentMethod ?? "cod",
        // The apps' answers staff gave: their functions check them, as at checkout.
        ...(data.attributes && Object.keys(data.attributes).length > 0 ? { attributes: data.attributes } : {}),
    };
    const appPricing = options.apps ? await options.apps.price(appInput) : withoutApps(appInput);
    // The taxed address: the shipping address; for an order that ships
    // nothing, its billing address when staff gave one; else (pickup, or no
    // billing address) where the store ships from.
    const billingLocation = taxAddressSource({
        deliveryKind: plan.requiresShipping ? "delivery" : plan.deliveryMethodKind === "pickup" ? "pickup" : null,
        hasBillingAddress: Boolean(data.billingCountryCode?.trim()),
    }) === "billing" ? billingTaxLocation(data) : null;
    const taxQuote = await calculateStorefrontTaxQuote(db, {
        destination: {
            city: address?.city ?? null,
            zone: address?.zone ?? null,
            area: address?.area ?? null,
            ...locationNames,
            ...(shippingCountryCode ? {
                countryCode: shippingCountryCode,
                adminArea: data.shippingAdminArea ?? null,
                postalCode: data.shippingPostalCode ?? null,
            } : {}),
            ...(billingLocation ? {
                countryCode: billingLocation.countryCode,
                adminArea: billingLocation.adminArea,
                postalCode: billingLocation.postalCode,
            } : {}),
        },
        ...(billingLocation ? { addressSource: "billing" as const } : {}),
        lines: manualOrderTaxLines(trackedItems, allocationLineIds),
        shippingMinor: appPricing.shippingMinor,
        // An amendment keeps the charges the order was placed with; a new order has its apps'.
        charges: options.retainedCharges ?? appPricing.charges,
        // Tax follows every discount: the staff discount and the apps'.
        ...(appPricing.discountAllocation
            ? { promotionDiscountAllocation: appPricing.discountAllocation }
            : { discountMinor: money.discountAmountMinor }),
        currency: {
            code: currency.code,
            decimalPlaces: currency.decimalPlaces,
            priceIncrementMinor: currency.priceIncrementMinor,
        },
        customer: options.taxCustomer !== undefined ? options.taxCustomer : await readManualOrderTaxCustomer(db, data.customerId),
    }, undefined, { apps: options.appProviders });
    // Cash on delivery collects cash amounts (whole taka in BDT): a total it
    // cannot collect exactly is refused here, so the quote, the create and
    // the amendment all say so before anything commits. An invoice is paid
    // by transfer, to the exact amount.
    const deliveryOpen = storeRates !== undefined && !deliveryMethod;
    if ((data.paymentMethod ?? "cod") === COD_PAYMENT_METHOD && !deliveryOpen) {
        const cashIssue = BUILT_IN_PAYMENT_PROVIDERS.amountIssue(COD_PAYMENT_METHOD, taxQuote.totalMinor, currency.code);
        if (cashIssue) throw new ValidationError(cashIssue, { reason: CASH_ON_DELIVERY_AMOUNT_REASON });
    }

    return {
        currency,
        locationNames,
        shippingCountryCode,
        address,
        trackedItems,
        inputItems,
        allocationLineIds,
        taxQuote,
        quote: projectManualOrderQuote(taxQuote, trackedItems, appPricing.appDiscounts),
        requiresShipping: plan.requiresShipping,
        deliveryMethodKind: plan.deliveryMethodKind,
        deliveryMethod: deliveryMethod && appPricing.deliveryMethod?.id === deliveryMethod.id
            ? { ...deliveryMethod, name: appPricing.deliveryMethod.name, feeMinor: appPricing.deliveryMethod.feeMinor, ...(storeRate?.service ? { rateService: storeRate.service } : {}) }
            : deliveryMethod,
        deliveryWaived: storeRate ? appPricing.storeRates?.find((rate) => rate.rateId === storeRate.rateId)?.waived ?? storeRate.waived : null,
        deliveryOptions: deliveryOpen ? appPricing.storeRates ?? storeRates : null,
        manualDiscountMinor: money.discountAmountMinor,
        appDiscounts: appPricing.appDiscounts,
        appObjectCommits: appPricing.appObjectCommits ?? [],
    };
}

export async function quoteManualOrder(
    db: Database,
    data: QuoteManualOrderInput,
    options: Pick<ManualOrderQuoteOptions, "apps" | "appProviders"> = {},
): Promise<ManualOrderQuote> {
    return (await prepareManualOrderQuote(db, data, undefined, undefined, { apps: options.apps, appProviders: options.appProviders, refusesShortStock: true })).quote;
}

interface AdminOrderSkuIssue {
    index: number;
    productId: string;
    variantId: string | null;
    code: AdminOrderSkuIssueCode;
    message: string;
    /** On a kit's line: the item SKU the issue is about. */
    componentVariantId?: string;
}

function throwAdminOrderSkuIssues(issues: AdminOrderSkuIssue[]): never {
    throw new ValidationError("Some manual order items need attention.", { itemIssues: issues });
}

function addAdminOrderSkuIssue(
    issues: AdminOrderSkuIssue[],
    item: AdminOrderSkuItem,
    index: number,
    code: AdminOrderSkuIssueCode,
    message: string,
) {
    // A kit's item speaks for the line staff added: the kit's, naming the item.
    const kit = item.kitLine;
    issues.push(kit
        ? { index: kit.index, productId: kit.productId, variantId: kit.variantId, code, message, componentVariantId: item.variantId ?? undefined }
        : { index: requestRow(item, index), productId: item.productId, variantId: item.variantId ?? null, code, message });
}

function assertAdminOrderItemsUseSkus(items: AdminOrderSkuItem[]) {
    const issues: AdminOrderSkuIssue[] = [];
    items.forEach((item, index) => {
        if (!item.variantId) {
            addAdminOrderSkuIssue(
                issues,
                item,
                index,
                "sku_required",
                "Select a product SKU before saving the order.",
            );
        }
    });

    if (issues.length > 0) {
        throwAdminOrderSkuIssues(issues);
    }
}

/**
 * A staff order's kits sold as their items, the way checkout sells them: each
 * kit line becomes its components (quantity × kits), each charged its exact
 * share of the kit's price (`kitPrice`; a price staff set by hand on the kit
 * line is the kit's price; an item whose share does not divide is two lines,
 * its heavier units one step dearer) and naming its kit under an id no other
 * bundle of the order holds. One more read, only when the order holds a kit.
 * A kit with an item that can't be sold or with buyer inputs is refused, with
 * its reason, on the kit's line.
 */
async function expandAdminOrderKits<T extends QuoteManualOrderInput["items"][number]>(
    db: Database,
    items: readonly T[],
    resolved: Array<AdminOrderItemWithInventory<T>>,
    market: CheckoutMarketSignals,
    priceIncrementMinor: number,
    /** The order's kept lines (an amendment): their bundle ids are taken. */
    retainedLines?: ReadonlyMap<string, RetainedManualOrderLine>,
    buyerRead?: CartBuyerRead,
): Promise<{ items: T[]; resolved: Array<AdminOrderItemWithInventory<T>> }> {
    if (!resolved.some((item) => item.kitComponents)) return { items: [...items], resolved };
    const issues: AdminOrderSkuIssue[] = [];
    const componentInputs: Array<{ kitIndex: number; perKit: number; input: T }> = [];
    resolved.forEach((item, index) => {
        if (!item.kitComponents) return;
        const asked = items[index] as T & { properties?: unknown; orderItemId?: string | null };
        if (asked.orderItemId) {
            addAdminOrderSkuIssue(issues, item, index, "product_unavailable", "This line is a kit, which is sold as its items. Remove it and add the kit again.");
            return;
        }
        if (Array.isArray(asked.properties) && asked.properties.length > 0) {
            addAdminOrderSkuIssue(issues, item, index, "properties_invalid", "A kit takes no buyer inputs on a staff order. Send it without them.");
            return;
        }
        const gone = item.kitComponents.find((component) => component.productId === null);
        if (gone) {
            issues.push({ index, productId: item.productId, variantId: item.variantId, code: "product_unavailable", componentVariantId: gone.variantId,
                message: "One of this kit's items is no longer sold. Fix the kit on its product first." });
            return;
        }
        const kitLine: AdminOrderKitLine = { index, productId: item.productId, variantId: item.variantId };
        for (const component of item.kitComponents) {
            componentInputs.push({
                kitIndex: index,
                perKit: component.quantity,
                input: { productId: component.productId!, variantId: component.variantId, quantity: (item.quantity ?? 1) * component.quantity, kitLine } as unknown as T,
            });
        }
    });
    if (issues.length > 0) throwAdminOrderSkuIssues(issues);
    const parts = await resolveAdminOrderItemInventory(db, componentInputs.map((part) => part.input), market, buyerRead);
    // Bundle ids the order already holds (an amendment keeps its kits' lines): a new kit never shares one.
    const taken = new Set([...(retainedLines?.values() ?? [])].flatMap((line) => frozenBundleIds(line.properties)));
    const outItems: T[] = [];
    const outResolved: Array<AdminOrderItemWithInventory<T>> = [];
    resolved.forEach((item, index) => {
        if (!item.kitComponents) {
            outItems.push({ ...items[index]!, row: index } as T);
            outResolved.push({ ...item, row: index });
            return;
        }
        const members = componentInputs.flatMap((part, position) => (part.kitIndex === index ? [{ ...part, resolved: parts[position]! }] : []));
        const problem = members.find((member) => member.resolved.isGiftCard || member.resolved.kitComponents);
        if (problem) {
            addAdminOrderSkuIssue(issues, problem.resolved, index, "product_unavailable", "One of this kit's items can't be part of a kit (a gift card or another kit). Fix the kit on its product first.");
            return;
        }
        const handPrice = (items[index] as { unitPriceMinor?: number }).unitPriceMinor;
        const price = kitPrice(handPrice ?? item.catalogUnitPriceMinor,
            members.map((member) => ({ unitPriceMinor: member.resolved.catalogUnitPriceMinor, quantity: member.perKit })), priceIncrementMinor);
        const units = item.quantity ?? 1;
        let ordinal = index;
        while (taken.has(`kit:${ordinal}:${item.variantId}`)) ordinal += 1;
        const id = `kit:${ordinal}:${item.variantId}`;
        taken.add(id);
        const title = item.variantLabel ? `${item.productName} (${item.variantLabel})` : item.productName;
        // Each item's lines: its units at its share, and its heavier units (one step more) when the share does not divide.
        const lines = members.flatMap((member, position) => {
            const heavy = price.componentHeavyUnits[position]!;
            const light = price.componentUnitPricesMinor[position]!;
            return [
                { member, perUnit: member.perKit - heavy, unitPriceMinor: light },
                ...(heavy > 0 ? [{ member, perUnit: heavy, unitPriceMinor: light + price.stepMinor }] : []),
            ].filter((line) => line.perUnit > 0);
        });
        const fewest = Math.min(...lines.map((line) => line.perUnit));
        const anchor = lines.findIndex((line) => line.perUnit === fewest);
        lines.forEach((line, position) => {
            outItems.push({ ...line.member.input, quantity: units * line.perUnit } as T);
            outResolved.push({
                ...line.member.resolved,
                quantity: units * line.perUnit,
                catalogUnitPriceMinor: line.unitPriceMinor,
                bundle: {
                    id, title, kind: "kit", parent: { variantId: item.variantId, productId: item.productId },
                    anchor: position === anchor, units, perUnit: line.perUnit,
                },
                kitBuyerTitle: item.words ? buyerLineTitle(item.words) : null,
            });
        });
    });
    if (issues.length > 0) throwAdminOrderSkuIssues(issues);
    // A kit counts as its items' lines, an item at two prices as two.
    if (outItems.length > MAX_ORDER_LINE_ITEMS) {
        const index = resolved.map((item) => Boolean(item.kitComponents)).lastIndexOf(true);
        addAdminOrderSkuIssue(issues, resolved[index]!, index, "product_unavailable",
            `A kit is sold as its items, and this order would have ${outItems.length} lines. Keep it to ${MAX_ORDER_LINE_ITEMS} or fewer.`);
        throwAdminOrderSkuIssues(issues);
    }
    return { items: outItems, resolved: outResolved };
}

/** A kit's lines can't be amended one item at a time: the line would keep a share of a kit it no longer matches. */
export const KIT_AMENDED_IN_PART_REASON = "kit_amended_in_part";

/**
 * An amendment changes a kit already on the order as a whole: every one of its
 * lines kept at the same number of kits (its quantity per kit times them), or
 * every one removed. Anything else is refused, naming the kit's lines.
 */
function assertKitsAmendedWhole(
    items: ReadonlyArray<{ orderItemId?: string | null; quantity?: number }>,
    retainedLines: ReadonlyMap<string, RetainedManualOrderLine>,
): void {
    const asked = new Map(items.flatMap((item) => (item.orderItemId ? [[item.orderItemId, item.quantity ?? 1] as const] : [])));
    const kits = new Map<string, Array<{ orderItemId: string; perUnit: number; title: string }>>();
    // Every line that names a kit is guarded, by the units per kit it was frozen with (never skipped).
    for (const [orderItemId, line] of retainedLines) {
        const kit = frozenKitBundle(line.properties);
        if (!kit) continue;
        kits.set(kit.id, [...(kits.get(kit.id) ?? []), { orderItemId, perUnit: kit.perUnit, title: kit.title }]);
    }
    for (const lines of kits.values()) {
        const kept = lines.map((line) => asked.get(line.orderItemId));
        if (kept.every((quantity) => quantity === undefined)) continue;
        const units = kept.map((quantity, position) => (quantity === undefined ? Number.NaN : quantity / lines[position]!.perUnit));
        if (units.every((count) => Number.isInteger(count) && count === units[0] && count > 0)) continue;
        throw new ValidationError(`${lines[0]!.title} is a kit: change the quantity of all its items together, in whole kits, or remove all of them.`, {
            reason: KIT_AMENDED_IN_PART_REASON,
            orderItemIds: lines.map((line) => line.orderItemId),
        });
    }
}

/** A kit's frozen membership on an order line (`_bundle`, kind kit): its id, title and units per kit; null otherwise. */
function frozenKitBundle(properties: string | null | undefined): { id: string; title: string; perUnit: number } | null {
    if (!properties) return null;
    try {
        const entries = JSON.parse(properties) as unknown;
        if (!Array.isArray(entries)) return null;
        for (const entry of entries as Array<{ key?: unknown; value?: unknown; bundle?: { id?: unknown; kind?: unknown; perUnit?: unknown } }>) {
            const bundle = entry?.key === LINE_BUNDLE_PROPERTY_KEY ? entry.bundle : undefined;
            if (bundle?.kind === "kit" && typeof bundle.id === "string" && typeof bundle.perUnit === "number" && Number.isSafeInteger(bundle.perUnit) && bundle.perUnit > 0) {
                return { id: bundle.id, title: typeof entry.value === "string" ? entry.value : "This kit", perUnit: bundle.perUnit };
            }
        }
    } catch {
        return null;
    }
    return null;
}

/** The bundle id frozen on an order line (`_bundle`), if any. */
function frozenBundleIds(properties: string | null | undefined): string[] {
    if (!properties) return [];
    try {
        const entries = JSON.parse(properties) as unknown;
        if (!Array.isArray(entries)) return [];
        return entries.flatMap((entry) => {
            const bundle = (entry as { key?: unknown; bundle?: { id?: unknown } })?.key === LINE_BUNDLE_PROPERTY_KEY ? (entry as { bundle?: { id?: unknown } }).bundle : undefined;
            return typeof bundle?.id === "string" ? [bundle.id] : [];
        });
    } catch {
        return [];
    }
}

export async function resolveAdminOrderItemInventory<T extends AdminOrderSkuItem>(
    db: Database,
    items: T[],
    /** The order's market prices the lines (MARKETS-DESIGN D5); absent: base prices. */
    market?: CheckoutMarketSignals,
    /** The names an amended order's buyer reads, beside the merchant's. */
    buyerRead?: CartBuyerRead,
): Promise<Array<AdminOrderItemWithInventory<T>>> {
    assertAdminOrderItemsUseSkus(items);

    const variantIds = [...new Set(items.map((item) => item.variantId).filter((id): id is string => Boolean(id)))];
    if (variantIds.length === 0) return [];

    const { optionLabel: variantLabel, ...optionValues } = cartVariantOptionsSql(buyerRead, sql`${productVariants.id}`);
    const rows = await db
        .select({
            id: productVariants.id,
            productId: productVariants.productId,
            trackInventory: productVariants.trackInventory,
            stock: productVariants.stock,
            reservedStock: productVariants.reservedStock,
            imageId: productVariants.imageId,
            productName: products.name,
            ...cartProductTranslationsSql(buyerRead, sql`${products.id}`),
            productDiscountType: products.discountType,
            productDiscountBps: products.discountBps,
            productDiscountAmountMinor: products.discountAmountMinor,
            storeCurrencyCode: storeCurrencyCodeSql(),
            storePriceIncrementMinor: storePriceIncrementSql(),
            variantPriceMinor: productVariants.priceMinor,
            variantDiscountType: productVariants.discountType,
            variantDiscountBps: productVariants.discountBps,
            variantDiscountAmountMinor: productVariants.discountAmountMinor,
            taxClassId: sql<string | null>`coalesce(${productVariants.taxClassId}, ${products.taxClassId})`,
            variantLabel,
            ...optionValues,
            variantDeletedAt: productVariants.deletedAt,
            // A kit's components (null for any other SKU): the order sells it as them.
            kitComponents: kitComponentsSql(sql`${productVariants.id}`),
            productActive: products.isActive,
            productDeletedAt: products.deletedAt,
            fulfillmentKind: productVariants.fulfillmentKind,
            isGiftCard: products.isGiftCard,
            customizationSchema: products.customizationSchema,
            productAppFlags: appFlagsSql("product", sql`${products.id}`),
            variantAppFlags: appFlagsSql("variant", sql`${productVariants.id}`),
            // The markets' pricing and the SKU's list prices, in the read it already makes.
            pricingMatrix: marketPricingMatrixSql(),
            listPrices: checkoutListPricesSql(),
        })
        .from(productVariants)
        .innerJoin(products, eq(products.id, productVariants.productId))
        .where(inArray(productVariants.id, variantIds));

    const skuByVariantId = new Map(rows.map((row) => [row.id, row]));
    const named = translateCartRows(
        buyerRead,
        rows.map((row) => ({ id: row.productId, name: row.productName, translations: row.translations })),
        rows.map((row) => ({ ...row, optionLabel: row.variantLabel })),
    );
    const buyerNames = new Map(named.productRows.map((row) => [row.id, row.buyerName ?? row.name]));
    const labels = new Map(named.variantRows.map((row) => [row.id, row]));
    const storeCurrency = storeCurrencyFromSql(rows[0]?.storeCurrencyCode, rows[0]?.storePriceIncrementMinor);
    const [mediaByProduct, marketScope] = await Promise.all([
        loadProductMediaProjections(db, [...new Set(rows.map((row) => row.productId))]),
        market
            ? resolveCheckoutPriceScope(db, {
                items: items.flatMap((item) => item.variantId ? [{ productId: item.productId, variantId: item.variantId }] : []),
                productRows: rows.map((row) => ({ id: row.productId, isGiftCard: row.isGiftCard === true, pricingMatrix: row.pricingMatrix })),
                variantRows: rows.map((row) => ({ id: row.id, fulfillmentKind: row.fulfillmentKind, listPrices: row.listPrices })),
                currency: { code: storeCurrency.code, incrementMinor: storeCurrency.priceIncrementMinor },
                signals: { ...market, placing: true },
            })
            : Promise.resolve(null),
    ]);
    // A staff order is in the shop currency (Shopify's draft-order default): a
    // market that sells in its own currency prices only buyer checkouts, so
    // its lines take base prices here (MARKETS-DESIGN step 6).
    const priceScope = marketScope && marketScope.money.currencyCode !== storeCurrency.code ? null : marketScope;
    const quantityByVariant = new Map<string, number>();
    for (const item of items) {
        if (item.variantId) quantityByVariant.set(item.variantId, (quantityByVariant.get(item.variantId) ?? 0) + (item.quantity ?? 1));
    }
    const issues: AdminOrderSkuIssue[] = [];
    const resolvedItems: Array<AdminOrderItemWithInventory<T>> = [];

    items.forEach((item, index) => {
        const variantId = item.variantId!;
        const sku = skuByVariantId.get(variantId);
        if (!sku) {
            addAdminOrderSkuIssue(
                issues,
                item,
                index,
                "variant_unavailable",
                "Selected SKU is no longer available.",
            );
            return;
        }
        if (sku.productId !== item.productId) {
            addAdminOrderSkuIssue(
                issues,
                item,
                index,
                "variant_mismatch",
                "Selected SKU does not belong to this product.",
            );
            return;
        }
        if (sku.variantDeletedAt) {
            addAdminOrderSkuIssue(
                issues,
                item,
                index,
                "variant_unavailable",
                "Selected SKU has been deleted.",
            );
            return;
        }
        if (!sku.productActive || sku.productDeletedAt) {
            addAdminOrderSkuIssue(
                issues,
                item,
                index,
                "product_unavailable",
                "Selected product is not active.",
            );
            return;
        }

        const variantHasDiscount =
            (sku.variantDiscountType === "percentage" && sku.variantDiscountBps > 0)
            || (sku.variantDiscountType === "flat" && sku.variantDiscountAmountMinor > 0);
        const { priceIncrementMinor } = storeCurrencyFromSql(sku.storeCurrencyCode, sku.storePriceIncrementMinor);
        const baseUnitPriceMinor = variantHasDiscount
            ? discountedPriceMinor(
                sku.variantPriceMinor,
                sku.variantDiscountType,
                sku.variantDiscountBps,
                sku.variantDiscountAmountMinor,
                priceIncrementMinor,
            )
            : discountedPriceMinor(
                sku.variantPriceMinor,
                sku.productDiscountType,
                sku.productDiscountBps,
                sku.productDiscountAmountMinor,
                priceIncrementMinor,
            );
        // The order's market: its lists and FX (`resolvePrice`), else this base price.
        const catalogUnitPriceMinor = priceScope?.market
            ? resolveCheckoutSkuPrice(
                priceScope,
                { priceMinor: sku.variantPriceMinor, effectiveMinor: baseUnitPriceMinor },
                parseMarketListPrices(sku.listPrices),
                quantityByVariant.get(variantId) ?? 1,
            ).amountMinor
            : baseUnitPriceMinor;

        resolvedItems.push({
            ...item,
            variantId,
            inventoryTracked: sku.trackInventory,
            freeUnits: sku.stock - sku.reservedStock,
            productName: sku.productName,
            variantLabel: labels.get(variantId)?.optionLabel ?? null,
            ...(buyerRead ? { words: { name: buyerNames.get(sku.productId) ?? sku.productName, options: labels.get(variantId)?.options ?? [] } } : {}),
            productImageMediaId: resolveSkuImageRepresentation(
                mediaByProduct.get(sku.productId) ?? [],
                sku.imageId,
            )?.mediaId ?? null,
            taxClassId: sku.taxClassId,
            catalogUnitPriceMinor,
            fulfillmentKind: isFulfillmentKind(sku.fulfillmentKind) ? sku.fulfillmentKind : "physical",
            isGiftCard: sku.isGiftCard === true,
            customizationSchema: sku.customizationSchema,
            appFlags: { product: sku.productAppFlags ?? null, variant: sku.variantAppFlags ?? null },
            kitComponents: parseKitComponents(sku.kitComponents),
        });
    });

    if (issues.length > 0) {
        throwAdminOrderSkuIssues(issues);
    }

    return resolvedItems;
}
