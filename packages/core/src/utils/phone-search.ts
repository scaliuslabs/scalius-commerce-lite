// What a dashboard search term is (an email, a phone) and the phones it can
// mean, shared by the order and customer lists and the dashboard's search box.
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { phoneNamesItsCountry } from "@scalius/shared/customer-utils";
import { toLatinDigits } from "@scalius/shared/phone-input";
import { phoneSearchPrefixes } from "@scalius/shared/phone-search";
import { isEmailAddress } from "@scalius/shared/text-scan";
import { searchKeyColumn, searchKeys, searchPrefixKeys } from "../search";
import { sellingCountriesFromSql, sellingCountriesSql } from "./selling-countries";
import { storeCountrySql } from "./store-country";

const PHONE_DIGIT_MIN_LENGTH = 4;

/** A whole email address: matched exactly, never as a prefix of a longer one. */
export function isEmailSearch(input: string): boolean {
    return isEmailAddress(input.trim());
}

/** Bangla (০–৯) and Arabic digits typed by the merchant read as Latin digits (R2-ORD-14). */
export function isLikelyPhoneSearch(input: string): boolean {
    const compact = input.replace(/\s/g, "");
    if (!compact) return false;

    const digits = toLatinDigits(input).replace(/\D/g, "");
    return digits.length >= PHONE_DIGIT_MIN_LENGTH && digits.length / compact.length > 0.5;
}

/** A list's search box, read once per request. */
export interface TypedSearch {
    /** What was typed, trimmed. */
    term: string;
    /** The digits a phone it means starts with (`phoneSearchPrefixes`); empty when it is not a phone. */
    phones: readonly string[];
}

/**
 * A typed search, or null when the box is empty. A phone typed without its
 * country code is looked up in every country the store sells to, as those
 * buyers' numbers were read when they ordered; only that costs a read.
 */
export async function readTypedSearch(db: Database, typed: string | null | undefined): Promise<TypedSearch | null> {
    const term = typed?.trim();
    if (!term) return null;
    if (!isLikelyPhoneSearch(term)) return { term, phones: [] };
    return { term, phones: phoneSearchPrefixes(term, phoneNamesItsCountry(term) ? [] : await readPhoneCountries(db)) };
}

/** The text indexes that hold a phone, and its column in each. */
const PHONE_COLUMNS = { customers: "phone", abandoned_checkouts: "customer_phone" } as const;

/**
 * The keys (`searchKeyColumn`) of the rows whose text has every word typed, or
 * whose phone starts as typed ("01712" finds +8801712…). Index lookups only.
 * Undefined when nothing typed can be looked up.
 */
export function contactSearchKeys(db: Database, source: keyof typeof PHONE_COLUMNS, { term, phones }: TypedSearch): SQL | undefined {
    const words = searchKeys(db, source, term);
    const sources = [
        ...(words ? [words] : []),
        ...(phones.length > 0 ? [searchPrefixKeys(db, source, PHONE_COLUMNS[source], phones)] : []),
    ];
    return sources.length > 0 ? sql.join(sources, sql` UNION `) : undefined;
}

/** `contactSearchKeys` as a condition on `source`. */
export function contactSearchMatch(db: Database, source: keyof typeof PHONE_COLUMNS, search: TypedSearch): SQL | undefined {
    const keys = contactSearchKeys(db, source, search);
    return keys && sql`${sql.raw(source)}.${sql.raw(searchKeyColumn(db))} IN (${keys})`;
}

/** The store's country, then the others its active markets sell to. */
async function readPhoneCountries(db: Database): Promise<string[]> {
    const [row] = await db.select({ home: storeCountrySql(), selling: sellingCountriesSql() })
        .from(sql`(SELECT 1 AS one) AS phone_countries_row`);
    return [...(row?.home ? [row.home] : []), ...sellingCountriesFromSql(row?.selling)];
}
