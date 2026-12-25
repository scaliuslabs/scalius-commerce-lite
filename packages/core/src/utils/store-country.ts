// The store's country: the backup market's country (the one the store setup
// step chose; `homeCountry` of them when the backup market sells to several).
// Formatting and the merchant calendar's week start follow it (CLDR), so the
// dashboard's store defaults and the analytics context read it. A phone number
// typed without its country code is read in the main market's country only when
// it has one (`phoneCountrySql`): the first of several would be a guess. It lives
// here, not in the markets domain, because settings and customers sit below it.
import { eq, sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { BACKUP_MARKET_ID, marketCountries } from "@scalius/database/schema";
import { normalizeMarketCountry } from "@scalius/shared/markets";
import { phoneNamesItsCountry } from "@scalius/shared/phone-input";
import { DELIVERY_HIERARCHY_COUNTRY, homeCountry } from "@scalius/shared/place-fields";

/** The store's country (`homeCountry` in SQL) as one scalar a statement a read already runs can carry; NULL before it has one. */
function storeCountrySql(): SQL<string | null> {
    return sql<string | null>`(SELECT coalesce(min(CASE WHEN store_country.country_code = ${sql.raw(`'${DELIVERY_HIERARCHY_COUNTRY}'`)} THEN store_country.country_code END), min(store_country.country_code)) FROM market_countries AS store_country
        WHERE store_country.market_id = ${sql.raw(`'${BACKUP_MARKET_ID}'`)})`;
}

/**
 * The country a number typed without its country code is read in: the main
 * market's one country, as one scalar. NULL when it sells to several, or to none
 * yet: then the number must name its own. Reads two countries at most.
 */
export function phoneCountrySql(): SQL<string | null> {
    return sql<string | null>`(SELECT CASE WHEN count(*) = 1 THEN min(phone_country.country_code) END
        FROM (SELECT country_code FROM market_countries WHERE market_id = ${sql.raw(`'${BACKUP_MARKET_ID}'`)} LIMIT 2) AS phone_country)`;
}

/** The main market's one country (`phoneCountrySql`), or null. */
export async function readPhoneCountry(db: Database): Promise<string | null> {
    const rows = await db.select({ countryCode: phoneCountrySql() }).from(sql`(SELECT 1 AS one) AS phone_country_row`);
    return rows[0]?.countryCode ?? null;
}

/** The countries the main market sells to, sorted: `homeCountry` of them is the store's, an only one its phones' (`phoneCountrySql`). */
export async function readMainMarketCountries(db: Database): Promise<string[]> {
    const rows = await db.select({ countryCode: marketCountries.countryCode }).from(marketCountries)
        .where(eq(marketCountries.marketId, BACKUP_MARKET_ID)).orderBy(marketCountries.countryCode);
    return rows.map((row) => row.countryCode);
}

/** The store's ISO 3166-1 alpha-2 country, or null before it has one. */
export async function readStoreCountry(db: Database): Promise<string | null> {
    return homeCountry(await readMainMarketCountries(db));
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

/**
 * A typed number in E.164 (`typedPhoneCountry`); null when it is not a number
 * there. The phone rules load here, with the first number read: every Worker
 * start reads this file (the store's country), nearly none a number.
 */
export async function readPhoneNumber(db: Database, phone: string, addressCountry?: string | null): Promise<string | null> {
    const [{ parseContactPhone }, country] = await Promise.all([import("@scalius/shared/customer-utils"), typedPhoneCountry(db, [phone], addressCountry)]);
    const read = parseContactPhone(phone, { country });
    return read.ok ? read.value : null;
}
