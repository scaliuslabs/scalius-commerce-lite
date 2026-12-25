// The market an order is placed in (MARKETS-DESIGN D4, step 3a): the market
// selling to its resolved country (shipping, or billing for an addressless order),
// else the backup market. Every order writer records it
// in the order insert (`orders.market_id`), so placing an order reads nothing
// more than it did before markets.
import type { Database } from "@scalius/database/client";
import { BACKUP_MARKET_ID, marketCountries, markets } from "@scalius/database/schema";
import { currencyExponent } from "@scalius/shared/currency-policy";
import { MARKET_COUNTRY_PATTERN } from "@scalius/shared/markets";
import { isFxRate } from "@scalius/shared/money-chain";
import { isMarketFxRateFresh, MANUAL_FX_SOURCE, type StoreCurrencyRate } from "@scalius/shared/presentment";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { deps } from "../../cache-deps";

/**
 * The order's market id as a scalar for the order insert: the active market that
 * sells to the resolved market country, else the backup market (which always
 * exists). It binds no parameter (the order insert is near D1's 100), so the
 * country must be an ISO code; anything else resolves to the backup market.
 */
export function orderMarketIdSql(shippingCountry: string | null): SQL<string> {
    const backup = sql.raw(`'${BACKUP_MARKET_ID}'`);
    if (!shippingCountry || !MARKET_COUNTRY_PATTERN.test(shippingCountry)) return sql<string>`${backup}`;
    return sql<string>`coalesce((
        SELECT order_market_country.market_id FROM market_countries AS order_market_country
        INNER JOIN markets AS order_market ON order_market.id = order_market_country.market_id
        WHERE order_market_country.country_code = ${sql.raw(`'${shippingCountry}'`)} AND order_market.status = 'active'
    ), ${backup})`;
}

/**
 * The store's rate of a currency some market sells in, as JSON for
 * `storeRateOf` (null: no market has it): an active market's before a paused
 * one's. `currency` is a qualified column of the statement it rides in.
 */
export function marketRateOfCurrencySql(currency: SQL): SQL<string | null> {
    return sql<string | null>`(SELECT json_object('r', rate_market.fx_rate, 'fs', rate_market.fx_rate_source, 'ao', CAST(rate_market.fx_rate_as_of AS TEXT))
        FROM markets AS rate_market WHERE rate_market.currency_code = ${currency} AND rate_market.fx_rate IS NOT NULL
        ORDER BY CASE WHEN rate_market.status = 'active' THEN 0 ELSE 1 END, rate_market.id LIMIT 1)`;
}

/** The rate a `marketRateOfCurrencySql` column holds, or null without one checkout may use now (none, or an app's that is too old). */
export function storeRateOf(currencyCode: string, marketRate: string | null, atSeconds: number): StoreCurrencyRate | null {
    if (!marketRate) return null;
    const { r: rate, fs: source, ao: asOf } = JSON.parse(marketRate) as { r?: unknown; fs?: unknown; ao?: unknown };
    if (!isFxRate(rate) || !isMarketFxRateFresh({ fxSource: typeof source === "string" ? source : MANUAL_FX_SOURCE, fxAsOf: asOf == null ? null : Number(asOf) }, atSeconds)) return null;
    return { code: currencyCode, decimalPlaces: currencyExponent(currencyCode), rate };
}

/**
 * The own currency and rate of the market an order to this country is placed
 * in (null: the shop's currency), for amounts shown before the quote: the
 * delivery options of an address read as checkout charges them. Declares
 * which market sells to the country (`mk:*`) and its rate (`pl:<id>`).
 */
export async function readCountryMarketCurrency(db: Database, country: string): Promise<{ currencyCode: string; rate: string | null } | null> {
    deps.anyMarket();
    const [market] = await db
        .select({ id: markets.id, currencyCode: markets.currencyCode, rate: markets.fxRate })
        .from(marketCountries)
        .innerJoin(markets, eq(markets.id, marketCountries.marketId))
        .where(and(eq(marketCountries.countryCode, country.toUpperCase()), eq(markets.status, "active")))
        .limit(1);
    if (!market) return null;
    deps.marketPricing(market.id);
    return market.currencyCode ? { currencyCode: market.currencyCode, rate: market.rate } : null;
}
