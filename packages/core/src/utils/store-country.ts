// The store's country: the backup market's country (the one the store setup
// step chose; the first, sorted, when the backup market sells to several).
// Formatting and the merchant calendar's week start follow it (CLDR), so the
// dashboard's store defaults and the analytics context read it. A phone number
// typed without its country code is read in the main market's country only when
// it has one (`phoneCountrySql`): the first of several would be a guess. It lives
// here, not in the markets domain, because settings and customers sit below it.
import { eq, sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { BACKUP_MARKET_ID, marketCountries } from "@scalius/database/schema";
import { ValidationError } from "../errors";
import { parseContactPhone, phoneNamesItsCountry } from "@scalius/shared/customer-utils";
import { normalizeMarketCountry } from "@scalius/shared/markets";

/** The store's country as one scalar a statement a read already runs can carry; NULL before it has one. */
export function storeCountrySql(): SQL<string | null> {
    return sql<string | null>`(SELECT min(store_country.country_code) FROM market_countries AS store_country
        WHERE store_country.market_id = ${sql.raw(`'${BACKUP_MARKET_ID}'`)})`;
}

/**
 * The country a number typed without its country code is read in: the main
 * market's one country, as one scalar. NULL when it sells to several, or to none
 * yet: then the number must name its own.
 */
export function phoneCountrySql(): SQL<string | null> {
    return sql<string | null>`(SELECT CASE WHEN count(*) = 1 THEN min(phone_country.country_code) END FROM market_countries AS phone_country
        WHERE phone_country.market_id = ${sql.raw(`'${BACKUP_MARKET_ID}'`)})`;
}

/** The main market's one country (`phoneCountrySql`), or null. */
export async function readPhoneCountry(db: Database): Promise<string | null> {
    const rows = await db.select({ countryCode: phoneCountrySql() }).from(sql`(SELECT 1 AS one) AS phone_country_row`);
    return rows[0]?.countryCode ?? null;
}

/** The countries the main market sells to, sorted: the first is the store's country, an only one its phones' (`phoneCountrySql`). */
export async function readMainMarketCountries(db: Database): Promise<string[]> {
    const rows = await db.select({ countryCode: marketCountries.countryCode }).from(marketCountries)
        .where(eq(marketCountries.marketId, BACKUP_MARKET_ID)).orderBy(marketCountries.countryCode);
    return rows.map((row) => row.countryCode);
}

/** The store's ISO 3166-1 alpha-2 country, or null before it has one. */
export async function readStoreCountry(db: Database): Promise<string | null> {
    const rows = await db.select({ countryCode: storeCountrySql() }).from(sql`(SELECT 1 AS one) AS store_country_row`);
    return rows[0]?.countryCode ?? null;
}

/**
 * The country the numbers of one request are read in: their address's, else the
 * main market's one country. Null when that market has several, and when every
 * number names its own, which costs no read.
 */
export async function typedPhoneCountry(
    db: Database,
    numbers: ReadonlyArray<string | null | undefined>,
    addressCountry?: string | null,
): Promise<string | null> {
    if (numbers.every((number) => !number?.trim() || phoneNamesItsCountry(number))) return null;
    return normalizeMarketCountry(addressCountry) ?? await readPhoneCountry(db);
}

/** A typed number in E.164 (`typedPhoneCountry`); null when it is not a number there. */
export async function readPhoneNumber(db: Database, phone: string, addressCountry?: string | null): Promise<string | null> {
    const read = parseContactPhone(phone, { country: await typedPhoneCountry(db, [phone], addressCountry) });
    return read.ok ? read.value : null;
}

/** The buyer's phone of a quote or a discount check, as the order will read it; null without one. */
export async function readQuotePhone(db: Database, phone: string | null | undefined, addressCountry?: string | null): Promise<string | null> {
    if (!phone?.trim()) return null;
    const read = parseContactPhone(phone, { country: await typedPhoneCountry(db, [phone], addressCountry) });
    if (!read.ok) throw new ValidationError(read.reason === "country_missing" ? read.message : "Enter a valid phone number", { field: "customerPhone", reason: read.reason });
    return read.value;
}
