// The countries the active markets sell to, as one scalar a statement a read
// already runs can carry (MARKETS-DESIGN step 3a). Checkout ships only there,
// and a phone number from any of them is accepted (step 3b), so the checkout
// authority row, the checkout config and the customer-country reader all read
// it. It lives here, not in the markets domain, because settings and customers
// sit below markets and must read it too.
import { sql, type SQL } from "drizzle-orm";
import { deps } from "../cache-deps";

/**
 * Every market's own currency and, while it is active, its countries, as one
 * scalar (`GBP:GB,:BD`; NULL without a market): the one scan of the markets a
 * page's settings read makes. A market change advances the `markets` checkout
 * fence, so a quote and its commit read the same list; a public read that
 * carries it declares `mk:selling`, which only a country or status change
 * advances (a market's name or presence edit leaves it alone). The gift card
 * field, which uses the currencies, declares `gc`.
 */
export function sellingCountriesSql(): SQL<string | null> {
    deps.sellingCountries();
    return sql<string | null>`(SELECT group_concat(COALESCE(selling_market.currency_code, '') || ':' || CASE WHEN selling_market.status = 'active' THEN COALESCE(selling_country.country_code, '') ELSE '' END, ',')
        FROM markets AS selling_market LEFT JOIN market_countries AS selling_country ON selling_country.market_id = selling_market.id)`;
}

function part(value: unknown, index: 0 | 1): string[] {
    if (typeof value !== "string") return [];
    return [...new Set(value.split(",").map((entry) => entry.split(":")[index] ?? "").filter(Boolean))].sort();
}

/** The sorted countries the active markets sell to, of a `sellingCountriesSql()` value. */
export function sellingCountriesFromSql(value: unknown): string[] {
    return part(value, 1);
}

/** The sorted currencies markets sell in beside the shop's own, a paused market's included, of the same value. */
export function marketCurrenciesFromSql(value: unknown): string[] {
    return part(value, 0);
}
