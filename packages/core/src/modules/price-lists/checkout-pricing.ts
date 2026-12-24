// Market pricing for checkout (MARKETS-DESIGN D5): cart validation, the tax
// quote, the order commit, staff orders and agents price every line with
// `resolvePrice()` in the market that prices the order.
//
// - The pricing market: the active market of the order's market country (the
//   shipping country, else the billed country), else, before an address is
//   known, the page's presence, else the backup market. It is the market the
//   order records (`orderMarketIdSql`), so a quote and its order agree.
// - Both facts ride in statements checkout already runs: the markets with
//   their FX policies as one scalar (`marketPricingMatrixSql`) and each SKU's
//   list prices as one column (`checkoutListPricesSql`). A store without a
//   list or an FX market prices exactly as before, with the same statements.
// - Segment lists price a signed-in member: only when such a list applies to
//   the cart is membership read (one statement per segment, as promotions do).
import type { Database } from "@scalius/database/client";
import { BACKUP_MARKET_ID } from "@scalius/database/schema";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { DELIVERY_HIERARCHY_COUNTRY } from "@scalius/shared/markets";
import {
    applicablePriceListPrices,
    isPriceListLive,
    resolvePrice,
    type AppLinePrice,
    type BasePrice,
    type FxConversion,
    type PriceListRow,
    type ResolvedPrice,
} from "@scalius/shared/market-pricing";
import { sql, type SQL } from "drizzle-orm";
import { matchCustomerSegments } from "../customers";
import { marketFxConversion, marketListPricesSql, MarketPricesUnavailableError, parseMarketListPrices } from "./market-pricing";
import { isMarketFxRateFresh, marketCurrencyIncrementMinor, marketPresentment, shopPresentment, type PresentmentMoney } from "@scalius/shared/presentment";

/** One active market as checkout prices in it. */
export interface PricingMarket {
    id: string;
    isBackup: boolean;
    countries: readonly string[];
    /** Its subfolder presences (`en-in`). */
    presences: readonly string[];
    fx: FxConversion | null;
    /**
     * The currency the buyer pays in this market and the locked rate from the
     * shop currency (MARKETS-DESIGN step 6); null when it sells in its own
     * currency without a usable rate (checkout refuses it).
     */
    money: PresentmentMoney | null;
}

/**
 * Every active market with its countries, presences and FX policy as one
 * JSON text, for a statement checkout already runs. Values are cast to text
 * (PostgreSQL's `json_object` takes text). Checkout reads are never cached.
 */
export function marketPricingMatrixSql(): SQL<string | null> {
    return sql<string | null>`(SELECT '[' || group_concat(pricing_market.entry, ',') || ']' FROM (
        SELECT json_object(
            'id', pricing_row.id,
            'b', CAST(pricing_row.is_backup AS TEXT),
            'm', pricing_row.price_mode,
            'r', pricing_row.fx_rate,
            'a', CAST(pricing_row.price_adjustment_bps AS TEXT),
            'd', CAST(pricing_row.price_rounding_minor AS TEXT),
            'e', CAST(pricing_row.price_ending_minor AS TEXT),
            'cu', pricing_row.currency_code,
            'ao', CAST(pricing_row.fx_rate_as_of AS TEXT),
            'fs', pricing_row.fx_rate_source,
            'lk', CAST(pricing_row.fx_lock_minutes AS TEXT),
            'c', (SELECT group_concat(pricing_country.country_code, ',') FROM market_countries AS pricing_country WHERE pricing_country.market_id = pricing_row.id),
            'p', (SELECT group_concat(pricing_presence.value, ',') FROM market_presences AS pricing_presence WHERE pricing_presence.market_id = pricing_row.id AND pricing_presence.kind = 'subfolder' AND pricing_presence.value <> '')
        ) AS entry
        FROM markets AS pricing_row
        WHERE pricing_row.status = 'active'
    ) AS pricing_market)`;
}

/** Every active list price of a SKU (all markets and kinds) as one column; `variantId` is qualified. */
export function checkoutListPricesSql(variantId: SQL = sql.raw('"product_variants"."id"')): SQL<string | null> {
    return marketListPricesSql(variantId, { all: true });
}

interface MatrixEntry {
    id?: unknown; b?: unknown; m?: unknown; r?: unknown; a?: unknown; d?: unknown; e?: unknown; c?: unknown; p?: unknown;
    cu?: unknown; ao?: unknown; lk?: unknown; fs?: unknown;
}

function nullableNumber(value: unknown): number | null {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function list(value: unknown): string[] {
    return typeof value === "string" && value ? value.split(",").filter(Boolean) : [];
}

/**
 * The markets of a `marketPricingMatrixSql()` value: each in its own currency
 * at its rate (step 6), else in the shop currency at the shop's increment.
 */
export function parseMarketPricingMatrix(value: unknown, currency: { code: string; incrementMinor: number }): PricingMarket[] {
    if (typeof value !== "string" || value === "") return [];
    let entries: MatrixEntry[] = [];
    try {
        const parsed = JSON.parse(value) as unknown;
        if (Array.isArray(parsed)) entries = parsed as MatrixEntry[];
    } catch {
        return [];
    }
    return entries.flatMap((entry) => {
        if (typeof entry.id !== "string") return [];
        const isBackup = entry.b === "1" || entry.b === 1 || entry.b === "true" || entry.b === true;
        const own = !isBackup && typeof entry.cu === "string" && /^[A-Z]{3}$/.test(entry.cu) && entry.cu !== currency.code
            ? entry.cu
            : null;
        const code = own ?? currency.code;
        const incrementMinor = own ? marketCurrencyIncrementMinor(own) : currency.incrementMinor;
        const fx = isBackup ? null : marketFxConversion({
            priceMode: typeof entry.m === "string" ? entry.m : null,
            fxRate: typeof entry.r === "string" ? entry.r : null,
            priceAdjustmentBps: nullableNumber(entry.a),
            priceRoundingMinor: nullableNumber(entry.d),
            priceEndingMinor: nullableNumber(entry.e),
        }, { code, shopCode: currency.code, incrementMinor });
        const shop = { code: currency.code, decimalPlaces: getDecimalPlaces(currency.code), priceIncrementMinor: currency.incrementMinor };
        const lockMinutes = nullableNumber(entry.lk);
        const money = own === null
            ? { ...shopPresentment(shop), ...(lockMinutes === null ? {} : { lockMinutes }) }
            : fx === null
                ? null
                : marketPresentment({
                    shop,
                    currencyCode: own,
                    rate: fx.policy.rate,
                    // The order records who set the rate: the merchant (`manual`) or the app (`<plugin>:<provider>`).
                    ...(typeof entry.fs === "string" && entry.fs ? { fxSource: entry.fs } : {}),
                    fxAsOf: nullableNumber(entry.ao),
                    lockMinutes,
                });
        return [{
            id: entry.id,
            isBackup,
            countries: list(entry.c),
            presences: list(entry.p),
            fx,
            money,
        }];
    });
}

/** What decides the pricing market of a checkout. */
export interface PricingMarketSignals {
    /** The order's market country: the shipping country, else the billed one. */
    countryCode?: string | null;
    /** The page's subfolder presence, before an address is known. */
    presence?: string | null;
}

/**
 * The active market that prices a checkout: its market country's, else (no
 * country yet) its presence's, else the backup market. A country no active
 * market sells to prices in the backup market, as the order is placed there.
 */
export function pricingMarketOf(markets: readonly PricingMarket[], signals: PricingMarketSignals): PricingMarket | null {
    const backup = markets.find((market) => market.isBackup) ?? null;
    const country = signals.countryCode?.trim().toUpperCase();
    if (country) return markets.find((market) => market.countries.includes(country)) ?? backup;
    const presence = signals.presence?.trim().toLowerCase();
    if (presence) return markets.find((market) => market.presences.includes(presence)) ?? backup;
    return backup;
}

/** The first buyer-cart pass selects this authority; transforms retain it. */
export interface CheckoutMarketAuthority {
    market: PricingMarket | null;
    country: string | null;
    atSeconds: number;
}

/** Everything checkout needs to price one cart's lines in its market. */
export interface CheckoutPriceScope {
    /** Null: the store has no market row (before 0112): base prices. */
    market: PricingMarket | null;
    /** The one country authority used to price the lines and every app hook. */
    country?: string | null;
    /** The presentment currency (the market's) and its increment. */
    currencyCode: string;
    incrementMinor: number;
    /** How the checkout converts shop-currency amounts (MARKETS-DESIGN step 6). */
    money: PresentmentMoney;
    /** The segments the signed-in buyer is in (empty for a guest). */
    segmentIds: ReadonlySet<string>;
    atSeconds: number;
}

/** A line's unit price (before buyer-input surcharges) in the scope's market. */
export function resolveCheckoutSkuPrice(
    scope: CheckoutPriceScope,
    base: BasePrice,
    listPrices: readonly PriceListRow[],
    quantity: number,
    /** An app's price for the line (`cart.line_prices`); every list outranks it. */
    app: AppLinePrice | null = null,
): ResolvedPrice {
    const market = scope.market;
    return resolvePrice({
        base,
        quantity,
        app,
        fx: market?.fx ?? null,
        incrementMinor: scope.incrementMinor,
        prices: market
            ? applicablePriceListPrices(listPrices, {
                marketId: market.id,
                currencyCode: scope.currencyCode,
                atSeconds: scope.atSeconds,
                segmentIds: scope.segmentIds,
            })
            : [],
    });
}

/** The segments of live segment lists of this market among the cart's SKU prices: membership to read. */
export function segmentListIds(marketId: string | null | undefined, rows: readonly PriceListRow[], atSeconds: number): string[] {
    if (!marketId) return [];
    const ids = new Set<string>();
    for (const row of rows) {
        if (row.kind === "segment" && row.segmentId && row.marketId === marketId && isPriceListLive(row, atSeconds)) ids.add(row.segmentId);
    }
    return [...ids];
}

/** The backup market's id (base prices). */
export { BACKUP_MARKET_ID };

// ---------------------------------------------------------------------------
// The market a checkout prices in (MARKETS-DESIGN D5): cart validation, the
// tax quote, the order and agent checkout price every line with
// `resolvePrice()` in it. Promotions, bundles and app discounts then apply to
// those unit prices, as before.
//
// - Placing an order (the quote and the order): the order's market, by the
//   rule the order records it (`orderMarketIdSql`): the shipping country when
//   a physical line ships (a pickup sends none), the billed country when
//   nothing physical is sold, else the backup market. The quote and the order
//   apply the same rule to the same request, so they always agree.
// - Before an address (the cart page): the country the buyer picked, else the
//   page's presence, else the backup market.

/** What says which market prices a checkout. */
export interface CheckoutMarketSignals {
    /** The page's subfolder presence (the cart page). */
    presence?: string | null;
    shippingCountryCode?: string | null;
    /** Selected delivery choice, read with the existing product/authority rows. */
    shippingMethodId?: string | null;
    pickup?: boolean;
    /** Retained across transform passes, never accepted from the buyer. */
    authority?: CheckoutMarketAuthority;
    billingCountryCode?: string | null;
    /** The quote or the order: the order's market rule applies. */
    placing?: boolean;
    /** The signed-in buyer (segment price lists); a promise is awaited only when a segment list applies. */
    customerId?: string | null | PromiseLike<string | null>;
}

interface PricedItem {
    productId: string;
    variantId: string;
}

interface PricingProductRow {
    id: string;
    isGiftCard: boolean;
    pricingMatrix?: string | null;
    selectedDeliveryKind?: string | null;
}

interface PricingVariantRow {
    id: string;
    fulfillmentKind: string;
    listPrices?: string | null;
}

/** The country whose market prices the checkout (null: the backup market, or the presence before an address). */
export function checkoutMarketCountry(
    items: readonly PricedItem[],
    productRows: readonly PricingProductRow[],
    variantRows: readonly PricingVariantRow[],
    signals: CheckoutMarketSignals,
): string | null {
    const shipping = signals.shippingCountryCode?.trim().toUpperCase() || null;
    const billing = signals.billingCountryCode?.trim().toUpperCase() || null;
    const pickup = signals.pickup ?? productRows[0]?.selectedDeliveryKind === "pickup";
    if (!signals.placing) return pickup ? null : shipping;
    const products = new Map(productRows.map((row) => [row.id, row]));
    const variants = new Map(variantRows.map((row) => [row.id, row]));
    const shipsPhysical = items.some((item) =>
        variants.get(item.variantId)?.fulfillmentKind === "physical" && products.get(item.productId)?.isGiftCard !== true);
    // Legacy delivery requests omit the country for Bangladesh's place tree;
    // use the same default as delivery preflight before any hook observes it.
    return shipsPhysical ? (pickup ? null : shipping ?? DELIVERY_HIERARCHY_COUNTRY) : billing;
}

/**
 * The price scope of one checkout: its market (from the markets read with
 * the cart's products), the buyer's segments when a segment list of that
 * market prices one of the cart's SKUs (then one statement per segment), and
 * the instant it prices at. The scope is retained even without price lists
 * or FX so app hooks use the same resolved market without another read.
 */
export async function resolveCheckoutPriceScope(
    db: Database,
    input: {
        items: readonly PricedItem[];
        productRows: readonly PricingProductRow[];
        variantRows: readonly PricingVariantRow[];
        currency: { code: string; incrementMinor: number };
        signals: CheckoutMarketSignals;
        atSeconds?: number;
    },
): Promise<CheckoutPriceScope | null> {
    const markets = parseMarketPricingMatrix(input.productRows[0]?.pricingMatrix, input.currency);
    const listRows = input.variantRows.flatMap((row) => parseMarketListPrices(row.listPrices));
    const authority = input.signals.authority;
    const country = authority ? authority.country : checkoutMarketCountry(input.items, input.productRows, input.variantRows, input.signals);
    const pickup = input.signals.pickup ?? input.productRows[0]?.selectedDeliveryKind === "pickup";
    const market = authority ? authority.market : pricingMarketOf(markets, country
        ? { countryCode: country }
        : { presence: input.signals.placing || pickup ? null : input.signals.presence });
    const atSeconds = authority?.atSeconds ?? input.atSeconds ?? Math.floor(Date.now() / 1_000);
    const segments = market ? segmentListIds(market.id, listRows, atSeconds) : [];
    const shop = { code: input.currency.code, decimalPlaces: getDecimalPlaces(input.currency.code), priceIncrementMinor: input.currency.incrementMinor };
    // A market in its own currency without a usable rate is refused, never priced unconverted.
    if (market && (market.money === null || !isMarketFxRateFresh(market.money, atSeconds))) throw new MarketPricesUnavailableError();
    const money = market?.money ?? shopPresentment(shop);
    return {
        market,
        country,
        currencyCode: money.currencyCode,
        incrementMinor: money.incrementMinor,
        money,
        segmentIds: segments.length > 0 ? await matchCustomerSegments(db, await input.signals.customerId, segments, atSeconds) : new Set(),
        atSeconds,
    };
}
