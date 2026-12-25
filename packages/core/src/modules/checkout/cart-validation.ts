import type { Database } from "@scalius/database/client";
import { ValidationError } from "@scalius/core/errors";
import { withGiftCardRecipientFields } from "@scalius/shared/gift-card-recipient";
import { BACKUP_MARKET_ID, DEFAULT_SHIPPING_PROFILE_ID, products, productVariants } from "@scalius/database/schema";
import { DEFAULT_CURRENCY, getDecimalPlaces, normalizeSupportedCurrencyCode } from "@scalius/shared/currency";
import { resolvePriceIncrementMinor } from "@scalius/shared/currency-policy";
import { discountedPriceMinor, fromMinor, toMinor } from "@scalius/shared/money";
import { addOnFoldLabel, addOnTotals, lineAddOnsOf, type AddOnFolding } from "@scalius/shared/add-on-folding";
import type { AddOnTotals } from "@scalius/shared/add-on-totals";
import { isLineAmountInRange, MAX_ORDER_LINES } from "@scalius/shared/order-limits";
import { lineAdjustmentProperty, mapCustomizationPrices, NO_PROPERTIES_HASH } from "@scalius/shared/line-properties";
import { isForeignPresentment, shopPresentment, type PresentmentMoney } from "@scalius/shared/presentment";
import { normalizeMarketCountry } from "@scalius/shared/markets";
import { and, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import { ONLINE_STORE_CHANNEL_ID } from "@scalius/shared/sales-channels";
import {
    isFulfillmentKind,
    allowsCashOnDelivery,
    paymentMethodFits,
    resolveLineFulfillmentType,
    type FulfillmentKind,
    type FulfillmentType,
} from "@scalius/shared/fulfilment";
import {
    normalizeLinePurchaseOptions,
    parseStoredCustomizationSchema,
    resolveLineProperties,
    withAppLineInputs,
    appLineInputApplies,
    parseAppLineInputFlags,
    type AppLineInputs,
    type BundleParent,
    type CanonicalLineProperty,
    type ResolvedLineProperty,
} from "@scalius/shared/line-properties";
import {
  channelOnHandSql,
  loadProductMediaProjections,
  productPublishedToChannelSql,
  type ProductBundleRow,
  productBundleTiersByProduct,
  kitComponentProblem,
  kitComponentsSql,
  kitPrice,
  parseKitComponents,
  digitalDeliverableSql,
  type KitItem,
  type ProductMediaProjection,
  resolveSkuImageRepresentation,
  selectActiveProductBundleRows,
  variantOptionLabelSql,
} from "../products";
import { hasFulfiller } from "../fulfilment";
import { BUILT_IN_PAYMENT_PROVIDERS, type PaymentProviders } from "../payments";
import { giftCardLineRecipientIssue } from "../gift-cards";
import { licenceKeyStockSql } from "../inventory";
import { appFlagsSql } from "../../utils/app-flags";
import { shippingWeightGrams, type ShippingLine } from "../delivery/browser";
import { bundleGroupPricing } from "@scalius/shared/product-bundles";
import { resolvePrice, storeAmountMinor, type AppLinePrice, type ResolvedPriceSource, type StoreAmountConversion } from "@scalius/shared/market-pricing";
import { addOnChargeMinor, addOnUnavailable, bundleAnchors, reportAddOnCharge, resolveCartWithAppLinePrices, type AddOnReport, type AppLineAddOn, type AppLinePricer } from "./app-line-prices";
import { expandCartKits, type CartTransformer, type TransformedCart } from "./cart-transform";
import { cartKitItems, cartProductTranslationsSql, cartVariantOptionValuesSql, translateCartRows, type CartBuyerRead } from "./kit-items";
import {
    checkoutListPricesSql,
    marketPricingMatrixSql,
    parseMarketListPrices,
    resolveCheckoutPriceScope,
    resolveCheckoutSkuPrice,
    type CheckoutMarketSignals,
    type CheckoutMarketAuthority,
    type CheckoutPriceScope,
} from "../price-lists";
import {
    GIFT_CARD_MAX_QUANTITY_PER_LINE,
    GIFT_CARD_MAX_UNITS_PER_ORDER,
    isGiftCardLineQuantityAllowed,
    isGiftCardOrderUnitsAllowed,
} from "@scalius/shared/gift-card-tender";

export type StorefrontCartIssueCode =
    | "product_unavailable"
    | "variant_required"
    | "variant_unavailable"
    | "variant_mismatch"
    | "quantity_unavailable"
    | "price_changed"
    /** A required buyer input (engraving, fit…) is missing. */
    | "properties_required"
    /** A buyer input is unknown, too long, or not one of the choices. */
    | "properties_invalid"
    /**
     * A choice that needs the buyer's agreement (an app's "No protection")
     * was not agreed to at the words shown now: never agreed, or agreed to
     * words since changed. The buyer reads them and agrees again.
     */
    | "confirmation_required"
    /**
     * An app line input that needs a decision (`decision`) has no answer on
     * the line: a buyer's checkout is refused until the line answers it
     * (`undecidedLineIssues`). The cart check never raises it.
     */
    | "decision_required"
    /** The store cannot hand this kind of item over yet (e.g. digital before Wave B). */
    | "fulfilment_unavailable"
    /**
     * A purchase option of the line is not offered by any active app
     * (`checkout.purchaseOptions`), or the line names two of one app.
     */
    | "purchase_option_unavailable";

export type StorefrontCartIssueAction =
    | "remove"
    | "select_variant"
    | "reduce_quantity"
    | "refresh_item"
    /** Open the product page to fill or fix its buyer inputs. */
    | "edit_properties";

export interface StorefrontCartValidationItem {
    cartKey?: string | null;
    productId: string;
    variantId: string;
    quantity: number;
    /** The unit price the buyer saw: base plus surcharges. */
    price?: number;
    productName?: string | null;
    variantLabel?: string | null;
    /** Buyer inputs `[{ key, value }]`; resolved against the product's schema. */
    properties?: unknown;
    /**
     * The purchase options the buyer chose (`<app id>.<key>`, active apps'
     * `checkout.purchaseOptions`), at most one per app; absent or empty: a
     * one-time purchase. Part of the line's identity; checked here (ids, one per app).
     */
    purchaseOptions?: readonly string[] | null;
    /**
     * Set by `cart.transform` (cart-transform.ts): the bundle the line
     * belongs to (an expanded line's components, merged lines) and the
     * buyer's line it came from. Never taken from a request.
     */
    bundle?: CartLineBundle | null;
    sourceIndex?: number;
}

/** The bundle a line belongs to on the order (`cart.transform`). */
export interface CartLineBundle {
    /** Stable within the cart: the buyer line's tax allocation line id. */
    id: string;
    title: string;
    kind: "expand" | "merge";
    /**
     * An expanded bundle's units: the buyer line's quantity, so each
     * component holds `quantity / units` per bundle unit. An app's add-on on
     * an expanded bundle is one fee per bundle unit
     * (`resolveAppLineAdjustments`). Absent on merged lines, which keep their
     * own quantities, prices and add-ons.
     */
    units?: number;
    /**
     * An expanded bundle's buyer inputs: the buyer's line's, resolved against
     * the bundle SKU (the product's own and the apps' line inputs). They are
     * the bundle's as a whole: functions see them on each component, an
     * app's add-on for them is one fee per bundle unit, and the order
     * freezes them once, on the bundle's anchor line.
     */
    properties?: ResolvedLineProperty[];
    /** Their identity form, for the buyer's line key. */
    canonicalProperties?: CanonicalLineProperty[];
    /** The app line inputs that apply to the bundle SKU (`lineInputs` of the buyer's line). */
    lineInputs?: string[];
    /** The SKU and product the buyer chose, sold as its components; absent on merged lines. */
    parent?: BundleParent;
    /**
     * A kit's (products/kits.ts): its price for one kit in the cart's
     * currency and how many components it has. Each of its lines is charged
     * its exact share of that price (`kitPrice`); quantity tiers never count
     * its lines.
     */
    kit?: {
        unitPriceMinor: number;
        components: number;
        /** What priced the kit SKU, and its price in the store's currency: an app reads the kit as one line. */
        priceSource?: ResolvedPriceSource;
        storeUnitPriceMinor?: number;
    };
    /**
     * A kit item's units that cost one step more than the rest (`kitPrice`
     * `componentHeavyUnits`): the item's second line. Absent on its first.
     */
    kitPart?: "heavy";
}

export interface StorefrontCartItemIssue {
    index: number;
    cartKey?: string | null;
    productId: string;
    variantId: string | null;
    code: StorefrontCartIssueCode;
    action: StorefrontCartIssueAction;
    message: string;
    productName: string | null;
    variantLabel: string | null;
    requestedQuantity: number;
    /** On a stock issue: the units left for this line, after the lines before it. */
    availableQuantity?: number;
    /** On a stock issue: other lines of this cart hold units of the SKU, so it is not simply sold out. */
    heldInCart?: boolean;
    submittedPrice?: number;
    currentPrice?: number;
    /** The buyer input a PROPERTIES_* issue is about, when it is one field. */
    propertyKey?: string | null;
    /**
     * On a bundle line (a kit, an app's expanded bundle): the component SKU
     * the issue is about (out of stock, no longer sold), so the buyer or an
     * agent knows which part stops the bundle.
     */
    componentVariantId?: string | null;
}

export interface StorefrontCartValidatedItem {
    weightGrams?: number | null;
    index: number;
    cartKey?: string | null;
    productId: string;
    variantId: string;
    quantity: number;
    /** base + surcharges: what one unit costs. */
    unitPriceMinor: number;
    /** The product/variant price after its own sale; surcharges excluded. */
    baseUnitPriceMinor: number;
    /**
     * The item (price and surcharges, before add-ons) in the store's own
     * currency: the amount checkout's one conversion turns into this line's
     * price. FX and base prices: the catalogue price; a price list in the
     * store's currency: its price; a list in another currency, which has no
     * store amount: the SKU's catalogue price. Equal to `baseUnitPriceMinor +
     * propertiesPriceMinor` in the store's currency without a market
     * adjustment. Absent on lines priced elsewhere (staff quotes).
     */
    storeUnitPriceMinor?: number;
    /** What priced `baseUnitPriceMinor` (`resolvePrice()`; `app`: `cart.line_prices`). */
    priceSource: ResolvedPriceSource;
    /** `cart.transform`: the bundle this line belongs to; null for a plain line. */
    bundle: CartLineBundle | null;
    /** The buyer's line this came from (`index` unless the cart was transformed). */
    sourceIndex: number;
    propertiesPriceMinor: number;
    /** Labelled snapshot entries frozen on the order line. */
    properties: ResolvedLineProperty[];
    /**
     * Apps' add-ons to each unit (`cart.line_prices` adjustments), in
     * `unitPriceMinor`; frozen on the order line after its buyer inputs.
     * Never buyer inputs: no identity, never sent back. Absent: none.
     */
    adjustments?: ResolvedLineProperty[];
    /** Their sum per unit (0 or absent: none). */
    adjustmentsMinor?: number;
    /** Identity form for the cart line key and the quote fingerprint. */
    canonicalProperties: CanonicalLineProperty[];
    /**
     * The active apps' line inputs that apply to this line (`<app id>.<key>`,
     * by `appLineInputApplies` on its product and SKU), answered or not: what
     * the cart draws and edits on the line. Empty for a gift card.
     */
    lineInputs?: string[];
    /**
     * The line's purchase options and their titles (active apps'
     * declarations, at most one per app, sorted by id); absent: a one-time
     * purchase. Core prices nothing for them: the owning apps' functions do.
     * Each is frozen on the order line as a `_purchase_option` entry.
     */
    purchaseOptions?: Array<{ id: string; title: string }>;
    fulfillmentKind: FulfillmentKind;
    isGiftCard: boolean;
    productName: string;
    variantLabel: string | null;
    /** The line's shipping profile ships free: its share of delivery is nothing (and only its own). */
    freeDelivery: boolean;
    /** The product's shipping profile; null: the default profile. */
    shippingProfileId?: string | null;
    /** Grams per unit delivery pricing uses: the SKU's weight, else its profile's or the store's default, else 0. */
    shippingWeightGrams?: number;
    inventoryTracked: boolean;
    availableQuantity: number | null;
    taxClassId: string | null;
    /** Actual image/poster Media asset selected by the authoritative SKU resolver. */
    productImageMediaId: string | null;
    /** Derived presentation URL; never a video URL and never trusted for checkout facts. */
    productImage: string | null;
    /**
     * This line's share of its product's quantity-bundle saving, from the
     * catalog prices (see `resolveCartBundleSavings`); a kit's lines take
     * none (their price is their share of the kit's). Checkout applies it as
     * a line discount next to promotions, capped at what they leave. Absent
     * means no bundle applies.
     */
    bundleDiscountMinor?: number;
    /**
     * A kit SKU's components (a first pass only): checkout sells the line as
     * them (`expandCartKits`, `cart.transform`); never on an order line.
     */
    kitComponents?: Array<{ variantId: string; productId: string; quantity: number }>;
    /**
     * A kit's items as the buyer reads them (`cartKitItems`), when the cart
     * check asked (`buyerRead`): on the kit's first pass line, then on the
     * buyer's kit line. Never on an order line.
     */
    kitItems?: KitItem[];
}

/** A product whose cart quantity reached one of its bundle tiers. */
export interface StorefrontCartBundleSaving {
    productId: string;
    /** The tier's quantity ("3 for ..."). */
    quantity: number;
    discountType: "percentage" | "fixed_price";
    label: string | null;
    savingMinor: number;
}

export interface StorefrontCartValidationResult {
    /**
     * The currency every amount here is in (the market's, MARKETS-DESIGN step
     * 6) and how shop-currency amounts convert into it; checkout prices the
     * whole order with it.
     */
    money: PresentmentMoney;
    /** Resolved once with line pricing, then reused by every checkout app hook. */
    marketContext?: { id: string; country: string | null };
    /** Internal authority retained when apps replace the original SKUs. */
    marketAuthority?: CheckoutMarketAuthority;
    valid: boolean;
    issues: StorefrontCartItemIssue[];
    items: StorefrontCartValidatedItem[];
    /** At catalog prices: bundle savings and promotions are discounts on top. */
    subtotalMinor: number;
    hasFreeDeliveryProduct: boolean;
    /** Products whose quantity reached a bundle tier; absent means none. */
    bundles?: StorefrontCartBundleSaving[];
    /**
     * The signed-in buyer's segments that priced the cart (its market's live
     * segment price lists on these SKUs, `resolveCheckoutPriceScope`), sorted;
     * absent: none. What app functions see as `cart.customer.segmentIds`.
     */
    pricingSegmentIds?: string[];
    /**
     * Set when `cart.transform` rewrote the buyer's lines: `items` and
     * `issues` are then the rewritten lines' (what checkout orders), and
     * `presentTransformedCart` gives the buyer's view.
     */
    transform?: TransformedCart;
}

const STOREFRONT_CART_VALIDATION_RESULT_PROOF = Symbol("scalius.storefrontCartValidationResult");

function markTrustedStorefrontCartValidationResult(
    result: StorefrontCartValidationResult,
): StorefrontCartValidationResult {
    Object.defineProperty(result, STOREFRONT_CART_VALIDATION_RESULT_PROOF, {
        value: true,
        enumerable: false,
    });
    return result;
}

export function isTrustedStorefrontCartValidationResult(
    result: StorefrontCartValidationResult | undefined,
): result is StorefrontCartValidationResult {
    return Boolean(result && Reflect.get(result, STOREFRONT_CART_VALIDATION_RESULT_PROOF) === true);
}

type InventoryPool = "regular" | "preorder" | "backorder";

export interface StorefrontCartProductRow {
    id: string;
    name: string;
    /** Its app flags (`appFlagsSql`): what its app line inputs follow; absent or null: none. */
    appFlags?: string | null;
    /** Every active market's pricing (`marketPricingMatrixSql`), the same on every row. */
    pricingMatrix?: string | null;
    selectedDeliveryKind?: string | null;
    isActive: boolean;
    priceMinor: number;
    discountBps: number;
    discountType: string | null;
    discountAmountMinor: number;
    /** The product's shipping profile ships free (`products.free_delivery`, its profile's mirror). */
    freeDelivery: boolean;
    /** Null: the default profile. */
    shippingProfileId?: string | null;
    /** Grams an unweighed SKU of the product weighs (its profile's, else the store's); null: none set. */
    defaultWeightGrams?: number | null;
    taxClassId: string | null;
    isGiftCard: boolean;
    /** Raw `products.customization_schema`; parsed and validated per line. */
    customizationSchema: string | null;
    /** A buyer's cart check in a presence: its translations (`productTranslationRowsSql`); absent otherwise. */
    translations?: string | null;
}

export interface StorefrontCartVariantRow {
    /** Its app flags (`appFlagsSql`), over its product's; absent or null: none. */
    appFlags?: string | null;
    weight?: number | null;
    id: string;
    productId: string;
    optionCombinationKey: string | null;
    optionLabel: string | null;
    stock: number;
    reservedStock: number;
    preorderStock: number;
    isDefault: boolean;
    trackInventory: boolean;
    allowPreorder: boolean;
    allowBackorder: boolean;
    backorderLimit: number;
    priceMinor: number;
    discountBps: number;
    discountType: string | null;
    discountAmountMinor: number;
    taxClassId: string | null;
    imageId: string | null;
    fulfillmentKind: string;
    /** A digital SKU has something to deliver (a ready file or available keys); false for other kinds. */
    digitalDeliverable: boolean;
    /** A digital SKU with a ready licence-key pool: its unused keys (it sells no more); null otherwise. */
    digitalKeys?: number | null;
    /** Its active list prices in every market (`checkoutListPricesSql`); null without any. */
    listPrices?: string | null;
    /** A kit's components (`kitComponentsSql`); null for a SKU that is not a kit. */
    kitComponents?: string | null;
    /** A buyer's cart check in a presence, a cart SKU: its option values (`variantOptionValuesSql`); absent otherwise. */
    optionValues?: string | null;
}

function variantLabel(variant: Pick<StorefrontCartVariantRow, "isDefault" | "optionLabel"> | undefined): string | null {
    if (!variant || variant.isDefault) return null;
    return variant.optionLabel;
}

function hasCustomerOption(variant: Pick<StorefrontCartVariantRow, "optionCombinationKey">): boolean {
    return Boolean(variant.optionCombinationKey?.trim());
}

function isSimpleDefaultSku(variant: Pick<StorefrontCartVariantRow, "isDefault">): boolean {
    return variant.isDefault === true;
}

function isPersistedVariantId(value: unknown): value is string {
    return typeof value === "string" && value.trim() !== "" && value.trim() !== "default";
}

function displayProductName(item: StorefrontCartValidationItem, product?: StorefrontCartProductRow): string | null {
    return product?.name ?? item.productName ?? null;
}

function displayVariantLabel(item: StorefrontCartValidationItem, variant?: StorefrontCartVariantRow): string | null {
    if (variant?.isDefault) return null;
    return variantLabel(variant) ?? item.variantLabel ?? null;
}

/**
 * A unit's catalogue price: the SKU's own discount wins, otherwise the
 * product discount applies to the SKU price; then, in a market that prices
 * its own way, `resolvePrice()` (MARKETS-DESIGN D5: sale, segment and market
 * lists, then FX) at the quantity of this SKU in the cart (quantity breaks).
 */
function calculateUnitPrice(
    product: StorefrontCartProductRow,
    variant: StorefrontCartVariantRow,
    priceIncrementMinor: number,
    priceScope: CheckoutPriceScope | null,
    quantity: number,
    app: AppLinePrice | null,
): { amountMinor: number; source: ResolvedPriceSource; effectiveMinor: number } {
    const variantHasDiscount =
        (variant.discountType === "percentage" && variant.discountBps > 0) ||
        (variant.discountType === "flat" && variant.discountAmountMinor > 0);
    const discount = variantHasDiscount ? variant : product;
    const effectiveMinor = discountedPriceMinor(
        variant.priceMinor,
        discount.discountType,
        discount.discountBps,
        discount.discountAmountMinor,
        priceIncrementMinor,
    );
    if (!priceScope?.market) {
        if (!app) return { amountMinor: effectiveMinor, source: "base", effectiveMinor };
        const resolved = resolvePrice({
            base: { priceMinor: variant.priceMinor, effectiveMinor },
            prices: [],
            fx: null,
            incrementMinor: priceScope?.incrementMinor ?? priceIncrementMinor,
            app,
        });
        return { amountMinor: resolved.amountMinor, source: resolved.source, effectiveMinor };
    }
    const resolved = resolveCheckoutSkuPrice(
        priceScope,
        { priceMinor: variant.priceMinor, effectiveMinor },
        parseMarketListPrices(variant.listPrices),
        quantity,
        app,
    );
    return { amountMinor: resolved.amountMinor, source: resolved.source, effectiveMinor };
}

function availableForVariant(variant: StorefrontCartVariantRow, pool: InventoryPool): number {
    if (!variant.trackInventory) {
        return Number.POSITIVE_INFINITY;
    }

    if (pool === "preorder") {
        return variant.allowPreorder ? Math.max(0, variant.preorderStock) : 0;
    }

    if (pool === "backorder") {
        if (!variant.allowBackorder) return 0;
        return variant.backorderLimit > 0
            ? Math.max(0, variant.backorderLimit - variant.reservedStock)
            : Number.POSITIVE_INFINITY;
    }

    // Licence keys are a key-delivered SKU's stock: never sell more than they stand behind.
    const onHand = typeof variant.digitalKeys === "number" ? Math.min(variant.stock, variant.digitalKeys) : variant.stock;
    return Math.max(0, onHand - variant.reservedStock);
}

interface LineStock {
    /** Units left for the line once the lines before it have theirs. */
    left: number;
    /** Fewer than the line (its whole bundle) asks for. */
    short: boolean;
    /** Lines before it hold units of the same SKU. */
    heldInCart: boolean;
}

/**
 * Stock is per SKU, not per line: the same SKU with different buyer inputs, or
 * inside a kit beside itself, is several lines drawing on one availability
 * (P5). It is given out in cart order, a bundle's lines together, so only the
 * line that goes over is refused and it takes nothing from the ones after it.
 */
function shareStock(items: readonly StorefrontCartValidationItem[], availableOf: (variantId: string) => number): LineStock[] {
    const taken = new Map<string, number>();
    const byBuyerLine = new Map<number, number[]>();
    items.forEach((item, index) => {
        const line = item.sourceIndex ?? index;
        byBuyerLine.set(line, [...(byBuyerLine.get(line) ?? []), index]);
    });
    const shares: LineStock[] = [];
    for (const positions of byBuyerLine.values()) {
        const wanted = new Map<string, number>();
        for (const position of positions) {
            const { variantId, quantity } = items[position]!;
            wanted.set(variantId, (wanted.get(variantId) ?? 0) + quantity);
        }
        for (const position of positions) {
            const { variantId } = items[position]!;
            const left = Math.max(0, availableOf(variantId) - (taken.get(variantId) ?? 0));
            shares[position] = { left, short: left < wanted.get(variantId)!, heldInCart: taken.has(variantId) };
        }
        if (positions.some((position) => shares[position]!.short)) continue;
        for (const [variantId, quantity] of wanted) taken.set(variantId, (taken.get(variantId) ?? 0) + quantity);
    }
    return shares;
}

function addIssue(
    issues: StorefrontCartItemIssue[],
    item: StorefrontCartValidationItem,
    index: number,
    issue: Omit<StorefrontCartItemIssue, "index" | "cartKey" | "productId" | "variantId" | "requestedQuantity">,
): void {
    issues.push({
        index,
        cartKey: item.cartKey ?? null,
        productId: item.productId,
        variantId: isPersistedVariantId(item.variantId) ? item.variantId : null,
        requestedQuantity: item.quantity,
        ...issue,
    });
}

/**
 * The ids of a cart's products and of its kits' components' products (a
 * `SELECT <id>`): a kit line is sold as its components, so the statements
 * that read the cart read them too, with no round trip of their own.
 */
export function cartProductIdsSql(productIds: readonly string[], variantIds: readonly string[]): SQL {
    return sql`SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify([...new Set(productIds)])})
        UNION SELECT kit_component_sku.product_id FROM variant_components AS kit_component
        JOIN product_variants AS kit_component_sku ON kit_component_sku.id = kit_component.component_variant_id
        WHERE kit_component.kit_variant_id IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify([...new Set(variantIds)])}))`;
}

/** The ids of a cart's SKUs and of its kits' components (a `SELECT <id>`). */
export function cartVariantIdsSql(variantIds: readonly string[]): SQL {
    const variantIdSet = JSON.stringify([...new Set(variantIds)]);
    return sql`SELECT CAST(value AS TEXT) FROM json_each(${variantIdSet})
        UNION SELECT kit_component.component_variant_id FROM variant_components AS kit_component
        WHERE kit_component.kit_variant_id IN (SELECT CAST(value AS TEXT) FROM json_each(${variantIdSet}))`;
}

/**
 * The cart's products, only those published to the order's sales channel
 * (MARKETS-DESIGN D6): a product the channel does not sell is unavailable.
 * With the cart's SKUs, its kits' components' products too.
 */
export function selectStorefrontCartProductRows(
    db: Database,
    productIds: readonly string[],
    salesChannelId: string = ONLINE_STORE_CHANNEL_ID,
    shippingMethodId?: string | null,
    variantIds: readonly string[] = [],
    /** A buyer's cart check in a presence: each product's translations ride its row (`translateCartRows`). */
    buyerRead?: CartBuyerRead,
) {
    return db
        .select({
            id: products.id,
            name: products.name,
            ...cartProductTranslationsSql(buyerRead, sql`${products.id}`),
            isActive: products.isActive,
            priceMinor: products.priceMinor,
            discountBps: products.discountBps,
            discountType: products.discountType,
            discountAmountMinor: products.discountAmountMinor,
            freeDelivery: products.freeDelivery,
            shippingProfileId: products.shippingProfileId,
            // What an unweighed SKU weighs: its profile's default weight, else
            // the default profile's (same statement; NULL without either).
            defaultWeightGrams: sql<number | null>`(SELECT coalesce(own_profile.default_weight_grams, store_profile.default_weight_grams)
                FROM shipping_profiles AS store_profile
                LEFT JOIN shipping_profiles AS own_profile ON own_profile.id = "products"."shipping_profile_id"
                WHERE store_profile.id = ${DEFAULT_SHIPPING_PROFILE_ID})`,
            taxClassId: products.taxClassId,
            isGiftCard: products.isGiftCard,
            customizationSchema: products.customizationSchema,
            // The app flags its app line inputs follow (`appLineInputApplies`).
            appFlags: appFlagsSql("product", sql`${products.id}`),
            // Every active market's pricing, in a statement checkout already runs.
            pricingMatrix: marketPricingMatrixSql(),
            // A pickup has no shipping-country market, even if an old address remains.
            ...(shippingMethodId ? { selectedDeliveryKind: sql<string | null>`(SELECT kind FROM shipping_methods WHERE id = ${shippingMethodId} AND is_active = 1 AND deleted_at IS NULL)` } : {}),
        })
        .from(products)
        .where(
            and(
                sql`${products.id} IN (${cartProductIdsSql(productIds, variantIds)})`,
                // Filters, not indexes: the id set drives (no D1 statistics; an
                // is_active/deleted_at index walk reads every live product).
                sql`+${products.isActive} = 1`,
                sql`+${products.deletedAt} IS NULL`,
                productPublishedToChannelSql(sql`${products.id}`, salesChannelId),
            ),
        );
}

/**
 * The cart's SKUs and its kits' components; `stock` is what the order's
 * channel sells (its linked locations' on-hand).
 */
export function selectStorefrontCartVariantRows(
    db: Database,
    productIds: readonly string[],
    variantIds: readonly string[],
    salesChannelId: string = ONLINE_STORE_CHANNEL_ID,
    /** A buyer's cart check: its kits' components carry their option values, and in a presence its SKUs theirs (`translateCartRows`). */
    buyerRead?: CartBuyerRead,
) {
    return db
        .select({
            id: productVariants.id,
            weight: productVariants.weight,
            productId: productVariants.productId,
            optionCombinationKey: productVariants.optionCombinationKey,
            optionLabel: variantOptionLabelSql(productVariants.id),
            stock: channelOnHandSql({ id: sql`${productVariants.id}`, stock: sql`${productVariants.stock}` }, salesChannelId).mapWith(Number),
            reservedStock: productVariants.reservedStock,
            preorderStock: productVariants.preorderStock,
            isDefault: productVariants.isDefault,
            trackInventory: productVariants.trackInventory,
            allowPreorder: productVariants.allowPreorder,
            allowBackorder: productVariants.allowBackorder,
            backorderLimit: productVariants.backorderLimit,
            priceMinor: productVariants.priceMinor,
            discountBps: productVariants.discountBps,
            discountType: productVariants.discountType,
            discountAmountMinor: productVariants.discountAmountMinor,
            taxClassId: productVariants.taxClassId,
            imageId: productVariants.imageId,
            fulfillmentKind: productVariants.fulfillmentKind,
            // Digital readiness in the same read (no round trip); only digital SKUs pay for the check.
            digitalDeliverable: sql<boolean>`CASE WHEN ${productVariants.fulfillmentKind} = 'digital' THEN ${digitalDeliverableSql(productVariants.id)} ELSE 0 END`
                .mapWith((value) => Number(value) === 1),
            // A key-delivered SKU sells at most its unused keys (null for every other SKU).
            digitalKeys: sql<number | null>`CASE WHEN ${productVariants.fulfillmentKind} = 'digital' THEN ${licenceKeyStockSql(productVariants.id)} ELSE NULL END`
                .mapWith((value) => (value === null || value === undefined ? null : Number(value))),
            // Its list prices in every market (null without any): no extra statement.
            listPrices: checkoutListPricesSql(),
            // The app flags its app line inputs follow, over its product's (`appLineInputApplies`).
            appFlags: appFlagsSql("variant", sql`${productVariants.id}`),
            // A kit's components (null for any other SKU): checkout sells the line as them.
            kitComponents: kitComponentsSql(sql`${productVariants.id}`, buyerRead !== undefined),
            ...cartVariantOptionValuesSql(buyerRead, sql`${productVariants.id}`, variantIds),
        })
        .from(productVariants)
        // One id set (the cart's SKUs and its products' live SKUs), read by
        // primary key: an OR of two IN sets is an index union on SQLite but a
        // sequential scan of every SKU on PostgreSQL.
        .where(and(
            sql`${productVariants.id} IN (
                ${cartVariantIdsSql(variantIds)}
                UNION ALL
                SELECT product_sku."id" FROM "product_variants" AS product_sku
                WHERE product_sku."product_id" IN (${cartProductIdsSql(productIds, variantIds)})
                  AND product_sku."deleted_at" IS NULL
            )`,
            isNull(productVariants.deletedAt),
        ));
}

export function resolveStorefrontCartValidationFromRows(
    items: StorefrontCartValidationItem[],
    options: {
        inventoryPool?: string | null;
        currencyCode?: string | null;
        /** The store's price increment (`PricingCurrency`); absent, the currency's default. */
        priceIncrementMinor?: number | null;
        /** The market that prices the cart (`resolveCheckoutPriceScope`); absent: base prices. */
        priceScope?: CheckoutPriceScope | null;
        /** `cart.line_prices` answers by line index (app-line-prices.ts). */
        appPrices?: ReadonlyMap<number, AppLinePrice>;
        /** `cart.line_prices` add-ons by line index, bounded, as answered: charged here, rounded once (`addOnChargeMinor`). */
        appAdjustments?: ReadonlyMap<number, AppLineAddOn[]>;
        /** Tells an app's log when an add-on is charged other than it answered (`reportAddOnCharge`). */
        reportAddOn?: AddOnReport;
        /** `cart.line_prices` prices of kit SKUs (a kit is one line to apps), by bundle id. */
        kitPrices?: ReadonlyMap<string, AppLinePrice>;
        /** Kit items whose lines must be laid out again to match the kit's split (`priceKitLines`). */
        onKitSplits?: (splits: KitLineSplit[]) => void;
        /** A buyer's cart check: a kit line carries its items as the buyer reads them (`kitItems`). */
        buyerRead?: CartBuyerRead;
        /** The product rows' translations (`translateCartRows`): a kit item's options in the presence's language. */
        translationChains?: ReturnType<typeof translateCartRows>["chains"];
        /** The purchase options the active apps declare, id → title (`checkoutPurchaseOptions`); absent: none. */
        purchaseOptions?: ReadonlyMap<string, string>;
        /** The active apps' line inputs (`checkoutLineInputs`): resolved with the product's own inputs. Absent: none. */
        lineInputs?: readonly AppLineInputs[];
        /**
         * Skip the submitted-price check: the first pass of an app-priced
         * cart, whose final prices are not known yet (never a final answer).
         */
        deferSubmittedPriceCheck?: boolean;
        /**
         * The final pass of a cart whose kits were expanded: a kit line still
         * here (one that could not be expanded) is refused, never sold as itself.
         */
        refuseKitLines?: boolean;
        /** Kits (bundle ids) whose lines, laid out at their prices, would take the cart past the line limit: refused. */
        kitsPastLimit?: ReadonlySet<string>;
    },
    productRows: readonly StorefrontCartProductRow[],
    variantRows: readonly StorefrontCartVariantRow[],
    mediaByProduct: ReadonlyMap<string, ProductMediaProjection[]>,
    /** The products' active bundle tiers (`selectActiveProductBundleRows`). */
    bundleRows: readonly ProductBundleRow[] = [],
): StorefrontCartValidationResult {
    // API callers pass the normalized merchant setting. Direct Core callers
    // intentionally retain the historical BDT checkout authority fallback.
    const shopCurrencyCode = normalizeSupportedCurrencyCode(options.currencyCode) ?? DEFAULT_CURRENCY.code;
    const shopIncrementMinor = resolvePriceIncrementMinor(shopCurrencyCode, options.priceIncrementMinor);
    // The cart's currency is its market's (MARKETS-DESIGN step 6): catalogue
    // prices, surcharges and bundle prices are in it.
    const money = options.priceScope?.money ?? shopPresentment({
        code: shopCurrencyCode,
        decimalPlaces: getDecimalPlaces(shopCurrencyCode),
        priceIncrementMinor: shopIncrementMinor,
    });
    const marketAuthority = options.priceScope ? { market: options.priceScope.market, country: options.priceScope.country ?? null, atSeconds: options.priceScope.atSeconds } : undefined;
    const marketContext = options.priceScope ? { id: options.priceScope.market?.id ?? BACKUP_MARKET_ID, country: options.priceScope.country ?? null } : undefined;
    const decimalPlaces = money.decimalPlaces;
    const priceIncrementMinor = money.incrementMinor;
    // Every store amount converts once, under its policy (rules/money/store-amounts-convert-once.md).
    const conversion: StoreAmountConversion = { money, fx: options.priceScope?.market?.fx ?? null };
    const storeAmountsConvert = isForeignPresentment(money) || conversion.fx !== null;
    const presentSurcharge = (shopMinor: number) => storeAmountMinor(shopMinor, conversion, "add_on");

    if (items.length === 0) {
        return markTrustedStorefrontCartValidationResult({
            money,
            ...(marketContext ? { marketContext, marketAuthority } : {}),
            valid: true,
            issues: [],
            items: [],
            subtotalMinor: 0,
            hasFreeDeliveryProduct: false,
        });
    }

    const malformedVariantIssues: StorefrontCartItemIssue[] = [];
    items.forEach((item, index) => {
        if (isPersistedVariantId(item.variantId)) return;
        const productName = displayProductName(item);
        addIssue(malformedVariantIssues, item, index, {
            code: "variant_required",
            action: "select_variant",
            message: `${productName ?? "This item"} needs a saved option selection before checkout.`,
            productName,
            variantLabel: displayVariantLabel(item),
        });
    });
    if (malformedVariantIssues.length > 0) {
        return markTrustedStorefrontCartValidationResult({
            money,
            ...(marketContext ? { marketContext, marketAuthority } : {}),
            valid: false,
            issues: malformedVariantIssues,
            items: [],
            subtotalMinor: 0,
            hasFreeDeliveryProduct: false,
        });
    }

    const pool = options.inventoryPool === "preorder" || options.inventoryPool === "backorder"
        ? options.inventoryPool
        : "regular";

    const productMap = new Map(productRows.map((product) => [product.id, product]));
    const variantsByProduct = new Map<string, StorefrontCartVariantRow[]>();
    const variantMap = new Map<string, StorefrontCartVariantRow>();
    const persistedVariantRows = variantRows
        .filter((variant) => isPersistedVariantId(variant.id));
    for (const variant of persistedVariantRows) {
        variantMap.set(variant.id, variant);
        const productVariantsForProduct = variantsByProduct.get(variant.productId) ?? [];
        productVariantsForProduct.push(variant);
        variantsByProduct.set(variant.productId, productVariantsForProduct);
    }

    const issues: StorefrontCartItemIssue[] = [];
    const validatedItems: StorefrontCartValidatedItem[] = [];
    let subtotalMinor = 0;
    // A bundle's add-ons wait on its anchor until every line of the bundle is priced.
    const bundleAnchors: Array<{
        validated: StorefrontCartValidatedItem;
        item: StorefrontCartValidationItem;
        index: number;
        addOns: AppLineAddOn[];
        submittedPriceMinor: number | undefined;
        productName: string;
        variantLabel: string | null;
    }> = [];
    let hasFreeDeliveryProduct = false;
    // A quantity price counts the SKU's units over the whole cart.
    const requestedByVariant = new Map<string, number>();
    for (const item of items) {
        requestedByVariant.set(item.variantId, (requestedByVariant.get(item.variantId) ?? 0) + item.quantity);
    }
    const stock = shareStock(items, (variantId) => {
        const variant = variantMap.get(variantId);
        // A kit holds no stock of its own: its components' lines are checked.
        return variant && !parseKitComponents(variant.kitComponents) ? availableForVariant(variant, pool) : Number.POSITIVE_INFINITY;
    });
    // Gift-card units requested by the lines before this one (the per-order cap).
    let giftCardUnitsBefore = 0;

    items.forEach((item, index) => {
        const product = productMap.get(item.productId);
        const productName = displayProductName(item, product);

        if (!product) {
            addIssue(issues, item, index, {
                code: "product_unavailable",
                action: "remove",
                message: `${productName ?? "This item"} is no longer available.`,
                productName,
                variantLabel: displayVariantLabel(item),
            });
            return;
        }

        const productVariantsForProduct = variantsByProduct.get(product.id) ?? [];
        const nonDefaultVariants = productVariantsForProduct.filter((variant) =>
            !variant.isDefault
        );
        const hasCustomerOptions = nonDefaultVariants.length > 0;
        const hasInvalidNoOptionSku = nonDefaultVariants.some(
            (variant) => !hasCustomerOption(variant)
        );
        const hasConsistentCustomerOptions = hasCustomerOptions && !hasInvalidNoOptionSku;
        const requestedVariant = variantMap.get(item.variantId);
        const requestedVariantLabel = displayVariantLabel(item, requestedVariant);

        if (!requestedVariant) {
            addIssue(issues, item, index, {
                code: "variant_unavailable",
                action: "remove",
                message: `${product.name}${requestedVariantLabel ? ` (${requestedVariantLabel})` : ""} is no longer available.`,
                productName: product.name,
                variantLabel: requestedVariantLabel,
            });
            return;
        }

        if (requestedVariant.productId !== product.id) {
            addIssue(issues, item, index, {
                code: "variant_mismatch",
                action: "remove",
                message: `${product.name} has changed. Please remove it and add the option again.`,
                productName: product.name,
                variantLabel: requestedVariantLabel,
            });
            return;
        }

        const buyerResolvableVariants = hasConsistentCustomerOptions
            ? nonDefaultVariants.filter(hasCustomerOption)
            : productVariantsForProduct.length === 1 && isSimpleDefaultSku(productVariantsForProduct[0]!)
                ? productVariantsForProduct
                : [];
        if (!buyerResolvableVariants.some((variant) => variant.id === requestedVariant.id)) {
            const hasInvalidOptionTopology = hasInvalidNoOptionSku;
            addIssue(issues, item, index, {
                code: hasCustomerOptions && !hasInvalidOptionTopology ? "variant_required" : "product_unavailable",
                action: hasCustomerOptions && !hasInvalidOptionTopology ? "select_variant" : "remove",
                message: hasCustomerOptions && !hasInvalidOptionTopology
                    ? `${product.name} needs an option selection before checkout.`
                    : `${product.name} is not available for checkout right now.`,
                productName: product.name,
                variantLabel: null,
            });
            return;
        }

        const variant = requestedVariant;
        // A purchase option is an app's offer: one no active app declares is
        // refused, never dropped, and so are two of one app (never chosen between).
        const requestedOptions = normalizeLinePurchaseOptions(item.purchaseOptions);
        const purchaseOptions = requestedOptions.ok
            ? requestedOptions.options.map((id) => ({ id, title: options.purchaseOptions?.get(id) }))
            : [];
        if (!requestedOptions.ok || purchaseOptions.some((option) => option.title === undefined)) {
            const sameApp = !requestedOptions.ok && requestedOptions.reason === "same_app";
            addIssue(issues, item, index, {
                code: "purchase_option_unavailable",
                action: "remove",
                message: sameApp
                    ? `${product.name}${requestedVariantLabel ? ` (${requestedVariantLabel})` : ""} names two ways to buy from one app. Remove it and add it again.`
                    : `${product.name}${requestedVariantLabel ? ` (${requestedVariantLabel})` : ""} can't be bought this way any more. Remove it and add it again.`,
                productName: product.name,
                variantLabel: requestedVariantLabel,
            });
            return;
        }
        // A kit (products/kits.ts) is sold as its components: here only its
        // price and inputs are read; its components carry stock and delivery.
        const kit = parseKitComponents(variant.kitComponents);
        if (kit && (item.bundle || options.refuseKitLines || kit.some((component) => component.productId === null))) {
            const gone = kit.find((component) => component.productId === null);
            addIssue(issues, item, index, {
                code: "product_unavailable",
                action: "remove",
                message: gone
                    ? `${product.name}${requestedVariantLabel ? ` (${requestedVariantLabel})` : ""} can't be bought right now: one of its items is no longer sold.`
                    : `${product.name}${requestedVariantLabel ? ` (${requestedVariantLabel})` : ""} is sold as its items, and they can't be added here: remove a paid option chosen on it, or place it in an order of fewer items (99 at most).`,
                productName: product.name,
                variantLabel: requestedVariantLabel,
                ...(gone ? { componentVariantId: gone.variantId } : {}),
            });
            return;
        }
        if (item.bundle?.kit && options.kitsPastLimit?.has(item.bundle.id)) {
            addIssue(issues, item, index, {
                code: "product_unavailable",
                action: "remove",
                message: `${item.bundle.title} is sold as its items, and they can't be added here: place it in an order of fewer items (${MAX_ORDER_LINES} at most).`,
                productName: product.name,
                variantLabel: requestedVariantLabel,
            });
            return;
        }
        const fulfillmentKind: FulfillmentKind = isFulfillmentKind(variant.fulfillmentKind)
            ? variant.fulfillmentKind
            : "physical";
        const isGiftCard = product.isGiftCard === true;
        // A kit's item is sold only while it can be (the one rule the product page reads too, `kitComponentProblem`):
        // the rows already hold only live, active, published products, so what is left to judge is a gift card.
        if (item.bundle?.kit && kitComponentProblem({ variantLive: true, productActive: product.isActive, productDeleted: false, productPublished: true, productGiftCard: isGiftCard }) !== null) {
            addIssue(issues, item, index, {
                code: "product_unavailable",
                action: "remove",
                message: `${item.bundle.title} can't be sold right now: one of its items can't be part of a kit.`,
                productName: product.name,
                variantLabel: requestedVariantLabel,
            });
            return;
        }
        const knownType: FulfillmentType | null = resolveLineFulfillmentType(
            { fulfillmentKind, isGiftCard },
            null,
        );
        const displayName = `${product.name}${requestedVariantLabel ? ` (${requestedVariantLabel})` : ""}`;
        // A digital line also needs something to deliver; gift cards are generated at issue.
        const deliverable = knownType !== "digital" || variant.digitalDeliverable === true;
        if (!kit && knownType !== null && (!hasFulfiller(knownType) || !deliverable)) {
            addIssue(issues, item, index, {
                code: "fulfilment_unavailable",
                action: "remove",
                message: `${displayName} can't be ordered online right now.`,
                productName: product.name,
                variantLabel: requestedVariantLabel,
            });
            return;
        }

        if (isGiftCard) {
            // One card per unit is issued in one batch: 20 a line, 50 an order (§11.3).
            const unitsBefore = giftCardUnitsBefore;
            giftCardUnitsBefore += item.quantity;
            const orderRoom = Math.max(0, GIFT_CARD_MAX_UNITS_PER_ORDER - unitsBefore);
            const lineAllowed = isGiftCardLineQuantityAllowed(item.quantity);
            if (!lineAllowed || !isGiftCardOrderUnitsAllowed(unitsBefore + item.quantity)) {
                const allowed = Math.min(GIFT_CARD_MAX_QUANTITY_PER_LINE, orderRoom);
                addIssue(issues, item, index, {
                    code: "quantity_unavailable",
                    action: allowed > 0 ? "reduce_quantity" : "remove",
                    message: lineAllowed
                        ? `One order can hold at most ${GIFT_CARD_MAX_UNITS_PER_ORDER} gift cards.`
                        : `You can buy at most ${GIFT_CARD_MAX_QUANTITY_PER_LINE} of ${displayName} at a time.`,
                    productName: product.name,
                    variantLabel: requestedVariantLabel,
                    availableQuantity: allowed,
                });
                return;
            }
        }

        const availableQuantity = kit ? Number.POSITIVE_INFINITY : availableForVariant(variant, pool);
        const requestedForVariant = requestedByVariant.get(variant.id) ?? item.quantity;
        const { left, short, heldInCart } = stock[index]!;
        if (short) {
            addIssue(issues, item, index, {
                code: "quantity_unavailable",
                action: left > 0 ? "reduce_quantity" : "remove",
                message: left > 0
                    ? `Only ${left} ${heldInCart ? "more " : ""}left for ${displayName}${heldInCart ? " beside the rest of your cart" : ""}.`
                    : heldInCart ? `The rest of your cart already holds the last of ${displayName}.` : `${displayName} is out of stock.`,
                productName: product.name,
                variantLabel: requestedVariantLabel,
                availableQuantity: left,
                ...(heldInCart ? { heldInCart } : {}),
            });
            return;
        }

        const storedSchemaRead = parseStoredCustomizationSchema(product.customizationSchema);
        // A gift card also takes the recipient inputs the product page shows;
        // any other line the active apps' line inputs after the product's own.
        const schemaRead = !storedSchemaRead.ok
            ? storedSchemaRead
            : isGiftCard
                ? { ok: true as const, schema: withGiftCardRecipientFields(storedSchemaRead.schema) }
                : {
                    ok: true as const,
                    // An app's input shown on some products or SKUs is part of
                    // this line only where it applies, so one sent elsewhere is refused.
                    schema: withAppLineInputs(storedSchemaRead.schema, options.lineInputs ?? [], (appId, input) => appLineInputApplies(appId, input, {
                        product: parseAppLineInputFlags(product.appFlags),
                        variant: parseAppLineInputFlags(variant.appFlags),
                    })),
                };
        if (!schemaRead.ok) {
            // A malformed stored schema is a product error, never "no inputs".
            addIssue(issues, item, index, {
                code: "product_unavailable",
                action: "remove",
                message: `${product.name} is not available for checkout right now.`,
                productName: product.name,
                variantLabel: requestedVariantLabel,
            });
            return;
        }
        // Surcharges in the cart's currency, under the add-on policy, as the product page shows them.
        const resolvedProperties = resolveLineProperties(
            storeAmountsConvert ? mapCustomizationPrices(schemaRead.schema, presentSurcharge) : schemaRead.schema,
            item.properties,
        );
        if (!resolvedProperties.ok) {
            const field = schemaRead.schema?.fields.find((candidate) => candidate.key === resolvedProperties.key);
            addIssue(issues, item, index, {
                code: resolvedProperties.code,
                action: "edit_properties",
                message: resolvedProperties.code === "properties_required"
                    ? `${displayName} needs "${field?.label ?? "a required detail"}" before checkout.`
                    : resolvedProperties.code === "confirmation_required"
                        ? `The terms for "${field?.label ?? "your choice"}" on ${displayName} changed or were not agreed to. Read them and agree again.`
                        : `Check the details you entered for ${displayName}${field ? ` ("${field.label}")` : ""}.`,
                productName: product.name,
                variantLabel: requestedVariantLabel,
                propertyKey: resolvedProperties.key,
            });
            return;
        }

        if (isGiftCard) {
            // The recipient is where the card is sent: refuse a bad one now,
            // never drop it silently at issue.
            const recipientIssue = giftCardLineRecipientIssue(resolvedProperties.properties);
            if (recipientIssue) {
                addIssue(issues, item, index, {
                    code: "properties_invalid",
                    action: "edit_properties",
                    message: `${displayName}: ${recipientIssue.message}`,
                    productName: product.name,
                    variantLabel: requestedVariantLabel,
                    propertyKey: recipientIssue.propertyKey,
                });
                return;
            }
        }

        // Gift cards are money: an app never prices one.
        const appPrice = isGiftCard ? null : options.appPrices?.get(index) ?? null;
        const { amountMinor: baseUnitPriceMinor, source: priceSource, effectiveMinor: storeCatalogueMinor } = calculateUnitPrice(
            product,
            variant,
            shopIncrementMinor,
            options.priceScope ?? null,
            requestedForVariant,
            appPrice,
        );
        const propertiesPriceMinor = resolvedProperties.propertiesPriceMinor;
        // The item in the store's currency, the amount checkout converts into the line's
        // (`storeUnitPriceMinor`): the catalogue price FX and base prices derive from; a
        // list's own price in the store's currency; in another currency, a list's price has
        // no store amount, so the SKU's catalogue price stands for it. Surcharges as stored.
        const storeSurchargesMinor = storeAmountsConvert && propertiesPriceMinor > 0
            ? (() => { const stored = resolveLineProperties(schemaRead.schema, item.properties); return stored.ok ? stored.propertiesPriceMinor : 0; })()
            : propertiesPriceMinor;
        const priceInStoreCurrency = priceSource === "fx" || priceSource === "base" || isForeignPresentment(money);
        const storeUnitPriceMinor = (priceInStoreCurrency ? storeCatalogueMinor : baseUnitPriceMinor) + storeSurchargesMinor;
        // App add-ons apply after the whole precedence, to whatever priced the line;
        // a share is of the item as priced (price and surcharges), before add-ons and discounts.
        const itemUnitMinor = baseUnitPriceMinor + propertiesPriceMinor;
        const lineAddOns = isGiftCard ? [] : options.appAdjustments?.get(index) ?? [];
        // A bundle's add-on is priced on its anchor after the loop (`priceBundleAddOns`).
        const bundleAddOns = lineAddOns.filter((addOn) => addOn.bundle);
        const adjustments = lineAddOns.filter((addOn) => !addOn.bundle).map((addOn) => {
            // One rounding, to the line's step (the increment on a plain line), as the offers price it.
            const charged = addOnChargeMinor(addOn, itemUnitMinor, 1, conversion);
            reportAddOnCharge(options.reportAddOn, addOn, charged, itemUnitMinor, 1, conversion);
            return lineAdjustmentProperty(addOn.title, charged, addOn.appId, addOn.details);
        });
        const adjustmentsMinor = adjustments.reduce((total, adjustment) => total + adjustment.priceMinor, 0);
        const unitPriceMinor = baseUnitPriceMinor + propertiesPriceMinor + adjustmentsMinor;
        const submittedPriceMinor = typeof item.price === "number"
            ? Number.isFinite(item.price) && item.price >= 0 ? toMinor(item.price, decimalPlaces) : -1
            : undefined;
        if (bundleAddOns.length === 0 && !options.deferSubmittedPriceCheck && submittedPriceMinor !== undefined && submittedPriceMinor !== unitPriceMinor) {
            addIssue(issues, item, index, {
                code: "price_changed",
                action: "refresh_item",
                message: `The price for ${product.name}${requestedVariantLabel ? ` (${requestedVariantLabel})` : ""} changed. Please review the updated cart total.`,
                productName: product.name,
                variantLabel: requestedVariantLabel,
                submittedPrice: item.price,
                currentPrice: fromMinor(unitPriceMinor, decimalPlaces),
            });
            return;
        }

        // A line's amount must stay exact money (a wholesale quantity of an expensive item).
        if (!isLineAmountInRange(unitPriceMinor, item.quantity)) {
            addIssue(issues, item, index, {
                code: "quantity_unavailable",
                action: "reduce_quantity",
                message: `That many of ${displayName} is more than one order can hold.`,
                productName: product.name,
                variantLabel: requestedVariantLabel,
            });
            return;
        }

        const image = resolveSkuImageRepresentation(
            mediaByProduct.get(product.id) ?? [],
            variant.imageId,
        );
        subtotalMinor += unitPriceMinor * item.quantity;
        validatedItems.push({
            index,
            cartKey: item.cartKey ?? null,
            productId: product.id,
            variantId: variant.id,
            quantity: item.quantity,
            unitPriceMinor,
            baseUnitPriceMinor,
            storeUnitPriceMinor,
            priceSource,
            bundle: item.bundle ?? null,
            sourceIndex: item.sourceIndex ?? index,
            propertiesPriceMinor,
            properties: resolvedProperties.properties,
            ...(adjustments.length > 0 ? { adjustments, adjustmentsMinor } : {}),
            canonicalProperties: resolvedProperties.canonical,
            lineInputs: (schemaRead.schema?.fields ?? []).flatMap((field) => (field.appId ? [field.key] : [])),
            ...(purchaseOptions.length > 0 ? { purchaseOptions: purchaseOptions.map((option) => ({ id: option.id, title: option.title! })) } : {}),
            fulfillmentKind,
            isGiftCard,
            productName: product.name,
            variantLabel: requestedVariantLabel,
            weightGrams: variant.weight ?? null,
            freeDelivery: product.freeDelivery,
            shippingProfileId: product.shippingProfileId ?? null,
            shippingWeightGrams: shippingWeightGrams(variant.weight, product.defaultWeightGrams),
            inventoryTracked: variant.trackInventory,
            availableQuantity: Number.isFinite(availableQuantity) ? availableQuantity : null,
            taxClassId: variant.taxClassId ?? product.taxClassId,
            productImageMediaId: image?.mediaId ?? null,
            productImage: image?.url ?? null,
            ...(kit ? { kitComponents: kit.map((component) => ({ variantId: component.variantId, productId: component.productId!, quantity: component.quantity })) } : {}),
            ...(() => {
                // What the buyer reads of the kit's items, from the rows this pass already holds.
                const kitItems = kit && options.buyerRead ? cartKitItems(kit, { products: productMap, variants: variantMap, mediaByProduct, chains: options.translationChains ?? new Map() }) : null;
                return kitItems ? { kitItems } : {};
            })(),
        });
        if (bundleAddOns.length > 0) {
            bundleAnchors.push({
                validated: validatedItems.at(-1)!, item, index, addOns: bundleAddOns, submittedPriceMinor,
                productName: product.name, variantLabel: requestedVariantLabel,
            });
        }
    });

    // A kit's lines: each charged its exact share of the kit's price (`priceKitLines`); lines laid out
    // otherwise than its split are handed back to be laid out and resolved again.
    const kitSplits = priceKitLines(validatedItems, priceIncrementMinor, options.kitPrices);
    if (kitSplits.length > 0) options.onKitSplits?.(kitSplits);
    subtotalMinor = validatedItems.reduce((total, line) => total + line.unitPriceMinor * line.quantity, 0);
    // A bundle's add-ons, once every line of it is priced: one fee per bundle
    // unit (a share of the bundle unit's price: each line's item price times
    // what it holds per unit; a kit's lines' prices are its price), on the
    // anchor at the fee over the anchor's units per bundle unit, the fee
    // rounded once to the step that divides (`addOnChargeMinor`): never refused for it.
    for (const anchor of bundleAnchors) {
        const lines = validatedItems.filter((line) => line.bundle && line.bundle.id === anchor.validated.bundle?.id);
        const bundleUnitMinor = lines.reduce((total, line) =>
            total + (line.baseUnitPriceMinor + line.propertiesPriceMinor) * (line.quantity / Math.max(1, line.bundle!.units ?? line.quantity)), 0);
        const priced = anchor.addOns.map((addOn) => {
            const perUnit = addOn.bundle!.perUnit;
            const perBundleUnit = addOnChargeMinor(addOn, bundleUnitMinor, perUnit, conversion);
            reportAddOnCharge(options.reportAddOn, addOn, perBundleUnit, bundleUnitMinor, perUnit, conversion);
            const perAnchorUnit = perBundleUnit / perUnit;
            if (!Number.isSafeInteger(perAnchorUnit)) throw addOnUnavailable();
            return lineAdjustmentProperty(addOn.title, perAnchorUnit, addOn.appId, addOn.details);
        });
        const line = anchor.validated;
        const addedMinor = priced.reduce((total, adjustment) => total + adjustment.priceMinor, 0);
        const adjustments = [...(line.adjustments ?? []), ...priced];
        line.adjustments = adjustments;
        line.adjustmentsMinor = (line.adjustmentsMinor ?? 0) + addedMinor;
        line.unitPriceMinor += addedMinor;
        subtotalMinor += addedMinor * line.quantity;
        const changed = !options.deferSubmittedPriceCheck && anchor.submittedPriceMinor !== undefined && anchor.submittedPriceMinor !== line.unitPriceMinor;
        if (changed || !isLineAmountInRange(line.unitPriceMinor, line.quantity)) {
            validatedItems.splice(validatedItems.indexOf(line), 1);
            subtotalMinor -= line.unitPriceMinor * line.quantity;
            addIssue(issues, anchor.item, anchor.index, changed
                ? {
                    code: "price_changed",
                    action: "refresh_item",
                    message: `The price for ${anchor.productName}${anchor.variantLabel ? ` (${anchor.variantLabel})` : ""} changed. Please review the updated cart total.`,
                    productName: anchor.productName,
                    variantLabel: anchor.variantLabel,
                    submittedPrice: anchor.item.price,
                    currentPrice: fromMinor(line.unitPriceMinor, decimalPlaces),
                }
                : {
                    code: "quantity_unavailable",
                    action: "reduce_quantity",
                    message: `That many of ${anchor.productName} is more than one order can hold.`,
                    productName: anchor.productName,
                    variantLabel: anchor.variantLabel,
                });
        }
    }

    // Deprecated: delivery is free for the whole order only when every line
    // that ships is in a free-delivery profile (one free line waives only its own share).
    const shipped = validatedItems.filter((line) => line.fulfillmentKind === "physical" && !line.isGiftCard);
    hasFreeDeliveryProduct = shipped.length > 0 && shipped.every((line) => line.freeDelivery === true);
    const bundles = resolveCartBundleSavings(validatedItems, presentBundleRows(bundleRows, conversion), priceIncrementMinor);

    const pricingSegmentIds = [...(options.priceScope?.segmentIds ?? [])].sort();
    return markTrustedStorefrontCartValidationResult({
        money,
        ...(marketContext ? { marketContext, marketAuthority } : {}),
        valid: issues.length === 0,
        issues,
        items: validatedItems,
        subtotalMinor,
        hasFreeDeliveryProduct,
        bundles,
        ...(pricingSegmentIds.length > 0 ? { pricingSegmentIds } : {}),
    });
}

/**
 * Bundle tiers in the cart's currency: a fixed tier price (store currency) is
 * an item's price, so it takes the product price policy (rate, adjustment,
 * rounding step and ending), as the product page shows it; percentage tiers
 * need nothing. A market that prices at base prices in the store's currency
 * keeps them as they are.
 */
export function presentBundleRows<T extends ProductBundleRow>(rows: readonly T[], conversion: StoreAmountConversion): T[] {
    const identity = conversion.fx === null && conversion.money.rate === "1" && conversion.money.decimalPlaces === conversion.money.shopDecimalPlaces;
    if (identity) return [...rows];
    return rows.map((row) => row.discountType === "fixed_price" && Number.isSafeInteger(row.priceMinor) && Number(row.priceMinor) > 0
        ? { ...row, priceMinor: storeAmountMinor(Number(row.priceMinor), conversion, "price") }
        : row);
}

/**
 * Quantity bundles, priced from the lines' catalog unit prices (after catalog
 * discounts, before buyer-input surcharges) with `bundleGroupPricing`: every
 * line of a product counts toward its tiers, whatever its SKU or inputs. Sets
 * each line's `bundleDiscountMinor` and returns the products that reached a
 * tier. Gift cards are sold at their value and never bundle. A kit's lines
 * are the kit's: they never count toward a
 * tier, not even one of a plain line of the same product.
 */
function resolveCartBundleSavings(
    items: StorefrontCartValidatedItem[],
    bundleRows: readonly ProductBundleRow[],
    priceIncrementMinor: number,
): StorefrontCartBundleSaving[] {
    const { lineSavings, bundles } = bundleLineSavings(
        items.filter((item) => !item.isGiftCard && !item.bundle?.kit),
        bundleRows,
        priceIncrementMinor,
    );
    for (const item of items) item.bundleDiscountMinor = lineSavings.get(item) ?? 0;
    return bundles;
}

/** A kit whose lines did not settle into its split in two layouts (never priced by a fallback). */
export const KIT_SPLIT_UNSETTLED_REASON = "kit_split_unsettled";

/** A kit item whose lines do not match its split: it needs `heavy` of its `perKit` units per kit at one step more. */
export interface KitLineSplit {
    bundleId: string;
    variantId: string;
    perKit: number;
    heavy: number;
}

/**
 * Charges each kit line its exact share of its kit's price (`kitPrice`, the
 * items' prices after the whole precedence as weights; an app's price for the
 * kit SKU, when one was answered, is the kit's price): the line's price IS its
 * share, so everything that reads a price (promotions, tax, delivery
 * thresholds) reads what is charged, and one kit's shares sum exactly to its
 * price. An item whose share does not divide by its quantity is two lines,
 * its heavier units one step dearer (`kitPart: "heavy"`). A kit whose lines
 * are not all here is left as priced (one has an issue, which refuses it).
 * Returns the items whose lines must be split (or joined) to match, for the
 * caller to resolve again (`splitKitLines`).
 */
export function priceKitLines<TLine extends Pick<StorefrontCartValidatedItem, "bundle" | "baseUnitPriceMinor" | "unitPriceMinor" | "quantity" | "storeUnitPriceMinor" | "variantId">>(
    lines: readonly TLine[],
    priceIncrementMinor: number,
    /** Apps' prices for kit SKUs, by bundle id (`cart.line_prices` on the kit's one line). */
    kitPrices?: ReadonlyMap<string, AppLinePrice>,
): KitLineSplit[] {
    const groups = new Map<string, TLine[]>();
    for (const line of lines) {
        if (!line.bundle?.kit) continue;
        const group = groups.get(line.bundle.id) ?? [];
        group.push(line);
        groups.set(line.bundle.id, group);
    }
    const splits: KitLineSplit[] = [];
    for (const [bundleId, group] of groups) {
        const bundle = group[0]!.bundle!;
        const items = [...new Set(group.map((line) => line.variantId))];
        if (items.length !== bundle.kit!.components) continue;
        const units = Math.max(1, bundle.units ?? 1);
        const parts = items.map((variantId) => group.filter((line) => line.variantId === variantId));
        const perKit = parts.map((lines) => Math.max(1, Math.round(lines.reduce((sum, line) => sum + line.quantity, 0) / units)));
        const price = kitPrice(kitPrices?.get(bundleId)?.amountMinor ?? bundle.kit!.unitPriceMinor, parts.map((lines, index) => ({
            unitPriceMinor: lines[0]!.baseUnitPriceMinor,
            quantity: perKit[index]!,
        })), priceIncrementMinor);
        parts.forEach((lines, index) => {
            const heavy = price.componentHeavyUnits[index]!;
            const light = lines.find((line) => line.bundle?.kitPart !== "heavy");
            const dear = lines.find((line) => line.bundle?.kitPart === "heavy");
            const matches = light !== undefined && light.quantity === (perKit[index]! - heavy) * units
                && (heavy === 0 ? dear === undefined : dear?.quantity === heavy * units) && lines.length === (heavy === 0 ? 1 : 2);
            if (!matches) {
                splits.push({ bundleId, variantId: items[index]!, perKit: perKit[index]!, heavy });
                return;
            }
            for (const line of lines) {
                const share = price.componentUnitPricesMinor[index]! + (line === dear ? price.stepMinor : 0);
                const listed = line.baseUnitPriceMinor;
                line.unitPriceMinor += share - listed;
                line.baseUnitPriceMinor = share;
                // The store-currency amount follows the share (one conversion for the kit, none per line).
                if (line.storeUnitPriceMinor !== undefined && listed > 0) {
                    line.storeUnitPriceMinor = Math.round((line.storeUnitPriceMinor * share) / listed);
                }
            }
        });
    }
    return splits;
}

/**
 * A cart's lines with its kits' items laid out as `splits` say: an item whose
 * share divides is one line, else a line at the share and one of its heavier
 * units, next to each other. `from[i]` is the position the new line `i` came
 * from (a split item's first line, for both of its lines).
 */
export function splitKitLines<TItem extends Pick<StorefrontCartValidationItem, "variantId" | "quantity" | "bundle">>(
    lines: readonly TItem[],
    splits: readonly KitLineSplit[],
): { items: TItem[]; from: number[] } {
    const wanted = new Map(splits.map((split) => [`${split.bundleId}\u0000${split.variantId}`, split]));
    const items: TItem[] = [];
    const from: number[] = [];
    const placed = new Set<string>();
    lines.forEach((line, position) => {
        const key = line.bundle?.kit ? `${line.bundle.id}\u0000${line.variantId}` : null;
        const split = key ? wanted.get(key) : undefined;
        if (!split || !line.bundle) {
            items.push(line);
            from.push(position);
            return;
        }
        if (placed.has(key!)) return;
        placed.add(key!);
        const units = Math.max(1, line.bundle.units ?? 1);
        const { kitPart: _part, ...bundle } = line.bundle;
        items.push({ ...line, quantity: (split.perKit - split.heavy) * units, bundle });
        from.push(position);
        if (split.heavy > 0) {
            items.push({ ...line, quantity: split.heavy * units, bundle: { ...bundle, kitPart: "heavy" as const } });
            from.push(position);
        }
    });
    return { items, from };
}

/** A cart line as quantity bundles price it: catalog unit price before buyer-input surcharges. */
export interface BundlePricedLine {
    productId: string;
    baseUnitPriceMinor: number;
    quantity: number;
}

/**
 * The one bundle pricing rule (`bundleGroupPricing` over every line of a
 * product) for the order, the tax quote and the cart check's discounts.
 */
export function bundleLineSavings<TLine extends BundlePricedLine>(
    lines: readonly TLine[],
    bundleRows: readonly ProductBundleRow[],
    /** The store's price increment. */
    priceIncrementMinor: number,
): { lineSavings: Map<TLine, number>; bundles: StorefrontCartBundleSaving[] } {
    const lineSavings = new Map<TLine, number>();
    if (bundleRows.length === 0) return { lineSavings, bundles: [] };
    const tiersByProduct = productBundleTiersByProduct(bundleRows);
    const linesByProduct = new Map<string, TLine[]>();
    for (const item of lines) {
        if (!tiersByProduct.has(item.productId)) continue;
        const group = linesByProduct.get(item.productId) ?? [];
        group.push(item);
        linesByProduct.set(item.productId, group);
    }
    const savings: StorefrontCartBundleSaving[] = [];
    for (const [productId, group] of linesByProduct) {
        const pricing = bundleGroupPricing(
            group.map((line, position) => ({ key: String(position), unitPriceMinor: line.baseUnitPriceMinor, quantity: line.quantity })),
            tiersByProduct.get(productId)!,
            priceIncrementMinor,
        );
        if (!pricing.tier || pricing.savingMinor === 0) continue;
        pricing.lineSavings.forEach((saving, position) => {
            lineSavings.set(group[position]!, saving.savingMinor);
        });
        savings.push({
            productId,
            quantity: pricing.tier.quantity,
            discountType: pricing.tier.discountType,
            label: pricing.tier.label,
            savingMinor: pricing.savingMinor,
        });
    }
    return { lineSavings, bundles: savings };
}

export async function validateStorefrontCartItems(
    db: Database,
    items: StorefrontCartValidationItem[],
    options: {
        inventoryPool?: string | null;
        currencyCode?: string | null;
        priceIncrementMinor?: number | null;
        /** Which market prices the cart (MARKETS-DESIGN D5); absent: the backup market's prices. */
        market?: CheckoutMarketSignals;
        /** The sales channel the cart sells from (MARKETS-DESIGN D6); absent: the online store. */
        salesChannelId?: string;
        /** The apps' `cart.line_prices` (app-line-prices.ts); absent: catalogue prices only. */
        linePricer?: AppLinePricer;
        /** The apps' `cart.transform` (cart-transform.ts); absent: the buyer's lines as they are. */
        transformer?: CartTransformer;
        /** The purchase options the active apps declare, id → title (`checkoutPurchaseOptions`); absent: none, so a line naming one is refused. */
        purchaseOptions?: ReadonlyMap<string, string>;
        /** The active apps' line inputs (`checkoutLineInputs`); absent: none, so a line naming one is refused as unknown. */
        lineInputs?: readonly AppLineInputs[];
        /**
         * A buyer's cart check: every line's names read in the presence's
         * language, and each kit line answers its items (`kitItems`). Never on
         * an order's own validation: an order keeps the store's words.
         */
        buyerRead?: CartBuyerRead;
    } = {},
): Promise<StorefrontCartValidationResult> {
    if (items.length === 0 || items.some((item) => !isPersistedVariantId(item.variantId))) {
        return resolveStorefrontCartValidationFromRows(items, options, [], [], new Map());
    }
    if (!options.transformer) return validateCartLines(db, items, options);
    // The apps see the cart priced once (before their own prices), then the
    // rewritten lines are read and validated like any cart.
    const preliminary = await validateCartLines(db, items, { ...options, linePricer: undefined, beforeTransform: true });
    const transform = await options.transformer(items, preliminary);
    const finalOptions = { ...options, market: { ...options.market, authority: preliminary.marketAuthority } };
    if (!transform) return validateCartLines(db, items, finalOptions);
    const result = await validateCartLines(db, transform.items, { ...finalOptions, outerTransform: transform });
    if (!result.transform) result.transform = transform;
    return result;
}

async function validateCartLines(
    db: Database,
    items: StorefrontCartValidationItem[],
    options: {
        inventoryPool?: string | null;
        currencyCode?: string | null;
        priceIncrementMinor?: number | null;
        market?: CheckoutMarketSignals;
        salesChannelId?: string;
        linePricer?: AppLinePricer;
        beforeTransform?: boolean;
        deferSubmittedPriceCheck?: boolean;
        purchaseOptions?: ReadonlyMap<string, string>;
        lineInputs?: readonly AppLineInputs[];
        outerTransform?: TransformedCart;
        buyerRead?: CartBuyerRead;
    },
): Promise<StorefrontCartValidationResult> {
    const productIds = [...new Set(items.map((item) => item.productId))];
    const variantIds = [...new Set(items.map((item) => item.variantId))];
    // The cart's kits' components ride in the same statements (`cartProductIdsSql`).
    const [productRows, variantRows, bundleRows] = await Promise.all([
        selectStorefrontCartProductRows(db, productIds, options.salesChannelId, options.market?.shippingMethodId, variantIds, options.buyerRead),
        selectStorefrontCartVariantRows(db, productIds, variantIds, options.salesChannelId, options.buyerRead),
        selectActiveProductBundleRows(db, productIds),
    ]);
    // Media is presentation snapshot data, so keep it outside catalog authority
    // checks while still persisting the exact image asset chosen at checkout.
    // The market's prices (segment membership only when a segment list applies) ride beside it.
    const currencyCode = normalizeSupportedCurrencyCode(options.currencyCode) ?? DEFAULT_CURRENCY.code;
    const [mediaByProduct, priceScope] = await Promise.all([
        loadProductMediaProjections(db, [...new Set([...productIds, ...productRows.map((row) => row.id)])]),
        resolveCheckoutPriceScope(db, {
            items: cartItemsWithKitComponents(items, variantRows as StorefrontCartVariantRow[]),
            productRows: productRows as StorefrontCartProductRow[],
            variantRows: variantRows as StorefrontCartVariantRow[],
            currency: { code: currencyCode, incrementMinor: resolvePriceIncrementMinor(currencyCode, options.priceIncrementMinor) },
            signals: options.market ?? {},
        }),
    ]);

    // A buyer's cart check in a presence reads its rows in the presence's language: every line, issue and kit item alike.
    const read = translateCartRows(options.buyerRead, productRows as StorefrontCartProductRow[], variantRows as StorefrontCartVariantRow[]);
    return resolveStorefrontCartLines(
        items,
        { ...options, priceScope, translationChains: read.chains },
        {
            productRows: read.productRows,
            variantRows: read.variantRows,
            mediaByProduct,
            bundleRows: (bundleRows ?? []) as ProductBundleRow[],
        },
        options.linePricer,
        options.beforeTransform ? "before_transform" : "final",
        options.outerTransform,
    );
}

/**
 * A cart's lines and its kits' components as the market rule reads them
 * (whether the order ships something): a kit ships what its components do.
 */
export function cartItemsWithKitComponents<T extends { productId: string; variantId: string; bundle?: unknown }>(
    items: readonly T[],
    variantRows: ReadonlyArray<Pick<StorefrontCartVariantRow, "id" | "kitComponents">>,
): Array<{ productId: string; variantId: string }> {
    const rows = new Map(variantRows.map((row) => [row.id, row]));
    return items.flatMap((item) => {
        const kit = item.bundle ? null : parseKitComponents(rows.get(item.variantId)?.kitComponents);
        return kit
            ? [item, ...kit.flatMap((component) => (component.productId ? [{ productId: component.productId, variantId: component.variantId }] : []))]
            : [item];
    });
}

/**
 * A cart priced from its rows (`resolveStorefrontCartValidationFromRows`
 * with the apps' line prices). A final pass that holds kit lines sells them
 * as their components (`expandCartKits`): a first pass on the buyer's lines
 * prices each kit, then the components are priced from the same rows (the
 * statements read them already), so a kit costs no extra round trip. The
 * result carries the `transform`; `presentTransformedCart` gives the
 * buyer's lines. A pass before an app's `cart.transform` leaves kit lines
 * for the transformer, which expands them first.
 */
export async function resolveStorefrontCartLines(
    items: StorefrontCartValidationItem[],
    options: Parameters<typeof resolveStorefrontCartValidationFromRows>[1],
    rows: {
        productRows: readonly StorefrontCartProductRow[];
        variantRows: readonly StorefrontCartVariantRow[];
        mediaByProduct: ReadonlyMap<string, ProductMediaProjection[]>;
        bundleRows: readonly ProductBundleRow[];
    },
    linePricer: AppLinePricer | undefined,
    phase: "before_transform" | "final",
    /** The apps' rewrite these lines are (`cart.transform`): kept in step when a kit's item is laid out as two lines. */
    outerTransform?: TransformedCart,
): Promise<StorefrontCartValidationResult> {
    const resolve = (lines: StorefrontCartValidationItem[], extra: Partial<Parameters<typeof resolveStorefrontCartValidationFromRows>[1]>) =>
        resolveStorefrontCartValidationFromRows(lines, { ...options, ...extra }, rows.productRows, rows.variantRows, rows.mediaByProduct, rows.bundleRows);
    // The lines as resolved; a kit item whose share does not divide is laid out as two lines and the
    // pass resolved again (pure: no read, no app run). `from` maps each line to the line it came from.
    let lines = items;
    let from: number[] | null = null;
    const laidOut = (pass: Partial<Parameters<typeof resolveStorefrontCartValidationFromRows>[1]>) => {
        for (let round = 0; ;) {
            let splits: KitLineSplit[] = [];
            const result = resolve(lines, { ...pass, onKitSplits: (found) => { splits = found; } });
            if (splits.length === 0) return result;
            // Never priced by a fallback: a kit whose lines would not settle in two layouts is refused.
            if (round >= 2) throw new ValidationError("A kit in your cart couldn't be priced right now. Remove it and add it again.", { reason: KIT_SPLIT_UNSETTLED_REASON });
            const next = splitKitLines(lines, splits);
            // An item laid out as two lines counts as two: the last kit that no longer fits is refused.
            if (next.items.length > MAX_ORDER_LINES) {
                pass = { ...pass, kitsPastLimit: new Set([...(pass.kitsPastLimit ?? []), splits.at(-1)!.bundleId]) };
                continue;
            }
            round += 1;
            pass = relaidPass(pass, next.from, next.items);
            from = from === null ? next.from : next.from.map((position) => from![position]!);
            lines = next.items;
        }
    };
    const priced = (refuseKitLines: boolean) => resolveCartWithAppLinePrices(linePricer, (pass) => laidOut({
        ...pass,
        refuseKitLines,
        deferSubmittedPriceCheck: options.deferSubmittedPriceCheck || pass.deferSubmittedPriceCheck,
    }), phase);
    const finish = (result: StorefrontCartValidationResult, transform: TransformedCart | undefined) => {
        if (transform) result.transform = from === null ? transform : relaidTransform(transform, lines, from);
        return result;
    };
    const variants = new Map(rows.variantRows.map((row) => [row.id, row]));
    const hasKits = items.some((item) => !item.bundle && parseKitComponents(variants.get(item.variantId)?.kitComponents) !== null);
    if (phase === "before_transform" || !hasKits) return finish(await priced(false), outerTransform);
    const preliminary = resolve(items, { deferSubmittedPriceCheck: true });
    const transform = expandCartKits(items, preliminary);
    if (!transform) return priced(true);
    lines = transform.items;
    return finish(await priced(true), transform);
}

/** A pass's app answers on lines laid out again: each line's from the line it came from, a bundle's add-ons on its new anchor. */
function relaidPass(
    pass: Partial<Parameters<typeof resolveStorefrontCartValidationFromRows>[1]>,
    from: readonly number[],
    items: readonly StorefrontCartValidationItem[],
): Partial<Parameters<typeof resolveStorefrontCartValidationFromRows>[1]> {
    const first = new Map<number, number>();
    from.forEach((source, position) => { if (!first.has(source)) first.set(source, position); });
    const prices = pass.appPrices ? new Map([...pass.appPrices].flatMap(([index, price]) => (first.has(index) ? [[first.get(index)!, price] as const] : []))) : undefined;
    const adjustments = new Map<number, AppLineAddOn[]>();
    const bundleAddOns = new Map<string, AppLineAddOn[]>();
    for (const [index, addOns] of pass.appAdjustments ?? []) {
        const own = addOns.filter((addOn) => !addOn.bundle);
        if (own.length > 0 && first.has(index)) adjustments.set(first.get(index)!, own);
        for (const addOn of addOns) if (addOn.bundle) bundleAddOns.set(addOn.bundle.id, [...(bundleAddOns.get(addOn.bundle.id) ?? []), addOn]);
    }
    const anchors = bundleAnchors(items.map((item, index) => ({ index, quantity: item.quantity, bundle: item.bundle ?? null })) as never);
    for (const [bundleId, addOns] of bundleAddOns) {
        const anchor = anchors.get(bundleId);
        if (!anchor) continue;
        adjustments.set(anchor.index, [...(adjustments.get(anchor.index) ?? []), ...addOns.map((addOn) => ({ ...addOn, bundle: { id: bundleId, perUnit: anchor.perUnit } }))]);
    }
    return { ...pass, ...(prices ? { appPrices: prices } : {}), ...(pass.appAdjustments ? { appAdjustments: adjustments } : {}) };
}

/** A transform whose lines were laid out again: its lines, and each expanded bundle's lines at their new positions. */
function relaidTransform(transform: TransformedCart, items: StorefrontCartValidationItem[], from: readonly number[]): TransformedCart {
    return {
        items,
        expansions: transform.expansions.map((expansion) => ({
            ...expansion,
            components: expansion.components.flatMap((component) => from.flatMap((source, position) => {
                if (source !== component.position) return [];
                const units = Math.max(1, items[position]!.bundle?.units ?? 1);
                return [{ position, perUnit: items[position]!.quantity / units }];
            })),
        })),
    };
}

/**
 * Cart validation in the decimal HTTP contract (prices in major units).
 * `propertiesHashes` (from `storefrontLinePropertiesHashes`, async WebCrypto)
 * are per validated item; lines without buyer inputs hash to "none".
 */
export function presentStorefrontCartValidation(
    result: StorefrontCartValidationResult,
    decimalPlaces: number,
    fulfilment: StorefrontCartFulfilmentSummary = summarizeStorefrontCartFulfilment(result, null),
    propertiesHashes: readonly string[] = [],
    /** How rows folded past `ADD_ON_ROWS_MAX` are named: an app's name, else the neutral label in the buyer's language. */
    folding: AddOnFolding = { foldLabel: addOnFoldLabel(null) },
) {
    // Bundle savings are checkout discounts: the tax quote shows them.
    const { subtotalMinor, items, bundles: _bundles, money, marketContext: _marketContext, marketAuthority: _marketAuthority, transform: _transform, pricingSegmentIds: _pricingSegmentIds, ...rest } = result;
    // Amounts are in the cart's currency (its market's), with its places.
    decimalPlaces = money?.decimalPlaces ?? decimalPlaces;
    return {
        ...rest,
        currencyCode: money?.currencyCode,
        decimalPlaces,
        ...presentStorefrontCartFulfilmentSummary(fulfilment),
        items: items.map(({
            unitPriceMinor,
            baseUnitPriceMinor,
            canonicalProperties,
            isGiftCard: _isGiftCard,
            bundleDiscountMinor: _bundleDiscountMinor,
            kitComponents: _kitComponents,
            kitItems,
            priceSource: _priceSource,
            bundle,
            sourceIndex: _sourceIndex,
            shippingWeightGrams: _shippingWeightGrams,
            ...item
        }, position) => ({
            ...item,
            // A kit or an app's bundle sold as one line: its add-ons are once per bundle unit.
            bundle: bundle?.kind === "expand",
            // A kit line's items (the cart check's); null on any other line.
            kitItems: kitItems ?? null,
            lineInputs: item.lineInputs ?? [],
            unitPrice: fromMinor(unitPriceMinor, decimalPlaces),
            baseUnitPrice: fromMinor(baseUnitPriceMinor, decimalPlaces),
            propertiesPrice: fromMinor(item.propertiesPriceMinor, decimalPlaces),
            properties: item.properties.map((property) => ({
                ...property,
                price: fromMinor(property.priceMinor, decimalPlaces),
            })),
            adjustments: (item.adjustments ?? []).map((adjustment) => ({
                ...adjustment,
                price: fromMinor(adjustment.priceMinor, decimalPlaces),
            })),
            propertiesHash: propertiesHashes[position]
                ?? (canonicalProperties.length === 0 && !item.purchaseOptions?.length ? NO_PROPERTIES_HASH : ""),
            fulfillmentType: fulfilment.lineTypes[position] ?? null,
        })),
        subtotal: fromMinor(subtotalMinor, decimalPlaces),
        addOns: presentAddOnTotals(addOnTotals(items.map((item) => ({ quantity: item.quantity, addOns: lineAddOnsOf(item.adjustments) })), subtotalMinor, folding), decimalPlaces),
    };
}

/** The apps' add-on rows of a money summary (`addOnTotals`) with their amounts in major units too. */
export function presentAddOnTotals(totals: AddOnTotals, decimalPlaces: number) {
    return {
        itemsSubtotal: fromMinor(totals.itemsSubtotalMinor, decimalPlaces),
        itemsSubtotalMinor: totals.itemsSubtotalMinor,
        rows: totals.rows.map((row) => ({ ...row, amount: fromMinor(row.amountMinor, decimalPlaces) })),
    };
}

/**
 * The order-level consequences of a cart's lines (Wave A §2.7), before or
 * after the buyer picks a delivery method: whether a method is needed,
 * whether the order ships to an address, and whether cash on delivery fits.
 */
export interface StorefrontCartFulfilmentSummary {
    /** One type per validated item (same order); null for physical lines until a method is chosen. */
    lineTypes: Array<FulfillmentType | null>;
    requiresDeliveryMethod: boolean;
    deliveryMethodKind: "delivery" | "pickup" | null;
    requiresShipping: boolean;
    allowsCashOnDelivery: boolean;
}

/** The line facts the order-level fulfilment rules read. */
export type StorefrontCartFulfilmentLine = Pick<StorefrontCartValidatedItem, "fulfillmentKind" | "isGiftCard">;

export function summarizeStorefrontCartFulfilment(
    result: { items: readonly StorefrontCartFulfilmentLine[] },
    chosenDeliveryMethodKind: "delivery" | "pickup" | null,
): StorefrontCartFulfilmentSummary {
    const requiresDeliveryMethod = result.items.some((item) =>
        !item.isGiftCard && item.fulfillmentKind === "physical");
    const deliveryMethodKind = requiresDeliveryMethod ? chosenDeliveryMethodKind : null;
    const lineTypes = result.items.map((item) => resolveLineFulfillmentType(item, deliveryMethodKind));
    return {
        lineTypes,
        requiresDeliveryMethod,
        deliveryMethodKind,
        requiresShipping: lineTypes.includes("ship"),
        // The one line rule (@scalius/shared/fulfilment): every line handed
        // over in person (buyer QA M1: an e-book beside a vase was ordered by
        // cash on delivery and could never be delivered).
        allowsCashOnDelivery: allowsCashOnDelivery(lineTypes),
    };
}

const NO_DEFERRED_METHODS: ReadonlySet<string> = new Set();

function presentStorefrontCartFulfilmentSummary(summary: StorefrontCartFulfilmentSummary) {
    return {
        requiresDeliveryMethod: summary.requiresDeliveryMethod,
        deliveryMethodKind: summary.deliveryMethodKind,
        requiresShipping: summary.requiresShipping,
    };
}

/** No method lists it: an order whose store country is unknown fits only methods that serve any country. */
export const UNKNOWN_STORE_COUNTRY = "ZZ";

/**
 * The country a payment method's `countries` are checked against: where the
 * order is handed over (and its cash collected). A delivery: the delivery
 * country. A pickup, or an order that ships nothing (a service is performed
 * by the store): the store's own country, its default location's (the tax
 * origin, `originCountry`); unknown, `UNKNOWN_STORE_COUNTRY`, so a method
 * limited to some countries fails closed. Null only while a physical cart has
 * no delivery method yet: nothing to check until one is chosen.
 */
export function paymentCountryOf(
    summary: Pick<StorefrontCartFulfilmentSummary, "requiresDeliveryMethod" | "deliveryMethodKind">,
    deliveryCountryCode: string | null | undefined,
    storeCountryCode: string | null | undefined,
): string | null {
    if (summary.deliveryMethodKind === "delivery") return normalizeMarketCountry(deliveryCountryCode);
    if (summary.requiresDeliveryMethod && summary.deliveryMethodKind === null) return null;
    return normalizeMarketCountry(storeCountryCode) ?? UNKNOWN_STORE_COUNTRY;
}

/** Whether `paymentCountryOf` needs the store's country: a pickup, or a cart that ships nothing. */
export function paymentCountryIsStore(
    summary: Pick<StorefrontCartFulfilmentSummary, "requiresDeliveryMethod" | "deliveryMethodKind">,
): boolean {
    return summary.deliveryMethodKind === "pickup" || !summary.requiresDeliveryMethod;
}

/**
 * The payment methods a cart may use: the store's enabled methods, without
 * cash on delivery unless every line is handed over in person
 * (`allowsCashOnDelivery`), and without a method that doesn't serve the
 * order's payment country (`paymentCountryOf`: cash on delivery serves
 * Bangladesh; MARKETS-DESIGN step 3b). A deferred method (net terms, an
 * app's invoice) is offered only when `deferredOffered` names it: the
 * signed-in buyer's eligibility (payment-terms.ts); never to a guest.
 */
export function resolveCartPaymentMethods(
    enabledMethods: readonly string[],
    summary: Pick<StorefrontCartFulfilmentSummary, "allowsCashOnDelivery">,
    /** `paymentCountryOf()`; null: not known yet, no country filter. */
    paymentCountryCode: string | null = null,
    providers: Pick<PaymentProviders, "countryIssue" | "currencyIssue" | "isDeferred" | "paymentKind"> = BUILT_IN_PAYMENT_PROVIDERS,
    /**
     * The order's currency (its market's, MARKETS-DESIGN step 6): a gateway
     * that cannot charge it is not offered (`chargeCurrencies`). Absent: no
     * currency filter (the shop currency, which settings already checked).
     */
    currencyCode: string | null = null,
    /** The deferred methods this buyer may be offered (eligible or app-gated); absent: none. */
    deferredOffered: ReadonlySet<string> = NO_DEFERRED_METHODS,
): string[] {
    return enabledMethods.filter((method) =>
        (!providers.isDeferred(method) || deferredOffered.has(method))
        && paymentMethodFits(providers.paymentKind(method), summary.allowsCashOnDelivery)
        && providers.countryIssue(method, paymentCountryCode) === null
        && (currencyCode === null || providers.currencyIssue(method, currencyCode) === null));
}

/** A cart line as delivery pricing reads it (a validated item, or a narrower test or agent cart's line). */
export type StorefrontCartShippingLine = StorefrontCartFulfilmentLine & Partial<Pick<StorefrontCartValidatedItem,
    "variantId" | "quantity" | "unitPriceMinor" | "weightGrams" | "freeDelivery" | "shippingProfileId" | "shippingWeightGrams">>;

/**
 * The cart's lines that ship (physical, never a gift card) as the
 * shipping-profile rule reads them (`priceDeliveryOption`): digital,
 * service and gift-card lines count toward no band and no free-over amount.
 */
export function deliveryShippingLines(items: readonly StorefrontCartShippingLine[]): ShippingLine[] {
    return items
        .filter((item) => item.fulfillmentKind === "physical" && !item.isGiftCard)
        .map((item) => ({
            shippingProfileId: item.shippingProfileId ?? null,
            freeDelivery: item.freeDelivery === true,
            weightGrams: item.shippingWeightGrams ?? shippingWeightGrams(item.weightGrams, null),
            unitPriceMinor: item.unitPriceMinor ?? 0,
            quantity: item.quantity ?? 1,
        }));
}
